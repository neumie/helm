// Topics column presentation (app/src/renderer/topics/model.ts): words and glyphs for every turn and
// history kind, the history filters, grouping by area with Other last, the tile counts.
import assert from 'node:assert/strict'
import test from 'node:test'
import modelModule from '../app/src/renderer/topics/model.ts'
import { TOPIC_EVENT_KINDS, TOPIC_TURNS } from '../src/topics/contract.js'

type Model = typeof import('../app/src/renderer/topics/model.ts')
type TopicSummary = import('../app/src/shared-helm.ts').TopicSummary
type TopicEvent = import('../app/src/shared-helm.ts').TopicEvent
const {
	EVENT_GLYPH,
	EVENT_WORD,
	HISTORY_FILTERS,
	TURN_GLYPH,
	TURN_WORD,
	age,
	eventsByDay,
	filterEvents,
	latestEvents,
	questionReferenceItems,
	tileCounts,
	topicReferenceItems,
	topicsByArea,
	urlText,
	whenLabel,
} = modelModule as Model

const NOW = Date.parse('2026-12-09T12:00:00Z')

function summary(slug: string, area: string, extra: Partial<TopicSummary> = {}): TopicSummary {
	return {
		id: 1,
		slug,
		title: slug,
		area,
		status: 'active',
		state: '',
		next: '',
		turnOverride: null,
		waitingOn: '',
		createdAt: '2026-12-01T00:00:00Z',
		updatedAt: '2026-12-09T11:00:00Z',
		counts: { questionsForJakub: 0, questionsForOthers: 0, decisions: 0, links: 0 },
		live: { worktrees: [], pullRequests: [], tasks: [], asks: 0, observedAt: null, unavailable: [] },
		turn: { turn: 'idle', text: 'Quiet', manual: false },
		...extra,
	}
}

test('every turn and history kind has a word and a glyph', () => {
	for (const turn of TOPIC_TURNS) {
		assert.ok(TURN_WORD[turn])
		assert.ok(TURN_GLYPH[turn])
	}
	for (const kind of TOPIC_EVENT_KINDS) {
		assert.ok(EVENT_WORD[kind], kind)
		assert.ok(EVENT_GLYPH[kind], kind)
	}
	for (const filter of HISTORY_FILTERS)
		for (const kind of filter.kinds ?? []) assert.ok((TOPIC_EVENT_KINDS as readonly string[]).includes(kind))
})

test('history filters and days, newest first', () => {
	const event = (id: number, kind: TopicEvent['kind'], at: string): TopicEvent => ({
		id,
		topicId: 1,
		kind,
		at,
		text: `${kind} ${id}`,
		source: 'x',
	})
	const events = [
		event(1, 'decision', '2026-12-07T10:00:00Z'),
		event(2, 'agent', '2026-12-09T09:00:00Z'),
		event(3, 'pr', '2026-12-08T09:00:00Z'),
		event(4, 'answer', '2026-12-09T10:00:00Z'),
	]
	assert.deepEqual(
		filterEvents(events, 1).map(item => item.id),
		[1],
	)
	assert.deepEqual(
		filterEvents(events, 4).map(item => item.id),
		[2, 3],
	)
	assert.deepEqual(
		filterEvents(events, 2).map(item => item.id),
		[4],
	)
	const days = eventsByDay(events, NOW)
	assert.deepEqual(
		days.map(day => day.day),
		['Today', 'Yesterday', '7 Dec'],
	)
	assert.deepEqual(
		days[0]?.events.map(item => item.id),
		[4, 2],
	)
	// The folded history (§9 ruling 136): the newest entries whatever the order they came in, the input untouched.
	assert.deepEqual(
		latestEvents(events, 3).map(item => item.id),
		[4, 2, 3],
	)
	assert.deepEqual(
		events.map(item => item.id),
		[1, 2, 3, 4],
	)
	assert.deepEqual(
		latestEvents([event(5, 'note', '2026-12-09T10:00:00Z'), event(6, 'note', '2026-12-09T10:00:00Z')], 1).map(
			item => item.id,
		),
		[6],
	)
	// Today it says the time, before that the day.
	assert.match(whenLabel('2026-12-09T10:00:00Z', NOW), /^\d{2}:\d{2}$/)
	assert.equal(whenLabel('2026-12-08T09:00:00Z', NOW), 'Yesterday')
})

test('areas keep their order, Other last; tiles count what is live', () => {
	const groups = topicsByArea([summary('a', 'JVS'), summary('b', ''), summary('c', 'Helm'), summary('d', 'JVS')])
	assert.deepEqual(
		groups.map(group => [group.area, group.topics.map(topic => topic.slug)]),
		[
			['JVS', ['a', 'd']],
			['Helm', ['c']],
			['Other', ['b']],
		],
	)
	const counts = tileCounts(
		summary('a', 'JVS', {
			counts: { questionsForJakub: 2, questionsForOthers: 1, decisions: 0, links: 0 },
			live: {
				worktrees: [{ name: 'w', branch: 'b', repo: 'r', column: null, columnTurn: null, working: true }],
				pullRequests: [
					{ url: 'u1', repo: 'r', number: 1, title: '', state: 'open', draft: false },
					{ url: 'u2', repo: 'r', number: 2, title: '', state: 'merged', draft: false },
				],
				tasks: [{ id: 't', title: 'T', status: 'New', url: null }],
				asks: 1,
				observedAt: null,
				unavailable: [],
			},
		}),
	)
	assert.deepEqual(counts, { questions: 3, worktrees: 1, prs: 1, tasks: 1 })
	assert.equal(age('2026-12-09T11:59:30Z', NOW), 'just now')
	assert.equal(age('2026-12-09T11:30:00Z', NOW), '30m')
	assert.equal(age('2026-12-07T12:00:00Z', NOW), '2d')
})

test('references: question links show their label and host, else the address in words', () => {
	assert.deepEqual(
		questionReferenceItems([
			{ url: 'https://storybook.example/?path=/story/p6--a', label: 'Storybook: P6' },
			{ url: 'https://github.com/contember/crane/pull/12', label: '' },
		]).map(({ label, detail, url, glyph }) => ({ label, detail, url, glyph })),
		[
			{
				label: 'Storybook: P6',
				detail: 'storybook.example',
				url: 'https://storybook.example/?path=/story/p6--a',
				glyph: '↗',
			},
			{
				label: 'github.com/contember/crane/pull/12',
				detail: '',
				url: 'https://github.com/contember/crane/pull/12',
				glyph: '↗',
			},
		],
	)
	assert.deepEqual(questionReferenceItems(undefined), [])
	assert.equal(urlText('https://storybook.example/?path=/story/a'), 'storybook.example?path=/story/a')
	assert.equal(urlText(`https://x.example/${'a'.repeat(200)}`).length, 80)
})

test('references: the topic keeps web links, meetings and documents; live work is not a reference', () => {
	const link = (id: number, kind: string, ref: string, label = '') =>
		({ id, topicId: 1, kind, ref, label, createdAt: '2026-12-01T00:00:00Z' }) as never
	const items = topicReferenceItems([
		link(1, 'doc', 'projects/jvs/spec.md', 'Spec'),
		link(2, 'branch', 'feat/*'),
		link(3, 'pr', 'https://github.com/o/r/pull/1'),
		link(4, 'meeting', 'Call s JVS'),
		link(5, 'url', 'https://storybook.example/all', 'Storybook'),
		link(6, 'meeting', 'https://notes.wisprflow.ai/shared/abc', 'Call 4. 12.'),
		link(7, 'task', '0eaf690e'),
	])
	assert.deepEqual(
		items.map(({ label, detail, url, glyph }) => ({ label, detail, url, glyph })),
		[
			{ label: 'Storybook', detail: 'storybook.example', url: 'https://storybook.example/all', glyph: '↗' },
			{ label: 'Call s JVS', detail: 'Meeting', url: null, glyph: '◷' },
			{ label: 'Call 4. 12.', detail: 'notes.wisprflow.ai', url: 'https://notes.wisprflow.ai/shared/abc', glyph: '◷' },
			{ label: 'Spec', detail: 'projects/jvs/spec.md', url: null, glyph: '≡' },
		],
	)
})

test('status actions per status; closed topics split off newest first', () => {
	const model = modelModule as Model
	assert.deepEqual(
		model.topicStatusActions('active').map(action => [action.label, action.to]),
		[
			['Close topic', 'done'],
			['Pause', 'paused'],
		],
	)
	assert.deepEqual(
		model.topicStatusActions('paused').map(action => [action.label, action.to]),
		[
			['Resume', 'active'],
			['Close topic', 'done'],
		],
	)
	assert.deepEqual(
		model.topicStatusActions('done').map(action => [action.label, action.to]),
		[['Reopen', 'active']],
	)
	const at = (minutes: number) => new Date(Date.UTC(2026, 11, 10, 9, minutes)).toISOString()
	const { open, closed } = model.splitClosed([
		{ slug: 'a', status: 'active' as const, updatedAt: at(1) },
		{ slug: 'old', status: 'done' as const, updatedAt: at(2) },
		{ slug: 'p', status: 'paused' as const, updatedAt: at(3) },
		{ slug: 'new', status: 'done' as const, updatedAt: at(9) },
	])
	assert.deepEqual(
		open.map(topic => topic.slug),
		['a', 'p'],
	)
	assert.deepEqual(
		closed.map(topic => topic.slug),
		['new', 'old'],
	)
	assert.equal(model.closedLabel(2), '2 closed')
})

test('snooze: days and picked dates at 8:00 local; paused topics fold apart; words', () => {
	const model = modelModule as Model
	const now = new Date(2026, 11, 10, 15, 30).getTime()
	const local = (iso: string | null) => {
		const date = new Date(iso ?? '')
		return [date.getMonth() + 1, date.getDate(), date.getHours()]
	}
	assert.deepEqual(local(model.snoozeAfter(1, now)), [12, 11, 8])
	assert.deepEqual(local(model.snoozeAfter(7, now)), [12, 17, 8])
	assert.deepEqual(local(model.snoozeOnDate('2026-12-24', now)), [12, 24, 8])
	assert.equal(model.snoozeOnDate('2026-12-10', new Date(2026, 11, 10, 9).getTime()), null, 'today 8:00 has passed')
	assert.equal(model.snoozeOnDate('2026-02-30', now), null)
	assert.equal(model.snoozeOnDate('', now), null)
	assert.equal(model.snoozeMinDate(now), '2026-12-11')
	assert.equal(model.pausedWord({ snoozedUntil: null }), 'Paused')
	assert.match(model.pausedWord({ snoozedUntil: model.snoozeAfter(3, now) }), /^Snoozed until Sun 13 Dec$/)
	const at = (minutes: number) => new Date(Date.UTC(2026, 11, 10, 9, minutes)).toISOString()
	const { open, paused, closed } = model.splitPaused([
		{ slug: 'a', status: 'active' as const, updatedAt: at(1) },
		{ slug: 'p', status: 'paused' as const, updatedAt: at(3) },
		{ slug: 'd', status: 'done' as const, updatedAt: at(2) },
	])
	assert.deepEqual(
		[open, paused, closed].map(group => group.map(topic => topic.slug)),
		[['a'], ['p'], ['d']],
	)
	assert.equal(model.pausedLabel(2), '2 paused')
})

test('tileMetaParts: words without glyphs to learn (D41 default), actionable and glyph+word variants', () => {
	const { tileMetaParts, foldQuestions } = modelModule as unknown as Model
	const counts = { questions: 4, worktrees: 3, working: 1, prs: 1, tasks: 2 }
	assert.deepEqual(
		tileMetaParts(counts).map(part => part.text),
		['4 questions', '3 worktrees, 1 agent working', '1 PR', '2 tasks'],
	)
	assert.equal(tileMetaParts(counts)[0]?.attention, true)
	assert.equal(tileMetaParts(counts)[0]?.words, '4 questions for you')
	// Every worktree's agent working says only that; none working says only the worktrees.
	assert.deepEqual(
		tileMetaParts({ questions: 1, worktrees: 2, working: 2, prs: 2, tasks: 1 }).map(part => part.text),
		['1 question', '2 agents working', '2 PRs', '1 task'],
	)
	assert.deepEqual(
		tileMetaParts({ questions: 0, worktrees: 1, working: 0, prs: 0, tasks: 0 }).map(part => part.text),
		['1 worktree'],
	)
	assert.deepEqual(
		tileMetaParts(counts, 'actionable').map(part => part.text),
		['4 questions for you'],
	)
	assert.deepEqual(tileMetaParts({ ...counts, questions: 0 }, 'actionable'), [])
	assert.deepEqual(
		tileMetaParts(counts, 'glyph-words').map(part => part.text),
		['? 4 questions', '⎇ 3 worktrees, 1 agent working', '◇ 1 PR', '□ 2 tasks'],
	)
	assert.equal(foldQuestions(1), '1 question')
	assert.equal(foldQuestions(2, 'actionable'), '2 questions for you')
})

test('decisionMeta: who decided first, the writer as "via" only when someone else decided', () => {
	const { decisionMeta } = modelModule as unknown as Model
	assert.equal(
		decisionMeta({ by: 'dispecer', decidedBy: 'Jakub', source: '' }, 'Today'),
		'Jakub · Today · via dispecer',
	)
	assert.equal(
		decisionMeta({ by: 'Jakub', decidedBy: '', source: 'call 4. 12.' }, 'Dec 4'),
		'Jakub · Dec 4 · call 4. 12.',
	)
	// Older daemons and the phone's projection send no decidedBy.
	assert.equal(decisionMeta({ by: 'dispecer', source: 'Jakub → agent' }, 'Today'), 'dispecer · Today · Jakub → agent')
})
