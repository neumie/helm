// Runtime wiring of "Claude in Helm terminals": the socket root must be private,
// the files a terminal's hooks run are always there, Helm's gated hook entries go
// into the user's Claude settings, and a reply is typed only into a claude the
// process table shows in the terminal's foreground.
import assert from 'node:assert/strict'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import runtimeModule from '../app/src/claude-remote/runtime.ts'

type RuntimeModule = typeof import('../app/src/claude-remote/runtime.ts')
type ClaudeRemoteOptions = import('../app/src/claude-remote/runtime.ts').ClaudeRemoteOptions
const { assertPrivateDir, createClaudeRemote, dtachPush, HOOK_FILE, PRELOAD_STUB } = runtimeModule as RuntimeModule

function remoteIn(
	root: string,
	socketRoot = join(root, 's'),
	overrides: Partial<
		Pick<ClaudeRemoteOptions, 'writeAttached' | 'dtachSocket' | 'dtachBinary' | 'userSettingsPath' | 'log'>
	> = {},
) {
	const dist = join(root, 'dist')
	mkdirSync(dist, { recursive: true })
	writeFileSync(join(dist, HOOK_FILE), '// hook\n')
	return createClaudeRemote({
		socketRoot,
		distDir: dist,
		userDataDir: join(root, 'ud'),
		agentDockDir: join(root, 'ud', 'agent-dock'),
		electronPath: process.execPath,
		activeProfileId: () => 'work',
		writeAttached: () => false,
		dtachSocket: () => null,
		dtachBinary: () => null,
		terminalSocket: ref => (ref.terminalId === 't1' ? TERMINAL_SOCKET : null),
		userSettingsPath: null,
		processes: PROCESSES,
		log: () => {},
		...overrides,
	})
}

const TERMINAL_SOCKET = '/tmp/hcr-rt-term/t1.sock'
const START = 'Mon Dec 14 14:07:10 2026'
/** term t1's dtach master (50) → its shell (60) → claude PID in the foreground. */
const PROCESSES = {
	table: async () =>
		[
			`50 1 50 -1 ${START} /opt/homebrew/bin/dtach -A ${TERMINAL_SOCKET} -E /bin/zsh -l`,
			`60 50 60 4242 ${START} /bin/zsh -l`,
			`4242 60 4242 4242 ${START} claude`,
		].join('\n'),
	environment: async () => 'claude HOME=/Users/x HELM_CLAUDE_REMOTE_TOKEN=v1.x',
}

test('the hook client and the inert preload stub are rewritten before a terminal is given them; no BUN_OPTIONS', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const remote = remoteIn(root)
		assert.ok(remote.runtime)
		const hook = remote.runtime.hookPath
		const stub = join(root, 's', 'claude-remote', 'preload.cjs')
		assert.equal(readFileSync(stub, 'utf8'), PRELOAD_STUB)
		unlinkSync(hook)
		unlinkSync(stub)
		const env = remote.environment({ PATH: '/bin' }, { profileId: 'work', terminalId: 't1' })
		assert.equal(env.BUN_OPTIONS, undefined)
		assert.equal(env.HELM_CLAUDE_REMOTE_HOOK, hook)
		assert.ok(existsSync(hook), 'hook client rewritten')
		assert.ok(existsSync(stub), 'stub rewritten: shells of older builds still preload it')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('the gated hook entries go into the Claude settings at a spawn and at start; a broken file is left alone and logged once', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const settings = join(root, 'claude', 'settings.json')
		mkdirSync(join(root, 'claude'))
		writeFileSync(settings, JSON.stringify({ model: 'opus' }))
		const logs: string[] = []
		const remote = remoteIn(root, undefined, { userSettingsPath: settings, log: line => logs.push(line) })
		remote.environment({ PATH: '/bin' }, REF)
		const written = JSON.parse(readFileSync(settings, 'utf8'))
		assert.equal(written.model, 'opus')
		assert.ok(written.hooks.PermissionRequest[0].hooks[0].command.includes('"$HELM_CLAUDE_REMOTE_HOOK"'))
		writeFileSync(settings, '{ broken')
		remote.environment({ PATH: '/bin' }, REF)
		remote.environment({ PATH: '/bin' }, REF)
		assert.equal(readFileSync(settings, 'utf8'), '{ broken')
		assert.equal(logs.filter(line => line.includes('Claude hooks not installed')).length, 1)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('socket root: a symlink or a non-private directory keeps the hub off and terminals hookless', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const real = join(root, 'real')
		mkdirSync(real, { mode: 0o700 })
		const link = join(root, 'link')
		symlinkSync(real, link)
		assert.throws(() => assertPrivateDir(link), /not a directory/)
		chmodSync(real, 0o755)
		assert.throws(() => assertPrivateDir(real), /not private/)
		chmodSync(real, 0o700)
		assertPrivateDir(real)

		const remote = remoteIn(root, link)
		assert.equal(remote.runtime, null)
		assert.equal(await remote.start(), false)
		const env = remote.environment(
			{ PATH: '/bin', HELM_CLAUDE_REMOTE_TOKEN: 'stale' },
			{ profileId: 'work', terminalId: 't' },
		)
		assert.deepEqual(env, { PATH: '/bin' })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------------------
// Reply delivery: the one place the dock types into a terminal
// ---------------------------------------------------------------------------

const REF = { profileId: 'work', terminalId: 't1' }
const PID = 4242
const CHUNKS = ['\u0015\u001b[200~hi\u001b[201~', '\r']

/**
 * An idle primary the process table attests (its SessionStart through the hub socket): the hub may
 * type a reply. The returned function sends it; the remote is stopped by `test.after`.
 */
async function replyReady(remote: ReturnType<typeof createClaudeRemote>) {
	assert.equal(await remote.start(), true)
	running.push(remote)
	const token = remote.environment({}, REF).HELM_CLAUDE_REMOTE_TOKEN
	const line = {
		v: 1,
		t: 'event',
		token,
		pid: PID,
		entry: 'cli',
		at: Date.now(),
		input: { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' },
	}
	await new Promise<void>((resolve, reject) => {
		const conn = createConnection(remote.hub.socketPath, () => conn.end(`${JSON.stringify(line)}\n`))
		conn.on('error', reject)
		conn.on('close', () => resolve())
	})
	for (let i = 0; i < 100 && !remote.hub.core.isAttested(REF, PID); i++)
		await new Promise(resolve => setTimeout(resolve, 10))
	assert.equal(remote.hub.core.isAttested(REF, PID), true)
	return () => remote.hub.forProfile('helm:work').postClaudePrompt?.('t1', 'hi') as Promise<unknown>
}
const running: Array<ReturnType<typeof createClaudeRemote>> = []
test.afterEach(() => {
	for (const remote of running.splice(0)) remote.stop()
})

/** `dtach` stand-ins, written once: `-p <socket>` appends stdin to `<socket>.pushed`, or fails with a stderr line. */
const STUBS = mkdtempSync('/tmp/hcr-dtach-')
const PUSH_DTACH = join(STUBS, 'dtach-push')
const FAILING_DTACH = join(STUBS, 'dtach-fail')
writeFileSync(PUSH_DTACH, '#!/bin/sh\n[ "$1" = -p ] || exit 2\ncat >> "$2.pushed"\n', { mode: 0o700 })
writeFileSync(FAILING_DTACH, "#!/bin/sh\necho 'dtach: no such session' >&2\nexit 1\n", { mode: 0o700 })
test.after(() => rmSync(STUBS, { recursive: true, force: true }))

test('deliver: an attached tab gets both chunks on its pty; dtach is never run', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const written: string[] = []
		const remote = remoteIn(root, undefined, {
			writeAttached: (_ref, data) => {
				written.push(data)
				return true
			},
			dtachSocket: () => join(root, 'sock'),
			dtachBinary: () => PUSH_DTACH,
		})
		assert.deepEqual(await (await replyReady(remote))(), { delivery: 'pty', via: 'pty' })
		assert.deepEqual(written, CHUNKS)
		assert.equal(existsSync(join(root, 'sock.pushed')), false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('deliver: a parked terminal gets both chunks through `dtach -p`', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const remote = remoteIn(root, undefined, {
			dtachSocket: () => join(root, 'sock'),
			dtachBinary: () => PUSH_DTACH,
		})
		assert.deepEqual(await (await replyReady(remote))(), { delivery: 'pty', via: 'push' })
		assert.equal(readFileSync(join(root, 'sock.pushed'), 'utf8'), CHUNKS.join(''))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('deliver: a tab detaching between paste and Enter refuses; nothing is pushed instead', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const attached = [true, false]
		const remote = remoteIn(root, undefined, {
			writeAttached: () => attached.shift() ?? false,
			dtachSocket: () => join(root, 'sock'),
			dtachBinary: () => PUSH_DTACH,
		})
		await assert.rejects((await replyReady(remote))(), { message: 'The Helm tab detached while the reply was typed.' })
		assert.equal(existsSync(join(root, 'sock.pushed')), false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('deliver: no dtach socket (unreachable or refused by main) or no dtach binary is a 409; nothing is pushed', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const noSocket = remoteIn(root, undefined, { dtachSocket: () => null, dtachBinary: () => PUSH_DTACH })
		await assert.rejects((await replyReady(noSocket))(), { status: 409, message: 'This terminal is not reachable.' })
		const noBinary = remoteIn(root, join(root, 's2'), {
			dtachSocket: () => join(root, 'sock'),
			dtachBinary: () => null,
		})
		await assert.rejects((await replyReady(noBinary))(), { status: 409, message: 'This terminal is not reachable.' })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('dtachPush: a failing dtach rejects with its stderr', async () => {
	await assert.rejects(dtachPush(FAILING_DTACH, join(STUBS, 'sock'), 'x'), /dtach -p exited 1: dtach: no such session/)
})

test('a terminal Helm closed reports again once a spawn gives it a fresh environment', async () => {
	const root = mkdtempSync('/tmp/hcr-rt-')
	try {
		const remote = remoteIn(root)
		const listed = () => (remote.hub.core.stateJson('work') as { claude_sessions: string[] }).claude_sessions
		const start = { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' }
		remote.hub.terminalClosed(REF)
		remote.hub.core.event(REF, PID, Date.now(), start)
		assert.deepEqual(listed(), [])
		remote.environment({ PATH: '/bin' }, REF)
		remote.hub.core.event(REF, PID, Date.now(), start)
		assert.deepEqual(listed(), ['t1'])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
