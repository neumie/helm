import assert from 'node:assert/strict'
import test from 'node:test'
import {
	SIGNALS_DONE_MAX,
	SIGNALS_HEALTH_DETAIL_MAX,
	SIGNALS_LIST_BYTES,
	SIGNALS_OPEN_MAX,
	SIGNALS_PREVIEW_MAX,
	SIGNALS_THREAD_BYTES,
	SIGNALS_UNCONFIRMED_MS,
	remoteSignalListSchema,
	remoteSignalThreadResultSchema,
	remoteSignalThreadSchema,
} from '../src/remote/signals-protocol.js'
import { SIGNAL_LIMITS, type SignalSourceHealth, type SignalThread } from '../src/signals/contract.js'
import {
	REMOTE_LIST_ASK_BODY,
	projectRemoteSignalList,
	projectRemoteSignalThread,
	projectRemoteSignalThreadResult,
	remoteDoneToday,
	remoteHealthDetail,
	remotePhoneUrl,
	remoteReplyState,
} from '../src/signals/remote-projection.js'
import { SIGNAL_MUTED_REASON } from '../src/signals/store.js'

const NOW = new Date('2026-11-27T10:00:00.000Z')
const minutes = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString()
const TERMINAL = '0f8a3b2c-1d4e-4f5a-9b6c-7d8e9f0a1b2c'

let nextId = 1
function thread(patch: Partial<SignalThread> = {}): SignalThread {
	const id = patch.id ?? nextId++
	return {
		id,
		threadKey: `github:contember/okena#${id}`,
		source: 'github',
		kind: 'review',
		reasons: ['review'],
		ref: `okena#${id}`,
		fullRef: `contember/okena#${id}`,
		title: 'Dock: keep the pane height while stepping items',
		head: 'review requested · matej21',
		actor: 'matej21',
		url: `https://github.com/contember/okena/pull/${id}`,
		repo: 'contember/okena',
		number: id,
		branch: 'fix/pane-height',
		state: 'new',
		owner: 'jakub',
		snoozedUntil: null,
		lastActivityAt: minutes(5),
		active: true,
		closedReason: null,
		closedBy: null,
		note: null,
		noteAt: null,
		managedBy: null,
		routedAgent: null,
		routedHow: null,
		routedAt: null,
		body: null,
		links: [],
		choices: [],
		askTerminal: null,
		reply: null,
		replyAt: null,
		replyVia: null,
		replyClaimedAt: null,
		createdAt: minutes(60),
		updatedAt: minutes(5),
		...patch,
	}
}

function ask(patch: Partial<SignalThread> = {}): SignalThread {
	return thread({
		threadKey: `agent:d28-${patch.id ?? nextId}`,
		source: 'agent',
		kind: 'ask',
		reasons: ['ask'],
		ref: 'helm signals',
		fullRef: `helm signals → terminal ${TERMINAL}`,
		title: 'Which D28 variant should ship?',
		head: 'Which D28 variant should ship?',
		actor: 'helm signals',
		url: null,
		repo: null,
		number: null,
		branch: null,
		body: 'Pick one of the three phone layouts.\nStorybook: Proposals / D28 Remote signals.',
		links: ['https://storybook.example.test/?path=/story/proposals-d28--a'],
		choices: ['A · stránka', 'B · v seznamu', 'C · list + sheet'],
		askTerminal: TERMINAL,
		...patch,
	})
}

const health: SignalSourceHealth[] = [
	{ source: 'github', status: 'ok', detail: null, lastPollAt: minutes(1), lastOkAt: minutes(1) },
	{
		source: 'mail',
		status: 'error',
		detail: 'Mail answered\nslowly: x'.repeat(40),
		lastPollAt: minutes(1),
		lastOkAt: null,
	},
	{ source: 'slack', status: 'disabled', detail: null, lastPollAt: null, lastOkAt: null },
]

function list(open: SignalThread[], done: SignalThread[] = [], extra: { openTotal?: number } = {}) {
	return projectRemoteSignalList({ open, done, sources: health, filteredCount: 4, now: NOW, ...extra })
}

test('a GitHub thread keeps its heads and page; terminal/thread key/branch never leave the daemon', () => {
	const projected = projectRemoteSignalThread(thread({ id: 501 }), NOW.toISOString())
	remoteSignalThreadSchema.parse(projected)
	assert.equal(projected.url, 'https://github.com/contember/okena/pull/501')
	assert.equal(projected.preview, null)
	assert.equal(projected.body, null)
	assert.equal(projected.canReply, false)
	assert.equal(projected.replyState, 'none')
	const json = JSON.stringify(projected)
	for (const leaked of ['threadKey', 'fullRef', 'repo', 'branch', 'askTerminal', 'routedAgent', 'fix/pane-height'])
		assert.ok(!json.includes(leaked), `${leaked} must not be served`)
})

test('urls: only GitHub and Slack archive pages; mail message: links and anything else are dropped', () => {
	assert.equal(remotePhoneUrl('message://%3Cabc%40psyon.cz%3E'), null)
	assert.equal(
		remotePhoneUrl('https://contember.slack.com/archives/C01ABCD/p1732700000000100'),
		'https://contember.slack.com/archives/C01ABCD/p1732700000000100',
	)
	assert.equal(remotePhoneUrl('https://contember.slack.com/client/T1/C1'), null)
	assert.equal(remotePhoneUrl('https://evil.com\\.github.com/x'), null)
	assert.equal(remotePhoneUrl('https://github.com.evil.com/x'), null)
	assert.equal(remotePhoneUrl('https://user:pw@github.com/x'), null)
	assert.equal(remotePhoneUrl('https://github.com:8443/x'), null)
	assert.equal(remotePhoneUrl('http://github.com/x'), null)
	assert.equal(remotePhoneUrl('https://github.com/'), null)
	assert.equal(remotePhoneUrl(null), null)
	const mail = projectRemoteSignalThread(
		thread({ source: 'mail', kind: 'mail', url: 'message://%3Cabc%40psyon.cz%3E', ref: 'Psyon' }),
		NOW.toISOString(),
	)
	assert.equal(mail.url, null)
	const slack = projectRemoteSignalThread(
		thread({ source: 'slack', kind: 'dm', url: 'https://contember.slack.com/archives/D01/p1732700000000100' }),
		NOW.toISOString(),
	)
	assert.equal(slack.url, 'https://contember.slack.com/archives/D01/p1732700000000100')
})

test('an ask whose body opens with its title previews the line after it', () => {
	const title = '**Servisy před 2. 11.: jak je uzavřít?**'
	const projected = projectRemoteSignalThread(
		ask({ id: 612, title, head: title, body: `\n${title}\n\n16 otevřených servisů.` }),
		NOW.toISOString(),
	)
	assert.equal(projected.preview, '16 otevřených servisů.')
	const other = projectRemoteSignalThread(ask({ id: 613, title, head: title, body: `${title}!\nx` }), NOW.toISOString())
	assert.equal(other.preview, `${title}!`)
	// A bold first line under a plain title (or the other way round) is the title too.
	const plain = projectRemoteSignalThread(
		ask({ id: 614, title: 'Servisy?', head: 'Servisy?', body: '**Servisy?**\nDál.' }),
		NOW.toISOString(),
	)
	assert.equal(plain.preview, 'Dál.')
})

test('a long ask: the list carries its opening, the single read the whole Markdown body', () => {
	const rows = Array.from({ length: 40 }, (_, row) => `| ${row} | servis ${row} | **uzavřít** jako Nerealizováno |`)
	const body = [
		'**Návrh:**',
		'',
		'| | Servisy | Co udělat |',
		'|---|---|---|',
		...rows,
		'',
		'**Doporučení:** vše dle návrhu.',
	].join('\n')
	assert.ok(body.length > REMOTE_LIST_ASK_BODY && body.length <= SIGNAL_LIMITS.askBody)
	const listed = projectRemoteSignalThread(ask({ id: 615, body }), NOW.toISOString())
	assert.equal(listed.body?.length, REMOTE_LIST_ASK_BODY)
	const read = projectRemoteSignalThreadResult(ask({ id: 615, body }), NOW.toISOString())
	remoteSignalThreadSchema.parse(read)
	assert.equal(read.body, body)
	// The longest body there can be still reads whole within the single-thread byte cap.
	const longest = projectRemoteSignalThreadResult(
		ask({ id: 616, body: '語'.repeat(SIGNAL_LIMITS.askBody) }),
		NOW.toISOString(),
	)
	assert.equal(longest.body?.length, SIGNAL_LIMITS.askBody)
	assert.ok(Buffer.byteLength(JSON.stringify({ data: { thread: longest } })) <= SIGNALS_THREAD_BYTES)
})

test('an ask carries its body, links, choices and preview in the list; an answer only in the single read', () => {
	const projected = projectRemoteSignalThread(ask({ id: 610 }), NOW.toISOString())
	remoteSignalThreadSchema.parse(projected)
	assert.equal(projected.body, 'Pick one of the three phone layouts.\nStorybook: Proposals / D28 Remote signals.')
	assert.equal(projected.preview, 'Pick one of the three phone layouts.')
	assert.deepEqual(projected.choices, ['A · stránka', 'B · v seznamu', 'C · list + sheet'])
	assert.equal(projected.links.length, 1)
	assert.equal(projected.canReply, true)
	assert.ok(!JSON.stringify(projected).includes(TERMINAL))

	const answer = ask({
		id: 611,
		kind: 'answer',
		reasons: ['answer'],
		askTerminal: null,
		choices: [],
		body: `First line of the answer.\n${'More detail. '.repeat(300)}`,
	})
	const listed = projectRemoteSignalThread(answer, NOW.toISOString())
	assert.equal(listed.body, null)
	assert.equal(listed.preview, 'First line of the answer.')
	assert.equal(listed.canReply, false)
	assert.deepEqual(listed.choices, [])
	const single = projectRemoteSignalThreadResult(answer, NOW.toISOString())
	assert.ok(single.body?.startsWith('First line of the answer.\nMore detail.'))
	assert.ok((single.body?.length ?? 0) <= SIGNAL_LIMITS.answerBody)
	remoteSignalThreadResultSchema.parse({ thread: single })
})

test('every string is clipped to its schema bound; bidi and controls never reach the phone', () => {
	const long = (n: number) => `‮${'Ž'.repeat(n)}\u0007`
	const projected = projectRemoteSignalThread(
		ask({
			id: 620,
			ref: long(400),
			title: long(900),
			head: long(900),
			actor: long(400),
			note: long(900),
			managedBy: long(900),
			closedReason: long(400),
			body: `${'x'.repeat(5000)}\n${'y'.repeat(50)}`,
			reply: 'r'.repeat(5000),
			replyAt: minutes(1),
			choices: [long(300), long(300), 'same', 'same', 'a', 'b', 'c', 'd', 'e'],
			links: [
				'javascript:alert(1)',
				'https://ok.example.test/a',
				'https://evil.com\\.ok.example.test/',
				...Array(12).fill('https://ok.example.test/b'),
			],
		}),
		NOW.toISOString(),
	)
	remoteSignalThreadSchema.parse(projected)
	assert.equal(projected.ref.length, SIGNAL_LIMITS.ref)
	assert.ok(projected.ref.endsWith('…'))
	assert.ok(!projected.title.includes('‮') && !projected.title.includes('\u0007'))
	assert.equal(projected.title.length, SIGNAL_LIMITS.title)
	assert.ok((projected.closedReason?.length ?? 0) <= 120)
	// The list carries an ask body's opening only; the single read carries it whole (below).
	assert.equal(projected.body?.length, REMOTE_LIST_ASK_BODY)
	assert.ok((projected.preview?.length ?? 0) <= SIGNALS_PREVIEW_MAX)
	assert.equal(projected.reply?.length, SIGNAL_LIMITS.reply)
	assert.equal(projected.choices.length, SIGNAL_LIMITS.askChoices)
	assert.ok(projected.choices.every(choice => choice.length <= SIGNAL_LIMITS.askChoice))
	assert.equal(projected.links.length, SIGNAL_LIMITS.askLinks)
	assert.ok(!projected.links.includes('javascript:alert(1)'))
})

test('reply state matrix', () => {
	const replied = { reply: 'B', replyAt: minutes(3) }
	const cases: Array<[string, Partial<SignalThread>, ReturnType<typeof remoteReplyState>]> = [
		['no reply', {}, 'none'],
		['desktop reply, not delivered', { ...replied, replyVia: 'helm' }, 'saved'],
		['reply before replyVia existed', { ...replied, replyVia: undefined }, 'saved'],
		['phone reply waiting for the Mac', { ...replied, replyVia: 'remote' }, 'pending'],
		['phone reply, no terminal', { ...replied, replyVia: 'remote', askTerminal: null }, 'saved'],
		['phone reply claimed just now', { ...replied, replyVia: 'remote', replyClaimedAt: minutes(0.5) }, 'sending'],
		[
			'phone reply claimed 59 s ago',
			{ ...replied, replyVia: 'remote', replyClaimedAt: new Date(NOW.getTime() - 59_000).toISOString() },
			'sending',
		],
		[
			'phone reply claimed 60 s ago, never confirmed',
			{ ...replied, replyVia: 'remote', replyClaimedAt: new Date(NOW.getTime() - 60_000).toISOString() },
			'unconfirmed',
		],
		['phone reply claimed long ago', { ...replied, replyVia: 'remote', replyClaimedAt: minutes(2) }, 'unconfirmed'],
		[
			'phone reply, unreadable claim time',
			{ ...replied, replyVia: 'remote', replyClaimedAt: 'garbage' },
			'unconfirmed',
		],
		[
			'claimed, closed, never confirmed',
			{ ...replied, replyVia: 'remote', replyClaimedAt: minutes(2), state: 'done' },
			'unconfirmed',
		],
		[
			'claimed again after an older route',
			{ ...replied, replyVia: 'remote', replyClaimedAt: minutes(0.5), routedHow: 'replied', routedAt: minutes(10) },
			'sending',
		],
		['phone reply, ask closed unclaimed', { ...replied, replyVia: 'remote', state: 'done' }, 'saved'],
		[
			'typed in',
			{
				...replied,
				replyVia: 'remote',
				replyClaimedAt: minutes(2),
				routedHow: 'replied',
				routedAt: minutes(2),
				routedAgent: 'helm signals',
			},
			'replied',
		],
		[
			'routed before this reply',
			{ ...replied, replyVia: 'remote', routedHow: 'replied', routedAt: minutes(10) },
			'pending',
		],
		['routed sent, not replied', { ...replied, replyVia: 'helm', routedHow: 'sent', routedAt: minutes(1) }, 'saved'],
	]
	for (const [name, patch, expected] of cases) {
		const value = ask(patch)
		assert.equal(remoteReplyState(value, NOW), expected, name)
		const projected = projectRemoteSignalThread(value, NOW.toISOString())
		assert.equal(projected.replyState, expected, name)
		assert.equal(projected.replyAgent, expected === 'replied' ? 'helm signals' : null, name)
		remoteSignalThreadSchema.parse(projected)
	}
	assert.equal(remoteReplyState(thread({ reply: 'x', replyAt: minutes(1) }), NOW), 'none')
	// The same claim reads `sending`, then `unconfirmed` once the projection's clock passes the bound.
	const claimed = ask({ reply: 'B', replyAt: minutes(3), replyVia: 'remote', replyClaimedAt: NOW.toISOString() })
	assert.equal(remoteReplyState(claimed, new Date(NOW.getTime() + SIGNALS_UNCONFIRMED_MS - 1)), 'sending')
	assert.equal(remoteReplyState(claimed, new Date(NOW.getTime() + SIGNALS_UNCONFIRMED_MS)), 'unconfirmed')
})

test('the list: not-done newest first, then Done today heads (24 h, not muted), schema-valid', () => {
	const old = thread({ id: 701, lastActivityAt: minutes(300) })
	const fresh = thread({ id: 702, lastActivityAt: minutes(1) })
	const snoozed = thread({ id: 703, state: 'snoozed', snoozedUntil: minutes(-60), lastActivityAt: minutes(30) })
	const managed = thread({ id: 704, owner: 'managed', managedBy: 'dispatcher', lastActivityAt: minutes(20) })
	const doneAsk = ask({
		id: 705,
		state: 'done',
		closedBy: 'jakub',
		updatedAt: minutes(60),
		lastActivityAt: minutes(90),
	})
	const doneOld = thread({ id: 706, state: 'done', updatedAt: minutes(25 * 60) })
	const muted = thread({
		id: 707,
		source: 'mail',
		kind: 'mail',
		state: 'done',
		closedReason: SIGNAL_MUTED_REASON,
		updatedAt: minutes(10),
	})
	assert.equal(remoteDoneToday(doneAsk, NOW), true)
	assert.equal(remoteDoneToday(doneOld, NOW), false)
	assert.equal(remoteDoneToday(muted, NOW), false)
	const result = list([old, fresh, snoozed, managed, doneAsk], [doneAsk, doneOld, muted])
	remoteSignalListSchema.parse(result)
	assert.deepEqual(
		result.threads.map(row => row.id),
		[702, 704, 703, 701, 705],
	)
	const done = result.threads.find(row => row.id === 705)
	assert.equal(done?.body, null)
	assert.equal(done?.canReply, false)
	assert.equal(result.omitted, 0)
	assert.equal(result.filteredCount, 4)
	assert.equal(result.generatedAt, NOW.toISOString())
	assert.equal(result.sources.length, 3)
	const mail = result.sources.find(source => source.source === 'mail')
	assert.ok(mail?.detail && mail.detail.length <= SIGNALS_HEALTH_DETAIL_MAX && !mail.detail.includes('\n'))
	assert.equal(mail?.detail, 'Mail could not be read')
})

test('health detail: fixed words per status, never the daemon’s own stderr', () => {
	const leaky = (source: SignalSourceHealth['source'], status: SignalSourceHealth['status']): SignalSourceHealth => ({
		source,
		status,
		detail: 'gh failed: failed to read configuration: open /Users/jakub/.config/gh/hosts.yml: permission denied',
		lastPollAt: minutes(1),
		lastOkAt: minutes(30),
	})
	const result = projectRemoteSignalList({
		open: [],
		done: [],
		sources: [leaky('github', 'error'), leaky('mail', 'needs_permission'), leaky('slack', 'unavailable')],
		filteredCount: 0,
		now: NOW,
	})
	remoteSignalListSchema.parse(result)
	assert.deepEqual(
		result.sources.map(source => source.detail),
		['GitHub could not be read', 'Needs permission on the Mac', 'Slack is not available'],
	)
	assert.ok(!JSON.stringify(result).includes('/Users/'))
	assert.equal(remoteHealthDetail('github', 'ok'), null)
	assert.equal(remoteHealthDetail('mail', 'disabled'), 'Off')
	assert.equal(remoteHealthDetail('mail', 'unavailable'), 'Mail is not available')
	assert.equal(remoteHealthDetail('slack', 'error'), 'Slack could not be read')
	const ok = projectRemoteSignalList({
		open: [],
		done: [],
		sources: [leaky('github', 'ok')],
		filteredCount: 0,
		now: NOW,
	})
	assert.equal(ok.sources[0]?.detail, null)
})

test('caps: at most SIGNALS_OPEN_MAX open (rest counted in omitted) and SIGNALS_DONE_MAX done rows', () => {
	const open = Array.from({ length: 150 }, (_, index) =>
		thread({ id: 1000 + index, lastActivityAt: minutes(index + 1) }),
	)
	const done = Array.from({ length: 45 }, (_, index) =>
		thread({ id: 2000 + index, state: 'done', updatedAt: minutes(index + 1), lastActivityAt: minutes(index + 1) }),
	)
	const result = list(open, done, { openTotal: 180 })
	remoteSignalListSchema.parse(result)
	const served = result.threads.filter(row => row.state !== 'done')
	assert.equal(served.length, SIGNALS_OPEN_MAX)
	assert.equal(served[0]?.id, 1000)
	assert.equal(result.omitted, 180 - SIGNALS_OPEN_MAX)
	assert.equal(result.threads.filter(row => row.state === 'done').length, SIGNALS_DONE_MAX)
})

test('the list stays under the host byte cap even with fifty maximal asks; what does not fit is counted', () => {
	const heavyLink = (n: number) => `https://storybook.example.test/${'"q'.repeat(1000)}${n}`.slice(0, SIGNAL_LIMITS.url)
	const heavy = Array.from({ length: 50 }, (_, index) =>
		ask({
			id: 3000 + index,
			lastActivityAt: minutes(index + 1),
			title: '語'.repeat(SIGNAL_LIMITS.askTitle),
			body: '語'.repeat(SIGNAL_LIMITS.askBody),
			reply: '"'.repeat(SIGNAL_LIMITS.reply),
			replyAt: minutes(index),
			links: Array.from({ length: 8 }, (_, link) => heavyLink(link)),
			choices: Array.from({ length: 6 }, (_, choice) => `${choice}${'語'.repeat(79)}`),
		}),
	)
	const light = Array.from({ length: 20 }, (_, index) =>
		thread({ id: 4000 + index, lastActivityAt: minutes(100 + index) }),
	)
	const result = list([...heavy, ...light])
	remoteSignalListSchema.parse(result)
	const bytes = Buffer.byteLength(JSON.stringify({ data: result }), 'utf8')
	assert.ok(bytes <= SIGNALS_LIST_BYTES, `list is ${bytes} bytes`)
	assert.ok(result.omitted > 0)
	assert.equal(result.threads.length + result.omitted, 70)
	// Lighter, older rows still fit after the heavy ones stop fitting.
	assert.ok(result.threads.some(row => row.id >= 4000))
})

test('a maximal single thread fits the host thread cap (links dropped from the end first)', () => {
	const heavy = ask({
		id: 5000,
		kind: 'answer',
		reasons: ['answer'],
		askTerminal: null,
		choices: [],
		title: '語'.repeat(SIGNAL_LIMITS.title),
		head: '語'.repeat(SIGNAL_LIMITS.head),
		note: '語'.repeat(SIGNAL_LIMITS.note),
		managedBy: '語'.repeat(SIGNAL_LIMITS.agent),
		body: '語'.repeat(SIGNAL_LIMITS.answerBody),
		links: Array.from({ length: 8 }, (_, n) =>
			`https://ok.example.test/${'"'.repeat(2000)}${n}`.slice(0, SIGNAL_LIMITS.url),
		),
	})
	const projected = projectRemoteSignalThreadResult(heavy, NOW.toISOString())
	remoteSignalThreadResultSchema.parse({ thread: projected })
	const bytes = Buffer.byteLength(JSON.stringify({ data: { thread: projected } }), 'utf8')
	assert.ok(bytes <= SIGNALS_THREAD_BYTES, `thread is ${bytes} bytes`)
	assert.ok(projected.links.length < 8)
})

test("the phone never lists a Topic question's ask, open or done; omitted does not count it", () => {
	const topicOpen = ask({ threadKey: 'agent:topic:topics-vznik:q13', state: 'new', lastActivityAt: minutes(1) })
	const topicDone = ask({
		threadKey: 'agent:topic:udrzba:q2',
		state: 'done',
		updatedAt: minutes(5),
		lastActivityAt: minutes(5),
	})
	const plain = ask({ threadKey: 'agent:pick-layout', state: 'new', lastActivityAt: minutes(2) })
	const result = list([topicOpen, plain], [topicDone], { openTotal: 2 })
	assert.deepEqual(
		result.threads.map(row => row.id),
		[plain.id],
	)
	assert.equal(result.omitted, 0)
})
