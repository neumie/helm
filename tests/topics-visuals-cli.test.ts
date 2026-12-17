// `helm topic attach / visuals / hide / detach` and `ask --image/--embed` (docs/plans/topics/visuals.md §5),
// run against the real topic routes through the CLI's fetch seam, with real image files on disk.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { Hono } from 'hono'
import { type TopicImageFiles, runTopicCli } from '../src/cli/topic.js'
import { DB } from '../src/db/client.js'
import { topicRoutes } from '../src/server/routes/topics.js'
import { TOPIC_LIMITS, type TopicDetail, type TopicQuestion, type TopicVisual } from '../src/topics/contract.js'
import { TopicVisualFiles } from '../src/topics/visual-files.js'

const T0 = new Date('2026-12-17T09:00:00.000Z')

/** A real PNG of `width` × `height`; `seed` changes its bytes. */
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
	ihdr[8] = 8
	ihdr[9] = 2
	const rows: Buffer[] = []
	for (let y = 0; y < height; y++) rows.push(Buffer.from([0, ...Array(width * 3).fill((seed + y) & 0xff)]))
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(Buffer.concat(rows))),
		chunk('IEND', Buffer.alloc(0)),
	])
}

/** A minimal JPEG: SOI, a baseline frame header of `width` × `height`, SOS, EOI. */
function jpeg(width: number, height: number): Buffer {
	const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0])
	sof.writeUInt16BE(height, 5)
	sof.writeUInt16BE(width, 7)
	return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])])
}

/** A minimal lossless WebP (VP8L header only) of `width` × `height`. */
function webp(width: number, height: number): Buffer {
	const data = Buffer.alloc(6)
	data[0] = 0x2f
	data.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1)
	const vp8l = Buffer.concat([Buffer.from('VP8L', 'ascii'), Buffer.from([5, 0, 0, 0]), data])
	const size = Buffer.alloc(4)
	size.writeUInt32LE(4 + vp8l.length)
	return Buffer.concat([Buffer.from('RIFF', 'ascii'), size, Buffer.from('WEBP', 'ascii'), vp8l])
}

interface Run {
	code: number
	out: string
	err: string
}

async function withCli(
	run: (ctx: {
		db: DB
		dir: string
		file: (name: string, bytes: Buffer) => string
		cli: (args: string[], files?: TopicImageFiles) => Promise<Run>
		/** Answers some requests in the daemon's place (a visual the daemon fails or refuses after the question). */
		intercept: (answer: ((url: string, body: string) => Response | null) | null) => void
	}) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topic-visuals-cli-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	const dir = join(root, 'shots')
	mkdirSync(dir)
	const app = new Hono()
	app.route(
		'/api/topics',
		topicRoutes(db, {
			now: () => T0,
			controlAuthorized: () => false,
			visualFiles: new TopicVisualFiles(join(root, 'topic-visuals')),
			embedHosts: () => [],
		}),
	)
	let answer: ((url: string, body: string) => Response | null) | null = null
	const intercept = (next: typeof answer) => {
		answer = next
	}
	const cli = async (args: string[], files?: TopicImageFiles): Promise<Run> => {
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
			fetch: ((input: string, init?: RequestInit) =>
				answer?.(input, typeof init?.body === 'string' ? init.body : '') ?? app.request(input, init)) as typeof fetch,
			...(files ? { files } : {}),
		})
		return { code, out: out.join('\n'), err: err.join('\n') }
	}
	const file = (name: string, bytes: Buffer) => {
		const path = join(dir, name)
		writeFileSync(path, bytes)
		return path
	}
	try {
		const added = await cli(['add', 'udrzba', '--title', 'Údržba', '--area', 'JVS', '--by', 'dispatcher'])
		assert.equal(added.code, 0, added.err)
		await run({ db, dir, file, cli, intercept })
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
}

async function detail(cli: (args: string[]) => Promise<Run>): Promise<TopicDetail> {
	const r = await cli(['show', 'udrzba', '--json'])
	assert.equal(r.code, 0, r.err)
	return JSON.parse(r.out) as TopicDetail
}

test('attach: PNG, JPEG and WebP files and a live page; show lists them', async () => {
	await withCli(async ({ cli, file }) => {
		let r = await cli(['ask', 'udrzba', 'Která varianta?'])
		assert.equal(r.code, 0, r.err)
		const qid = (await detail(cli)).questions[0]?.id as number

		r = await cli(['attach', 'udrzba', file('semafor.png', png(3, 2)), '--label', 'Semafor B', '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /^Attached image #\d+ to udrzba: 3×2, \d+ B\.$/)

		r = await cli(['attach', 'udrzba', file('a.jpg', jpeg(640, 480)), '--question', `Q${qid}`, '--label', 'A'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, new RegExp(`Attached image #\\d+ to udrzba \\(Q${qid}\\): 640×480`))

		r = await cli(['attach', 'udrzba', file('b.webp', webp(800, 600)), '--question', `#${qid}`, '--key', 'shot-b'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /800×600.*\(key shot-b: replaces an older one with that key\)/)

		r = await cli([
			'attach',
			'udrzba',
			'http://localhost:6006/iframe.html?id=semafor--b&viewMode=story',
			'--label',
			'Storybook: semafor',
			'--question',
			String(qid),
		])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /^Attached live page #\d+ to udrzba \(Q\d+\): http:\/\/localhost:6006\/iframe\.html/)

		// --json is the daemon's visual.
		r = await cli(['attach', 'udrzba', file('c.png', png(2, 2, 7)), '--json'])
		assert.equal(r.code, 0, r.err)
		const visual = JSON.parse(r.out) as TopicVisual
		assert.equal(visual.kind, 'image')
		assert.equal(visual.image?.type, 'png')
		assert.equal(visual.label, '')
		assert.equal(visual.by, 'agent')

		const topic = await detail(cli)
		assert.equal(topic.visuals.length, 5)
		const types = topic.visuals.map(v => v.image?.type ?? v.kind).sort()
		assert.deepEqual(types, ['jpeg', 'page', 'png', 'png', 'webp'])
		const named = topic.visuals.find(v => v.label === 'Semafor B')
		assert.equal(named?.by, 'dispatcher')
		assert.equal(named?.questionId, null)

		r = await cli(['show', 'udrzba'])
		assert.equal(r.code, 0, r.err)
		assert.match(r.out, /\nVISUALS\n/)
		assert.match(r.out, /#\d+ image {2}Semafor B {2}3×2 · \d+ B/)
		assert.match(r.out, new RegExp(`#\\d+ image {2}A \\(Q${qid}\\) {2}640×480`))
		assert.match(r.out, /#\d+ page {3}Storybook: semafor \(Q\d+\) {2}localhost:6006/)
		assert.match(r.out, /key shot-b/)
		// Under the question: its link, then its visuals, shown with ▣.
		assert.match(
			r.out,
			/OPEN QUESTIONS\n.*Která varianta\?\n {6}link: helm:\/\/topic\/udrzba\/q\/\d+\n {6}▣ Storybook: semafor \(#\d+\)\n {6}▣ Image \(#\d+\)\n {6}▣ A \(#\d+\)\n/,
		)
	})
})

test('attach: refusals (not embeddable, not a file, too big without reading, not an image, bad options)', async () => {
	await withCli(async ({ cli, file, dir }) => {
		let r = await cli(['attach', 'udrzba', 'https://example.com/x'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Not an embeddable page: https:\/\/example\.com\/x.*--link/)

		r = await cli(['attach', 'udrzba', join(dir, 'missing.png')])
		assert.equal(r.code, 1)
		assert.match(r.err, /^Error: No such file: .*missing\.png$/)

		r = await cli(['attach', 'udrzba', dir])
		assert.equal(r.code, 1)
		assert.match(r.err, /is not a regular file/)

		r = await cli(['attach', 'udrzba', file('empty.png', Buffer.alloc(0))])
		assert.equal(r.code, 1)
		assert.match(r.err, /empty\.png is empty/)

		// Too big: refused from stat alone, never read.
		let reads = 0
		const huge: TopicImageFiles = {
			stat: async () => ({ regular: true, size: TOPIC_LIMITS.imageBytes + 1 }),
			read: async () => {
				reads++
				throw new Error('read must not run')
			},
		}
		r = await cli(['attach', 'udrzba', 'huge.png'], huge)
		assert.equal(r.code, 1)
		assert.match(r.err, /huge\.png is 10 MB \(10485761 bytes\); topics keep images up to 10 MB/)
		assert.equal(reads, 0)

		// A file that grew past the limit between stat and read is refused too.
		const grown: TopicImageFiles = {
			stat: async () => ({ regular: true, size: 10 }),
			read: async (_path, max) => new Uint8Array(max + 1),
		}
		r = await cli(['attach', 'udrzba', 'grown.png'], grown)
		assert.equal(r.code, 1)
		assert.match(r.err, /grown\.png is 10 MB/)

		// The daemon decides the type from the bytes.
		r = await cli(['attach', 'udrzba', file('anim.gif', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'))])
		assert.equal(r.code, 1)
		assert.match(r.err, /PNG, JPEG and WebP images only; this is a GIF file/)

		r = await cli(['attach', 'udrzba', file('x.png', png()), '--question', 'nope'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--question: a question id/)
		r = await cli(['attach', 'udrzba', file('y.png', png()), '--question', 'Q999'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Question 999 not found/)
		r = await cli(['attach', 'udrzba'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Missing FILE or URL/)
		r = await cli(['attach', 'udrzba', 'a.png', 'b.png'])
		assert.equal(r.code, 1)
		assert.match(r.err, /one FILE or URL/)
		r = await cli(['attach', 'udrzba', 'http://localhost:6006/', '--key', 'bad key'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--key: letters, digits/)
		r = await cli(['attach', 'udrzba', 'http://localhost:6006/', '--label', 'x'.repeat(201)])
		assert.equal(r.code, 1)
		assert.match(r.err, /--label: at most 200 characters/)
		r = await cli(['attach', 'udrzba', 'http://localhost:6006/', '--image', 'a.png'])
		assert.equal(r.code, 1)
		assert.match(r.err, /--image does not apply to helm topic attach/)

		assert.equal((await detail(cli)).visuals.length, 0)
	})
})

test('visuals, hide/--show, key replacement and detach', async () => {
	await withCli(async ({ cli, file }) => {
		let r = await cli(['attach', 'udrzba', file('v1.png', png(2, 2, 1)), '--key', 'semafor', '--label', 'v1'])
		assert.equal(r.code, 0, r.err)
		const first = (await detail(cli)).visuals[0] as TopicVisual
		r = await cli(['attach', 'udrzba', file('v2.png', png(2, 2, 2)), '--key', 'semafor', '--label', 'v2'])
		assert.equal(r.code, 0, r.err)
		r = await cli(['attach', 'udrzba', 'http://127.0.0.1:5173/', '--label', 'Dev server'])
		assert.equal(r.code, 0, r.err)

		r = await cli(['visuals', 'udrzba'])
		assert.equal(r.code, 0, r.err)
		assert.doesNotMatch(r.out, / v1 /)
		assert.match(r.out, /image {2}v2 {2}2×2/)
		assert.match(r.out, /page {3}Dev server {2}http:\/\/127\.0\.0\.1:5173\//)
		assert.match(r.out, /1 hidden: helm topic visuals udrzba --all/)

		r = await cli(['visuals', 'udrzba', '--all'])
		assert.match(r.out, new RegExp(`#${first.id} image {2}v1 .*replaced by #\\d+`))
		assert.doesNotMatch(r.out, /hidden: helm topic visuals/)

		r = await cli(['visuals', 'udrzba', '--json'])
		assert.deepEqual((JSON.parse(r.out) as TopicVisual[]).map(v => v.label).sort(), ['Dev server', 'v2'])
		r = await cli(['visuals', 'udrzba', '--all', '--json'])
		assert.equal((JSON.parse(r.out) as TopicVisual[]).length, 3)

		const page = (await detail(cli)).visuals.find(v => v.kind === 'page') as TopicVisual
		r = await cli(['hide', 'udrzba', `#${page.id}`])
		assert.equal(r.code, 0, r.err)
		assert.equal(r.out, `Visual #${page.id} hidden in udrzba.`)
		assert.notEqual((await detail(cli)).visuals.find(v => v.id === page.id)?.hiddenAt, null)
		r = await cli(['show', 'udrzba'])
		assert.match(r.out, /2 hidden: helm topic visuals udrzba --all/)

		r = await cli(['hide', 'udrzba', String(page.id), '--show', '--json'])
		assert.equal(r.code, 0, r.err)
		assert.equal((JSON.parse(r.out) as TopicVisual).hiddenAt, null)

		r = await cli(['detach', 'udrzba', String(page.id), '--by', 'dispatcher'])
		assert.equal(r.code, 0, r.err)
		assert.equal(r.out, `Removed visual #${page.id} from udrzba.`)
		assert.equal(
			(await detail(cli)).visuals.find(v => v.id === page.id),
			undefined,
		)

		r = await cli(['hide', 'udrzba', 'x'])
		assert.equal(r.code, 1)
		assert.match(r.err, /Missing or bad visual id/)
		r = await cli(['detach', 'udrzba', '9999'])
		assert.equal(r.code, 1)
		r = await cli(['visuals', 'nope'])
		assert.equal(r.code, 1)
		assert.match(r.err, /not found/)
	})
})

test('ask --image/--embed: attached to the new question; a failed one leaves the question and says how to retry', async () => {
	await withCli(async ({ cli, file, intercept }) => {
		const good = file('a.png', png(4, 3))
		const flaky = file('b.png', png(2, 2, 7))
		const refused = file('c.png', png(2, 2, 8))
		const json = (status: number, error: string) =>
			new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } })
		const b64 = (path: string) => Buffer.from(readFileSync(path)).toString('base64')
		// After the question exists: one image fails on the way (503: may pass next time), one is refused (400).
		intercept((url, body) =>
			url.endsWith('/visuals') && body.includes(b64(flaky))
				? json(503, 'Daemon busy')
				: url.endsWith('/visuals') && body.includes(b64(refused))
					? json(400, 'Refused for a reason that will not change')
					: null,
		)
		let r = await cli([
			'ask',
			'udrzba',
			'Která varianta?',
			'--link',
			'https://example.com/spec',
			'--image',
			good,
			'--image-label',
			'Varianta A',
			'--image',
			flaky,
			'--image',
			refused,
			'--embed',
			'http://localhost:6006/iframe.html?id=x&viewMode=story',
			'--embed-label',
			'Storybook',
		])
		intercept(null)
		assert.equal(r.code, 1)
		const qid = (await detail(cli)).questions[0]?.id as number
		assert.match(
			r.out,
			new RegExp(`^Question Q${qid} open in udrzba \\(Signals #\\d+\\) with 1 link, 1 image, 1 live page\\.`),
		)
		assert.match(r.out, /Wait for the answer: helm events wait/)
		const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
		assert.match(
			r.err,
			new RegExp(
				`Image .*b\\.png not attached: Daemon busy\\. Retry: helm topic attach udrzba ${literal(flaky)} --question Q${qid}`,
			),
		)
		// A refusal says why and offers no retry: it would be refused again.
		assert.match(r.err, /Image .*c\.png not attached: Refused for a reason that will not change\.$/m)
		assert.doesNotMatch(r.err, new RegExp(`Retry: .*${literal(refused)}`))

		const topic = await detail(cli)
		assert.equal(topic.questions.length, 1)
		const attached = topic.visuals.filter(v => v.questionId === qid)
		assert.deepEqual(attached.map(v => v.label).sort(), ['Storybook', 'Varianta A'])

		// --json: the question with the visuals that went.
		r = await cli(['ask', 'udrzba', 'Druhá?', '--image', file('d.png', png(2, 2, 3)), '--json'])
		assert.equal(r.code, 0, r.err)
		const asked = JSON.parse(r.out) as TopicQuestion & { visuals: TopicVisual[] }
		assert.equal(asked.visuals.length, 1)
		assert.equal(asked.visuals[0]?.questionId, asked.id)
		assert.match(
			(await cli(['ask', 'udrzba', 'Třetí?', '--embed', 'http://localhost:6006/', '--embed-label', 'SB'])).out,
			/^Question Q\d+ open in udrzba \(Signals #\d+\) with 1 live page\./,
		)
	})
})

test('ask --image/--embed: a file Helm would refuse or a page off the embed list stops it before the question exists', async () => {
	await withCli(async ({ cli, file }) => {
		const good = file('a.png', png(4, 3))
		const gif = file('b.gif', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'))
		const svg = file('c.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
		const cases: [string[], RegExp][] = [
			[['--image', good, '--image', gif], /b\.gif: Topics keep PNG, JPEG and WebP images only; this is a GIF file/],
			[['--image', svg], /c\.png: Topics keep PNG, JPEG and WebP images only; this is an SVG file/],
			[
				['--image', good, '--embed', 'https://example.com/page'],
				/--embed https:\/\/example\.com\/page: not an embeddable page\. Topics embed pages on localhost, 127\.0\.0\.1, \[::1\] only .*--link/,
			],
		]
		for (const [extra, error] of cases) {
			const r = await cli(['ask', 'udrzba', 'X?', ...extra])
			assert.equal(r.code, 1, `${extra.join(' ')}: ${r.out}`)
			assert.match(r.err, error)
		}
		assert.equal((await detail(cli)).questions.length, 0, 'no question was asked')
		assert.equal((await detail(cli)).visuals.length, 0)
		// Attach checks the file the same way before uploading it.
		const r = await cli(['attach', 'udrzba', gif])
		assert.equal(r.code, 1)
		assert.match(r.err, /b\.gif: Topics keep PNG, JPEG and WebP images only/)
		// The same file again: the visual already there, nothing doubled.
		assert.equal((await cli(['attach', 'udrzba', good])).code, 0)
		assert.equal((await cli(['attach', 'udrzba', good])).code, 0)
		assert.equal((await detail(cli)).visuals.length, 1)
	})
})

test('ask --image/--embed: pairing and limits are checked, and files read, before the question exists', async () => {
	await withCli(async ({ cli, file, dir }) => {
		const ok = file('ok.png', png())
		const cases: [string[], RegExp][] = [
			[['--image-label', 'A'], /--image-label names the --image before it/],
			[['--embed-label', 'A'], /--embed-label names the --embed before it/],
			[['--image', ok, '--image-label', 'A', '--image-label', 'B'], /--image-label given twice for one --image/],
			[['--image'], /Expected a value for --image/],
			[['--embed', 'localhost:6006'], /--embed takes a page URL/],
			[Array.from({ length: 5 }, () => ['--image', ok]).flat(), /At most 4 --image per question \(got 5\)/],
			[Array.from({ length: 5 }, () => ['--embed', 'http://localhost/']).flat(), /At most 4 --embed per question/],
			[['--image', ok, '--image', join(dir, 'missing.png')], /No such file: .*missing\.png/],
		]
		for (const [extra, error] of cases) {
			const r = await cli(['ask', 'udrzba', 'X?', ...extra])
			assert.equal(r.code, 1, `${extra.join(' ')}: ${r.out}`)
			assert.match(r.err, error)
		}
		// The label pairs with the last one of its kind, other pairs in between.
		const r = await cli([
			'ask',
			'udrzba',
			'Y?',
			'--image',
			ok,
			'--link',
			'https://example.com/',
			'--image-label',
			'Shot',
			'--link-label',
			'Spec',
		])
		assert.equal(r.code, 0, r.err)
		const topic = await detail(cli)
		assert.equal(topic.questions.length, 1)
		assert.equal(topic.questions[0]?.links?.[0]?.label, 'Spec')
		assert.equal(topic.visuals[0]?.label, 'Shot')
	})
})
