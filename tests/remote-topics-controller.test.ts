// The phone's Topics controller (app/src/renderer/remote/topics-controller.ts) over the fixture host
// and scripted transports: shown-only polling, page reads, answer admission and fences, retirement.
// Pure browser code run in Node; no host or daemon.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import controllerModule from '../app/src/renderer/remote/topics-controller.js'
import type { TopicsClock } from '../app/src/renderer/remote/topics-controller.js'
import fixtureModule from '../app/src/renderer/remote/topics-fixture.js'
import transportModule from '../app/src/renderer/remote/transport.js'
import type { RemoteTransport } from '../app/src/renderer/remote/transport.js'
import type { RemoteTopicResponse } from '../src/remote/topics-protocol.js'

const {
	RemoteTopicsController,
	remoteTopicsByArea,
	remoteTopicHistory,
	topicAnswerKey,
	topicVisualKey,
	topicWriteKey,
} = controllerModule
const { enableTopicsFixture } = fixtureModule
const { RemoteAccessError, RemoteTopicsError } = transportModule

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((done, fail) => {
		resolve = done
		reject = fail
	})
	return { promise, resolve, reject }
}

function manualClock() {
	const due = new Map<number, () => void>()
	let next = 0
	const clock: TopicsClock = {
		set: callback => {
			next++
			due.set(next, callback)
			return next as unknown as ReturnType<typeof setTimeout>
		},
		clear: handle => {
			due.delete(handle as unknown as number)
		},
		hidden: () => false,
	}
	return {
		clock,
		pending: () => due.size,
		async tick() {
			const callbacks = [...due.values()]
			due.clear()
			for (const callback of callbacks) callback()
			await setImmediate()
			await setImmediate()
		},
	}
}

function fixtureTransport() {
	const transport = {} as RemoteTransport
	const fixture = enableTopicsFixture(transport, { latencyMs: 0 })
	return { transport, fixture }
}

async function ready() {
	const { transport, fixture } = fixtureTransport()
	const time = manualClock()
	const controller = new RemoteTopicsController(transport, time.clock)
	controller.connect()
	await time.tick()
	return { transport, fixture, time, controller }
}

test('one initial read tells whether the host has Topics; polling runs only while shown', async () => {
	const { transport, time, controller } = await ready()
	assert.equal(controller.getSnapshot().status, 'ready')
	assert.ok((controller.getSnapshot().response?.topics.length ?? 0) > 0)
	assert.equal(time.pending(), 0, 'nothing reads again while the destination is not shown')
	let reads = 0
	const read = transport.topics
	assert.ok(read)
	transport.topics = signal => {
		reads++
		return read(signal)
	}
	controller.setShown(true)
	await time.tick()
	assert.equal(reads, 1)
	assert.equal(time.pending(), 1, 'the next read waits 5 s')
	controller.setShown(false)
	await time.tick()
	assert.equal(reads, 1)
})

test('a host without the members is unsupported; 404 on the list makes it so; 401 retires', async () => {
	const bare = new RemoteTopicsController({} as RemoteTransport, manualClock().clock)
	assert.equal(bare.getSnapshot().status, 'unsupported')
	for (const [status, expected] of [
		[404, 'unsupported'],
		[401, 'access-ended'],
		[403, 'access-ended'],
	] as const) {
		const time = manualClock()
		const transport = {
			topics: async () => Promise.reject(new RemoteAccessError(status)),
		} as unknown as RemoteTransport
		const controller = new RemoteTopicsController(transport, time.clock)
		controller.connect()
		await time.tick()
		assert.equal(controller.getSnapshot().status, expected)
	}
})

test('an answer is admitted once, applies the returned page and refuses a second send', async () => {
	const { controller, fixture } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	const page = controller.detail('udrzba')
	assert.ok(page)
	const question = page.questions.find(value => value.for === 'jakub')
	assert.ok(question)
	assert.equal(controller.answer('udrzba', question.id, '   '), false, 'empty is refused')
	const sent = controller.answer('udrzba', question.id, ' Ano ')
	assert.notEqual(sent, false)
	assert.equal(controller.answer('udrzba', question.id, 'Ano'), false, 'one in flight')
	assert.equal(controller.getSnapshot().answers.get(topicAnswerKey('udrzba', question.id))?.status, 'sending')
	await sent
	assert.deepEqual(
		fixture.answers.map(value => value.text),
		['Ano'],
	)
	assert.equal(controller.getSnapshot().answers.size, 0)
	assert.ok(!controller.detail('udrzba')?.questions.some(value => value.id === question.id))
})

test('a status change is sent with the status on screen, once, and applies the returned page', async () => {
	const { controller, fixture } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	assert.equal(controller.detail('udrzba')?.status, 'active')
	assert.equal(controller.setStatus('udrzba', 'active'), false, 'no change')
	const open = controller.detail('udrzba')?.questions.map(question => question.id) ?? []
	assert.ok(open.length > 0, 'the fixture topic has open questions')
	assert.equal(controller.setStatus('udrzba', 'paused', undefined, open), false, 'drops only with a close')
	// Closing with open questions refuses (the daemon's guard) and changes nothing.
	const refused = await controller.setStatus('udrzba', 'done')
	assert.ok(refused && refused.status === 'failed')
	assert.equal(controller.detail('udrzba')?.status, 'active')
	controller.clearStatus('udrzba')
	const sent = controller.setStatus('udrzba', 'done', undefined, open)
	assert.notEqual(sent, false)
	assert.equal(controller.setStatus('udrzba', 'paused'), false, 'one in flight')
	assert.equal(controller.getSnapshot().statusChanges.get('udrzba')?.status, 'sending')
	await sent
	assert.deepEqual(
		fixture.statusChanges.map(value => [value.slug, value.status, value.from, value.dropOpen]),
		[
			['udrzba', 'done', 'active', undefined],
			['udrzba', 'done', 'active', open],
		],
	)
	assert.equal(controller.getSnapshot().statusChanges.size, 0)
	assert.equal(controller.detail('udrzba')?.status, 'done')
})

test('an unknown status change is never retried; clearing it re-reads the page', async () => {
	const { controller, transport } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	let calls = 0
	transport.setTopicStatus = async () => {
		calls++
		throw new RemoteTopicsError(504, 'unknown')
	}
	const failure = await controller.setStatus('udrzba', 'paused')
	assert.ok(failure && failure.status === 'unknown')
	assert.equal(calls, 1)
	assert.equal(controller.setStatus('udrzba', 'paused'), false, 'blocked until acknowledged')
	controller.clearStatus('udrzba')
	assert.equal(controller.getSnapshot().statusChanges.size, 0)
	assert.equal(calls, 1)
})

test("Jakub's own write is admitted once, refuses text the daemon would cut, and keeps an edit made meanwhile", async () => {
	const { controller, fixture } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	const key = topicWriteKey('udrzba')
	assert.equal(controller.write('udrzba', '   ', 'note'), false, 'nothing written')
	assert.equal(controller.write('udrzba', 'x'.repeat(1001), 'note'), false, 'too long')
	const thirteen = Array.from({ length: 13 }, (_, i) => `- ${i}`).join('\n')
	assert.equal(controller.write('udrzba', thirteen, 'decision'), false, 'a decision keeps 12 lines')
	controller.setDraft(key, 'Nejdřív P1.')
	const sent = controller.write('udrzba', ' Nejdřív P1. ', 'note')
	assert.notEqual(sent, false)
	assert.equal(controller.write('udrzba', 'again', 'note'), false, 'one in flight')
	// Jakub keeps typing while it goes: his newer text stays.
	controller.setDraft(key, 'Nejdřív P1. A pak')
	const outcome = await sent
	assert.equal(outcome?.status, 'sent')
	assert.deepEqual(
		fixture.writes.map(value => [value.slug, value.text, value.as]),
		[['udrzba', 'Nejdřív P1.', 'note']],
	)
	assert.equal(controller.draft(key), 'Nejdřív P1. A pak')
	assert.equal(controller.detail('udrzba')?.events[0]?.text, 'Nejdřív P1.')
	// A recorded write does not block the next one.
	const decided = await controller.write('udrzba', thirteen.split('\n').slice(0, 12).join('\n'), 'decision')
	assert.equal(decided?.status, 'sent')
	assert.equal(fixture.writes.length, 2)
})

test('an unknown write is never retried; clearing it re-reads the page', async () => {
	const { controller, transport } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	let calls = 0
	transport.writeTopic = async () => {
		calls++
		throw new RemoteTopicsError(504, 'unknown')
	}
	controller.setDraft(topicWriteKey('udrzba'), 'Jednou.')
	const failure = await controller.write('udrzba', 'Jednou.', 'note')
	assert.ok(failure && failure.status === 'unknown')
	assert.equal(controller.write('udrzba', 'Jednou.', 'note'), false, 'blocked until checked')
	assert.equal(controller.draft(topicWriteKey('udrzba')), 'Jednou.', 'the text stays')
	controller.clearWrite('udrzba')
	assert.equal(controller.getSnapshot().writes.size, 0)
	assert.equal(calls, 1)
})

test('an unknown answer is never retried; a stale one re-reads the page', async () => {
	const { transport, controller, fixture } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	const ids = controller
		.detail('udrzba')
		?.questions.filter(value => value.for === 'jakub')
		.map(value => value.id)
	assert.ok(ids && ids.length >= 2)
	const [first, second] = ids as [number, number]
	fixture.next.unknown = true
	const result = await controller.answer('udrzba', first, 'a')
	assert.equal(result ? result.status : null, 'unknown')
	assert.equal(controller.answer('udrzba', first, 'a'), false)
	let reads = 0
	const readTopic = transport.topic
	assert.ok(readTopic)
	transport.topic = (slug, signal) => {
		reads++
		return readTopic(slug, signal)
	}
	controller.clearAnswer('udrzba', first)
	assert.equal(controller.getSnapshot().answers.size, 0, 'Clear forgets it; nothing is sent again by itself')
	assert.equal(reads, 1, 'Answer again reads the topic again')
	fixture.next.stale = true
	const stale = await controller.answer('udrzba', second, 'b')
	assert.equal(stale ? stale.status : null, 'failed')
	await setImmediate()
	assert.ok(!controller.detail('udrzba')?.questions.some(value => value.id === second))
	assert.equal(fixture.answers.length, 2)
})

test('a page read older than an answer does not put the answered question back', async () => {
	const { transport, controller } = await ready()
	controller.setOpen('udrzba')
	await setImmediate()
	const before = controller.detail('udrzba')
	assert.ok(before)
	const question = before.questions.find(value => value.for === 'jakub')
	assert.ok(question)
	const slow = deferred<RemoteTopicResponse>()
	const read = transport.topic
	transport.topic = () => slow.promise
	controller.retryDetail('udrzba')
	transport.topic = read
	await controller.answer('udrzba', question.id, 'Ano')
	slow.resolve({ hostEpoch: 'x', canAnswer: true, topic: before })
	await setImmediate()
	assert.ok(!controller.detail('udrzba')?.questions.some(value => value.id === question.id))
})

test('a 401 on an answer retires; a read-only grant admits nothing', async () => {
	const { transport, controller } = await ready()
	transport.answerTopic = async () => Promise.reject(new RemoteAccessError(401))
	await controller.answer('udrzba', 101, 'x')
	assert.equal(controller.getSnapshot().status, 'access-ended')
	const readOnly = {} as RemoteTransport
	enableTopicsFixture(readOnly, { latencyMs: 0, readOnly: true })
	const time = manualClock()
	const reader = new RemoteTopicsController(readOnly, time.clock)
	reader.connect()
	await time.tick()
	assert.equal(reader.getSnapshot().canAnswer, false)
	assert.equal(reader.answer('udrzba', 101, 'x'), false)
	assert.ok(new RemoteTopicsError(409, 'stale') instanceof RemoteAccessError)
})

test('areas sort with Other last; history filters and groups by day', async () => {
	const { controller } = await ready()
	const topics = controller.getSnapshot().response?.topics ?? []
	const areas = remoteTopicsByArea(topics).map(group => group.area)
	assert.ok(areas.length > 0)
	if (areas.includes('Other')) assert.equal(areas.at(-1), 'Other')
	controller.setOpen('udrzba')
	await setImmediate()
	const events = controller.detail('udrzba')?.events ?? []
	const all = remoteTopicHistory(events, 0, Date.now())
	assert.equal(
		all.reduce((sum, day) => sum + day.events.length, 0),
		events.length,
	)
})

// ---------- visuals: image bytes as blob: URLs for the open topic only ----------

function countingUrls() {
	const live = new Set<string>()
	const revoked: string[] = []
	let next = 0
	return {
		live,
		revoked,
		urls: {
			create: () => {
				const url = `blob:fixture/${++next}`
				live.add(url)
				return url
			},
			revoke: (url: string) => {
				assert.ok(live.delete(url), `revoked once: ${url}`)
				revoked.push(url)
			},
		},
	}
}

async function settle(rounds = 6) {
	for (let round = 0; round < rounds; round++) await setImmediate()
}

test("visuals: the open topic's images become blob URLs; closing the topic revokes every one", async () => {
	const transport = {} as RemoteTransport
	const fixture = enableTopicsFixture(transport, { latencyMs: 0, visuals: true })
	const time = manualClock()
	const blobs = countingUrls()
	const controller = new RemoteTopicsController(transport, time.clock, blobs.urls)
	controller.connect()
	await time.tick()
	controller.setOpen('udrzba')
	// The fixture's image bytes come from real async work (no fixed turn count holds on a loaded machine).
	const loaded = () => {
		const images = controller.getSnapshot().images
		return images.size === 4 && [...images.values()].every(image => image.status === 'ready')
	}
	for (let round = 0; round < 500 && !loaded(); round++) await settle(1)
	const page = controller.detail('udrzba')
	const shots = (page?.visuals ?? []).filter(visual => visual.kind === 'image')
	assert.equal(shots.length, 4)
	assert.ok(
		shots.some(visual => visual.question !== undefined),
		'a question carries its own images',
	)
	const images = controller.getSnapshot().images
	assert.equal(images.size, 4)
	for (const visual of shots) assert.equal(images.get(topicVisualKey('udrzba', visual))?.status, 'ready')
	assert.equal(blobs.live.size, 4)
	controller.setOpen('helm-temata')
	for (let round = 0; round < 500 && controller.getSnapshot().images.size > 0; round++) await settle(1)
	assert.equal(controller.getSnapshot().images.size, 0, 'another topic shows none of them')
	assert.equal(blobs.live.size, 0)
	assert.equal(blobs.revoked.length, 4)
	fixture.dispose()
})

test('visuals: at most three reads at once; a failure waits for Retry; disconnect and 401 drop every URL', async () => {
	const held: { id: number; done: ReturnType<typeof deferred<Blob>>; signal: AbortSignal }[] = []
	const visuals = Array.from({ length: 5 }, (_, index) => ({
		id: index + 1,
		kind: 'image' as const,
		label: `Shot ${index + 1}`,
		width: 10,
		height: 10,
		bytes: 10,
		sha256: String(index).repeat(64),
	}))
	const list = {
		generatedAt: '2026-12-09T10:00:00.000Z',
		topics: [],
		omitted: 0,
		observedAt: '2026-12-09T10:00:00.000Z',
		hostEpoch: 'epoch',
		canAnswer: true,
	}
	const page: RemoteTopicResponse = {
		hostEpoch: 'epoch',
		canAnswer: true,
		topic: {
			slug: 'udrzba',
			title: 'Údržba',
			area: '',
			status: 'active',
			turn: 'idle',
			turnText: 'Quiet',
			next: '',
			updatedAt: '2026-12-09T10:00:00.000Z',
			state: '',
			waitingOn: '',
			counts: { questions: 0, worktrees: 0, working: 0, pullRequests: 0, tasks: 0 },
			questions: [],
			decisions: [],
			events: [],
			worktrees: [],
			pullRequests: [],
			tasks: [],
			unavailable: [],
			visuals: [...visuals, { id: 9, kind: 'page', label: 'Storybook', url: 'https://x.example.ts.net/' }],
		},
	}
	const transport = {
		topics: async () => list,
		topic: async () => page,
		topicVisualImage: (_slug: string, id: number, signal: AbortSignal) => {
			const done = deferred<Blob>()
			held.push({ id, done, signal })
			return done.promise
		},
	} as unknown as RemoteTransport
	const time = manualClock()
	const blobs = countingUrls()
	const controller = new RemoteTopicsController(transport, time.clock, blobs.urls)
	const disconnect = controller.connect()
	await time.tick()
	controller.setOpen('udrzba')
	await settle()
	assert.equal(held.length, 3, 'three in flight, two wait')
	held[0]?.done.resolve(new Blob(['x']))
	held[1]?.done.reject(new RemoteTopicsError(503, 'unavailable'))
	await settle()
	assert.equal(held.length, 5)
	const key = (id: number) => topicVisualKey('udrzba', visuals[id - 1] as (typeof visuals)[number])
	const images = () => controller.getSnapshot().images
	assert.equal(images().get(key(1))?.status, 'ready')
	assert.equal(images().get(key(2))?.status, 'failed')
	assert.equal(images().size, 5, 'pages are not fetched')
	controller.retryImage(key(2))
	await settle()
	assert.equal(images().get(key(2))?.status, 'loading')
	assert.equal(held.length, 5, 'the retry waits for a free slot')
	held[2]?.done.resolve(new Blob(['x']))
	await settle()
	assert.equal(held.length, 6)
	assert.equal(held[5]?.id, 2)
	disconnect()
	assert.equal(blobs.live.size, 0, 'disconnect revokes')
	assert.ok(
		held.slice(3).every(read => read.signal.aborted),
		'and aborts what is still reading',
	)
	held[3]?.done.resolve(new Blob(['late']))
	await settle()
	assert.equal(blobs.live.size, 0, 'a late read makes no URL')

	const before = held.length
	controller.connect()
	await time.tick()
	await settle()
	const again = held.slice(before)
	assert.equal(again.length, 3, 'reconnecting reads the open page images again')
	again[0]?.done.resolve(new Blob(['x']))
	await settle()
	assert.ok(blobs.live.size > 0)
	again[1]?.done.reject(new RemoteAccessError(401))
	await settle()
	assert.equal(controller.getSnapshot().status, 'access-ended')
	assert.equal(controller.getSnapshot().images.size, 0)
	assert.equal(blobs.live.size, 0, '401 revokes every URL')
})
