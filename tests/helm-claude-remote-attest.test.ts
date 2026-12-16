// Claude in Helm terminals: which claude may report (process-attest.ts), the hook entries
// Helm keeps in the user's Claude settings (user-hooks.ts), and the hub admitting hooks only
// from an attested claude and typing a reply only into one in the terminal's foreground.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import hubModule from '../app/src/claude-remote/hub.ts'
import attestModule from '../app/src/claude-remote/process-attest.ts'
import tokenModule from '../app/src/claude-remote/token.ts'
import userHooksModule from '../app/src/claude-remote/user-hooks.ts'

const {
	attestByTree,
	holdsForeground,
	inheritedBlocker,
	isClaudeCommand,
	parseProcessTable,
	psProcessReader,
	terminalShell,
} = attestModule as typeof import('../app/src/claude-remote/process-attest.ts')
const {
	claudeUserSettingsPath,
	ensureHelmClaudeHooks,
	HELM_HOOK_MARKER,
	helmHookCommand,
	helmHookEntries,
	withHelmHooks,
} = userHooksModule as typeof import('../app/src/claude-remote/user-hooks.ts')
const { HelmClaudeHub } = hubModule as typeof import('../app/src/claude-remote/hub.ts')
const { claudeHubTokens } = tokenModule as typeof import('../app/src/claude-remote/token.ts')
type TerminalRef = import('../app/src/claude-remote/hub-core.ts').TerminalRef

const SOCKET = '/tmp/helm-501/904e2aed.sock'
const START = 'Mon Dec 14 14:07:10 2026'
const row = (pid: number, ppid: number, pgid: number, tpgid: number, args: string, start = START) =>
	`${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${String(pgid).padStart(6)} ${String(tpgid).padStart(6)} ${start} ${args}`

/** The dispatcher's real tree (2026-12-16): dtach master 3084 → zsh 3085 → claude 6858 in front. */
const TABLE = [
	row(1, 0, 1, 0, '/sbin/launchd'),
	row(3084, 1, 3084, 0, `/opt/homebrew/bin/dtach -A ${SOCKET} -E -r winch /bin/zsh -l`),
	row(3085, 3084, 3085, 6858, '/bin/zsh -l'),
	row(6858, 3085, 6858, 6858, 'claude --resume'),
	row(87699, 500, 87699, 0, `/opt/homebrew/bin/dtach -A ${SOCKET} -E -r winch /bin/zsh -l`),
	row(7001, 6858, 7001, 6858, '/bin/zsh -c claude -p hi'),
	row(7002, 7001, 7001, 6858, 'claude -p hi'),
].join('\n')

// ---------------------------------------------------------------------------
// process-attest.ts
// ---------------------------------------------------------------------------

test('process table: rows parse with a collapsed lstart; junk lines are skipped', () => {
	const rows = parseProcessTable(`${TABLE}\nnot a row\n${row(9, 1, 9, 0, 'x', 'Tue Dec  1 09:00:00 2026')}`)
	assert.equal(rows.length, 8)
	assert.deepEqual(rows[3], {
		pid: 6858,
		ppid: 3085,
		pgid: 6858,
		tpgid: 6858,
		start: START,
		args: 'claude --resume',
	})
	assert.equal(rows.at(-1)?.start, 'Tue Dec 1 09:00:00 2026')
})

test('Claude Code by its command line: native binary, versioned path, npm shim; nothing else', () => {
	for (const args of [
		'claude',
		'claude --resume',
		'/Users/x/.local/bin/claude -c',
		'/Users/x/.local/share/claude/versions/2.1.350 --resume',
		'node /opt/homebrew/bin/claude',
		'/usr/local/bin/node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume',
	])
		assert.equal(isClaudeCommand(args), true, args)
	for (const args of ['/bin/zsh -l', 'vim claude', 'claude-wrapper', 'node script.js', 'python claude', '-zsh'])
		assert.equal(isClaudeCommand(args), false, args)
})

test('attestation by tree: a Claude Code the terminal shell started directly, nothing else', () => {
	const rows = parseProcessTable(TABLE)
	assert.equal(terminalShell(rows, SOCKET)?.pid, 3085, 'the master’s child, not the attach client')
	assert.deepEqual(attestByTree(rows, 6858, SOCKET), { ok: true, start: START })
	// A claude started by a tool of that claude: refused for its whole life.
	assert.deepEqual(attestByTree(rows, 7002, SOCKET), {
		ok: false,
		reason: 'not started by the terminal shell',
		start: START,
	})
	assert.deepEqual(attestByTree(rows, 4444, SOCKET), { ok: false, reason: 'not running' })
	assert.deepEqual(attestByTree(rows, 6858, '/tmp/helm-501/other.sock'), {
		ok: false,
		reason: 'terminal shell not found',
		start: START,
	})
	// The shell itself (a tool child forging the shell's pid, or `exec claude`): never, else a reply
	// could be typed into a bare shell prompt.
	assert.deepEqual(attestByTree(rows, 3085, SOCKET), {
		ok: false,
		reason: 'not started by the terminal shell',
		start: START,
	})
	// Another program the shell started (vim, a script): not Claude Code.
	const vim = parseProcessTable(`${TABLE}\n${row(6900, 3085, 6900, 6858, 'vim notes.md')}`)
	assert.deepEqual(attestByTree(vim, 6900, SOCKET), { ok: false, reason: 'not Claude Code', start: START })
	// Two shells under the socket's holders (a transfer race): unclear, refused uncached.
	const two = parseProcessTable(`${TABLE}\n${row(3090, 3084, 3090, 0, '/bin/bash')}`)
	assert.equal(attestByTree(two, 6858, SOCKET).ok, false)
})

test('inherited blockers: a parent Claude, a multiplexer or an Okena terminal', () => {
	assert.equal(inheritedBlocker('claude --resume HOME=/Users/x HELM_CLAUDE_REMOTE_TOKEN=v1.a'), null)
	assert.equal(inheritedBlocker('claude HOME=/x HELM_CLAUDE_REMOTE_TOKEN=t CLAUDECODE=1'), 'CLAUDECODE')
	assert.equal(inheritedBlocker('claude TMUX=/tmp/tmux-501/default,1,0'), 'TMUX')
	assert.equal(inheritedBlocker('claude STY=1.pts'), 'STY')
	assert.equal(inheritedBlocker('claude ZELLIJ=0'), 'ZELLIJ')
	assert.equal(inheritedBlocker('claude OKENA_TERMINAL_ID=abc'), 'OKENA_TERMINAL_ID')
	assert.equal(inheritedBlocker('claude HELM_CLAUDE_REMOTE_TOKEN=t MY_CLAUDECODE=1 XTMUX=1'), null, 'whole names only')
	// `ps` showing no environment (some processes): nothing checkable, refused.
	assert.equal(inheritedBlocker('/bin/sleep 5'), 'no visible HELM_CLAUDE_REMOTE_TOKEN')
})

test('foreground: the shell’s terminal process group must be this claude’s (Ctrl-Z, a program in front)', () => {
	const rows = parseProcessTable(TABLE)
	assert.equal(holdsForeground(rows, 6858, START, SOCKET), true)
	assert.equal(holdsForeground(rows, 6858, 'Tue Dec 15 10:00:00 2026', SOCKET), false, 'pid reused')
	const suspended = parseProcessTable(
		TABLE.replace(row(3085, 3084, 3085, 6858, '/bin/zsh -l'), row(3085, 3084, 3085, 3085, '/bin/zsh -l')),
	)
	assert.equal(holdsForeground(suspended, 6858, START, SOCKET), false, 'Ctrl-Z: the shell is in front')
	assert.equal(holdsForeground(rows, 4444, START, SOCKET), false)
})

test(
	'the real ps reader reads this process (pid, start, environment)',
	{ skip: process.platform !== 'darwin' },
	async () => {
		const rows = parseProcessTable(await psProcessReader.table())
		const self = rows.find(entry => entry.pid === process.pid)
		assert.ok(self, 'this test runner is in the table')
		assert.equal(self.ppid, process.ppid)
		assert.match(self.start, /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/)
		// A non-platform binary: macOS `ps -E` shows no environment for some system binaries (/bin/sleep).
		const child = execFile(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
			env: { PATH: '/bin', HCR_PROBE: 'yes', CLAUDECODE: '1' },
		})
		try {
			await new Promise(resolve => setTimeout(resolve, 100))
			const environment = await psProcessReader.environment(child.pid ?? 0)
			assert.match(environment, /HCR_PROBE=yes/)
			assert.equal(inheritedBlocker(environment), 'CLAUDECODE')
		} finally {
			child.kill()
		}
	},
)

// ---------------------------------------------------------------------------
// user-hooks.ts
// ---------------------------------------------------------------------------

test('hook entries: gated on the Helm variables, permission waits a day, the rest async', () => {
	assert.equal(
		helmHookCommand('event'),
		'[ -n "$HELM_CLAUDE_REMOTE_TOKEN" ] && [ -f "$HELM_CLAUDE_REMOTE_HOOK" ] && exec "$HELM_CLAUDE_REMOTE_NODE" "$HELM_CLAUDE_REMOTE_HOOK" event; exit 0',
	)
	const entries = helmHookEntries()
	assert.deepEqual(Object.keys(entries).sort(), [
		'PermissionRequest',
		'PostToolUse',
		'PostToolUseFailure',
		'PreToolUse',
		'SessionEnd',
		'SessionStart',
		'Stop',
		'StopFailure',
		'SubagentStart',
		'SubagentStop',
		'UserPromptSubmit',
	])
	assert.deepEqual(entries.PermissionRequest, [
		{ matcher: '*', hooks: [{ type: 'command', command: helmHookCommand('permission'), timeout: 86400 }] },
	])
	assert.deepEqual(entries.Stop, [
		{ hooks: [{ type: 'command', command: helmHookCommand('event'), async: true, timeout: 10 }] },
	])
	assert.equal(entries.PreToolUse?.[0]?.matcher, '*')
})

test('the gated command does nothing outside a Helm terminal and runs the hook client inside one', async () => {
	const dir = mkdtempSync('/tmp/hcr-gate-')
	try {
		const hook = join(dir, 'hook.cjs')
		writeFileSync(hook, "process.stdout.write('ran ' + process.argv[2])\n")
		const runIt = (env: Record<string, string>) =>
			new Promise<{ code: number; out: string }>(resolve =>
				execFile(
					'/bin/sh',
					['-c', helmHookCommand('event')],
					{ env: { PATH: '/bin:/usr/bin', ...env } },
					(error, stdout) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, out: stdout }),
				),
			)
		assert.deepEqual(await runIt({}), { code: 0, out: '' })
		assert.deepEqual(await runIt({ HELM_CLAUDE_REMOTE_TOKEN: 't', HELM_CLAUDE_REMOTE_HOOK: join(dir, 'gone.cjs') }), {
			code: 0,
			out: '',
		})
		assert.deepEqual(
			await runIt({
				HELM_CLAUDE_REMOTE_TOKEN: 't',
				HELM_CLAUDE_REMOTE_HOOK: hook,
				HELM_CLAUDE_REMOTE_NODE: process.execPath,
			}),
			{ code: 0, out: 'ran event' },
		)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('merge: the user’s hooks and keys stay, older Helm entries are replaced, a second pass changes nothing', () => {
	const user = {
		model: 'opus',
		hooks: {
			Stop: [{ hooks: [{ type: 'command', command: 'afplay Tink.aiff' }] }],
			Notification: [{ hooks: [{ type: 'command', command: 'notify' }] }],
			PreToolUse: [
				{
					matcher: '*',
					hooks: [
						{ type: 'command', command: 'mine' },
						{ type: 'command', command: `old ${HELM_HOOK_MARKER} event` },
					],
				},
			],
			SubagentStop: [{ hooks: [{ type: 'command', command: `older ${HELM_HOOK_MARKER}` }] }],
		},
		statusLine: { type: 'command' },
	}
	const merged = withHelmHooks(user)
	assert.ok(merged.ok)
	assert.equal(merged.changed, true)
	const hooks = merged.settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>
	assert.deepEqual(Object.keys(merged.settings), ['model', 'hooks', 'statusLine'])
	assert.equal(hooks.Stop?.[0]?.hooks[0]?.command, 'afplay Tink.aiff')
	assert.equal(hooks.Stop?.length, 2)
	assert.deepEqual(hooks.Notification, user.hooks.Notification)
	assert.deepEqual(
		hooks.PreToolUse?.map(entry => entry.hooks.map(hook => hook.command)),
		[['mine'], [helmHookCommand('event')]],
	)
	assert.deepEqual(hooks.SubagentStop, helmHookEntries().SubagentStop)
	const again = withHelmHooks(merged.settings)
	assert.ok(again.ok)
	assert.equal(again.changed, false)
	assert.deepEqual(withHelmHooks([1]), { ok: false, reason: 'the settings file is not a JSON object' })
	assert.equal(withHelmHooks({ hooks: [] }).ok, false)
	assert.equal(withHelmHooks({ hooks: { Stop: 'x' } }).ok, false)
})

test('the settings file: created when missing, written only when it differs, symlink target kept, broken JSON left alone', () => {
	const dir = mkdtempSync('/tmp/hcr-uh-')
	try {
		assert.equal(claudeUserSettingsPath({ CLAUDE_CONFIG_DIR: dir }), join(dir, 'settings.json'))
		assert.match(claudeUserSettingsPath({}), /\/\.claude\/settings\.json$/)

		const fresh = join(dir, 'fresh', 'settings.json')
		mkdirSync(join(dir, 'fresh'))
		assert.equal(ensureHelmClaudeHooks(fresh), null)
		assert.deepEqual(JSON.parse(readFileSync(fresh, 'utf8')).hooks, helmHookEntries())
		const before = statSync(fresh).mtimeMs
		const inode = statSync(fresh).ino
		assert.equal(ensureHelmClaudeHooks(fresh), null)
		assert.equal(statSync(fresh).ino, inode, 'unchanged: not rewritten')
		assert.equal(statSync(fresh).mtimeMs, before)

		const real = join(dir, 'dotfiles.json')
		writeFileSync(real, JSON.stringify({ theme: 'dark' }), { mode: 0o600 })
		const link = join(dir, 'link.json')
		symlinkSync(real, link)
		assert.equal(ensureHelmClaudeHooks(link), null)
		assert.equal(lstatSync(link).isSymbolicLink(), true, 'the link stays a link')
		assert.equal(JSON.parse(readFileSync(real, 'utf8')).theme, 'dark')
		assert.equal(statSync(real).mode & 0o777, 0o600)

		const broken = join(dir, 'broken.json')
		writeFileSync(broken, '{ "a": ')
		assert.match(ensureHelmClaudeHooks(broken) ?? '', /not valid JSON/)
		assert.equal(readFileSync(broken, 'utf8'), '{ "a": ')

		// Another program mid-write (truncated, not yet written): never taken for `{}`.
		const empty = join(dir, 'empty.json')
		writeFileSync(empty, '  \n')
		assert.match(ensureHelmClaudeHooks(empty) ?? '', /is empty/)
		assert.equal(readFileSync(empty, 'utf8'), '  \n')
		// Made read-only by the user: respected.
		const locked = join(dir, 'locked.json')
		writeFileSync(locked, '{}', { mode: 0o444 })
		assert.match(ensureHelmClaudeHooks(locked) ?? '', /read-only/)
		assert.equal(readFileSync(locked, 'utf8'), '{}')
		// A dotfiles link whose target is gone stays a link (never replaced by a regular file).
		const dangling = join(dir, 'dangling.json')
		symlinkSync(join(dir, 'not-there.json'), dangling)
		assert.match(ensureHelmClaudeHooks(dangling) ?? '', /symlink to a missing file/)
		assert.equal(lstatSync(dangling).isSymbolicLink(), true)
		assert.deepEqual(
			readdirSync(dir).filter(name => name.includes('.helm-')),
			[],
			'no temp files left',
		)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------------------
// The hub: admission and the foreground check
// ---------------------------------------------------------------------------

const REF: TerminalRef = { profileId: 'work', terminalId: '904e2aed' }

async function attestHub(claudeEnvironment = 'claude --resume HOME=/Users/x HELM_CLAUDE_REMOTE_TOKEN=v1.x') {
	const dir = mkdtempSync('/tmp/hcr-att-')
	const tokens = claudeHubTokens(Buffer.alloc(32, 4))
	let table = TABLE
	const environments = new Map<number, string>([
		[6858, claudeEnvironment],
		[7002, 'claude -p hi CLAUDECODE=1'],
	])
	let tableReads = 0
	const typed: string[][] = []
	const logs: string[] = []
	const hub = new HelmClaudeHub({
		socketPath: join(dir, 'hub.sock'),
		tokens,
		activeProfileId: () => 'work',
		deliver: async (_ref, chunks) => {
			typed.push(chunks)
			return 'pty'
		},
		now: () => Date.now(),
		log: line => logs.push(line),
		terminalSocket: ref => (ref.terminalId === REF.terminalId ? SOCKET : null),
		processes: {
			table: async () => {
				tableReads += 1
				return table
			},
			environment: async pid => {
				const env = environments.get(pid)
				if (env === undefined) throw new Error('no such process')
				return env
			},
		},
		livenessMs: 0,
	})
	assert.equal(await hub.start(), true)
	const token = tokens.mint(REF)
	const send = (line: Record<string, unknown>, wait = false) =>
		new Promise<string>((resolve, reject) => {
			const conn = createConnection(hub.socketPath)
			let data = ''
			conn.setEncoding('utf8')
			conn.on('connect', () => conn.write(`${JSON.stringify(line)}\n`))
			conn.on('data', chunk => {
				data += chunk
			})
			conn.on('error', reject)
			conn.on('close', () => resolve(data))
			if (!wait) setTimeout(() => conn.end(), 30)
		})
	/** `entry` null = a hook client that sends none (older builds). */
	const event = async (pid: number, input: Record<string, unknown>, entry: string | null = 'cli') => {
		await send({ v: 1, t: 'event', token, pid, ...(entry === null ? {} : { entry }), at: Date.now(), input })
		await new Promise(resolve => setTimeout(resolve, 20))
	}
	const listed = () => (hub.core.stateJson('work') as { claude_sessions: string[] }).claude_sessions
	return {
		hub,
		send,
		event,
		listed,
		token,
		typed,
		logs,
		setTable: (next: string) => {
			table = next
		},
		get tableReads() {
			return tableReads
		},
		done: () => {
			hub.stop()
			rmSync(dir, { recursive: true, force: true })
		},
	}
}

const ev = (name: string, extra: Record<string, unknown> = {}) => ({
	hook_event_name: name,
	session_id: 'sess-d',
	...extra,
})

test('hub: hooks of the terminal’s own claude are admitted; a nested claude, `-p` or another terminal’s never', async () => {
	const h = await attestHub()
	try {
		await h.event(7002, ev('SessionStart', { session_id: 'nested' }))
		await h.event(6858, ev('SessionStart'), 'sdk-cli')
		await h.event(6858, ev('SessionStart'), null)
		assert.deepEqual(h.listed(), [], 'no session from a refused process or entry point')
		assert.ok(h.logs.some(line => line.includes('claude 7002') && line.includes('not started by the terminal shell')))
		// A permission request of a refused process is left to its terminal at once.
		const refused = await h.send(
			{
				v: 1,
				t: 'permission',
				token: h.token,
				pid: 7002,
				entry: 'cli',
				at: Date.now(),
				input: ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }),
			},
			true,
		)
		assert.deepEqual(JSON.parse(refused), { output: {} })

		await h.event(6858, ev('SessionStart', { source: 'resume' }))
		assert.deepEqual(h.listed(), ['904e2aed'])
		assert.equal(h.hub.core.isAttested(REF, 6858), true)
		const reads = h.tableReads
		await h.event(6858, ev('UserPromptSubmit', { prompt_id: 'p1', prompt: 'go' }))
		assert.equal(h.tableReads, reads, 'an attested process is not read again per hook')
		assert.equal((h.hub.core.session(REF) as { busy?: boolean }).busy, true)
	} finally {
		h.done()
	}
})

test('hub: a claude whose environment says it is nested (CLAUDECODE) is refused even as the shell’s child', async () => {
	const h = await attestHub('claude HOME=/x HELM_CLAUDE_REMOTE_TOKEN=v1.x CLAUDECODE=1')
	try {
		await h.event(6858, ev('SessionStart'))
		assert.deepEqual(h.listed(), [])
		assert.ok(h.logs.some(line => line.includes('environment: CLAUDECODE')))
	} finally {
		h.done()
	}
})

test('hub: a reply is typed only while that claude holds the foreground; Ctrl-Z refuses it with 409', async () => {
	const h = await attestHub()
	try {
		await h.event(6858, ev('SessionStart', { source: 'resume' }))
		await h.event(6858, ev('UserPromptSubmit', { prompt_id: 'p1', prompt: 'go' }))
		await h.event(6858, ev('Stop', { prompt_id: 'p1', last_assistant_message: 'done' }))
		const client = h.hub.forProfile('helm:work')
		// Suspended: the shell has the terminal again.
		h.setTable(TABLE.replace(row(3085, 3084, 3085, 6858, '/bin/zsh -l'), row(3085, 3084, 3085, 3085, '/bin/zsh -l')))
		await assert.rejects(
			client.postClaudePrompt?.('904e2aed', 'echo hi') as Promise<unknown>,
			/409\): Claude is not in the foreground of this terminal; reply in the terminal\./,
		)
		assert.deepEqual(h.typed, [])
		// `fg`: in front again, the reply goes.
		h.setTable(TABLE)
		assert.deepEqual(await client.postClaudePrompt?.('904e2aed', 'hello'), { delivery: 'pty', via: 'pty' })
		assert.equal(h.typed.length, 1)
	} finally {
		h.done()
	}
})

test('hub: the process check ends a session whose claude is gone or whose pid was reused', async () => {
	const h = await attestHub()
	try {
		await h.event(6858, ev('SessionStart', { source: 'resume' }))
		assert.deepEqual(h.listed(), ['904e2aed'])
		await h.hub.checkProcesses()
		assert.deepEqual(h.listed(), ['904e2aed'], 'still running')
		// Same pid, another process (restarted much later).
		h.setTable(
			TABLE.replace(
				row(6858, 3085, 6858, 6858, 'claude --resume'),
				row(6858, 3085, 6858, 6858, 'claude --resume', 'Tue Dec 15 10:00:00 2026'),
			),
		)
		await h.hub.checkProcesses()
		assert.deepEqual(h.listed(), [])
		assert.equal(h.hub.core.isAttested(REF, 6858), false)
		// Its late hooks never bring it back, but the new process is checked afresh and admitted.
		await h.event(6858, ev('SessionStart', { session_id: 'sess-new', source: 'startup' }))
		assert.deepEqual(h.listed(), ['904e2aed'])
	} finally {
		h.done()
	}
})
