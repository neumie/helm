// Topics column, Electron main side (app/src/topics-main.ts): the daemon is read only while a window
// shows the column, pushes only on change, a foreign window or stale profile token is refused, an
// answer is checked before it reaches the daemon, a side-by-side Helm refuses it, and only GitHub pull
// request links open. The daemon is a fake.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import topicsMainModule from '../app/src/topics-main.ts'
import { TOPIC_WRITE_UNCONFIRMED } from '../src/topics/write-rules.ts'

type TopicsMainModule = typeof import('../app/src/topics-main.ts')
type TopicsBridgeState = import('../app/src/shared.ts').TopicsBridgeState
type TopicsRequest = import('../app/src/topics-main.ts').TopicsRequest
type TopicsBytesRequest = import('../app/src/topics-main.ts').TopicsBytesRequest
const {
	TopicsMain,
	topicOpenableUrl,
	TOPICS_POLL_MS,
	TOPIC_IMAGE_MAX_BYTES,
	TOPIC_ISSUED_EMBEDS_MAX,
	createDaemonBytesRequest,
} = topicsMainModule as TopicsMainModule

const TOKEN = 'work:1'
const WINDOW = { id: 1 }

function harness(options: { readOnly?: boolean; fail?: boolean } = {}) {
	const calls: { method: string; path: string; body?: unknown }[] = []
	const published: TopicsBridgeState[] = []
	const opened: string[] = []
	const timers: { callback: () => void; ms: number; cleared: boolean }[] = []
	let topics = [{ slug: 'udrzba', title: 'Údržba' }]
	const request: TopicsRequest = async <T>(method: 'GET' | 'POST', path: string, body?: unknown) => {
		calls.push({ method, path, ...(body === undefined ? {} : { body }) })
		if (options.fail) return { error: 'connect ECONNREFUSED' }
		if (path === '/topics?all=1') return { data: { topics, observedAt: null } as T }
		if (path.endsWith('/answer')) return { data: { id: 3, state: 'answered' } as T }
		if (path.endsWith('/log')) return { data: { id: 7, kind: 'note' } as T }
		if (path.endsWith('/decisions')) return { data: { id: 9, text: 'x' } as T }
		return { data: { slug: 'udrzba' } as T }
	}
	const main = new TopicsMain({
		request,
		acceptsIpc: (sender, token) => sender === WINDOW && token === TOKEN,
		publish: state => published.push(state),
		openExternal: async url => {
			opened.push(url)
		},
		readOnly: options.readOnly ?? false,
		readOnlyError: 'Read-only Helm',
		now: () => 1_000,
		timers: {
			setTimeout: (callback, ms) => {
				const timer = { callback, ms, cleared: false }
				timers.push(timer)
				return timer
			},
			clearTimeout: handle => {
				;(handle as { cleared: boolean }).cleared = true
			},
		},
	})
	return {
		main,
		calls,
		published,
		opened,
		timers,
		setTopics: (next: typeof topics) => {
			topics = next
		},
	}
}

test('reads only while a window shows the column, and publishes only changes', async () => {
	const { main, calls, published, timers, setTopics } = harness()
	assert.equal(main.isPolling(), false)
	assert.equal(calls.length, 0)
	main.setVisible(WINDOW, true)
	await new Promise(done => setImmediate(done))
	assert.deepEqual(
		calls.map(call => call.path),
		['/topics?all=1'],
	)
	assert.equal(published.length, 1)
	assert.equal(published[0]?.snapshot?.topics.length, 1)
	const next = timers.find(timer => !timer.cleared)
	assert.equal(next?.ms, TOPICS_POLL_MS)
	next?.callback()
	await main.refresh()
	assert.equal(published.length, 1, 'same snapshot, no push')
	setTopics([{ slug: 'udrzba', title: 'Údržba & Servis' }])
	await main.refresh()
	assert.equal(published.length, 2)
	main.setVisible(WINDOW, false)
	assert.equal(main.isPolling(), false)
	assert.equal(timers.at(-1)?.cleared, true, 'the pending read is cancelled')
	const before = calls.length
	await main.refresh()
	assert.equal(calls.length, before + 1, 'a direct refresh still reads once')
})

test('status changes are checked, sent with the status on screen, and refused by a read-only Helm', async () => {
	const { main, calls } = harness()
	assert.equal((await main.setStatus('../x', 'done', 'active')).status, 400)
	assert.equal((await main.setStatus('udrzba', 'gone' as never, 'active')).status, 400)
	assert.equal((await main.setStatus('udrzba', 'done', 'nope' as never)).status, 400)
	assert.equal(calls.length, 0)
	assert.ok((await main.setStatus('udrzba', 'done', 'active')).data)
	assert.deepEqual(calls[0], {
		method: 'POST',
		path: '/topics/udrzba',
		body: { status: 'done', expectStatus: 'active' },
	})
	// Closing with open questions: exactly the ones the page showed go along, only with a close.
	assert.equal((await main.setStatus('udrzba', 'paused', 'active', [1])).status, 400)
	assert.equal((await main.setStatus('udrzba', 'done', 'active', [])).status, 400)
	assert.equal((await main.setStatus('udrzba', 'done', 'active', [0])).status, 400)
	assert.equal((await main.setStatus('udrzba', 'done', 'active', ['1'] as never)).status, 400)
	const posts = () => calls.filter(call => call.method === 'POST')
	assert.equal(posts().length, 1)
	assert.ok((await main.setStatus('udrzba', 'done', 'active', [3, 5])).data)
	assert.deepEqual(posts()[1]?.body, { status: 'done', expectStatus: 'active', dropOpen: [3, 5] })
	assert.ok((await main.setStatus('udrzba', 'done', 'active', null)).data)
	assert.deepEqual(posts()[2]?.body, { status: 'done', expectStatus: 'active' })
	const readOnly = harness({ readOnly: true })
	assert.equal((await readOnly.main.setStatus('udrzba', 'done', 'active')).status, 403)
	assert.equal(readOnly.calls.length, 0)
})

test('an unreachable daemon keeps the last snapshot and says so', async () => {
	const { main, published } = harness({ fail: true })
	main.setVisible(WINDOW, true)
	await new Promise(done => setImmediate(done))
	assert.equal(published.at(-1)?.snapshot, null)
	assert.equal(published.at(-1)?.error, 'Helm daemon is not reachable')
})

test('answers are checked first; a read-only Helm refuses them', async () => {
	const { main, calls } = harness()
	assert.equal((await main.answer('../x', 1, 'a')).status, 400)
	assert.equal((await main.answer('udrzba', 0, 'a')).status, 400)
	assert.equal((await main.answer('udrzba', 1.5, 'a')).status, 400)
	assert.equal((await main.answer('udrzba', 1, '   ')).status, 400)
	assert.equal((await main.answer('udrzba', 1, 'x'.repeat(4001))).status, 400)
	assert.equal(calls.length, 0)
	const ok = await main.answer('udrzba', 3, 'Nová barva')
	assert.deepEqual(ok.data, { id: 3, state: 'answered' })
	assert.deepEqual(calls[0], {
		method: 'POST',
		path: '/topics/udrzba/questions/3/answer',
		body: { text: 'Nová barva' },
	})
	const readOnly = harness({ readOnly: true })
	const refused = await readOnly.main.answer('udrzba', 3, 'Nová barva')
	assert.equal(refused.status, 403)
	assert.equal(refused.error, 'Read-only Helm')
	assert.equal(readOnly.calls.length, 0)
})

test('detail checks the slug; only web and mail links open', async () => {
	const { main, calls, opened } = harness()
	assert.equal((await main.detail('Not A Slug')).status, 400)
	assert.equal(calls.length, 0)
	await main.detail('udrzba')
	assert.equal(calls[0]?.path, '/topics/udrzba')
	for (const [good, expected] of [
		['https://github.com/contember/crane-rental/pull/1051', 'https://github.com/contember/crane-rental/pull/1051'],
		['http://example.com/a?b=1#c', 'http://example.com/a?b=1#c'],
		['https://docs.example.cz', 'https://docs.example.cz/'],
		['mailto:tomas@abra.cz', 'mailto:tomas@abra.cz'],
	])
		assert.equal(topicOpenableUrl(good), expected, good)
	for (const bad of [
		'javascript:alert(1)',
		'JavaScript:alert(1)',
		'file:///etc/passwd',
		'data:text/html,<script>alert(1)</script>',
		'obsidian://open?vault=x',
		'https://user:pass@example.com',
		'https://exa\nmple.com',
		'mailto:a@b.cz?body=hi',
		'mailto:a@b.cz,c@d.cz',
		'mailto:',
		`https://example.com/${'a'.repeat(2100)}`,
		42,
	])
		assert.equal(topicOpenableUrl(bad), null, String(bad))
	assert.equal((await main.open('ftp://evil.example')).status, 400)
	assert.deepEqual((await main.open('https://github.com/a/b/pull/7')).data, true)
	assert.deepEqual((await main.open('mailto:tomas@abra.cz')).data, true)
	assert.deepEqual(opened, ['https://github.com/a/b/pull/7', 'mailto:tomas@abra.cz'])
})

test("Jakub's own note or decision is checked first, sent to the daemon's log or decisions, refused read-only", async () => {
	const { main, calls } = harness()
	assert.equal((await main.write('../x', 'Mergni to', 'note')).status, 400)
	assert.equal((await main.write('udrzba', 'Mergni to', 'answer')).status, 400)
	assert.equal((await main.write('udrzba', '  \n ', 'note')).status, 400)
	assert.equal((await main.write('udrzba', 42, 'note')).status, 400)
	assert.equal((await main.write('udrzba', 'x'.repeat(1001), 'decision')).status, 400)
	// Lines the daemon would cut with "…": 21 for a note, 13 for a decision (blank runs count once).
	const lines = (n: number) => Array.from({ length: n }, (_, i) => `řádek ${i}`).join('\n\n\n')
	assert.equal((await main.write('udrzba', lines(11), 'note')).status, 400)
	assert.equal((await main.write('udrzba', lines(7), 'decision')).status, 400)
	assert.equal(calls.length, 0)
	assert.ok((await main.write('udrzba', lines(10), 'note')).data)
	assert.ok((await main.write('udrzba', lines(6), 'decision')).data)
	calls.length = 0
	const note = await main.write('udrzba', '  Mergni #1049, majory v lednu.  ', 'note')
	assert.deepEqual(note.data, { as: 'note', event: { id: 7, kind: 'note' } })
	assert.deepEqual(calls[0], {
		method: 'POST',
		path: '/topics/udrzba/log',
		// `by: 'Jakub'`: with the control token the daemon writes it as Jakub; without it the daemon refuses the name.
		body: { text: 'Mergni #1049, majory v lednu.', kind: 'note', by: 'Jakub' },
	})
	const decision = await main.write('udrzba', 'Majory až v lednu', 'decision')
	assert.deepEqual(decision.data, { as: 'decision', decision: { id: 9, text: 'x' } })
	assert.deepEqual(
		calls.find(call => call.path === '/topics/udrzba/decisions'),
		{ method: 'POST', path: '/topics/udrzba/decisions', body: { text: 'Majory až v lednu', by: 'Jakub' } },
	)
	// Main sends what the store keeps: 1005 raw characters of which the store keeps 1000 pass the daemon's own max too.
	calls.length = 0
	assert.ok((await main.write('udrzba', `${'a'.repeat(500)}   \n\n\n\n${'b'.repeat(498)}\u200e`, 'note')).data)
	assert.equal((calls[0]?.body as { text: string }).text, `${'a'.repeat(500)}\n\n${'b'.repeat(498)}`)
	const failing = harness({ fail: true })
	// No answer from the daemon: it may be recorded, so the field never sends it again by itself.
	assert.deepEqual(await failing.main.write('udrzba', 'Mergni to', 'note'), { error: TOPIC_WRITE_UNCONFIRMED })
	const readOnly = harness({ readOnly: true })
	assert.equal((await readOnly.main.write('udrzba', 'Mergni to', 'note')).status, 403)
	assert.equal(readOnly.calls.length, 0)
})

test('IPC refuses a foreign window or a stale profile token', async () => {
	const { main } = harness()
	const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>()
	const listeners = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => void>()
	main.registerIpc({
		on: (channel, listener) => listeners.set(channel, listener),
		handle: (channel, listener) => handlers.set(channel, listener),
	})
	const answer = handlers.get('topics:answer')
	assert.ok(answer)
	const foreign = (await answer({ sender: { id: 2 } }, 'udrzba', 3, 'x', TOKEN)) as { status?: number }
	assert.equal(foreign.status, 409)
	const stale = (await answer({ sender: WINDOW }, 'udrzba', 3, 'x', 'work:0')) as { status?: number }
	assert.equal(stale.status, 409)
	const write = handlers.get('topics:write')
	assert.ok(write)
	const foreignWrite = (await write({ sender: { id: 2 } }, 'udrzba', 'x', 'note', TOKEN)) as { status?: number }
	assert.equal(foreignWrite.status, 409)
	const ownWrite = (await write({ sender: WINDOW }, 'udrzba', 'x', 'note', TOKEN)) as { data?: unknown }
	assert.deepEqual(ownWrite.data, { as: 'note', event: { id: 7, kind: 'note' } })
	listeners.get('topics:set-visible')?.({ sender: { id: 2 } }, true, TOKEN)
	assert.equal(main.isPolling(), false)
	listeners.get('topics:set-visible')?.({ sender: WINDOW }, true, TOKEN)
	assert.equal(main.isPolling(), true)
	main.stop()
	assert.equal(main.isPolling(), false)
})

// ---------- visuals ----------

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])
const WEBP = Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBPVP8 ')])
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')

function page(id: number, url: string, extra: Record<string, unknown> = {}) {
	return { id, kind: 'page', url, label: '', image: null, hiddenAt: null, embeddable: true, ...extra }
}

function visualsHarness(
	options: {
		readOnly?: boolean
		hosts?: unknown
		visuals?: unknown[]
		bytes?: TopicsBytesRequest
		policyFails?: boolean
	} = {},
) {
	const calls: { method: string; path: string; body?: unknown }[] = []
	let visuals = options.visuals ?? []
	let hosts = options.hosts ?? ['localhost', '127.0.0.1', '[::1]', '*.ts.net']
	let now = 0
	const request: TopicsRequest = async <T>(method: 'GET' | 'POST', path: string, body?: unknown) => {
		calls.push({ method, path, ...(body === undefined ? {} : { body }) })
		if (path === '/topics/embed-policy')
			return options.policyFails ? { error: 'boom', status: 500 } : { data: { hosts } as T }
		if (path === '/topics?all=1') return { data: { topics: [], observedAt: null } as T }
		if (path.endsWith('/hidden')) return { data: { id: 4, hiddenAt: 'x' } as T }
		return { data: { slug: 'udrzba', visuals } as T }
	}
	const timers: { callback: () => void; cleared: boolean }[] = []
	const main = new TopicsMain({
		request,
		requestBytes: options.bytes,
		acceptsIpc: (sender, token) => sender === WINDOW && token === TOKEN,
		publish: () => {},
		openExternal: async () => {},
		readOnly: options.readOnly ?? false,
		readOnlyError: 'Read-only Helm',
		now: () => now,
		timers: {
			setTimeout: callback => {
				const timer = { callback, cleared: false }
				timers.push(timer)
				return timer
			},
			clearTimeout: handle => {
				;(handle as { cleared: boolean }).cleared = true
			},
		},
	})
	return {
		main,
		calls,
		timers,
		setVisuals: (next: unknown[]) => {
			visuals = next
		},
		setHosts: (next: unknown) => {
			hosts = next
		},
		tick: (ms: number) => {
			now += ms
		},
	}
}

const bytesOf =
	(contentType: string | null, bytes: Uint8Array, status = 200): TopicsBytesRequest =>
	async () => ({ status, contentType, bytes })

test('an image visual comes back only as a PNG, JPEG or WebP whose bytes match the declared type', async () => {
	const asked: { path: string; limits: unknown }[] = []
	const ok = visualsHarness({
		bytes: async (path, limits) => {
			asked.push({ path, limits })
			return { status: 200, contentType: 'image/png', bytes: PNG }
		},
	})
	const png = await ok.main.visualImage('udrzba', 4)
	assert.equal(png.data?.type, 'png')
	assert.deepEqual(png.data?.bytes, PNG)
	assert.deepEqual(asked, [
		{ path: '/topics/udrzba/visuals/4/image', limits: { maxBytes: TOPIC_IMAGE_MAX_BYTES, timeoutMs: 10_000 } },
	])
	assert.equal(
		(await visualsHarness({ bytes: bytesOf('image/jpeg', JPEG) }).main.visualImage('udrzba', 1)).data?.type,
		'jpeg',
	)
	assert.equal(
		(await visualsHarness({ bytes: bytesOf('IMAGE/WEBP; charset=binary', WEBP) }).main.visualImage('udrzba', 1)).data
			?.type,
		'webp',
	)
	// Refused before any read: not a topic, not a visual id.
	for (const [slug, id] of [
		['../x', 1],
		['Udrzba', 1],
		['udrzba', 0],
		['udrzba', -1],
		['udrzba', 1.5],
		['udrzba', '1'],
		['udrzba', Number.MAX_SAFE_INTEGER + 1],
	] as const)
		assert.equal((await ok.main.visualImage(slug, id)).status, 400, `${slug} ${id}`)
	assert.equal(asked.length, 1)
	// A declared type Helm does not show, or bytes of another type.
	for (const [type, bytes] of [
		['image/svg+xml', SVG],
		['image/png', SVG],
		['image/png', JPEG],
		['image/jpeg', PNG],
		['image/gif', PNG],
		['text/html', PNG],
		[null, PNG],
		['image/png', new Uint8Array(0)],
	] as const)
		assert.equal(
			(await visualsHarness({ bytes: bytesOf(type, bytes) }).main.visualImage('udrzba', 1)).status,
			502,
			`${type}`,
		)
	// Too many bytes, even when a seam hands them over.
	const big = new Uint8Array(TOPIC_IMAGE_MAX_BYTES + 1)
	big.set(PNG)
	assert.equal((await visualsHarness({ bytes: bytesOf('image/png', big) }).main.visualImage('udrzba', 1)).status, 502)
	// The daemon's refusal and an unreachable daemon.
	const missing = await visualsHarness({
		bytes: async () => ({ error: 'Image not found', status: 404 }),
	}).main.visualImage('udrzba', 1)
	assert.deepEqual(missing, { error: 'Image not found', status: 404 })
	const down = await visualsHarness({ bytes: async () => ({ error: 'fetch failed' }) }).main.visualImage('udrzba', 1)
	assert.equal(down.error, 'Helm daemon is not reachable')
	// No byte reader in this Helm.
	assert.equal((await visualsHarness().main.visualImage('udrzba', 1)).status, 503)
	// A read: a read-only Helm shows images too.
	assert.equal(
		(await visualsHarness({ readOnly: true, bytes: bytesOf('image/png', PNG) }).main.visualImage('udrzba', 1)).data
			?.type,
		'png',
	)
})

test('hiding a visual is a write as Jakub, checked first and refused read-only', async () => {
	const { main, calls } = visualsHarness()
	assert.equal((await main.setVisualHidden('udrzba', 4, 'yes')).status, 400)
	assert.equal((await main.setVisualHidden('udrzba', 0, true)).status, 400)
	assert.equal((await main.setVisualHidden('../x', 4, true)).status, 400)
	assert.equal(calls.length, 0)
	const hidden = await main.setVisualHidden('udrzba', 4, true)
	assert.deepEqual(hidden.data, { id: 4, hiddenAt: 'x' })
	assert.deepEqual(calls[0], {
		method: 'POST',
		path: '/topics/udrzba/visuals/4/hidden',
		body: { hidden: true, by: 'Jakub' },
	})
	await main.setVisualHidden('udrzba', 4, false)
	assert.deepEqual(
		calls.find(call => call.path.endsWith('/hidden') && (call.body as { hidden: boolean }).hidden === false)?.body,
		{
			hidden: false,
			by: 'Jakub',
		},
	)
	const readOnly = visualsHarness({ readOnly: true })
	assert.equal((await readOnly.main.setVisualHidden('udrzba', 4, true)).status, 403)
	assert.equal(readOnly.calls.length, 0)
})

test('a webview may load only a page main handed out in a detail and still on the allowlist', async () => {
	const story = 'http://localhost:6006/?path=/story/topics--tile'
	const h = visualsHarness({
		visuals: [
			page(1, story),
			page(2, 'https://storybook.example.ts.net/'),
			page(3, 'https://evil.example.com/'),
			page(4, 'http://user:pw@localhost:6006/'),
			{ id: 5, kind: 'image', url: 'http://localhost:6006/x.png', image: {} },
			page(6, 'http://intranet.example.com/'),
			page(7, 'http://localhost:6006/hidden', { hiddenAt: '2026-12-17' }),
			// The daemon's verdict counts: a page it marks not embeddable (its own port) is never handed out.
			page(8, 'http://localhost:7474/api/items', { embeddable: false }),
		],
		hosts: ['localhost', '*.ts.net'],
	})
	assert.equal(h.main.isIssuedEmbed(story), false, 'nothing handed out yet')
	await h.main.detail('udrzba')
	assert.deepEqual(
		h.calls.map(call => call.path),
		['/topics/udrzba', '/topics/embed-policy'],
		'the allowlist is read with every detail',
	)
	assert.equal(h.main.isIssuedEmbed(story), true)
	assert.equal(h.main.isIssuedEmbed('https://storybook.example.ts.net/'), true)
	assert.equal(h.main.isIssuedEmbed('https://storybook.example.ts.net'), true, 'compared normalized')
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/hidden'), true, 'a hidden page can still be unfolded')
	assert.equal(h.main.isIssuedEmbed('https://evil.example.com/'), false)
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/x.png'), false, 'an image is not a page')
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/other'), false, 'another page on an allowed host')
	assert.equal(h.main.isIssuedEmbed('http://intranet.example.com/'), false)
	assert.equal(h.main.isIssuedEmbed('http://localhost:7474/api/items'), false, 'the daemon said not embeddable')
	assert.equal(h.main.isIssuedEmbed(42), false)
	assert.equal(h.main.isEmbedHost('localhost'), true)
	assert.equal(h.main.isEmbedHost('a.b.ts.net'), true)
	assert.equal(h.main.isEmbedHost('intranet.example.com'), false)

	// Settings add a host: the next detail read hands its page out.
	h.setHosts(['localhost', '*.ts.net', 'intranet.example.com'])
	await h.main.detail('udrzba')
	assert.equal(h.main.isIssuedEmbed('http://intranet.example.com/'), true)
	assert.deepEqual(h.main.currentEmbedHosts(), ['localhost', '*.ts.net', 'intranet.example.com'])
	// Settings drop it: once the poll reads the list again, the handed-out page no longer loads.
	h.setHosts(['localhost', '*.ts.net'])
	h.main.setVisible(WINDOW, true)
	await new Promise(done => setImmediate(done))
	assert.equal(h.calls.filter(call => call.path === '/topics/embed-policy').length, 2, 'fresh: not read again')
	h.tick(10_000)
	await h.main.refresh()
	assert.equal(h.calls.filter(call => call.path === '/topics/embed-policy').length, 3)
	assert.equal(h.main.isIssuedEmbed('http://intranet.example.com/'), false)
	assert.equal(h.main.isEmbedHost('intranet.example.com'), false)
	h.main.stop()
})

test('the allowlist keeps the last good read, ignores junk entries and is never read by a poll with nothing handed out', async () => {
	const failing = visualsHarness({
		policyFails: true,
		visuals: [page(1, 'http://localhost:6006/'), page(2, 'https://a.ts.net/')],
	})
	await failing.main.detail('udrzba')
	// Never read: the built-in hosts only.
	assert.deepEqual(failing.main.currentEmbedHosts(), [])
	assert.equal(failing.main.isIssuedEmbed('http://localhost:6006/'), true)
	assert.equal(failing.main.isIssuedEmbed('https://a.ts.net/'), false, 'the tailnet is never built in')

	const junk = visualsHarness({
		hosts: ['localhost', 'LOCALHOST', '*.com', 'http://x.com', 42, 'a b', '*.example.com'],
	})
	await junk.main.detail('udrzba')
	assert.deepEqual(junk.main.currentEmbedHosts(), ['localhost', '*.example.com'])

	const idle = visualsHarness()
	idle.main.setVisible(WINDOW, true)
	await new Promise(done => setImmediate(done))
	idle.tick(60_000)
	await idle.main.refresh()
	assert.equal(idle.calls.filter(call => call.path === '/topics/embed-policy').length, 0)
	idle.main.stop()
})

test('handed-out pages are bounded: the oldest go first', async () => {
	const many = Array.from({ length: TOPIC_ISSUED_EMBEDS_MAX + 5 }, (_, i) => page(i + 1, `http://localhost:6006/p${i}`))
	const h = visualsHarness({ visuals: many })
	await h.main.detail('udrzba')
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/p0'), false)
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/p4'), false)
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/p5'), true)
	assert.equal(h.main.isIssuedEmbed(`http://localhost:6006/p${TOPIC_ISSUED_EMBEDS_MAX + 4}`), true)
	// Read again, the newest stay; one detail of an old page brings it back as newest.
	h.setVisuals([page(1, 'http://localhost:6006/p0')])
	await h.main.detail('udrzba')
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/p0'), true)
	assert.equal(h.main.isIssuedEmbed('http://localhost:6006/p5'), false)
})

test('IPC for visuals is gated like every Topics channel', async () => {
	const { main } = visualsHarness({ bytes: bytesOf('image/png', PNG) })
	const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>()
	main.registerIpc({ on: () => {}, handle: (channel, listener) => handlers.set(channel, listener) })
	const image = handlers.get('topics:visual-image')
	const hidden = handlers.get('topics:visual-hidden')
	assert.ok(image && hidden)
	assert.equal(((await image({ sender: { id: 2 } }, 'udrzba', 1, TOKEN)) as { status?: number }).status, 409)
	assert.equal(((await image({ sender: WINDOW }, 'udrzba', 1, 'work:0')) as { status?: number }).status, 409)
	assert.equal(((await image({ sender: WINDOW }, 'udrzba', 1, TOKEN)) as { data?: { type: string } }).data?.type, 'png')
	assert.equal(((await hidden({ sender: { id: 2 } }, 'udrzba', 1, true, TOKEN)) as { status?: number }).status, 409)
	assert.deepEqual(((await hidden({ sender: WINDOW }, 'udrzba', 1, true, TOKEN)) as { data?: unknown }).data, {
		id: 4,
		hiddenAt: 'x',
	})
})

test("the daemon byte reader: no redirects, a deadline, a streamed cap and the daemon's error text", async () => {
	const server = createServer((req, res) => {
		if (req.url === '/api/topics/udrzba/visuals/1/image') {
			res.writeHead(200, { 'Content-Type': 'image/png' })
			res.end(Buffer.from(PNG))
		} else if (req.url === '/api/topics/udrzba/visuals/2/image') {
			// No Content-Length: the cap is enforced while streaming.
			res.writeHead(200, { 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' })
			res.write(Buffer.alloc(64))
			res.end(Buffer.alloc(64))
		} else if (req.url === '/api/topics/udrzba/visuals/3/image') {
			res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '1000' })
			res.end(Buffer.alloc(1000))
		} else if (req.url === '/api/topics/udrzba/visuals/4/image') {
			res.writeHead(302, { Location: '/api/topics/udrzba/visuals/1/image' })
			res.end()
		} else if (req.url === '/api/topics/udrzba/visuals/5/image') {
			// Never answers: the deadline ends it.
		} else {
			res.writeHead(404, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ error: 'Image not found' }))
		}
	})
	await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
	try {
		const { port } = server.address() as AddressInfo
		const read = createDaemonBytesRequest(`http://127.0.0.1:${port}/`)
		const limits = { maxBytes: 100, timeoutMs: 2_000 }
		const ok = await read('/topics/udrzba/visuals/1/image', limits)
		assert.ok('bytes' in ok)
		assert.deepEqual(ok.bytes, PNG)
		assert.equal(ok.contentType, 'image/png')
		assert.deepEqual(await read('/topics/udrzba/visuals/2/image', limits), {
			error: 'The image is larger than Helm shows.',
			status: 413,
		})
		assert.equal(((await read('/topics/udrzba/visuals/3/image', limits)) as { status?: number }).status, 413)
		const redirected = await read('/topics/udrzba/visuals/4/image', limits)
		assert.ok('error' in redirected && redirected.status === undefined, 'a redirect is an error, not followed')
		assert.deepEqual(await read('/topics/udrzba/visuals/9/image', limits), { error: 'Image not found', status: 404 })
		const slow = await read('/topics/udrzba/visuals/5/image', { maxBytes: 100, timeoutMs: 200 })
		assert.ok('error' in slow && slow.status === undefined, 'a deadline is an error with no status')
		const down = await createDaemonBytesRequest('http://127.0.0.1:1')('/x', limits)
		assert.ok('error' in down && down.status === undefined)
	} finally {
		server.closeAllConnections()
		await new Promise(done => server.close(done))
	}
})
