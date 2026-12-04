import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Context } from 'hono'
import {
	loadOrCreateRemoteSignalsCapability,
	readRemoteSignalsCapability,
	remoteSignalsAuthorized,
} from '../src/auth/remote-signals-capability.js'
import { type HelmConfig, configSchema } from '../src/config.js'
import { DB } from '../src/db/client.js'
import { ProfileStore } from '../src/profiles/store.js'
import {
	DAEMON_SIGNALS_PATHS,
	type RemoteSignalList,
	type RemoteSignalThreadResult,
	remoteSignalListSchema,
	remoteSignalThreadResultSchema,
} from '../src/remote/signals-protocol.js'
import { apiRoutes } from '../src/server/routes/api.js'
import type { SignalObservation, SignalSourceHealth, SignalThread } from '../src/signals/contract.js'

const NOW = new Date('2026-11-27T10:00:00.000Z')
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000)
/** The daemon's local control token, as only Helm's main process holds it. */
const CONTROL_TOKEN = 'C'.repeat(43)
/** Helm Remote's Signals capability. */
const REMOTE_TOKEN = 'R'.repeat(43)
const TERMINAL = '0f8a3b2c-1d4e-4f5a-9b6c-7d8e9f0a1b2c'

const config: HelmConfig = configSchema.parse({
	provider: { type: 'contember', apiBaseUrl: 'https://example.test', projectSlug: 'helm', apiToken: 'token' },
	projects: [{ slug: 'work', repoPath: '/work' }],
})

type Auth = 'remote' | 'control' | 'none' | string

interface Harness {
	get: (path: string, auth?: Auth) => Promise<Response>
	post: (path: string, body?: unknown, auth?: Auth) => Promise<Response>
	db: DB
	clock: { now: Date }
	/** Threads the routes reported moved to done, with who closed them (`onThreadClosed`). */
	closed: Array<[number, string]>
}

function header(auth: Auth): Record<string, string> {
	if (auth === 'none') return {}
	if (auth === 'remote') return { authorization: `Bearer ${REMOTE_TOKEN}` }
	if (auth === 'control') return { authorization: `Bearer ${CONTROL_TOKEN}` }
	return { authorization: auth }
}

async function withRemoteApi(
	run: (harness: Harness) => Promise<void>,
	options: { remote?: false | ((c: Context) => boolean) } = {},
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-signals-remote-'))
	const store = new ProfileStore(root, ['work'])
	const db = new DB(store.activeRuntime().dbPath, () => store.activeProfile().id)
	const clock = { now: NOW }
	const closed: Array<[number, string]> = []
	const remoteAuthorized =
		options.remote === false
			? undefined
			: (options.remote ?? ((c: Context) => remoteSignalsAuthorized(c.req.header('Authorization'), REMOTE_TOKEN)))
	const api = apiRoutes({
		config,
		configPath: join(root, 'helm.config.json'),
		db,
		queue: {} as never,
		poller: {} as never,
		provider: { name: 'fake' } as never,
		spawner: { name: 'fake' } as never,
		enricher: {} as never,
		profileContext: {
			store,
			localControlToken: CONTROL_TOKEN,
			runtime: () => store.activeRuntime(),
			signals: {
				watcher: {
					requestPoll: () => {},
					restartPoll: () => {},
					health: (stored: SignalSourceHealth[]) => stored,
				},
				now: () => clock.now,
				remoteAuthorized,
				onThreadClosed: (thread, by) => {
					closed.push([thread.id, by])
				},
			},
		},
	})
	const get = (path: string, auth: Auth = 'remote') =>
		Promise.resolve(api.request(`/signals${path}`, { headers: header(auth) }))
	const post = (path: string, body?: unknown, auth: Auth = 'remote') =>
		Promise.resolve(
			api.request(`/signals${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...header(auth) },
				body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
			}),
		)
	try {
		await run({ get, post, db, clock, closed })
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

async function data<T>(response: Response): Promise<T> {
	const json = (await response.json()) as { data?: T; error?: string }
	assert.ok(json.data !== undefined, `expected data, got ${JSON.stringify(json)}`)
	return json.data
}

/** The daemon path the Remote host calls, relative to the `/signals` mount. */
const route = (path: string) => path.replace(/^\/api\/signals/, '')

function fileAsk(
	db: DB,
	patch: { key?: string; title?: string; terminal?: string | null; at?: Date } = {},
): SignalThread {
	const terminal = patch.terminal === undefined ? TERMINAL : patch.terminal
	return db.signals.upsertAsk(
		{
			key: patch.key ?? 'd28-pick',
			title: patch.title ?? 'Which D28 variant should ship?',
			body: 'Pick one of the three phone layouts.',
			choices: ['A', 'B', 'C'],
			links: ['https://storybook.example.test/?path=/story/proposals-d28'],
			from: 'helm signals',
			...(terminal ? { terminal } : {}),
		},
		patch.at ?? NOW,
	).thread
}

function github(number: number): SignalObservation {
	return {
		threadKey: `github:contember/okena#${number}`,
		source: 'github',
		kind: 'review',
		reasons: ['review'],
		ref: `okena#${number}`,
		fullRef: `contember/okena#${number}`,
		title: `Okena ${number}`,
		head: 'review requested · matej21',
		actor: 'matej21',
		url: `https://github.com/contember/okena/pull/${number}`,
		repo: 'contember/okena',
		number,
		branch: 'fix/x',
		activityKey: `k${number}`,
		lastActivityAt: NOW.toISOString(),
	}
}

test('remote routes are not configured without a capability: 503 everywhere', async () => {
	await withRemoteApi(
		async ({ get, post, db }) => {
			const ask = fileAsk(db)
			assert.equal((await get(route(DAEMON_SIGNALS_PATHS.list))).status, 503)
			assert.equal((await get(route(DAEMON_SIGNALS_PATHS.thread(ask.id)))).status, 503)
			const at = ask.lastActivityAt
			assert.equal(
				(await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: at })).status,
				503,
			)
			assert.equal((await post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), { expectedActivityAt: at })).status, 503)
			assert.equal((await post(route(DAEMON_SIGNALS_PATHS.seen(ask.id)))).status, 503)
		},
		{ remote: false },
	)
})

test('auth matrix: only the Remote capability opens remote routes; the control token never does', async () => {
	await withRemoteApi(async ({ get, post, db }) => {
		const ask = fileAsk(db)
		const at = ask.lastActivityAt
		const attempts: Array<[string, (auth: Auth) => Promise<Response>]> = [
			['list', auth => get(route(DAEMON_SIGNALS_PATHS.list), auth)],
			['thread', auth => get(route(DAEMON_SIGNALS_PATHS.thread(ask.id)), auth)],
			['reply', auth => post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: at }, auth)],
			['done', auth => post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), { expectedActivityAt: at }, auth)],
			['seen', auth => post(route(DAEMON_SIGNALS_PATHS.seen(ask.id)), undefined, auth)],
		]
		const refused = [
			'none',
			'control',
			`Bearer ${'W'.repeat(43)}`,
			`Bearer ${REMOTE_TOKEN}x`,
			REMOTE_TOKEN,
			`Basic ${REMOTE_TOKEN}`,
		]
		for (const auth of refused) {
			for (const [name, attempt] of attempts) {
				const response = await attempt(auth)
				assert.equal(response.status, 401, `${name} with ${auth.slice(0, 12)}`)
				assert.deepEqual(await response.json(), { error: 'Unauthorized' })
			}
		}
		// Nothing was written by any refused request.
		const after = db.signals.get(ask.id)
		assert.equal(after?.state, 'new')
		assert.equal(after?.reply, null)
		assert.equal((await get(route(DAEMON_SIGNALS_PATHS.list))).status, 200)
		assert.equal((await get(route(DAEMON_SIGNALS_PATHS.thread(ask.id)))).status, 200)
	})
})

test('even a verifier that would accept the control token cannot let it through', async () => {
	await withRemoteApi(
		async ({ get }) => {
			assert.equal((await get(route(DAEMON_SIGNALS_PATHS.list), 'control')).status, 401)
			assert.equal((await get(route(DAEMON_SIGNALS_PATHS.list), 'remote')).status, 200)
		},
		{ remote: () => true },
	)
})

test('the existing signals routes do not accept the Remote capability as Jakub', async () => {
	await withRemoteApi(async ({ post, db }) => {
		const ask = fileAsk(db)
		assert.equal((await post(`/${ask.id}/reply`, { text: 'A' }, 'remote')).status, 401)
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: NOW.toISOString() }, 'remote')).status, 401)
		const done = await data<SignalThread>(await post(`/${ask.id}/done`, {}, 'remote'))
		assert.equal(done.closedBy, 'agent')
	})
})

test('GET /remote serves a schema-valid projection with sections, health and counts', async () => {
	await withRemoteApi(async ({ get, db, clock }) => {
		db.signals.applyPoll(
			{ source: 'github', observations: [github(1), github(2)], complete: true, goneReason: 'gone' },
			NOW,
		)
		db.signals.setSourceHealth('github', 'ok', null, NOW, true)
		db.signals.setSourceHealth('mail', 'error', 'Mail is not running\nat all', NOW, false)
		const ask = fileAsk(db)
		const closed = fileAsk(db, { key: 'closed-earlier', title: 'Old question' })
		db.signals.done(closed.id, undefined, later(1), 'jakub')
		const closedLongAgo = fileAsk(db, { key: 'closed-yesterday', title: 'Older question' })
		db.signals.done(closedLongAgo.id, undefined, new Date(NOW.getTime() - 26 * 3_600_000), 'jakub')
		clock.now = later(5)
		const response = await get(route(DAEMON_SIGNALS_PATHS.list))
		assert.equal(response.status, 200)
		const listed = await data<RemoteSignalList>(response)
		remoteSignalListSchema.parse(listed)
		const ids = listed.threads.map(row => row.id)
		assert.ok(ids.includes(ask.id))
		assert.ok(ids.includes(closed.id))
		assert.ok(!ids.includes(closedLongAgo.id))
		assert.equal(listed.threads.at(-1)?.id, closed.id)
		assert.equal(listed.omitted, 0)
		const github1 = listed.threads.find(row => row.ref === 'okena#1')
		assert.equal(github1?.url, 'https://github.com/contember/okena/pull/1')
		const mail = listed.sources.find(source => source.source === 'mail')
		// Fixed words per status, never the daemon's own detail text.
		assert.equal(mail?.detail, 'Mail could not be read')
		assert.ok(!JSON.stringify(listed.sources).includes('not running'))
		const raw = JSON.stringify(listed)
		assert.ok(!raw.includes(TERMINAL) && !raw.includes('threadKey') && !raw.includes('fix/x'))
	})
})

test('GET /remote/:id serves one thread with its full body; 404 and 400 for bad ids', async () => {
	await withRemoteApi(async ({ get, db }) => {
		const answer = db.signals.upsertAsk(
			{
				kind: 'answer',
				key: 'okena-answer',
				title: 'Why the dock refits',
				body: `Line one.\n${'detail '.repeat(300)}`,
			},
			NOW,
		).thread
		const read = await data<RemoteSignalThreadResult>(await get(route(DAEMON_SIGNALS_PATHS.thread(answer.id))))
		remoteSignalThreadResultSchema.parse(read)
		assert.ok(read.thread.body?.startsWith('Line one.'))
		assert.equal(read.thread.canReply, false)
		assert.equal((await get(route(DAEMON_SIGNALS_PATHS.thread(9999)))).status, 404)
		assert.equal((await get('/remote/abc')).status, 400)
	})
})

test('POST /remote/:id/reply saves Jakub’s answer as written from Remote; CAS on the ask’s activity', async () => {
	await withRemoteApi(async ({ post, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(2)
		const stale = await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), {
			text: 'B',
			expectedActivityAt: later(-10).toISOString(),
		})
		assert.equal(stale.status, 409)
		assert.equal(db.signals.get(ask.id)?.reply, null)

		const saved = await data<RemoteSignalThreadResult>(
			await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: '  B  ', expectedActivityAt: ask.lastActivityAt }),
		)
		remoteSignalThreadResultSchema.parse(saved)
		assert.equal(saved.thread.reply, 'B')
		assert.equal(saved.thread.replyState, 'pending')
		assert.equal(saved.thread.state, 'seen')
		const stored = db.signals.get(ask.id)
		assert.equal(stored?.replyVia, 'remote')
		assert.equal(stored?.replyClaimedAt, null)
		assert.equal(stored?.replyAt, later(2).toISOString())
		const event = db.signals.events(0).at(-1)
		assert.equal(event?.type, 'reply')
		assert.equal(event?.detail.via, 'remote')
		assert.ok(!JSON.stringify(event).includes('"B"'))

		// The agent asks something new: the phone's answer to the old question is refused.
		clock.now = later(3)
		const renewed = fileAsk(db, { title: 'Which D29 variant should ship?', at: later(3) })
		assert.notEqual(renewed.lastActivityAt, ask.lastActivityAt)
		assert.equal(renewed.reply, null)
		assert.equal(renewed.replyVia, null)
		const late = await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), {
			text: 'C',
			expectedActivityAt: ask.lastActivityAt,
		})
		assert.equal(late.status, 409)
	})
})

test('remote reply refusals: answers, non-agent threads, done asks, bodies, unknown ids', async () => {
	await withRemoteApi(async ({ post, db }) => {
		const answer = db.signals.upsertAsk({ kind: 'answer', key: 'an-answer', title: 'FYI' }, NOW).thread
		assert.equal(
			(
				await post(route(DAEMON_SIGNALS_PATHS.reply(answer.id)), {
					text: 'ok',
					expectedActivityAt: answer.lastActivityAt,
				})
			).status,
			400,
		)
		db.signals.applyPoll({ source: 'github', observations: [github(7)], complete: true, goneReason: 'gone' }, NOW)
		const pr = db.signals.getByThreadKey('github:contember/okena#7')
		assert.ok(pr)
		assert.equal(
			(await post(route(DAEMON_SIGNALS_PATHS.reply(pr.id)), { text: 'ok', expectedActivityAt: pr.lastActivityAt }))
				.status,
			400,
		)
		const ask = fileAsk(db)
		db.signals.done(ask.id, undefined, later(1), 'jakub')
		assert.equal(
			(await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'ok', expectedActivityAt: ask.lastActivityAt }))
				.status,
			400,
		)
		const open = fileAsk(db, { key: 'other' })
		const path = route(DAEMON_SIGNALS_PATHS.reply(open.id))
		assert.equal((await post(path, { text: '   ', expectedActivityAt: open.lastActivityAt })).status, 400)
		assert.equal((await post(path, { text: 'x'.repeat(2001), expectedActivityAt: open.lastActivityAt })).status, 400)
		assert.equal((await post(path, { text: 'ok' })).status, 400)
		assert.equal((await post(path, { text: 'ok', expectedActivityAt: open.lastActivityAt, extra: 1 })).status, 400)
		assert.equal((await post(path, '{not json')).status, 400)
		assert.equal(
			(await post(path, { text: 'x', expectedActivityAt: open.lastActivityAt, pad: 'p'.repeat(20_000) })).status,
			413,
		)
		assert.equal(
			(await post(route(DAEMON_SIGNALS_PATHS.reply(9999)), { text: 'ok', expectedActivityAt: open.lastActivityAt }))
				.status,
			404,
		)
		assert.equal(db.signals.get(open.id)?.reply, null)
	})
})

test('POST /remote/:id/done closes as Jakub with a CAS on activity; seen moves new to seen', async () => {
	await withRemoteApi(async ({ post, db, clock, closed: closedHook }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		const stale = await post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), { expectedActivityAt: later(-60).toISOString() })
		assert.equal(stale.status, 409)
		assert.equal(db.signals.get(ask.id)?.state, 'new')

		const closed = await data<RemoteSignalThreadResult>(
			await post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), { expectedActivityAt: ask.lastActivityAt }),
		)
		assert.equal(closed.thread.state, 'done')
		assert.equal(closed.thread.closedBy, 'jakub')
		assert.equal(closed.thread.closedReason, null)
		assert.equal(closed.thread.canReply, false)
		const again = await post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), { expectedActivityAt: ask.lastActivityAt })
		assert.equal(again.status, 200)
		// The close hook (Mail marks a dismissed thread read) hears the one transition, as Jakub's.
		assert.deepEqual(closedHook, [[ask.id, 'jakub']])
		assert.equal((await post(route(DAEMON_SIGNALS_PATHS.done(ask.id)), {})).status, 400)
		assert.equal(
			(await post(route(DAEMON_SIGNALS_PATHS.done(9999)), { expectedActivityAt: ask.lastActivityAt })).status,
			404,
		)

		db.signals.applyPoll({ source: 'github', observations: [github(3)], complete: true, goneReason: 'gone' }, NOW)
		const pr = db.signals.getByThreadKey('github:contember/okena#3')
		assert.ok(pr)
		const seen = await data<RemoteSignalThreadResult>(await post(route(DAEMON_SIGNALS_PATHS.seen(pr.id))))
		assert.equal(seen.thread.state, 'seen')
		assert.equal((await post(route(DAEMON_SIGNALS_PATHS.seen(9999)))).status, 404)
	})
})

test('the desktop reply records replyVia helm and clears a claim', async () => {
	await withRemoteApi(async ({ post, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: ask.lastActivityAt })
		const replyAt = later(1).toISOString()
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt }, 'control')).status, 200)
		assert.ok(db.signals.get(ask.id)?.replyClaimedAt)
		clock.now = later(2)
		const desktop = await data<SignalThread>(await post(`/${ask.id}/reply`, { text: 'B' }, 'control'))
		assert.equal(desktop.replyVia, 'helm')
		assert.equal(desktop.replyClaimedAt, null)
		assert.equal(desktop.reply, 'B')
		// A desktop reply is the desktop's to deliver: Helm on the Mac never claims it.
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: desktop.replyAt }, 'control')).status, 409)
	})
})

test('reply claims: Helm only, exact reply, once; release gives it back; delivered or closed refuse', async () => {
	await withRemoteApi(async ({ post, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		const claimPath = `/${ask.id}/reply-claim`
		const releasePath = `/${ask.id}/reply-claim/release`
		// No reply yet.
		assert.equal((await post(claimPath, { replyAt: later(1).toISOString() }, 'control')).status, 409)
		await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: ask.lastActivityAt })
		const replyAt = later(1).toISOString()

		for (const auth of ['none', 'remote', `Bearer ${'W'.repeat(43)}`]) {
			assert.equal((await post(claimPath, { replyAt }, auth)).status, 401)
			assert.equal((await post(releasePath, { replyAt }, auth)).status, 401)
		}
		assert.equal((await post(claimPath, { replyAt: 'yesterday' }, 'control')).status, 400)
		assert.equal((await post(claimPath, {}, 'control')).status, 400)
		assert.equal((await post(claimPath, { replyAt: later(-5).toISOString() }, 'control')).status, 409)
		// Releasing what nobody claimed.
		assert.equal((await post(releasePath, { replyAt }, 'control')).status, 409)

		clock.now = later(2)
		const claimed = await data<SignalThread>(await post(claimPath, { replyAt }, 'control'))
		assert.equal(claimed.replyClaimedAt, later(2).toISOString())
		assert.equal((await post(claimPath, { replyAt }, 'control')).status, 409)
		const released = await data<SignalThread>(await post(releasePath, { replyAt }, 'control'))
		assert.equal(released.replyClaimedAt, null)
		assert.equal((await post(claimPath, { replyAt }, 'control')).status, 200)

		// Typed in: never claimed again, never released.
		clock.now = later(3)
		await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied' }, 'control')
		assert.equal((await post(releasePath, { replyAt }, 'control')).status, 409)
		db.signals.reply(ask.id, 'A2', later(4), 'remote')
		const newer = later(4).toISOString()
		// A newer phone reply after a delivered one is claimable again.
		assert.equal((await post(claimPath, { replyAt: newer }, 'control')).status, 200)

		// Closed asks are not typed into.
		const other = fileAsk(db, { key: 'other' })
		db.signals.reply(other.id, 'Z', later(5), 'remote')
		db.signals.done(other.id, undefined, later(6), 'jakub')
		assert.equal((await post(`/${other.id}/reply-claim`, { replyAt: later(5).toISOString() }, 'control')).status, 409)

		// Not an ask.
		const answer = db.signals.upsertAsk({ kind: 'answer', key: 'fyi', title: 'FYI' }, NOW).thread
		assert.equal((await post(`/${answer.id}/reply-claim`, { replyAt }, 'control')).status, 400)
		assert.equal((await post('/9999/reply-claim', { replyAt }, 'control')).status, 404)
	})
})

test('a replied receipt naming its reply is refused once a newer reply is saved', async () => {
	await withRemoteApi(async ({ post, get, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: ask.lastActivityAt })
		const replyA = later(1).toISOString()
		clock.now = later(2)
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: replyA }, 'control')).status, 200)
		// The claim goes unconfirmed; a second answer replaces it while A's receipt is still owed.
		clock.now = later(4)
		const saved = await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), {
			text: 'B',
			expectedActivityAt: ask.lastActivityAt,
		})
		assert.equal(saved.status, 200)
		const replyB = later(4).toISOString()
		clock.now = later(5)
		const late = await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied', replyAt: replyA }, 'control')
		assert.equal(late.status, 409)
		let stored = db.signals.get(ask.id)
		assert.equal(stored?.routedHow, null)
		assert.equal(stored?.routedAt, null)
		// B is still Helm's to type: the phone sees it pending, and it is claimable.
		const pending = await data<RemoteSignalThreadResult>(await get(route(DAEMON_SIGNALS_PATHS.thread(ask.id))))
		assert.equal(pending.thread.replyState, 'pending')
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: replyB }, 'control')).status, 200)
		// B's own receipt lands.
		const bound = await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied', replyAt: replyB }, 'control')
		assert.equal(bound.status, 200)
		stored = db.signals.get(ask.id)
		assert.equal(stored?.routedHow, 'replied')
		// A different spelling of the same instant binds too; a receipt with no replyAt keeps working.
		assert.equal(
			(
				await post(
					`/${ask.id}/routed`,
					{ agent: 'helm signals', how: 'replied', replyAt: replyB.replace('Z', '+00:00') },
					'control',
				)
			).status,
			200,
		)
		assert.equal((await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied' }, 'control')).status, 200)
		// replyAt binds only a replied route, and must be a time.
		assert.equal(
			(await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'sent', replyAt: replyB }, 'control')).status,
			400,
		)
		assert.equal(
			(await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied', replyAt: 'soon' }, 'control')).status,
			400,
		)
		// An ask with no reply at all refuses a bound receipt.
		const fresh = fileAsk(db, { key: 'no-reply' })
		assert.equal(
			(await post(`/${fresh.id}/routed`, { agent: 'helm signals', how: 'replied', replyAt: replyB }, 'control')).status,
			409,
		)
	})
})

test('a second device cannot replace a phone answer while Helm is typing it; once unconfirmed it can', async () => {
	await withRemoteApi(async ({ post, get, db, clock }) => {
		const ask = fileAsk(db)
		const replyPath = route(DAEMON_SIGNALS_PATHS.reply(ask.id))
		clock.now = later(1)
		await post(replyPath, { text: 'A', expectedActivityAt: ask.lastActivityAt })
		const replyA = later(1).toISOString()
		clock.now = later(2)
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: replyA }, 'control')).status, 200)

		// 30 s into the claim: refused, nothing changes, the phone still sees it being typed.
		clock.now = new Date(later(2).getTime() + 30_000)
		const busy = await post(replyPath, { text: 'B', expectedActivityAt: ask.lastActivityAt })
		assert.equal(busy.status, 409)
		assert.equal(db.signals.get(ask.id)?.reply, 'A')
		const sending = await data<RemoteSignalThreadResult>(await get(route(DAEMON_SIGNALS_PATHS.thread(ask.id))))
		assert.equal(sending.thread.replyState, 'sending')

		// 60 s into the claim: unconfirmed, and a new answer replaces it and clears the claim.
		clock.now = new Date(later(2).getTime() + 60_000)
		const unconfirmed = await data<RemoteSignalThreadResult>(await get(route(DAEMON_SIGNALS_PATHS.thread(ask.id))))
		assert.equal(unconfirmed.thread.replyState, 'unconfirmed')
		const replaced = await data<RemoteSignalThreadResult>(
			await post(replyPath, { text: 'B', expectedActivityAt: ask.lastActivityAt }),
		)
		assert.equal(replaced.thread.reply, 'B')
		assert.equal(replaced.thread.replyState, 'pending')
		assert.equal(db.signals.get(ask.id)?.replyClaimedAt, null)

		// A delivered answer's claim never blocks the next answer, however fresh.
		const replyB = clock.now.toISOString()
		clock.now = new Date(clock.now.getTime() + 1_000)
		assert.equal((await post(`/${ask.id}/reply-claim`, { replyAt: replyB }, 'control')).status, 200)
		await post(`/${ask.id}/routed`, { agent: 'helm signals', how: 'replied', replyAt: replyB }, 'control')
		clock.now = new Date(clock.now.getTime() + 1_000)
		assert.equal((await post(replyPath, { text: 'C', expectedActivityAt: ask.lastActivityAt })).status, 200)

		// The desktop reply is Jakub at the Mac: never refused by a phone claim.
		const other = fileAsk(db, { key: 'other' })
		db.signals.reply(other.id, 'X', clock.now, 'remote')
		db.signals.claimReply(other.id, clock.now.toISOString(), clock.now)
		assert.equal((await post(`/${other.id}/reply`, { text: 'Y' }, 'control')).status, 200)
	})
})

test('GET /api/signals (control) carries replyClaimedAt so Helm on the Mac sees its own claim', async () => {
	await withRemoteApi(async ({ post, get, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: ask.lastActivityAt })
		clock.now = later(2)
		await post(`/${ask.id}/reply-claim`, { replyAt: later(1).toISOString() }, 'control')
		const snapshot = await data<{ threads: SignalThread[] }>(await get('', 'control'))
		const row = snapshot.threads.find(thread => thread.id === ask.id)
		assert.equal(row?.replyClaimedAt, later(2).toISOString())
		assert.equal(row?.replyVia, 'remote')
	})
})

test('renewing an ask clears its reply origin and claim', async () => {
	await withRemoteApi(async ({ post, db, clock }) => {
		const ask = fileAsk(db)
		clock.now = later(1)
		await post(route(DAEMON_SIGNALS_PATHS.reply(ask.id)), { text: 'A', expectedActivityAt: ask.lastActivityAt })
		await post(`/${ask.id}/reply-claim`, { replyAt: later(1).toISOString() }, 'control')
		assert.ok(db.signals.get(ask.id)?.replyClaimedAt)
		const renewed = db.signals.upsertAsk(
			{ key: 'd28-pick', title: 'A different question', from: 'helm signals', terminal: TERMINAL },
			later(2),
		).thread
		assert.equal(renewed.reply, null)
		assert.equal(renewed.replyAt, null)
		assert.equal(renewed.replyVia, null)
		assert.equal(renewed.replyClaimedAt, null)
	})
})

test('the capability file: created once, owner-private, read back; the env path is for tests only', async () => {
	const root = mkdtempSync(join('/tmp', 'hrs-cap-'))
	try {
		const path = join(root, 'dir', 'remote-signals-token')
		const created = await loadOrCreateRemoteSignalsCapability(path)
		assert.match(created, /^[A-Za-z0-9_-]{43}$/)
		assert.equal(await loadOrCreateRemoteSignalsCapability(path), created)
		assert.equal(await readRemoteSignalsCapability(path), created)
		assert.equal(readFileSync(path, 'utf8'), created)
		assert.equal(statSync(path).mode & 0o777, 0o600)
		assert.equal(statSync(join(root, 'dir')).mode & 0o777, 0o700)
		const previous = process.env.HELM_REMOTE_SIGNALS_AUTH_FILE
		process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = path
		try {
			assert.equal(await readRemoteSignalsCapability(), created)
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, 'HELM_REMOTE_SIGNALS_AUTH_FILE')
			else process.env.HELM_REMOTE_SIGNALS_AUTH_FILE = previous
		}
		assert.equal(remoteSignalsAuthorized(`Bearer ${created}`, created), true)
		assert.equal(remoteSignalsAuthorized(created, created), false)
		assert.equal(remoteSignalsAuthorized(undefined, created), false)
		assert.equal(remoteSignalsAuthorized(`Bearer ${'A'.repeat(43)}`, created), false)
		await assert.rejects(readRemoteSignalsCapability(join(root, 'missing')))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
