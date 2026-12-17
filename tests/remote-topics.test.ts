import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { RemoteAccess } from '../src/remote/access.js'
import { RemoteHost } from '../src/remote/host.js'
import { startRemoteRuntime } from '../src/remote/runtime.js'
import {
	type RemoteTopicDetail,
	type RemoteTopicList,
	TOPICS_DETAIL_BYTES,
	TOPICS_HEADER,
	TOPICS_IMAGE_BYTES,
	TOPICS_LIST_BYTES,
	TOPICS_REQUEST_BYTES,
	remoteTopicResponseSchema,
	remoteTopicsResponseSchema,
} from '../src/remote/topics-protocol.js'
import { RemoteTopics } from '../src/remote/topics.js'

const NOW = Date.parse('2026-12-09T10:00:00.000Z')
const AT = '2026-12-09T09:58:00.000Z'
const TOKEN = randomBytes(32).toString('base64url')

function scratch(t: { after(fn: () => void): void }) {
	const root = realpathSync(mkdtempSync('/tmp/hr-top-'))
	chmodSync(root, 0o700)
	t.after(() => rmSync(root, { recursive: true, force: true }))
	return root
}

function capability(): string {
	return randomBytes(32).toString('base64url')
}

function topicList(): RemoteTopicList {
	return {
		generatedAt: '2026-12-09T10:00:00.000Z',
		topics: [
			{
				slug: 'udrzba',
				title: 'Údržba',
				area: 'JVS',
				status: 'active',
				turn: 'jakub',
				turnText: 'You: 1 question',
				next: 'P6',
				updatedAt: AT,
				questions: 1,
				worktrees: 1,
				working: 0,
				pullRequests: 1,
				tasks: 0,
			},
		],
		omitted: 0,
		observedAt: AT,
	}
}

function topicDetail(overrides: Partial<RemoteTopicDetail> = {}): RemoteTopicDetail {
	return {
		slug: 'udrzba',
		title: 'Údržba',
		area: 'JVS',
		status: 'active',
		turn: 'jakub',
		turnText: 'You: 1 question',
		next: 'P6',
		updatedAt: AT,
		state: 'Spec done.',
		waitingOn: '',
		counts: { questions: 1, worktrees: 0, working: 0, pullRequests: 0, tasks: 0 },
		questions: [{ id: 4, text: 'Name?', for: 'jakub', source: '', askedBy: 'dispatcher', askedAt: AT }],
		decisions: [],
		events: [],
		worktrees: [],
		pullRequests: [],
		tasks: [],
		unavailable: [],
		...overrides,
	}
}

interface DaemonCall {
	method: string
	path: string
	authorization: string | null
	body: unknown
}

type DaemonHandler = (call: DaemonCall, signal: AbortSignal) => Response | Promise<Response>

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function fakeDaemon(handler?: DaemonHandler) {
	const calls: DaemonCall[] = []
	let current: DaemonHandler =
		handler ??
		(call => {
			if (call.method === 'GET' && call.path === '/api/topics/remote') return json({ data: topicList() })
			if (call.method === 'GET' && call.path === '/api/topics/remote/udrzba') return json({ data: topicDetail() })
			if (call.method === 'POST' && call.path === '/api/topics/remote/udrzba/questions/4/answer')
				return json({ data: { topic: topicDetail({ questions: [], turn: 'idle', turnText: 'Quiet' }) } })
			if (call.method === 'POST' && call.path === '/api/topics/remote/udrzba/write')
				return json({ data: { topic: topicDetail() } })
			if (call.method === 'POST' && call.path === '/api/topics/remote/udrzba/status')
				return json({ data: { topic: topicDetail({ status: 'done', turn: 'idle', turnText: 'Closed' }) } })
			return json({ error: 'not found' }, 404)
		})
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input))
		const headers = new Headers(init?.headers)
		const call: DaemonCall = {
			method: init?.method ?? 'GET',
			path: url.pathname,
			authorization: headers.get('Authorization'),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
		}
		calls.push(call)
		return current(call, init?.signal ?? new AbortController().signal)
	}) as typeof globalThis.fetch
	return {
		calls,
		fetch,
		set(next: DaemonHandler) {
			current = next
		},
	}
}

function fixture(
	t: { after(fn: () => void): void },
	options: {
		handler?: DaemonHandler
		timeoutMs?: number
		now?: () => number
		readCapability?: () => Promise<string>
	} = {},
) {
	const root = scratch(t)
	const access = new RemoteAccess(join(root, 'devices.json'), options.now)
	const token = capability()
	const daemon = fakeDaemon(options.handler)
	const topics = new RemoteTopics({
		fetch: daemon.fetch,
		readCapability: options.readCapability ?? (async () => token),
		timeoutMs: options.timeoutMs,
		now: options.now,
	})
	const host = new RemoteHost({ origin: 'https://remote.example', access, topics, now: options.now })
	t.after(() => host.revoke())
	function device(answer = true, personalCurrentAndFuture = true, scopeIds: string[] = []) {
		const pairing = access.createPairing('fixture', {
			personalCurrentAndFuture,
			scopeIds,
			operations: { read: true, prompt: answer, interrupt: answer, answer },
		})
		const value = access.redeem({ qrCapability: pairing.qrCapability })
		assert.ok(value)
		return value
	}
	function request(path: string, credential: string | null, body?: unknown, headers: Record<string, string> = {}) {
		return host.browser.request(path, {
			method: body === undefined ? 'GET' : 'POST',
			headers: {
				Host: 'remote.example',
				...(credential === null ? {} : { Cookie: `__Host-helm-remote=${credential}` }),
				[TOPICS_HEADER]: '1',
				...(body === undefined
					? {}
					: { Origin: 'https://remote.example', 'Content-Type': 'application/json', 'X-Helm-Remote': '1' }),
				...headers,
			},
			...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
		})
	}
	return { access, daemon, topics, host, token, device, request }
}

const ANSWER = '/v1/topics/udrzba/questions/4/answer'

// ---------- host routes ----------

test('the topic list and a topic reach a paired personal device through the Remote capability', async t => {
	const f = fixture(t)
	const device = f.device()
	const response = await f.request('/v1/topics', device.credential)
	assert.equal(response.status, 200)
	assert.equal(response.headers.get(TOPICS_HEADER), '1')
	assert.equal(response.headers.get('Cache-Control'), 'no-store')
	const body = remoteTopicsResponseSchema.parse(await response.json())
	assert.equal(body.hostEpoch, f.host.epoch)
	assert.equal(body.canAnswer, true)
	assert.deepEqual(body.topics, topicList().topics)
	const one = await f.request('/v1/topics/udrzba', device.credential)
	assert.equal(one.status, 200)
	const page = remoteTopicResponseSchema.parse(await one.json())
	assert.equal(page.topic.slug, 'udrzba')
	assert.equal(page.canAnswer, true)
	assert.deepEqual(f.daemon.calls, [
		{ method: 'GET', path: '/api/topics/remote', authorization: `Bearer ${f.token}`, body: null },
		{ method: 'GET', path: '/api/topics/remote/udrzba', authorization: `Bearer ${f.token}`, body: null },
	])
})

test('a read-only device reads Topics but cannot answer; a scoped device sees nothing', async t => {
	const f = fixture(t)
	const reader = f.device(false)
	const listed = remoteTopicsResponseSchema.parse(await (await f.request('/v1/topics', reader.credential)).json())
	assert.equal(listed.canAnswer, false)
	const page = remoteTopicResponseSchema.parse(await (await f.request('/v1/topics/udrzba', reader.credential)).json())
	assert.equal(page.canAnswer, false)
	const before = f.daemon.calls.length
	const refused = await f.request(ANSWER, reader.credential, { hostEpoch: f.host.epoch, text: 'A' })
	assert.equal(refused.status, 403)
	assert.deepEqual(await refused.json(), { error: 'forbidden' })
	assert.equal(f.daemon.calls.length, before)

	const scoped = f.device(true, false, [randomUUID()])
	assert.equal((await f.request('/v1/topics', scoped.credential)).status, 404)
	assert.equal((await f.request('/v1/topics/udrzba', scoped.credential)).status, 404)
	assert.equal((await f.request(ANSWER, scoped.credential, { hostEpoch: f.host.epoch, text: 'A' })).status, 404)
	assert.equal(f.daemon.calls.length, before)
})

test('topics are negotiated: no header or no dependency is unsupported, no cookie is unauthorized', async t => {
	const f = fixture(t)
	const device = f.device()
	const missing = await f.request('/v1/topics', device.credential, undefined, { [TOPICS_HEADER]: '' })
	assert.equal(missing.status, 404)
	assert.deepEqual(await missing.json(), { error: 'unsupported' })
	assert.equal(missing.headers.get(TOPICS_HEADER), null)
	assert.equal((await f.request('/v1/topics', null)).status, 401)
	assert.equal((await f.request(ANSWER, null, { hostEpoch: f.host.epoch, text: 'A' })).status, 401)

	const root = scratch(t)
	const access = new RemoteAccess(join(root, 'devices.json'))
	const bare = new RemoteHost({ origin: 'https://remote.example', access })
	t.after(() => bare.revoke())
	const pairing = access.createPairing('fixture', {
		personalCurrentAndFuture: true,
		scopeIds: [],
		operations: { read: true, prompt: true, interrupt: true, answer: true },
	})
	const other = access.redeem({ qrCapability: pairing.qrCapability })
	assert.ok(other)
	const response = await bare.browser.request('/v1/topics', {
		headers: { Host: 'remote.example', Cookie: `__Host-helm-remote=${other.credential}`, [TOPICS_HEADER]: '1' },
	})
	assert.equal(response.status, 404)
	assert.deepEqual(await response.json(), { error: 'unsupported' })
	assert.equal(f.daemon.calls.length, 0)
})

test('answers are refused before the daemon for origin, CSRF, size, shape, slug, id and host epoch', async t => {
	const f = fixture(t)
	const device = f.device()
	const good = { hostEpoch: f.host.epoch, text: 'A' }
	const cases: Array<[string, Response, number, unknown]> = [
		[
			'foreign origin',
			await f.request(ANSWER, device.credential, good, { Origin: 'https://evil.example' }),
			403,
			{ error: 'origin_denied' },
		],
		[
			'missing X-Helm-Remote',
			await f.request(ANSWER, device.credential, good, { 'X-Helm-Remote': '' }),
			403,
			{ error: 'csrf_denied' },
		],
		[
			'oversize',
			await f.request(ANSWER, device.credential, { ...good, text: 'x'.repeat(TOPICS_REQUEST_BYTES + 1) }),
			413,
			{ error: 'payload_too_large' },
		],
		['extra field', await f.request(ANSWER, device.credential, { ...good, by: 'x' }), 400, { error: 'invalid' }],
		['empty answer', await f.request(ANSWER, device.credential, { ...good, text: '  ' }), 400, { error: 'invalid' }],
		[
			'too long answer',
			await f.request(ANSWER, device.credential, { ...good, text: 'x'.repeat(2001) }),
			400,
			{ error: 'invalid' },
		],
		[
			'bad slug',
			await f.request('/v1/topics/Bad_Slug/questions/4/answer', device.credential, good),
			400,
			{ error: 'invalid' },
		],
		[
			'bad id',
			await f.request('/v1/topics/udrzba/questions/0/answer', device.credential, good),
			400,
			{ error: 'invalid' },
		],
		[
			'unsafe id',
			await f.request('/v1/topics/udrzba/questions/99999999999999999/answer', device.credential, good),
			400,
			{ error: 'invalid' },
		],
		['bad read slug', await f.request('/v1/topics/-x', device.credential), 400, { error: 'invalid' }],
		[
			'stale host epoch',
			await f.request(ANSWER, device.credential, { ...good, hostEpoch: randomUUID() }),
			409,
			{ error: 'stale_target' },
		],
	]
	for (const [name, response, status, body] of cases) {
		assert.equal(response.status, status, name)
		assert.deepEqual(await response.json(), body, name)
	}
	assert.equal(f.daemon.calls.length, 0)
})

test('an answer reaches the daemon as its own narrow body and echoes the topic', async t => {
	const f = fixture(t)
	const device = f.device()
	const response = await f.request(ANSWER, device.credential, { hostEpoch: f.host.epoch, text: '  Předáno  ' })
	assert.equal(response.status, 200)
	assert.equal(response.headers.get(TOPICS_HEADER), '1')
	const body = remoteTopicResponseSchema.parse(await response.json())
	assert.equal(body.hostEpoch, f.host.epoch)
	assert.equal(body.canAnswer, true)
	assert.deepEqual(body.topic.questions, [])
	assert.deepEqual(
		f.daemon.calls.map(call => [call.method, call.path, call.body]),
		[['POST', '/api/topics/remote/udrzba/questions/4/answer', { text: 'Předáno' }]],
	)
})

test('a status change reaches the daemon as its narrow body; a read-only device and a stale epoch are refused', async t => {
	const f = fixture(t)
	const STATUS = '/v1/topics/udrzba/status'
	const device = f.device()
	const response = await f.request(STATUS, device.credential, {
		hostEpoch: f.host.epoch,
		status: 'done',
		from: 'active',
	})
	assert.equal(response.status, 200)
	const body = remoteTopicResponseSchema.parse(await response.json())
	assert.equal(body.topic.status, 'done')
	assert.deepEqual(
		f.daemon.calls.map(call => [call.method, call.path, call.body]),
		[['POST', '/api/topics/remote/udrzba/status', { status: 'done', from: 'active' }]],
	)
	const calls = f.daemon.calls.length
	assert.equal(
		(await f.request(STATUS, device.credential, { hostEpoch: randomUUID(), status: 'done', from: 'active' })).status,
		409,
	)
	assert.equal((await f.request(STATUS, device.credential, { hostEpoch: f.host.epoch, status: 'done' })).status, 400)
	const reader = f.device(false)
	assert.equal(
		(await f.request(STATUS, reader.credential, { hostEpoch: f.host.epoch, status: 'done', from: 'active' })).status,
		403,
	)
	assert.equal(f.daemon.calls.length, calls, 'refusals never reach the daemon')
	f.daemon.set(() => json({ error: 'moved' }, 409))
	const stale = await f.request(STATUS, device.credential, {
		hostEpoch: f.host.epoch,
		status: 'paused',
		from: 'active',
	})
	assert.equal(stale.status, 409)
	assert.deepEqual(await stale.json(), { error: 'stale' })
	// A snooze carries its time to the daemon; a bad time is refused before it.
	const until = '2026-12-13T07:00:00.000Z'
	f.daemon.set(() =>
		json({
			data: { topic: topicDetail({ status: 'paused', snoozedUntil: until, turn: 'idle', turnText: 'Snoozed' }) },
		}),
	)
	const before = f.daemon.calls.length
	const snoozed = await f.request(STATUS, device.credential, {
		hostEpoch: f.host.epoch,
		status: 'paused',
		from: 'active',
		until,
	})
	assert.equal(snoozed.status, 200)
	assert.deepEqual(f.daemon.calls.at(-1)?.body, { status: 'paused', from: 'active', until })
	assert.equal(
		(
			await f.request(STATUS, device.credential, {
				hostEpoch: f.host.epoch,
				status: 'paused',
				from: 'active',
				until: 'soon',
			})
		).status,
		400,
	)
	assert.equal(f.daemon.calls.length, before + 1)
})

test("Jakub's own note or decision reaches the daemon as its narrow body; refusals never reach it (§9 ruling 143)", async t => {
	const f = fixture(t)
	const WRITE = '/v1/topics/udrzba/write'
	const device = f.device()
	const response = await f.request(WRITE, device.credential, {
		hostEpoch: f.host.epoch,
		text: ' Nejdřív P1. ',
		as: 'note',
	})
	assert.equal(response.status, 200)
	assert.equal(remoteTopicResponseSchema.parse(await response.json()).topic.slug, 'udrzba')
	assert.deepEqual(
		f.daemon.calls.map(call => [call.method, call.path, call.body]),
		[['POST', '/api/topics/remote/udrzba/write', { text: 'Nejdřív P1.', as: 'note' }]],
	)
	const calls = f.daemon.calls.length
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `- ${i}`).join('\n')
	const refused = async (body: unknown, credential = device.credential) =>
		(await f.request(WRITE, credential, body)).status
	assert.equal(await refused({ hostEpoch: randomUUID(), text: 'x', as: 'note' }), 409)
	assert.equal(await refused({ hostEpoch: f.host.epoch, text: 'x'.repeat(1001), as: 'note' }), 400)
	assert.equal(await refused({ hostEpoch: f.host.epoch, text: lines(13), as: 'decision' }), 400)
	assert.equal(await refused({ hostEpoch: f.host.epoch, text: 'x', as: 'answer' }), 400)
	assert.equal(await refused({ hostEpoch: f.host.epoch, text: 'x', as: 'note', by: 'agent' }), 400)
	assert.equal(await refused({ hostEpoch: f.host.epoch, text: 'x', as: 'note' }, f.device(false).credential), 403)
	assert.equal(f.daemon.calls.length, calls, 'refusals never reach the daemon')
	const decision = await f.request(WRITE, device.credential, {
		hostEpoch: f.host.epoch,
		text: lines(12),
		as: 'decision',
	})
	assert.equal(decision.status, 200)
	assert.deepEqual(f.daemon.calls.at(-1)?.body, { text: lines(12), as: 'decision' })
	// An applied write whose answer is lost is unknown, never a refusal.
	f.daemon.set(() => json({ data: { nope: true } }))
	const unknown = await f.request(WRITE, device.credential, { hostEpoch: f.host.epoch, text: 'y', as: 'note' })
	assert.equal(unknown.status, 504)
	assert.deepEqual(await unknown.json(), { error: 'unknown' })
})

test('daemon outcomes map to stale, not_found, invalid, unavailable and unknown', async t => {
	const f = fixture(t, { timeoutMs: 40 })
	const device = f.device()
	const body = { hostEpoch: f.host.epoch, text: 'A' }
	const outcomes: Array<[DaemonHandler, number, string]> = [
		[() => json({ error: 'answered' }, 409), 409, 'stale'],
		[() => json({ error: 'missing' }, 404), 404, 'not_found'],
		[() => json({ error: 'shape' }, 400), 400, 'invalid'],
		[() => json({ error: 'boom' }, 500), 503, 'unavailable'],
		[() => json({ error: 'off' }, 503), 503, 'unavailable'],
		[
			() => {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
			},
			503,
			'unavailable',
		],
		[() => new Promise<Response>(() => {}), 504, 'unknown'],
		[
			() => {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
			},
			504,
			'unknown',
		],
		[() => json({ data: { topic: { slug: 'udrzba' } } }), 504, 'unknown'],
	]
	for (const [handler, status, error] of outcomes) {
		f.daemon.set(handler)
		const before = f.daemon.calls.length
		const response = await f.request(ANSWER, device.credential, body)
		assert.equal(response.status, status, error)
		assert.deepEqual(await response.json(), { error })
		assert.equal(f.daemon.calls.length, before + 1, `${error}: sent exactly once, never retried`)
	}
	f.daemon.set(() => json({ error: 'missing' }, 404))
	const read = await f.request('/v1/topics/nope', device.credential)
	assert.equal(read.status, 404)
	assert.deepEqual(await read.json(), { error: 'not_found' })
})

test('a missing capability makes Topics unavailable without contacting the daemon', async t => {
	const f = fixture(t, {
		readCapability: async () => {
			throw new Error('ENOENT')
		},
	})
	const device = f.device()
	assert.equal((await f.request('/v1/topics', device.credential)).status, 503)
	assert.equal((await f.request('/v1/topics/udrzba', device.credential)).status, 503)
	assert.equal((await f.request(ANSWER, device.credential, { hostEpoch: f.host.epoch, text: 'A' })).status, 503)
	assert.equal(f.daemon.calls.length, 0)
})

test('one daemon list read serves every device, and an answer makes the next read fresh', async t => {
	const f = fixture(t)
	const first = f.device()
	const second = f.device(false)
	const [a, b] = await Promise.all([
		f.request('/v1/topics', first.credential),
		f.request('/v1/topics', second.credential),
	])
	assert.equal(a.status, 200)
	assert.equal(b.status, 200)
	assert.equal((await f.request('/v1/topics', second.credential)).status, 200)
	assert.equal(f.daemon.calls.length, 1)
	assert.equal((await f.request(ANSWER, first.credential, { hostEpoch: f.host.epoch, text: 'A' })).status, 200)
	assert.equal((await f.request('/v1/topics', second.credential)).status, 200)
	assert.deepEqual(
		f.daemon.calls.map(call => call.path),
		['/api/topics/remote', '/api/topics/remote/udrzba/questions/4/answer', '/api/topics/remote'],
	)
})

test('a rotated capability is re-read once after a 401; an unchanged one is not retried', async t => {
	const token = capability()
	const accepted = capability()
	const handler: DaemonHandler = call =>
		call.authorization === `Bearer ${accepted}` ? json({ data: topicList() }) : json({ error: 'unauthorized' }, 401)
	const f = fixture(t, { readCapability: async () => token, handler })
	assert.equal((await f.request('/v1/topics', f.device().credential)).status, 503)
	assert.equal(f.daemon.calls.length, 1, 'the same capability is not sent twice')

	let reads = 0
	const rotating = fixture(t, {
		readCapability: async () => {
			reads += 1
			return reads === 1 ? token : accepted
		},
		handler,
	})
	const response = await rotating.request('/v1/topics', rotating.device().credential)
	assert.equal(response.status, 200)
	assert.deepEqual(
		rotating.daemon.calls.map(call => call.authorization),
		[`Bearer ${token}`, `Bearer ${accepted}`],
	)
})

for (const boundary of ['device-revoked', 'expired', 'host-revoked'] as const) {
	test(`topics disclosure refuses ${boundary} while the daemon read is held`, async t => {
		let now = NOW
		let release!: () => void
		let started!: () => void
		const reading = new Promise<void>(resolve => {
			started = resolve
		})
		const held = new Promise<void>(resolve => {
			release = resolve
		})
		const f = fixture(t, {
			now: () => now,
			handler: async () => {
				started()
				await held
				return json({ data: topicDetail() })
			},
		})
		const device = f.device()
		const pending = f.request('/v1/topics/udrzba', device.credential)
		await reading
		if (boundary === 'device-revoked') f.access.revoke(device.principal.deviceId)
		if (boundary === 'expired') now += 91 * 24 * 60 * 60 * 1000
		if (boundary === 'host-revoked') f.host.revoke()
		release()
		const response = await pending
		assert.equal(response.status, 401)
		assert.deepEqual(await response.json(), { error: 'unauthorized' })
	})
}

test('a device revoked while its answer is held gets no topic back', async t => {
	let release!: () => void
	let started!: () => void
	const entered = new Promise<void>(resolve => {
		started = resolve
	})
	const held = new Promise<void>(resolve => {
		release = resolve
	})
	const f = fixture(t, {
		handler: async () => {
			started()
			await held
			return json({ data: { topic: topicDetail() } })
		},
	})
	const device = f.device()
	const pending = f.request(ANSWER, device.credential, { hostEpoch: f.host.epoch, text: 'A' })
	await entered
	f.access.revoke(device.principal.deviceId)
	release()
	const response = await pending
	assert.equal(response.status, 401)
})

// ---------- the daemon client ----------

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

test('client: only a loopback http origin is accepted as the daemon URL', () => {
	assert.doesNotThrow(() => new RemoteTopics({ daemonUrl: 'http://127.0.0.1:7474' }))
	assert.throws(() => new RemoteTopics({ daemonUrl: 'http://example.com:7474' }))
	assert.throws(() => new RemoteTopics({ daemonUrl: 'https://localhost:7474' }))
})

test('client: the deadline bounds reads and writes; a sent write becomes unknown', async () => {
	const hung = counting(() => new Promise<Response>(() => {}))
	const topics = new RemoteTopics({ fetch: hung.fetch, readCapability: async () => TOKEN, timeoutMs: 25 })
	assert.deepEqual(await topics.list(), { ok: false, error: 'unavailable' })
	assert.deepEqual(await topics.topic('udrzba'), { ok: false, error: 'unavailable' })
	assert.deepEqual(await topics.answer('udrzba', 4, { text: 'A' }), { ok: false, error: 'unknown' })
	assert.equal(hung.calls.length, 3)

	const neverRead = counting(() => json({ data: topicList() }))
	const slow = new RemoteTopics({ fetch: neverRead.fetch, readCapability: () => new Promise(() => {}), timeoutMs: 25 })
	assert.deepEqual(await slow.answer('udrzba', 4, { text: 'A' }), { ok: false, error: 'unavailable' })
	assert.equal(neverRead.calls.length, 0)
})

test('client: actual bytes are capped despite an understated Content-Length', async () => {
	const heavy = topicList()
	const row = heavy.topics[0]
	assert.ok(row)
	heavy.topics = Array.from({ length: 100 }, (_, i) => ({ ...row, slug: `t-${i}`, next: '€'.repeat(500) }))
	const text = JSON.stringify({ data: heavy })
	assert.ok(text.length < TOPICS_LIST_BYTES && new TextEncoder().encode(text).length > TOPICS_LIST_BYTES)
	const capped = counting(() => streamed(text, '100'))
	assert.deepEqual(await new RemoteTopics({ fetch: capped.fetch, readCapability: async () => TOKEN }).list(), {
		ok: false,
		error: 'unavailable',
	})

	const detail = topicDetail({
		events: Array.from({ length: 150 }, (_, i) => ({
			id: i + 1,
			at: AT,
			kind: 'note' as const,
			text: '€'.repeat(1000),
			source: '',
		})),
	})
	const detailText = JSON.stringify({ data: detail })
	assert.ok(detailText.length < TOPICS_DETAIL_BYTES)
	assert.ok(new TextEncoder().encode(detailText).length > TOPICS_DETAIL_BYTES)
	const big = counting(() => streamed(detailText, '10'))
	const topics = new RemoteTopics({ fetch: big.fetch, readCapability: async () => TOKEN })
	assert.deepEqual(await topics.topic('udrzba'), { ok: false, error: 'unavailable' })
	const bigAnswer = counting(() => streamed(JSON.stringify({ data: { topic: detail } }), '10'))
	assert.deepEqual(
		await new RemoteTopics({ fetch: bigAnswer.fetch, readCapability: async () => TOKEN }).answer('udrzba', 4, {
			text: 'A',
		}),
		{ ok: false, error: 'unknown' },
		'a 2xx write applied even if unreadable',
	)
})

test('client: daemon answers are parsed strictly before caching', async () => {
	const bodies: unknown[] = [
		{ data: { ...topicList(), extra: 1 } },
		{ data: topicList(), extra: true },
		topicList(),
		{ data: { ...topicList(), topics: [{ ...topicList().topics[0], signalId: 4 }] } },
	]
	for (const body of bodies) {
		const daemon = counting(() => json(body))
		const topics = new RemoteTopics({ fetch: daemon.fetch, readCapability: async () => TOKEN })
		assert.deepEqual(await topics.list(), { ok: false, error: 'unavailable' }, JSON.stringify(body).slice(0, 80))
	}
	const linkRef = counting(() =>
		json({
			data: topicDetail({
				pullRequests: [
					{ url: 'x', repo: 'r', number: 1, title: 't', state: null, draft: false, ref: '/doc.md' } as never,
				],
			}),
		}),
	)
	assert.deepEqual(
		await new RemoteTopics({ fetch: linkRef.fetch, readCapability: async () => TOKEN }).topic('udrzba'),
		{
			ok: false,
			error: 'unavailable',
		},
	)
	const malformed = counting(() => new Response('{"data":', { status: 200 }))
	assert.deepEqual(await new RemoteTopics({ fetch: malformed.fetch, readCapability: async () => TOKEN }).list(), {
		ok: false,
		error: 'unavailable',
	})
})

test('client: bad slugs, ids and bodies are refused without a request', async () => {
	const daemon = counting(() => json({ data: topicDetail() }))
	const topics = new RemoteTopics({ fetch: daemon.fetch, readCapability: async () => TOKEN })
	assert.deepEqual(await topics.topic('../x'), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.topic('UPPER'), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.answer('udrzba', 0, { text: 'A' }), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.answer('udrzba', 1.5, { text: 'A' }), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.answer('udrzba', 4, { text: ' ' }), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.answer('udrzba', 4, { text: 'x'.repeat(2001) }), { ok: false, error: 'invalid' })
	const malformed = new RemoteTopics({ fetch: daemon.fetch, readCapability: async () => 'not-a-capability\r\nX: 1' })
	assert.deepEqual(await malformed.topic('udrzba'), { ok: false, error: 'unavailable' })
	assert.equal(daemon.calls.length, 0)
})

test('client: a failed list read keeps the last good list only within the stale window', async () => {
	let now = 1_000_000
	let fail = false
	const daemon = counting(() =>
		fail
			? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
			: json({ data: topicList() }),
	)
	const topics = new RemoteTopics({
		fetch: daemon.fetch,
		readCapability: async () => TOKEN,
		now: () => now,
		cacheMs: 1_000,
		staleMs: 10_000,
	})
	const good = await topics.list()
	assert.equal(good.ok, true)
	now += 500
	assert.deepEqual(await topics.list(), good, 'cached')
	assert.equal(daemon.calls.length, 1)
	fail = true
	now += 1_000
	assert.deepEqual(await topics.list(), good, 'a failed read serves the last good list')
	now += 500
	assert.deepEqual(await topics.list(), good)
	assert.equal(daemon.calls.length, 2, 'no new read right after a failure')
	now += 9_000
	assert.deepEqual(await topics.list(), { ok: false, error: 'unavailable' }, 'too old to show as current')
})

test('client: dispose aborts in-flight work and refuses later calls', async () => {
	let release!: (response: Response) => void
	const held = counting(
		() =>
			new Promise<Response>(resolve => {
				release = resolve
			}),
	)
	const topics = new RemoteTopics({ fetch: held.fetch, readCapability: async () => TOKEN })
	const pending = topics.list()
	await new Promise(resolve => setImmediate(resolve))
	topics.dispose()
	release(json({ data: topicList() }))
	assert.deepEqual(await pending, { ok: false, error: 'unavailable' })
	assert.deepEqual(await topics.answer('udrzba', 4, { text: 'A' }), { ok: false, error: 'unavailable' })
	assert.equal(held.calls.length, 1)
	assert.ok(held.calls[0]?.signal?.aborted)
})

test('client: a real loopback daemon gets the bearer on the fixed paths', async t => {
	const seen: Array<{ method?: string; url?: string; authorization?: string }> = []
	const server = createServer((request, response) => {
		seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization })
		response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: topicList() }))
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	t.after(() => server.close())
	const topics = new RemoteTopics({
		daemonUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		readCapability: async () => TOKEN,
	})
	assert.equal((await topics.list()).ok, true)
	assert.deepEqual(seen, [{ method: 'GET', url: '/api/topics/remote', authorization: `Bearer ${TOKEN}` }])
})

test('the runtime asks the daemon nothing until a browser opens Topics', async t => {
	const root = scratch(t)
	const assets = join(root, 'assets')
	const state = join(root, 'state')
	mkdirSync(assets, { mode: 0o700 })
	mkdirSync(state, { mode: 0o700 })
	for (const name of ['index.html', 'remote.js', 'remote.css']) writeFileSync(join(assets, name), '')
	let hits = 0
	const daemon = createServer((_request, response) => {
		hits += 1
		response.writeHead(500).end()
	})
	await new Promise<void>(resolve => daemon.listen(0, '127.0.0.1', resolve))
	t.after(() => daemon.close())
	const saved = { url: process.env.HELM_REMOTE_DAEMON_URL, auth: process.env.HELM_REMOTE_SIGNALS_AUTH_FILE }
	t.after(() => {
		if (saved.url === undefined) Reflect.deleteProperty(process.env, 'HELM_REMOTE_DAEMON_URL')
		else process.env.HELM_REMOTE_DAEMON_URL = saved.url
		if (saved.auth === undefined) Reflect.deleteProperty(process.env, 'HELM_REMOTE_SIGNALS_AUTH_FILE')
		else process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = saved.auth
	})
	process.env.HELM_REMOTE_DAEMON_URL = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`
	process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = join(root, 'absent-token')
	const runtime = await startRemoteRuntime({
		root: state,
		origin: 'https://remote.example',
		assetsDirectory: assets,
		port: 0,
		piSessionRoots: [],
	})
	await runtime.stop()
	assert.equal(hits, 0)
})

// ---------- visuals: image bytes (docs/plans/topics/visuals.md §7) ----------

/** A real (tiny, header-valid) PNG of `width` × `height`: signature, IHDR, an empty IDAT, IEND. */
function png(width: number, height: number): Uint8Array {
	const chunk = (type: string, data: Uint8Array) => {
		const out = new Uint8Array(12 + data.length)
		const view = new DataView(out.buffer)
		view.setUint32(0, data.length)
		out.set(new TextEncoder().encode(type), 4)
		out.set(data, 8)
		return out
	}
	const ihdr = new Uint8Array(13)
	new DataView(ihdr.buffer).setUint32(0, width)
	new DataView(ihdr.buffer).setUint32(4, height)
	ihdr.set([8, 6, 0, 0, 0], 8)
	const parts = [
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', new Uint8Array(0)),
		chunk('IEND', new Uint8Array(0)),
	]
	const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
	let at = 0
	for (const part of parts) {
		bytes.set(part, at)
		at += part.length
	}
	return bytes
}

function image(bytes: Uint8Array, type = 'image/png', status = 200): Response {
	return new Response(bytes, { status, headers: { 'Content-Type': type, 'Content-Length': String(bytes.length) } })
}

const VISUAL = '/v1/topics/udrzba/visuals/7/image'

test('an image visual reaches a device as checked bytes with the sniffed type, sandboxed and never cached', async t => {
	const bytes = png(640, 400)
	const f = fixture(t, {
		handler: call =>
			call.path === '/api/topics/remote/udrzba/visuals/7/image' ? image(bytes) : json({ error: 'nf' }, 404),
	})
	const device = f.device(false)
	const response = await f.request(VISUAL, device.credential)
	assert.equal(response.status, 200)
	assert.equal(response.headers.get(TOPICS_HEADER), '1')
	assert.equal(response.headers.get('Content-Type'), 'image/png')
	assert.equal(response.headers.get('Content-Length'), String(bytes.length))
	assert.equal(response.headers.get('Cache-Control'), 'no-store')
	assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
	assert.equal(response.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox")
	assert.equal(response.headers.get('Cross-Origin-Resource-Policy'), 'same-origin')
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
	assert.deepEqual(f.daemon.calls, [
		{
			method: 'GET',
			path: '/api/topics/remote/udrzba/visuals/7/image',
			authorization: `Bearer ${f.token}`,
			body: null,
		},
	])
})

test('image bytes that are not what they claim, too big or over the pixel cap never reach the phone', async t => {
	const f = fixture(t)
	const device = f.device()
	const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
	const cases: Array<[string, DaemonHandler, number, string]> = [
		['declared jpeg, bytes png', () => image(png(10, 10), 'image/jpeg'), 503, 'unavailable'],
		['an svg as png', () => image(svg, 'image/png'), 503, 'unavailable'],
		['json body', () => json({ data: 1 }), 503, 'unavailable'],
		['over the pixel cap', () => image(png(10_000, 10_000)), 503, 'unavailable'],
		['a good one', () => image(png(10, 10)), 200, ''],
		['gone', () => json({ error: 'Image not found' }, 404), 404, 'not_found'],
	]
	for (const [name, handler, status, error] of cases) {
		f.daemon.set(handler)
		const response = await f.request(VISUAL, device.credential)
		assert.equal(response.status, status, name)
		if (error) assert.deepEqual(await response.json(), { error }, name)
		else await response.arrayBuffer()
	}
	f.daemon.set(
		() =>
			new Response(png(10, 10), {
				headers: { 'Content-Type': 'image/png', 'Content-Length': String(TOPICS_IMAGE_BYTES + 1) },
			}),
	)
	assert.equal((await f.request(VISUAL, device.credential)).status, 503)
	const calls = f.daemon.calls.length
	assert.equal((await f.request('/v1/topics/udrzba/visuals/0/image', device.credential)).status, 400)
	assert.equal((await f.request('/v1/topics/Bad/visuals/7/image', device.credential)).status, 400)
	assert.equal(
		(await f.request(VISUAL, device.credential, undefined, { [TOPICS_HEADER]: '' })).status,
		404,
		'not negotiated',
	)
	assert.equal((await f.request(VISUAL, null)).status, 401)
	const scoped = f.device(true, false, [randomUUID()])
	assert.equal((await f.request(VISUAL, scoped.credential)).status, 404)
	assert.equal(f.daemon.calls.length, calls, 'refused before the daemon')
})

test('client: a phone that went away leaves the image queue at once and never starts its read', async () => {
	const releases: Array<() => void> = []
	const urls: string[] = []
	const daemon = {
		calls: urls,
		fetch: (async (input: string | URL | Request) => {
			urls.push(String(input instanceof Request ? input.url : input))
			return new Promise<Response>(resolve => {
				releases.push(() => resolve(image(png(4, 4))))
			})
		}) as typeof globalThis.fetch,
	}
	const topics = new RemoteTopics({ fetch: daemon.fetch, readCapability: async () => TOKEN })
	const settle = async () => {
		for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
	}
	const busy = Array.from({ length: 3 }, (_, index) => topics.visualImage('udrzba', index + 1))
	const gone = new AbortController()
	const waiting = topics.visualImage('udrzba', 4, gone.signal)
	const next = topics.visualImage('udrzba', 5)
	await settle()
	assert.equal(daemon.calls.length, 3)
	gone.abort()
	assert.deepEqual(await waiting, { ok: false, error: 'unavailable' }, 'answered without waiting for a slot')
	// A freed slot goes to the next phone still waiting, not to the one that left.
	releases.shift()?.()
	await settle()
	assert.equal(daemon.calls.length, 4)
	assert.match(urls[3] ?? '', /visuals\/5\/image/)
	// Woken for a slot after it left: the slot passes on.
	const late = new AbortController()
	const lateRead = topics.visualImage('udrzba', 6, late.signal)
	const after = topics.visualImage('udrzba', 7)
	await settle()
	releases.shift()?.()
	late.abort()
	await settle()
	assert.deepEqual(await lateRead, { ok: false, error: 'unavailable' })
	while (releases.length > 0) {
		releases.shift()?.()
		await settle()
	}
	assert.ok((await after).ok)
	assert.ok((await next).ok)
	assert.ok((await Promise.all(busy)).every(result => result.ok))
	assert.equal(
		urls.some(url => /visuals\/(4|6)\/image/.test(url)),
		false,
		'never read',
	)
	// Already aborted: nothing at all.
	const done = new AbortController()
	done.abort()
	assert.deepEqual(await topics.visualImage('udrzba', 8, done.signal), { ok: false, error: 'unavailable' })
	topics.dispose()
})

test('client: image reads run at most three at a time and the rest wait their turn', async () => {
	const releases: Array<() => void> = []
	let active = 0
	let peak = 0
	const daemon = counting(
		() =>
			new Promise<Response>(resolve => {
				active += 1
				peak = Math.max(peak, active)
				releases.push(() => {
					active -= 1
					resolve(image(png(4, 4)))
				})
			}),
	)
	const topics = new RemoteTopics({ fetch: daemon.fetch, readCapability: async () => TOKEN })
	const reads = Array.from({ length: 5 }, (_, index) => topics.visualImage('udrzba', index + 1))
	for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
	assert.equal(daemon.calls.length, 3)
	while (releases.length > 0 || daemon.calls.length < 5) {
		releases.shift()?.()
		await new Promise(resolve => setImmediate(resolve))
		for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve))
	}
	const results = await Promise.all(reads)
	assert.equal(peak, 3)
	assert.ok(results.every(result => result.ok && result.value.type === 'png'))
	assert.equal(new Headers(daemon.calls[0]?.headers).get('Accept'), 'image/png, image/jpeg, image/webp')
	assert.deepEqual(await topics.visualImage('udrzba', 0), { ok: false, error: 'invalid' })
	assert.deepEqual(await topics.visualImage('Bad', 1), { ok: false, error: 'invalid' })
	topics.dispose()
	assert.deepEqual(await topics.visualImage('udrzba', 1), { ok: false, error: 'unavailable' })
})
