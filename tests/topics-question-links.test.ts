// D33: references on a topic question (`helm topic ask --link URL [--link-label T]`) and the topic's own
// web references: stored with the question (migration 51), validated like Signals ask links, merged on a
// re-ask, carried to the Signals ask, written to the vault mirror and served to Remote (web only).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { runTopicCli } from '../src/cli/topic.js'
import { DB } from '../src/db/client.js'
import { remoteTopicDetailSchema } from '../src/remote/topics-protocol.js'
import { topicRoutes } from '../src/server/routes/topics.js'
import { EMPTY_TOPIC_LIVE, TOPIC_LIMITS, type TopicDetail, toTopicSummary } from '../src/topics/contract.js'
import { renderTopicMirror } from '../src/topics/mirror.js'
import { projectRemoteTopicDetail } from '../src/topics/remote-projection.js'
import { topicQuestionAskKey } from '../src/topics/signals-bridge.js'
import { TopicInvalidError, TopicLimitError } from '../src/topics/store.js'

const T0 = new Date('2026-12-09T09:00:00.000Z')
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)
const STORYBOOK = 'https://neubook.tail850d85.ts.net:6131/?path=/story/proposals-d33--section'

function withDb(run: (db: DB, file: string) => void | Promise<void>) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topic-links-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	return Promise.resolve(run(db, join(root, 'helm.db'))).finally(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})
}

test('store: a question keeps its links; a re-ask merges them; bad URLs and too many are refused', async () => {
	await withDb(db => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const q = db.topics.ask(
			'udrzba',
			{
				text: 'Žlutá?',
				for: 'jakub',
				links: [{ url: STORYBOOK, label: 'Storybook: P6' }, { url: 'https://github.com/o/r/pull/1' }],
			},
			at(1),
		)
		assert.deepEqual(q.links, [
			{ url: STORYBOOK, label: 'Storybook: P6' },
			{ url: 'https://github.com/o/r/pull/1', label: '' },
		])
		// The same open question again adds new links, relabels a known one, keeps the order.
		const again = db.topics.ask(
			'udrzba',
			{
				text: 'Žlutá?',
				for: 'jakub',
				links: [{ url: 'https://github.com/o/r/pull/1', label: 'PR #1' }, { url: 'https://x.example/b' }],
			},
			at(2),
		)
		assert.equal(again.id, q.id)
		assert.deepEqual(
			again.links.map(link => `${link.url}|${link.label}`),
			[`${STORYBOOK}|Storybook: P6`, 'https://github.com/o/r/pull/1|PR #1', 'https://x.example/b|'],
		)
		assert.deepEqual(db.topics.questions(db.topics.require('udrzba').id)[0]?.links, again.links)
		// A question with none has an empty list.
		assert.deepEqual(db.topics.ask('udrzba', { text: 'Jiná?', for: 'others' }, at(3)).links, [])

		for (const url of [
			'javascript:alert(1)',
			'https://user:pw@evil.example/',
			'file:///etc/passwd',
			'projects/jvs/spec.md',
			'https://a.com\\.b.com/',
			'http:a.com',
		])
			assert.throws(
				() => db.topics.ask('udrzba', { text: `Bad ${url}?`, for: 'jakub', links: [{ url }] }, at(4)),
				TopicInvalidError,
				url,
			)
		const many = Array.from({ length: TOPIC_LIMITS.questionLinks + 1 }, (_, i) => ({ url: `https://x.example/${i}` }))
		assert.throws(() => db.topics.ask('udrzba', { text: 'Many?', for: 'jakub', links: many }, at(5)), TopicLimitError)
		// Nothing was written by the refused asks.
		assert.equal(db.topics.questions(db.topics.require('udrzba').id).length, 2)
	})
})

test('a stored link that no longer passes the rule is never read back', async () => {
	await withDb((db, file) => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		const q = db.topics.ask('udrzba', { text: 'Žlutá?', for: 'jakub' }, at(1))
		const raw = new Database(file)
		try {
			raw
				.prepare('UPDATE topic_questions SET links = ? WHERE id = ?')
				.run(
					JSON.stringify([{ url: 'javascript:alert(1)', label: 'x' }, { url: STORYBOOK, label: 'ok' }, 'junk']),
					q.id,
				)
			assert.deepEqual(db.topics.questions(db.topics.require('udrzba').id)[0]?.links, [{ url: STORYBOOK, label: 'ok' }])
			raw.prepare('UPDATE topic_questions SET links = ? WHERE id = ?').run('not json', q.id)
			assert.deepEqual(db.topics.questions(db.topics.require('udrzba').id)[0]?.links, [])
		} finally {
			raw.close()
		}
	})
})

test('CLI: --link/--link-label pair up, reach the question and its Signals ask', async () => {
	await withDb(async db => {
		const app = new Hono()
		app.route('/api/topics', topicRoutes(db, { now: () => T0, onChanged() {}, controlAuthorized: () => false }))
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
		assert.equal((await cli(['add', 'udrzba', '--title', 'Údržba'])).code, 0)
		let r = await cli([
			'ask',
			'udrzba',
			'Žlutá v semaforu?',
			'--link',
			STORYBOOK,
			'--link-label',
			'Storybook: P6',
			'--link',
			'https://github.com/o/r/pull/1',
			'--by',
			'dispatcher',
		])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /with 2 links/)
		const ask = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))
		assert.deepEqual(ask?.links, [STORYBOOK, 'https://github.com/o/r/pull/1'])
		r = await cli(['show', 'udrzba'])
		assert.match(r.out, new RegExp(`↗ ${STORYBOOK.replace(/[.?/]/g, '\\$&')} \\(Storybook: P6\\)`))
		// A re-ask with one more link refreshes the ask in place.
		r = await cli(['ask', 'udrzba', 'Žlutá v semaforu?', '--link', 'https://x.example/c', '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		const refreshed = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))
		assert.equal(refreshed?.id, ask?.id)
		assert.deepEqual(refreshed?.links, [STORYBOOK, 'https://github.com/o/r/pull/1', 'https://x.example/c'])
		// Jakub closed the ask without a reply and the topic was renamed since: a re-ask with links puts the
		// links on the ask and nothing else (never renewed, never back in Needs you, title and body kept).
		db.signals.done(refreshed?.id ?? 0, undefined, at(1), 'jakub')
		db.topics.update('udrzba', { title: 'Údržba & Servis' }, at(2))
		r = await cli(['ask', 'udrzba', 'Žlutá v semaforu?', '--link', 'https://x.example/d', '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		const closed = db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))
		assert.equal(closed?.state, 'done')
		assert.equal(closed?.closedBy, 'jakub')
		assert.equal(closed?.title, refreshed?.title)
		assert.equal(closed?.body, refreshed?.body)
		assert.equal(closed?.links.at(-1), 'https://x.example/d')
		// A re-ask with no links leaves the ask alone.
		r = await cli(['ask', 'udrzba', 'Žlutá v semaforu?', '--by', 'dispatcher'])
		assert.equal(db.signals.getAskByKey(topicQuestionAskKey('udrzba', 1))?.updatedAt, closed?.updatedAt)

		r = await cli(['ask', 'udrzba', 'X?', '--link-label', 'Lone'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--link-label names the --link before it/)
		r = await cli(['ask', 'udrzba', 'X?', '--link', 'https://x.example', '--link-label', 'a', '--link-label', 'b'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--link-label given twice/)
		r = await cli(['ask', 'udrzba', 'X?', '--link', 'javascript:alert(1)'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Not a web link/)
		r = await cli(['decide', 'udrzba', 'Y', '--link', 'https://x.example'])
		assert.equal(r.code, 1)
	})
})

test('mirror and Remote: question links and url references, never doc paths or meetings', async () => {
	await withDb(db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.ask(
			'udrzba',
			{ text: 'Žlutá?', for: 'jakub', links: [{ url: STORYBOOK, label: 'Storybook [P6]' }] },
			at(1),
		)
		db.topics.link('udrzba', { kind: 'url', ref: 'https://storybook.example/all', label: 'Všechny návrhy' }, at(2))
		db.topics.link('udrzba', { kind: 'meeting', ref: 'Call s JVS 4. 12.' }, at(2))
		db.topics.link('udrzba', { kind: 'meeting', ref: 'https://notes.wisprflow.ai/shared/abc', label: 'Call' }, at(2))
		db.topics.link('udrzba', { kind: 'doc', ref: 'projects/jvs/spec.md' }, at(2))

		const mirror = renderTopicMirror({
			topic: db.topics.require('udrzba'),
			questions: db.topics.questions(topic.id),
			decisions: [],
			links: db.topics.links(topic.id),
			events: [],
		})
		assert.ok(mirror.includes(`  - <${STORYBOOK}> (Storybook \\[P6\\])`), mirror)

		const detail: TopicDetail = {
			...toTopicSummary(db.topics.require('udrzba'), db.topics.counts(topic.id), EMPTY_TOPIC_LIVE),
			questions: db.topics.questions(topic.id),
			decisions: [],
			links: db.topics.links(topic.id),
			events: [],
		}
		const projected = projectRemoteTopicDetail(detail, at(3))
		assert.ok(projected)
		assert.deepEqual(remoteTopicDetailSchema.parse(projected), projected)
		assert.deepEqual(projected.questions[0]?.links, [{ url: STORYBOOK, label: 'Storybook [P6]' }])
		assert.deepEqual(projected.references, [{ url: 'https://storybook.example/all', label: 'Všechny návrhy' }])
		const wire = JSON.stringify(projected)
		assert.ok(!wire.includes('wisprflow'))
		assert.ok(!wire.includes('projects/jvs'))
		assert.ok(!wire.includes('Call s JVS'))
		// The strict schema refuses a reference a host would not serve.
		assert.equal(
			remoteTopicDetailSchema.safeParse({ ...projected, references: [{ url: 'https://u:p@x.example/', label: '' }] })
				.success,
			false,
		)
		assert.equal(
			remoteTopicDetailSchema.safeParse({ ...projected, references: [{ url: 'javascript:alert(1)', label: '' }] })
				.success,
			false,
		)
	})
})
