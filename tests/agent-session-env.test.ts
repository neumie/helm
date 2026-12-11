import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
	agentSessionEnvFilter,
	launchedFromAgentSession,
	scrubAgentSessionEnv,
	withoutAgentSessionEnv,
} from '../src/util/agent-session-env.ts'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

// What the Helm desktop inherited on 2026-12-11 after an agent restarted it from its Okena/Claude
// terminal (values shortened, the token replaced). A `claude` in a new Helm terminal ran as a child
// of that session: no /remote-control, no /rc.
const leaked = {
	ANTHROPIC_BASE_URL: 'http://127.0.0.1:55717/0888f49f/p/0ef0c81e',
	BUN_OPTIONS: '--preload=/var/folders/q_/T/okena-default/claude-remote/preload.js',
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
}

// The user's own configuration and Helm's knobs, which must survive any launch.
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
	HELM_SOCKET_DIR: '/tmp/helm-test',
	HELM_CONFIG: '/Users/u/helm.config.json',
}

// Claude/Anthropic configuration a user may set through launchctl or an rc file. Kept unless an agent
// session launched the process (it then cannot be told apart from what that session set for its children).
const userClaudeConfig = {
	CLAUDE_CODE_USE_BEDROCK: '1',
	CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
	CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
	ANTHROPIC_BASE_URL: 'https://gateway.example.com',
	ANTHROPIC_AUTH_TOKEN: 'gateway-token',
	GIT_EDITOR: 'vim',
	BUN_OPTIONS: '--smol',
}

test('an agent-launched environment loses everything the parent session handed down', () => {
	assert.equal(launchedFromAgentSession(leaked), true)
	assert.deepEqual(withoutAgentSessionEnv({ ...leaked, ...kept }), kept)
})

test('a launch with no agent session keeps Claude and Anthropic configuration', () => {
	const env = { ...kept, ...userClaudeConfig }
	assert.equal(launchedFromAgentSession(env), false)
	assert.deepEqual(withoutAgentSessionEnv(env), env)
})

test("an agent's own marker is dropped and proves the launch", () => {
	for (const key of [
		'CLAUDECODE',
		'CLAUDE_CODE_SESSION_ID',
		'CLAUDE_CODE_BRIDGE_SESSION_ID',
		'AI_AGENT',
		'CODEX_THREAD_ID',
		'PI_CODING_AGENT',
		'PI_SUBAGENT_CHILD',
	]) {
		const env = { ...kept, ...userClaudeConfig, [key]: '1' }
		assert.equal(launchedFromAgentSession(env), true, key)
		assert.deepEqual(withoutAgentSessionEnv(env), { ...kept, GIT_EDITOR: 'vim', BUN_OPTIONS: '--smol' }, key)
	}
})

test("a plain Okena or Helm shell loses its terminal's identity but keeps Jakub's configuration", () => {
	const terminal = {
		OKENA_TERMINAL_ID: 'pane',
		OKENA_SOMETHING_NEW: 'x',
		HELM_CLAUDE_REMOTE_TOKEN: 'v1.p.t.mac',
		HELM_REMOTE_TERMINAL_ID: 'id',
		HELM_TERMINAL_AGENT_STATUS: '1',
	}
	const env = { ...kept, ...userClaudeConfig, ...terminal }
	assert.equal(launchedFromAgentSession(env), false)
	assert.deepEqual(withoutAgentSessionEnv(env), { ...kept, ...userClaudeConfig })
	// An agent pane's hooks preload is never user configuration.
	const preload = '--preload=/var/folders/T/okena-default/claude-remote/preload.js'
	assert.deepEqual(withoutAgentSessionEnv({ ...kept, BUN_OPTIONS: preload }), kept)
})

test('after an agent launch, new CLAUDE_CODE_* names and Pi/Codex child settings go too', () => {
	const drop = agentSessionEnvFilter({ CLAUDECODE: '1' })
	for (const key of [
		'CLAUDE_CODE_SOMETHING_NEXT_RELEASE',
		'CLAUDE_CODE_USE_BEDROCK',
		'PI_MODEL',
		'PI_PROVIDER',
		'CODEX_SANDBOX',
		'CODEX_NETWORK_PROXY_ACTIVE',
	])
		assert.equal(drop(key, '1'), true, key)
	// A chosen editor and an unrelated Bun option stay; similar names are not session identity.
	assert.equal(drop('GIT_EDITOR', 'vim'), false)
	assert.equal(drop('BUN_OPTIONS', '--smol'), false)
	assert.equal(drop('CLAUDE_CODE', '1'), false)
	assert.equal(drop('MY_OKENA_TOOL', 'x'), false)
	assert.equal(drop('PI_LENS_TS_IDLE_EVICT_MS', '300000'), false)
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
	const user: Record<string, string | undefined> = { ...kept, ...userClaudeConfig }
	assert.deepEqual(scrubAgentSessionEnv(user), [])
})

test('every Helm process that spawns others uses the rule', () => {
	const main = read('app/src/main.ts')
	const shellEnv = main.slice(main.indexOf('function shellEnv()'), main.indexOf('const scheduledOpenAcks'))
	assert.match(shellEnv, /agentSessionEnvFilter\(process\.env\)/)
	assert.match(shellEnv, /if \(agentSessionEnv\(key, value\)\) continue/)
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
