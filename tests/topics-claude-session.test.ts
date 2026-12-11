// The second source of a waiting worktree's message: Claude Code's own session registry and transcript of
// the session running in that Okena terminal, matched by pid, start time and OKENA_TERMINAL_ID only.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claudeProjectDir } from '../src/provider-files/claude-transcripts.js'
import {
	type ProcessFacts,
	START_SLACK_MS,
	createClaudeTerminalReader,
	lastClaudeAssistantText,
	parseClaudeSessionFile,
	parseProcessTable,
	sessionsByTerminal,
} from '../src/topics/claude-session.js'

const SID = '41d601cc-1fd4-479d-9a03-3912d32c6056'
const TERM = '86f7c942-e331-4d7a-a5e1-78b7f189d5cb'
const STARTED = Date.parse('Fri Dec 11 16:21:26 2026')

test('parseClaudeSessionFile: an interactive session; anything else is none', () => {
	const doc = { pid: 4411, sessionId: SID, cwd: '/code/x', startedAt: STARTED + 700, kind: 'interactive', updatedAt: 5 }
	assert.deepEqual(parseClaudeSessionFile(JSON.stringify(doc)), {
		pid: 4411,
		sessionId: SID,
		cwd: '/code/x',
		startedAt: STARTED + 700,
		updatedAt: 5,
	})
	assert.equal(parseClaudeSessionFile(JSON.stringify({ ...doc, kind: 'print' })), null)
	assert.equal(parseClaudeSessionFile(JSON.stringify({ ...doc, sessionId: '../../etc/x' })), null)
	assert.equal(parseClaudeSessionFile(JSON.stringify({ ...doc, cwd: 'relative' })), null)
	assert.equal(parseClaudeSessionFile(JSON.stringify({ ...doc, pid: 1 })), null)
	assert.equal(parseClaudeSessionFile('{'), null)
})

test('parseProcessTable: start time in the C locale, the environment’s OKENA_TERMINAL_ID (the last one)', () => {
	const table = parseProcessTable(
		[
			`4411 Fri Dec 11 16:21:26 2026     claude --resume x OKENA_TERMINAL_ID=forged-in-args PATH=/bin OKENA_TERMINAL_ID=${TERM} HOME=/h`,
			' 5000 Fri Dec  1 09:00:00 2026     zsh PATH=/bin',
			'garbage',
		].join('\n'),
	)
	assert.deepEqual(table.get(4411), { startedAt: STARTED, terminal: TERM })
	assert.deepEqual(table.get(5000), { startedAt: Date.parse('Fri Dec 1 09:00:00 2026'), terminal: null })
	assert.equal(table.size, 2)
})

test('sessionsByTerminal: a reused pid (other start) or no terminal is no match; the latest of two wins', () => {
	const session = (pid: number, startedAt: number, updatedAt: number, sessionId = SID) => ({
		pid,
		sessionId,
		cwd: '/code/x',
		startedAt,
		updatedAt,
	})
	const processes = new Map<number, ProcessFacts>([
		[1, { startedAt: STARTED, terminal: TERM }],
		[2, { startedAt: STARTED, terminal: TERM }],
		[3, { startedAt: STARTED, terminal: 'other-terminal-1' }],
		[4, { startedAt: STARTED, terminal: null }],
	])
	const map = sessionsByTerminal(
		[
			session(1, STARTED + 500, 10, 'older-session-1'),
			session(2, STARTED + 900, 20),
			session(3, STARTED + START_SLACK_MS + 1000, 30, 'reused-pid-1'),
			session(4, STARTED, 40, 'no-terminal-1'),
		],
		processes,
	)
	assert.equal(map.get(TERM)?.sessionId, SID)
	assert.equal(map.has('other-terminal-1'), false)
	assert.equal(map.size, 1)
})

const assistant = (content: unknown, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content }, ...extra })

test('lastClaudeAssistantText: the last main-thread text; tool calls, subagents and meta skipped', () => {
	const lines = [
		JSON.stringify({ type: 'user', message: { content: 'go' } }),
		assistant([{ type: 'text', text: 'Mám „kus“ přepsat na „komponentu“?' }]),
		assistant([{ type: 'tool_use', name: 'Bash', input: {} }]),
		assistant([{ type: 'text', text: 'subagent says' }], { isSidechain: true }),
		assistant([{ type: 'text', text: '  ' }]),
		'{broken',
	]
	assert.equal(lastClaudeAssistantText(lines), 'Mám „kus“ přepsat na „komponentu“?')
	assert.equal(
		lastClaudeAssistantText([
			assistant([{ type: 'text', text: 'A' }, { type: 'tool_use' }, { type: 'text', text: 'B' }]),
		]),
		'A\n\nB',
	)
	assert.equal(lastClaudeAssistantText([assistant('plain')]), 'plain')
	assert.equal(lastClaudeAssistantText([JSON.stringify({ type: 'user', message: { content: 'x' } })]), null)
})

test('reader: registry + process + transcript give the message; unknown terminals and symlinks give none', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-claude-session-'))
	try {
		const cwd = '/code/crane-wt/feat-kontakt'
		mkdirSync(join(root, 'sessions'))
		mkdirSync(join(root, 'projects', claudeProjectDir(cwd)), { recursive: true })
		writeFileSync(
			join(root, 'sessions', '4411.json'),
			JSON.stringify({ pid: 4411, sessionId: SID, cwd, startedAt: STARTED + 700, kind: 'interactive' }),
		)
		// A session file named for another pid is not trusted.
		writeFileSync(
			join(root, 'sessions', '9999.json'),
			JSON.stringify({ pid: 4411, sessionId: 'aaaaaaaa-1111', cwd, startedAt: STARTED, kind: 'interactive' }),
		)
		writeFileSync(
			join(root, 'projects', claudeProjectDir(cwd), `${SID}.jsonl`),
			`${[assistant([{ type: 'text', text: 'Napiš A nebo B.' }])].join('\n')}\n`,
		)
		let psCalls = 0
		const reader = createClaudeTerminalReader({
			roots: [root],
			processes: async pids => {
				psCalls += 1
				assert.deepEqual(pids, [4411])
				return new Map([[4411, { startedAt: STARTED, terminal: TERM }]])
			},
		})
		assert.equal(await reader.lastMessage(TERM), 'Napiš A nebo B.')
		assert.equal(await reader.lastMessage('another-terminal'), null)
		// One registry/ps read serves the reads within its TTL.
		assert.equal(psCalls, 1)

		// A transcript that is a symlink is never followed.
		const other = mkdtempSync(join(tmpdir(), 'helm-claude-session-other-'))
		try {
			const target = join(other, 'x.jsonl')
			writeFileSync(target, `${assistant([{ type: 'text', text: 'secret' }])}\n`)
			const path = join(root, 'projects', claudeProjectDir(cwd), `${SID}.jsonl`)
			rmSync(path)
			symlinkSync(target, path)
			const fresh = createClaudeTerminalReader({
				roots: [root],
				processes: async () => new Map([[4411, { startedAt: STARTED, terminal: TERM }]]),
			})
			assert.equal(await fresh.lastMessage(TERM), null)
		} finally {
			rmSync(other, { recursive: true, force: true })
		}
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
