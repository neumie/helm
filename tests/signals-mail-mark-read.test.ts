import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildConfigDocument, parseConfigUpdate } from '../src/config-document.js'
import { configSchema } from '../src/config.js'
import { DB } from '../src/db/client.js'
import type { SignalMailMessageRef, SignalObservation, SignalThread } from '../src/signals/contract.js'
import type { SignalCommandRunner } from '../src/signals/github-source.js'
import { type MailMessageHead, mapMailThreads } from '../src/signals/mail-filter.js'
import {
	MAIL_MARK_READ_BUDGET_MS,
	MAIL_MARK_READ_SCRIPT,
	MAIL_MARK_READ_TIMEOUT_MS,
	type MailMarkReadOutput,
	type MailMarkReadResult,
	MailReadOnClose,
	closeMarksMailRead,
	mailMarkReadOsascriptArgs,
	markMailMessagesRead,
} from '../src/signals/mail-mark-read.js'
import { MAIL_PERMISSION_DETAIL } from '../src/signals/mail-source.js'
import { cleanMailMessageRefs } from '../src/signals/store.js'

const NOW = new Date('2026-01-15T10:00:00Z')

// ---------- the JXA script against a fake Mail ----------

interface FakeMessage {
	id: number
	messageId: string
	read: boolean
}

interface FakeBox {
	name: string
	messages: FakeMessage[]
}

interface FakeMailOptions {
	running?: boolean
	inboxes?: FakeBox[]
	/** On My Mac mailboxes. */
	local?: FakeBox[]
	accounts?: { name: string; mailboxes: FakeBox[] }[]
}

/**
 * Mail as the mark-read script sees it. Everything is read-only except a message's `readStatus`,
 * which accepts `true` only; every write is recorded. `whose` and index access to messages throw:
 * the script must find messages by Mail id.
 */
function fakeMail(options: FakeMailOptions) {
	const writes: string[] = []
	const lookups: string[] = []
	const frozen = <T extends object>(target: T): T =>
		new Proxy(target, {
			set(_t, property) {
				throw new Error(`write to ${String(property)}`)
			},
			defineProperty(_t, property) {
				throw new Error(`define ${String(property)}`)
			},
		})
	const message = (box: FakeBox, id: number) => {
		const found = box.messages.find(each => each.id === id)
		return new Proxy(
			{},
			{
				get(_t, property) {
					if (property === 'messageId')
						return () => {
							if (!found) throw new Error('Can’t get object.')
							return found.messageId
						}
					if (property === 'readStatus')
						return () => {
							if (!found) throw new Error('Can’t get object.')
							return found.read
						}
					return undefined
				},
				set(_t, property, value) {
					if (property !== 'readStatus' || value !== true || !found) {
						throw new Error(`write to ${String(property)} = ${String(value)}`)
					}
					writes.push(`${box.name}:${id}`)
					found.read = true
					return true
				},
				defineProperty(_t, property) {
					throw new Error(`define ${String(property)}`)
				},
			},
		)
	}
	const mailbox = (box: FakeBox) =>
		frozen({
			messages: new Proxy(
				{
					byId: (id: number) => {
						lookups.push(`${box.name}:${id}`)
						return message(box, id)
					},
					whose: () => {
						throw new Error('whose() costs seconds per mailbox')
					},
				},
				{
					get(t, property) {
						if (typeof property === 'string' && /^\d+$/.test(property)) throw new Error('index access')
						return t[property as 'byId']
					},
					set(_t, property) {
						throw new Error(`write to ${String(property)}`)
					},
				},
			),
		})
	const container = (boxes: FakeBox[]) =>
		frozen({
			mailboxes: new Proxy(
				{ name: () => boxes.map(box => box.name) },
				{
					get(t, property) {
						if (typeof property === 'string' && /^\d+$/.test(property)) return mailbox(boxes[Number(property)])
						return t[property as 'name']
					},
				},
			),
		})
	const inboxes = (options.inboxes ?? []).map(mailbox)
	const local = container(options.local ?? [])
	const accounts = (options.accounts ?? []).map(account => container(account.mailboxes))
	const mail = frozen({
		running: () => options.running ?? true,
		inbox: frozen({ mailboxes: () => inboxes }),
		mailboxes: local.mailboxes,
		accounts: () => accounts,
	})
	return { mail, writes, lookups }
}

function runScript(mail: unknown, messages: SignalMailMessageRef[], budgetMs = 0): MailMarkReadOutput {
	const run = new Function('Application', `${MAIL_MARK_READ_SCRIPT}\nreturn run`)((name: string) => {
		assert.equal(name, 'Mail')
		return mail
	}) as (argv: string[]) => string
	const argv = mailMarkReadOsascriptArgs({ messages, budgetMs })
	return JSON.parse(run([argv[argv.length - 1]])) as MailMarkReadOutput
}

const ref = (messageId: string, mailId: number | null, mailbox: string | null = null): SignalMailMessageRef => ({
	messageId,
	mailId,
	mailbox,
})

test('mark-read script sets read status on the inbox message with that Mail id and Message-ID, nothing else', () => {
	const work: FakeBox = {
		name: 'Work',
		messages: [
			{ id: 10, messageId: 'a@x', read: false },
			{ id: 11, messageId: 'b@x', read: true },
		],
	}
	const home: FakeBox = { name: 'Home', messages: [{ id: 20, messageId: 'c@x', read: false }] }
	const { mail, writes } = fakeMail({ inboxes: [work, home] })
	const output = runScript(mail, [
		ref('<A@X>', 10), // brackets and case do not matter
		ref('b@x', 11), // already read: not written
		ref('c@x', 20), // in the second inbox
		ref('d@x', 10), // Mail id 10 is another message: never touched
		ref('e@x', null), // no Mail id: not looked for
		ref('f@x', 99), // gone
	])
	assert.deepEqual(output, { running: true, marked: 2, already: 1, missing: 3, skipped: 0 })
	assert.deepEqual(writes, ['Work:10', 'Home:20'])
	assert.equal(work.messages[0].read, true)
	assert.equal(home.messages[0].read, true)
})

test('mark-read script finds mail read from a configured mailbox by its name, in every account', () => {
	const label: FakeBox = { name: 'Clientcare', messages: [{ id: 7, messageId: 'cc@x', read: false }] }
	const other: FakeBox = { name: 'Clientcare', messages: [{ id: 8, messageId: 'cc2@x', read: false }] }
	const inbox: FakeBox = { name: 'Inbox', messages: [{ id: 7, messageId: 'not-it@x', read: false }] }
	const { mail, writes } = fakeMail({
		inboxes: [inbox],
		local: [{ name: 'Archive', messages: [] }],
		accounts: [
			{ name: 'Gmail', mailboxes: [{ name: 'Sent', messages: [] }, label] },
			{ name: 'Work', mailboxes: [other] },
		],
	})
	const output = runScript(mail, [ref('cc@x', 7, 'clientcare'), ref('cc2@x', 8, 'Clientcare')])
	assert.deepEqual(output, { running: true, marked: 2, already: 0, missing: 0, skipped: 0 })
	assert.deepEqual(writes, ['Clientcare:7', 'Clientcare:8'])
	assert.equal(inbox.messages[0].read, false)
})

test('mark-read script never launches Mail and stops looking up past its budget', async () => {
	const stopped = fakeMail({ running: false, inboxes: [{ name: 'Inbox', messages: [] }] })
	assert.deepEqual(runScript(stopped.mail, [ref('a@x', 1)]), { running: false })
	assert.deepEqual(stopped.lookups, [])

	const box: FakeBox = { name: 'Inbox', messages: [{ id: 1, messageId: 'a@x', read: false }] }
	const slow = fakeMail({ inboxes: [box] })
	// A budget of 1 ms that has already run out by the time the first message is looked up.
	let clock = 0
	const tick = () => {
		clock += 10
		return clock
	}
	const output = new Function('Application', 'Date', `${MAIL_MARK_READ_SCRIPT}\nreturn run`)(() => slow.mail, {
		now: tick,
	})([JSON.stringify({ messages: [ref('a@x', 1)], budgetMs: 1 })])
	assert.deepEqual(JSON.parse(output), { running: true, marked: 0, already: 0, missing: 0, skipped: 1 })
	assert.deepEqual(slow.writes, [])
})

test('the script and its argument travel as separate argv elements, never interpolated', () => {
	const hostile = ref('x@y"); Application("Mail").delete(', 5, '\'); do shell script "rm -rf ~"')
	const argv = mailMarkReadOsascriptArgs({ messages: [hostile], budgetMs: 5 })
	assert.deepEqual(argv.slice(0, 5), ['-l', 'JavaScript', '-e', MAIL_MARK_READ_SCRIPT, '--'])
	assert.equal(argv.length, 6)
	assert.deepEqual(JSON.parse(argv[5]), { messages: [hostile], budgetMs: 5 })
	assert.ok(!MAIL_MARK_READ_SCRIPT.includes('x@y'))
	// The only state the script ever assigns is read status, to true.
	assert.deepEqual(MAIL_MARK_READ_SCRIPT.match(/\.\w+\s*=[^=]/g), ['.readStatus = '])
	assert.match(MAIL_MARK_READ_SCRIPT, /message\.readStatus = true;/)
	assert.doesNotMatch(MAIL_MARK_READ_SCRIPT, /\b(delete|move|send|reply|forward|activate|launch)\b/i)
})

// ---------- running osascript ----------

function fakeRunner(answer: () => Promise<{ stdout: string; stderr: string }>) {
	const calls: { file: string; args: string[]; timeout: number; killSignal?: string }[] = []
	const run: SignalCommandRunner = async (file, args, opts) => {
		calls.push({ file, args, timeout: opts.timeout, killSignal: opts.killSignal })
		return answer()
	}
	return { run, calls }
}

test('markMailMessagesRead runs one bounded osascript call and reads its counts', async () => {
	const { run, calls } = fakeRunner(async () => ({
		stdout: JSON.stringify({ running: true, marked: 1, already: 0, missing: 0, skipped: 0 }),
		stderr: '',
	}))
	const refs = Array.from({ length: 30 }, (_, i) => ref(`m${i}@x`, i))
	const result = await markMailMessagesRead(refs, run)
	assert.deepEqual(result, { ok: true, output: { running: true, marked: 1, already: 0, missing: 0, skipped: 0 } })
	assert.equal(calls.length, 1)
	assert.equal(calls[0].file, 'osascript')
	assert.equal(calls[0].timeout, MAIL_MARK_READ_TIMEOUT_MS)
	assert.equal(calls[0].killSignal, 'SIGKILL')
	const args = JSON.parse(calls[0].args[calls[0].args.length - 1])
	assert.equal(args.messages.length, 20)
	assert.equal(args.budgetMs, MAIL_MARK_READ_BUDGET_MS)
	assert.ok(MAIL_MARK_READ_BUDGET_MS <= MAIL_MARK_READ_TIMEOUT_MS - 15_000)
})

test('markMailMessagesRead reports failures instead of throwing', async () => {
	const denied = fakeRunner(async () => {
		throw Object.assign(new Error('failed'), {
			code: 1,
			stderr: 'execution error: Not authorized to send Apple events to Mail. (-1743)',
		})
	})
	assert.deepEqual(await markMailMessagesRead([ref('a@x', 1)], denied.run), {
		ok: false,
		detail: MAIL_PERMISSION_DETAIL,
	})
	const garbage = fakeRunner(async () => ({ stdout: 'nope', stderr: '' }))
	assert.deepEqual(await markMailMessagesRead([ref('a@x', 1)], garbage.run), {
		ok: false,
		detail: 'Mail returned an unreadable answer',
	})
	const stopped = fakeRunner(async () => ({ stdout: '{"running":false}', stderr: '' }))
	assert.deepEqual(await markMailMessagesRead([ref('a@x', 1)], stopped.run), { ok: true, output: { running: false } })
})

// ---------- who marks what ----------

function thread(patch: Partial<SignalThread> = {}): SignalThread {
	return { id: 1, source: 'mail', kind: 'mail', state: 'done', owner: 'jakub', ...patch } as SignalThread
}

test('closing marks mail read when Jakub closed it, or an agent closed a thread he handed over', () => {
	assert.equal(closeMarksMailRead(thread(), 'jakub'), true)
	assert.equal(closeMarksMailRead(thread({ kind: 'sentry' }), 'jakub'), true)
	assert.equal(closeMarksMailRead(thread({ owner: 'managed' }), 'agent'), true)
	assert.equal(
		closeMarksMailRead(thread({ owner: 'managed' }), 'agent', thread({ owner: 'managed', state: 'seen' })),
		true,
	)
	// Claiming Jakub's thread and closing it in the same request does not count as handed over.
	assert.equal(
		closeMarksMailRead(thread({ owner: 'managed' }), 'agent', thread({ owner: 'jakub', state: 'new' })),
		false,
	)
	// An agent closing Jakub's own mail leaves Mail alone: he may not have seen it.
	assert.equal(closeMarksMailRead(thread(), 'agent'), false)
	assert.equal(closeMarksMailRead(thread({ source: 'github', kind: 'review' }), 'jakub'), false)
	assert.equal(closeMarksMailRead(thread({ source: 'slack', kind: 'dm' }), 'jakub'), false)
	assert.equal(closeMarksMailRead(thread({ state: 'seen' }), 'jakub'), false)
})

const baseConfig = {
	provider: { type: 'contember', apiBaseUrl: 'https://example.test', projectSlug: 'helm', apiToken: 'test' },
	projects: [{ slug: 'helm', repoPath: '/repo' }],
}

function mailConfig(patch: Record<string, unknown> = {}) {
	return configSchema.parse({ ...baseConfig, signals: { mail: { enabled: true, ...patch } } })
}

test('config: signals.mail.markReadOnDone defaults on and has a Settings field', () => {
	const defaults = configSchema.parse(baseConfig)
	assert.equal(defaults.signals.mail.markReadOnDone, true)
	const saved = parseConfigUpdate({ ...baseConfig, signals: { mail: { markReadOnDone: false } } }, defaults)
	assert.ok(saved.success)
	assert.equal(saved.data.signals.mail.markReadOnDone, false)
	const section = buildConfigDocument(defaults, defaults).edit.sections.find(entry => entry.id === 'signals')
	const field = section?.controls.find(control => control.path.join('.') === 'signals.mail.markReadOnDone')
	assert.ok(field && field.type === 'field' && field.input === 'boolean')
})

test('MailReadOnClose queues one Mail job per close, one at a time, and never throws', async () => {
	let active = 0
	let maxActive = 0
	const ran: string[][] = []
	const settled: Array<[number, MailMarkReadResult | null]> = []
	const run: SignalCommandRunner = async (_file, args) => {
		active++
		maxActive = Math.max(maxActive, active)
		ran.push(JSON.parse(args[args.length - 1]).messages.map((each: SignalMailMessageRef) => each.messageId))
		await new Promise(resolve => setTimeout(resolve, 5))
		active--
		if (ran.length === 2) throw Object.assign(new Error('boom'), { stderr: 'Mail got wedged' })
		return { stdout: JSON.stringify({ running: true, marked: 1, already: 0, missing: 0, skipped: 0 }), stderr: '' }
	}
	const refs: Record<number, SignalMailMessageRef[]> = { 1: [ref('a@x', 1)], 2: [ref('b@x', 2)], 3: [] }
	const marker = new MailReadOnClose(mailConfig(), {
		messagesOf: id => refs[id] ?? [],
		stillClosed: () => true,
		run,
		onSettled: (id, result) => settled.push([id, result]),
	})
	marker.closed(thread({ id: 1 }), 'jakub')
	marker.closed(thread({ id: 2 }), 'jakub')
	marker.closed(thread({ id: 3 }), 'jakub') // no refs (not polled since the migration): nothing to do
	marker.closed(thread({ id: 1 }), 'agent') // an agent closing Jakub's thread: Mail left alone
	await marker.idle()
	assert.deepEqual(ran, [['a@x'], ['b@x']])
	assert.equal(maxActive, 1)
	assert.equal(settled.length, 2)
	assert.equal(settled[0][1]?.ok, true)
	assert.deepEqual(settled[1], [2, { ok: false, detail: 'Mail read failed: Mail got wedged' }])

	// A store that throws is logged, not passed on.
	const broken = new MailReadOnClose(mailConfig(), {
		stillClosed: () => true,
		messagesOf: () => {
			throw new Error('db closed')
		},
		run,
	})
	assert.doesNotThrow(() => broken.closed(thread(), 'jakub'))
})

test('MailReadOnClose does nothing with Mail off or markReadOnDone off', async () => {
	let runs = 0
	const run: SignalCommandRunner = async () => {
		runs++
		return { stdout: '{"running":false}', stderr: '' }
	}
	const messagesOf = () => [ref('a@x', 1)]
	for (const config of [mailConfig({ markReadOnDone: false }), mailConfig({ enabled: false })]) {
		const marker = new MailReadOnClose(config, { messagesOf, stillClosed: () => true, run })
		marker.closed(thread(), 'jakub')
		await marker.idle()
	}
	assert.equal(runs, 0)
	assert.equal(mailConfig().signals.mail.markReadOnDone, true)
})

// ---------- where the refs come from ----------

const head = (messageId: string, dateReceived: string, extra: Partial<MailMessageHead> = {}): MailMessageHead => ({
	messageId,
	mailId: Number(messageId.replace(/\D/g, '')) || null,
	subject: 'Plan',
	senderName: 'Petr',
	senderAddress: 'petr@northwind.cz',
	dateReceived,
	read: false,
	flagged: false,
	bulkReason: null,
	root: 'root@northwind.cz',
	...extra,
})

test('a mail thread carries where its messages are, newest first', () => {
	const [observation] = mapMailThreads([
		head('m1@x', '2026-01-14T08:00:00Z'),
		head('m3@x', '2026-01-14T10:00:00Z', { mailbox: 'Clientcare' }),
		head('m2@x', '2026-01-14T09:00:00Z', { mailId: undefined }),
	])
	assert.deepEqual(observation.mailMessages, [
		{ messageId: 'm3@x', mailId: 3, mailbox: 'Clientcare' },
		{ messageId: 'm2@x', mailId: null, mailbox: null },
		{ messageId: 'm1@x', mailId: 1, mailbox: null },
	])
})

test('stored refs are cleaned: odd Message-IDs dropped (never clipped), duplicates and extras dropped', () => {
	assert.deepEqual(
		cleanMailMessageRefs([
			{ messageId: ' <A@x> ', mailId: 4, mailbox: 'Inbox‮' },
			{ messageId: 'a@X', mailId: 5, mailbox: null },
			{ messageId: 'has space@x', mailId: 6 },
			{ messageId: `${'x'.repeat(999)}@x`, mailId: 7 },
			{ messageId: 'b@x', mailId: -1 },
			{ messageId: 'c@x', mailId: 1.5 },
			null,
			'text',
		]),
		[
			{ messageId: 'A@x', mailId: 4, mailbox: 'Inbox' },
			{ messageId: 'b@x', mailId: null, mailbox: null },
			{ messageId: 'c@x', mailId: null, mailbox: null },
		],
	)
	const many = Array.from({ length: 30 }, (_, i) => ({ messageId: `m${i}@x`, mailId: i, mailbox: null }))
	assert.equal(cleanMailMessageRefs(many).length, 20)
	assert.deepEqual(cleanMailMessageRefs('nope'), [])
})

function mailObservation(refs: SignalMailMessageRef[], activityKey = refs[0]?.messageId ?? 'k'): SignalObservation {
	return {
		threadKey: 'mail:abc',
		source: 'mail',
		kind: 'mail',
		reasons: ['mail'],
		ref: 'Northwind',
		fullRef: 'Petr <petr@northwind.cz>',
		title: 'Plan',
		head: 'Plan',
		actor: 'Petr',
		url: 'message://%3Cm1%40x%3E',
		repo: null,
		number: null,
		branch: null,
		activityKey,
		lastActivityAt: '2026-01-14T09:00:00.000Z',
		sender: 'petr@northwind.cz',
		senderAddress: 'petr@northwind.cz',
		mailMessages: refs,
	}
}

test('the store keeps a mail thread’s refs across polls, privately', () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-signals-mark-read-'))
	const db = new DB(join(root, 'helm.db'), () => 'work')
	try {
		const poll = (refs: SignalMailMessageRef[], at = NOW) =>
			db.signals.applyPoll(
				{ source: 'mail', observations: [mailObservation(refs, 'm1@x')], complete: true, goneReason: 'gone' },
				at,
			)
		// A seenAt a poller sends is never trusted: the store stamps the time it first stored the ref.
		poll([{ ...ref('m1@x', 1), seenAt: '2020-01-01T00:00:00.000Z' }])
		const id = db.signals.getByThreadKey('mail:abc')?.id ?? 0
		const first = NOW.toISOString()
		assert.deepEqual(db.signals.mailMessages(id), [{ ...ref('m1@x', 1), seenAt: first }])
		const before = db.signals.get(id)
		// A later poll that also reads m2 puts it first and keeps m1 (a truncated poll may miss it).
		const later = new Date(NOW.getTime() + 60_000)
		poll([ref('m2@x', 2, 'Clientcare'), ref('m1@x', 1)], later)
		poll([ref('m2@x', 2, 'Clientcare')], later)
		assert.deepEqual(db.signals.mailMessages(id), [
			{ ...ref('m2@x', 2, 'Clientcare'), seenAt: later.toISOString() },
			{ ...ref('m1@x', 1), seenAt: first },
		])
		// Bookkeeping only: nobody sees the thread change for it.
		assert.equal(db.signals.get(id)?.updatedAt, before?.updatedAt)
		// Never served.
		const served = db.signals.get(id) as unknown as Record<string, unknown>
		assert.ok(!('mailMessages' in served) && !('mail_messages' in served))
		assert.ok(!JSON.stringify(db.signals.list({}, NOW)).includes('m2@x'))
		// Other sources never have refs.
		db.signals.applyPoll(
			{
				source: 'github',
				observations: [
					{
						...mailObservation([ref('gh@x', 9)]),
						threadKey: 'github:a/b#1',
						source: 'github',
						kind: 'review',
						reasons: ['review'],
						url: 'https://github.com/a/b/pull/1',
					},
				],
				complete: true,
				goneReason: 'gone',
			},
			NOW,
		)
		const gh = db.signals.getByThreadKey('github:a/b#1')?.id ?? 0
		assert.deepEqual(db.signals.mailMessages(gh), [])
		assert.deepEqual(db.signals.mailMessages(9999), [])
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
})

test('MailReadOnClose skips a thread reopened before its job runs, and mail that only just arrived', async () => {
	const sent: string[][] = []
	const settled: Array<[number, MailMarkReadResult | null]> = []
	const run: SignalCommandRunner = async (_file, args) => {
		const messages = JSON.parse(args[args.length - 1]).messages as SignalMailMessageRef[]
		// Only the lookup fields reach the script.
		assert.ok(messages.every(each => Object.keys(each).sort().join() === 'mailId,mailbox,messageId'))
		sent.push(messages.map(each => each.messageId))
		return { stdout: JSON.stringify({ running: true, marked: 1, already: 0, missing: 0, skipped: 0 }), stderr: '' }
	}
	const open = new Set<number>()
	const seen = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
	const refs: Record<number, SignalMailMessageRef[]> = {
		1: [{ ...ref('new@x', 1), seenAt: seen(2_000) }, { ...ref('old@x', 2), seenAt: seen(60_000) }, ref('legacy@x', 3)],
		2: [{ ...ref('only-new@x', 4), seenAt: seen(1_000) }],
		3: [ref('reopened@x', 5)],
	}
	const marker = new MailReadOnClose(mailConfig(), {
		messagesOf: id => refs[id] ?? [],
		stillClosed: id => !open.has(id),
		run,
		now: () => NOW,
		onSettled: (id, result) => settled.push([id, result]),
	})
	marker.closed(thread({ id: 1 }), 'jakub')
	marker.closed(thread({ id: 2 }), 'jakub') // everything just arrived: no job at all
	marker.closed(thread({ id: 3 }), 'jakub')
	open.add(3) // Jakub pressed `t` before Mail got to it
	await marker.idle()
	assert.deepEqual(sent, [['old@x', 'legacy@x']])
	assert.deepEqual(
		settled.map(([id, result]) => [id, result === null]),
		[
			[1, false],
			[3, true],
		],
	)
})

test('mark-read script: a message gone between lookup and write is missing, the rest still marked', () => {
	const box: FakeBox = {
		name: 'Inbox',
		messages: [
			{ id: 1, messageId: 'a@x', read: false },
			{ id: 2, messageId: 'b@x', read: false },
		],
	}
	const { mail, writes } = fakeMail({ inboxes: [box] })
	const flaky = new Proxy(mail as object, {
		get(target, property) {
			const value = Reflect.get(target, property)
			if (property !== 'inbox') return value
			return {
				mailboxes: () =>
					(value as { mailboxes: () => { messages: { byId: (id: number) => unknown } }[] }).mailboxes().map(each => ({
						messages: {
							byId: (id: number) => {
								const message = each.messages.byId(id) as { messageId: () => string }
								if (id !== 1) return message
								return {
									messageId: () => message.messageId(),
									readStatus: () => {
										throw new Error('Can’t get object.')
									},
								}
							},
						},
					})),
			}
		},
	})
	assert.deepEqual(runScript(flaky, [ref('a@x', 1), ref('b@x', 2)]), {
		running: true,
		marked: 1,
		already: 0,
		missing: 1,
		skipped: 0,
	})
	assert.deepEqual(writes, ['Inbox:2'])
})

test('mark-read script stops when Mail quits midway and matches mailbox names whitespace-insensitively', () => {
	let calls = 0
	const box: FakeBox = { name: 'Client  care', messages: [{ id: 1, messageId: 'a@x', read: false }] }
	const quitting = fakeMail({
		inboxes: [{ name: 'Inbox', messages: [] }],
		accounts: [{ name: 'Gmail', mailboxes: [box] }],
	})
	const mail = new Proxy(quitting.mail as object, {
		get(target, property) {
			if (property === 'running') return () => ++calls <= 2
			return Reflect.get(target, property)
		},
	})
	// The first running() starts the script, the second admits ref one, the third finds Mail gone.
	assert.deepEqual(runScript(mail, [ref('a@x', 1, 'client care'), ref('b@x', 2)]), {
		running: true,
		marked: 1,
		already: 0,
		missing: 0,
		skipped: 1,
	})
	assert.deepEqual(quitting.writes, ['Client  care:1'])
})
