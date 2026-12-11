import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isAgentSessionEnv, scrubAgentSessionEnv, withoutAgentSessionEnv } from '../src/util/agent-session-env.ts'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

// What the Helm desktop inherited on 2026-12-11 after an agent restarted it from its Okena/Claude
// terminal (values shortened, the token replaced). A `claude` in a new Helm terminal ran as a child
// of that session: no /remote-control, no /rc.
const leaked = {
	ANTHROPIC_BASE_URL: 'http://127.0.0.1:55717/0888f49f/p/0ef0c81e',
	CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_01AahqhXPHYoVcegaWTpmpwL',
	CLAUDE_CODE_CHILD_NOTES_DIR: '/private/tmp/claude-501/x/started',
	CLAUDE_CODE_CHILD_SESSION: '1',
	CLAUDE_CODE_ENTRYPOINT: 'cli',
	CLAUDE_CODE_EXECPATH: '/Users/u/.local/share/claude/versions/2.1.345',
	CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc-socks/33990.sock',
	CLAUDE_CODE_MESSAGING_TOKEN: 'token',
	CLAUDE_CODE_SESSION_ATTENDED: '1',
	CLAUDE_CODE_SESSION_ID: 'aa60f4af-ebc6-4b8b-8964-d465d4e8115b',
	CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS: '0',
	CLAUDE_EFFORT: 'high',
	CLAUDE_PID: '33990',
	CLAUDECODE: '1',
	AI_AGENT: 'claude-code_2-1-345_agent',
	COREPACK_ENABLE_AUTO_PIN: '0',
	GIT_EDITOR: 'true',
	NoDefaultCurrentDirectoryInExePath: '1',
	OKENA_BIN: '/Users/u/okena/target/release/okena',
	OKENA_CLAUDE_REMOTE_CHANNEL: '0',
	OKENA_PROFILE: 'default',
	OKENA_TERMINAL_ID: '5f554c94-bcb8-4ec5-a217-41d3ce0c4805',
	OKENA_TTY: '/dev/ttys073',
	OKENA_TTY_FILE: '/tmp/okena-501/ttys/5f554c94',
	CODEX_THREAD_ID: 'thread',
}

// The user's own configuration and Helm's knobs, which must survive.
const kept = {
	HOME: '/Users/u',
	PATH: '/usr/bin:/bin',
	SHELL: '/bin/zsh',
	LANG: 'en_NZ.UTF-8',
	SSH_AUTH_SOCK: '/var/run/launchd/Listeners',
	CLAUDE_CONFIG_DIR: '/Users/u/.claude-work',
	CODEX_HOME: '/Users/u/.codex',
	ANTHROPIC_API_KEY: 'sk-user',
	ANTHROPIC_MODEL: 'claude-opus-5-5',
	GIT_EDITOR_USER: 'x',
	HELM_SOCKET_DIR: '/tmp/helm-test',
	HELM_CONFIG: '/Users/u/helm.config.json',
}

test('drops every variable the parent agent session handed Helm', () => {
	assert.deepEqual(withoutAgentSessionEnv({ ...leaked, ...kept }), kept)
	for (const [key, value] of Object.entries(leaked)) assert.ok(isAgentSessionEnv(key, value), key)
})

test('a new CLAUDE_CODE_* or OKENA_* variable is dropped without being listed', () => {
	assert.ok(isAgentSessionEnv('CLAUDE_CODE_SOMETHING_NEXT_RELEASE', '1'))
	assert.ok(isAgentSessionEnv('OKENA_NEW_THING', 'x'))
})

test("keeps the user's own configuration", () => {
	for (const [key, value] of Object.entries(kept)) assert.equal(isAgentSessionEnv(key, value), false, key)
	// Only Claude Code's non-interactive editor goes; an editor the user chose stays.
	assert.equal(isAgentSessionEnv('GIT_EDITOR', 'vim'), false)
	assert.equal(isAgentSessionEnv('GIT_EDITOR', 'true'), true)
	// Similar names that are not session identity.
	assert.equal(isAgentSessionEnv('CLAUDE_CODE', '1'), false)
	assert.equal(isAgentSessionEnv('MY_OKENA_TOOL', 'x'), false)
})

test('unset entries are dropped from the copy', () => {
	assert.deepEqual(withoutAgentSessionEnv({ A: undefined, B: 'b' }), { B: 'b' })
})

test('scrubs a live environment in place and names only what it removed', () => {
	const env: Record<string, string | undefined> = { ...leaked, ...kept }
	const removed = scrubAgentSessionEnv(env)
	assert.deepEqual(removed, Object.keys(leaked).sort())
	assert.deepEqual(env, kept)
	assert.deepEqual(scrubAgentSessionEnv(env), [])
})

test('every Helm process that spawns others uses the rule', () => {
	const main = read('app/src/main.ts')
	const shellEnv = main.slice(main.indexOf('function shellEnv()'), main.indexOf('const scheduledOpenAcks'))
	assert.match(shellEnv, /if \(isAgentSessionEnv\(key, value\)\) continue/)
	// Electron main scrubs its own environment before anything (dtach, okena, terminals) is spawned.
	const scrubAt = main.indexOf('scrubAgentSessionEnv(process.env)')
	assert.notEqual(scrubAt, -1)
	assert.ok(scrubAt < main.indexOf('app.whenReady()'))
	assert.ok(scrubAt < main.indexOf('function shellEnv()'))

	const daemon = read('src/index.ts')
	const daemonMain = daemon.slice(daemon.indexOf('async function main()'))
	assert.ok(daemonMain.indexOf('scrubAgentSessionEnv(process.env)') < daemonMain.indexOf('loadConfig()'))

	// `bun run start` from an agent terminal starts Remote and the desktop without that session's environment.
	const start = read('scripts/start.mjs')
	assert.match(start, /withoutAgentSessionEnv\(process\.env\)/)
	assert.match(start, /remote: \{[^}]*\benv \}/)
	assert.match(start, /desktop: \{[^}]*\benv \}/)
})
