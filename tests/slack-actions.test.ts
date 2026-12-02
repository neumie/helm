import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { isAllowed, parseAllow, parseFlags } from '../src/cli/slack.js'
import {
	SlackActions,
	escapeSlackText,
	isSlackTs,
	normalizeEmojiName,
	parseSlackThreadTarget,
} from '../src/signals/slack-actions.js'
import type { SlackSession, SlackSessionStore } from '../src/slack/session.js'
import { SlackApiError, type SlackClient } from '../src/slack/web-api.js'

const session: SlackSession = {
	teamId: 'T1',
	token: 'xoxc',
	cookie: 'xoxd',
	name: 'Contember',
	domain: 'cntmbr',
	userId: 'UME',
}

function fakeStore(): SlackSessionStore {
	return {
		list: async () => ['T1'],
		get: async (id: string) => (id === 'T1' ? session : null),
		save: async () => undefined,
		remove: async () => undefined,
	} as unknown as SlackSessionStore
}

test('escapeSlackText escapes only & < >', () => {
	assert.equal(escapeSlackText('a & b < c > d'), 'a &amp; b &lt; c &gt; d')
})

test('parseSlackThreadTarget: DM and thread keys', () => {
	assert.deepEqual(parseSlackThreadTarget({ threadKey: 'slack:T1:D1' }), {
		teamId: 'T1',
		channel: 'D1',
		threadTs: undefined,
	})
	assert.deepEqual(parseSlackThreadTarget({ threadKey: 'slack:T1:C1:100.0' }), {
		teamId: 'T1',
		channel: 'C1',
		threadTs: '100.0',
	})
	assert.equal(parseSlackThreadTarget({ threadKey: 'github:x#1' }), null)
})

test('SlackActions.reply posts to the right channel/thread and escapes', async () => {
	const calls: { method: string; params: Record<string, unknown> }[] = []
	const client = {
		call: async (method: string, params: Record<string, unknown>) => {
			calls.push({ method, params })
			return { ok: true }
		},
	} as unknown as SlackClient
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	const res = await actions.reply({ threadKey: 'slack:T1:C1:100.0' }, 'hi <there>')
	assert.equal(res.ok, true)
	assert.equal(calls[0].method, 'chat.postMessage')
	assert.equal(calls[0].params.channel, 'C1')
	assert.equal(calls[0].params.thread_ts, '100.0')
	assert.equal(calls[0].params.text, 'hi &lt;there&gt;')
})

test('SlackActions.reply refuses a non-slack thread', async () => {
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => ({}) as unknown as SlackClient })
	assert.deepEqual(await actions.reply({ threadKey: 'github:x#1' }, 'hi'), { ok: false, error: 'not_a_slack_thread' })
})

// ---- send guard ----

test('parseAllow normalizes lines', () => {
	assert.deepEqual(parseAllow('  @Bob \n#General\n\nC123 '), ['@bob', '#general', 'c123'])
})

test('isAllowed matches id, @handle and #channel forms', () => {
	assert.equal(isAllowed({ user: 'UBOB' }, '@bob', ['@bob']), true)
	assert.equal(isAllowed({ channel: 'C1' }, '#general', ['general']), true)
	assert.equal(isAllowed({ user: 'UBOB' }, 'UBOB', ['ubob']), true)
	assert.equal(isAllowed({ user: 'UEVE' }, '@eve', ['@bob']), false)
})

test('CLI parseFlags: --to is parsed (regression: was treated as a positional target)', () => {
	const flags = parseFlags(['--to', 'U06PS1XG3UG', '--text', 'hi'])
	assert.equal(flags.to, 'U06PS1XG3UG')
	assert.equal(flags.text, 'hi')
	assert.deepEqual(flags.rest, [])
	// read keeps its positional target.
	assert.equal(parseFlags(['#general', '--limit', '5']).rest[0], '#general')
})

// ---- react ----

/** A fake client that records calls and answers `react` with `reactError` (a Slack ok:false code). */
function reactClient(reactError?: string) {
	const calls: { method: string; params: Record<string, unknown> }[] = []
	const client = {
		call: async (method: string, params: Record<string, unknown>) => {
			calls.push({ method, params })
			if (method === 'conversations.open') return { ok: true, channel: { id: 'DME' } }
			if (reactError) throw new SlackApiError(reactError, method)
			return { ok: true }
		},
	} as unknown as SlackClient
	return { calls, client }
}

test('normalizeEmojiName strips colons, lowercases and refuses non-names', () => {
	assert.equal(normalizeEmojiName('eyes'), 'eyes')
	assert.equal(normalizeEmojiName(':eyes:'), 'eyes')
	assert.equal(normalizeEmojiName(' :White_Check_Mark: '), 'white_check_mark')
	assert.equal(normalizeEmojiName('+1'), '+1')
	assert.equal(normalizeEmojiName('thumbsup::skin-tone-3'), 'thumbsup::skin-tone-3')
	assert.equal(normalizeEmojiName(':rocket'), 'rocket')
	for (const bad of ['', '::', 'two words', 'a,b', 'eyes::skin-tone-9', 'x\ny', '<@U1>', 'a'.repeat(101)])
		assert.equal(normalizeEmojiName(bad), null, bad)
})

test('isSlackTs accepts only a message ts', () => {
	assert.equal(isSlackTs('1712345678.123456'), true)
	for (const bad of ['', '1712345678', 'abc.def', '1.2.3', ' 1.2', '1712345678.123456&name=x'])
		assert.equal(isSlackTs(bad), false, bad)
})

test('SlackActions.react adds the reaction to the channel message', async () => {
	const { calls, client } = reactClient()
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	const res = await actions.react('T1', { channel: 'C1' }, '1712345678.123456', ':eyes:')
	assert.deepEqual(res, { ok: true, changed: true, channel: 'C1' })
	assert.deepEqual(calls, [
		{ method: 'reactions.add', params: { channel: 'C1', timestamp: '1712345678.123456', name: 'eyes' } },
	])
})

test('SlackActions.react --remove calls reactions.remove', async () => {
	const { calls, client } = reactClient()
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	const res = await actions.react(undefined, { channel: 'C1' }, '1.2', 'eyes', true)
	assert.equal(res.ok, true)
	assert.equal(calls[0].method, 'reactions.remove')
})

test('SlackActions.react: already_reacted / no_reaction are success without a change', async () => {
	const added = reactClient('already_reacted')
	const addActions = new SlackActions({ store: fakeStore(), clientFor: () => added.client })
	assert.deepEqual(await addActions.react('T1', { channel: 'C1' }, '1.2', 'eyes'), {
		ok: true,
		changed: false,
		channel: 'C1',
	})
	const removed = reactClient('no_reaction')
	const removeActions = new SlackActions({ store: fakeStore(), clientFor: () => removed.client })
	assert.deepEqual(await removeActions.react('T1', { channel: 'C1' }, '1.2', 'eyes', true), {
		ok: true,
		changed: false,
		channel: 'C1',
	})
	// The other method's idempotence code is a real failure (no_reaction on add is not "done").
	const odd = reactClient('no_reaction')
	const oddActions = new SlackActions({ store: fakeStore(), clientFor: () => odd.client })
	assert.deepEqual(await oddActions.react('T1', { channel: 'C1' }, '1.2', 'eyes'), {
		ok: false,
		error: 'no_reaction',
		channel: 'C1',
	})
})

test('SlackActions.react reports Slack errors by code', async () => {
	const { client } = reactClient('message_not_found')
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	assert.deepEqual(await actions.react('T1', { channel: 'C1' }, '1.2', 'eyes'), {
		ok: false,
		error: 'message_not_found',
		channel: 'C1',
	})
})

test('SlackActions.react opens the DM for a user target', async () => {
	const { calls, client } = reactClient()
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	const res = await actions.react('T1', { user: 'UME' }, '1.2', 'eyes')
	assert.deepEqual(res, { ok: true, changed: true, channel: 'DME' })
	assert.deepEqual(
		calls.map(c => c.method),
		['conversations.open', 'reactions.add'],
	)
	assert.equal(calls[1].params.channel, 'DME')
})

test('SlackActions.react refuses a bad name, ts or missing session before calling Slack', async () => {
	const { calls, client } = reactClient()
	const actions = new SlackActions({ store: fakeStore(), clientFor: () => client })
	assert.deepEqual(await actions.react('T1', { channel: 'C1' }, '1.2', 'two words'), {
		ok: false,
		error: 'invalid_name',
	})
	assert.deepEqual(await actions.react('T1', { channel: 'C1' }, 'nope', 'eyes'), { ok: false, error: 'invalid_ts' })
	assert.deepEqual(await actions.react('T9', { channel: 'C1' }, '1.2', 'eyes'), { ok: false, error: 'not_connected' })
	assert.deepEqual(await actions.react('T1', {}, '1.2', 'eyes'), { ok: false, error: 'no_target' })
	assert.equal(calls.length, 0)
})

test('CLI parseFlags: react flags', () => {
	const flags = parseFlags(['--to', 'C0B4QNLFVQS', '--ts', '1712345678.123456', '--emoji', ':eyes:', '--remove'])
	assert.equal(flags.to, 'C0B4QNLFVQS')
	assert.equal(flags.ts, '1712345678.123456')
	assert.equal(flags.emoji, ':eyes:')
	assert.equal(flags.remove, true)
	assert.equal(parseFlags([]).remove, false)
})

test('CLI react refuses bad arguments before touching Slack, the daemon or the Keychain', async () => {
	const run = promisify(execFile)
	const cli = resolve('src/cli/helm.ts')
	const tsx = import.meta.resolve('tsx')
	const react = async (...args: string[]) => {
		try {
			await run(process.execPath, ['--import', tsx, cli, 'slack', 'react', ...args], { timeout: 30000 })
			return { code: 0, stderr: '' }
		} catch (error) {
			const e = error as { code?: number; stderr?: string }
			return { code: e.code, stderr: e.stderr ?? '' }
		}
	}
	const cases: [string[], RegExp][] = [
		[['--to', 'C1', '--ts', '1.2'], /Give --emoji/],
		[['--to', 'C1', '--ts', '1.2', '--emoji', 'two words'], /Not an emoji name/],
		[['--to', 'C1', '--ts', 'latest', '--emoji', 'eyes'], /--ts must be a Slack message ts/],
		[['--to', 'C1', '--emoji', 'eyes'], /Give --ts/],
	]
	const results = await Promise.all(cases.map(([args]) => react(...args)))
	results.forEach((result, i) => {
		assert.equal(result.code, 1, cases[i][0].join(' '))
		assert.match(result.stderr, cases[i][1])
	})
})
