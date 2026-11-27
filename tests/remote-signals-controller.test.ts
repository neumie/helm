// The phone's Signals controller (app/src/renderer/remote/signals-controller.ts) over a scripted
// transport: the unknown-write fence, retirement, and ordering of single-thread/seen results against
// write results. Pure browser code run in Node; no host, daemon or agent.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import controllerModule from '../app/src/renderer/remote/signals-controller.js'
import type { SignalsClock } from '../app/src/renderer/remote/signals-controller.js'
import fixtureModule from '../app/src/renderer/remote/signals-fixture.js'
import transportModule from '../app/src/renderer/remote/transport.js'
import type { RemoteTransport } from '../app/src/renderer/remote/transport.js'
import type { RemoteSignalThread, RemoteSignalsResponse } from '../src/remote/signals-protocol.js'

const { RemoteSignalsController, signalReplyWords, signalRowAge, signalCountText, remoteNeedsYouCount } =
	controllerModule
const { signalsFixtureThreads } = fixtureModule
const { RemoteAccessError, RemoteSignalsError } = transportModule

const EPOCH = '10000000-0000-4000-8000-000000000000'
const NOW = Date.parse('2026-11-27T10:00:00.000Z')

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: unknown) => void
	const promise = new Promise<T>((done, fail) => {
		resolve = done
		reject = fail
	})
	return { promise, resolve, reject }
}

/** Timers run only when the test says so; the page is never hidden. */
function manualClock() {
	const due: (() => void)[] = []
	const clock: SignalsClock = {
		set: callback => {
			due.push(callback)
			return due.length as unknown as ReturnType<typeof setTimeout>
		},
		clear: () => {},
		hidden: () => false,
	}
	return {
		clock,
		async tick() {
			const callbacks = due.splice(0)
			for (const callback of callbacks) callback()
			await setImmediate()
		},
	}
}

function ask(overrides: Partial<RemoteSignalThread> = {}): RemoteSignalThread {
	const thread = signalsFixtureThreads(NOW).find(value => value.id === 102)
	assert.ok(thread)
	return { ...thread, ...overrides }
}

function list(threads: RemoteSignalThread[]): RemoteSignalsResponse {
	return {
		generatedAt: new Date(NOW).toISOString(),
		threads,
		sources: [],
		omitted: 0,
		filteredCount: 0,
		hostEpoch: EPOCH,
		canAnswer: true,
		canReply: true,
	}
}

async function ready(transport: RemoteTransport) {
	const { clock, tick } = manualClock()
	const controller = new RemoteSignalsController(transport, clock)
	controller.connect()
	controller.setShown(true)
	await tick()
	assert.equal(controller.getSnapshot().status, 'ready')
	return { controller, tick }
}

function baseTransport(threads: RemoteSignalThread[]): RemoteTransport {
	return { signals: async () => list(threads) } as unknown as RemoteTransport
}

test('Check again keeps the unknown fence when the re-read fails, and lifts it only after a shown read', async () => {
	const transport = baseTransport([ask()])
	transport.replySignal = async () => {
		throw new RemoteSignalsError(504, 'unknown')
	}
	const reads: ReturnType<typeof deferred<{ thread: RemoteSignalThread; hostEpoch: string }>>[] = []
	transport.signalThread = () => {
		const read = deferred<{ thread: RemoteSignalThread; hostEpoch: string }>()
		reads.push(read)
		return read.promise
	}
	const { controller } = await ready(transport)
	const sent = controller.reply(102, 'Ano')
	assert.ok(sent)
	assert.equal((await sent).status, 'unknown')
	assert.equal(controller.reply(102, 'Ne'), false, 'unknown refuses another answer')

	// The host is still down: the fence stays, with words that say so.
	controller.check(102)
	reads.at(-1)?.reject(new RemoteSignalsError(0, 'unavailable'))
	await setImmediate()
	assert.equal(controller.getSnapshot().writes.get(102)?.status, 'unknown')
	assert.match(controller.getSnapshot().writes.get(102)?.message ?? '', /^Still not confirmed/)
	assert.equal(controller.reply(102, 'Ne'), false)

	// An answer for another host epoch is dropped, so it proves nothing either.
	controller.check(102)
	reads.at(-1)?.resolve({ thread: ask({ replyState: 'pending', reply: 'Ano' }), hostEpoch: randomOtherEpoch() })
	await setImmediate()
	assert.equal(controller.getSnapshot().writes.get(102)?.status, 'unknown')

	// A current read is shown: now the fence lifts and the thread says where the answer is.
	controller.check(102)
	reads.at(-1)?.resolve({ thread: ask({ replyState: 'pending', reply: 'Ano' }), hostEpoch: EPOCH })
	await setImmediate()
	assert.equal(controller.getSnapshot().writes.has(102), false)
	assert.equal(controller.thread(102)?.replyState, 'pending')
})

test('Check again never lifts the fence on a transport with no single-thread read', async () => {
	const transport = baseTransport([ask()])
	transport.closeSignal = async () => {
		throw new RemoteSignalsError(504, 'unknown')
	}
	const { controller } = await ready(transport)
	const closed = controller.done(102)
	assert.ok(closed)
	assert.equal((await closed).status, 'unknown')
	controller.check(102)
	await setImmediate()
	assert.equal(controller.getSnapshot().writes.get(102)?.status, 'unknown')
	assert.equal(controller.done(102), false)
})

test('a write that settles after access ended does not bring a row back', async () => {
	const transport = baseTransport([ask()])
	const reply = deferred<{ thread: RemoteSignalThread; hostEpoch: string }>()
	transport.replySignal = () => reply.promise
	transport.signalThread = async () => {
		throw new RemoteAccessError(401)
	}
	const { controller } = await ready(transport)
	const sent = controller.reply(102, 'Ano')
	assert.ok(sent)
	// A thread read answers 401 while the reply is in flight: the reader retires.
	controller.open(102)
	await setImmediate()
	assert.equal(controller.getSnapshot().status, 'access-ended')
	reply.resolve({ thread: ask({ replyState: 'pending', reply: 'Ano' }), hostEpoch: EPOCH })
	await sent
	const state = controller.getSnapshot()
	assert.equal(state.status, 'access-ended')
	assert.deepEqual(state.threads, [])
	assert.equal(state.writes.size, 0)
})

test('a failed write that settles after access ended republishes nothing either', async () => {
	const transport = baseTransport([ask()])
	const reply = deferred<{ thread: RemoteSignalThread; hostEpoch: string }>()
	transport.replySignal = () => reply.promise
	transport.signalThread = async () => {
		throw new RemoteAccessError(401)
	}
	const { controller } = await ready(transport)
	const sent = controller.reply(102, 'Ano')
	assert.ok(sent)
	controller.open(102)
	await setImmediate()
	reply.reject(new RemoteSignalsError(503, 'unavailable'))
	await sent
	assert.equal(controller.getSnapshot().writes.size, 0)
	assert.deepEqual(controller.getSnapshot().threads, [])
})

test('an older thread read or seen result never replaces a newer reply result', async () => {
	const fresh = ask({ state: 'new' })
	const transport = baseTransport([fresh])
	const detail = deferred<{ thread: RemoteSignalThread; hostEpoch: string }>()
	const seen = deferred<{ thread: RemoteSignalThread; hostEpoch: string }>()
	let detailReads = 0
	transport.signalThread = () => {
		detailReads++
		return detailReads === 1 ? detail.promise : Promise.resolve({ thread: answered(), hostEpoch: EPOCH })
	}
	transport.seenSignal = () => seen.promise
	const answered = () =>
		ask({ state: 'seen', reply: 'Ano', replyAt: new Date(NOW).toISOString(), replyState: 'pending' })
	transport.replySignal = async () => ({ thread: answered(), hostEpoch: EPOCH })
	const { controller } = await ready(transport)

	// Opening starts the thread read and the seen POST; the answer goes out before either returns.
	controller.open(102)
	const sent = controller.reply(102, 'Ano')
	assert.ok(sent)
	assert.equal((await sent).status, 'sent')
	assert.equal(controller.thread(102)?.replyState, 'pending')

	// Both come back late, carrying the thread from before the answer: the read first, seen last.
	detail.resolve({ thread: ask({ state: 'new' }), hostEpoch: EPOCH })
	await setImmediate()
	await setImmediate()
	assert.equal(controller.thread(102)?.replyState, 'pending', 'the reply result outlives the older read')
	seen.resolve({ thread: ask({ state: 'seen' }), hostEpoch: EPOCH })
	await setImmediate()
	assert.equal(controller.thread(102)?.replyState, 'pending', 'and the older seen result')
	assert.equal(controller.thread(102)?.reply, 'Ano')
	// The dropped read is replaced by one that began after the write, so the full body still arrives.
	assert.equal(detailReads, 2)
	assert.equal(controller.getSnapshot().details.get(102)?.replyState, 'pending')
})

test('reply words: unconfirmed asks for a check and reopens answering; replied says sent', () => {
	const unconfirmed = ask({ reply: 'Ano', replyAt: new Date(NOW - 120_000).toISOString(), replyState: 'unconfirmed' })
	assert.equal(
		signalReplyWords(unconfirmed),
		"Not confirmed. Check fakturoid-digisign's terminal before answering again.",
	)
	assert.deepEqual(signalRowAge(unconfirmed, NOW), { text: 'not confirmed', receipt: true })
	const replied = ask({
		reply: 'Ano',
		replyAt: new Date(NOW - 120_000).toISOString(),
		replyState: 'replied',
		replyAgent: 'fakturoid-digisign',
	})
	assert.equal(signalReplyWords(replied), '✓ Sent to fakturoid-digisign')
	assert.deepEqual(signalRowAge(replied, NOW), { text: '✓ sent 2m', receipt: true })
	// An answered ask (whatever its delivery) no longer waits on Jakub.
	assert.equal(remoteNeedsYouCount([unconfirmed, replied, ask()], NOW), 1)
})

test('counts never invent a number: served rows, "+" when the host left rows out', () => {
	assert.equal(signalCountText(7, false), '7')
	assert.equal(signalCountText(120, true), '120+')
})

test('a new answer replaces an unconfirmed one through the normal reply', async () => {
	const unconfirmed = ask({ reply: 'Ano', replyAt: new Date(NOW - 120_000).toISOString(), replyState: 'unconfirmed' })
	const transport = baseTransport([unconfirmed])
	const bodies: unknown[] = []
	transport.replySignal = async (_id, request) => {
		bodies.push(request)
		return {
			thread: ask({ reply: request.text, replyAt: new Date(NOW).toISOString(), replyState: 'pending' }),
			hostEpoch: EPOCH,
		}
	}
	const { controller } = await ready(transport)
	const sent = controller.reply(102, 'Ne')
	assert.ok(sent, 'unconfirmed does not lock the answer')
	assert.equal((await sent).status, 'sent')
	assert.equal(controller.thread(102)?.reply, 'Ne')
	assert.equal(bodies.length, 1)
})

function randomOtherEpoch(): string {
	return '20000000-0000-4000-8000-000000000000'
}
