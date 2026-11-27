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
	type RemoteSignalList,
	type RemoteSignalThread,
	SIGNALS_HEADER,
	SIGNALS_REQUEST_BYTES,
	remoteSignalThreadResponseSchema,
	remoteSignalsResponseSchema,
} from '../src/remote/signals-protocol.js'
import { RemoteSignals } from '../src/remote/signals.js'

const NOW = Date.parse('2026-11-27T10:00:00.000Z')
const ACTIVITY = '2026-11-27T09:58:00.000Z'

function scratch(t: { after(fn: () => void): void }) {
	const root = realpathSync(mkdtempSync('/tmp/hr-sig-'))
	chmodSync(root, 0o700)
	t.after(() => rmSync(root, { recursive: true, force: true }))
	return root
}

function capability(): string {
	return randomBytes(32).toString('base64url')
}

function signalThread(overrides: Partial<RemoteSignalThread> = {}): RemoteSignalThread {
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
		body: 'Which variant?\nA or B.',
		links: [],
		choices: ['A', 'B'],
		reply: null,
		replyAt: null,
		replyState: 'none',
		replyAgent: null,
		url: null,
		canReply: true,
		...overrides,
	}
}

function signalList(threads: RemoteSignalThread[] = [signalThread()]): RemoteSignalList {
	return {
		generatedAt: '2026-11-27T10:00:00.000Z',
		threads,
		sources: [{ source: 'github', status: 'ok', detail: null, lastOkAt: '2026-11-27T09:59:00.000Z' }],
		omitted: 0,
		filteredCount: 2,
	}
}

interface DaemonCall {
	method: string
	path: string
	authorization: string | null
	body: unknown
}

type DaemonHandler = (call: DaemonCall, signal: AbortSignal) => Response | Promise<Response>

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A fake daemon behind an injected fetch: it records every request it receives. */
function fakeDaemon(handler?: DaemonHandler) {
	const calls: DaemonCall[] = []
	let current: DaemonHandler =
		handler ??
		(call => {
			if (call.method === 'GET' && call.path === '/api/signals/remote') return json({ data: signalList() })
			const match = /^\/api\/signals\/remote\/(\d+)(?:\/(reply|done|seen))?$/.exec(call.path)
			if (!match) return json({ error: 'not found' }, 404)
			const action = match[2]
			const body = call.body as { text?: string } | null
			return json({
				data: {
					thread: signalThread(
						action === 'reply'
							? { reply: body?.text ?? null, replyAt: ACTIVITY, replyState: 'pending' }
							: action === 'done'
								? { state: 'done', closedBy: 'jakub', canReply: false }
								: action === 'seen'
									? { state: 'seen' }
									: {},
					),
				},
			})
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
	const signals = new RemoteSignals({
		fetch: daemon.fetch,
		readCapability: options.readCapability ?? (async () => token),
		timeoutMs: options.timeoutMs,
		now: options.now,
	})
	const host = new RemoteHost({ origin: 'https://remote.example', access, signals, now: options.now })
	t.after(() => host.revoke())
	function device(answer = true, personalCurrentAndFuture = true, scopeIds: string[] = [], prompt = answer) {
		const pairing = access.createPairing('fixture', {
			personalCurrentAndFuture,
			scopeIds,
			operations: { read: true, prompt, interrupt: answer, answer },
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
				[SIGNALS_HEADER]: '1',
				...(body === undefined
					? {}
					: { Origin: 'https://remote.example', 'Content-Type': 'application/json', 'X-Helm-Remote': '1' }),
				...headers,
			},
			...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
		})
	}
	return { access, daemon, signals, host, token, device, request }
}

test('the signals list reaches a paired personal device through the Signals-only capability', async t => {
	const f = fixture(t)
	const device = f.device()
	const response = await f.request('/v1/signals', device.credential)
	assert.equal(response.status, 200)
	assert.equal(response.headers.get(SIGNALS_HEADER), '1')
	assert.equal(response.headers.get('Cache-Control'), 'no-store')
	const body = remoteSignalsResponseSchema.parse(await response.json())
	assert.equal(body.hostEpoch, f.host.epoch)
	assert.equal(body.canAnswer, true)
	assert.equal(body.canReply, true)
	assert.deepEqual(body.threads, signalList().threads)
	assert.equal(body.filteredCount, 2)
	assert.deepEqual(f.daemon.calls, [
		{ method: 'GET', path: '/api/signals/remote', authorization: `Bearer ${f.token}`, body: null },
	])

	const one = await f.request('/v1/signals/7', device.credential)
	assert.equal(one.status, 200)
	assert.equal(remoteSignalThreadResponseSchema.parse(await one.json()).thread.id, 7)
	assert.equal(f.daemon.calls.at(-1)?.path, '/api/signals/remote/7')
})

test('a read-only device sees the list but cannot answer, close or mark seen', async t => {
	const f = fixture(t)
	const device = f.device(false)
	const response = await f.request('/v1/signals', device.credential)
	assert.equal(response.status, 200)
	const listed = remoteSignalsResponseSchema.parse(await response.json())
	assert.equal(listed.canAnswer, false)
	assert.equal(listed.canReply, false)
	const before = f.daemon.calls.length
	for (const [path, body] of [
		['/v1/signals/7/reply', { hostEpoch: f.host.epoch, text: 'A', expectedActivityAt: ACTIVITY }],
		['/v1/signals/7/done', { hostEpoch: f.host.epoch, expectedActivityAt: ACTIVITY }],
		['/v1/signals/7/seen', { hostEpoch: f.host.epoch }],
	] as const) {
		const refused = await f.request(path, device.credential, body)
		assert.equal(refused.status, 403, path)
		assert.deepEqual(await refused.json(), { error: 'forbidden' })
	}
	assert.equal(f.daemon.calls.length, before, 'no write reaches the daemon')
})

test('an answer-only device (no prompt) may close and mark seen but not send an answer', async t => {
	const f = fixture(t)
	const device = f.device(true, true, [], false)
	const listed = remoteSignalsResponseSchema.parse(await (await f.request('/v1/signals', device.credential)).json())
	assert.equal(listed.canAnswer, true)
	assert.equal(listed.canReply, false)
	const before = f.daemon.calls.length
	const refused = await f.request('/v1/signals/7/reply', device.credential, {
		hostEpoch: f.host.epoch,
		text: 'A',
		expectedActivityAt: ACTIVITY,
	})
	assert.equal(refused.status, 403)
	assert.deepEqual(await refused.json(), { error: 'forbidden' })
	assert.equal(f.daemon.calls.length, before, 'the answer never reaches the daemon')
	const seen = await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: f.host.epoch })
	assert.equal(seen.status, 200)
})

test('a scoped (non-personal) device does not see Signals at all', async t => {
	const f = fixture(t)
	const device = f.device(true, false, [randomUUID()])
	assert.equal((await f.request('/v1/signals', device.credential)).status, 404)
	assert.equal((await f.request('/v1/signals/7', device.credential)).status, 404)
	const write = await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: f.host.epoch })
	assert.equal(write.status, 404)
	assert.equal(f.daemon.calls.length, 0)
})

test('signals are negotiated: no header or no dependency is unsupported, no cookie is unauthorized', async t => {
	const f = fixture(t)
	const device = f.device()
	const missing = await f.request('/v1/signals', device.credential, undefined, { [SIGNALS_HEADER]: '' })
	assert.equal(missing.status, 404)
	assert.deepEqual(await missing.json(), { error: 'unsupported' })
	assert.equal(missing.headers.get(SIGNALS_HEADER), null)
	assert.equal((await f.request('/v1/signals', null)).status, 401)
	assert.equal((await f.request('/v1/signals/7/seen', null, { hostEpoch: f.host.epoch })).status, 401)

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
	const response = await bare.browser.request('/v1/signals', {
		headers: { Host: 'remote.example', Cookie: `__Host-helm-remote=${other.credential}`, [SIGNALS_HEADER]: '1' },
	})
	assert.equal(response.status, 404)
	assert.deepEqual(await response.json(), { error: 'unsupported' })
	assert.equal(f.daemon.calls.length, 0)
})

test('writes are refused before the daemon for origin, CSRF, size, shape, id and host epoch', async t => {
	const f = fixture(t)
	const device = f.device()
	const good = { hostEpoch: f.host.epoch, text: 'A', expectedActivityAt: ACTIVITY }
	const cases: Array<[string, Response, number, unknown]> = [
		[
			'foreign origin',
			await f.request('/v1/signals/7/reply', device.credential, good, { Origin: 'https://evil.example' }),
			403,
			{ error: 'origin_denied' },
		],
		[
			'missing X-Helm-Remote',
			await f.request('/v1/signals/7/reply', device.credential, good, { 'X-Helm-Remote': '' }),
			403,
			{ error: 'csrf_denied' },
		],
		[
			'oversize',
			await f.request('/v1/signals/7/reply', device.credential, {
				...good,
				text: 'x'.repeat(SIGNALS_REQUEST_BYTES + 1),
			}),
			413,
			{ error: 'payload_too_large' },
		],
		[
			'extra field',
			await f.request('/v1/signals/7/reply', device.credential, { ...good, terminal: randomUUID() }),
			400,
			{ error: 'invalid' },
		],
		[
			'empty answer',
			await f.request('/v1/signals/7/reply', device.credential, { ...good, text: '   ' }),
			400,
			{ error: 'invalid' },
		],
		['bad id', await f.request('/v1/signals/0/reply', device.credential, good), 400, { error: 'invalid' }],
		[
			'unsafe id',
			await f.request('/v1/signals/99999999999999999/done', device.credential, {
				hostEpoch: f.host.epoch,
				expectedActivityAt: ACTIVITY,
			}),
			400,
			{ error: 'invalid' },
		],
		['bad thread read id', await f.request('/v1/signals/-1', device.credential), 400, { error: 'invalid' }],
		[
			'stale host epoch',
			await f.request('/v1/signals/7/reply', device.credential, { ...good, hostEpoch: randomUUID() }),
			409,
			{ error: 'stale_target' },
		],
		[
			'stale epoch on seen',
			await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: randomUUID() }),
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

test('a reply, done and seen reach the daemon as its own narrow bodies and echo the thread', async t => {
	const f = fixture(t)
	const device = f.device()
	const reply = await f.request('/v1/signals/7/reply', device.credential, {
		hostEpoch: f.host.epoch,
		text: '  Variant B  ',
		expectedActivityAt: ACTIVITY,
	})
	assert.equal(reply.status, 200)
	assert.equal(reply.headers.get(SIGNALS_HEADER), '1')
	const replied = remoteSignalThreadResponseSchema.parse(await reply.json())
	assert.equal(replied.hostEpoch, f.host.epoch)
	assert.equal(replied.thread.replyState, 'pending')
	const done = await f.request('/v1/signals/7/done', device.credential, {
		hostEpoch: f.host.epoch,
		expectedActivityAt: ACTIVITY,
	})
	assert.equal(done.status, 200)
	assert.equal(remoteSignalThreadResponseSchema.parse(await done.json()).thread.state, 'done')
	const seen = await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: f.host.epoch })
	assert.equal(seen.status, 200)
	assert.deepEqual(
		f.daemon.calls.map(call => [call.method, call.path, call.body]),
		[
			['POST', '/api/signals/remote/7/reply', { text: 'Variant B', expectedActivityAt: ACTIVITY }],
			['POST', '/api/signals/remote/7/done', { expectedActivityAt: ACTIVITY }],
			['POST', '/api/signals/remote/7/seen', {}],
		],
	)
})

test('daemon outcomes map to stale, not_found, invalid, unavailable and unknown', async t => {
	const f = fixture(t, { timeoutMs: 40 })
	const device = f.device()
	const body = { hostEpoch: f.host.epoch, expectedActivityAt: ACTIVITY }
	const outcomes: Array<[DaemonHandler, number, string]> = [
		[() => json({ error: 'renewed' }, 409), 409, 'stale'],
		[() => json({ error: 'missing' }, 404), 404, 'not_found'],
		[() => json({ error: 'not an ask' }, 400), 400, 'invalid'],
		[() => json({ error: 'boom' }, 500), 503, 'unavailable'],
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
	]
	for (const [handler, status, error] of outcomes) {
		f.daemon.set(handler)
		const before = f.daemon.calls.length
		const response = await f.request('/v1/signals/7/done', device.credential, body)
		assert.equal(response.status, status, error)
		assert.deepEqual(await response.json(), { error })
		assert.equal(f.daemon.calls.length, before + 1, `${error}: sent exactly once, never retried`)
	}
})

test('a write that times out answers unknown and is not retried', async t => {
	const f = fixture(t, { timeoutMs: 30, handler: () => new Promise<Response>(() => {}) })
	const device = f.device()
	const started = Date.now()
	const response = await f.request('/v1/signals/7/reply', device.credential, {
		hostEpoch: f.host.epoch,
		text: 'A',
		expectedActivityAt: ACTIVITY,
	})
	assert.equal(response.status, 504)
	assert.deepEqual(await response.json(), { error: 'unknown' })
	assert.ok(Date.now() - started < 2_000)
	await new Promise(resolve => setTimeout(resolve, 60))
	assert.equal(f.daemon.calls.length, 1)
})

test('a daemon that is down makes the list unavailable', async t => {
	const f = fixture(t, {
		handler: () => {
			throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
		},
	})
	const response = await f.request('/v1/signals', f.device().credential)
	assert.equal(response.status, 503)
	assert.deepEqual(await response.json(), { error: 'unavailable' })
})

test('a missing capability makes Signals unavailable without contacting the daemon', async t => {
	const f = fixture(t, {
		readCapability: async () => {
			throw new Error('ENOENT')
		},
	})
	const device = f.device()
	assert.equal((await f.request('/v1/signals', device.credential)).status, 503)
	const write = await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: f.host.epoch })
	assert.equal(write.status, 503)
	assert.equal(f.daemon.calls.length, 0)
})

test('one daemon list read serves every device, and a write makes the next read fresh', async t => {
	const f = fixture(t)
	const first = f.device()
	const second = f.device(false)
	const [a, b] = await Promise.all([
		f.request('/v1/signals', first.credential),
		f.request('/v1/signals', second.credential),
	])
	assert.equal(a.status, 200)
	assert.equal(b.status, 200)
	assert.equal((await f.request('/v1/signals', second.credential)).status, 200)
	assert.equal(f.daemon.calls.length, 1)
	assert.equal((await f.request('/v1/signals/7/seen', first.credential, { hostEpoch: f.host.epoch })).status, 200)
	assert.equal((await f.request('/v1/signals', second.credential)).status, 200)
	assert.deepEqual(
		f.daemon.calls.map(call => call.path),
		['/api/signals/remote', '/api/signals/remote/7/seen', '/api/signals/remote'],
	)
})

test('a rotated capability is re-read once after a 401; an unchanged one is not retried', async t => {
	const token = capability()
	const accepted = capability()
	const f = fixture(t, {
		readCapability: async () => token,
		handler: call =>
			call.authorization === `Bearer ${accepted}`
				? json({ data: { thread: signalThread({ state: 'seen' }) } })
				: json({ error: 'unauthorized' }, 401),
	})
	const device = f.device()
	const refused = await f.request('/v1/signals/7/seen', device.credential, { hostEpoch: f.host.epoch })
	assert.equal(refused.status, 503)
	assert.equal(f.daemon.calls.length, 1, 'the same capability is not sent twice')

	let reads = 0
	const rotating = fixture(t, {
		readCapability: async () => {
			reads += 1
			return reads === 1 ? token : accepted
		},
		handler: call =>
			call.authorization === `Bearer ${accepted}`
				? json({ data: { thread: signalThread({ state: 'seen' }) } })
				: json({ error: 'unauthorized' }, 401),
	})
	const other = rotating.device()
	const response = await rotating.request('/v1/signals/7/seen', other.credential, { hostEpoch: rotating.host.epoch })
	assert.equal(response.status, 200)
	assert.deepEqual(
		rotating.daemon.calls.map(call => call.authorization),
		[`Bearer ${token}`, `Bearer ${accepted}`],
	)
})

for (const boundary of ['device-revoked', 'expired', 'host-revoked'] as const) {
	test(`signals disclosure refuses ${boundary} while the daemon read is held`, async t => {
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
				return json({ data: signalList() })
			},
		})
		const device = f.device()
		const pending = f.request('/v1/signals', device.credential)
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

test('a device revoked while its write is held gets no thread back', async t => {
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
			return json({ data: { thread: signalThread({ state: 'done' }) } })
		},
	})
	const device = f.device()
	const pending = f.request('/v1/signals/7/done', device.credential, {
		hostEpoch: f.host.epoch,
		expectedActivityAt: ACTIVITY,
	})
	await entered
	f.access.revoke(device.principal.deviceId)
	release()
	const response = await pending
	assert.equal(response.status, 401)
	assert.deepEqual(await response.json(), { error: 'unauthorized' })
})

test('the runtime asks the daemon nothing until a browser opens Signals', async t => {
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
	const saved = {
		url: process.env.HELM_REMOTE_DAEMON_URL,
		auth: process.env.HELM_REMOTE_SIGNALS_AUTH_FILE,
	}
	t.after(() => {
		if (saved.url === undefined) Reflect.deleteProperty(process.env, 'HELM_REMOTE_DAEMON_URL')
		else process.env.HELM_REMOTE_DAEMON_URL = saved.url
		if (saved.auth === undefined) Reflect.deleteProperty(process.env, 'HELM_REMOTE_SIGNALS_AUTH_FILE')
		else process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = saved.auth
	})
	process.env.HELM_REMOTE_DAEMON_URL = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`
	process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = join(root, 'absent-signals-token')
	const runtime = await startRemoteRuntime({
		root: state,
		origin: 'https://remote.example',
		assetsDirectory: assets,
		port: 0,
		piSessionRoots: [],
	})
	try {
		assert.equal(runtime.reused, false)
	} finally {
		await runtime.stop()
	}
	assert.equal(hits, 0)

	// A non-loopback daemon URL disables Signals instead of failing startup.
	process.env.HELM_REMOTE_DAEMON_URL = 'http://example.com:7474'
	const refused = await startRemoteRuntime({
		root: join(root, 'state-two'),
		origin: 'https://remote.example',
		assetsDirectory: assets,
		port: 0,
		piSessionRoots: [],
	})
	await refused.stop()
	assert.equal(hits, 0)
})
