// A topic on "You: 1 worktree" says why (Jakub 2026-12-11): the waiting worktree's agent's last message
// from its Okena terminal, bounded Markdown, on the desktop and the phone.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import { remoteTopicDetailSchema } from '../src/remote/topics-protocol.js'
import {
	AGENT_MESSAGE_LIMITS,
	EMPTY_TOPIC_LIVE,
	type TopicDetail,
	type TopicWorktree,
	agentMessageExcerpt,
	toTopicSummary,
} from '../src/topics/contract.js'
import { type ObservedWorktree, TopicsObserver, lastAssistantText, waitsForJakub } from '../src/topics/observer.js'
import { projectRemoteTopicDetail, remoteOkenaUrl } from '../src/topics/remote-projection.js'

const T0 = new Date('2026-12-11T09:00:00.000Z')

function withDb(run: (db: DB) => Promise<void>) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-agent-message-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	return run(db).finally(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})
}

const TABLE = '| Varianta | Barva |\n| --- | --- |\n| A | nová |\n| B | warning |'
const ASK = '**Doporučuji B.** Napiš A, B nebo C.'

test('agentMessageExcerpt: a short message whole, controls and bidi dropped, nothing said = null', () => {
	assert.deepEqual(agentMessageExcerpt(`Hotovo.\n\n${TABLE}\n\n${ASK}`), {
		text: `Hotovo.\n\n${TABLE}\n\n${ASK}`,
		clipped: false,
	})
	assert.deepEqual(agentMessageExcerpt('a\u0007b‮c\r\nd\n\n\n\ne'), { text: 'abc\nd\n\ne', clipped: false })
	assert.equal(agentMessageExcerpt('  \n\t\n'), null)
})

test('agentMessageExcerpt: a long message keeps its end from a paragraph, a table whole', () => {
	const steps = Array.from({ length: 60 }, (_, i) => `Krok ${i + 1}: prošel jsem obrazovku a porovnal ji s náhledem.`)
	const message = agentMessageExcerpt(`${steps.join('\n')}\n\n${TABLE}\n\n${ASK}`)
	assert.ok(message)
	assert.equal(message.clipped, true)
	assert.ok(message.text.endsWith(ASK))
	assert.ok(message.text.startsWith('| Varianta'), message.text.slice(0, 80))
	assert.ok(message.text.length <= AGENT_MESSAGE_LIMITS.chars)
	assert.ok(message.text.split('\n').length <= AGENT_MESSAGE_LIMITS.lines)
})

test('agentMessageExcerpt: many short lines stop at the line bound', () => {
	const lines = Array.from({ length: 80 }, (_, i) => `- bod ${i + 1}`)
	const message = agentMessageExcerpt(lines.join('\n'))
	assert.ok(message?.clipped)
	assert.equal(message.text.split('\n').length, AGENT_MESSAGE_LIMITS.lines)
	assert.ok(message.text.endsWith('- bod 80'))
})

test('agentMessageExcerpt: a start inside a fenced code block reopens the fence', () => {
	const code = Array.from({ length: 40 }, (_, i) => `const x${i} = ${i}`)
	const message = agentMessageExcerpt(`Úvod.\n\n\`\`\`ts\n${code.join('\n')}\n\`\`\`\nHotovo?`)
	assert.ok(message?.clipped)
	assert.ok(message.text.startsWith('```ts\n'), message.text.slice(0, 40))
	assert.ok(message.text.endsWith('```\nHotovo?'))
	// A closed fence before the start reopens nothing.
	const closed = agentMessageExcerpt(`\`\`\`\nx\n\`\`\`\n${code.join('\n')}`)
	assert.ok(closed && !closed.text.startsWith('```'))
})

test('agentMessageExcerpt: one line longer than the bound keeps its end', () => {
	const word = 'slovo '
	const message = agentMessageExcerpt(`${word.repeat(600)}konec`)
	assert.ok(message?.clipped)
	assert.ok(message.text.length <= AGENT_MESSAGE_LIMITS.chars)
	assert.ok(message.text.startsWith('slovo'))
	assert.ok(message.text.endsWith('konec'))
})

test('lastAssistantText: the last assistant entry with text; odd shapes are none', () => {
	assert.equal(
		lastAssistantText({
			entries: [
				{ kind: 'user', text: 'go' },
				{ kind: 'assistant', uuid: 'a1', text: 'first' },
				{ kind: 'assistant', uuid: 'a2', text: 'Which one?' },
				{ kind: 'tool_use', name: 'Bash' },
				{ kind: 'assistant', uuid: 'a3', text: '   ' },
			],
		}),
		'Which one?',
	)
	assert.equal(lastAssistantText({ entries: [{ kind: 'user', text: 'go' }] }), null)
	assert.equal(lastAssistantText({ entries: 'no' }), null)
	assert.equal(lastAssistantText(null), null)
	assert.equal(lastAssistantText({ entries: [{ kind: 'assistant', text: 42 }] }), null)
})

test('waitsForJakub: a Human column with no agent working', () => {
	assert.equal(waitsForJakub({ column: 'Human', working: false }), true)
	assert.equal(waitsForJakub({ column: 'Human', working: true }), false)
	assert.equal(waitsForJakub({ column: 'Agent', working: false }), false)
	assert.equal(waitsForJakub({ column: null, working: false }), false)
})

function tree(patch: Partial<ObservedWorktree>): ObservedWorktree {
	return {
		key: 'default:/code/p6',
		name: 'P6',
		branch: 'proposal/p6-udrzba',
		repo: 'crane',
		column: 'Human',
		working: false,
		agent: '',
		profile: 'default',
		terminals: ['t1', 't2'],
		pullRequests: [],
		...patch,
	}
}

test('observer: a waiting worktree carries its agent message and terminal; others read nothing', async () => {
	await withDb(async db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.link('udrzba', { kind: 'branch', ref: '*' }, T0)
		const reads: string[] = []
		let said: Record<string, string | null> = { t1: null, t2: `Hotovo.\n\n${ASK}`, t9: 'agent text' }
		const worktrees = [
			tree({}),
			tree({ key: 'default:/code/p7', name: 'P7', branch: 'feat/p7', column: 'Agent', terminals: ['t9'] }),
			tree({ key: 'default:/code/p8', name: 'P8', branch: 'feat/p8', working: true, terminals: ['t9'] }),
		]
		const observer = new TopicsObserver(db, {
			worktrees: async () => worktrees,
			agentMessage: async (profile, id) => {
				reads.push(`${profile}:${id}`)
				return said[id] ?? null
			},
			now: () => T0,
		})
		await observer.tick()
		const live = observer.liveFor(topic).worktrees
		const p6 = live.find(w => w.name === 'P6') as TopicWorktree
		// The first terminal had no Claude message: the next one is tried.
		assert.deepEqual(reads, ['default:t1', 'default:t2'])
		assert.deepEqual(p6.message, { text: `Hotovo.\n\n${ASK}`, clipped: false })
		assert.deepEqual(p6.terminal, { profile: 'default', id: 't1' })
		// Not waiting for Jakub: no message field at all, still its terminal.
		const p7 = live.find(w => w.name === 'P7') as TopicWorktree
		assert.equal('message' in p7, false)
		assert.deepEqual(p7.terminal, { profile: 'default', id: 't9' })
		assert.equal('message' in (live.find(w => w.name === 'P8') as TopicWorktree), false)

		// Okena unreadable on the next tick: the last read stays.
		said = {}
		const failing = new TopicsObserver(db, {
			worktrees: async () => worktrees,
			agentMessage: async () => {
				throw new Error('Okena not running')
			},
			now: () => T0,
		})
		await failing.tick()
		// Never read: the page still says the agent waits (null), never omits it.
		assert.equal((failing.liveFor(topic).worktrees.find(w => w.name === 'P6') as TopicWorktree).message, null)
	})
})

test('observer: an unreadable tick keeps the last message; a worktree that stops waiting drops it', async () => {
	await withDb(async db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.link('udrzba', { kind: 'branch', ref: '*' }, T0)
		let fail = false
		let column = 'Human'
		const observer = new TopicsObserver(db, {
			worktrees: async () => [tree({ column })],
			agentMessage: async () => {
				if (fail) throw new Error('timeout')
				return 'Napiš A nebo B.'
			},
			now: () => T0,
		})
		const message = () => (observer.liveFor(topic).worktrees[0] as TopicWorktree).message
		await observer.tick()
		assert.deepEqual(message(), { text: 'Napiš A nebo B.', clipped: false })
		fail = true
		await observer.tick()
		assert.deepEqual(message(), { text: 'Napiš A nebo B.', clipped: false })
		column = 'Agent'
		await observer.tick()
		assert.equal(message(), undefined)
	})
})

test('observer: transcript reads per tick are bounded; worktrees of no topic are never read', async () => {
	await withDb(async db => {
		db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.link('udrzba', { kind: 'branch', ref: 'proposal/*' }, T0)
		let reads = 0
		const many = Array.from({ length: 20 }, (_, i) =>
			tree({ key: `default:/code/w${i}`, name: `W${i}`, branch: `proposal/w${i}`, terminals: [`t${i}`] }),
		)
		const observer = new TopicsObserver(db, {
			worktrees: async () => [...many, tree({ key: 'default:/x', branch: 'feat/unlinked', terminals: ['tx'] })],
			agentMessage: async () => {
				reads += 1
				return 'waiting'
			},
			now: () => T0,
		})
		await observer.tick()
		assert.equal(reads, 8)
		await observer.tick()
		// The next tick reads the ones not read yet first.
		assert.equal(reads, 16)
	})
})

function detailWith(worktrees: TopicWorktree[]): TopicDetail {
	const summary = toTopicSummary(
		{
			id: 1,
			slug: 'udrzba',
			title: 'Údržba',
			area: 'JVS',
			status: 'active',
			state: '',
			next: '',
			turnOverride: null,
			waitingOn: '',
			snoozedUntil: null,
			createdAt: T0.toISOString(),
			updatedAt: T0.toISOString(),
		},
		{ questionsForJakub: 0, questionsForOthers: 0, decisions: 0, links: 0 },
		{ ...EMPTY_TOPIC_LIVE, worktrees },
	)
	return { ...summary, questions: [], decisions: [], links: [], events: [] }
}

const WAITING: TopicWorktree = {
	name: 'P6',
	branch: 'proposal/p6',
	repo: 'crane',
	column: 'Human',
	columnTurn: 'jakub',
	working: false,
	terminal: { profile: 'default', id: 't1' },
	message: { text: `| A | B |\n| --- | --- |\n\n${ASK}‮`, clipped: true },
}

test('remote: a waiting worktree carries its message (no terminal id), the Okena address only then', () => {
	const projected = projectRemoteTopicDetail(
		detailWith([
			WAITING,
			{ ...WAITING, name: 'P7', column: 'Agent', columnTurn: 'agent', message: undefined },
			{ ...WAITING, name: 'P9', message: null },
		]),
		T0,
		{ okenaWebUrl: ' https://mac.tailnet.ts.net:8443/ ' },
	)
	assert.ok(projected)
	remoteTopicDetailSchema.parse(projected)
	const [p6, p7, p9] = projected.worktrees
	assert.deepEqual(p6?.message, { text: `| A | B |\n| --- | --- |\n\n${ASK}`, clipped: true })
	assert.equal(JSON.stringify(projected).includes('t1'), false)
	assert.equal(p7 && 'message' in p7, false)
	assert.equal(p9?.message, null)
	assert.equal(projected.okenaUrl, 'https://mac.tailnet.ts.net:8443/')
	// Nobody waits: no address on the page.
	const quiet = projectRemoteTopicDetail(detailWith([{ ...WAITING, working: true, message: undefined }]), T0, {
		okenaWebUrl: 'https://mac.tailnet.ts.net:8443/',
	})
	assert.equal(quiet?.okenaUrl, undefined)
})

test('remote: the Okena address must be credential-free http(s)', () => {
	assert.equal(remoteOkenaUrl('https://mac.tailnet.ts.net:8443/'), 'https://mac.tailnet.ts.net:8443/')
	assert.equal(remoteOkenaUrl(''), null)
	assert.equal(remoteOkenaUrl(undefined), null)
	assert.equal(remoteOkenaUrl('https://user:pw@mac.ts.net/'), null)
	assert.equal(remoteOkenaUrl('javascript:alert(1)'), null)
	assert.equal(remoteOkenaUrl('file:///etc/passwd'), null)
})

test('remote: at most six worktrees carry a message; the rest still say they wait', () => {
	const many = Array.from({ length: 9 }, (_, i) => ({ ...WAITING, name: `W${i}`, branch: `b${i}` }))
	const projected = projectRemoteTopicDetail(detailWith(many), T0)
	assert.ok(projected)
	remoteTopicDetailSchema.parse(projected)
	assert.equal(projected.worktrees.filter(w => w.message).length, 6)
	assert.equal(projected.worktrees.filter(w => w.message === null).length, 3)
})
