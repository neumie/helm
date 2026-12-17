import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import { runTopicCli, snoozeUntil } from '../src/cli/topic.js'
import { DB } from '../src/db/client.js'
import { signalRoutes } from '../src/server/routes/signals.js'
import { type TopicRouteDependencies, topicRoutes } from '../src/server/routes/topics.js'
import type { TopicDetail, TopicsSnapshot } from '../src/topics/contract.js'
import { EMPTY_TOPIC_LIVE } from '../src/topics/contract.js'
import { TOPIC_ASK_ANSWERED_NOTE, topicQuestionAskKey } from '../src/topics/signals-bridge.js'

const T0 = new Date('2026-12-09T09:00:00.000Z')
const JAKUB = 'x-test-jakub'

async function withApp(
	run: (ctx: {
		db: DB
		app: Hono
		changed: string[]
		cli: (args: string[]) => Promise<{ code: number; out: string; err: string }>
	}) => Promise<void>,
	deps: Partial<TopicRouteDependencies> = {},
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-api-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	const changed: string[] = []
	const controlAuthorized = (c: { req: { header(name: string): string | undefined } }) => c.req.header(JAKUB) === '1'
	const app = new Hono()
	app.route(
		'/api/topics',
		topicRoutes(db, { now: () => T0, onChanged: slug => changed.push(slug), controlAuthorized, ...deps }),
	)
	app.route(
		'/api/signals',
		signalRoutes(db, {
			watcher: { requestPoll() {}, restartPoll() {}, health: (s: unknown) => s } as never,
			controlAuthorized,
			now: () => T0,
		}),
	)
	const cli = async (args: string[]) => {
		const out: string[] = []
		const err: string[] = []
		const code = await runTopicCli([...args, '--url', 'http://helm.test'], {
			out: line => {
				out.push(line)
			},
			err: line => {
				err.push(line)
			},
			env: {},
			fetch: ((input: string, init?: RequestInit) => app.request(input, init)) as typeof fetch,
		})
		return { code, out: out.join('\n'), err: err.join('\n') }
	}
	try {
		await run({ db, app, changed, cli })
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

async function json<T>(res: Response): Promise<T> {
	const body = (await res.json()) as { data: T; error?: string }
	return body.data
}

test('CLI and routes: add, set, ask, decide, link, log, ls, show', async () => {
	await withApp(async ({ cli, db, changed }) => {
		let r = await cli(['add', 'udrzba', '--title', 'Údržba & Servis', '--area', 'JVS', '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /Added topic udrzba/)
		r = await cli(['next', 'udrzba', 'Promítnout call do P6'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['set', 'udrzba', '--waiting-on', 'JVS', '--state', 'Spec hotová, implementace ne.'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['ask', 'udrzba', 'Název 4. stavu?', '--for', 'others', '--source', 'spec Q1'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['decide', 'udrzba', 'Notifikace pryč z MVP', '--at', '2026-12-04', '--source', 'call'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['link', 'udrzba', 'branch', '*udrzba*', '--label', 'worktrees'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['log', 'udrzba', 'Call s JVS', '--meeting', '--at', '2026-12-04T09:00:00Z'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /Logged meeting/)

		r = await cli(['ls'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /udrzba\s+OTHERS\s+Údržba & Servis/)
		assert.match(r.out, /Waiting on JVS: 1 question/)
		assert.match(r.out, /next: Promítnout call do P6/)

		r = await cli(['show', 'udrzba'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /OPEN QUESTIONS\n {2}Q1 \[others\] spec Q1: Název 4\. stavu\?/)
		// Clickable links (helm://topic/…): the topic's, and each open question's under it.
		assert.match(r.out, /^link: helm:\/\/topic\/udrzba$/m)
		assert.match(r.out, /Název 4\. stavu\?\n {6}link: helm:\/\/topic\/udrzba\/q\/1\n/)
		assert.match(r.out, /DECISIONS\n {2}2026-12-04 {2}Notifikace pryč z MVP \(call\)/)
		assert.match(r.out, /#1 branch {2}\*udrzba\* \(worktrees\)/)
		assert.match(r.out, /meeting\s+Call s JVS · agent/)

		r = await cli(['show', 'udrzba', '--json'])
		const detail = JSON.parse(r.out) as TopicDetail
		assert.equal(detail.turn.turn, 'others')
		assert.equal(detail.decisions[0]?.at, '2026-12-04T00:00:00.000Z')
		assert.ok(changed.length >= 6)
		assert.ok(changed.every(slug => slug === 'udrzba'))
		assert.equal(db.topics.events(detail.id).find(event => event.kind === 'created')?.source, 'dispatcher')
	})
})

test('CLI decisions: --question as text or id, --decided-by, answer --decide', async () => {
	await withApp(async ({ cli, db }) => {
		await cli(['add', 'jvs-casova-osa', '--title', 'Časová osa', '--by', 'dispecer'])
		let r = await cli([
			'decide',
			'jvs-casova-osa',
			'Osa pro všechny role',
			'--question',
			'Komu ukázat časovou osu?',
			'--decided-by',
			'Jakub',
			'--by',
			'dispecer',
		])
		assert.equal(r.code, 0, r.err)
		const topic = db.topics.get('jvs-casova-osa')
		assert.ok(topic)
		let [decision] = db.topics.decisions(topic.id)
		assert.equal(decision?.question, 'Komu ukázat časovou osu?')
		assert.equal(decision?.decidedBy, 'Jakub')
		assert.equal(decision?.by, 'dispecer')
		// A question by id: the decision settles it and takes its text.
		await cli(['ask', 'jvs-casova-osa', 'Výchozí zoom osy?', '--by', 'dispecer'])
		const question = db.topics.questions(topic.id)[0]
		assert.ok(question)
		r = await cli(['decide', 'jvs-casova-osa', 'Úplně oddálená', '--question', `#${question.id}`, '--by', 'dispecer'])
		assert.equal(r.code, 0, r.err)
		;[decision] = db.topics.decisions(topic.id)
		assert.equal(decision?.question, 'Výchozí zoom osy?')
		assert.equal(decision?.questionId, question.id)
		assert.equal(db.topics.question(question.id)?.state, 'answered')
		// answer --decide: the answer and its decision in one write.
		await cli(['ask', 'jvs-casova-osa', 'Kdo vidí etapy?', '--by', 'dispecer'])
		const next = db.topics.questions(topic.id).find(item => item.state === 'open')
		assert.ok(next)
		r = await cli([
			'answer',
			'jvs-casova-osa',
			String(next.id),
			'Všichni',
			'--decide',
			'--decided-by',
			'Jakub',
			'--by',
			'dispecer',
		])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /answered; decision #\d+ recorded in jvs-casova-osa/)
		;[decision] = db.topics.decisions(topic.id)
		assert.equal(decision?.text, 'Všichni')
		assert.equal(decision?.question, 'Kdo vidí etapy?')
		assert.equal(decision?.decidedBy, 'Jakub')
		r = await cli(['answer', 'jvs-casova-osa', String(next.id), 'x', '--decided-by', 'Jakub'])
		assert.equal(r.code, 1)
		// show: who decided via whom, and the question under the decision.
		r = await cli(['show', 'jvs-casova-osa'])
		assert.match(r.out, /Všichni · Jakub via dispecer\n {14}on: Kdo vidí etapy\? \(question Q\d+\)/)
	})
})

test('CLI errors: unknown topic 404, bad option, bad link, duplicate slug', async () => {
	await withApp(async ({ cli }) => {
		let r = await cli(['show', 'nope'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Topic nope not found/)
		r = await cli(['ls', '--title', 'x'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--title does not apply to helm topic ls/)
		await cli(['add', 'x', '--title', 'X'])
		r = await cli(['add', 'x', '--title', 'X'])
		assert.equal(r.code, 1)
		assert.match(r.err, /already exists/)
		r = await cli(['link', 'x', 'pr', 'https://evil.example/pull/1'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Not a pr link/)
		r = await cli(['set', 'x', '--turn', 'nobody'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--turn: one of jakub, agent, others, idle, auto/)
	})
})

test('a question for Jakub shows in Signals; his reply there answers it and closes the ask', async () => {
	await withApp(async ({ cli, db, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba'])
		const r = await cli(['ask', 'udrzba', 'Žlutá v semaforu?', '--source', 'P6', '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /Question Q1 open in udrzba \(Signals #\d+\)/)
		assert.match(r.out, /^Link: helm:\/\/topic\/udrzba\/q\/1$/m)
		const ask = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))
		assert.ok(ask)
		assert.equal(ask.topic, 'udrzba')
		assert.equal(ask.title, 'Žlutá v semaforu?')
		assert.equal(ask.actor, 'dispatcher')
		assert.match(ask.body ?? '', /Topic: T·1 Údržba · Question Q1 · From: P6/)
		// It counts once, as a question, not as an extra ask.
		const before = await json<TopicsSnapshot>(await app.request('/api/topics'))
		assert.equal(before.topics[0]?.turn.text, 'You: 1 question')

		// Only Helm records Jakub's reply.
		const refused = await app.request(`/api/signals/${ask.id}/reply`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ text: 'Jen pro semafor' }),
		})
		assert.equal(refused.status, 401)
		const res = await app.request(`/api/signals/${ask.id}/reply`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', [JAKUB]: '1' },
			body: JSON.stringify({ text: 'Jen pro semafor' }),
		})
		assert.equal(res.status, 200)
		const thread = await json<{ state: string; closedBy: string | null }>(res)
		assert.equal(thread.state, 'done')
		assert.equal(thread.closedBy, 'jakub')
		const question = db.topics.question(1)
		assert.equal(question?.state, 'answered')
		assert.equal(question?.answer, 'Jen pro semafor')
		assert.equal(question?.resolvedBy, 'Jakub')
		const after = await json<TopicsSnapshot>(await app.request('/api/topics'))
		assert.equal(after.topics[0]?.turn.turn, 'idle')
	})
})

test('a long Markdown question (ask #77 as written) is kept whole in the topic and its Signals ask', async () => {
	const question = [
		'**Servisy před 2. 11.: jak je uzavřít?**',
		'',
		'16 otevřených servisů. Náhled je hotový, nic se nezapsalo.',
		'',
		'**Návrh:**',
		'',
		'| | Servisy | Co udělat |',
		'|---|---|---|',
		'| a | 7 naplánovaných | **Nerealizováno** |',
		'| b | 5× Neopraveno | doplnit stav jeřábu **plně provozní** |',
		'| c | 0274 | vrátit na **Opraveno 13. 10.** |',
		'| d | 0212, 0256 | nechat dokončit provozní v Adminu |',
		'| e | 0329 Myčka Žatec | „Dokončit bez odeslání“ v Adminu |',
		'| f | 33 údržeb před 2. 11. | vynechat |',
		'',
		'**Doporučení:** vše dle návrhu. Stačí odpovědět „ok“, nebo napsat, co změnit.',
		...Array.from({ length: 60 }, (_, row) => `- poznámka ${row}`),
	].join('\n')
	assert.ok(question.split('\n').length > 12 && question.length > 1000)
	await withApp(async ({ cli, db }) => {
		await cli(['add', 'jvs', '--title', 'JVS – uzavřít servisy před 2. 11.'])
		const r = await cli(['ask', 'jvs', question, '--by', 'dispecer'])
		assert.equal(r.code, 0, r.err)
		assert.equal(db.topics.question(1)?.text, question)
		const ask = db.signals.getAskByKey(topicQuestionAskKey('jvs', 1))
		assert.ok(ask?.body?.includes('| f | 33 údržeb před 2. 11. | vynechat |'))
		assert.ok(ask?.body?.includes('**Doporučení:** vše dle návrhu.'))
		assert.ok(ask?.body?.includes('- poznámka 59'))
		assert.ok(ask?.body?.endsWith('Topic: T·1 JVS – uzavřít servisy před 2. 11. · Question Q1'))
		// A decision repeats only the question's opening, not the whole table.
		const d = await cli(['decide', 'jvs', 'Dle návrhu', '--question', '1'])
		assert.equal(d.code, 0, d.err)
		const decision = db.topics.decisions(db.topics.require('jvs').id)[0]
		assert.ok(decision && decision.question.split('\n').length <= 12 && decision.question.length <= 1000)
	})
})

test('answering in Topics closes the Signals ask; Jakub asking in Helm files no ask', async () => {
	await withApp(async ({ cli, db, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba'])
		await cli(['ask', 'udrzba', 'Varianta b, nebo c?'])
		const ask = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))
		assert.ok(ask)
		const r = await cli(['decide', 'udrzba', 'Varianta b', '--question', '1'])
		assert.equal(r.code, 0, r.err)
		const closed = db.signals.get(ask.id)
		assert.equal(closed?.state, 'done')
		assert.equal(closed?.note, TOPIC_ASK_ANSWERED_NOTE)
		assert.equal(db.topics.question(1)?.answer, 'Varianta b')

		const res = await app.request('/api/topics/udrzba/questions', {
			method: 'POST',
			headers: { 'content-type': 'application/json', [JAKUB]: '1' },
			body: JSON.stringify({ text: 'Zeptat se Petra?', for: 'jakub' }),
		})
		assert.equal(res.status, 201)
		const question = await json<{ id: number; signalId: number | null; askedBy: string }>(res)
		assert.equal(question.signalId, null)
		assert.equal(question.askedBy, 'Jakub')

		await cli(['ask', 'udrzba', 'Zahodit?'])
		const third = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 3))
		assert.ok(third)
		assert.equal((await cli(['drop', 'udrzba', '3', '--reason', 'neaktuální'])).code, 0)
		assert.equal(db.signals.get(third.id)?.state, 'done')
	})
})

test('helm signal add --topic counts as an open ask of that topic', async () => {
	await withApp(async ({ cli, db, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba'])
		db.signals.upsertAsk({ title: 'Pick a variant', key: 'udrzba-d29', topic: 'udrzba' }, T0)
		db.signals.upsertAsk({ title: 'Unrelated', key: 'other' }, T0)
		const snapshot = await json<TopicsSnapshot>(await app.request('/api/topics'))
		assert.equal(snapshot.topics[0]?.live.asks, 1)
		assert.equal(snapshot.topics[0]?.turn.text, 'You: 1 ask')
	})
})

test('live source feeds the summary; a link change asks it to refresh', async () => {
	let refreshed = 0
	await withApp(
		async ({ cli, app }) => {
			await cli(['add', 'udrzba', '--title', 'Údržba'])
			await cli(['link', 'udrzba', 'branch', '*udrzba*'])
			assert.equal(refreshed, 1)
			const snapshot = await json<TopicsSnapshot>(await app.request('/api/topics'))
			assert.equal(snapshot.observedAt, T0.toISOString())
			assert.equal(snapshot.topics[0]?.turn.text, 'Agent working · p6')
		},
		{
			live: {
				live: (_topic, links) => ({
					...EMPTY_TOPIC_LIVE,
					worktrees: links.length
						? [{ name: 'p6', branch: 'p6-udrzba', repo: 'crane', column: 'Agent', columnTurn: 'agent', working: true }]
						: [],
				}),
				observedAt: () => T0.toISOString(),
				refresh: () => {
					refreshed += 1
				},
			},
		},
	)
})

test('only Helm writes as Jakub; topic: ask keys are reserved for Topics', async () => {
	await withApp(async ({ cli, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba'])
		for (const by of [
			' jakub ',
			'Ja\u200bkub',
			'\u202eJakub',
			'Ｊａｋｕｂ',
			'Jákub',
			'J.akub',
			'Ja\u034fkub',
			'Jakub Neumann',
			'Jakub (phone)',
			'Jakub2',
		]) {
			const r = await cli(['decide', 'udrzba', 'Varianta b', '--by', by])
			assert.equal(r.code, 1, by)
			assert.match(r.err, /Only Helm writes as Jakub/)
		}
		// Letters of other scripts are dropped, so a Cyrillic а cannot spell Jakub.
		const cyrillic = await cli(['decide', 'udrzba', 'Varianta c', '--by', 'J\u0430kub', '--json'])
		assert.equal(cyrillic.code, 0, cyrillic.err)
		assert.equal((JSON.parse(cyrillic.out) as { by: string }).by, 'J kub')
		const latin = await cli(['decide', 'udrzba', 'Varianta d', '--by', 'Jaku\u0185', '--json'])
		assert.equal((JSON.parse(latin.out) as { by: string }).by, 'Jaku')
		const res = await app.request('/api/signals/asks', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ title: 'Spoof', key: 'topic:udrzba:q1' }),
		})
		assert.equal(res.status, 400)
	})
})

test("Jakub's note and decision from the topic page: written as his, a topic.note / topic.decision event the dispatcher wakes on", async () => {
	await withApp(async ({ cli, app, db }) => {
		await cli(['add', 'poradniky', '--title', 'Úprava pořadníků'])
		const since = db.events.after(0).at(-1)?.id ?? 0
		const post = (path: string, body: unknown) =>
			app.request(`/api/topics/poradniky/${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', [JAKUB]: '1' },
				body: JSON.stringify(body),
			})
		const note = await post('log', { text: 'Pořadníky řaď podle data, ne abecedy.', kind: 'note' })
		assert.equal(note.status, 201)
		assert.equal((await json<{ source: string; kind: string }>(note)).source, 'Jakub')
		const decision = await post('decisions', { text: 'Řazení podle data' })
		assert.equal(decision.status, 201)
		assert.equal((await json<{ by: string }>(decision)).by, 'Jakub')
		const events = db.events.after(since)
		assert.deepEqual(
			events.map(event => [event.kind, event.author, event.text]),
			[
				['topic.note', 'Jakub', 'Pořadníky řaď podle data, ne abecedy.'],
				['topic.decision', 'Jakub', 'Řazení podle data'],
			],
		)
		const shown = await cli(['show', 'poradniky'])
		assert.match(shown.out, /Pořadníky řaď podle data, ne abecedy\./)
		assert.match(shown.out, /Řazení podle data/)
	})
})

test('helm topic snooze and set --until: paused with a date; set --status active resumes', async () => {
	await withApp(async ({ cli, db }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba'])
		let r = await cli(['snooze', 'udrzba', '3d'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /Snoozed udrzba until \w{3} \d{1,2} \w{3}\./)
		const snoozed = db.topics.require('udrzba')
		assert.equal(snoozed.status, 'paused')
		assert.ok(snoozed.snoozedUntil)
		r = await cli(['ls', '--json'])
		assert.match(r.out, /"snoozedUntil"/)
		r = await cli(['set', 'udrzba', '--until', 'none'])
		assert.equal(r.code, 0, r.err)
		assert.equal(db.topics.require('udrzba').snoozedUntil, null)
		assert.equal(db.topics.require('udrzba').status, 'paused')
		r = await cli(['set', 'udrzba', '--status', 'active'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['set', 'udrzba', '--until', '1w'])
		assert.equal(r.code, 0, r.err)
		assert.equal(db.topics.require('udrzba').status, 'paused')
		r = await cli(['snooze', 'udrzba', 'someday'])
		assert.equal(r.code, 1)
		assert.match(r.err, /tomorrow, 3d, 1w/)
	})
})

test('snoozeUntil: tomorrow, days, weeks and dates at 8:00 local; ISO as is; none = no date', () => {
	const now = new Date(2026, 11, 10, 15, 30)
	const local = (iso: string | null) => {
		const date = new Date(iso ?? '')
		return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes()]
	}
	assert.deepEqual(local(snoozeUntil('tomorrow', now)), [2026, 12, 11, 8, 0])
	assert.deepEqual(local(snoozeUntil('3d', now)), [2026, 12, 13, 8, 0])
	assert.deepEqual(local(snoozeUntil('1W', now)), [2026, 12, 17, 8, 0])
	assert.deepEqual(local(snoozeUntil('2026-12-24', now)), [2026, 12, 24, 8, 0])
	assert.equal(snoozeUntil('2026-12-24T10:00:00Z', now), '2026-12-24T10:00:00.000Z')
	assert.equal(snoozeUntil('none', now), null)
	assert.throws(() => snoozeUntil('2026-02-31', now))
	assert.throws(() => snoozeUntil('later', now))
})

test('closing a topic with open questions: refused with their ids; --drop-open drops them and their Signals asks', async () => {
	await withApp(async ({ cli, db, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba', '--by', 'dispatcher'])
		await cli(['ask', 'udrzba', 'Žlutá?', '--by', 'dispatcher'])
		await cli(['ask', 'udrzba', 'Pro jiné?', '--for', 'others', '--by', 'dispatcher'])
		const askKey = `agent:${topicQuestionAskKey('udrzba', 1)}`
		assert.equal(db.signals.getByThreadKey(askKey)?.state, 'new')

		// Refused: nothing changes, the message names the questions and the way out.
		let r = await cli(['set', 'udrzba', '--status', 'done'])
		assert.equal(r.code, 1)
		assert.match(r.err, /has 2 open questions: Q1, Q2/)
		assert.match(r.err, /--status done --drop-open/)
		assert.equal(db.topics.require('udrzba').status, 'active')
		const refused = await app.request('/api/topics/udrzba', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ status: 'done' }),
		})
		assert.equal(refused.status, 409)
		assert.deepEqual(await refused.json(), {
			error:
				'Topic udrzba (T·1) has 2 open questions: Q1, Q2. Answer or drop them first, or close it and drop them too.',
			code: 'open_questions',
			openQuestions: [1, 2],
		})

		// Usage errors.
		r = await cli(['set', 'udrzba', '--drop-open'])
		assert.notEqual(r.code, 0)
		assert.match(r.err, /--drop-open goes with --status done/)
		r = await cli(['set', 'udrzba', '--status', 'done', '--reason', 'x'])
		assert.match(r.err, /--reason goes with --drop-open/)

		// A list that misses a question (asked meanwhile) refuses too.
		const stale = await app.request('/api/topics/udrzba', {
			method: 'POST',
			headers: { 'content-type': 'application/json', [JAKUB]: '1' },
			body: JSON.stringify({ status: 'done', expectStatus: 'active', dropOpen: [1] }),
		})
		assert.equal(stale.status, 409)
		assert.match(((await stale.json()) as { error: string }).error, /not only the ones to drop: Q2 is new/)
		assert.equal(db.topics.question(1)?.state, 'open')

		r = await cli(['set', 'udrzba', '--status', 'done', '--drop-open', '--reason', 'vyřešeno jinak'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /Dropped Q1, Q2\./)
		assert.equal(db.topics.require('udrzba').status, 'done')
		for (const id of [1, 2]) {
			assert.equal(db.topics.question(id)?.state, 'dropped')
			assert.equal(db.topics.question(id)?.answer, 'vyřešeno jinak')
		}
		const ask = db.signals.getByThreadKey(askKey)
		assert.equal(ask?.state, 'done')
		assert.equal(ask?.closedBy, 'agent')
		const kinds = db.events.after(0).map(event => event.kind)
		assert.ok(kinds.indexOf('topic.drop') < kinds.indexOf('topic.status'), 'drops come before the close')
	})
})

test('closing from Helm drops exactly the open questions the page showed (as Jakub); a done topic closes clean', async () => {
	await withApp(async ({ cli, db, app }) => {
		await cli(['add', 'udrzba', '--title', 'Údržba', '--by', 'dispatcher'])
		await cli(['ask', 'udrzba', 'Žlutá?', '--by', 'dispatcher'])
		const res = await app.request('/api/topics/udrzba', {
			method: 'POST',
			headers: { 'content-type': 'application/json', [JAKUB]: '1' },
			body: JSON.stringify({ status: 'done', expectStatus: 'active', dropOpen: [1] }),
		})
		assert.equal(res.status, 200)
		const question = db.topics.question(1)
		assert.equal(question?.state, 'dropped')
		assert.equal(question?.answer, 'topic closed')
		assert.equal(question?.resolvedBy, 'Jakub')
		const ask = db.signals.getByThreadKey(`agent:${topicQuestionAskKey('udrzba', 1)}`)
		assert.equal(ask?.state, 'done')
		assert.equal(ask?.closedBy, 'jakub')
		// A topic closed before the guard, still holding an open question: any write that keeps it done must
		// drop them, and closing it again with --drop-open cleans it up.
		db.topics.update('udrzba', { status: 'active' }, T0)
		await cli(['ask', 'udrzba', 'Další?', '--by', 'dispatcher'])
		const raw = db as unknown as { db: { prepare(sql: string): { run(): void } } }
		raw.db.prepare("UPDATE topics SET status = 'done' WHERE slug = 'udrzba'").run()
		const r = await cli(['set', 'udrzba', '--status', 'done', '--drop-open'])
		assert.equal(r.code, 0, r.err)
		assert.equal(db.topics.question(2)?.state, 'dropped')
	})
})
