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
	tileCounts,
	topicsByArea,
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
