import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import {
	EMPTY_TOPIC_LIVE,
	TOPIC_LIMITS,
	branchLinkMatches,
	branchMatches,
	cleanTopicLinkRef,
	columnTurn,
	deriveTurn,
	parseBranchLink,
	toTopicSummary,
} from '../src/topics/contract.js'
import {
	TOPIC_DEFAULT_BY,
	TopicConflictError,
	TopicInvalidError,
	TopicLimitError,
	TopicNotFoundError,
} from '../src/topics/store.js'

const T0 = new Date('2026-12-09T09:00:00.000Z')
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

function withDb(run: (db: DB) => void) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-store-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	try {
		run(db)
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

test('create, get by slug or id, list; slug unique; one history row', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba & Servis', area: 'JVS', by: 'dispatcher' }, T0)
		assert.equal(topic.slug, 'udrzba')
		assert.equal(topic.status, 'active')
		assert.equal(db.topics.get('udrzba')?.id, topic.id)
		assert.equal(db.topics.get(`#${topic.id}`)?.slug, 'udrzba')
		assert.equal(db.topics.get(String(topic.id))?.slug, 'udrzba')
		assert.equal(db.topics.get('nope'), null)
		assert.equal(db.topics.get('Bad Slug'), null)
		assert.throws(() => db.topics.create({ slug: 'udrzba', title: 'Again' }, T0), TopicConflictError)
		assert.throws(() => db.topics.create({ slug: 'Bad', title: 'x' }, T0), TopicInvalidError)
		const events = db.topics.events(topic.id)
		assert.equal(events.length, 1)
		assert.equal(events[0]?.kind, 'created')
		assert.equal(events[0]?.source, 'dispatcher')
		assert.deepEqual(
			db.topics.list().map(t => t.slug),
			['udrzba'],
		)
	})
})

test('topics are global: a profile-bound view sees the same list', () => {
	withDb(db => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		assert.equal(db.forProfile('beta').topics.get('udrzba')?.title, 'Údržba')
	})
})

test('update writes only changed fields, one history row each; done topics leave the default list', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const same = db.topics.update('udrzba', { title: 'Údržba' }, at(1))
		assert.equal(same.updatedAt, topic.updatedAt)
		const changed = db.topics.update(
			'udrzba',
			{
				next: 'Promítnout call do P6',
				state: 'Spec hotová.\n\n\nImplementace nezačala.',
				waitingOn: 'JVS',
				by: 'dispatcher',
			},
			at(2),
		)
		assert.equal(changed.next, 'Promítnout call do P6')
		assert.equal(changed.state, 'Spec hotová.\n\nImplementace nezačala.')
		assert.equal(changed.waitingOn, 'JVS')
		assert.equal(changed.updatedAt, at(2).toISOString())
		const kinds = db.topics.events(topic.id).map(event => event.kind)
		assert.deepEqual(kinds.sort(), ['created', 'next', 'state', 'state'].sort())
		db.topics.update('udrzba', { turn: 'others' }, at(3))
		assert.equal(db.topics.get('udrzba')?.turnOverride, 'others')
		db.topics.update('udrzba', { turn: 'auto' }, at(4))
		assert.equal(db.topics.get('udrzba')?.turnOverride, null)
		db.topics.update('udrzba', { status: 'done' }, at(5))
		assert.deepEqual(db.topics.list(), [])
		assert.equal(db.topics.list({ includeDone: true }).length, 1)
		assert.throws(() => db.topics.update('udrzba', { title: '' }, at(6)), TopicInvalidError)
		assert.throws(() => db.topics.update('nope', { next: 'x' }, at(6)), TopicNotFoundError)
	})
})

test('status: close, pause, resume, reopen write one history line and one topic.status event each', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const before = db.events.latestId()
		db.topics.update('udrzba', { status: 'paused', by: 'Jakub' }, at(1))
		db.topics.update('udrzba', { status: 'active', by: 'Jakub' }, at(2))
		db.topics.update('udrzba', { status: 'done', by: 'Jakub' }, at(3))
		db.topics.update('udrzba', { status: 'active', by: 'dispatcher' }, at(4))
		const history = db.topics
			.events(topic.id)
			.filter(event => event.kind === 'state')
			.map(event => `${event.text}:${event.source}`)
		assert.deepEqual(history.sort(), [
			'Topic closed:Jakub',
			'Topic paused:Jakub',
			'Topic reopened:dispatcher',
			'Topic resumed:Jakub',
		])
		const live = db.events.after(before)
		assert.deepEqual(
			live.map(event => `${event.kind}:${event.author}:${event.detail.from}>${event.detail.to}`),
			[
				'topic.status:Jakub:active>paused',
				'topic.status:Jakub:paused>active',
				'topic.status:Jakub:active>done',
				'topic.status:dispatcher:done>active',
			],
		)
		// Another field in the same write keeps its own topic.state event.
		db.topics.update('udrzba', { status: 'paused', waitingOn: 'JVS', by: 'dispatcher' }, at(5))
		assert.deepEqual(
			db.events
				.after(live.at(-1)?.id ?? 0)
				.map(event => event.kind)
				.sort(),
			['topic.state', 'topic.status'],
		)
	})
})

test('snooze: paused with a date, one history line; the waker brings it back with a helm topic.status', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const until = new Date(T0.getTime() + 3 * 24 * 3600_000).toISOString()
		const before = db.events.latestId()
		const snoozed = db.topics.update('udrzba', { status: 'paused', until, expectStatus: 'active', by: 'Jakub' }, at(1))
		assert.equal(snoozed.status, 'paused')
		assert.equal(snoozed.snoozedUntil, until)
		const lines = db.topics.events(topic.id).filter(event => event.kind === 'state')
		assert.equal(lines.length, 1)
		assert.match(lines[0]?.text ?? '', /^Topic snoozed until \w{3} \d{1,2} \w{3}$/)
		const [event] = db.events.after(before)
		assert.equal(event?.kind, 'topic.status')
		assert.deepEqual([event?.detail.from, event?.detail.to, event?.detail.until], ['active', 'paused', until])
		// Not yet due: nothing wakes.
		assert.deepEqual(db.topics.wakeDue(at(60)), [])
		// Moving the date keeps it paused, one more line; null keeps it paused with no date.
		const later = new Date(T0.getTime() + 7 * 24 * 3600_000).toISOString()
		assert.equal(db.topics.update('udrzba', { status: 'paused', until: later }, at(2)).snoozedUntil, later)
		assert.equal(db.topics.update('udrzba', { until: null }, at(3)).snoozedUntil, null)
		assert.deepEqual(db.topics.wakeDue(new Date(later)), [])
		db.topics.update('udrzba', { until }, at(4))
		const mark = db.events.latestId()
		assert.deepEqual(db.topics.wakeDue(new Date(Date.parse(until) + 1000)), ['udrzba'])
		const back = db.topics.require(topic.id)
		assert.equal(back.status, 'active')
		assert.equal(back.snoozedUntil, null)
		const woke = db.events.after(mark)
		assert.deepEqual(
			woke.map(item => `${item.kind}:${item.author}:${item.detail.from}>${item.detail.to}:${item.detail.reason}`),
			['topic.status:helm:paused>active:snooze'],
		)
		assert.ok(db.topics.events(topic.id).some(item => item.text === 'Back from snooze' && item.source === 'helm'))
		// Resuming or closing clears a snooze; a snooze needs a paused result and a future time.
		db.topics.update('udrzba', { status: 'paused', until: later }, at(5))
		assert.equal(db.topics.update('udrzba', { status: 'active' }, at(6)).snoozedUntil, null)
		assert.throws(() => db.topics.update('udrzba', { until: later }, at(7)), TopicInvalidError)
		assert.throws(
			() => db.topics.update('udrzba', { status: 'paused', until: at(0).toISOString() }, at(7)),
			TopicInvalidError,
		)
		assert.throws(
			() => db.topics.update('udrzba', { status: 'paused', until: '2030-01-01T00:00:00Z' }, at(7)),
			TopicInvalidError,
		)
		assert.throws(() => db.topics.update('udrzba', { status: 'paused', until: 'soon' }, at(7)), TopicInvalidError)
	})
})

test('snooze: a new question for Jakub wakes a snoozed topic at once; a plain pause stays paused', () => {
	withDb(db => {
		const until = new Date(T0.getTime() + 3 * 24 * 3600_000).toISOString()
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.create({ slug: 'casova-osa', title: 'Časová osa' }, T0)
		db.topics.update('udrzba', { status: 'paused', until }, at(1))
		db.topics.update('casova-osa', { status: 'paused' }, at(1))
		// A question for others does not wake it.
		db.topics.ask('udrzba', { text: 'Klient?', for: 'others' }, at(2))
		assert.equal(db.topics.require('udrzba').status, 'paused')
		const mark = db.events.latestId()
		db.topics.ask('udrzba', { text: 'Která varianta?', for: 'jakub', by: 'P6 agent' }, at(3))
		db.topics.ask('casova-osa', { text: 'Zasazení?', for: 'jakub' }, at(3))
		assert.equal(db.topics.require('udrzba').status, 'active')
		assert.equal(db.topics.require('udrzba').snoozedUntil, null)
		assert.equal(db.topics.require('casova-osa').status, 'paused')
		assert.deepEqual(
			db.events
				.after(mark)
				.filter(event => event.kind === 'topic.status')
				.map(event => `${event.topic}:${event.author}:${event.detail.reason}`),
			['udrzba:helm:question'],
		)
	})
})

test('status: expectStatus refuses a topic that moved; reopening respects the open-topic limit', () => {
	withDb(db => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.update('udrzba', { status: 'done', expectStatus: 'active', by: 'Jakub' }, at(1))
		assert.throws(
			() => db.topics.update('udrzba', { status: 'paused', expectStatus: 'active', by: 'Jakub' }, at(2)),
			TopicConflictError,
		)
		assert.equal(db.topics.get('udrzba')?.status, 'done')
		for (let index = 0; index < TOPIC_LIMITS.openTopics; index += 1)
			db.topics.create({ slug: `topic-n${index}`, title: `T${index}` }, at(3))
		assert.throws(() => db.topics.update('udrzba', { status: 'active', by: 'Jakub' }, at(4)), TopicLimitError)
		assert.equal(db.topics.get('udrzba')?.status, 'done')
	})
})

test('untrusted text: controls and bidi stripped, one-line fields collapsed, bounded', () => {
	withDb(db => {
		const topic = db.topics.create(
			{ slug: 'x', title: 'A\u202eB\u0007C', next: 'one\ttwo', state: `${'y'.repeat(3000)}` },
			T0,
		)
		assert.equal(topic.title, 'AB C')
		assert.equal(topic.next, 'one two')
		assert.ok(topic.state.length <= TOPIC_LIMITS.state)
		assert.ok(topic.state.endsWith('…'))
	})
})

test('questions: ask, duplicate open question returns the same one, answer, drop, counts', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const q1 = db.topics.ask(
			'udrzba',
			{ text: 'Žlutá v semaforu?', for: 'jakub', source: 'P6', by: 'dispatcher' },
			at(1),
		)
		const again = db.topics.ask('udrzba', { text: 'Žlutá v semaforu?', for: 'jakub' }, at(2))
		assert.equal(again.id, q1.id)
		const q2 = db.topics.ask('udrzba', { text: 'Název 4. stavu?', for: 'others', source: 'spec Q1' }, at(3))
		assert.equal(q2.askedBy, TOPIC_DEFAULT_BY)
		assert.deepEqual(db.topics.counts(topic.id), {
			questionsForJakub: 1,
			questionsForOthers: 1,
			decisions: 0,
			links: 0,
		})
		const answered = db.topics.answer(q1.id, 'Nová barva jen pro semafor', 'Jakub', at(4))
		assert.equal(answered.state, 'answered')
		assert.equal(answered.resolvedBy, 'Jakub')
		// The same answer again is a no-op; another one is refused.
		assert.equal(db.topics.answer(q1.id, 'Nová barva jen pro semafor', 'Jakub', at(5)).resolvedAt, at(4).toISOString())
		assert.throws(() => db.topics.answer(q1.id, 'Jinak', 'Jakub', at(5)), TopicConflictError)
		const dropped = db.topics.drop(q2.id, 'vyřešeno na callu', 'dispatcher', at(6))
		assert.equal(dropped.state, 'dropped')
		assert.equal(db.topics.drop(q2.id, undefined, undefined, at(7)).resolvedAt, at(6).toISOString())
		assert.throws(() => db.topics.answer(q2.id, 'x', undefined, at(7)), TopicConflictError)
		assert.equal(db.topics.counts(topic.id).questionsForJakub, 0)
		// Open first, then resolved newest first.
		const q3 = db.topics.ask('udrzba', { text: 'Další?', for: 'jakub' }, at(8))
		assert.deepEqual(
			db.topics.questions(topic.id).map(q => q.id),
			[q3.id, q2.id, q1.id],
		)
		assert.throws(() => db.topics.ask('udrzba', { text: '  ', for: 'jakub' }, at(9)), TopicInvalidError)
	})
})

test('questions carry their Signals ask', () => {
	withDb(db => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const q = db.topics.ask('udrzba', { text: 'Žlutá?', for: 'jakub' }, at(1))
		db.topics.setQuestionSignal(q.id, 42)
		assert.equal(db.topics.questionBySignal(42)?.id, q.id)
		assert.equal(db.topics.questionBySignal(43), null)
	})
})

test('open questions per topic are bounded', () => {
	withDb(db => {
		db.topics.create({ slug: 'many', title: 'Many' }, T0)
		for (let i = 0; i < TOPIC_LIMITS.openQuestions; i += 1) db.topics.ask('many', { text: `Q${i}`, for: 'others' }, T0)
		assert.throws(() => db.topics.ask('many', { text: 'one more', for: 'others' }, T0), TopicLimitError)
	})
})

test('decisions: backdated, newest first; deciding a question answers it in the same write', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const other = db.topics.create({ slug: 'other', title: 'Other' }, T0)
		const q = db.topics.ask('udrzba', { text: 'Výměna dílu: b, nebo c?', for: 'jakub' }, at(1))
		const d1 = db.topics.decide('udrzba', { text: 'Notifikace pryč', at: '2026-11-25', source: 'call' }, at(2))
		assert.equal(d1.at, '2026-11-25T00:00:00.000Z')
		const d2 = db.topics.decide('udrzba', { text: 'Varianta b', question: q.id, by: 'Jakub' }, at(3))
		assert.equal(db.topics.question(q.id)?.state, 'answered')
		assert.equal(db.topics.question(q.id)?.answer, 'Varianta b')
		assert.deepEqual(
			db.topics.decisions(topic.id).map(d => d.id),
			[d2.id, d1.id],
		)
		assert.throws(() => db.topics.decide('other', { text: 'x', question: q.id }, at(4)), TopicInvalidError)
		assert.throws(() => db.topics.decide('udrzba', { text: 'x', at: 'not a date' }, at(4)), TopicInvalidError)
		assert.equal(db.topics.decisions(other.id).length, 0)
		// The decision's history row sits at the time it was decided.
		const decision = db.topics.events(topic.id).find(event => event.text === 'Notifikace pryč')
		assert.equal(decision?.at, '2026-11-25T00:00:00.000Z')
	})
})

test('decisions keep the question apart: given text, the settled question, who decided', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'casova-osa', title: 'Časová osa' }, T0)
		// Recorded by the dispatcher for Jakub, with the question as text.
		const told = db.topics.decide(
			'casova-osa',
			{ text: 'Osa pro všechny role', questionText: 'Komu ukázat časovou osu?', decidedBy: 'Jakub', by: 'dispecer' },
			at(1),
		)
		assert.equal(told.text, 'Osa pro všechny role')
		assert.equal(told.question, 'Komu ukázat časovou osu?')
		assert.equal(told.questionId, null)
		assert.equal(told.decidedBy, 'Jakub')
		assert.equal(told.by, 'dispecer')
		// A question Jakub answered in Helm: the decision takes its text and Jakub as who decided.
		const q = db.topics.ask('casova-osa', { text: 'Výchozí zoom osy?', for: 'jakub' }, at(2))
		db.topics.answer(q.id, 'Úplně oddálená', 'Jakub', at(3))
		const settled = db.topics.decide('casova-osa', { text: 'Zoom = oddálená', question: q.id, by: 'dispecer' }, at(4))
		assert.equal(settled.question, 'Výchozí zoom osy?')
		assert.equal(settled.questionId, q.id)
		assert.equal(settled.decidedBy, 'Jakub')
		// The writer deciding is said once; no question stays ''.
		const own = db.topics.decide('casova-osa', { text: 'Bez otázky', decidedBy: 'Dispecer', by: 'dispecer' }, at(5))
		assert.equal(own.decidedBy, '')
		assert.equal(own.question, '')
		// History: the answer and the decision carry the question as context, not inside their text.
		const events = db.topics.events(topic.id)
		const answer = events.find(event => event.kind === 'answer')
		assert.equal(answer?.text, 'Úplně oddálená')
		assert.equal(answer?.context, 'Výchozí zoom osy?')
		const decision = events.find(event => event.kind === 'decision' && event.text === 'Osa pro všechny role')
		assert.equal(decision?.context, 'Komu ukázat časovou osu?')
		assert.equal(decision?.source, 'Jakub')
		// The live event names the question and who decided.
		const live = db.events.after(0).filter(event => event.kind === 'topic.decision')
		assert.deepEqual(live[0]?.detail, {
			decidedAt: told.at,
			source: null,
			questionText: 'Komu ukázat časovou osu?',
			decidedBy: 'Jakub',
		})
	})
})

test('a decision that answers an open question is one history entry; an older Answer twin is left out', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'osa', title: 'Osa' }, T0)
		const q = db.topics.ask('osa', { text: 'D41 počty?', for: 'jakub' }, at(1))
		db.topics.decide('osa', { text: 'B – jen otázky', question: q.id, decidedBy: 'Jakub', by: 'dispecer' }, at(2))
		assert.equal(db.topics.questions(topic.id).find(question => question.id === q.id)?.state, 'answered')
		// The live answer event still goes out (Signals ask, delivery to the asker).
		assert.equal(db.events.after(0).filter(event => event.kind === 'topic.answer').length, 1)
		let events = db.topics.events(topic.id).filter(event => event.kind === 'answer' || event.kind === 'decision')
		assert.deepEqual(
			events.map(event => [event.kind, event.text, event.context]),
			[['decision', 'B – jen otázky', 'D41 počty?']],
		)
		// A row pair written before this fix: the Answer twin of a Decision is left out when read.
		const q2 = db.topics.ask('osa', { text: 'D40 rozhodnutí?', for: 'jakub' }, at(3))
		db.topics.answer(q2.id, 'C', 'dispecer', at(4))
		db.topics.decide('osa', { text: 'C', questionText: 'D40 rozhodnutí?', by: 'dispecer' }, at(4))
		// A plain answer with its own text stays.
		const q3 = db.topics.ask('osa', { text: 'Barva?', for: 'jakub' }, at(5))
		db.topics.answer(q3.id, 'Modrá', 'Jakub', at(6))
		events = db.topics.events(topic.id).filter(event => event.kind === 'answer' || event.kind === 'decision')
		assert.deepEqual(
			events.map(event => [event.kind, event.text]),
			[
				['answer', 'Modrá'],
				['decision', 'C'],
				['decision', 'B – jen otázky'],
			],
		)
	})
})

test('links: validated per kind, deduplicated, relabeled, unlinked; active links skip done topics', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.link('udrzba', { kind: 'branch', ref: '*udrzba*' }, at(1))
		const pr = db.topics.link('udrzba', { kind: 'pr', ref: 'https://github.com/contember/crane/pull/12/' }, at(1))
		assert.equal(pr.ref, 'https://github.com/contember/crane/pull/12')
		const again = db.topics.link(
			'udrzba',
			{ kind: 'pr', ref: 'https://github.com/contember/crane/pull/12', label: 'P6' },
			at(2),
		)
		assert.equal(again.id, pr.id)
		assert.equal(again.label, 'P6')
		db.topics.link('udrzba', { kind: 'task', ref: '0eaf690e' }, at(3))
		db.topics.link('udrzba', { kind: 'doc', ref: 'projects/jvs/udrzba-spec-refined.md' }, at(3))
		db.topics.link('udrzba', { kind: 'meeting', ref: '4. 12. Maintenance Inventory' }, at(3))
		assert.throws(
			() => db.topics.link('udrzba', { kind: 'pr', ref: 'https://evil.example/pull/1' }, at(3)),
			TopicInvalidError,
		)
		assert.throws(() => db.topics.link('udrzba', { kind: 'url', ref: 'javascript:alert(1)' }, at(3)), TopicInvalidError)
		assert.throws(() => db.topics.link('udrzba', { kind: 'branch', ref: '../etc' }, at(3)), TopicInvalidError)
		assert.equal(db.topics.links(topic.id).length, 5)
		assert.equal(db.topics.activeLinks().length, 5)
		db.topics.unlink('udrzba', pr.id, 'dispatcher', at(4))
		assert.equal(db.topics.links(topic.id).length, 4)
		assert.throws(() => db.topics.unlink('udrzba', pr.id, undefined, at(4)), TopicNotFoundError)
		assert.ok(db.topics.events(topic.id).some(event => event.kind === 'meeting'))
		db.topics.update('udrzba', { status: 'done' }, at(5))
		assert.equal(db.topics.activeLinks().length, 0)
	})
})

test('log and observe: observed changes are written once per dedupe key and do not bump updatedAt', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const entry = db.topics.log(
			'udrzba',
			{ text: 'Call s JVS', kind: 'meeting', at: '2026-12-04T09:03:00Z', by: 'dispatcher' },
			at(1),
		)
		assert.equal(entry.kind, 'meeting')
		assert.equal(entry.at, '2026-12-04T09:03:00.000Z')
		const before = db.topics.get('udrzba')?.updatedAt
		const observation = {
			kind: 'pr' as const,
			text: 'PR #12 merged',
			source: 'GitHub',
			at: at(2).toISOString(),
			dedupeKey: 'pr:12:merged',
		}
		assert.equal(db.topics.observe(topic.id, observation, at(3)), true)
		assert.equal(db.topics.observe(topic.id, observation, at(4)), false)
		assert.equal(db.topics.get('udrzba')?.updatedAt, before)
		assert.equal(db.topics.events(topic.id).filter(event => event.kind === 'pr').length, 1)
	})
})

test('deriveTurn: override, Jakub, agent, others, idle, done', () => {
	const base = {
		override: null,
		status: 'active' as const,
		questionsForJakub: 0,
		questionsForOthers: 0,
		waitingOn: '',
		asks: 0,
		worktrees: [] as {
			columnTurn: 'jakub' | 'agent' | 'others' | 'idle' | null
			working: boolean
			agent?: string
			name?: string
		}[],
	}
	assert.deepEqual(deriveTurn(base), { turn: 'idle', text: 'Quiet', manual: false })
	assert.equal(deriveTurn({ ...base, status: 'paused' }).text, 'Paused')
	assert.deepEqual(
		deriveTurn({
			...base,
			questionsForJakub: 3,
			worktrees: [
				{ columnTurn: 'jakub', working: false },
				{ columnTurn: 'jakub', working: false },
			],
		}),
		{ turn: 'jakub', text: 'You: 3 questions, 2 worktrees', manual: false },
	)
	assert.equal(deriveTurn({ ...base, asks: 1 }).text, 'You: 1 ask')
	assert.deepEqual(deriveTurn({ ...base, worktrees: [{ columnTurn: null, working: true }] }), {
		turn: 'agent',
		text: 'Agent working',
		manual: false,
	})
	assert.equal(
		deriveTurn({
			...base,
			worktrees: [
				{ columnTurn: 'agent', working: false },
				{ columnTurn: null, working: true },
			],
		}).text,
		'1 agent working',
	)
	assert.equal(
		deriveTurn({
			...base,
			worktrees: [
				{ columnTurn: 'agent', working: false },
				{ columnTurn: 'agent', working: false },
			],
		}).text,
		'Agents in 2 worktrees',
	)
	// The agent is named by its Okena terminal, else its worktree.
	assert.equal(
		deriveTurn({ ...base, worktrees: [{ columnTurn: 'agent', working: true, agent: 'Helm akce témat', name: 'wt' }] })
			.text,
		'Agent working · Helm akce témat',
	)
	assert.equal(
		deriveTurn({ ...base, worktrees: [{ columnTurn: 'agent', working: false, agent: '', name: 'feat/x' }] }).text,
		"Agent's move · feat/x",
	)
	// Okena unreadable: never "Quiet", but Jakub's move still wins.
	assert.deepEqual(deriveTurn({ ...base, agentsUnknown: true }), {
		turn: 'idle',
		text: 'Agent state unavailable',
		manual: false,
	})
	assert.equal(deriveTurn({ ...base, agentsUnknown: true, questionsForJakub: 1 }).turn, 'jakub')
	assert.equal(deriveTurn({ ...base, agentsUnknown: true, status: 'done' }).text, 'Closed')
	// Jakub's move wins over a working agent.
	assert.equal(
		deriveTurn({ ...base, questionsForJakub: 1, worktrees: [{ columnTurn: 'agent', working: true }] }).turn,
		'jakub',
	)
	assert.deepEqual(deriveTurn({ ...base, questionsForOthers: 4, waitingOn: 'JVS' }), {
		turn: 'others',
		text: 'Waiting on JVS: 4 questions',
		manual: false,
	})
	assert.equal(deriveTurn({ ...base, waitingOn: 'JVS' }).text, 'Waiting on JVS')
	assert.equal(deriveTurn({ ...base, questionsForOthers: 1 }).text, 'Waiting: 1 question')
	assert.deepEqual(deriveTurn({ ...base, questionsForJakub: 2, override: 'others', waitingOn: 'Petr' }), {
		turn: 'others',
		text: 'Waiting on Petr',
		manual: true,
	})
	assert.equal(deriveTurn({ ...base, questionsForJakub: 2, status: 'done' }).turn, 'idle')
})

test('columnTurn and branchMatches', () => {
	assert.equal(columnTurn('Human'), 'jakub')
	assert.equal(columnTurn('agent'), 'agent')
	assert.equal(columnTurn('Deploying'), 'agent')
	assert.equal(columnTurn('On hold'), 'others')
	assert.equal(columnTurn('Done'), null)
	assert.equal(columnTurn(null), null)
	assert.equal(branchMatches('*udrzba*', 'proposal/p6-udrzba-design'), true)
	assert.equal(branchMatches('feat/servis-*', 'feat/servis-list-preview'), true)
	assert.equal(branchMatches('feat/servis-*', 'fix/servis-list'), false)
	assert.equal(branchMatches('feat/topics', 'feat/topics'), true)
	assert.equal(branchMatches('feat.topics', 'featXtopics'), false)
	assert.equal(branchMatches('fix/?', 'fix/a'), true)
	assert.equal(branchMatches('', 'x'), false)
	assert.equal(branchMatches('a*b*c', 'abc'), true)
	assert.equal(branchMatches('*a*a*a*a*a*a*b', 'a'.repeat(200)), false)
	assert.equal(branchMatches('**', 'x'), true)
	assert.equal(branchMatches('*-design', 'p6-design-design'), true)
})

test('branch links limited to a repository: repo:glob and owner/repo:glob', () => {
	assert.deepEqual(parseBranchLink('chore/x'), { repo: null, glob: 'chore/x' })
	assert.deepEqual(parseBranchLink('crane-rental:chore/x'), { repo: 'crane-rental', glob: 'chore/x' })
	const jvs = {
		branch: 'chore/update-packages-2026-12',
		repoNames: ['JVS', 'crane-rental', 'contember-external/crane-rental'],
	}
	const psyon = {
		branch: 'chore/update-packages-2026-12',
		repoNames: ['Psyon', 'project-psyon', 'contember-external/project-psyon'],
	}
	const plain = 'chore/update-packages-2026-12'
	// No prefix: every repository, as before.
	assert.equal(branchLinkMatches(plain, jvs), true)
	assert.equal(branchLinkMatches(plain, psyon), true)
	assert.equal(branchLinkMatches(plain, { branch: plain }), true)
	// The folder name, Okena's project name or owner/repo, case-insensitive.
	assert.equal(branchLinkMatches(`crane-rental:${plain}`, jvs), true)
	assert.equal(branchLinkMatches(`crane-rental:${plain}`, psyon), false)
	assert.equal(branchLinkMatches(`jvs:${plain}`, jvs), true)
	assert.equal(branchLinkMatches('contember-external/crane-rental:*update*', jvs), true)
	assert.equal(branchLinkMatches('contember-external/crane-rental:*update*', psyon), false)
	assert.equal(branchLinkMatches('Contember-External/Crane-Rental:chore/*', jvs), true)
	// A name with / compares with owner/repo only; one without never with owner/repo.
	assert.equal(branchLinkMatches('contember-external:*', jvs), false)
	assert.equal(branchLinkMatches('*/crane-rental:*', jvs), true)
	assert.equal(branchLinkMatches('crane-*:*', psyon), false)
	// The branch glob still has to match; a worktree with no names never matches a prefix.
	assert.equal(branchLinkMatches('crane-rental:feat/*', jvs), false)
	assert.equal(branchLinkMatches(`crane-rental:${plain}`, { branch: plain }), false)
	// Stored as written; a bad prefix or an empty glob is refused.
	assert.equal(cleanTopicLinkRef('branch', ' crane-rental:chore/x '), 'crane-rental:chore/x')
	assert.equal(
		cleanTopicLinkRef('branch', 'contember-external/crane-rental:*udrzba*'),
		'contember-external/crane-rental:*udrzba*',
	)
	assert.equal(cleanTopicLinkRef('branch', 'crane-rental:'), null)
	assert.equal(cleanTopicLinkRef('branch', ':chore/x'), null)
	assert.equal(cleanTopicLinkRef('branch', 'a/b/c:chore/x'), null)
	assert.equal(cleanTopicLinkRef('branch', 'crane:chore:x'), null)
	assert.equal(cleanTopicLinkRef('branch', 'cr ane:chore/x'), null)
	assert.equal(cleanTopicLinkRef('branch', 'chore/*'), 'chore/*')
})

test('cleanTopicLinkRef per kind', () => {
	assert.equal(cleanTopicLinkRef('task', '0eaf690e'), '0eaf690e')
	assert.equal(cleanTopicLinkRef('task', 'a b'), null)
	assert.equal(cleanTopicLinkRef('url', 'https://user:pw@example.com'), null)
	assert.equal(cleanTopicLinkRef('url', 'https://example.com/x'), 'https://example.com/x')
	assert.equal(cleanTopicLinkRef('doc', 'a\u202eb'), null)
	assert.equal(cleanTopicLinkRef('meeting', 'line\nbreak'), null)
})

test('toTopicSummary derives the turn from counts and live state', () => {
	withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba', waitingOn: 'JVS' }, T0)
		db.topics.ask('udrzba', { text: 'Q', for: 'others' }, T0)
		const summary = toTopicSummary(topic, db.topics.counts(topic.id), EMPTY_TOPIC_LIVE)
		assert.equal(summary.turn.turn, 'others')
		const live = {
			...EMPTY_TOPIC_LIVE,
			worktrees: [
				{ name: 'p6', branch: 'p6', repo: 'crane', column: 'Human', columnTurn: 'jakub' as const, working: false },
			],
		}
		assert.equal(toTopicSummary(topic, db.topics.counts(topic.id), live).turn.text, 'You: 1 worktree')
	})
})
