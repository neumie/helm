// Electron main's terminal host integration (app/src/terminal-host-main.ts, docs/plans/terminal-host/proposal.md):
// routing is live and install-gated, a host failure is never papered over (no `dtach -A`, no plain shell), an
// unanswered create is uncertain (re-check, never reap), and every process-table reader recognises a master the
// host started (`dtach -n … <host> gate -- <program>`). Tests use fakes and short /tmp/hr-th-* roots only: they
// never contact the live host, never touch /tmp/helm-<uid> and never signal a process they did not start.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type Server, createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import attestModule from '../app/src/claude-remote/process-attest.ts'
import sessionsModule from '../app/src/sessions.ts'
import foregroundModule from '../app/src/terminal-foreground.ts'
import hostModule from '../app/src/terminal-host-main.ts'
import openModule from '../app/src/terminal-open-main.ts'

type ForegroundModule = typeof import('../app/src/terminal-foreground.ts')
type AttestModule = typeof import('../app/src/claude-remote/process-attest.ts')
import { TerminalHostClient, TerminalHostError } from '../src/terminal-host/client.ts'
import {
	type CreateResponse,
	type HelloResponse,
	TERMINAL_HOST_PROTOCOL,
	terminalHostPaths,
} from '../src/terminal-host/protocol.ts'

const {
	createTerminalHostMain,
	markerState,
	readMarkerFile,
	TerminalHostUnavailable,
	TerminalHostUncertain,
	TERMINAL_HOST_UNAVAILABLE_PREFIX,
	TERMINAL_HOST_UNCERTAIN_PREFIX,
	HOST_UNCERTAIN_KILL_DELAYS_MS,
	hostRestoreAction,
	hostUncertainAction,
	hostAbandonAction,
	warmOriginMatches,
} = hostModule as typeof import('../app/src/terminal-host-main.ts')
const { buildAttachArgs, buildSessionArgs, killSessionAt } = sessionsModule as typeof import('../app/src/sessions.ts')
const { dtachSocket, parseProcessRows, terminalForeground } = foregroundModule as ForegroundModule
const { attestByTree, holdsForeground, parseProcessTable, terminalShell } = attestModule as AttestModule
const { TerminalOpener, shellsBySocket } = openModule as typeof import('../app/src/terminal-open-main.ts')

const main = readFileSync(new URL('../app/src/main.ts', import.meta.url), 'utf8')

const MARKER = JSON.stringify({
	version: 1,
	installedAt: '2026-12-17T10:00:00.000Z',
	build: 'b1',
	designatedRequirement: 'identifier "dev.neumie.helm.terminal-host" and certificate leaf = H"00"',
	certificateSha1: '00',
})
const HELLO: HelloResponse = {
	ok: true,
	protocol: TERMINAL_HOST_PROTOCOL,
	pid: 4242,
	build: 'b1',
	executable: '/x/helm-terminal-host',
	fda: 'granted',
	roots: ['/tmp/helm-501'],
}
const PATHS = {
	installed: '/fake/.helm/terminal-host/installed.json',
	control: '/fake/.helm/terminal-host/control.sock',
}

function harness(
	overrides: {
		enabled?: boolean
		marker?: string | null
		hello?: () => Promise<HelloResponse>
		create?: () => Promise<CreateResponse>
	} = {},
) {
	let clock = 1_000_000
	let marker = overrides.marker === undefined ? MARKER : overrides.marker
	let markerReads = 0
	let hellos = 0
	let creates = 0
	const logs: string[] = []
	const scheduled: Array<() => void> = []
	const host = createTerminalHostMain({
		enabled: overrides.enabled ?? true,
		paths: PATHS,
		now: () => clock,
		readMarker: path => {
			assert.equal(path, PATHS.installed)
			markerReads++
			return marker
		},
		log: message => logs.push(message),
		schedule: callback => {
			scheduled.push(callback)
			return { cancel: () => undefined }
		},
		client: {
			hello: () => {
				hellos++
				return overrides.hello ? overrides.hello() : Promise.resolve(HELLO)
			},
			create: () => {
				creates++
				return overrides.create
					? overrides.create()
					: Promise.resolve({ ok: true, result: 'created', masterPid: 777 } satisfies CreateResponse)
			},
		},
	})
	return {
		host,
		logs,
		scheduled,
		tick: (ms: number) => {
			clock += ms
		},
		setMarker: (text: string | null) => {
			marker = text
		},
		counts: () => ({ markerReads, hellos, creates }),
	}
}

const CREATE = {
	socket: '/tmp/helm-501/abcd1234.sock',
	program: '/bin/zsh',
	args: ['-l'],
	env: { HOME: '/Users/op', TERM: 'xterm-256color', PWD: '/Users/op' },
	cwd: '/Users/op',
	gate: true,
}

test('routing is legacy unless this launch may use the host AND a valid install marker exists', () => {
	const disabled = harness({ enabled: false })
	assert.equal(disabled.host.routing(), 'legacy')
	assert.equal(disabled.counts().markerReads, 0, 'a harness/side-by-side launch never even reads the marker')
	assert.equal(disabled.host.status().legacyReason, 'disabled')

	assert.equal(harness({ marker: null }).host.routing(), 'legacy')
	assert.equal(harness({ marker: null }).host.status().legacyReason, 'not-installed')
	const invalid = harness({ marker: '{"version":2}' })
	assert.equal(invalid.host.routing(), 'legacy')
	assert.equal(invalid.host.status().legacyReason, 'invalid-marker')
	assert.equal(harness({ marker: 'not json' }).host.status().legacyReason, 'invalid-marker')
	assert.equal(harness().host.routing(), 'host')
	assert.equal(markerState(null), 'not-installed')
	assert.equal(markerState(MARKER), 'installed')
})

test('the marker is read live, at most once a second, so an install needs no Helm restart', () => {
	const h = harness({ marker: null })
	assert.equal(h.host.routing(), 'legacy')
	h.setMarker(MARKER)
	assert.equal(h.host.routing(), 'legacy', 'cached within a second')
	assert.equal(h.counts().markerReads, 1)
	h.tick(1_000)
	assert.equal(h.host.routing(), 'host')
	assert.equal(h.counts().markerReads, 2)
	h.setMarker(null)
	h.tick(1_000)
	assert.equal(h.host.routing(), 'legacy', 'an uninstall switches back just as live')
})

test('ensureReady: legacy asks nothing; a healthy hello is cached briefly; failures are definite and prefixed', async () => {
	const legacy = harness({ marker: null })
	assert.equal(await legacy.host.ensureReady(), null)
	assert.equal(legacy.counts().hellos, 0)

	const healthy = harness()
	assert.equal((await healthy.host.ensureReady())?.pid, 4242)
	await healthy.host.ensureReady()
	assert.equal(healthy.counts().hellos, 1, 'cached while healthy')
	healthy.tick(5_000)
	await healthy.host.ensureReady()
	assert.equal(healthy.counts().hellos, 2)
	assert.equal(healthy.host.status().health, 'ok')

	const down = harness({
		hello: () => Promise.reject(new TerminalHostError('unreachable', 'The terminal host is not running.')),
	})
	const error = await down.host.ensureReady().catch(e => e)
	assert.ok(error instanceof TerminalHostUnavailable)
	assert.equal(error.health, 'down')
	assert.equal(error.definite, true)
	assert.equal(error.message, `${TERMINAL_HOST_UNAVAILABLE_PREFIX}The terminal host is not running.`)
	assert.equal(down.host.status().health, 'down')
	assert.equal(down.scheduled.length, 1, 'an unhealthy host is checked again in the background')
	// Not cached while unhealthy: every new terminal asks again.
	await down.host.ensureReady().catch(() => undefined)
	assert.equal(down.counts().hellos, 2)

	const old = harness({ hello: () => Promise.resolve({ ...HELLO, protocol: TERMINAL_HOST_PROTOCOL + 1 }) })
	assert.equal((await old.host.ensureReady().catch(e => e)).health, 'incompatible')
	const noFda = harness({ hello: () => Promise.resolve({ ...HELLO, fda: 'denied' as const }) })
	assert.equal((await noFda.host.ensureReady().catch(e => e)).health, 'no-fda')
	assert.equal(noFda.host.status().health, 'no-fda')
	// An inconclusive probe does not block terminals; the status says so.
	const unknown = harness({
		hello: () => Promise.resolve({ ...HELLO, fda: 'unknown' as const, fdaDetail: 'probe failed' }),
	})
	assert.equal((await unknown.host.ensureReady())?.fda, 'unknown')
	assert.deepEqual(
		{ health: unknown.host.status().health, fda: unknown.host.status().fda, detail: unknown.host.status().detail },
		{ health: 'ok', fda: 'unknown', detail: 'probe failed' },
	)
})

test('retry asks the host once now and answers the status; legacy routing asks nothing', async () => {
	let up = false
	const h = harness({
		hello: () =>
			up
				? Promise.resolve(HELLO)
				: Promise.reject(new TerminalHostError('unreachable', 'The terminal host is not running.')),
	})
	assert.equal((await h.host.retry()).health, 'down', 'a failed hello is the answer, never a thrown error')
	assert.equal(h.counts().hellos, 1)
	assert.equal(h.counts().creates, 0, 'Retry never starts a terminal')
	up = true
	const changes: string[] = []
	h.host.onChange(status => changes.push(status.health))
	assert.equal((await h.host.retry()).health, 'ok')
	assert.deepEqual(changes, ['ok'], 'the recovery is also published to every listener')
	await h.host.retry()
	assert.equal(h.counts().hellos, 2, 'a healthy answer is reused, so repeated clicks do not hammer the host')

	const legacy = harness({ marker: null })
	assert.equal((await legacy.host.retry()).legacyReason, 'not-installed')
	assert.equal(legacy.counts().hellos, 0)
})

test('create maps client outcomes: unreachable/refused are definite, uncertain/malformed may have started a master', async () => {
	const ok = harness()
	assert.deepEqual(await ok.host.create(CREATE), { ok: true, result: 'created', masterPid: 777 })
	assert.equal(ok.counts().hellos, 1)

	const cases: Array<[TerminalHostError | Error, 'unavailable' | 'uncertain', string?]> = [
		[new TerminalHostError('unreachable', 'The terminal host is not running.'), 'unavailable', 'down'],
		[new TerminalHostError('refused', 'socket outside roots', 'root'), 'unavailable'],
		[new TerminalHostError('refused', 'protocol 2', 'version'), 'unavailable', 'incompatible'],
		[new TerminalHostError('refused', 'dtach failed', 'spawn'), 'unavailable'],
		[new TerminalHostError('uncertain', 'The terminal host did not answer in time.'), 'uncertain'],
		[new TerminalHostError('uncertain', 'ledger write failed', 'uncertain'), 'uncertain'],
		[new TerminalHostError('malformed', 'unreadable answer'), 'uncertain'],
		[new Error('boom'), 'uncertain'],
	]
	for (const [thrown, kind, health] of cases) {
		const h = harness({ create: () => Promise.reject(thrown) })
		const error = await h.host.create(CREATE).catch(e => e)
		if (kind === 'unavailable') {
			assert.ok(error instanceof TerminalHostUnavailable, thrown.message)
			assert.ok(error.message.startsWith(TERMINAL_HOST_UNAVAILABLE_PREFIX))
			if (health) assert.equal(h.host.status().health, health)
		} else {
			assert.ok(error instanceof TerminalHostUncertain, thrown.message)
			assert.ok(error.message.startsWith(TERMINAL_HOST_UNCERTAIN_PREFIX))
		}
	}
	// A host that is down refuses before any create is sent.
	const down = harness({ hello: () => Promise.reject(new TerminalHostError('unreachable', 'gone')) })
	assert.ok((await down.host.create(CREATE).catch(e => e)) instanceof TerminalHostUnavailable)
	assert.equal(down.counts().creates, 0)
	// Legacy routing never contacts the host, not even by mistake.
	const legacy = harness({ enabled: false })
	await assert.rejects(legacy.host.create(CREATE), /routing is not active/)
	assert.deepEqual(legacy.counts(), { markerReads: 0, hellos: 0, creates: 0 })
})

test('status changes are published once per change; start logs which routing applies, never the environment', async () => {
	const h = harness({ hello: () => Promise.reject(new TerminalHostError('unreachable', 'not running')) })
	const seen: string[] = []
	h.host.onChange(status => seen.push(`${status.routing}/${status.health}`))
	h.host.start()
	assert.deepEqual(h.logs, ['terminals start through the terminal host'])
	await new Promise(done => setImmediate(done))
	await h.host.ensureReady().catch(() => undefined)
	assert.deepEqual(seen, ['host/down'])
	assert.equal(h.host.status().detail, 'not running')

	const legacy = harness({ marker: null })
	legacy.host.start()
	assert.deepEqual(legacy.logs, ['terminals start in-process (dtach -A): the terminal host is not installed'])
	const disabled = harness({ enabled: false })
	disabled.host.start()
	assert.match(disabled.logs[0] ?? '', /never uses the live terminal host/)
	assert.equal(disabled.scheduled.length, 0, 'a launch that may never use the host does not even watch for it')
	// An install is noticed in the background.
	legacy.setMarker(MARKER)
	legacy.tick(30_000)
	const installed: string[] = []
	legacy.host.onChange(status => installed.push(status.routing))
	legacy.scheduled[0]?.()
	assert.deepEqual(installed.slice(0, 1), ['host'])
})

test('the default marker reader accepts only a small regular file', () => {
	const root = mkdtempSync('/tmp/hr-th-')
	try {
		assert.equal(readMarkerFile(join(root, 'missing.json')), null)
		assert.equal(readMarkerFile(root), null, 'a directory is not a marker')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
	assert.equal(terminalHostPaths('/Users/op').installed, '/Users/op/.helm/terminal-host/installed.json')
})

test('the real client reaches a host over its control socket (fake host in a private /tmp/hr-th-* root)', async () => {
	const root = mkdtempSync('/tmp/hr-th-')
	const control = join(root, 'c.sock')
	const requests: Array<{ op: string; env?: Record<string, string> }> = []
	const server: Server = createServer(socket => {
		let text = ''
		socket.on('data', chunk => {
			text += chunk.toString('utf8')
			const line = text.indexOf('\n')
			if (line < 0) return
			const request = JSON.parse(text.slice(0, line))
			requests.push(request)
			const answer =
				request.op === 'hello'
					? HELLO
					: request.op === 'create'
						? { ok: true, result: 'created', masterPid: 99 }
						: { ok: false, code: 'invalid', message: 'nope' }
			socket.end(`${JSON.stringify(answer)}\n`)
		})
	})
	await new Promise<void>(done => server.listen(control, done))
	try {
		const host = createTerminalHostMain({
			enabled: true,
			paths: { installed: join(root, 'installed.json'), control },
			readMarker: () => MARKER,
			log: () => undefined,
			client: new TerminalHostClient({ control }),
		})
		assert.deepEqual(await host.create(CREATE), { ok: true, result: 'created', masterPid: 99 })
		assert.deepEqual(
			requests.map(request => request.op),
			['hello', 'create'],
		)
		assert.deepEqual(requests[1]?.env, CREATE.env)
		// Nothing listening: definite, health down.
		const gone = createTerminalHostMain({
			enabled: true,
			paths: { installed: join(root, 'installed.json'), control: join(root, 'none.sock') },
			readMarker: () => MARKER,
			log: () => undefined,
		})
		const error = await gone.create(CREATE).catch(e => e)
		assert.ok(error instanceof TerminalHostUnavailable)
		assert.equal(gone.status().health, 'down')
	} finally {
		await new Promise(done => server.close(done))
		rmSync(root, { recursive: true, force: true })
	}
})

test('an attach-only client never creates or rebinds a master', () => {
	assert.deepEqual(buildAttachArgs('/tmp/helm-501/profiles/profile-0123456789ab/abcd1234.sock'), [
		'-a',
		'/tmp/helm-501/profiles/profile-0123456789ab/abcd1234.sock',
		'-E',
		'-r',
		'winch',
	])
	assert.equal(buildSessionArgs('abcd1234', '/bin/zsh')[0], '-A', 'legacy routing keeps -A')
})

test('killSessionAt acts only on the path it is given', async () => {
	const root = mkdtempSync('/tmp/hr-th-')
	const sock = join(root, 'k.sock')
	const server = createServer()
	await new Promise<void>(done => server.listen(sock, done))
	try {
		await killSessionAt(join(root, 'absent.sock'))
		assert.ok(existsSync(sock))
		// The only holder is this test process, which is always skipped; the socket file goes.
		await killSessionAt(sock)
		assert.equal(existsSync(sock), false)
	} finally {
		await new Promise(done => server.close(done))
		rmSync(root, { recursive: true, force: true })
	}
})

// A master the terminal host started, as `ps -A -ww -o pid=,ppid=,pgid=,tpgid=,args=` shows it: the host's
// transient `dtach -n` has exited, so the master (still named `dtach -n <sock> …`) belongs to launchd, its one
// child is the gate exec'd into the shell (same pid), and Electron's pty child is the `dtach -a` client.
const HOST_EXE = '/Users/op/.helm/terminal-host/HelmTerminalHost.app/Contents/MacOS/helm-terminal-host'
const SOCK = '/tmp/helm-501/c0ffee00.sock'
const HOST_PS = `    1     0     1     0 /sbin/launchd
  500     1   500     0 ${HOST_EXE} serve
 7182     1  7182     0 /Applications/Helm.app/Contents/MacOS/Helm
 7300  7182  7300  7300 /opt/homebrew/bin/dtach -a ${SOCK} -E -r winch
 7201     1  7201     0 /opt/homebrew/bin/dtach -n ${SOCK} -E -r winch ${HOST_EXE} gate --wait-ms 10000 --rlimit-nofile 1048575 -- /bin/zsh -l
 7202  7201  7202 23568 /bin/zsh -l
23568  7202 23568 23568 claude --resume
`

test('the foreground probe finds the shell under a host-started (-n) master', () => {
	const rows = parseProcessRows(HOST_PS)
	assert.equal(dtachSocket(rows[4]?.args ?? ''), SOCK, '-n master')
	assert.equal(dtachSocket(rows[3]?.args ?? ''), SOCK, '-a client')
	assert.equal(dtachSocket(`${HOST_EXE} gate --wait-ms 10000 -- /bin/zsh -l`), null, 'the gate is not dtach')
	assert.deepEqual(terminalForeground(rows, 7300, true), { shell: false, pgid: 23568 })
	// Before the gate execs the shell, its process is still the master's one non-dtach child.
	const gating = parseProcessRows(
		HOST_PS.replace(' 7202  7201  7202 23568 /bin/zsh -l', ` 7202  7201  7202  7202 ${HOST_EXE} gate -- /bin/zsh -l`),
	)
	assert.deepEqual(terminalForeground(gating, 7300, true), { shell: true, pgid: 7202 })
})

test('Claude process attestation accepts a claude started by the shell of a host-started master', () => {
	const at = 'Thu Dec 17 10:00:00 2026'
	const table = parseProcessTable(
		HOST_PS.split('\n')
			.filter(Boolean)
			.map(line => {
				const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/.exec(line)
				return match ? `${match[1]} ${match[2]} ${match[3]} ${match[4]} ${at} ${match[5]}` : ''
			})
			.join('\n'),
	)
	assert.equal(terminalShell(table, SOCK)?.pid, 7202)
	assert.deepEqual(attestByTree(table, 23568, SOCK), { ok: true, start: at })
	// The shell itself, or the gate's own pid naming itself, is never a claude.
	assert.equal(attestByTree(table, 7202, SOCK).ok, false)
	assert.equal(holdsForeground(table, 23568, at, SOCK), true)
})

test('helm term open finds the shell pid under a host-started master', () => {
	const table = new Map(parseProcessRows(HOST_PS).map(row => [row.pid, { ppid: row.ppid, command: row.args }] as const))
	assert.deepEqual([...shellsBySocket(table, [SOCK])], [[SOCK, 7202]])
})

class Registry {
	readonly rows = new Map<string, { createdAt: string; customName?: string }>()
	add(id: string) {
		this.rows.set(id, { createdAt: new Date().toISOString() })
	}
	remove(id: string) {
		this.rows.delete(id)
	}
	setCustomName(id: string, name: string | null) {
		const row = this.rows.get(id)
		if (row && name) row.customName = name
	}
	ids() {
		return [...this.rows.keys()]
	}
	get(id: string) {
		return this.rows.get(id)
	}
}

test('helm term open: an unanswered host create with an unclear socket says it may run, and leaves no row', async () => {
	const registry = new Registry()
	const sent: string[] = []
	const opener = new TerminalOpener({
		profile: () => ({ id: 'work', token: 'work:0' }),
		allowsToken: token => token === 'work:0',
		registry: () => registry,
		socketPath: id => `/tmp/hr-th-x/${id}.sock`,
		isValidSessionId: id => /^[a-z0-9-]{1,64}$/i.test(id),
		transferAllows: () => true,
		newSessionId: () => 's0000000',
		shell: () => '/bin/zsh',
		openInRenderer: open => {
			sent.push(open.sessionId)
			return true
		},
		focusWindow: () => undefined,
		probe: async () => 'unknown',
		processes: async () => null,
		cwds: async () => new Map(),
		sleep: async () => undefined,
		timeoutMs: 5_000,
	})
	const opening = opener.open({ action: 'term-open', cwd: '/tmp' }, new AbortController().signal)
	for (let tries = 0; sent.length === 0; tries++) {
		if (tries > 200) assert.fail('never sent')
		await new Promise(done => setTimeout(done, 2))
	}
	assert.ok(opener.take('s0000000', 'work'))
	opener.uncertain('s0000000')
	await assert.rejects(opening, /may be running\. Check helm term ls/)
	// main kills whatever starts for it by its path, so the row must not come back later as a plain shell.
	assert.equal(registry.rows.size, 0)
	assert.equal(opener.withdrawn('s0000000'), true)
	// Only a taken launch can be uncertain.
	opener.uncertain('s9999999')
})

// main.ts is Electron-only; its host wiring is held by source text (as the other main.ts tests do).
function between(source: string, start: string, end: string): string {
	const from = source.indexOf(start)
	const to = source.indexOf(end, from + start.length)
	assert.ok(from >= 0 && to > from, `missing ${start} … ${end}`)
	return source.slice(from, to)
}

test('main: host routing creates through the host, captures profile + socket before awaiting and attaches with -a', () => {
	const spawn = between(main, "ipcMain.handle('pty:spawn'", "ipcMain.on('pty:write'")
	const handler = between(spawn, "ipcMain.handle('pty:spawn'", 'async function spawnHostPty')
	// Routing is decided before any await and the host branch comes before the legacy `dtach -A` code.
	assert.ok(handler.indexOf('terminalHost.routing()') < handler.indexOf('await sessions.probeSocket'))
	assert.ok(
		handler.indexOf("if (routing === 'host') return spawnHostPty") < handler.indexOf('sessions.buildSessionArgs('),
	)
	const host = between(main, 'async function spawnHostPty', '// The input-mode guard')
	assert.doesNotMatch(host, /buildSessionArgs|sessions\.socketPath\(|sessions\.killSession\(|'-A'/)
	assert.doesNotMatch(host, /defaultShell\(\), \['-l'\]\)|pty\.spawn\(shell/, 'never a plain non-persistent shell')
	assert.ok(
		host.indexOf('sessions.socketPathForProfile(owningProfile, sessionId)') <
			host.indexOf('await sessions.probeSocket'),
	)
	assert.match(host, /pty\.spawn\(support\.dtach, sessions\.buildAttachArgs\(socket\)/)
	assert.match(host, /sessions\.killSessionAt\(socket\)/)
	assert.match(host, /terminalOpener\.uncertain\(sessionId\)/)
	// After every await: gate, profile and admission again.
	assert.match(host, /sessionIpcGate\.require\(args\.profileToken\)/)
	assert.match(
		host,
		/sessionProfileId === owningProfile &&\s+getSessionSupport\(\) === support &&\s+ordinarySessionAllowed\(sessionId, owningProfile\)/,
	)
	assert.match(
		host,
		/publishOrdinaryPty\(event, args, proc, sessionId, owningProfile, support, undefined, attached, true\)/,
	)

	const warm = between(main, 'async function spawnHostWarm', 'function killAllPtyClients')
	assert.ok(
		warm.indexOf('sessions.socketPathForProfile(owningProfile, sessionId)') < warm.indexOf('await terminalHost.create'),
	)
	assert.match(warm, /sessions\.buildAttachArgs\(socket\)/)
	assert.doesNotMatch(warm, /buildSessionArgs|sessions\.killSession\(/)
	assert.match(main, /if \(terminalHost\.routing\(\) === 'host'\) return spawnHostWarm\(/)
	// The create carries the environment node-pty would have given the shell.
	const input = between(main, 'function hostCreateInput', 'function killAllPtyClients')
	assert.match(input, /env\.PWD = cwd/)
	assert.match(input, /env\.TERM = 'xterm-256color'/)
	assert.match(input, /gate: true/)
})

test('main: a -a client that never attached is not the end of its session', () => {
	const publish = between(main, 'function publishOrdinaryPty', "ipcMain.handle('pty:spawn'")
	assert.match(publish, /const attachFailed = selfEntry\?\.attachPending === true && exitCode !== 0/)
	assert.match(publish, /if \(selfExit && !attachFailed && sessionId && support/)
	assert.match(main, /const DTACH_ATTACH_CLEAR = '\\x1b\[H\\x1b\[J'/)
})

test('main: the read-only status IPC is gated like every session IPC', () => {
	assert.match(
		main,
		/ipcMain\.handle\('terminal-host:status', \(_event, profileToken: unknown\) =>\s*sessionIpcGate\.handle\(profileToken, null, \(\) => terminalHost\.status\(\)\),/,
	)
	assert.match(
		main,
		/ipcMain\.handle\('terminal-host:retry', \(_event, profileToken: unknown\) =>\s*sessionIpcGate\.handle\(profileToken, null, \(\) => terminalHost\.retry\(\)\),/,
	)
	assert.match(main, /sendToLiveRenderer\(win\.webContents, 'terminal-host:changed', status, sessionProfileToken\(\)\)/)
	assert.match(main, /execFile\('\/bin\/sh', \['-c', 'ulimit -Sn'\]/)
})

test('pty:spawn host decisions: restore attaches only to a live socket, otherwise asks the host', () => {
	assert.equal(hostRestoreAction('live'), 'attach')
	assert.equal(hostRestoreAction('dead'), 'create')
	assert.equal(hostRestoreAction('unknown'), 'create', 'the host answers existing for live and replaces only dead')
})

test('pty:spawn host decisions: an unanswered create kills only ids this call owns, never a restored session', () => {
	for (const kind of ['fresh', 'restore', 'launch'] as const)
		assert.deepEqual(hostUncertainAction(kind, 'live'), { action: 'attach' })
	assert.deepEqual(hostUncertainAction('restore', 'dead'), { action: 'fail', kill: false, report: null })
	assert.deepEqual(hostUncertainAction('restore', 'unknown'), { action: 'fail', kill: false, report: null })
	assert.deepEqual(hostUncertainAction('fresh', 'dead'), { action: 'fail', kill: true, report: null })
	assert.deepEqual(hostUncertainAction('fresh', 'unknown'), { action: 'fail', kill: true, report: null })
	// helm term open: only an unclear socket may still be running; a dead one is a definite failure.
	assert.deepEqual(hostUncertainAction('launch', 'unknown'), { action: 'fail', kill: true, report: 'uncertain' })
	assert.deepEqual(hostUncertainAction('launch', 'dead'), { action: 'fail', kill: true, report: 'failed' })
	assert.deepEqual([...HOST_UNCERTAIN_KILL_DELAYS_MS], [0, 15_000, 45_000])
})

test('pty:spawn host decisions: a failed re-check never kills a restored master, nor a master it did not create', () => {
	for (const outcome of [
		{ answered: 'created' as const },
		{ answered: 'existing' as const },
		{ uncertain: 'live' as const },
	])
		assert.equal(hostAbandonAction('restore', outcome), 'keep')
	for (const kind of ['fresh', 'launch'] as const) {
		assert.equal(hostAbandonAction(kind, { answered: 'created' }), 'kill')
		assert.equal(hostAbandonAction(kind, { answered: 'existing' }), 'warn')
		assert.equal(hostAbandonAction(kind, { uncertain: 'live' }), 'kill')
	}
})

test('a warm shell serves a spawn only under the routing it was made for', () => {
	assert.equal(warmOriginMatches(true, 'host'), true)
	assert.equal(warmOriginMatches(false, 'legacy'), true)
	assert.equal(warmOriginMatches(true, 'legacy'), false)
	assert.equal(warmOriginMatches(false, 'host'), false)
})

test('a marker flip seen by any routing() read is published at once (not only on the background timer)', async () => {
	const h = harness({ marker: null })
	h.host.start()
	const seen: string[] = []
	h.host.onChange(status => seen.push(status.routing))
	h.setMarker(MARKER)
	h.tick(1_000)
	assert.equal(h.host.routing(), 'host')
	assert.equal(h.host.routing(), 'host')
	assert.deepEqual(seen, [], 'never re-enters a listener from inside routing()')
	await Promise.resolve()
	assert.deepEqual(seen.slice(0, 1), ['host'])
	assert.equal(seen.filter(routing => routing === 'host').length >= 1, true)
	const before = seen.length
	h.setMarker(null)
	h.tick(1_000)
	assert.equal(h.host.routing(), 'legacy')
	await Promise.resolve()
	assert.equal(seen[before], 'legacy')
	// No flip, no publish.
	h.tick(1_000)
	h.host.routing()
	await Promise.resolve()
	assert.equal(seen.length, before + 1)
	h.host.dispose()
})

test('main: a fresh host terminal gets its row only after the create and the last re-check', () => {
	const host = between(main, 'async function spawnHostPty', '// The input-mode guard')
	const create = host.indexOf('await terminalHost.create(')
	const lastRecheck = host.lastIndexOf('if (!recheck())')
	const add = host.indexOf('support.registry.add(sessionId)')
	assert.ok(create > 0 && lastRecheck > create && add > lastRecheck, 'create, re-check, then the row')
	assert.equal(host.split('support.registry.add(').length, 2, 'exactly one row write')
	assert.doesNotMatch(host, /registry\.remove\(/, 'no row to remove: none exists before the commit')
	// No await between the last re-check and the row.
	assert.doesNotMatch(host.slice(lastRecheck, add), /await /)
	assert.match(host, /if \(kind === 'fresh'\) support\.registry\.add\(sessionId\)/)
	// The re-check also pins the session support, so the row lands in the profile it was made for.
	assert.match(host, /getSessionSupport\(\) === support/)
})

test('main: a failed re-check follows hostAbandonAction (a restored master is never killed)', () => {
	const host = between(main, 'async function spawnHostPty', '// The input-mode guard')
	const recheckFailed = between(host, 'if (!recheck()) {\n\t\t\tconst abandon', 'throw profileChanged()')
	assert.match(recheckFailed, /hostAbandonAction\(kind, outcome\)/)
	assert.match(recheckFailed, /if \(abandon === 'kill'\) void sessions\.killSessionAt\(socket\)/)
	assert.equal(recheckFailed.split('killSessionAt').length, 2, 'the only kill is the abandon action')
	// pty.spawn failure: never a restored master either.
	assert.match(host, /if \(kind !== 'restore'\) void sessions\.killSessionAt\(socket\)/)
})

test('main: an unanswered create re-probes, then attaches, or kills now and later, or reports', () => {
	const host = between(main, 'async function spawnHostPty', '// The input-mode guard')
	assert.match(host, /const next = hostUncertainAction\(kind, probe\)/)
	assert.match(host, /if \(next\.kill\) killHostSocketNowAndLater\(socket\)/)
	assert.match(host, /if \(next\.report === 'uncertain'\) terminalOpener\.uncertain\(sessionId\)/)
	assert.match(host, /hostRestoreAction\(probe\) === 'create'/)
	const later = between(main, 'function killHostSocketNowAndLater', '// The input-mode guard')
	assert.match(later, /HOST_UNCERTAIN_KILL_DELAYS_MS/)
	assert.match(later, /\.unref\(\)/)
	const warm = between(main, 'async function spawnHostWarm', 'function killAllPtyClients')
	assert.match(warm, /if \(isTerminalHostUncertain\(error\)\) killHostSocketNowAndLater\(socket\)/)
})

test('main: a warm shell made under the other routing is killed and the spawn falls through', () => {
	const spawn = between(main, "ipcMain.handle('pty:spawn'", 'async function spawnHostPty')
	assert.match(spawn, /if \(!proc \|\| !warmOriginMatches\(warmSocket !== undefined, routing\)\) \{/)
	const claim = between(spawn, 'warmOriginMatches(', "if (routing === 'host') return spawnHostPty")
	assert.ok(
		claim.indexOf('sessions.killSessionAt(warmSocket) : sessions.killSession(claimed.sessionId)') <
			claim.indexOf('support.registry.add(claimed.sessionId)'),
	)
	// Routing is read before the claim, so the check compares against the routing this spawn uses.
	assert.ok(spawn.indexOf('const routing = terminalHost.routing()') < spawn.indexOf('warmTerminals.claim('))
})

test('main + preload: a -a client that never attached says so in its exit', () => {
	const publish = between(main, 'function publishOrdinaryPty', "ipcMain.handle('pty:spawn'")
	assert.match(publish, /\.\.\.\(attachFailed \? \[\{ attachFailed: true \} satisfies PtyExitDetail\] : \[\]\)/)
	const preload = readFileSync(new URL('../app/src/preload.ts', import.meta.url), 'utf8')
	assert.match(preload, /if \(detail\?\.attachFailed === true\) listener\(id, exitCode, \{ attachFailed: true \}\)/)
})
