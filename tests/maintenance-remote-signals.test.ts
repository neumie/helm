import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
	type RemoteSignalList,
	type RemoteSignalThread,
	SIGNALS_LIST_BYTES,
	SIGNALS_THREAD_BYTES,
} from '../src/remote/signals-protocol.js'
import { RemoteSignals, remoteSignalsDaemonOrigin } from '../src/remote/signals.js'

const ACTIVITY = '2026-11-27T09:58:00.000Z'
const TOKEN = randomBytes(32).toString('base64url')

function signalThread(overrides: Record<string, unknown> = {}): RemoteSignalThread {
	return {
		id: 7,
		source: 'agent',
		kind: 'ask',
		ref: 'helm',
		title: 'Pick a variant',
		head: 'Pick a variant',
		actor: 'helm',
		state: 'new',
		owner: 'jakub',
		snoozedUntil: null,
		lastActivityAt: ACTIVITY,
		updatedAt: ACTIVITY,
		closedReason: null,
		closedBy: null,
		managedBy: null,
		note: null,
		preview: 'Which variant?',
		body: 'Which variant?',
		links: [],
		choices: ['A', 'B'],
		reply: null,
		replyAt: null,
		replyState: 'none',
		replyAgent: null,
		url: null,
		canReply: true,
		...overrides,
	} as RemoteSignalThread
}

function signalList(threads: RemoteSignalThread[] = [signalThread()]): RemoteSignalList {
	return { generatedAt: '2026-11-27T10:00:00.000Z', threads, sources: [], omitted: 0, filteredCount: 0 }
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function counting(handler: (init?: RequestInit) => Response | Promise<Response>) {
	const calls: RequestInit[] = []
	const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		calls.push(init ?? {})
		return handler(init)
	}) as typeof globalThis.fetch
	return { calls, fetch }
}

/** A body streamed in small chunks with an understated Content-Length. */
function streamed(text: string, declared: string): Response {
	const bytes = new TextEncoder().encode(text)
	let offset = 0
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (offset >= bytes.length) return controller.close()
				controller.enqueue(bytes.subarray(offset, offset + 4096))
				offset += 4096
			},
		}),
		{ status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': declared } },
	)
}

test('only a loopback http origin is accepted as the daemon URL', () => {
	for (const value of ['http://localhost:7474', 'http://127.0.0.1:7474', 'http://[::1]:7474', 'http://localhost:7474/'])
		assert.match(remoteSignalsDaemonOrigin(value), /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):7474$/)
	for (const value of [
		'https://localhost:7474',
		'http://example.com:7474',
		'http://localhost.example.com:7474',
		'http://10.0.0.1:7474',
		'http://user:secret@localhost:7474',
		'http://localhost:7474/api',
		'http://localhost:7474/?x=1',
		'file:///tmp/sock',
		'not a url',
	])
		assert.throws(() => remoteSignalsDaemonOrigin(value), /Remote Signals daemon URL/, value)
	assert.throws(() => new RemoteSignals({ daemonUrl: 'http://example.com:7474' }))
})

test('the deadline bounds reads, slow capability reads, and writes; a sent write becomes unknown', async () => {
	const hung = counting(() => new Promise<Response>(() => {}))
	const signals = new RemoteSignals({ fetch: hung.fetch, readCapability: async () => TOKEN, timeoutMs: 25 })
	assert.deepEqual(await signals.list(), { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.thread(7), { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.done(7, { expectedActivityAt: ACTIVITY }), { ok: false, error: 'unknown' })
	assert.equal(hung.calls.length, 3)

	const neverRead = counting(() => json({ data: signalList() }))
	const slow = new RemoteSignals({
		fetch: neverRead.fetch,
		readCapability: () => new Promise<string>(() => {}),
		timeoutMs: 25,
	})
	assert.deepEqual(await slow.seen(7), { ok: false, error: 'unavailable' }, 'never sent, so known not applied')
	assert.equal(neverRead.calls.length, 0)

	const stalledBody = new RemoteSignals({
		fetch: (async () => new Response(new ReadableStream({ pull() {} }), { status: 200 })) as typeof fetch,
		readCapability: async () => TOKEN,
		timeoutMs: 25,
	})
	assert.deepEqual(await stalledBody.list(), { ok: false, error: 'unavailable' })
	assert.deepEqual(await stalledBody.seen(7), { ok: false, error: 'unknown' })
})

test('dispose aborts in-flight work, refuses later calls and never caches a late answer', async () => {
	let release!: (response: Response) => void
	const held = counting(
		() =>
			new Promise<Response>(resolve => {
				release = resolve
			}),
	)
	const signals = new RemoteSignals({ fetch: held.fetch, readCapability: async () => TOKEN })
	const pending = signals.list()
	await new Promise(resolve => setImmediate(resolve))
	signals.dispose()
	release(json({ data: signalList() }))
	assert.deepEqual(await pending, { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.list(), { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.seen(7), { ok: false, error: 'unavailable' })
	assert.equal(held.calls.length, 1)
	assert.ok(held.calls[0]?.signal?.aborted, 'the daemon request was aborted')
})

test('actual bytes are capped despite an understated Content-Length, including multibyte text', async () => {
	// Eight threads with eight 2000-unit multibyte links: within every schema bound by UTF-16
	// units, but twice that in UTF-8 bytes, so only the byte cap can refuse it.
	const link = 'é'.repeat(2000)
	const heavy = signalList(
		Array.from({ length: 8 }, (_, index) => signalThread({ id: index + 1, links: Array(8).fill(link) })),
	)
	const text = JSON.stringify({ data: heavy })
	assert.ok(text.length < SIGNALS_LIST_BYTES && new TextEncoder().encode(text).length > SIGNALS_LIST_BYTES)
	const capped = counting(() => streamed(text, '100'))
	assert.deepEqual(await new RemoteSignals({ fetch: capped.fetch, readCapability: async () => TOKEN }).list(), {
		ok: false,
		error: 'unavailable',
	})

	const half = JSON.stringify({ data: signalList(heavy.threads.slice(0, 3)) })
	const fits = counting(() => streamed(half, '100'))
	const accepted = await new RemoteSignals({ fetch: fits.fetch, readCapability: async () => TOKEN }).list()
	assert.equal(accepted.ok, true)

	// Three-byte characters push one thread past its own cap while staying within its unit bounds.
	const threadText = JSON.stringify({
		data: {
			thread: signalThread({ kind: 'answer', body: '€'.repeat(4000), links: Array(8).fill('€'.repeat(2000)) }),
		},
	})
	assert.ok(threadText.length < SIGNALS_THREAD_BYTES)
	assert.ok(new TextEncoder().encode(threadText).length > SIGNALS_THREAD_BYTES)
	const thread = counting(() => streamed(threadText, '10'))
	const signals = new RemoteSignals({ fetch: thread.fetch, readCapability: async () => TOKEN })
	assert.deepEqual(await signals.thread(7), { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.seen(7), { ok: false, error: 'unknown' }, 'a 2xx write applied even if unreadable')

	const declared = counting(() =>
		json({ data: signalList() }, 200, { 'Content-Length': String(SIGNALS_LIST_BYTES + 1) }),
	)
	assert.deepEqual(await new RemoteSignals({ fetch: declared.fetch, readCapability: async () => TOKEN }).list(), {
		ok: false,
		error: 'unavailable',
	})
})

test('daemon answers are parsed strictly: extra or missing fields are refused before caching', async () => {
	const terminal = '2a8f6a5e-4c3f-4f0c-9a3f-2b1c1d1e1f10'
	const bodies: unknown[] = [
		{ data: signalList([signalThread({ askTerminal: terminal })]) },
		{ data: { ...signalList(), seq: 4 } },
		{ data: signalList(), extra: true },
		signalList(),
		{ data: signalList([signalThread({ url: undefined })]) },
	]
	for (const body of bodies) {
		const daemon = counting(() => json(body))
		const signals = new RemoteSignals({ fetch: daemon.fetch, readCapability: async () => TOKEN })
		assert.deepEqual(await signals.list(), { ok: false, error: 'unavailable' }, JSON.stringify(body).slice(0, 80))
	}
	const daemon = counting(() => json({ data: { thread: signalThread({ askTerminal: terminal }) } }))
	const signals = new RemoteSignals({ fetch: daemon.fetch, readCapability: async () => TOKEN })
	assert.deepEqual(await signals.thread(7), { ok: false, error: 'unavailable' })
	assert.deepEqual(await signals.reply(7, { text: 'A', expectedActivityAt: ACTIVITY }), { ok: false, error: 'unknown' })
	const malformed = counting(() => new Response('{"data":', { status: 200 }))
	assert.deepEqual(await new RemoteSignals({ fetch: malformed.fetch, readCapability: async () => TOKEN }).list(), {
		ok: false,
		error: 'unavailable',
	})
})

test('client-side validation refuses bad ids and bodies without a request', async () => {
	const daemon = counting(() => json({ data: { thread: signalThread() } }))
	const signals = new RemoteSignals({ fetch: daemon.fetch, readCapability: async () => TOKEN })
	assert.deepEqual(await signals.thread(0), { ok: false, error: 'invalid' })
	assert.deepEqual(await signals.seen(1.5), { ok: false, error: 'invalid' })
	assert.deepEqual(await signals.done(2 ** 60, { expectedActivityAt: ACTIVITY }), { ok: false, error: 'invalid' })
	assert.deepEqual(await signals.reply(7, { text: ' ', expectedActivityAt: ACTIVITY }), { ok: false, error: 'invalid' })
	assert.deepEqual(await signals.reply(7, { text: 'x'.repeat(2001), expectedActivityAt: ACTIVITY }), {
		ok: false,
		error: 'invalid',
	})
	const malformed = new RemoteSignals({ fetch: daemon.fetch, readCapability: async () => 'not-a-capability\r\nX: 1' })
	assert.deepEqual(await malformed.seen(7), { ok: false, error: 'unavailable' })
	assert.equal(daemon.calls.length, 0)
})

test('a failed list read keeps the last good list only within the stale window, and backs off', async () => {
	let now = 1_000_000
	let fail = false
	const daemon = counting(() =>
		fail
			? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
			: json({ data: signalList() }),
	)
	const signals = new RemoteSignals({
		fetch: daemon.fetch,
		readCapability: async () => TOKEN,
		now: () => now,
		cacheMs: 1_000,
		staleMs: 10_000,
	})
	const good = await signals.list()
	assert.equal(good.ok, true)
	now += 500
	assert.deepEqual(await signals.list(), good, 'cached')
	assert.equal(daemon.calls.length, 1)
	fail = true
	now += 1_000
	assert.deepEqual(await signals.list(), good, 'a failed read serves the last good list')
	assert.equal(daemon.calls.length, 2)
	now += 500
	assert.deepEqual(await signals.list(), good)
	assert.equal(daemon.calls.length, 2, 'no new read right after a failure')
	now += 9_000
	assert.deepEqual(await signals.list(), { ok: false, error: 'unavailable' }, 'too old to show as current')
	fail = false
	now += 1_000
	assert.equal((await signals.list()).ok, true)
})

test('a list read started before a write is neither joined nor cached after it', async () => {
	const releases: Array<() => void> = []
	let lists = 0
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (init?.method === 'POST') return json({ data: { thread: signalThread({ state: 'seen' }) } })
		lists += 1
		const version = lists
		await new Promise<void>(resolve => releases.push(resolve))
		return json({ data: signalList([signalThread({ state: version === 1 ? 'new' : 'seen' })]) })
	}) as typeof globalThis.fetch
	const signals = new RemoteSignals({ fetch, readCapability: async () => TOKEN })
	const before = signals.list()
	await new Promise(resolve => setImmediate(resolve))
	assert.equal((await signals.seen(7)).ok, true)
	const after = signals.list()
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(lists, 2, 'the newer ask starts its own read')
	for (const release of releases) release()
	const older = await before
	const newer = await after
	assert.ok(older.ok && newer.ok)
	assert.equal(older.value.threads[0]?.state, 'new')
	assert.equal(newer.value.threads[0]?.state, 'seen')
	const cached = await signals.list()
	assert.ok(cached.ok)
	assert.equal(cached.value.threads[0]?.state, 'seen', 'only the post-write read was cached')
	assert.equal(lists, 2)
})

test('a real loopback daemon: bearer on fixed paths, refused connection is unavailable, never unknown', async t => {
	const seen: Array<{ method?: string; url?: string; authorization?: string; origin?: string }> = []
	const server = createServer((request, response) => {
		seen.push({
			method: request.method,
			url: request.url,
			authorization: request.headers.authorization,
			origin: request.headers.origin,
		})
		request.resume()
		request.on('end', () => {
			response.writeHead(200, { 'Content-Type': 'application/json' })
			response.end(
				JSON.stringify(
					request.method === 'GET' && request.url === '/api/signals/remote'
						? { data: signalList() }
						: { data: { thread: signalThread() } },
				),
			)
		})
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	const port = (server.address() as AddressInfo).port
	const live = new RemoteSignals({ daemonUrl: `http://127.0.0.1:${port}`, readCapability: async () => TOKEN })
	assert.equal((await live.list()).ok, true)
	assert.equal((await live.done(7, { expectedActivityAt: ACTIVITY })).ok, true)
	assert.deepEqual(seen, [
		{ method: 'GET', url: '/api/signals/remote', authorization: `Bearer ${TOKEN}`, origin: undefined },
		{ method: 'POST', url: '/api/signals/remote/7/done', authorization: `Bearer ${TOKEN}`, origin: undefined },
	])

	const closed = createServer()
	await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
	const closedPort = (closed.address() as AddressInfo).port
	await new Promise<void>(resolve => closed.close(() => resolve()))
	const down = new RemoteSignals({ daemonUrl: `http://127.0.0.1:${closedPort}`, readCapability: async () => TOKEN })
	assert.deepEqual(await down.list(), { ok: false, error: 'unavailable' })
	assert.deepEqual(await down.seen(7), { ok: false, error: 'unavailable' })
})

test('redirects are refused rather than followed with the capability', async t => {
	let target = 0
	const elsewhere = createServer((_request, response) => {
		target += 1
		response.end('{}')
	})
	await new Promise<void>(resolve => elsewhere.listen(0, '127.0.0.1', resolve))
	t.after(() => elsewhere.close())
	const redirect = createServer((_request, response) => {
		response.writeHead(307, { Location: `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/` })
		response.end()
	})
	await new Promise<void>(resolve => redirect.listen(0, '127.0.0.1', resolve))
	t.after(() => redirect.close())
	const signals = new RemoteSignals({
		daemonUrl: `http://127.0.0.1:${(redirect.address() as AddressInfo).port}`,
		readCapability: async () => TOKEN,
	})
	assert.deepEqual(await signals.list(), { ok: false, error: 'unavailable' })
	assert.equal(target, 0)
})
