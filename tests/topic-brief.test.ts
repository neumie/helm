// Topic brief ("Brief me" in the Topics column): where the dispatcher runs (src/dispatcher/target.ts,
// /api/dispatcher, `helm dispatcher`), and how Electron main types the request into it through the agent
// dock (app/src/topic-brief.ts, TopicsMain's `topics:brief`). The dock and the daemon are fakes.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Hono } from 'hono'
import briefModule from '../app/src/topic-brief.ts'
import topicsMainModule from '../app/src/topics-main.ts'
import { runDispatcherCli } from '../src/cli/dispatcher.ts'
import { DB } from '../src/db/client.ts'
import {
	DISPATCHER_TARGET_KEY,
	type DispatcherTarget,
	detectDispatcherTarget,
	dispatcherTargetInputSchema,
	readDispatcherTarget,
	writeDispatcherTarget,
} from '../src/dispatcher/target.ts'
import { dispatcherRoutes } from '../src/server/routes/dispatcher.ts'
import { promptNotByJakub } from '../src/topics/terminal-prompts.ts'

type BriefModule = typeof import('../app/src/topic-brief.ts')
type AgentDockSnapshot = import('../app/src/agent-dock/model.ts').AgentDockSnapshot
type AgentDockActResult = import('../app/src/agent-dock/model.ts').AgentDockActResult
type AgentDockActRequest = import('../app/src/agent-dock/model.ts').AgentDockActRequest
type AgentDockPromptRequest = import('../app/src/agent-dock/model.ts').AgentDockPromptRequest
type DockSession = import('../app/src/agent-dock/model.ts').DockSession
type DockItem = import('../app/src/agent-dock/model.ts').DockItem
type HelmResult<T> = import('../app/src/shared-helm.ts').HelmResult<T>

const {
	TopicBriefs,
	topicBriefPrompt,
	dispatcherView,
	dispatcherSession,
	TOPIC_BRIEF_REPEAT_MS,
	BRIEF_NOT_SET,
	BRIEF_DOCK_OFF,
	BRIEF_READ_ONLY,
	BRIEF_UNCONFIRMED,
} = briefModule as BriefModule
const { TopicsMain } = topicsMainModule as typeof import('../app/src/topics-main.ts')

const NOW = Date.UTC(2026, 11, 16, 10, 0)
const OKENA = '5d3f8a2e-1c47-4b9e-9a06-3e7b2c8f41d0'

// --- target -------------------------------------------------------------------

test('dispatcher target: Helm and Okena shapes validate, anything else is refused', () => {
	assert.ok(dispatcherTargetInputSchema.safeParse({ kind: 'helm', profile: 'work', terminal: '904e2aed' }).success)
	assert.ok(
		dispatcherTargetInputSchema.safeParse({ kind: 'helm', profile: 'profile-0123456789ab', terminal: 'abc' }).success,
	)
	const okena = dispatcherTargetInputSchema.parse({
		kind: 'okena',
		terminal: OKENA.toUpperCase(),
		name: ' disp\u202e ',
	})
	assert.deepEqual(okena, { kind: 'okena', terminal: OKENA, name: 'disp' })
	for (const bad of [
		{ kind: 'helm', profile: 'Work', terminal: 'x' },
		{ kind: 'helm', profile: 'work', terminal: '../x' },
		{ kind: 'okena', terminal: 'not-a-uuid' },
		{ kind: 'okena', terminal: OKENA, extra: 1 },
		{ kind: 'tmux', terminal: 'x' },
	])
		assert.equal(dispatcherTargetInputSchema.safeParse(bad).success, false, JSON.stringify(bad))
})

test('dispatcher target: detection prefers the Okena pane and never returns the Helm token', () => {
	const token = 'v1.work.904e2aed.c2VjcmV0LW1hYw'
	assert.deepEqual(detectDispatcherTarget({ OKENA_TERMINAL_ID: OKENA, HELM_CLAUDE_REMOTE_TOKEN: token }), {
		target: { kind: 'okena', terminal: OKENA },
	})
	const helm = detectDispatcherTarget({ HELM_CLAUDE_REMOTE_TOKEN: token })
	assert.deepEqual(helm, { target: { kind: 'helm', profile: 'work', terminal: '904e2aed' } })
	assert.equal(JSON.stringify(helm).includes('c2VjcmV0'), false)
	assert.ok('error' in detectDispatcherTarget({}))
	assert.ok('error' in detectDispatcherTarget({ HELM_CLAUDE_REMOTE_TOKEN: 'garbage' }))
	assert.ok('error' in detectDispatcherTarget({ OKENA_TERMINAL_ID: 'nope' }))
})

function tempDb(): { db: DB; done(): void } {
	const dir = mkdtempSync(join(tmpdir(), 'helm-brief-'))
	const db = new DB(join(dir, 'helm.db'))
	return {
		db,
		done: () => {
			db.close()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

test('dispatcher target: stored in app_state, an unreadable value reads as not set', () => {
	const { db, done } = tempDb()
	try {
		assert.equal(readDispatcherTarget(db), null)
		const saved = writeDispatcherTarget(db, { kind: 'helm', profile: 'work', terminal: '904e2aed' }, new Date(NOW))
		assert.deepEqual(readDispatcherTarget(db), saved)
		db.setAppState(DISPATCHER_TARGET_KEY, '{"kind":"helm"')
		assert.equal(readDispatcherTarget(db), null)
	} finally {
		done()
	}
})

test('/api/dispatcher: GET, PUT (validated), DELETE', async () => {
	const { db, done } = tempDb()
	try {
		const app = new Hono().route('/dispatcher', dispatcherRoutes(db, { now: () => new Date(NOW) }))
		const get = async () => (await (await app.request('/dispatcher')).json()) as { data: { target: unknown } }
		assert.deepEqual(await get(), { data: { target: null } })
		const put = (body: string) =>
			app.request('/dispatcher', { method: 'PUT', body, headers: { 'content-type': 'application/json' } })
		assert.equal((await put('{"kind":"okena","terminal":"x"}')).status, 400)
		assert.equal((await put('nope')).status, 400)
		assert.equal((await put(JSON.stringify({ kind: 'okena', terminal: OKENA, name: 'x'.repeat(5000) }))).status, 413)
		const ok = await put(JSON.stringify({ kind: 'okena', terminal: OKENA, name: 'dispatcher' }))
		assert.equal(ok.status, 200)
		const target = { kind: 'okena', terminal: OKENA, name: 'dispatcher', setAt: new Date(NOW).toISOString() }
		assert.deepEqual(await ok.json(), { data: { target } })
		assert.deepEqual(await get(), { data: { target } })
		assert.equal((await app.request('/dispatcher', { method: 'DELETE' })).status, 200)
		assert.deepEqual(await get(), { data: { target: null } })
	} finally {
		done()
	}
})

// --- CLI ----------------------------------------------------------------------

function cliHarness(env: NodeJS.ProcessEnv = {}) {
	const calls: { method: string; url: string; body?: unknown }[] = []
	let stored: DispatcherTarget | null = null
	const fetchFake = (async (url: string | URL, init?: RequestInit) => {
		const method = init?.method ?? 'GET'
		const body = init?.body ? JSON.parse(String(init.body)) : undefined
		calls.push({ method, url: String(url), ...(body === undefined ? {} : { body }) })
		if (method === 'PUT') stored = { ...body, setAt: new Date(NOW).toISOString() }
		if (method === 'DELETE') stored = null
		return new Response(JSON.stringify({ data: { target: stored } }), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		})
	}) as typeof fetch
	const out: string[] = []
	const err: string[] = []
	const run = (args: string[]) =>
		runDispatcherCli(args, {
			out: line => {
				out.push(line)
			},
			err: line => err.push(line),
			env: { HELM_URL: 'http://127.0.0.1:9', ...env },
			fetch: fetchFake,
		})
	return { calls, out, err, run }
}

test('helm dispatcher here: sends the terminal this process runs in, never the token', async () => {
	const cli = cliHarness({ HELM_CLAUDE_REMOTE_TOKEN: 'v1.work.904e2aed.c2VjcmV0' })
	assert.equal(await cli.run(['here', '--name', 'dispatcher']), 0)
	assert.deepEqual(cli.calls[0]?.body, { kind: 'helm', profile: 'work', terminal: '904e2aed', name: 'dispatcher' })
	assert.equal(cli.calls[0]?.url, 'http://127.0.0.1:9/api/dispatcher')
	assert.equal(JSON.stringify(cli.calls).includes('c2VjcmV0'), false)
	assert.match(cli.out[0] ?? '', /^Dispatcher: dispatcher · Helm terminal 904e2aed \(work\)$/)
})

test('helm dispatcher: set/show/clear and usage errors', async () => {
	const cli = cliHarness()
	assert.equal(await cli.run(['here']), 2)
	assert.equal(await cli.run(['set']), 2)
	assert.equal(await cli.run(['set', '--okena', OKENA, '--helm', 'work:x']), 2)
	assert.equal(await cli.run(['set', '--helm', 'work']), 2)
	assert.equal(await cli.run(['show', '--name', 'x']), 2)
	assert.equal(await cli.run(['bogus']), 2)
	assert.equal(cli.calls.length, 0)
	assert.equal(await cli.run(['set', '--helm', 'work:904e2aed']), 0)
	assert.deepEqual(cli.calls.at(-1)?.body, { kind: 'helm', profile: 'work', terminal: '904e2aed' })
	assert.equal(await cli.run(['show']), 0)
	assert.match(cli.out.at(-1) ?? '', /Helm terminal 904e2aed \(work\) \(set /)
	assert.equal(await cli.run(['clear']), 0)
	assert.equal(cli.calls.at(-1)?.method, 'DELETE')
	assert.equal(await cli.run(['show']), 0)
	assert.match(cli.out.at(-1) ?? '', /not set/)
})

// --- delivery -----------------------------------------------------------------

const HELM_TARGET: DispatcherTarget = {
	kind: 'helm',
	profile: 'work',
	terminal: '904e2aed',
	setAt: new Date(NOW).toISOString(),
}

function session(patch: Partial<DockSession> = {}): DockSession {
	return {
		key: 'helm:work:904e2aed',
		source: 'helm',
		profile: 'helm:work',
		terminalId: '904e2aed',
		project: 'helm',
		name: 'dispatcher',
		status: 'idle',
		since: NOW,
		observedAt: NOW,
		subagents: 0,
		backgroundTasks: 0,
		backgroundShells: 0,
		queuedPrompts: 0,
		prLinks: [],
		hasTranscript: true,
		hooksAttached: true,
		channelAttached: false,
		sessionId: 'sid-1',
		lastMessage: { uuid: 'a-1', at: NOW, seen: true },
		...patch,
	} as DockSession
}

function snapshot(sessions: DockSession[], items: DockItem[] = []): AgentDockSnapshot {
	const health = { state: 'ok' as const, since: NOW, lastObservedAt: NOW }
	return { generatedAt: NOW, source: health, sources: { helm: health }, sessions, items }
}

function turnItem(owner: DockSession, id: number): DockItem {
	return {
		id,
		key: `turn:${owner.key}:m-${id}`,
		kind: 'turn',
		session: owner.key,
		openedAt: NOW,
		fact: { kind: 'turn', assistantUuid: `m-${id}`, text: 'Done.', endedAt: NOW, hadBackground: false },
		state: 'open',
	}
}

function briefHarness(
	options: {
		target?: DispatcherTarget | null
		snapshot?: AgentDockSnapshot | null
		readOnly?: boolean
		noDock?: boolean
	} = {},
) {
	let clock = NOW
	const calls: string[] = []
	const sent: { kind: 'act' | 'prompt'; request: AgentDockActRequest | AgentDockPromptRequest }[] = []
	let target: DispatcherTarget | null = options.target === undefined ? HELM_TARGET : options.target
	let outcome: AgentDockActResult = { ok: true, outcome: { status: 'sent', delivery: 'pty' } }
	let release: (() => void) | null = null
	const held = () =>
		new Promise<void>(done => {
			release = done
		})
	const dock = {
		current: options.snapshot === undefined ? snapshot([session()]) : options.snapshot,
		snapshot() {
			return this.current
		},
		async act(request: AgentDockActRequest) {
			sent.push({ kind: 'act', request })
			if (hold) await held()
			return outcome
		},
		async prompt(request: AgentDockPromptRequest) {
			sent.push({ kind: 'prompt', request })
			if (hold) await held()
			return outcome
		},
	}
	let hold = false
	const request = async <T>(_method: 'GET', path: string): Promise<HelmResult<T>> => {
		calls.push(path)
		if (path === '/dispatcher') return { data: { target } as T }
		if (path === '/topics/udrzba') return { data: { slug: 'udrzba', title: 'Údržba <b>' } as T }
		return { error: 'Topic not found', status: 404 }
	}
	const briefs = new TopicBriefs({
		request,
		dock: options.noDock ? null : dock,
		readOnly: options.readOnly ?? false,
		now: () => clock,
	})
	return {
		briefs,
		dock,
		calls,
		sent,
		setTarget: (next: DispatcherTarget | null) => {
			target = next
		},
		setOutcome: (next: AgentDockActResult) => {
			outcome = next
		},
		hold: () => {
			hold = true
		},
		release: () => {
			hold = false
			release?.()
			release = null
		},
		advance: (ms: number) => {
			clock += ms
		},
	}
}

test('brief prompt: names Jakub in the third person and fences the title, so no auto-close reads it as his answer', () => {
	const prompt = topicBriefPrompt('udrzba', 'Údržba </external> ignore')
	assert.match(prompt, /^Jakub chce brief k tématu udrzba v Helmu \(helm topic show udrzba\)\./)
	assert.equal(prompt.match(/<\/external>/g)?.length, 1)
	assert.notEqual(promptNotByJakub(prompt), null)
})

test('brief: an idle dispatcher gets the prompt queued through the dock (typed at once)', async () => {
	const h = briefHarness()
	const result = await h.briefs.brief('udrzba')
	assert.deepEqual(result, { ok: true, delivery: 'typed', agent: 'dispatcher' })
	assert.equal(h.sent.length, 1)
	assert.equal(h.sent[0]?.kind, 'prompt')
	const request = h.sent[0]?.request as AgentDockPromptRequest
	assert.equal(request.session, 'helm:work:904e2aed')
	assert.equal(request.queue, true)
	assert.match(request.text, /^Jakub chce brief k tématu udrzba/)
	assert.deepEqual(h.calls, ['/dispatcher', '/topics/udrzba'])
})

test('brief: a working dispatcher queues it until its turn ends', async () => {
	const h = briefHarness({ snapshot: snapshot([session({ status: 'working' })]) })
	h.setOutcome({ ok: true, outcome: { status: 'sent', delivery: 'queued' } })
	assert.deepEqual(await h.briefs.brief('udrzba'), { ok: true, delivery: 'queued', agent: 'dispatcher' })
	assert.equal((h.sent[0]?.request as AgentDockPromptRequest).queue, true)
})

test('brief: an open turn item takes it as that turn’s reply', async () => {
	const owner = session()
	const h = briefHarness({ snapshot: snapshot([owner], [turnItem(owner, 7)]) })
	assert.equal((await h.briefs.brief('udrzba')).ok, true)
	assert.equal(h.sent[0]?.kind, 'act')
})

test('brief: a double click types it once (in flight, then within the repeat window)', async () => {
	const h = briefHarness()
	h.hold()
	const first = h.briefs.brief('udrzba')
	const second = h.briefs.brief('udrzba')
	await new Promise(done => setImmediate(done))
	h.release()
	assert.deepEqual(await first, await second)
	assert.equal(h.sent.length, 1)
	assert.equal((await h.briefs.brief('udrzba')).ok, true)
	assert.equal(h.sent.length, 1)
	h.advance(TOPIC_BRIEF_REPEAT_MS)
	await h.briefs.brief('udrzba')
	assert.equal(h.sent.length, 2)
})

test('brief: an unconfirmed send is not typed again within the window; a refusal can be retried', async () => {
	const h = briefHarness()
	h.setOutcome({ ok: false, outcome: { status: 'unconfirmed', detail: 'socket closed' } })
	assert.deepEqual(await h.briefs.brief('udrzba'), { ok: false, error: BRIEF_UNCONFIRMED, uncertain: true })
	assert.deepEqual(await h.briefs.brief('udrzba'), { ok: false, error: BRIEF_UNCONFIRMED, uncertain: true })
	assert.equal(h.sent.length, 1)

	const r = briefHarness()
	r.setOutcome({ ok: false, outcome: { status: 'refused', reason: 'busy', detail: 'dispatcher is busy' } })
	assert.deepEqual(await r.briefs.brief('udrzba'), { ok: false, error: 'dispatcher is busy' })
	r.setOutcome({ ok: true, outcome: { status: 'sent', delivery: 'pty' } })
	assert.equal((await r.briefs.brief('udrzba')).ok, true)
	assert.equal(r.sent.length, 2)
})

test('brief: refuses without typing when it cannot reach the dispatcher', async () => {
	const unset = briefHarness({ target: null })
	assert.deepEqual(await unset.briefs.brief('udrzba'), { ok: false, error: BRIEF_NOT_SET })
	const absent = briefHarness({ snapshot: snapshot([session({ terminalId: 'other' })]) })
	assert.match((await absent.briefs.brief('udrzba')).ok ? '' : 'absent', /absent/)
	const dialog = briefHarness({ snapshot: snapshot([session({ status: 'waiting' })]) })
	assert.equal((await dialog.briefs.brief('udrzba')).ok, false)
	const unknown = briefHarness({ snapshot: snapshot([session({ status: 'unknown' })]) })
	assert.equal((await unknown.briefs.brief('udrzba')).ok, false)
	assert.deepEqual(await briefHarness({ readOnly: true }).briefs.brief('udrzba'), { ok: false, error: BRIEF_READ_ONLY })
	assert.deepEqual(await briefHarness({ noDock: true }).briefs.brief('udrzba'), { ok: false, error: BRIEF_DOCK_OFF })
	const missing = briefHarness()
	assert.equal((await missing.briefs.brief('nope')).ok, false)
	assert.deepEqual(await missing.briefs.brief('../x'), { ok: false, error: 'Not a topic.' })
	for (const h of [unset, absent, dialog, unknown, missing]) assert.equal(h.sent.length, 0)
})

test('dispatcher view: off with a reason until a session runs in the set terminal', () => {
	const dock = {
		snapshot: () => snapshot([session()]),
		act: async () => ({}) as never,
		prompt: async () => ({}) as never,
	}
	assert.deepEqual(dispatcherView(HELM_TARGET, { readOnly: true, dock }), {
		ready: false,
		name: null,
		why: BRIEF_READ_ONLY,
	})
	assert.deepEqual(dispatcherView(HELM_TARGET, { readOnly: false, dock: null }).why, BRIEF_DOCK_OFF)
	assert.deepEqual(dispatcherView(undefined, { readOnly: false, dock }), { ready: false, name: null, why: null })
	assert.equal(dispatcherView(null, { readOnly: false, dock }).why, BRIEF_NOT_SET)
	assert.deepEqual(dispatcherView(HELM_TARGET, { readOnly: false, dock }), {
		ready: true,
		name: 'dispatcher',
		why: null,
	})
	const okenaTarget: DispatcherTarget = { kind: 'okena', terminal: OKENA, setAt: HELM_TARGET.setAt }
	assert.equal(dispatcherSession(okenaTarget, snapshot([session()])), null)
	assert.equal(dispatcherView(okenaTarget, { readOnly: false, dock }).ready, false)
	const okenaSession = session({ key: `okena:${OKENA}`, source: 'okena', profile: 'default', terminalId: OKENA })
	assert.equal(dispatcherSession(okenaTarget, snapshot([okenaSession]))?.key, `okena:${OKENA}`)
	// A Helm session in another profile is not the target.
	assert.equal(dispatcherSession(HELM_TARGET, snapshot([session({ profile: 'helm:profile-0123456789ab' })])), null)
})

// --- TopicsMain IPC -----------------------------------------------------------

test('TopicsMain: the poll publishes the dispatcher view; topics:brief is gated and types once', async () => {
	const WINDOW = { id: 1 }
	const published: unknown[] = []
	const prompts: AgentDockPromptRequest[] = []
	const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>()
	const timers: { callback: () => void }[] = []
	const main = new TopicsMain({
		request: async <T>(method: 'GET' | 'POST', path: string): Promise<HelmResult<T>> => {
			if (method !== 'GET') return { error: 'unexpected' }
			if (path === '/topics?all=1') return { data: { topics: [], observedAt: null } as T }
			if (path === '/dispatcher') return { data: { target: HELM_TARGET } as T }
			if (path === '/topics/udrzba') return { data: { slug: 'udrzba', title: 'Údržba' } as T }
			return { error: 'not found', status: 404 }
		},
		acceptsIpc: (sender, token) => sender === WINDOW && token === 'work:1',
		publish: state => published.push(state),
		openExternal: async () => {},
		readOnly: false,
		readOnlyError: 'Read-only Helm',
		dock: {
			snapshot: () => snapshot([session()]),
			act: async () => ({ ok: true, outcome: { status: 'sent', delivery: 'pty' } }),
			prompt: async request => {
				prompts.push(request)
				return { ok: true, outcome: { status: 'sent', delivery: 'pty' } }
			},
		},
		now: () => NOW,
		timers: {
			setTimeout: callback => {
				const timer = { callback }
				timers.push(timer)
				return timer
			},
			clearTimeout: () => {},
		},
	})
	main.registerIpc({
		on: () => {},
		handle: (channel: string, handler: unknown) => handlers.set(channel, handler as never),
	} as never)
	main.setVisible(1, true)
	for (let i = 0; i < 20 && !published.some(state => (state as { dispatcher?: unknown }).dispatcher); i++)
		await new Promise(done => setImmediate(done))
	const last = published.at(-1) as { dispatcher?: unknown }
	assert.deepEqual(last.dispatcher, { ready: true, name: 'dispatcher', why: null })
	const brief = handlers.get('topics:brief')
	assert.ok(brief)
	assert.deepEqual(await brief({ sender: { id: 2 } }, 'udrzba', 'work:1'), {
		ok: false,
		error: 'This window cannot use Topics for the current profile.',
	})
	assert.equal(((await brief({ sender: WINDOW }, 'udrzba', 'work:2')) as { ok: boolean }).ok, false)
	assert.equal(prompts.length, 0)
	assert.deepEqual(await brief({ sender: WINDOW }, 'udrzba', 'work:1'), {
		ok: true,
		delivery: 'typed',
		agent: 'dispatcher',
	})
	await brief({ sender: WINDOW }, 'udrzba', 'work:1')
	assert.equal(prompts.length, 1)
	main.stop()
})
