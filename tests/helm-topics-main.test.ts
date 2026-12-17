// Topics column, Electron main side (app/src/topics-main.ts): the daemon is read only while a window
// shows the column, pushes only on change, a foreign window or stale profile token is refused, an
// answer is checked before it reaches the daemon, a side-by-side Helm refuses it, and only GitHub pull
// request links open. The daemon is a fake.
import assert from 'node:assert/strict'
import test from 'node:test'
import topicsMainModule from '../app/src/topics-main.ts'
import { TOPIC_WRITE_UNCONFIRMED } from '../src/topics/write-rules.ts'

type TopicsMainModule = typeof import('../app/src/topics-main.ts')
type TopicsBridgeState = import('../app/src/shared.ts').TopicsBridgeState
type TopicsRequest = import('../app/src/topics-main.ts').TopicsRequest
const { TopicsMain, topicOpenableUrl, TOPICS_POLL_MS } = topicsMainModule as TopicsMainModule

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
