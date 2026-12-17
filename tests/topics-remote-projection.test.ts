import assert from 'node:assert/strict'
import test from 'node:test'
import {
	TOPICS_CLOSED_MAX,
	TOPICS_DETAIL_BYTES,
	TOPICS_EVENTS_MAX,
	TOPICS_LIST_BYTES,
	TOPICS_LIST_MAX,
	TOPICS_LIVE_MAX,
	TOPICS_QUESTIONS_MAX,
	TOPICS_VISUALS_MAX,
	remoteTopicDetailSchema,
	remoteTopicListSchema,
} from '../src/remote/topics-protocol.js'
import {
	EMPTY_TOPIC_LIVE,
	TOPIC_LIMITS,
	type Topic,
	type TopicCounts,
	type TopicDetail,
	type TopicEvent,
	type TopicLive,
	type TopicQuestion,
	type TopicSummary,
	type TopicVisual,
	toTopicSummary,
} from '../src/topics/contract.js'
import { projectRemoteTopicDetail, projectRemoteTopicList } from '../src/topics/remote-projection.js'

const NOW = new Date('2026-12-09T10:00:00.000Z')
const minutes = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString()

let nextId = 1
function topic(patch: Partial<Topic> = {}): Topic {
	const id = patch.id ?? nextId++
	return {
		id,
		slug: `topic-${id}`,
		title: `Topic ${id}`,
		area: 'JVS',
		status: 'active',
		state: 'Spec done.\nImplementation not started.',
		next: 'Write P6',
		turnOverride: null,
		waitingOn: '',
		createdAt: minutes(600),
		updatedAt: minutes(60),
		...patch,
	}
}

const NO_COUNTS: TopicCounts = { questionsForJakub: 0, questionsForOthers: 0, decisions: 0, links: 0 }

function summary(t: Topic, counts: Partial<TopicCounts> = {}, live: Partial<TopicLive> = {}): TopicSummary {
	return toTopicSummary(t, { ...NO_COUNTS, ...counts }, { ...EMPTY_TOPIC_LIVE, ...live })
}

function question(patch: Partial<TopicQuestion> = {}): TopicQuestion {
	const id = patch.id ?? nextId++
	return {
		id,
		topicId: 1,
		text: `Question ${id}?`,
		for: 'jakub',
		source: 'P6',
		state: 'open',
		answer: null,
		signalId: 99,
		askedBy: 'dispatcher',
		askedAt: minutes(30),
		resolvedAt: null,
		resolvedBy: null,
		terminal: null,
		delivery: null,
		links: [],
		...patch,
	}
}

function event(patch: Partial<TopicEvent> = {}): TopicEvent {
	const id = patch.id ?? nextId++
	return { id, topicId: 1, at: minutes(id), kind: 'note', text: `Event ${id}`, context: '', source: 'Jakub', ...patch }
}

function detail(s: TopicSummary, patch: Partial<Omit<TopicDetail, keyof TopicSummary>> = {}): TopicDetail {
	return { ...s, questions: [], decisions: [], links: [], events: [], visuals: [], ...patch }
}

const LIVE: Partial<TopicLive> = {
	worktrees: [
		{ name: 'P6 údržba', branch: 'proposal/p6', repo: 'crane', column: 'Human', columnTurn: 'jakub', working: false },
		{ name: 'P7', branch: 'feat/p7', repo: 'crane', column: 'Agent', columnTurn: 'agent', working: true },
		{ name: 'P8', branch: 'feat/p8', repo: 'crane', column: null, columnTurn: null, working: false },
	],
	pullRequests: [
		{
			url: 'https://github.com/contember/crane/pull/12',
			repo: 'crane',
			number: 12,
			title: 'P6',
			state: 'open',
			draft: true,
		},
		{
			url: 'https://github.com/contember/crane/pull/13',
			repo: 'crane',
			number: 13,
			title: 'P5',
			state: 'merged',
			draft: false,
		},
		{
			url: 'https://github.com/contember/crane/pull/14',
			repo: 'crane',
			number: 14,
			title: 'P4',
			state: null,
			draft: false,
		},
		{
			url: 'https://evil.example/contember/crane/pull/15',
			repo: 'crane',
			number: 15,
			title: 'Evil',
			state: 'open',
			draft: false,
		},
		{
			url: 'https://github.com/contember/crane/pull/16/files',
			repo: 'crane',
			number: 16,
			title: 'X',
			state: 'open',
			draft: false,
		},
		{
			url: 'https://github.com/contember/crane/issues/17',
			repo: 'crane',
			number: 17,
			title: 'Y',
			state: 'closed',
			draft: false,
		},
	],
	tasks: [
		{ id: 'secret-task-id', title: 'Fix the invoice', status: 'In progress', url: 'https://clientcare.example/t/1' },
	],
	asks: 2,
	observedAt: minutes(1),
	unavailable: ['GitHub'],
}

test('list: done topics left out, Jakub first then newest update, counts like the desktop tiles', () => {
	const quiet = summary(topic({ slug: 'quiet', updatedAt: minutes(1) }))
	const mine = summary(topic({ slug: 'mine', updatedAt: minutes(500) }), { questionsForJakub: 3 }, LIVE)
	const done = summary(topic({ slug: 'old', status: 'done' }))
	const list = projectRemoteTopicList({ topics: [quiet, done, mine], observedAt: minutes(2), now: NOW })
	remoteTopicListSchema.parse(list)
	assert.deepEqual(
		list.topics.map(t => t.slug),
		['mine', 'quiet'],
	)
	assert.equal(list.omitted, 0)
	assert.equal(list.observedAt, minutes(2))
	assert.equal(list.generatedAt, NOW.toISOString())
	const first = list.topics[0]
	assert.equal(first?.turn, 'jakub')
	assert.equal(first?.turnText, mine.turn.text)
	// 3 questions + 2 live asks; 3 worktrees, 1 working; open PRs: #12, #14 (unknown counts), #15 #16 too
	// (counts follow the desktop tiles, which count every observed PR not merged/closed).
	assert.deepEqual(
		{
			questions: first?.questions,
			worktrees: first?.worktrees,
			working: first?.working,
			pullRequests: first?.pullRequests,
			tasks: first?.tasks,
		},
		{ questions: 5, worktrees: 3, working: 1, pullRequests: 4, tasks: 1 },
	)
	assert.ok(!JSON.stringify(list).includes('secret-task-id'))
	// Closed topics ride along separately, for the "N closed" fold.
	assert.deepEqual(
		list.closed?.map(t => t.slug),
		['old'],
	)
	assert.equal(list.closedCount, 1)
})

test('list: closed topics newest first, capped at TOPICS_CLOSED_MAX, all of them counted', () => {
	const closed = Array.from({ length: TOPICS_CLOSED_MAX + 5 }, (_, index) =>
		summary(topic({ slug: `done-${index}`, status: 'done', updatedAt: minutes(index) })),
	)
	const list = projectRemoteTopicList({ topics: closed, observedAt: null, now: NOW })
	remoteTopicListSchema.parse(list)
	assert.equal(list.topics.length, 0)
	assert.equal(list.closed?.length, TOPICS_CLOSED_MAX)
	assert.equal(list.closedCount, TOPICS_CLOSED_MAX + 5)
	assert.equal(list.closed?.[0]?.slug, 'done-0')
})

test('list: capped at TOPICS_LIST_MAX with omitted counted', () => {
	const topics = Array.from({ length: TOPICS_LIST_MAX + 7 }, (_, i) =>
		summary(topic({ slug: `t-${i}`, updatedAt: minutes(i) })),
	)
	const list = projectRemoteTopicList({ topics, observedAt: null, now: NOW })
	remoteTopicListSchema.parse(list)
	assert.equal(list.topics.length, TOPICS_LIST_MAX)
	assert.equal(list.omitted, 7)
	assert.equal(list.observedAt, null)
	assert.equal(list.topics[0]?.slug, 't-0')
})

test('list: oversized and hostile strings are clipped so the schema accepts them, and the bytes fit', () => {
	const huge = 'ž'.repeat(5000)
	const topics = Array.from({ length: TOPICS_LIST_MAX }, (_, i) =>
		summary(
			topic({
				slug: `big-${i}`,
				title: `‮${huge}\nline`,
				area: huge,
				next: `${huge}\u0007`,
				waitingOn: huge,
				turnOverride: 'others',
				updatedAt: 'not-an-iso-but-very-long-'.repeat(4),
			}),
		),
	)
	const list = projectRemoteTopicList({ topics, observedAt: 'x'.repeat(41), now: NOW })
	remoteTopicListSchema.parse(list)
	assert.ok(Buffer.byteLength(JSON.stringify({ data: list })) <= TOPICS_LIST_BYTES)
	assert.equal(list.topics.length + list.omitted, TOPICS_LIST_MAX)
	assert.ok(list.omitted > 0, 'rows that would not fit are counted, not cut')
	const row = list.topics[0]
	assert.ok(row)
	assert.equal(row.title.length, TOPIC_LIMITS.title)
	assert.ok(!row.title.includes('‮') && !row.title.includes('\n'))
	assert.equal(row.updatedAt, NOW.toISOString())
	assert.equal(list.observedAt, null)
})

test('detail: open questions only (oldest first), live data filtered, no link refs or task ids', () => {
	const t = topic({ slug: 'udrzba', waitingOn: 'JVS' })
	const s = summary(t, { questionsForJakub: 1, questionsForOthers: 1 }, LIVE)
	const projected = projectRemoteTopicDetail(
		detail(s, {
			questions: [
				question({ id: 501, askedAt: minutes(10), text: 'Newer?' }),
				question({ id: 500, askedAt: minutes(20), for: 'others', text: 'Older?' }),
				question({ id: 502, state: 'answered', answer: 'Yes' }),
				question({ id: 503, state: 'dropped' }),
			],
			decisions: [
				{
					id: 1,
					topicId: 1,
					text: 'Old',
					question: '',
					questionId: null,
					decidedBy: '',
					by: 'Jakub',
					at: minutes(300),
					source: '',
					createdAt: minutes(300),
				},
				{
					id: 2,
					topicId: 1,
					text: 'New',
					question: 'Which one?',
					questionId: 7,
					decidedBy: 'Jakub',
					by: 'dispecer',
					at: minutes(3),
					source: 'call',
					createdAt: minutes(3),
				},
			],
			links: [
				{ id: 1, topicId: 1, kind: 'doc', ref: '/Users/jakub/vault/secret.md', label: 'Spec', createdAt: minutes(5) },
				{ id: 2, topicId: 1, kind: 'meeting', ref: 'https://meet.example/abc', label: 'Call', createdAt: minutes(5) },
				{ id: 3, topicId: 1, kind: 'branch', ref: '*udrzba*', label: '', createdAt: minutes(5) },
			],
			events: [
				event({ id: 900, at: minutes(50) }),
				event({ id: 901, at: minutes(5), kind: 'decision', text: 'New', context: 'Which one?' }),
			],
		}),
		NOW,
	)
	assert.ok(projected)
	remoteTopicDetailSchema.parse(projected)
	// The question and who decided ride along only when said, so an older host's strict schema still reads the rest.
	assert.deepEqual(projected.decisions[0], {
		text: 'New',
		question: 'Which one?',
		decidedBy: 'Jakub',
		by: 'dispecer',
		at: minutes(3),
		source: 'call',
	})
	assert.ok(!('question' in (projected.decisions[1] ?? {})))
	assert.ok(!('decidedBy' in (projected.decisions[1] ?? {})))
	assert.equal(projected.events[0]?.context, 'Which one?')
	assert.ok(!('context' in (projected.events[1] ?? {})))
	assert.deepEqual(
		projected.questions.map(q => [q.id, q.for]),
		[
			[500, 'others'],
			[501, 'jakub'],
		],
	)
	assert.deepEqual(
		projected.decisions.map(d => d.text),
		['New', 'Old'],
	)
	assert.deepEqual(
		projected.events.map(e => e.id),
		[901, 900],
	)
	assert.equal(projected.waitingOn, 'JVS')
	assert.equal(projected.state, 'Spec done.\nImplementation not started.')
	assert.deepEqual(
		projected.worktrees.map(w => [w.name, w.column, w.attention, w.working]),
		[
			['P6 údržba', 'Human', true, false],
			['P7', 'Agent', false, true],
			['P8', null, false, false],
		],
	)
	assert.deepEqual(
		projected.pullRequests.map(pr => pr.number),
		[12, 13, 14],
	)
	assert.deepEqual(projected.tasks, [{ title: 'Fix the invoice', status: 'In progress' }])
	assert.deepEqual(projected.unavailable, ['GitHub'])
	assert.deepEqual(projected.counts, { questions: 3, worktrees: 3, working: 1, pullRequests: 4, tasks: 1 })
	const wire = JSON.stringify(projected)
	for (const leak of ['secret.md', 'meet.example', '*udrzba*', 'secret-task-id', 'clientcare.example', 'evil.example'])
		assert.ok(!wire.includes(leak), leak)
	assert.ok(!('signalId' in (projected.questions[0] ?? {})))
})

test('detail: caps questions (Jakub kept first), events and decisions; every string within its bound', () => {
	const huge = 'ž'.repeat(5000)
	const s = summary(
		topic({ slug: 'big', state: huge, title: huge }),
		{},
		{
			...LIVE,
			worktrees: Array.from({ length: 40 }, (_, i) => ({
				name: huge,
				branch: huge,
				repo: huge,
				column: huge,
				columnTurn: null,
				working: false,
			})),
			tasks: Array.from({ length: 40 }, () => ({ id: 'x', title: huge, status: huge, url: null })),
			unavailable: Array.from({ length: 20 }, () => huge),
		},
	)
	const others = Array.from({ length: TOPICS_QUESTIONS_MAX }, (_, i) =>
		question({ id: 1000 + i, for: 'others', askedAt: minutes(500 - i), text: huge, source: huge, askedBy: huge }),
	)
	const mine = Array.from({ length: 5 }, (_, i) => question({ id: 2000 + i, askedAt: minutes(10 - i), text: huge }))
	const projected = projectRemoteTopicDetail(
		detail(s, {
			questions: [...others, ...mine],
			decisions: Array.from({ length: 200 }, (_, i) => ({
				id: i + 1,
				topicId: 1,
				text: huge,
				by: huge,
				at: minutes(i),
				source: huge,
				createdAt: minutes(i),
			})),
			events: Array.from({ length: 300 }, (_, i) => event({ id: 3000 + i, at: minutes(i), text: huge, source: huge })),
		}),
		NOW,
	)
	assert.ok(projected)
	remoteTopicDetailSchema.parse(projected)
	assert.ok(Buffer.byteLength(JSON.stringify({ data: { topic: projected } })) <= TOPICS_DETAIL_BYTES)
	assert.ok(projected.events.length <= TOPICS_EVENTS_MAX)
	// Over the byte cap the oldest history goes first: what is left is the newest.
	assert.equal(projected.events[0]?.id ?? 3000, 3000)
	assert.ok(projected.questions.length <= TOPICS_QUESTIONS_MAX)
	assert.equal(projected.openQuestionIds?.length, others.length + mine.length, 'every open question named')
	assert.equal(projected.title.length, TOPIC_LIMITS.title)
})

test('detail: Jakub questions survive the count cap', () => {
	const s = summary(topic({ slug: 'many' }))
	const others = Array.from({ length: TOPICS_QUESTIONS_MAX }, (_, i) =>
		question({ id: 4000 + i, for: 'others', askedAt: minutes(500 - i) }),
	)
	const mine = question({ id: 5000, askedAt: minutes(1) })
	const projected = projectRemoteTopicDetail(detail(s, { questions: [...others, mine] }), NOW)
	assert.ok(projected)
	assert.equal(projected.questions.length, TOPICS_QUESTIONS_MAX)
	assert.equal(projected.questions.at(-1)?.id, 5000)
	assert.equal(projected.questions.filter(q => q.for === 'others').length, TOPICS_QUESTIONS_MAX - 1)
	// The page cannot carry every open question: it names them all, so closing it drops exactly those.
	assert.deepEqual(
		[...(projected.openQuestionIds ?? [])].sort((a, b) => a - b),
		[...others.map(q => q.id), 5000].sort((a, b) => a - b),
	)
	remoteTopicDetailSchema.parse(projected)
	// Every open question shown: no list.
	const few = projectRemoteTopicDetail(detail(s, { questions: [mine] }), NOW)
	assert.equal(few?.openQuestionIds, undefined)
})

// ---------- visuals (docs/plans/topics/visuals.md §7) ----------

const SHA = 'a'.repeat(64)
function visual(patch: Partial<TopicVisual> = {}): TopicVisual {
	const id = patch.id ?? nextId++
	return {
		id,
		topicId: 1,
		questionId: null,
		kind: 'image',
		label: `Visual ${id}`,
		url: null,
		image: { type: 'png', width: 1280, height: 800, bytes: 48_000, sha256: SHA },
		key: '',
		hiddenAt: null,
		replacedBy: null,
		embeddable: false,
		by: 'dispatcher',
		createdAt: minutes(id),
		...patch,
	}
}

test('visuals: shown images with their size and hash, pages linked only off the Mac, newest first', () => {
	const t = topic()
	const q = question({ id: 501 })
	const image = visual({ id: 900, questionId: 501, createdAt: minutes(1) })
	const tailnet = visual({
		id: 901,
		kind: 'page',
		image: null,
		url: 'https://mac.example.ts.net:6006/?path=/story/x',
		label: '',
		embeddable: true,
		createdAt: minutes(2),
	})
	const local = visual({
		id: 902,
		kind: 'page',
		image: null,
		url: 'http://localhost:6006/',
		embeddable: true,
		createdAt: minutes(3),
	})
	const hidden = visual({ id: 903, hiddenAt: minutes(1), createdAt: minutes(0) })
	const bad = visual({ id: 904, image: { type: 'png', width: 1, height: 1, bytes: 10, sha256: 'nope' } })
	const projected = projectRemoteTopicDetail(
		detail(summary(t), { questions: [q], visuals: [local, hidden, tailnet, bad, image] }),
		NOW,
	)
	assert.ok(projected)
	remoteTopicDetailSchema.parse(projected)
	assert.deepEqual(projected.visuals, [
		{
			id: 900,
			label: 'Visual 900',
			question: 501,
			kind: 'image',
			width: 1280,
			height: 800,
			bytes: 48_000,
			sha256: SHA,
		},
		{ id: 901, label: '', kind: 'page', url: 'https://mac.example.ts.net:6006/?path=/story/x' },
		{ id: 902, label: 'Visual 902', kind: 'page' },
	])
})

test('visuals: none shown sends no key (older hosts reject it); many are capped', () => {
	const none = projectRemoteTopicDetail(detail(summary(topic()), { visuals: [visual({ hiddenAt: minutes(1) })] }), NOW)
	assert.ok(none)
	assert.equal('visuals' in none, false)
	const many = Array.from({ length: TOPICS_VISUALS_MAX + 5 }, () => visual())
	const capped = projectRemoteTopicDetail(detail(summary(topic()), { visuals: many }), NOW)
	assert.equal(capped?.visuals?.length, TOPICS_VISUALS_MAX)
	assert.ok(remoteTopicDetailSchema.safeParse(capped).success)
})

test('visuals: the schema refuses a loopback page URL, an image with a URL and a page with image fields', () => {
	const base = projectRemoteTopicDetail(detail(summary(topic())), NOW)
	assert.ok(base)
	const page = { id: 1, kind: 'page', label: '' }
	const imageFields = { width: 2, height: 2, bytes: 10, sha256: SHA }
	for (const visuals of [
		[{ ...page, url: 'http://localhost:6006/' }],
		[{ ...page, url: 'http://127.0.0.1:6006/' }],
		[{ ...page, url: 'http://[::1]/' }],
		[{ ...page, url: 'https://user:pw@x.ts.net/' }],
		[{ ...page, ...imageFields }],
		[{ id: 1, kind: 'image', label: '', ...imageFields, url: 'https://x.ts.net/' }],
		[{ id: 1, kind: 'image', label: '', width: 2, height: 2 }],
		[{ id: 1, kind: 'image', label: '', ...imageFields, width: 10_000, height: 10_000 }],
	])
		assert.equal(remoteTopicDetailSchema.safeParse({ ...base, visuals }).success, false, JSON.stringify(visuals))
	assert.ok(remoteTopicDetailSchema.safeParse({ ...base, visuals: [{ ...page, url: 'https://x.ts.net/' }] }).success)
})

test('visuals: over the byte cap they go after history and decisions, oldest first', () => {
	const events = Array.from({ length: TOPICS_EVENTS_MAX }, () =>
		event({ text: 'x'.repeat(TOPIC_LIMITS.eventText - 10) }),
	)
	const visuals = Array.from({ length: TOPICS_VISUALS_MAX }, () =>
		visual({ label: 'v'.repeat(TOPIC_LIMITS.visualLabel) }),
	)
	const decisions = Array.from({ length: 60 }, (_, index) => ({
		id: index + 1,
		topicId: 1,
		text: 'd'.repeat(TOPIC_LIMITS.decision - 10),
		question: '',
		questionId: null,
		decidedBy: '',
		by: 'Jakub',
		at: minutes(index),
		source: '',
		createdAt: minutes(index),
	}))
	const projected = projectRemoteTopicDetail(detail(summary(topic()), { events, decisions, visuals }), NOW)
	assert.ok(projected)
	assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= TOPICS_DETAIL_BYTES)
	assert.equal(projected.visuals?.length, TOPICS_VISUALS_MAX, 'history goes first')
	assert.ok(projected.events.length < TOPICS_EVENTS_MAX)
})

test('detail: over the byte cap the topic references go first (the page no longer shows them)', () => {
	const events = Array.from({ length: TOPICS_EVENTS_MAX }, () =>
		event({ text: 'x'.repeat(TOPIC_LIMITS.eventText - 10) }),
	)
	const links = Array.from({ length: 40 }, (_, index) => ({
		id: index + 1,
		topicId: 1,
		kind: 'url' as const,
		ref: `https://example.com/${'p'.repeat(1500)}/${index}`,
		label: 'r'.repeat(80),
		createdAt: minutes(index),
	}))
	const projected = projectRemoteTopicDetail(detail(summary(topic()), { events, links }), NOW)
	assert.ok(projected)
	assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= TOPICS_DETAIL_BYTES)
	// Every history entry stays: the references alone made room (before 2026-12-17 history went first).
	assert.equal(projected.events.length, TOPICS_EVENTS_MAX)
	assert.ok((projected.references?.length ?? 0) < TOPICS_LIVE_MAX, 'some references were dropped')
	remoteTopicDetailSchema.parse(projected)
})
