// SignalsRemoteReplies (app/src/signals-remote-replies.ts): phone answers typed into the asking
// agent by Helm on the Mac. A fake daemon keeps the claim rules of docs/remote/signals-v1.md
// (one claim per reply, release only by the claimer's reply); a fake dock answers act/prompt.

import assert from 'node:assert/strict'
import test from 'node:test'
import dockMainModule from '../app/src/agent-dock-main.ts'
import deliveryModule from '../app/src/signals-delivery.ts'
import repliesModule from '../app/src/signals-remote-replies.ts'

type SignalThread = import('../app/src/shared-helm.ts').SignalThread
type HelmResult<T> = import('../app/src/shared-helm.ts').HelmResult<T>
type AgentDockSnapshot = import('../app/src/agent-dock/model.ts').AgentDockSnapshot
type AgentDockActResult = import('../app/src/agent-dock/model.ts').AgentDockActResult
type DockSession = import('../app/src/agent-dock/model.ts').DockSession
type DockItem = import('../app/src/agent-dock/model.ts').DockItem

const {
	SignalsRemoteReplies,
	remoteReplyPending,
	REMOTE_REPLY_REFUSED_BACKOFF_MS,
	REMOTE_REPLY_FAILED_BACKOFF_MS,
	REMOTE_REPLY_CLAIM_SLACK_MS,
} = repliesModule as typeof import('../app/src/signals-remote-replies.ts')
const { replyPrompt } = deliveryModule as typeof import('../app/src/signals-delivery.ts')
const { createAgentDockMain } = dockMainModule as typeof import('../app/src/agent-dock-main.ts')

const NOW = Date.UTC(2026, 10, 27, 10, 0)
const iso = (ms: number) => new Date(ms).toISOString()
const TERMINAL = '5d3f8a2e-1c47-4b9e-9a06-3e7b2c8f41d0'
const REPLY_AT = iso(NOW - 60_000)

function ask(patch: Partial<SignalThread> & { id: number }): SignalThread {
	return {
		threadKey: `agent:ask-${patch.id}`,
		source: 'agent',
		kind: 'ask',
		reasons: ['ask'],
		ref: 'Signals asks',
		fullRef: 'Signals asks · Okena terminal',
		title: 'Pick a row layout',
		head: 'Pick a row layout',
		actor: 'Signals asks',
		url: null,
		repo: null,
		number: null,
		branch: null,
		state: 'seen',
		owner: 'jakub',
		snoozedUntil: null,
		lastActivityAt: iso(NOW - 600_000),
		active: true,
		closedReason: null,
		note: null,
		noteAt: null,
		managedBy: null,
		routedAgent: null,
		routedHow: null,
		routedAt: null,
		body: 'Two variants.',
		links: [],
		askTerminal: TERMINAL,
		reply: 'Varianta B, prosím.',
		replyAt: REPLY_AT,
		replyVia: 'remote',
		replyClaimedAt: null,
		createdAt: iso(NOW - 600_000),
		updatedAt: REPLY_AT,
		...patch,
	}
}

function session(patch: Partial<DockSession> = {}): DockSession {
	return {
		key: `okena:${TERMINAL}`,
		source: 'okena',
		profile: 'okena',
		terminalId: TERMINAL,
		project: 'widgets',
		name: 'row-layout',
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
	return { generatedAt: NOW, source: health, sources: { okena: health }, sessions, items }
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

/** The daemon's side of the contract, in memory. */
class FakeDaemon {
	threads = new Map<number, SignalThread>()
	down = false
	/** The next claim gets no answer (`applied`: the daemon committed it anyway). */
	loseClaim: 'applied' | 'not-applied' | null = null
	calls: Array<{ method: string; path: string; body?: unknown }> = []
	clock = NOW

	constructor(threads: SignalThread[]) {
		for (const thread of threads) this.threads.set(thread.id, structuredClone(thread))
	}

	writes(): string[] {
		return this.calls.filter(call => call.method === 'POST').map(call => call.path)
	}

	request = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HelmResult<T>> => {
		this.calls.push({ method, path, ...(body === undefined ? {} : { body }) })
		if (this.down) return { error: 'Helm daemon is not reachable' }
		const ok = (data: unknown) => ({ data: structuredClone(data) as T })
		if (method === 'GET') {
			const one = /^\/signals\/(\d+)$/.exec(path)
			if (one) {
				const thread = this.threads.get(Number(one[1]))
				return thread ? ok(thread) : { error: 'Signal not found', status: 404 }
			}
			assert.equal(path, '/signals?source=agent&state=new,seen,snoozed')
			const threads = [...this.threads.values()].filter(thread => thread.state !== 'done')
			return ok({ threads, sources: [], seq: 1, generatedAt: iso(this.clock) })
		}
		const match = /^\/signals\/(\d+)\/(reply-claim|reply-claim\/release|routed)$/.exec(path)
		assert.ok(match, `unexpected POST ${path}`)
		const thread = this.threads.get(Number(match[1]))
		if (!thread) return { error: 'not found', status: 404 }
		const { replyAt } = (body ?? {}) as { replyAt?: string }
		switch (match[2]) {
			case 'reply-claim': {
				const lost = this.loseClaim
				this.loseClaim = null
				if (lost === 'not-applied') return { error: 'The operation was aborted due to timeout' }
				if (thread.replyVia !== 'remote' || thread.replyAt !== replyAt || thread.replyClaimedAt)
					return { error: 'not claimable', status: 409 }
				thread.replyClaimedAt = iso(this.clock)
				if (lost === 'applied') return { error: 'The operation was aborted due to timeout' }
				return ok(thread)
			}
			case 'reply-claim/release':
				if (!thread.replyClaimedAt || thread.replyAt !== replyAt) return { error: 'not claimed', status: 409 }
				thread.replyClaimedAt = null
				return ok(thread)
			default: {
				const routed = body as { agent: string; how: string; replyAt?: string }
				// The receipt names the reply it delivered: a replaced reply is refused, nothing recorded.
				if (routed.how === 'replied' && routed.replyAt !== thread.replyAt)
					return { error: 'The reply changed since it was delivered', status: 409 }
				thread.routedAgent = routed.agent
				thread.routedHow = routed.how as SignalThread['routedHow']
				thread.routedAt = iso(this.clock)
				return ok(thread)
			}
		}
	}
}

class FakeDock {
	current: AgentDockSnapshot | null
	results: AgentDockActResult[] = []
	acts: unknown[] = []
	prompts: unknown[] = []

	constructor(current: AgentDockSnapshot | null) {
		this.current = current
	}

	snapshot = () => this.current
	private next(): AgentDockActResult {
		return this.results.shift() ?? { ok: true, outcome: { status: 'sent' } }
	}
	act = async (request: unknown) => {
		this.acts.push(request)
		return this.next()
	}
	prompt = async (request: unknown) => {
		this.prompts.push(request)
		return this.next()
	}
}

function harness(threads: SignalThread[], dock: AgentDockSnapshot | null) {
	const daemon = new FakeDaemon(threads)
	const fakeDock = new FakeDock(dock)
	const clock = { now: NOW }
	const logs: string[] = []
	const make = () =>
		new SignalsRemoteReplies({
			request: daemon.request,
			dock: fakeDock,
			now: () => clock.now,
			timers: { setTimeout: () => 0, clearTimeout: () => {} },
			log: line => logs.push(line),
		})
	const replies = make()
	replies.start()
	return { daemon, dock: fakeDock, clock, logs, replies, make }
}

test('pending: only an open, unclaimed, undelivered phone answer to an ask from a terminal', () => {
	assert.equal(remoteReplyPending(ask({ id: 1 })), true)
	assert.equal(remoteReplyPending(ask({ id: 1, replyVia: 'helm' })), false, 'a desktop reply was delivered there')
	assert.equal(remoteReplyPending(ask({ id: 1, replyVia: null })), false)
	assert.equal(remoteReplyPending(ask({ id: 1, replyVia: undefined })), false, 'older daemon')
	assert.equal(remoteReplyPending(ask({ id: 1, replyClaimedAt: iso(NOW) })), false)
	assert.equal(remoteReplyPending(ask({ id: 1, reply: null })), false)
	assert.equal(remoteReplyPending(ask({ id: 1, state: 'done' })), false)
	assert.equal(remoteReplyPending(ask({ id: 1, askTerminal: null })), false)
	assert.equal(remoteReplyPending(ask({ id: 1, kind: 'answer' })), false)
	assert.equal(
		remoteReplyPending(ask({ id: 1, routedHow: 'replied', routedAt: iso(NOW) })),
		false,
		'already delivered after this reply',
	)
	assert.equal(
		remoteReplyPending(ask({ id: 1, routedHow: 'replied', routedAt: iso(NOW - 3_600_000) })),
		true,
		'an earlier reply was delivered, this newer one was not',
	)
})

test('sent: claims, types the desktop reply prompt as a queued hand-off, records replied', async () => {
	const owner = session()
	const h = harness([ask({ id: 7 })], snapshot([owner]))
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), ['/signals/7/reply-claim', '/signals/7/routed'])
	assert.deepEqual(h.daemon.calls[1]?.body, { replyAt: REPLY_AT })
	assert.deepEqual(h.dock.prompts, [
		{
			session: owner.key,
			sessionId: 'sid-1',
			assistantUuid: 'a-1',
			queue: true,
			handoff: true,
			text: replyPrompt(ask({ id: 7 }), 'Varianta B, prosím.'),
		},
	])
	assert.deepEqual(h.daemon.calls.at(-1)?.body, { agent: 'row-layout', how: 'replied', replyAt: REPLY_AT })
	const thread = h.daemon.threads.get(7)
	assert.equal(thread?.routedHow, 'replied')
	assert.ok(thread?.replyClaimedAt)
	// No answer text in the log.
	assert.ok(!h.logs.join('\n').includes('Varianta'))

	// Next tick: claimed and routed, never typed again.
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 1)
	assert.deepEqual(h.daemon.writes(), ['/signals/7/reply-claim', '/signals/7/routed'])
	await h.replies.stop()
})

test('an agent that stopped after asking is answered through its open turn item', async () => {
	const owner = session()
	const h = harness([ask({ id: 8 })], snapshot([owner], [turnItem(owner, 41)]))
	await h.replies.tick()
	assert.deepEqual(h.dock.acts, [
		{ itemId: 41, action: { type: 'prompt', text: replyPrompt(ask({ id: 8 }), 'Varianta B, prosím.') } },
	])
	assert.equal(h.dock.prompts.length, 0)
	assert.equal(h.daemon.threads.get(8)?.routedHow, 'replied')
	await h.replies.stop()
})

test('blocked or missing target: left pending, no claim, logged once per reason, delivered once free', async () => {
	const owner = session({ status: 'waiting' })
	const h = harness([ask({ id: 9 })], snapshot([owner]))
	await h.replies.tick()
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [])
	assert.equal(h.logs.filter(line => line.includes('#9 waits')).length, 1)

	h.dock.current = snapshot([])
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [])
	assert.equal(h.logs.filter(line => line.includes('#9 waits')).length, 2, 'a new reason is logged')

	h.dock.current = null
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [], 'dock off')

	// Another open dialog in the dock for that agent: still waits.
	const idle = session()
	h.dock.current = snapshot(
		[idle],
		[{ ...turnItem(idle, 1), kind: 'ask', state: 'open' } as DockItem, turnItem(idle, 2)],
	)
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [])

	h.dock.current = snapshot([idle])
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), ['/signals/9/reply-claim', '/signals/9/routed'])
	assert.equal(h.dock.prompts.length, 1)
	await h.replies.stop()
})

test('claim conflict: another claimer won, nothing is typed', async () => {
	const h = harness([ask({ id: 10 })], snapshot([session()]))
	const real = h.daemon.request
	h.daemon.request = async (method, path, body) => {
		if (path === '/signals/10/reply-claim') {
			// Another Helm claimed it between the list and our claim.
			const thread = h.daemon.threads.get(10)
			if (thread) thread.replyClaimedAt = iso(NOW)
		}
		return real(method, path, body)
	}
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		timers: { setTimeout: () => 0, clearTimeout: () => {} },
	})
	await h.replies.stop()
	replies.start()
	await replies.tick()
	assert.equal(h.dock.prompts.length, 0)
	assert.deepEqual(h.daemon.writes(), ['/signals/10/reply-claim'])
	await replies.stop()
})

test('refusal before typing: the claim is released and retried after a backoff', async () => {
	const h = harness([ask({ id: 11 })], snapshot([session()]))
	h.dock.results.push({
		ok: false,
		outcome: { status: 'refused', reason: 'busy', detail: 'The agent is working again.' },
	})
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), ['/signals/11/reply-claim', '/signals/11/reply-claim/release'])
	assert.equal(h.daemon.threads.get(11)?.replyClaimedAt, null)
	assert.equal(h.daemon.threads.get(11)?.routedHow, null)

	// Within the backoff: not tried.
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 1)
	h.clock.now += REMOTE_REPLY_REFUSED_BACKOFF_MS
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 2)
	assert.equal(h.daemon.threads.get(11)?.routedHow, 'replied')
	await h.replies.stop()
})

test('a failure Okena answered (nothing typed) releases with a longer backoff', async () => {
	const h = harness([ask({ id: 12 })], snapshot([session()]))
	h.dock.results.push({ ok: false, outcome: { status: 'failed', detail: 'Okena refused the reply (409): busy' } })
	await h.replies.tick()
	assert.equal(h.daemon.threads.get(12)?.replyClaimedAt, null)
	h.clock.now += REMOTE_REPLY_REFUSED_BACKOFF_MS
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 1, 'still backing off')
	h.clock.now += REMOTE_REPLY_FAILED_BACKOFF_MS
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 2)
	await h.replies.stop()
})

test('unconfirmed: the claim stays, never typed again, not even after a restart', async () => {
	const h = harness([ask({ id: 13 })], snapshot([session()]))
	h.dock.results.push({ ok: false, outcome: { status: 'unconfirmed', detail: 'No answer from Okena: socket hang up' } })
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), ['/signals/13/reply-claim'])
	assert.ok(h.daemon.threads.get(13)?.replyClaimedAt)
	h.clock.now += 3_600_000
	await h.replies.tick()
	await h.replies.stop()

	// A restarted Helm (fresh memory) sees the claimed row and leaves it alone.
	const again = h.make()
	again.start()
	await again.tick()
	assert.equal(h.dock.prompts.length, 1)
	assert.deepEqual(h.daemon.writes(), ['/signals/13/reply-claim'])
	await again.stop()
})

test('replies saved on the desktop are never touched', async () => {
	const h = harness([ask({ id: 14, replyVia: 'helm' }), ask({ id: 15, replyVia: null })], snapshot([session()]))
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [])
	assert.equal(h.dock.prompts.length + h.dock.acts.length, 0)
	await h.replies.stop()
})

test('daemon down: the tick does nothing; a receipt the daemon missed is recorded once it answers', async () => {
	const h = harness([ask({ id: 16 })], snapshot([session()]))
	h.daemon.down = true
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 0)

	// Up for the claim and the typing, down for the receipt.
	h.daemon.down = false
	const real = h.daemon.request
	h.daemon.request = async (method, path, body) => {
		if (path.endsWith('/routed') && h.daemon.calls.filter(call => call.path.endsWith('/routed')).length === 0) {
			h.daemon.calls.push({ method, path, body })
			return { error: 'Helm daemon is not reachable' }
		}
		return real(method, path, body)
	}
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		timers: { setTimeout: () => 0, clearTimeout: () => {} },
	})
	await h.replies.stop()
	replies.start()
	await replies.tick()
	assert.equal(h.dock.prompts.length, 1)
	assert.equal(h.daemon.threads.get(16)?.routedHow, null)
	await replies.tick()
	assert.equal(h.daemon.threads.get(16)?.routedHow, 'replied')
	assert.equal(h.dock.prompts.length, 1, 'retrying the receipt never retypes')
	await replies.stop()
})

test('one delivery at a time, oldest answer first; ticks never overlap', async () => {
	const older = iso(NOW - 120_000)
	const owner = session()
	const other = session({ key: 'okena:other', terminalId: 'other', name: 'other-agent' })
	const h = harness([ask({ id: 20 }), ask({ id: 21, askTerminal: 'other', replyAt: older })], snapshot([owner, other]))
	let inFlight = 0
	let most = 0
	const prompt = h.dock.prompt
	h.dock.prompt = async request => {
		inFlight++
		most = Math.max(most, inFlight)
		await new Promise(resolve => setImmediate(resolve))
		inFlight--
		return prompt(request)
	}
	const first = h.replies.tick()
	const second = h.replies.tick()
	assert.equal(first, second, 'a tick during a tick is that tick')
	await first
	assert.equal(most, 1)
	assert.deepEqual(h.daemon.writes(), [
		'/signals/21/reply-claim',
		'/signals/21/routed',
		'/signals/20/reply-claim',
		'/signals/20/routed',
	])
	await h.replies.stop()
})

test('stop drains the in-flight tick and starts no new delivery', async () => {
	const h = harness([ask({ id: 30 }), ask({ id: 31 })], snapshot([session()]))
	let release: () => void = () => {}
	const gate = new Promise<void>(resolve => {
		release = resolve
	})
	const prompt = h.dock.prompt
	h.dock.prompt = async request => {
		await gate
		return prompt(request)
	}
	const ticking = h.replies.tick()
	await new Promise(resolve => setImmediate(resolve))
	const stopped = h.replies.stop()
	let settled = false
	void stopped.then(() => {
		settled = true
	})
	await new Promise(resolve => setImmediate(resolve))
	assert.equal(settled, false, 'waits for the delivery in flight')
	release()
	await stopped
	await ticking
	assert.equal(h.dock.prompts.length, 1, 'the second ask is left for the next run')
	assert.equal(h.daemon.threads.get(31)?.replyClaimedAt, null)
})

test('a late receipt for a replaced answer is refused and dropped; the newer answer is still typed', async () => {
	const h = harness([ask({ id: 40 })], snapshot([session()]))
	// Typed, but the receipt does not reach the daemon.
	const real = h.daemon.request
	let receiptDown = true
	h.daemon.request = async (method, path, body) => {
		if (receiptDown && path.endsWith('/routed')) {
			h.daemon.calls.push({ method, path, body })
			return { error: 'Helm daemon is not reachable' }
		}
		return real(method, path, body)
	}
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		timers: { setTimeout: () => 0, clearTimeout: () => {} },
		log: line => h.logs.push(line),
	})
	await h.replies.stop()
	replies.start()
	await replies.tick()
	assert.equal(h.dock.prompts.length, 1)
	assert.equal(h.daemon.threads.get(40)?.routedHow, null)

	// A newer answer from a second device replaces it (and clears the claim).
	const newer = iso(NOW - 10_000)
	const thread = h.daemon.threads.get(40)
	if (!thread) throw new Error('missing thread')
	thread.reply = 'Varianta C.'
	thread.replyAt = newer
	thread.replyClaimedAt = null
	receiptDown = false
	h.daemon.clock = NOW + 5_000

	await replies.tick()
	const routed = h.daemon.calls.filter(call => call.path === '/signals/40/routed').map(call => call.body)
	assert.deepEqual(routed, [
		{ agent: 'row-layout', how: 'replied', replyAt: REPLY_AT },
		{ agent: 'row-layout', how: 'replied', replyAt: REPLY_AT },
		{ agent: 'row-layout', how: 'replied', replyAt: newer },
	])
	assert.equal(h.dock.prompts.length, 2, 'the newer answer is typed, not marked delivered by the old receipt')
	assert.equal(h.daemon.threads.get(40)?.routedHow, 'replied')
	assert.ok(h.logs.some(line => line.includes('#40 dropped')))

	// The dropped receipt is never sent again.
	await replies.tick()
	assert.equal(h.daemon.calls.filter(call => call.path === '/signals/40/routed').length, 3)
	await replies.stop()
})

test('a claim the daemon applied but whose answer was lost is released and the answer typed', async () => {
	const h = harness([ask({ id: 41 })], snapshot([session()]))
	h.daemon.loseClaim = 'applied'
	await h.replies.tick()
	assert.equal(h.dock.prompts.length, 0, 'nothing is typed on an unanswered claim')
	assert.ok(h.daemon.threads.get(41)?.replyClaimedAt, 'the daemon holds the claim')

	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), [
		'/signals/41/reply-claim',
		'/signals/41/reply-claim/release',
		'/signals/41/reply-claim',
		'/signals/41/routed',
	])
	assert.equal(h.dock.prompts.length, 1)
	assert.equal(h.daemon.threads.get(41)?.routedHow, 'replied')

	// Settled: no more reads or releases for it.
	const calls = h.daemon.calls.length
	await h.replies.tick()
	assert.equal(h.daemon.calls.filter(call => call.path === '/signals/41').length, 1)
	assert.deepEqual(
		h.daemon.calls.slice(calls).map(call => call.method),
		['GET'],
		'only the list read',
	)
	await h.replies.stop()
})

test('a lost claim the daemon never applied is dropped; the answer is delivered as usual', async () => {
	const h = harness([ask({ id: 42 })], snapshot([session()]))
	h.daemon.loseClaim = 'not-applied'
	await h.replies.tick()
	assert.equal(h.daemon.threads.get(42)?.replyClaimedAt, null)
	await h.replies.tick()
	assert.deepEqual(h.daemon.writes(), ['/signals/42/reply-claim', '/signals/42/reply-claim', '/signals/42/routed'])
	assert.equal(h.dock.prompts.length, 1)
	await h.replies.stop()
})

test('a lost claim never releases a claim stamped before it was sent, nor one whose answer changed', async () => {
	const h = harness([ask({ id: 43 }), ask({ id: 44 })], snapshot([session()]))
	const real = h.daemon.request
	h.daemon.request = async (method, path, body) => {
		if (path === '/signals/43/reply-claim') {
			// Another claimer got there first; our request gets no answer.
			const thread = h.daemon.threads.get(43)
			if (thread) thread.replyClaimedAt = iso(NOW - REMOTE_REPLY_CLAIM_SLACK_MS - 5_000)
			h.daemon.calls.push({ method, path, body })
			return { error: 'socket hang up' }
		}
		if (path === '/signals/44/reply-claim') h.daemon.loseClaim = 'applied'
		return real(method, path, body)
	}
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		timers: { setTimeout: () => 0, clearTimeout: () => {} },
		log: line => h.logs.push(line),
	})
	await h.replies.stop()
	replies.start()
	await replies.tick()
	// #44: a newer answer replaced the lost one (and cleared the claim) before the next tick.
	const t44 = h.daemon.threads.get(44)
	if (!t44) throw new Error('missing thread')
	t44.replyAt = iso(NOW - 1_000)
	t44.replyClaimedAt = iso(NOW)
	await replies.tick()
	await replies.tick()
	assert.ok(!h.daemon.writes().includes('/signals/43/reply-claim/release'), "someone else's claim is left alone")
	assert.ok(!h.daemon.writes().includes('/signals/44/reply-claim/release'), 'a claim on another answer is left alone')
	assert.equal(h.dock.prompts.length, 0)
	assert.ok(h.logs.some(line => line.includes('#43 is claimed outside our lost claim')))
	assert.equal(h.daemon.calls.filter(call => call.path === '/signals/43').length, 1, 'settled after one read')
	await replies.stop()
})

test('a held (queued) delivery counts as replied and is logged as queued', async () => {
	const h = harness([ask({ id: 45 })], snapshot([session({ status: 'working' })]))
	h.dock.results.push({ ok: true, outcome: { status: 'sent', delivery: 'queued' } })
	await h.replies.tick()
	assert.equal(h.daemon.threads.get(45)?.routedHow, 'replied')
	assert.ok(h.logs.some(line => line.includes('queued the phone answer to ask #45 for row-layout')))
	await h.replies.stop()
})

test('stop hands back an owed receipt and release before it resolves', async () => {
	const h = harness([ask({ id: 46 }), ask({ id: 47 })], snapshot([session()]))
	h.dock.results.push({ ok: true, outcome: { status: 'sent' } })
	h.dock.results.push({ ok: false, outcome: { status: 'refused', reason: 'busy', detail: 'working' } })
	const real = h.daemon.request
	let down = true
	h.daemon.request = async (method, path, body) => {
		if (down && (path.endsWith('/routed') || path.endsWith('/release'))) {
			h.daemon.calls.push({ method, path, body })
			return { error: 'Helm daemon is not reachable' }
		}
		return real(method, path, body)
	}
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		timers: { setTimeout: () => 0, clearTimeout: () => {} },
	})
	await h.replies.stop()
	replies.start()
	await replies.tick()
	assert.equal(h.daemon.threads.get(46)?.routedHow, null)
	assert.ok(h.daemon.threads.get(47)?.replyClaimedAt)

	down = false
	await replies.stop()
	assert.equal(h.daemon.threads.get(46)?.routedHow, 'replied', 'the receipt was recorded on stop')
	assert.equal(h.daemon.threads.get(47)?.replyClaimedAt, null, 'the claim was handed back on stop')
	assert.equal(replies.stop(), replies.stop(), 'a second stop is the same promise')
})

test('stop is bounded: a delivery that never settles does not hold quit', async () => {
	const h = harness([ask({ id: 48 })], snapshot([session()]))
	await h.replies.stop()
	h.dock.prompt = () => new Promise<AgentDockActResult>(() => {})
	const replies = new SignalsRemoteReplies({
		request: (method, path, body) => h.daemon.request(method, path, body),
		dock: h.dock,
		now: () => h.clock.now,
		intervalMs: 3_600_000,
	})
	replies.start()
	await new Promise(resolve => setTimeout(resolve, 10))
	assert.deepEqual(h.daemon.writes(), ['/signals/48/reply-claim'])
	const started = Date.now()
	await replies.stop(30)
	assert.ok(Date.now() - started < 1_000)
})

test('the dock main exposes snapshot/act/prompt to main only; off, it refuses without typing', async () => {
	const dock = createAgentDockMain({
		enabled: false,
		socketRoot: '/tmp/hr-none',
		distDir: '/tmp/hr-none',
		userDataDir: '/tmp/hr-none',
		electronPath: process.execPath,
		activeProfileId: () => 'work',
		writeAttached: () => false,
		dtachSocket: () => null,
		dtachBinary: () => null,
		terminalName: () => undefined,
		publish: () => {},
		isFocused: () => false,
		acceptsIpc: () => false,
	})
	assert.equal(dock.snapshot(), null)
	const acted = await dock.act({ itemId: 1, action: { type: 'prompt', text: 'x' } })
	assert.equal(acted.outcome.status, 'failed')
	const prompted = await dock.prompt({ session: 'okena:x', queue: true, handoff: true, text: 'x' })
	assert.equal(prompted.outcome.status, 'failed')
	dock.stop()
})
