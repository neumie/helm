import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { Hono } from 'hono'
import { DB } from '../src/db/client.js'
import { type TopicRouteDependencies, topicRoutes } from '../src/server/routes/topics.js'
import { TOPIC_LIMITS, type TopicDetail, type TopicVisual, type TopicVisualImage } from '../src/topics/contract.js'
import { renderTopicMirror } from '../src/topics/mirror.js'
import { TopicConflictError, TopicInvalidError, TopicLimitError, TopicNotFoundError } from '../src/topics/store.js'
import { reservedTopicSlug } from '../src/topics/topic-id.js'
import { TopicVisualFiles, TopicVisualImageError, admitTopicImage } from '../src/topics/visual-files.js'

const T0 = new Date('2026-12-17T09:00:00.000Z')
const JAKUB = 'x-test-jakub'
const REMOTE = 'x-test-remote'

/** A real (decodable) PNG; `seed` changes its pixels, so its bytes and sha256. */
function png(width = 2, height = 2, seed = 0): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const length = Buffer.alloc(4)
		length.writeUInt32BE(data.length)
		const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
		const crc = Buffer.alloc(4)
		crc.writeUInt32BE(crc32(body))
		return Buffer.concat([length, body, crc])
	}
	const ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(width, 0)
	ihdr.writeUInt32BE(height, 4)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	const rows: Buffer[] = []
	for (let y = 0; y < Math.min(height, 4); y++) rows.push(Buffer.from([0, ...Array(width * 3).fill((seed + y) & 0xff)]))
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(Buffer.concat(rows))),
		chunk('IEND', Buffer.alloc(0)),
	])
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function withDb(run: (ctx: { db: DB; root: string; files: TopicVisualFiles }) => void | Promise<void>) {
	return async () => {
		const root = mkdtempSync(join(tmpdir(), 'helm-topic-visuals-'))
		const db = new DB(join(root, 'helm.db'), 'alpha')
		try {
			await run({ db, root, files: new TopicVisualFiles(join(root, 'topic-visuals')) })
		} finally {
			db.close()
			rmSync(root, { recursive: true, force: true })
		}
	}
}

function imageOf(files: TopicVisualFiles, seed: number): TopicVisualImage {
	return files.save(png(2, 2, seed))
}

// ---------- files ----------

test(
	'image files: sniffed type, content-addressed private files, bounded reads, sweep',
	withDb(({ root, files }) => {
		const bytes = png(3, 2, 1)
		const image = files.save(bytes)
		assert.deepEqual(image, { type: 'png', width: 3, height: 2, bytes: bytes.length, sha256: sha(bytes) })
		const dir = join(root, 'topic-visuals')
		assert.equal(statSync(dir).mode & 0o777, 0o700)
		const path = join(dir, `${image.sha256}.png`)
		assert.equal(statSync(path).mode & 0o777, 0o600)
		assert.deepEqual(files.read(image.sha256, 'png'), bytes)
		// Saving the same bytes again reuses the file.
		const again = files.save(bytes)
		assert.deepEqual(again, image)
		assert.equal(readdirSync(dir).length, 1)
		// Unknown addresses read as nothing; a malformed one is refused.
		assert.equal(files.read('0'.repeat(64), 'png'), null)
		assert.throws(() => files.read('../x', 'png'))
		// A link in its place is never followed.
		const other = files.save(png(2, 2, 2))
		rmSync(join(dir, `${other.sha256}.png`))
		writeFileSync(join(root, 'secret.png'), bytes)
		symlinkSync(join(root, 'secret.png'), join(dir, `${other.sha256}.png`))
		assert.throws(() => files.read(other.sha256, 'png'))
		// The sweep removes files nothing uses (and leftover temporaries), never links.
		writeFileSync(join(dir, '.tmp-left-over'), 'x')
		writeFileSync(join(dir, `${'a'.repeat(64)}.png`), bytes)
		// Fresh files stay (another daemon may be writing them); older ones go.
		assert.equal(files.sweep(new Set([image.sha256])), 0)
		assert.equal(files.sweep(new Set([image.sha256]), { graceMs: 0, now: Date.now() + 1000 }), 2)
		assert.deepEqual(readdirSync(dir).sort(), [`${image.sha256}.png`, `${other.sha256}.png`].sort())
		assert.equal(lstatSync(join(dir, `${other.sha256}.png`)).isSymbolicLink(), true)
		files.remove(image.sha256, 'png')
		assert.equal(files.read(image.sha256, 'png'), null)
	}),
)

test('image admission: PNG/JPEG/WebP only, by the bytes; pixel and byte caps', () => {
	assert.equal(admitTopicImage(png()).type, 'png')
	const refused = (bytes: Uint8Array, pattern: RegExp) =>
		assert.throws(
			() => admitTopicImage(bytes),
			(err: unknown) => err instanceof TopicVisualImageError && pattern.test((err as Error).message),
		)
	refused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), /SVG/)
	refused(Buffer.from('<?xml version="1.0"?>\n<svg></svg>'), /SVG/)
	refused(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'), /GIF/)
	refused(Buffer.from('hello'), /not a PNG, JPEG or WebP/)
	refused(Buffer.alloc(0), /empty/)
	refused(png(10_000, 5_000), /MP/)
	refused(png().subarray(0, 20), /can't be kept/)
	refused(Buffer.concat([png(), Buffer.alloc(TOPIC_LIMITS.imageBytes)]), /bytes/)
})

// ---------- store ----------

test(
	'store: attach to a topic or its question, newest first, history and live events',
	withDb(({ db, files }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI', area: 'Helm' }, T0)
		const question = db.topics.ask('helm-ui', { text: 'Which?', for: 'jakub' }, T0)
		const image = imageOf(files, 1)
		const first = db.topics.addVisual(
			'helm-ui',
			{ kind: 'image', image, label: 'Before', question: question.id, by: 'dispatcher' },
			T0,
		)
		assert.equal(first.visual.kind, 'image')
		assert.equal(first.visual.questionId, question.id)
		assert.deepEqual(first.visual.image, image)
		assert.equal(first.visual.embeddable, false)
		assert.equal(first.visual.by, 'dispatcher')
		const later = new Date(T0.getTime() + 1000)
		const page = db.topics.addVisual(
			'helm-ui',
			{ kind: 'page', url: 'http://localhost:6006/?path=/story/x', label: 'Storybook' },
			later,
		)
		assert.equal(page.visual.url, 'http://localhost:6006/?path=/story/x')
		assert.equal(page.visual.embeddable, true)
		assert.equal(page.visual.by, 'agent')
		const visuals = db.topics.visuals(db.topics.require('helm-ui').id)
		assert.deepEqual(
			visuals.map(visual => visual.id),
			[page.visual.id, first.visual.id],
		)
		assert.equal(db.topics.require('helm-ui').updatedAt, later.toISOString())
		const history = db.topics.events(db.topics.require('helm-ui').id).map(event => event.text)
		assert.ok(history.includes(`Image: Before (Q${question.id})`))
		assert.ok(history.includes('Live page: Storybook'))
		const live = db.events.after(0, 100).filter(event => event.kind === 'topic.link')
		assert.equal(live.length, 2)
		assert.deepEqual(live[0]?.detail, { visual: first.visual.id, kind: 'image', question: question.id })
		// Embeddable follows the hosts given now.
		const off = db.topics.addVisual('helm-ui', { kind: 'page', url: 'https://storybook.example.com/' }, T0)
		assert.equal(off.visual.embeddable, false)
		assert.equal(db.topics.visual(off.visual.topicId, off.visual.id, ['storybook.example.com'])?.embeddable, true)
	}),
)

test(
	'store: a key replaces the older visual (hidden, not lost); hide, show and remove',
	withDb(({ db, files }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
		const topicId = db.topics.require('helm-ui').id
		const a = db.topics.addVisual('helm-ui', { kind: 'image', image: imageOf(files, 1), key: 'Topic-Page' }, T0)
		assert.equal(a.visual.key, 'topic-page')
		const b = db.topics.addVisual(
			'helm-ui',
			{ kind: 'image', image: imageOf(files, 2), key: 'topic-page', label: 'After' },
			T0,
		)
		assert.deepEqual(b.replaced, [a.visual.id])
		const old = db.topics.visual(topicId, a.visual.id)
		assert.equal(old?.hiddenAt, T0.toISOString())
		assert.equal(old?.replacedBy, b.visual.id)
		assert.ok(db.topics.events(topicId).some(event => event.text === `Image: After replaces #${a.visual.id}`))
		const hidden = db.topics.setVisualHidden('helm-ui', b.visual.id, true, 'Jakub', T0)
		assert.equal(hidden.hiddenAt, T0.toISOString())
		const shown = db.topics.setVisualHidden('helm-ui', a.visual.id, false, 'Jakub', T0)
		assert.equal(shown.hiddenAt, null)
		assert.equal(shown.replacedBy, null)
		// Hiding twice changes nothing.
		const events = db.topics.events(topicId).length
		db.topics.setVisualHidden('helm-ui', b.visual.id, true, 'Jakub', T0)
		assert.equal(db.topics.events(topicId).length, events)
		const live = db.events.after(0, 100).filter(event => event.kind === 'topic.link')
		assert.deepEqual(live.at(-1)?.detail, { visual: a.visual.id, kind: 'image', question: null, hidden: false })
		// What Jakub hid stays hidden: no agent shows or removes it; he does.
		assert.throws(() => db.topics.setVisualHidden('helm-ui', b.visual.id, false, 'dispatcher', T0), TopicConflictError)
		assert.throws(() => db.topics.removeVisual('helm-ui', b.visual.id, 'dispatcher', T0), TopicConflictError)
		assert.equal(db.topics.visual(topicId, b.visual.id)?.hiddenAt, T0.toISOString())
		// Removing the last user of an image hands its file back.
		const removed = db.topics.removeVisual('helm-ui', b.visual.id, 'Jakub', T0)
		assert.equal(removed.orphans.length, 1)
		assert.equal(removed.orphans[0]?.sha256, b.visual.image?.sha256)
		assert.equal(db.topics.visual(topicId, b.visual.id), null)
		assert.ok(db.topics.events(topicId).some(event => event.text === 'Removed image: After'))
		assert.deepEqual(db.events.after(0, 100).at(-1)?.detail, {
			visual: b.visual.id,
			kind: 'image',
			question: null,
			removed: true,
		})
		// Bytes another visual still uses stay.
		const same = imageOf(files, 3)
		const c = db.topics.addVisual('helm-ui', { kind: 'image', image: same }, T0)
		db.topics.addVisual('helm-ui', { kind: 'image', image: same, key: 'other' }, T0)
		assert.deepEqual(db.topics.removeVisual('helm-ui', c.visual.id, undefined, T0).orphans, [])
		assert.equal(db.topics.visualShaInUse(same.sha256), true)
		assert.ok(db.topics.allVisualShas().has(same.sha256))
		assert.throws(() => db.topics.removeVisual('helm-ui', 9999, undefined, T0), TopicNotFoundError)
	}),
)

test(
	'store: limits per topic and per question, question of another topic, pruning old hidden rows',
	withDb(({ db, files }) => {
		db.topics.create({ slug: 'one', title: 'One' }, T0)
		db.topics.create({ slug: 'two', title: 'Two' }, T0)
		const foreign = db.topics.ask('two', { text: 'Elsewhere?', for: 'jakub' }, T0)
		const image = imageOf(files, 1)
		assert.throws(() => db.topics.addVisual('one', { kind: 'image', image, question: foreign.id }, T0), /is not in one/)
		assert.throws(() => db.topics.addVisual('one', { kind: 'image', image, question: 99_999 }, T0), TopicNotFoundError)
		assert.throws(() => db.topics.addVisual('one', { kind: 'image', image, key: 'bad key' }, T0), /Key/)
		assert.throws(
			() => db.topics.addVisual('one', { kind: 'page', url: 'http://u:p@localhost/' }, T0),
			/Not a web page/,
		)
		const question = db.topics.ask('one', { text: 'Here?', for: 'jakub' }, T0)
		for (let i = 0; i < TOPIC_LIMITS.questionVisuals; i++)
			db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 10 + i), question: question.id }, T0)
		assert.throws(
			() => db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 40), question: question.id }, T0),
			TopicLimitError,
		)
		for (let i = TOPIC_LIMITS.questionVisuals; i < TOPIC_LIMITS.visuals; i++)
			db.topics.addVisual('one', { kind: 'image', image, key: `k${i}` }, T0)
		assert.throws(() => db.topics.addVisual('one', { kind: 'image', image }, T0), TopicLimitError)
		// Replacing one by its key still fits.
		db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 50), key: 'k20' }, T0)
		// Showing a hidden one again needs room too.
		const topicId = db.topics.require('one').id
		const replaced = db.topics.visuals(topicId, [], { all: true }).find(visual => visual.hiddenAt !== null)
		assert.ok(replaced)
		assert.throws(() => db.topics.setVisualHidden('one', replaced.id, false, undefined, T0), TopicLimitError)
		// Hidden rows pile up to `visualsKept`; then the oldest hidden go, their files with them.
		const room = db.topics.visuals(topicId).find(visual => visual.key === 'k21')
		assert.ok(room)
		db.topics.setVisualHidden('one', room.id, true, undefined, T0)
		let orphans: TopicVisualImage[] = []
		const total = () => db.topics.visuals(topicId, [], { all: true }).length
		for (let i = 0; i < TOPIC_LIMITS.visualsKept; i++) {
			const write = db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 100 + i), key: 'churn' }, T0)
			orphans = orphans.concat(write.orphans)
		}
		assert.equal(total(), TOPIC_LIMITS.visualsKept)
		assert.equal(orphans.length > 0, true)
		assert.equal(
			db.topics.visuals(topicId).filter(visual => visual.hiddenAt !== null).length,
			TOPIC_LIMITS.hiddenVisualsShown,
		)
		assert.equal(db.topics.visuals(topicId).filter(visual => visual.hiddenAt === null).length, TOPIC_LIMITS.visuals)
	}),
)

test(
	'store: showing a hidden question visual keeps the per-question cap; history names only the file',
	withDb(({ db, files }) => {
		db.topics.create({ slug: 'one', title: 'One' }, T0)
		const question = db.topics.ask('one', { text: 'Here?', for: 'jakub' }, T0)
		const image = imageOf(files, 1)
		const first = db.topics.addVisual(
			'one',
			{ kind: 'image', image, question: question.id, name: '/Users/someone/private/shot.png' },
			T0,
		)
		const topicId = db.topics.require('one').id
		const line = db.topics.events(topicId).find(event => event.text.startsWith('Image:'))
		assert.equal(line?.text.includes('/Users'), false)
		assert.match(line?.text ?? '', /Image: shot\.png/)
		db.topics.setVisualHidden('one', first.visual.id, true, undefined, T0)
		for (let i = 0; i < TOPIC_LIMITS.questionVisuals; i++)
			db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 10 + i), question: question.id }, T0)
		assert.throws(() => db.topics.setVisualHidden('one', first.visual.id, false, undefined, T0), TopicLimitError)
	}),
)

test(
	'store: the same visual attached again is the one already shown; only open questions take visuals',
	withDb(({ db, files }) => {
		db.topics.create({ slug: 'one', title: 'One' }, T0)
		const topicId = db.topics.require('one').id
		const question = db.topics.ask('one', { text: 'Which?', for: 'jakub' }, T0)
		const image = imageOf(files, 1)
		const first = db.topics.addVisual('one', { kind: 'image', image, question: question.id, label: 'A' }, T0)
		assert.equal(first.existing, undefined)
		const events = db.events.after(0, 1000).length
		const history = db.topics.events(topicId).length
		// A retried `ask --image` or `attach`: nothing new, no history line, no live event.
		const again = db.topics.addVisual('one', { kind: 'image', image, question: question.id, label: 'A' }, T0)
		assert.equal(again.existing, true)
		assert.equal(again.visual.id, first.visual.id)
		assert.deepEqual(again.replaced, [])
		assert.equal(db.events.after(0, 1000).length, events)
		assert.equal(db.topics.events(topicId).length, history)
		const url = 'http://localhost:6006/?path=/story/x'
		const page = db.topics.addVisual('one', { kind: 'page', url }, T0)
		assert.equal(db.topics.addVisual('one', { kind: 'page', url }, T0).visual.id, page.visual.id)
		// The same bytes on the topic itself, or another page, are new visuals.
		assert.notEqual(db.topics.addVisual('one', { kind: 'image', image }, T0).visual.id, first.visual.id)
		assert.notEqual(db.topics.addVisual('one', { kind: 'page', url: `${url}y` }, T0).visual.id, page.visual.id)
		// A hidden one is not "already shown": attaching it again shows a new one.
		db.topics.setVisualHidden('one', page.visual.id, true, 'Jakub', T0)
		assert.notEqual(db.topics.addVisual('one', { kind: 'page', url }, T0).visual.id, page.visual.id)
		// Answered or dropped questions take no visuals.
		db.topics.answer(question.id, 'A', 'Jakub', T0)
		assert.throws(
			() => db.topics.addVisual('one', { kind: 'image', image: imageOf(files, 2), question: question.id }, T0),
			(error: unknown) => error instanceof TopicInvalidError && /is answered/.test((error as Error).message),
		)
	}),
)

test('embed-policy is a reserved slug', () => {
	assert.equal(reservedTopicSlug('embed-policy'), true)
})

test('mirror lists visuals as inert lines, never image embeds', () => {
	const base = {
		topicId: 1,
		key: '',
		hiddenAt: null,
		replacedBy: null,
		embeddable: true,
		by: 'agent',
		createdAt: T0.toISOString(),
	}
	const visuals: TopicVisual[] = [
		{
			...base,
			id: 1,
			questionId: 7,
			kind: 'image',
			label: 'Before ![x](y)',
			url: null,
			image: { type: 'png', width: 1, height: 1, bytes: 1, sha256: 'a'.repeat(64) },
		},
		{ ...base, id: 2, questionId: null, kind: 'page', label: 'Storybook', url: 'http://localhost:6006/', image: null },
		{
			...base,
			id: 3,
			questionId: null,
			kind: 'page',
			label: 'Hidden',
			url: 'http://localhost:1/',
			image: null,
			hiddenAt: T0.toISOString(),
		},
	]
	const text = renderTopicMirror({
		topic: {
			id: 1,
			slug: 'helm-ui',
			code: 'HELM',
			seq: 1,
			title: 'Helm UI',
			area: 'Helm',
			status: 'active',
			state: '',
			next: '',
			turnOverride: null,
			waitingOn: '',
			snoozedUntil: null,
			createdAt: T0.toISOString(),
			updatedAt: T0.toISOString(),
		},
		questions: [],
		decisions: [],
		links: [],
		events: [],
		visuals,
	})
	assert.match(
		text,
		/## Visuals\n\n- Before \\!\\\[x\\\]\(y\) \(image, open in Helm\) \(Q7\)\n- Storybook: <http:\/\/localhost:6006\/> \(live page\)\n/,
	)
	assert.doesNotMatch(text, /Hidden/)
	assert.doesNotMatch(text, /!\[/)
})

// ---------- routes ----------

async function withApp(
	run: (ctx: { db: DB; app: Hono; root: string; changed: string[] }) => Promise<void>,
	deps: Partial<TopicRouteDependencies> = {},
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topic-visuals-api-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	const changed: string[] = []
	const app = new Hono()
	app.route(
		'/api/topics',
		topicRoutes(db, {
			now: () => T0,
			onChanged: slug => changed.push(slug),
			controlAuthorized: c => c.req.header(JAKUB) === '1',
			remoteAuthorized: c => c.req.header(REMOTE) === 'ok',
			visualFiles: new TopicVisualFiles(join(root, 'topic-visuals')),
			embedHosts: () => ['storybook.example.com'],
			...deps,
		}),
	)
	try {
		await run({ db, app, root, changed })
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

const post = (app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) =>
	app.request(`/api/topics${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body),
	})

async function data<T>(res: Response): Promise<T> {
	return ((await res.json()) as { data: T }).data
}

test('routes: image round trip with hardened headers; detail and list carry visuals', async () => {
	await withApp(async ({ db, app, root, changed }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
		const question = db.topics.ask('helm-ui', { text: 'Which?', for: 'jakub' }, T0)
		const bytes = png(4, 3, 9)
		const res = await post(app, '/helm-ui/visuals', {
			kind: 'image',
			dataBase64: bytes.toString('base64'),
			name: 'shot.png',
			question: question.id,
			by: 'dispatcher',
		})
		assert.equal(res.status, 201)
		const visual = await data<TopicVisual>(res)
		assert.deepEqual(visual.image, { type: 'png', width: 4, height: 3, bytes: bytes.length, sha256: sha(bytes) })
		assert.deepEqual(changed, ['helm-ui'])
		assert.ok(db.topics.events(visual.topicId).some(event => event.text === `Image: shot.png (Q${question.id})`))
		const image = await app.request(`/api/topics/helm-ui/visuals/${visual.id}/image`)
		assert.equal(image.status, 200)
		assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes)
		assert.equal(image.headers.get('content-type'), 'image/png')
		assert.equal(image.headers.get('x-content-type-options'), 'nosniff')
		assert.equal(image.headers.get('content-disposition'), 'inline')
		assert.equal(image.headers.get('content-security-policy'), "default-src 'none'; sandbox")
		assert.equal(image.headers.get('cache-control'), 'private, max-age=86400')
		assert.equal(image.headers.get('cross-origin-resource-policy'), 'same-origin')
		// The same image sent again (a retried ask): the visual already shown, 200, no new row, no change event.
		const again = await post(app, '/helm-ui/visuals', {
			kind: 'image',
			dataBase64: bytes.toString('base64'),
			question: question.id,
			by: 'dispatcher',
		})
		assert.equal(again.status, 200)
		assert.equal((await data<TopicVisual>(again)).id, visual.id)
		assert.deepEqual(changed, ['helm-ui'])
		// By its readable id too; another topic's visual id is not found.
		db.topics.create({ slug: 'other', title: 'Other' }, T0)
		assert.equal((await app.request(`/api/topics/other/visuals/${visual.id}/image`)).status, 404)
		assert.equal((await app.request('/api/topics/helm-ui/visuals/abc/image')).status, 404)
		const detail = await data<TopicDetail>(await app.request('/api/topics/helm-ui'))
		assert.deepEqual(
			detail.visuals.map(entry => entry.id),
			[visual.id],
		)
		const page = await post(app, '/helm-ui/visuals', {
			kind: 'page',
			url: 'https://storybook.example.com/x',
			label: 'SB',
		})
		assert.equal(page.status, 201)
		assert.equal((await data<TopicVisual>(page)).embeddable, true)
		// A page is not an image.
		const pageId = (await data<TopicVisual[]>(await app.request('/api/topics/helm-ui/visuals')))[0]?.id
		assert.equal((await app.request(`/api/topics/helm-ui/visuals/${pageId}/image`)).status, 404)
		// Hide, then the list still has it; delete removes the file.
		const hid = await post(app, `/helm-ui/visuals/${visual.id}/hidden`, { hidden: true }, { [JAKUB]: '1' })
		assert.equal(hid.status, 200)
		assert.notEqual((await data<TopicVisual>(hid)).hiddenAt, null)
		assert.ok(
			db.topics.events(visual.topicId).some(event => event.source === 'Jakub' && event.text.startsWith('Hid image')),
		)
		const all = await data<TopicVisual[]>(await app.request('/api/topics/helm-ui/visuals'))
		assert.equal(all.length, 2)
		// Jakub hid it: an agent can neither show it again nor remove it.
		const show = await post(app, `/helm-ui/visuals/${visual.id}/hidden`, { hidden: false, by: 'dispatcher' })
		assert.equal(show.status, 409)
		assert.match(((await show.json()) as { error: string }).error, /only he shows it again/)
		const agentDelete = await app.request(`/api/topics/helm-ui/visuals/${visual.id}?by=dispatcher`, {
			method: 'DELETE',
		})
		assert.equal(agentDelete.status, 409)
		const del = await app.request(`/api/topics/helm-ui/visuals/${visual.id}`, {
			method: 'DELETE',
			headers: { [JAKUB]: '1' },
		})
		assert.equal(del.status, 200)
		assert.deepEqual(readdirSync(join(root, 'topic-visuals')), [])
		assert.equal((await app.request(`/api/topics/helm-ui/visuals/${visual.id}`, { method: 'DELETE' })).status, 404)
	})
})

test('routes: refusals (base64, SVG, pages off the allowlist, Jakub writer rules, no file store)', async () => {
	await withApp(async ({ db, app, root }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
		const image = (dataBase64: string) => post(app, '/helm-ui/visuals', { kind: 'image', dataBase64 })
		for (const bad of ['not base64!', `${png().toString('base64')}\n`, 'QUJD=', 'QUI', 'QR=='])
			assert.equal((await image(bad)).status, 400, bad)
		const svg = await image(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'))
		assert.equal(svg.status, 400)
		assert.match(((await svg.json()) as { error: string }).error, /SVG/)
		const offList = await post(app, '/helm-ui/visuals', { kind: 'page', url: 'https://example.com/' })
		assert.equal(offList.status, 400)
		const offListError = ((await offList.json()) as { error: string }).error
		assert.match(offListError, /--link/)
		assert.match(offListError, /Settings → Topics → Embed hosts/)
		for (const url of ['http://user:pw@localhost/', 'javascript:alert(1)', 'https://evil.ts.net.attacker.com/'])
			assert.equal((await post(app, '/helm-ui/visuals', { kind: 'page', url })).status, 400, url)
		// Strict bodies.
		assert.equal(
			(await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost/', path: '/etc/passwd' })).status,
			400,
		)
		assert.equal((await post(app, '/helm-ui/visuals', { kind: 'file', url: 'http://localhost/' })).status, 400)
		// Nobody but Helm writes as Jakub; Helm always does.
		const claim = await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost/', by: 'Jakub N.' })
		assert.equal(claim.status, 400)
		const helm = await post(
			app,
			'/helm-ui/visuals',
			{ kind: 'page', url: 'http://localhost/', by: 'agent' },
			{ [JAKUB]: '1' },
		)
		assert.equal((await data<TopicVisual>(helm)).by, 'Jakub')
		assert.equal((await post(app, '/nope/visuals', { kind: 'page', url: 'http://localhost/' })).status, 404)
		// A failed row leaves no file behind.
		const foreign = db.topics.create({ slug: 'two', title: 'Two' }, T0)
		const q = db.topics.ask(foreign.slug, { text: '?', for: 'jakub' }, T0)
		const mismatch = await post(app, '/helm-ui/visuals', {
			kind: 'image',
			dataBase64: png().toString('base64'),
			question: q.id,
		})
		assert.equal(mismatch.status, 400)
		assert.deepEqual(readdirSync(join(root, 'topic-visuals')), [])
	})
	await withApp(
		async ({ db, app }) => {
			db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
			const res = await post(app, '/helm-ui/visuals', { kind: 'image', dataBase64: png().toString('base64') })
			assert.equal(res.status, 503)
			assert.equal((await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost/' })).status, 201)
		},
		{ visualFiles: undefined },
	)
})

test('routes: embed policy lists built-in and Settings hosts, and is not a topic', async () => {
	await withApp(async ({ app }) => {
		const res = await app.request('/api/topics/embed-policy')
		assert.equal(res.status, 200)
		assert.deepEqual(await data<{ hosts: string[] }>(res), {
			hosts: ['localhost', '127.0.0.1', '[::1]', 'storybook.example.com'],
		})
		const create = await post(app, '', { slug: 'embed-policy', title: 'X' })
		assert.equal(create.status, 400)
	})
})

test('routes: big images decode in linear time (no regular-expression backtracking on the base64)', async () => {
	await withApp(async ({ db, app }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
		// A real PNG padded with an ignored chunk to ~4 MB and to just under the 10 MB cap.
		const padded = (size: number) => {
			const head = png(8, 8, 3)
			const iend = head.subarray(head.length - 12)
			const body = head.subarray(0, head.length - 12)
			const data = Buffer.alloc(size - head.length - 12)
			const length = Buffer.alloc(4)
			length.writeUInt32BE(data.length)
			const typed = Buffer.concat([Buffer.from('tEXt', 'ascii'), data])
			const crc = Buffer.alloc(4)
			crc.writeUInt32BE(crc32(typed))
			return Buffer.concat([body, length, typed, crc, iend])
		}
		for (const size of [4 * 1024 * 1024, TOPIC_LIMITS.imageBytes - 64 * 1024]) {
			const bytes = padded(size)
			assert.equal(bytes.length, size)
			const started = Date.now()
			const res = await post(app, '/helm-ui/visuals', {
				kind: 'image',
				dataBase64: bytes.toString('base64'),
				key: `big-${size}`,
			})
			assert.equal(res.status, 201, String(size))
			assert.equal((await data<TopicVisual>(res)).image?.bytes, size)
			assert.ok(Date.now() - started < 5_000, `decoded ${size} bytes in ${Date.now() - started} ms`)
		}
	})
})

test("routes: the daemon's own port is never a live page", async () => {
	await withApp(
		async ({ db, app }) => {
			db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
			for (const url of ['http://localhost:7474/api/items', 'http://127.0.0.1:7474/', 'http://[::1]:7474/'])
				assert.equal((await post(app, '/helm-ui/visuals', { kind: 'page', url })).status, 400, url)
			const refused = await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost:7474/' })
			assert.match(((await refused.json()) as { error: string }).error, /daemon port \(7474\)/)
			assert.equal((await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost:6006/' })).status, 201)
			// A row stored before (or by another writer) is served as not embeddable, everywhere it is read.
			db.topics.addVisual('helm-ui', { kind: 'page', url: 'http://localhost:7474/x' }, T0, ['localhost'])
			const listed = await data<TopicVisual[]>(await app.request('/api/topics/helm-ui/visuals'))
			assert.deepEqual(
				listed.map(visual => [visual.url, visual.embeddable]),
				[
					['http://localhost:7474/x', false],
					['http://localhost:6006/', true],
				],
			)
			const detail = await data<TopicDetail>(await app.request('/api/topics/helm-ui'))
			assert.equal(detail.visuals.find(visual => visual.url === 'http://localhost:7474/x')?.embeddable, false)
		},
		{ daemonPort: 7474 },
	)
})

test('routes: the phone reads shown images of the exact topic with its capability only', async () => {
	await withApp(async ({ db, app }) => {
		db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
		const bytes = png(2, 2, 5)
		const visual = await data<TopicVisual>(
			await post(app, '/helm-ui/visuals', { kind: 'image', dataBase64: bytes.toString('base64') }),
		)
		const page = await data<TopicVisual>(
			await post(app, '/helm-ui/visuals', { kind: 'page', url: 'http://localhost/' }),
		)
		const path = `/api/topics/remote/helm-ui/visuals/${visual.id}/image`
		assert.equal((await app.request(path)).status, 401)
		assert.equal((await app.request(path, { headers: { [JAKUB]: '1' } })).status, 401)
		const ok = await app.request(path, { headers: { [REMOTE]: 'ok' } })
		assert.equal(ok.status, 200)
		assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes)
		assert.equal(ok.headers.get('cache-control'), 'no-store')
		assert.equal(ok.headers.get('content-security-policy'), "default-src 'none'; sandbox")
		assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
		const remote = (p: string) => app.request(p, { headers: { [REMOTE]: 'ok' } })
		// Exact slug only, images only, shown only.
		assert.equal((await remote(`/api/topics/remote/${visual.topicId}/visuals/${visual.id}/image`)).status, 404)
		assert.equal((await remote(`/api/topics/remote/helm-ui/visuals/${page.id}/image`)).status, 404)
		db.topics.setVisualHidden('helm-ui', visual.id, true, 'Jakub', T0)
		assert.equal((await remote(path)).status, 404)
	})
	await withApp(
		async ({ db, app }) => {
			db.topics.create({ slug: 'helm-ui', title: 'Helm UI' }, T0)
			assert.equal((await app.request('/api/topics/remote/helm-ui/visuals/1/image')).status, 503)
		},
		{ remoteAuthorized: undefined },
	)
})
