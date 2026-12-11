// `helm term open` / `helm term ls`: CLI arguments, shell quoting against a real sh, the `term-*` wire on the
// desktop's private control socket, and main's TerminalOpener (one-shot launch handed only to pty:spawn).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import openerModule from '../app/src/terminal-open-main'
import type { RendererOpen, TerminalOpenDependencies, TerminalRegistryView } from '../app/src/terminal-open-main'
import { parseTermArguments, runTermCli } from '../src/cli/term.js'
import type { TermCliDependencies } from '../src/cli/term.js'
import { callReview, helloReview } from '../src/document-review/client.js'
import { ReviewControlServer } from '../src/document-review/control-server.js'
import type { ReviewControlBackend } from '../src/document-review/control-server.js'
import { readPrivateJson } from '../src/document-review/private-state.js'
import { refuse } from '../src/document-review/refusal.js'
import { terminalOpenedSchema } from '../src/terminal/protocol.js'
import type { TerminalOpenCommand } from '../src/terminal/protocol.js'

const {
	TerminalOpener,
	LAUNCH_SCRIPT,
	launchShellArgs,
	shellsBySocket,
	canonicalDirectory,
	settleWithin,
	decodeLsofName,
	printableTitle,
} = openerModule
const run = promisify(execFile)

// ---- CLI arguments ------------------------------------------------------------------------------------------------

test('helm term open parses options up to the first command word or --, and refuses mistakes before contacting Helm', () => {
	assert.deepEqual(
		parseTermArguments(['open', '--cwd', '/tmp', '--title', ' Nákupy ', '--', 'claude', '--resume', 'x']),
		{
			kind: 'open',
			cwd: '/tmp',
			title: 'Nákupy',
			focus: false,
			json: false,
			command: ['claude', '--resume', 'x'],
		},
	)
	// Options stop at the first word that is not one: the command keeps its own flags.
	assert.deepEqual(parseTermArguments(['open', '--focus', 'claude', '--json', '--', 'a']), {
		kind: 'open',
		cwd: null,
		title: null,
		focus: true,
		json: false,
		command: ['claude', '--json', '--', 'a'],
	})
	assert.deepEqual(parseTermArguments(['open', '--json']), {
		kind: 'open',
		cwd: null,
		title: null,
		focus: false,
		json: true,
		command: [],
	})
	assert.deepEqual(parseTermArguments(['ls', '--json']), { kind: 'ls', json: true })
	assert.deepEqual(parseTermArguments([]), { kind: 'help' })
	assert.deepEqual(parseTermArguments(['open', '--help']), { kind: 'help' })
	assert.throws(() => parseTermArguments(['close']), /Unknown helm term command: close/)
	assert.throws(() => parseTermArguments(['open', '--cwd']), /Expected a value for --cwd/)
	assert.throws(() => parseTermArguments(['open', '--title', '']), /Expected a value for --title/)
	assert.throws(() => parseTermArguments(['open', '--focus', '--focus']), /Repeated option/)
	assert.throws(() => parseTermArguments(['open', '--bogus', 'x']), /Unknown option for helm term open: --bogus/)
	assert.throws(() => parseTermArguments(['open', '--title', 'a\nb']), /one line/)
	assert.throws(() => parseTermArguments(['open', '--title', 'x'.repeat(201)]), /200 characters/)
	assert.throws(() => parseTermArguments(['open', '--', '']), /command name is empty/)
	assert.throws(() => parseTermArguments(['open', '--', ...Array(257).fill('a')]), /more than 256 arguments/)
	assert.throws(() => parseTermArguments(['open', '--', 'x'.repeat(8193)]), /too long/)
	assert.throws(() => parseTermArguments(['ls', '--all']), /Unknown argument for helm term ls/)
})

// ---- quoting ------------------------------------------------------------------------------------------------------

test('every argument reaches the command word for word, never parsed as shell text, then the shell continues', async () => {
	const tricky = [
		'plain',
		'two words',
		"it's",
		'$HOME',
		'`id`',
		'$(id)',
		'a;b && c | d',
		'*',
		'~',
		'"quoted"',
		'back\\slash',
		'double\\\\back',
		'line\nbreak',
		'',
		'-n',
		'Nákupy 🛒',
	]
	assert.deepEqual(launchShellArgs('/bin/zsh', undefined), { program: '/bin/zsh', shellArgs: ['-l'] })
	assert.deepEqual(launchShellArgs('/bin/zsh', []), { program: '/bin/zsh', shellArgs: ['-l'] })
	assert.deepEqual(launchShellArgs('/bin/zsh', ['claude', '--resume', 'x']), {
		program: '/bin/zsh',
		shellArgs: ['-l', '-i', '-c', LAUNCH_SCRIPT, '/bin/zsh', 'claude', '--resume', 'x'],
	})
	// fish/nu do not take POSIX `-c SCRIPT ARG0 ARGS`: /bin/sh runs the command, then execs the user's shell.
	assert.deepEqual(launchShellArgs('/opt/homebrew/bin/fish', ['claude']), {
		program: '/bin/sh',
		shellArgs: ['-l', '-c', LAUNCH_SCRIPT, '/opt/homebrew/bin/fish', 'claude'],
	})
	// The real shells, without login/interactive startup files: the script itself is what is under test.
	for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh']) {
		const { shellArgs } = launchShellArgs(shell, ['/usr/bin/printf', '[%s]\\n', ...tricky])
		const script = shellArgs.slice(shellArgs.indexOf('-c'))
		// "$0" is the shell itself here; swap in echo to see that the tab continues as `<shell> -l`.
		script[2] = '/bin/echo'
		const { stdout } = await run(shell, script)
		assert.equal(stdout, `${tricky.map(word => `[${word}]\n`).join('')}-l\n`, shell)
	}
})

// ---- process table ------------------------------------------------------------------------------------------------

test('the shell of a session is the child of its dtach master, never a client', () => {
	const table = new Map([
		[10, { ppid: 1, command: '/opt/homebrew/bin/dtach -A /tmp/helm-501/aaaaaaaa.sock -E -r winch /bin/zsh -l' }],
		[11, { ppid: 10, command: '-zsh' }],
		[12, { ppid: 11, command: 'claude --resume x' }],
		[20, { ppid: 900, command: '/opt/homebrew/bin/dtach -A /tmp/helm-501/aaaaaaaa.sock -E -r winch /bin/zsh -l' }],
		[30, { ppid: 1, command: '/opt/homebrew/bin/dtach -A /tmp/helm-501/bbbbbbbb.sock -E -r winch /bin/zsh -l' }],
		[40, { ppid: 1, command: 'dtachx -A /tmp/helm-501/cccccccc.sock' }],
		[41, { ppid: 40, command: 'zsh' }],
		[50, { ppid: 1, command: 'dtach -A /tmp/my sock/dddddddd.sock -E -r winch /bin/zsh -l' }],
		[51, { ppid: 50, command: '-zsh' }],
	])
	const shells = shellsBySocket(table, [
		'/tmp/helm-501/aaaaaaaa.sock',
		'/tmp/helm-501/bbbbbbbb.sock',
		'/tmp/helm-501/cccccccc.sock',
		'/tmp/my sock/dddddddd.sock',
	])
	assert.deepEqual(
		[...shells],
		[
			['/tmp/helm-501/aaaaaaaa.sock', 11],
			['/tmp/my sock/dddddddd.sock', 51],
		],
	)
})

// ---- TerminalOpener -----------------------------------------------------------------------------------------------

class FakeRegistry implements TerminalRegistryView {
	rows = new Map<
		string,
		{ createdAt: string; order?: number; customName?: string; parked?: boolean; backing?: string }
	>()
	add(id: string) {
		this.rows.set(id, { createdAt: new Date().toISOString() })
	}
	remove(id: string) {
		this.rows.delete(id)
	}
	setCustomName(id: string, name: string | null) {
		const row = this.rows.get(id)
		if (row) row.customName = name ?? undefined
	}
	ids() {
		return [...this.rows.keys()]
	}
	get(id: string) {
		return this.rows.get(id)
	}
}

function opener(overrides: Partial<TerminalOpenDependencies> = {}) {
	const registry = new FakeRegistry()
	const sent: { open: RendererOpen; token: string }[] = []
	let focused = 0
	let next = 0
	const deps: TerminalOpenDependencies = {
		profile: () => ({ id: 'work', token: 'work:0' }),
		allowsToken: token => token === 'work:0',
		registry: () => registry,
		socketPath: id => {
			if (!/^[a-z0-9-]{1,64}$/i.test(id)) throw new Error(`invalid session id: ${id}`)
			return `/tmp/helm-test/${id}.sock`
		},
		isValidSessionId: id => /^[a-z0-9-]{1,64}$/i.test(id),
		transferAllows: () => true,
		newSessionId: () => `s000000${next++}`,
		shell: () => '/bin/zsh',
		openInRenderer: (open, token) => {
			sent.push({ open, token })
			return true
		},
		focusWindow: () => {
			focused++
		},
		probe: async () => 'live',
		processes: async () =>
			new Map([
				[5, { ppid: 1, command: '/opt/homebrew/bin/dtach -A /tmp/helm-test/s0000000.sock -E -r winch /bin/zsh -l' }],
				[6, { ppid: 5, command: '/bin/zsh -l -i -c x' }],
			]),
		cwds: async pids => new Map(pids.map(pid => [pid, `/folder/${pid}`])),
		sleep: async () => {},
		timeoutMs: 200,
		...overrides,
	}
	const value = new TerminalOpener(deps)
	return { opener: value, registry, deps, sent, focused: () => focused }
}
async function until(ready: () => boolean) {
	for (let tries = 0; !ready(); tries++) {
		if (tries > 200) assert.fail('condition never became true')
		await new Promise(done => setTimeout(done, 2))
	}
}
const command = (extra: Partial<TerminalOpenCommand> = {}): TerminalOpenCommand => ({
	action: 'term-open',
	cwd: '/tmp',
	...extra,
})

test('open registers a fresh pinned terminal, hands its launch to pty:spawn once and answers with the shell pid', async () => {
	const { opener: value, registry, sent, focused } = opener()
	const cwd = await realpath('/tmp')
	const opening = value.open(
		command({ title: 'Nákupy', command: ['claude', '--resume', 'x'] }),
		new AbortController().signal,
	)
	await until(() => sent.length > 0)
	assert.deepEqual(sent, [{ open: { sessionId: 's0000000', customName: 'Nákupy', focus: false }, token: 'work:0' }])
	assert.equal(registry.get('s0000000')?.customName, 'Nákupy')
	// Another profile's spawn, or any other id, never gets it.
	assert.equal(value.take('s0000000', 'personal'), null)
	assert.equal(value.take('s9999999', 'work'), null)
	const launch = value.take('s0000000', 'work')
	assert.deepEqual(launch, {
		sessionId: 's0000000',
		profileId: 'work',
		cwd,
		program: '/bin/zsh',
		shellArgs: ['-l', '-i', '-c', LAUNCH_SCRIPT, '/bin/zsh', 'claude', '--resume', 'x'],
	})
	// Exactly once: a second spawn of the same id is a plain restore.
	assert.equal(value.take('s0000000', 'work'), null)
	await value.started('s0000000')
	assert.deepEqual(await opening, { sessionId: 's0000000', profileId: 'work', title: 'Nákupy', cwd, pid: 6 })
	assert.equal(focused(), 0)
	assert.equal(value.take('s0000000', 'work'), null)
	assert.ok(
		terminalOpenedSchema.safeParse(
			await Promise.resolve({ sessionId: 's0000000', profileId: 'work', title: null, cwd, pid: null }),
		).success,
	)
})

test('--focus selects the tab and raises Helm; no title leaves the shell title in charge', async () => {
	const { opener: value, sent, focused } = opener()
	const opening = value.open(command({ focus: true }), new AbortController().signal)
	await until(() => sent.length > 0)
	assert.deepEqual(sent[0]?.open, { sessionId: 's0000000', customName: null, focus: true })
	assert.deepEqual(value.take('s0000000', 'work')?.shellArgs, ['-l'])
	await value.started('s0000000')
	assert.equal((await opening).title, null)
	assert.equal(focused(), 1)
})

test('open refuses without a profile, dtach, a folder or a ready window, and leaves no registry row behind', async () => {
	const signal = new AbortController().signal
	await assert.rejects(opener({ profile: () => null }).opener.open(command(), signal), /No Helm profile is active/)
	await assert.rejects(opener({ registry: () => null }).opener.open(command(), signal), /dtach is missing/)
	await assert.rejects(
		opener().opener.open(command({ cwd: '/no/such/folder' }), signal),
		/Folder "\/no\/such\/folder" does not exist/,
	)
	const file = opener()
	await assert.rejects(file.opener.open(command({ cwd: '/etc/hosts' }), signal), /does not exist or cannot be opened/)
	const notReady = opener({ openInRenderer: () => false })
	await assert.rejects(notReady.opener.open(command(), signal), /window is not ready/)
	assert.equal(notReady.registry.rows.size, 0)
	// The renderer never asked: the row goes, and a late spawn gets no launch.
	const silent = opener()
	await assert.rejects(silent.opener.open(command({ command: ['true'] }), signal), /did not open the terminal in time/)
	assert.equal(silent.registry.rows.size, 0)
	assert.equal(silent.opener.take('s0000000', 'work'), null)
	// Taken but never confirmed: the terminal may run, so the answer says to check instead of retrying blindly.
	const unconfirmed = opener()
	const opening = unconfirmed.opener.open(command(), signal)
	await until(() => unconfirmed.sent.length > 0)
	unconfirmed.opener.take('s0000000', 'work')
	await assert.rejects(opening, /did not confirm it in time\. Check helm term ls/)
	// A failed spawn names the session.
	const failing = opener()
	const failed = failing.opener.open(command(), signal)
	await until(() => failing.sent.length > 0)
	failing.opener.take('s0000000', 'work')
	await failing.opener.started('s0000000', new Error('posix_spawnp failed'))
	await assert.rejects(failed, /could not start terminal s0000000: posix_spawnp failed/)
})

test('a given-up open is withdrawn: its row goes and main refuses a late restore of it, never a plain shell', async () => {
	const signal = new AbortController().signal
	const late = opener()
	await assert.rejects(late.opener.open(command({ command: ['true'] }), signal), /did not open the terminal in time/)
	assert.equal(late.opener.withdrawn('s0000000'), true)
	assert.equal(late.opener.withdrawn('s9999999'), false)
	// A spawn that failed outright is withdrawn too.
	const failing = opener()
	const failed = failing.opener.open(command(), signal)
	await until(() => failing.sent.length > 0)
	failing.opener.take('s0000000', 'work')
	await failing.opener.started('s0000000', new Error('posix_spawnp failed'))
	await assert.rejects(failed, /could not start terminal/)
	assert.equal(failing.registry.rows.size, 0)
	assert.equal(failing.opener.withdrawn('s0000000'), true)
	// Taken and running but unconfirmed: the row stays (the terminal may run), nothing is withdrawn.
	const slow = opener()
	const unconfirmed = slow.opener.open(command(), signal)
	await until(() => slow.sent.length > 0)
	slow.opener.take('s0000000', 'work')
	await assert.rejects(unconfirmed, /did not confirm it in time/)
	assert.equal(slow.registry.rows.size, 1)
	assert.equal(slow.opener.withdrawn('s0000000'), false)
})

test('a withdrawn open removes its row only through the registry that is still current for that profile', async () => {
	const signal = new AbortController().signal
	let current: 'work' | 'personal' = 'work'
	const fresh = new FakeRegistry()
	const value = opener({
		profile: () => ({ id: current, token: `${current}:0` }),
		allowsToken: () => true,
	})
	const opening = value.opener.open(command(), signal)
	await until(() => value.sent.length > 0)
	current = 'personal'
	value.deps.registry = () => fresh
	await assert.rejects(opening, /did not open the terminal in time/)
	// The stale 'work' instance is left alone (it would save its old document over sessions.json).
	assert.equal(value.registry.rows.size, 1)
	assert.equal(value.opener.withdrawn('s0000000'), true)
})

test('quitting gives up opens still waiting for the window; a folder that hangs or a transfer refuses up front', async () => {
	const signal = new AbortController().signal
	const quitting = opener()
	const opening = quitting.opener.open(command(), signal)
	await until(() => quitting.sent.length > 0)
	quitting.opener.dispose()
	await assert.rejects(opening, /did not open the terminal in time/)
	assert.equal(quitting.registry.rows.size, 0)
	assert.equal(quitting.opener.withdrawn('s0000000'), true)
	const transfer = opener({ transferAllows: () => false })
	await assert.rejects(transfer.opener.open(command(), signal), /recovering a terminal transfer/)
	assert.equal(transfer.registry.rows.size, 0)
	assert.equal(await settleWithin(new Promise(() => {}), 10, signal), 'timeout')
	assert.equal(await settleWithin(Promise.resolve('/x'), 1000, signal), '/x')
	const aborted = new AbortController()
	aborted.abort()
	assert.equal(await settleWithin(new Promise(() => {}), 1000, aborted.signal), 'aborted')
})

test('ls output is printable and lsof names decode back to text', () => {
	assert.equal(printableTitle(' a\u202Eb\u0007c\u009b\u200Bd '), 'abcd')
	assert.equal(decodeLsofName('/Users/x/N\\xc3\\xa1kupy a v\\xc4\\x9bci'), '/Users/x/Nákupy a věci')
	assert.equal(decodeLsofName('/Users/x/Nákupy'), '/Users/x/Nákupy')
	assert.equal(decodeLsofName('/bad/\\xff'), null)
	assert.equal(decodeLsofName('/line\\nbreak'), null)
	assert.equal(decodeLsofName('/ctl^A'), null)
})

test('a folder is passed on by its canonical path; symlinks resolve, files do not count', async () => {
	const root = await realpath(await mkdtemp('/tmp/hterm-'))
	try {
		await mkdir(join(root, 'real'))
		await symlink(join(root, 'real'), join(root, 'link'))
		assert.equal(await canonicalDirectory(join(root, 'link')), join(root, 'real'))
		assert.equal(await canonicalDirectory(join(root, 'missing')), null)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('ls lists ordinary terminals in order with place, liveness, title and the shell folder', async () => {
	const { opener: value, registry } = opener({
		probe: async socket => (socket.includes('dead0000') ? 'dead' : 'live'),
	})
	registry.rows.set('s0000000', { createdAt: '2026-12-11T10:00:00.000Z', order: 2, customName: 'Nákupy' })
	registry.rows.set('dead0000', { createdAt: '2026-12-11T09:00:00.000Z', order: 1, parked: true })
	registry.rows.set('run00000', { createdAt: '2026-12-11T08:00:00.000Z', backing: 'run-owned' })
	registry.rows.set('review:7071acfc-4a18-482d-89e6-06f3a1f1daaf', {
		createdAt: '2026-12-11T07:00:00.000Z',
		backing: 'document-review',
	})
	assert.deepEqual(await value.list(new AbortController().signal), {
		profileId: 'work',
		terminals: [
			{ sessionId: 'dead0000', title: null, place: 'background', live: 'dead', cwd: null },
			{ sessionId: 's0000000', title: 'Nákupy', place: 'tab', live: 'live', cwd: '/folder/6' },
		],
	})
})

// ---- wire + CLI against a real host -------------------------------------------------------------------------------

async function host(terminals?: ReviewControlBackend['terminals']) {
	const root = join(await realpath(await mkdtemp('/tmp/hterm-')), 'r')
	const backend: ReviewControlBackend = {
		status: () => ({ available: true }),
		current: () => true,
		connect: async () => assert.fail('helm term never connects'),
		command: () => assert.fail('helm term sends no caller command'),
		disconnect: () => {},
		...(terminals ? { terminals } : {}),
	}
	const server = new ReviewControlServer(root, backend)
	await server.start()
	return { root, close: () => server.stop() }
}
const capture = (root: string) => {
	const out: string[] = []
	const err: string[] = []
	const deps: TermCliDependencies = {
		root,
		cwd: () => '/work/here',
		stdout: async text => {
			out.push(text)
		},
		stderr: text => {
			err.push(text)
		},
	}
	return { out, err, deps }
}

test('a host with terminals lists the feature; helm term open sends the command and prints the session id', async () => {
	const opened: TerminalOpenCommand[] = []
	const fresh = await host({
		open: async value => {
			opened.push(value)
			return { sessionId: 'abcd1234', profileId: 'work', title: value.title ?? null, cwd: value.cwd, pid: 42 }
		},
		list: async () => ({
			profileId: 'work',
			terminals: [{ sessionId: 'abcd1234', title: 'Nákupy', place: 'tab', live: 'live', cwd: '/Users/x/vault' }],
		}),
	})
	try {
		assert.deepEqual(await helloReview(fresh.root), { protocol: 2, features: ['session-hint', 'listener', 'terminal'] })
		const cli = capture(fresh.root)
		assert.equal(
			await runTermCli(['open', '--cwd', 'vault', '--title', 'Nákupy', '--', 'claude', '--resume', 'c4'], cli.deps),
			0,
		)
		assert.deepEqual(opened, [
			{ action: 'term-open', cwd: '/work/here/vault', title: 'Nákupy', command: ['claude', '--resume', 'c4'] },
		])
		assert.deepEqual(cli.out, ['abcd1234\n'])
		assert.match(cli.err.join(''), /Opened Helm terminal abcd1234 "Nákupy" in \/work\/here\/vault \(shell pid 42\)/)
		const json = capture(fresh.root)
		assert.equal(await runTermCli(['open', '--json', '--focus'], json.deps), 0)
		assert.deepEqual(opened[1], { action: 'term-open', cwd: '/work/here', focus: true })
		assert.deepEqual(JSON.parse(json.out.join('')), {
			sessionId: 'abcd1234',
			profileId: 'work',
			title: null,
			cwd: '/work/here',
			pid: 42,
		})
		const ls = capture(fresh.root)
		assert.equal(await runTermCli(['ls'], ls.deps), 0)
		assert.equal(ls.out.join(''), 'ID        PLACE  LIVE  TITLE   CWD\nabcd1234  tab    live  Nákupy  /Users/x/vault\n')
	} finally {
		await fresh.close()
	}
})

test('the host opens one terminal at a time and at most 12 a minute; refusals reach the CLI as they are', async () => {
	let release!: () => void
	let calls = 0
	const fresh = await host({
		open: async value => {
			calls++
			if (calls === 1)
				await new Promise<void>(done => {
					release = done
				})
			if (value.cwd === '/refused')
				throw refuse('Folder refused does not exist or cannot be opened. Nothing was opened.')
			return {
				sessionId: `s${String(calls).padStart(7, '0')}`,
				profileId: 'work',
				title: null,
				cwd: value.cwd,
				pid: null,
			}
		},
		list: async () => ({ profileId: 'work', terminals: [] }),
	})
	try {
		const discovery = (await readPrivateJson(join(fresh.root, 'discovery.json'))) as {
			socket: string
			epoch: string
			token: string
		}
		const first = callReview(discovery, { action: 'term-open', cwd: '/a' }, terminalOpenedSchema)
		await new Promise(done => setTimeout(done, 50))
		await assert.rejects(
			callReview(discovery, { action: 'term-open', cwd: '/b' }, terminalOpenedSchema),
			/still opening a terminal/,
		)
		release()
		assert.equal((await first).sessionId, 's0000001')
		const cli = capture(fresh.root)
		assert.equal(await runTermCli(['open', '--cwd', '/refused'], cli.deps), 1)
		assert.deepEqual(cli.err, ['Folder refused does not exist or cannot be opened. Nothing was opened.\n'])
		for (let index = 0; index < 10; index++)
			await callReview(discovery, { action: 'term-open', cwd: '/c' }, terminalOpenedSchema)
		await assert.rejects(
			callReview(discovery, { action: 'term-open', cwd: '/d' }, terminalOpenedSchema),
			/at most 12 terminals a minute/,
		)
		const empty = capture(fresh.root)
		assert.equal(await runTermCli(['ls'], empty.deps), 0)
		assert.deepEqual(empty.out, ['No terminals in Helm profile work.\n'])
	} finally {
		await fresh.close()
	}
})

test('an older desktop without terminals says update; no desktop says start Helm; both send nothing', async () => {
	const old = await host()
	try {
		assert.deepEqual(await helloReview(old.root), { protocol: 2, features: ['session-hint', 'listener'] })
		const cli = capture(old.root)
		assert.equal(await runTermCli(['open', '--', 'claude'], cli.deps), 1)
		assert.match(cli.err.join(''), /cannot open terminals for helm term yet: update and restart it/)
		// Sent anyway, the host refuses definitively (nothing ran).
		const discovery = (await readPrivateJson(join(old.root, 'discovery.json'))) as {
			socket: string
			epoch: string
			token: string
		}
		await assert.rejects(
			callReview(discovery, { action: 'term-open', cwd: '/a' }, terminalOpenedSchema),
			/cannot open terminals for helm term/,
		)
	} finally {
		await old.close()
	}
	const missing = capture(join(await realpath(await mkdtemp('/tmp/hterm-')), 'none'))
	assert.equal(await runTermCli(['open'], missing.deps), 1)
	assert.match(missing.err.join(''), /Helm desktop is not running/)
	const bad = capture('/nonexistent')
	assert.equal(await runTermCli(['open', '--bogus'], bad.deps), 2)
	assert.match(bad.err.join(''), /Unknown option/)
	const help = capture('/nonexistent')
	assert.equal(await runTermCli(['help'], help.deps), 0)
	assert.match(help.out.join(''), /helm term open \[--cwd DIR\]/)
})

test('a deleted current folder needs --cwd; an absolute --cwd never asks for it; a lost print still exits 0', async () => {
	const fresh = await host({
		open: async value => ({ sessionId: 'abcd1234', profileId: 'work', title: null, cwd: value.cwd, pid: null }),
		list: async () => ({ profileId: 'work', terminals: [] }),
	})
	try {
		const gone = capture(fresh.root)
		gone.deps.cwd = () => {
			throw Object.assign(new Error('uv_cwd'), { code: 'ENOENT' })
		}
		assert.equal(await runTermCli(['open', '--', 'true'], gone.deps), 2)
		assert.match(gone.err.join(''), /current folder no longer exists; pass --cwd/)
		assert.equal(await runTermCli(['open', '--cwd', '/tmp/../tmp', '--', 'true'], gone.deps), 0)
		assert.deepEqual(gone.out, ['abcd1234\n'])
		const closed = capture(fresh.root)
		closed.deps.stdout = async () => {
			throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
		}
		assert.equal(await runTermCli(['open', '--cwd', '/tmp'], closed.deps), 0)
		assert.match(closed.err.join(''), /Opened Helm terminal abcd1234, but its id could not be printed/)
	} finally {
		await fresh.close()
	}
})
