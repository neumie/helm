import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Context } from 'hono'
import { remoteSignalsAuthorized } from '../src/auth/remote-signals-capability.js'
import { type HelmConfig, configSchema } from '../src/config.js'
import { DB } from '../src/db/client.js'
import { ProfileStore } from '../src/profiles/store.js'
import {
	DAEMON_TOPICS_PATHS,
	type RemoteTopicDetail,
	type RemoteTopicList,
	remoteTopicAnswerResultSchema,
	remoteTopicDetailSchema,
	remoteTopicListSchema,
	remoteTopicStatusResultSchema,
	remoteTopicWriteResultSchema,
} from '../src/remote/topics-protocol.js'
import { apiRoutes } from '../src/server/routes/api.js'
import { EMPTY_TOPIC_LIVE, type TopicLive, type TopicQuestion } from '../src/topics/contract.js'
import { TOPIC_ASK_ANSWERED_NOTE, topicQuestionAskKey } from '../src/topics/signals-bridge.js'

const NOW = new Date('2026-12-09T10:00:00.000Z')
/** The daemon's local control token, as only Helm's main process holds it. */
const CONTROL_TOKEN = 'C'.repeat(43)
/** Helm Remote's capability (shared by Signals and Topics). */
const REMOTE_TOKEN = 'R'.repeat(43)

const config: HelmConfig = configSchema.parse({
	provider: { type: 'contember', apiBaseUrl: 'https://example.test', projectSlug: 'helm', apiToken: 'token' },
	projects: [{ slug: 'work', repoPath: '/work' }],
})

type Auth = 'remote' | 'control' | 'none' | string

interface Harness {
	get: (path: string, auth?: Auth) => Promise<Response>
	post: (path: string, body?: unknown, auth?: Auth) => Promise<Response>
	db: DB
	changed: string[]
}

function header(auth: Auth): Record<string, string> {
	if (auth === 'none') return {}
	if (auth === 'remote') return { authorization: `Bearer ${REMOTE_TOKEN}` }
	if (auth === 'control') return { authorization: `Bearer ${CONTROL_TOKEN}` }
	return { authorization: auth }
}

const LIVE: TopicLive = {
	...EMPTY_TOPIC_LIVE,
	worktrees: [
		{ name: 'P6', branch: 'proposal/p6', repo: 'crane', column: 'Human', columnTurn: 'jakub', working: false },
	],
	pullRequests: [
		{
			url: 'https://github.com/contember/crane/pull/12',
			repo: 'crane',
			number: 12,
			title: 'P6',
			state: 'open',
			draft: false,
		},
	],
	observedAt: '2026-12-09T09:59:00.000Z',
}

async function withRemoteApi(
	run: (harness: Harness) => Promise<void>,
	options: { remote?: false | ((c: Context) => boolean) } = {},
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-remote-'))
	const store = new ProfileStore(root, ['work'])
	const db = new DB(store.activeRuntime().dbPath, () => store.activeProfile().id)
	const changed: string[] = []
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
			topics: {
				now: () => NOW,
				remoteAuthorized,
				onChanged: slug => changed.push(slug),
				live: { live: t => (t.slug === 'udrzba' ? LIVE : EMPTY_TOPIC_LIVE), observedAt: () => LIVE.observedAt },
			},
		},
	})
	const get = (path: string, auth: Auth = 'remote') =>
		Promise.resolve(api.request(`/topics${path}`, { headers: header(auth) }))
	const post = (path: string, body?: unknown, auth: Auth = 'remote') =>
		Promise.resolve(
			api.request(`/topics${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...header(auth) },
				body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
			}),
		)
	try {
		await run({ get, post, db, changed })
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

/** The daemon path the Remote host calls, relative to the `/topics` mount. */
const route = (path: string) => path.replace(/^\/api\/topics/, '')

/** A topic with two questions for Jakub (filed as Signals asks by an agent) and one for others. */
async function seed(h: Harness): Promise<{ mine: TopicQuestion; second: TopicQuestion; others: TopicQuestion }> {
	assert.equal((await h.post('', { slug: 'udrzba', title: 'Údržba', area: 'JVS' }, 'none')).status, 201)
	assert.equal((await h.post('', { slug: 'quiet', title: 'Quiet' }, 'none')).status, 201)
	assert.equal((await h.post('', { slug: 'gone', title: 'Gone' }, 'none')).status, 201)
	assert.equal((await h.post('/gone', { status: 'done' }, 'none')).status, 200)
	const ask = async (text: string, forWho: 'jakub' | 'others') => {
		const res = await h.post('/udrzba/questions', { text, for: forWho, by: 'dispatcher' }, 'none')
		assert.equal(res.status, 201)
		return data<TopicQuestion>(res)
	}
	const mine = await ask('Název 4. stavu?', 'jakub')
	const second = await ask('Kdo schvaluje?', 'jakub')
	const others = await ask('Kdy dodá JVS data?', 'others')
	return { mine, second, others }
}

test('remote routes accept only the Remote capability: 503 unconfigured, 401 otherwise', async () => {
	await withRemoteApi(async h => {
		await seed(h)
		const paths = [route(DAEMON_TOPICS_PATHS.list), route(DAEMON_TOPICS_PATHS.topic('udrzba'))]
		for (const path of paths) {
			assert.equal((await h.get(path, 'none')).status, 401, path)
			assert.equal((await h.get(path, 'control')).status, 401, `${path}: the control token is not Remote's`)
			assert.equal((await h.get(path, 'Bearer nope')).status, 401, path)
			assert.equal((await h.get(path, `Basic ${REMOTE_TOKEN}`)).status, 401, path)
			assert.equal((await h.get(path)).status, 200, path)
		}
		const answer = route(DAEMON_TOPICS_PATHS.answer('udrzba', 1))
		assert.equal((await h.post(answer, { text: 'x' }, 'control')).status, 401)
		assert.equal((await h.post(answer, { text: 'x' }, 'none')).status, 401)
	})
	await withRemoteApi(
		async h => {
			const res = await h.get(route(DAEMON_TOPICS_PATHS.list))
			assert.equal(res.status, 503)
			assert.deepEqual(await res.json(), { error: 'Remote Topics is not configured' })
			assert.equal((await h.post(route(DAEMON_TOPICS_PATHS.answer('udrzba', 1)), { text: 'x' })).status, 503)
		},
		{ remote: false },
	)
})

test('the list is the projection: not-done topics, Jakub first, counts', async () => {
	await withRemoteApi(async h => {
		await seed(h)
		const list = remoteTopicListSchema.parse(await data<RemoteTopicList>(await h.get(route(DAEMON_TOPICS_PATHS.list))))
		assert.deepEqual(
			list.topics.map(t => t.slug),
			['udrzba', 'quiet'],
		)
		assert.equal(list.observedAt, LIVE.observedAt)
		const udrzba = list.topics[0]
		assert.equal(udrzba?.turn, 'jakub')
		assert.equal(udrzba?.questions, 2)
		assert.equal(udrzba?.worktrees, 1)
		assert.equal(udrzba?.pullRequests, 1)
	})
})

test('`remote` never parses as a slug, and no topic may take it', async () => {
	await withRemoteApi(async h => {
		const created = await h.post('', { slug: 'remote', title: 'Remote' }, 'none')
		assert.equal(created.status, 400)
		// The list route answers, not a topic lookup.
		assert.equal((await h.get('/remote', 'none')).status, 401)
		assert.equal((await h.get('/remote')).status, 200)
	})
})

test('detail by exact slug; unknown and numeric refs are 404', async () => {
	await withRemoteApi(async h => {
		const { mine, others } = await seed(h)
		const detail = remoteTopicDetailSchema.parse(
			await data<RemoteTopicDetail>(await h.get(route(DAEMON_TOPICS_PATHS.topic('udrzba')))),
		)
		assert.deepEqual(
			detail.questions.map(q => q.id),
			[mine.id, mine.id + 1, others.id],
		)
		assert.equal(detail.worktrees[0]?.attention, true)
		assert.equal((await h.get(route(DAEMON_TOPICS_PATHS.topic('nope')))).status, 404)
		assert.equal((await h.get('/remote/1')).status, 404, 'a numeric id is not a slug here')
		assert.equal((await h.get('/remote/%23%31')).status, 404)
	})
})

test('answering from the phone records Jakub, closes the Signals ask as his, and returns the topic', async () => {
	await withRemoteApi(async h => {
		const { mine, second } = await seed(h)
		const ask = h.db.signals.getAskByKey(topicQuestionAskKey('udrzba', mine.id))
		assert.ok(ask && ask.state !== 'done')
		h.changed.length = 0
		const res = await h.post(route(DAEMON_TOPICS_PATHS.answer('udrzba', mine.id)), { text: '  Předáno  ' })
		assert.equal(res.status, 200)
		const result = remoteTopicAnswerResultSchema.parse(await data(res))
		assert.ok(!result.topic.questions.some(q => q.id === mine.id), 'the answered question is no longer open')
		assert.ok(result.topic.questions.some(q => q.id === second.id))
		assert.equal(result.topic.counts.questions, 1)
		const stored = h.db.topics.question(mine.id)
		assert.equal(stored?.state, 'answered')
		assert.equal(stored?.answer, 'Předáno')
		assert.equal(stored?.resolvedBy, 'Jakub')
		const closed = h.db.signals.get(ask.id)
		assert.equal(closed?.state, 'done')
		assert.equal(closed?.closedBy, 'jakub')
		assert.equal(closed?.note, TOPIC_ASK_ANSWERED_NOTE)
		assert.deepEqual(h.changed, ['udrzba'])
		const event = h.db.topics.events(stored?.topicId ?? 0)[0]
		assert.equal(event?.kind, 'answer')
		assert.equal(event?.source, 'Jakub')
	})
})

test('answer refusals: 409 for answered, dropped and for-others questions; 404 for unknown/foreign; 400 shapes', async () => {
	await withRemoteApi(async h => {
		const { mine, second, others } = await seed(h)
		const answer = (slug: string, id: number) => route(DAEMON_TOPICS_PATHS.answer(slug, id))
		assert.equal((await h.post(answer('udrzba', mine.id), { text: 'A' })).status, 200)
		assert.equal((await h.post(answer('udrzba', mine.id), { text: 'A' })).status, 409, 'answered (even same text)')
		assert.equal((await h.post(`/udrzba/questions/${second.id}/drop`, {}, 'none')).status, 200)
		assert.equal((await h.post(answer('udrzba', second.id), { text: 'B' })).status, 409, 'dropped')
		assert.equal((await h.post(answer('udrzba', others.id), { text: 'C' })).status, 409, 'not for Jakub')
		assert.equal(h.db.topics.question(others.id)?.state, 'open')
		assert.equal((await h.post(answer('quiet', others.id), { text: 'D' })).status, 404, 'another topic')
		assert.equal((await h.post(answer('nope', others.id), { text: 'D' })).status, 404)
		assert.equal((await h.post(answer('udrzba', 99_999), { text: 'D' })).status, 404)
		assert.equal((await h.post(answer('udrzba', others.id), { text: '   ' })).status, 400)
		assert.equal((await h.post(answer('udrzba', others.id), { text: 'x', by: 'agent' })).status, 400, 'strict')
		assert.equal((await h.post(answer('udrzba', others.id), '{not json')).status, 400)
		assert.equal((await h.post(answer('udrzba', others.id), { text: 'x'.repeat(20_000) })).status, 413)
	})
})

test('the list folds closed topics: closed + closedCount, newest first; their detail is served', async () => {
	await withRemoteApi(async h => {
		await seed(h)
		const list = remoteTopicListSchema.parse(await data<RemoteTopicList>(await h.get(route(DAEMON_TOPICS_PATHS.list))))
		assert.deepEqual(
			list.closed?.map(t => t.slug),
			['gone'],
		)
		assert.equal(list.closedCount, 1)
		assert.equal(list.closed?.[0]?.status, 'done')
		assert.equal((await h.get(route(DAEMON_TOPICS_PATHS.topic('gone')))).status, 200)
	})
})

test('status from the phone: written as Jakub with a compare-and-set on the status it showed', async () => {
	await withRemoteApi(async h => {
		await seed(h)
		const status = (slug: string) => route(DAEMON_TOPICS_PATHS.status(slug))
		const before = h.db.events.latestId()
		const res = await h.post(status('quiet'), { status: 'done', from: 'active' })
		assert.equal(res.status, 200)
		const result = remoteTopicStatusResultSchema.parse(await data(res))
		assert.equal(result.topic.status, 'done')
		const event = h.db.events.after(before).find(e => e.kind === 'topic.status')
		assert.equal(event?.author, 'Jakub')
		assert.deepEqual([event?.detail.from, event?.detail.to], ['active', 'done'])
		// The phone showed an older status: refused, nothing written.
		assert.equal((await h.post(status('quiet'), { status: 'paused', from: 'active' })).status, 409)
		assert.equal(h.db.topics.get('quiet')?.status, 'done')
		assert.equal((await h.post(status('quiet'), { status: 'active', from: 'done' })).status, 200)
		assert.equal((await h.post(status('nope'), { status: 'done', from: 'active' })).status, 404)
		assert.equal((await h.post(status('quiet'), { status: 'gone', from: 'active' })).status, 400)
		assert.equal((await h.post(status('quiet'), { status: 'done' })).status, 400, 'from is required')
		assert.equal((await h.post(status('quiet'), { status: 'done', from: 'active', by: 'x' })).status, 400, 'strict')
		assert.equal((await h.post(status('quiet'), { status: 'done', from: 'active' }, 'none')).status, 401)
	})
})

test("Jakub's own note and decision from the phone: written as his, live events, nothing cut (§9 ruling 143)", async () => {
	await withRemoteApi(async h => {
		await seed(h)
		const write = route(DAEMON_TOPICS_PATHS.write('udrzba'))
		const before = h.db.events.latestId()
		const note = await h.post(write, { text: '  Nejdřív P1.  ', as: 'note' })
		assert.equal(note.status, 200)
		const noted = remoteTopicWriteResultSchema.parse(await data(note))
		assert.equal(noted.topic.slug, 'udrzba')
		assert.equal(noted.topic.events[0]?.text, 'Nejdřív P1.')
		assert.equal(noted.topic.events[0]?.source, 'Jakub')
		const decision = await h.post(write, { text: 'Semafor bez nové barvy.', as: 'decision' })
		assert.equal(decision.status, 200)
		const decided = remoteTopicWriteResultSchema.parse(await data(decision))
		assert.equal(decided.topic.decisions[0]?.text, 'Semafor bez nové barvy.')
		assert.equal(decided.topic.decisions[0]?.by, 'Jakub')
		const events = h.db.events.after(before).filter(e => e.kind === 'topic.note' || e.kind === 'topic.decision')
		assert.deepEqual(
			events.map(e => [e.kind, e.author]),
			[
				['topic.note', 'Jakub'],
				['topic.decision', 'Jakub'],
			],
		)
		const lines = (n: number) => Array.from({ length: n }, (_, i) => `- ${i}`).join('\n')
		const count = () => h.db.events.after(before).length
		const written = count()
		// Text the store would cut is refused, never cut.
		assert.equal((await h.post(write, { text: 'x'.repeat(1001), as: 'note' })).status, 400)
		assert.equal((await h.post(write, { text: lines(21), as: 'note' })).status, 400)
		assert.equal((await h.post(write, { text: lines(13), as: 'decision' })).status, 400)
		assert.equal((await h.post(write, { text: lines(13), as: 'note' })).status, 200)
		// Marks the store drops do not count: 1000 characters it keeps go through whole.
		assert.equal((await h.post(write, { text: `${'y'.repeat(1000)}\u200e`, as: 'decision' })).status, 200)
		assert.ok(h.db.topics.decisions(h.db.topics.require('udrzba').id).some(d => d.text === 'y'.repeat(1000)))
		assert.equal(count(), written + 2)
		assert.equal((await h.post(write, { text: '   ', as: 'note' })).status, 400)
		assert.equal((await h.post(write, { text: '\u200e\u0007', as: 'note' })).status, 400)
		assert.equal((await h.post(write, { text: 'x', as: 'answer' })).status, 400)
		assert.equal((await h.post(write, { text: 'x', as: 'note', by: 'agent' })).status, 400, 'strict')
		assert.equal((await h.post(route(DAEMON_TOPICS_PATHS.write('nope')), { text: 'x', as: 'note' })).status, 404)
		assert.equal((await h.post(write, { text: 'x', as: 'note' }, 'none')).status, 401)
		assert.equal((await h.post(write, { text: 'x', as: 'note' }, 'control')).status, 401)
	})
})

test('the ordinary routes never take the Remote capability as Jakub', async () => {
	await withRemoteApi(async h => {
		const { mine } = await seed(h)
		const res = await h.post(`/udrzba/questions/${mine.id}/answer`, { text: 'Via remote token', by: 'phone' })
		assert.equal(res.status, 200)
		const answered = await data<TopicQuestion>(res)
		assert.equal(answered.resolvedBy, 'phone')
		const ask = h.db.signals.getAskByKey(topicQuestionAskKey('udrzba', mine.id))
		assert.equal(ask?.closedBy, 'agent')
	})
})
