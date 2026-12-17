import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { runTopicCli } from '../src/cli/topic.js'
import { DB, migrateConnection } from '../src/db/client.js'
import { MIGRATIONS } from '../src/db/schema.js'
import { topicRoutes } from '../src/server/routes/topics.js'
import type { TopicFindResult } from '../src/topics/contract.js'
import {
	type TopicSearchQuestion,
	type TopicSearchTopic,
	compactRef,
	foldSearchText,
	parseTopicQuery,
	searchTopics,
} from '../src/topics/search.js'
import {
	areaCode,
	parseQuestionIdLabel,
	parseTopicIdLabel,
	questionIdLabel,
	reservedTopicSlug,
	topicIdLabel,
	topicRefs,
} from '../src/topics/topic-id.js'

const T0 = new Date('2026-12-16T09:00:00.000Z')

function topic(
	id: number,
	slug: string,
	title: string,
	code: string,
	seq: number,
	extra: Partial<TopicSearchTopic> = {},
): TopicSearchTopic {
	return {
		id,
		slug,
		title,
		area: '',
		status: 'active',
		state: '',
		next: '',
		waitingOn: '',
		updatedAt: `2026-12-${String(id).padStart(2, '0')}T00:00:00.000Z`,
		refs: topicRefs({ code, seq, slug }),
		...extra,
	}
}

const TOPICS = [
	topic(1, 'udrzba', 'Údržba & Servis (P6)', 'JVS', 1, { area: 'JVS', state: 'Spec hotová, semafor čeká.' }),
	topic(40, 'home-preview-images', 'Home – náhledy Instagram odkazů mizí', 'HOME', 3, { area: 'Home' }),
	topic(46, 'helm-topic-ids', 'Helm – čitelná ID topiců a vyhledávání', 'HELM', 17, {
		area: 'Helm',
		next: 'Varianty k výběru',
	}),
	topic(12, 'psyon-smlouva', 'Psyon – nejde podepsat smlouva', 'PSYON', 1, { area: 'Psyon', status: 'done' }),
	topic(13, 'psyon-poradniky', 'Psyon – úprava pořadníků', 'PSYON', 2, { area: 'Psyon' }),
]
const QUESTIONS: TopicSearchQuestion[] = [
	{ id: 187, topicId: 46, text: 'Které schéma ID: T46, kód oblasti, nebo slug?', state: 'open', for: 'jakub' },
	{ id: 101, topicId: 1, text: 'Žlutá v semaforu: nová barva?', state: 'answered', for: 'jakub' },
	{ id: 102, topicId: 1, text: 'Kdo podepisuje předávací protokol?', state: 'open', for: 'others' },
]

test('ids: labels, parsing, reserved slugs', () => {
	for (const [area, code] of [
		['JVS', 'JVS'],
		['Helm', 'HELM'],
		['Psyon', 'PSYON'],
		['Osobní', 'OSOB'],
		['Infrastructure', 'INFR'],
		['Údržba', 'UDRZ'],
		['', 'T'],
		['  42 ', 'T'],
		['Q', 'QQ'],
		['q-a', 'QA'],
	])
		assert.equal(areaCode(area), code, area)
	assert.equal(topicIdLabel({ code: 'HELM', seq: 7 }), 'HELM·7')
	assert.equal(topicIdLabel({}), '', 'an older daemon sends no id')
	assert.deepEqual(topicRefs({ slug: 'udrzba' }), ['udrzba'])
	assert.equal(questionIdLabel(187), 'Q187')
	assert.equal(questionIdLabel({ id: 7 }), 'Q7')
	for (const typed of ['HELM·7', 'helm7', 'helm-7', 'helm 7', ' HELM.7 ', 'Helm_7', 'helm:7', 'helm/7'])
		assert.deepEqual(parseTopicIdLabel(typed), { code: 'HELM', seq: 7 }, typed)
	assert.deepEqual(parseTopicIdLabel('T46'), { code: 'T', seq: 46 })
	for (const typed of ['46', 'HELM·0', 'Q187', 'q 187', 'infras7', 'helm', 'helm-7x', '#7'])
		assert.equal(parseTopicIdLabel(typed), null, typed)
	assert.equal(parseQuestionIdLabel('Q187'), 187)
	assert.equal(parseQuestionIdLabel('#187'), 187)
	assert.equal(parseQuestionIdLabel('187'), 187)
	assert.equal(parseQuestionIdLabel('q 187'), 187)
	assert.equal(parseQuestionIdLabel('T187'), null)
	for (const slug of ['find', 'remote', 't46', 'q187', 'helm7', 'jvs-12', 'psyon-3', 'helm--7', 't--1', '187'])
		assert.equal(reservedTopicSlug(slug), true, slug)
	for (const slug of ['udrzba', 'tally', 'q-and-a', 't46-x', 'topics-1', 'jvs-37-network-noise', 'jvs-2z'])
		assert.equal(reservedTopicSlug(slug), false, slug)
})

test('query: folding, compact refs, question numbers', () => {
	assert.equal(foldSearchText('Údržba ČITELNÁ'), 'udrzba citelna')
	assert.equal(compactRef('HELM·7'), 'helm7')
	assert.deepEqual(parseTopicQuery('Q187'), { compact: 'q187', questionId: 187, bare: null, words: ['q187'] })
	assert.equal(parseTopicQuery('#187').questionId, 187)
	assert.deepEqual(parseTopicQuery('187'), { compact: '187', questionId: 187, bare: 187, words: ['187'] })
	assert.deepEqual(parseTopicQuery('  Psyon  smlouva ').words, ['psyon', 'smlouva'])
	assert.equal(parseTopicQuery('x'.repeat(500)).compact.length, 200)
})

test('search: an id finds its topic first; a question number its topic with the question', () => {
	assert.deepEqual(
		searchTopics('HELM·17', TOPICS, QUESTIONS).map(hit => [hit.slug, hit.field]),
		[['helm-topic-ids', 'id']],
	)
	for (const typed of ['helm17', 'helm-17', 'helm 17', 'HELM.17'])
		assert.deepEqual(
			searchTopics(typed, TOPICS, QUESTIONS)[0],
			{ topicId: 46, slug: 'helm-topic-ids', field: 'id', question: null, score: 1000 },
			typed,
		)
	assert.equal(searchTopics('psyon2', TOPICS, QUESTIONS)[0]?.slug, 'psyon-poradniky')
	assert.equal(searchTopics('udrzba', TOPICS, QUESTIONS)[0]?.field, 'id', 'the slug typed whole is an id')
	const q = searchTopics('Q101', TOPICS, QUESTIONS)
	assert.equal(q[0]?.slug, 'udrzba')
	assert.equal(q[0]?.field, 'question-id')
	assert.equal(q[0]?.question?.id, 101, 'an answered question is found by its number')
	assert.equal(searchTopics('#187', TOPICS, QUESTIONS)[0]?.question?.id, 187)
	// A bare number is a question number only (a topic's database id is never shown).
	assert.deepEqual(searchTopics('12', TOPICS, QUESTIONS), [])
	assert.deepEqual(
		searchTopics('101', TOPICS, QUESTIONS).map(hit => [hit.slug, hit.field, hit.score]),
		[['udrzba', 'question-id', 900]],
	)
	assert.deepEqual(searchTopics('Q999', TOPICS, QUESTIONS), [])
	assert.deepEqual(searchTopics('   ', TOPICS, QUESTIONS), [])
})

test('search: words without accents, every word somewhere, title before state before questions', () => {
	assert.deepEqual(
		searchTopics('citelna', TOPICS, QUESTIONS).map(hit => hit.slug),
		['helm-topic-ids'],
	)
	assert.deepEqual(
		searchTopics('psyon', TOPICS, QUESTIONS).map(hit => hit.slug),
		['psyon-poradniky', 'psyon-smlouva'],
		'active before closed',
	)
	assert.deepEqual(searchTopics('psyon semafor', TOPICS, QUESTIONS), [], 'every word must match')
	const state = searchTopics('semafor', TOPICS, QUESTIONS)
	assert.deepEqual(
		state.map(hit => [hit.slug, hit.field]),
		[['udrzba', 'state']],
	)
	// Words in an open question: the hit carries it; an answered question's words never match.
	const question = searchTopics('predavaci protokol', TOPICS, QUESTIONS)
	assert.equal(question[0]?.slug, 'udrzba')
	assert.equal(question[0]?.field, 'question')
	assert.equal(question[0]?.question?.id, 102)
	assert.deepEqual(searchTopics('nova barva', TOPICS, QUESTIONS), [])
	// Words split between the topic and one question.
	assert.equal(searchTopics('udrzba podepisuje', TOPICS, QUESTIONS)[0]?.question?.id, 102)
	assert.equal(searchTopics('home', TOPICS, QUESTIONS)[0]?.slug, 'home-preview-images')
	assert.equal(searchTopics('preview', TOPICS, QUESTIONS)[0]?.field, 'slug')
	assert.equal(searchTopics('varianty', TOPICS, QUESTIONS)[0]?.field, 'next')
	assert.equal(searchTopics('psyon', TOPICS, QUESTIONS, 1).length, 1)
})

async function withApp(
	run: (ctx: {
		db: DB
		cli: (args: string[]) => Promise<{ code: number; out: string; err: string }>
		app: Hono
	}) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-search-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	const app = new Hono()
	app.route('/api/topics', topicRoutes(db, { now: () => T0 }))
	const cli = async (args: string[]) => {
		const out: string[] = []
		const err: string[] = []
		const code = await runTopicCli([...args, '--url', 'http://helm.test'], {
			out: line => {
				out.push(line)
			},
			err: line => {
				err.push(line)
			},
			env: {},
			fetch: ((input: string, init?: RequestInit) => app.request(input, init)) as typeof fetch,
		})
		return { code, out: out.join('\n'), err: err.join('\n') }
	}
	try {
		await run({ db, cli, app })
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

test('daemon + CLI: ids given at creation and kept, find, HELM·2 as a slug, Q187 without a slug, reserved slugs refused', async () => {
	await withApp(async ({ db, cli, app }) => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba & Servis', area: 'JVS' }, T0)
		db.topics.create({ slug: 'helm-live-events', title: 'Helm – live events', area: 'Helm' }, T0)
		const ids = db.topics.create({ slug: 'helm-topic-ids', title: 'Helm – čitelná ID', area: 'Helm' }, T0)
		assert.deepEqual([ids.code, ids.seq], ['HELM', 2])
		// The id stays when the topic moves to another area; a new topic there takes the next number.
		db.topics.update('helm-topic-ids', { area: 'Okena', by: 'dispecer' }, T0)
		assert.deepEqual([db.topics.require('helm-topic-ids').code, db.topics.require('helm-topic-ids').seq], ['HELM', 2])
		assert.equal(db.topics.create({ slug: 'helm-novy', title: 'Nový', area: 'Helm' }, T0).seq, 3)
		assert.equal(db.topics.create({ slug: 'okena-x', title: 'X', area: 'okena' }, T0).seq, 1)
		const question = db.topics.ask(ids.id, { text: 'Které schéma?\nDruhý řádek', for: 'jakub' }, T0)
		const other = db.topics.ask('udrzba', { text: 'Kdo podepisuje protokol?', for: 'others' }, T0)

		const res = await app.request(`/api/topics/find?q=${encodeURIComponent(`Q${question.id}`)}`)
		const found = ((await res.json()) as { data: TopicFindResult }).data
		assert.equal(found.hits[0]?.slug, 'helm-topic-ids')
		assert.deepEqual(found.hits[0]?.question, {
			id: question.id,
			text: 'Které schéma?\nDruhý řádek',
			state: 'open',
			for: 'jakub',
		})

		let r = await cli(['find', 'citelna'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /^HELM·2 +Helm – čitelná ID {2}\(helm-topic-ids\)/)
		r = await cli(['find', 'podepisuje'])
		assert.match(r.out, new RegExp(`Q${other.id} open \\(for others\\): Kdo podepisuje protokol\\?`))
		// Each hit and its question carry a link a click opens in Helm.
		assert.match(r.out, /^ +helm:\/\/topic\/udrzba$/m)
		assert.match(r.out, new RegExp(`^ +helm://topic/udrzba/q/${other.id}$`, 'm'))
		r = await cli(['find', 'nic', 'takoveho'])
		assert.equal(r.code, 0)
		assert.equal(r.out, 'Nothing matches "nic takoveho".')
		r = await cli(['find'])
		assert.equal(r.code, 1)
		r = await cli(['find', 'helm-2', '--json'])
		assert.equal((JSON.parse(r.out) as TopicFindResult).hits[0]?.slug, 'helm-topic-ids')

		// A readable id works wherever a slug does.
		r = await cli(['show', 'HELM·2'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /^HELM·2 {2}Helm – čitelná ID {2}\(helm-topic-ids\)/)
		assert.match(r.out, new RegExp(`OPEN QUESTIONS\\n  Q${question.id} \\[jakub\\] Které schéma\\?`))
		r = await cli(['ask', 'helm-2', 'Které ID?'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /open in helm-topic-ids/)
		assert.match(r.out, /--topic helm-topic-ids --question \d+/, 'live events name the slug, never the typed id')
		r = await cli(['next', 'helm2', 'Poslat varianty'])
		assert.equal(r.code, 0, r.err)
		assert.equal(db.topics.get('helm-topic-ids')?.next, 'Poslat varianty')

		// Q187 alone names its topic; Q187 after a slug works too.
		r = await cli(['answer', `Q${question.id}`, 'Varianta A', '--by', 'dispecer'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, new RegExp(`Question Q${question.id} answered\\.`))
		assert.equal(db.topics.questions(ids.id).find(q => q.id === question.id)?.answer, 'Varianta A')
		r = await cli(['drop', 'udrzba', `Q${other.id}`, '--by', 'dispecer'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['answer', 'Q99999', 'x'])
		assert.equal(r.code, 1)
		assert.match(r.err, /No question Q99999/)

		// Slugs that read like ids or routes are refused.
		for (const slug of ['t5', 'q12', 'find', 'helm-9', 'jvs12']) {
			r = await cli(['add', slug, '--title', 'X'])
			assert.equal(r.code, 1, slug)
			assert.match(r.err, /reserved/)
		}
		r = await cli(['ls'])
		assert.match(r.out, /^JVS·1 +udrzba/m)
		r = await cli(['show', 'nope-1'])
		assert.equal(r.code, 1)
	})
})

test('migration 54 gives every older topic its area code and a number in creation order', () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-ids-migration-'))
	const db = new Database(join(root, 'helm.db'))
	try {
		for (const migration of MIGRATIONS) {
			if (migration.version >= 54) break
			db.exec(migration.sql)
			db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version)
		}
		const insert = db.prepare(
			"INSERT INTO topics (id, slug, title, area, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-12-01', '2026-12-01')",
		)
		for (const [id, slug, area] of [
			[1, 'udrzba', 'JVS'],
			[5, 'cofounder', 'Osobní'],
			[6, 'helm-live-events', 'Helm'],
			[3, 'jvs-servisy', 'JVS'],
			[38, 'test-auto-close', ''],
			[46, 'helm-topic-ids', 'Helm'],
			[47, 'jvs-37-network-noise', 'jvs'],
		] as const)
			insert.run(id, slug, slug, area)
		migrateConnection(db)
		assert.deepEqual(db.prepare('SELECT id, code, seq FROM topics ORDER BY id').all(), [
			{ id: 1, code: 'JVS', seq: 1 },
			{ id: 3, code: 'JVS', seq: 2 },
			{ id: 5, code: 'OSOB', seq: 1 },
			{ id: 6, code: 'HELM', seq: 1 },
			{ id: 38, code: 'T', seq: 1 },
			{ id: 46, code: 'HELM', seq: 2 },
			{ id: 47, code: 'JVS', seq: 3 },
		])
		assert.throws(
			() => db.prepare('UPDATE topics SET seq = 1 WHERE id = 3').run(),
			/UNIQUE constraint failed/,
			'one id per topic',
		)
		// An older daemon (rolled back) inserts topics without an id: no collision, and the next open numbers them.
		const older = db.prepare(
			"INSERT INTO topics (slug, title, area, created_at, updated_at) VALUES (?, ?, ?, '2026-12-17', '2026-12-17')",
		)
		older.run('rollback-a', 'A', 'Helm')
		older.run('rollback-b', 'B', '')
		migrateConnection(db)
		assert.deepEqual(db.prepare("SELECT slug, code, seq FROM topics WHERE slug LIKE 'rollback-%' ORDER BY id").all(), [
			{ slug: 'rollback-a', code: 'HELM', seq: 3 },
			{ slug: 'rollback-b', code: 'T', seq: 2 },
		])
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
})
