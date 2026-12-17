// Native terminal host (native/terminal-host): builds the Swift binary into a temp dir and runs its own
// `serve` instance on a private control socket and a short `/tmp/hr-th-*` root. Never touches the live
// /tmp/helm-<uid> sockets, ~/.helm/terminal-host or launchd. Cleanup signals only dtach masters whose argv
// names this test's roots, and the serve processes this test started.

import assert from 'node:assert/strict'
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
	constants,
	accessSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { TERMINAL_HOST_NATIVE_PROTOCOL, buildTerminalHost } from '../scripts/build-terminal-host.mjs'
import { TerminalHostClient, TerminalHostError } from '../src/terminal-host/client.js'
import {
	FDA_STATES,
	TERMINAL_HOST_PROTOCOL,
	createResponseSchema,
	helloResponseSchema,
	listResponseSchema,
	lookupResponseSchema,
} from '../src/terminal-host/protocol.js'

const execFileAsync = promisify(execFile)

function which(name: string): string | null {
	try {
		return execFileSync('/usr/bin/which', [name], { encoding: 'utf8' }).trim() || null
	} catch {
		return null
	}
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK)
		return true
	} catch {
		return false
	}
}

const DTACH = ['/opt/homebrew/bin/dtach', '/usr/local/bin/dtach'].find(executable) ?? null
const SWIFTC = process.platform === 'darwin' ? which('swiftc') : null
const PYTHON = process.platform === 'darwin' ? which('python3') : null
const skipReason =
	process.platform !== 'darwin'
		? 'terminal host is macOS-only'
		: !SWIFTC
			? 'swiftc is not installed'
			: !DTACH
				? 'dtach is not installed in /opt/homebrew/bin or /usr/local/bin'
				: false
const noPython = PYTHON ? false : 'python3 is needed to attach a client through a pty'
const CC = process.platform === 'darwin' ? which('cc') : null
const noCc = CC ? false : 'cc is needed to build the fake dtach launcher'

const BASE_ENV = {
	PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
	HOME: process.env.HOME ?? '/tmp',
	LANG: 'en_US.UTF-8',
	TERM: 'xterm-256color',
}

function shortId(): string {
	return randomBytes(3).toString('hex')
}

async function waitFor<T>(what: string, fn: () => T | null | undefined | Promise<T | null | undefined>, ms = 10_000) {
	const deadline = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value !== null && value !== undefined && value !== false) return value as T
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
		await new Promise(r => setTimeout(r, 50))
	}
}

function rawRequest(control: string, line: string, timeoutMs = 20_000): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ path: control })
		let buffer = ''
		const timer = setTimeout(() => {
			socket.destroy()
			reject(new Error('host did not answer'))
		}, timeoutMs)
		socket.on('connect', () => socket.write(line))
		socket.on('data', data => {
			buffer += data
			const newline = buffer.indexOf('\n')
			if (newline >= 0) {
				clearTimeout(timer)
				socket.destroy()
				resolve(JSON.parse(buffer.slice(0, newline)))
			}
		})
		socket.on('error', error => {
			clearTimeout(timer)
			reject(error)
		})
		socket.on('end', () => {
			if (!buffer.includes('\n')) {
				clearTimeout(timer)
				reject(new Error(`host closed without an answer: ${buffer}`))
			}
		})
	})
}

async function psField(pid: number, field: string): Promise<string> {
	const { stdout } = await execFileAsync('/bin/ps', ['-ww', '-o', `${field}=`, '-p', String(pid)])
	return stdout.trim()
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

const ATTACH_SCRIPT = `
import os, pty, sys, fcntl, termios, struct, select, time, signal
dtach, sock, marker, timeout = sys.argv[1], sys.argv[2], sys.argv[3].encode(), float(sys.argv[4])
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
    os.execv(dtach, [dtach, '-a', sock, '-E', '-r', 'winch'])
out = b''
end = time.time() + timeout
while time.time() < end and marker not in out:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        out += data
for sig in (signal.SIGTERM, signal.SIGKILL):
    try:
        os.kill(pid, sig)
    except OSError:
        pass
    deadline = time.time() + 2
    done = False
    while time.time() < deadline:
        if os.waitpid(pid, os.WNOHANG)[0] == pid:
            done = True
            break
        time.sleep(0.05)
    if done:
        break
sys.stdout.write(out.decode('utf-8', 'replace'))
`

/** Attach a real `dtach -a` client through a 40x120 pty; returns everything it printed until `marker`. */
async function attach(socket: string, marker: string, timeoutSec = 20): Promise<string> {
	const { stdout } = await execFileAsync(
		PYTHON as string,
		['-I', '-c', ATTACH_SCRIPT, DTACH as string, socket, marker, String(timeoutSec)],
		{ timeout: (timeoutSec + 10) * 1000, maxBuffer: 4 * 1024 * 1024 },
	)
	return stdout.replace(/\r/g, '')
}

const SIGNAL_CHECK = `
import signal, sys, time
skip = {signal.SIGPIPE, signal.SIGXFSZ, signal.SIGINT, signal.SIGKILL, signal.SIGSTOP}
ignored = [s.name for s in signal.Signals if s not in skip and signal.getsignal(s) == signal.SIG_IGN]
blocked = sorted(int(s) for s in signal.pthread_sigmask(signal.SIG_BLOCK, []))
print('IGNORED=' + ','.join(ignored))
print('BLOCKED=' + ','.join(str(s) for s in blocked))
print('CHECK-DONE')
sys.stdout.flush()
time.sleep(600)
`

interface Serve {
	child: ChildProcess
	control: string
	lock: string
	ledger: string
	log: () => string
}

describe('native terminal host', { skip: skipReason }, () => {
	let work = ''
	let bin = ''
	let build = ''
	let root = ''
	let root2 = ''
	let root3 = ''
	let serve: Serve
	const serves: Serve[] = []
	let client: TerminalHostClient

	function startServe(name: string, roots: string[], extra: string[] = []): Serve {
		const dir = join(work, name)
		const control = join(dir, 'c.sock')
		const lock = join(dir, 'host.lock')
		const ledger = join(dir, 'created.jsonl')
		const args = ['serve', '--control', control, '--lock', lock, '--ledger', ledger, ...extra]
		for (const r of roots) args.push('--root', r)
		const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
		let log = ''
		child.stderr?.on('data', data => {
			log += data
		})
		const result: Serve = { child, control, lock, ledger, log: () => log }
		serves.push(result)
		return result
	}

	async function ready(s: Serve) {
		const c = new TerminalHostClient({ control: s.control })
		await waitFor('the host to answer hello', async () => {
			try {
				return await c.hello()
			} catch {
				return null
			}
		})
	}

	before(async () => {
		work = mkdtempSync('/tmp/hr-thw-')
		root = `/tmp/hr-th-${shortId()}`
		root2 = `/tmp/hr-th-${shortId()}`
		root3 = `/tmp/hr-th-${shortId()}`
		const built = await buildTerminalHost({ outDir: join(work, 'build') })
		bin = built.executable
		build = built.build
		serve = startServe('main', [root])
		await ready(serve)
		client = new TerminalHostClient({ control: serve.control, createTimeoutMs: 20_000, timeoutMs: 10_000 })
	})

	after(async () => {
		// Only masters this test created: their argv names one of its roots.
		try {
			const { stdout } = await execFileAsync('/bin/ps', ['-axww', '-o', 'pid=,command='])
			for (const line of stdout.split('\n')) {
				const match = /^\s*(\d+)\s+(.*)$/.exec(line)
				if (!match) continue
				const command = match[2]
				// -n: host masters and the fake launcher's masters; -A: the legacy master started below.
				if (!/\bdtach -[nA] /.test(command)) continue
				if (![root, root2, root3].some(r => command.includes(`${r}/`))) continue
				try {
					process.kill(Number(match[1]), 'SIGTERM')
				} catch {}
			}
		} catch {}
		for (const s of serves) s.child.kill('SIGTERM')
		await new Promise(r => setTimeout(r, 300))
		for (const dir of [root, root2, root3, work]) if (dir) rmSync(dir, { recursive: true, force: true })
	})

	test('build reports the shared protocol', () => {
		assert.equal(TERMINAL_HOST_NATIVE_PROTOCOL, TERMINAL_HOST_PROTOCOL)
		assert.match(build, /^[0-9a-f]{16}$/)
		const version = JSON.parse(execFileSync(bin, ['version'], { encoding: 'utf8' }))
		assert.deepEqual(version, { protocol: TERMINAL_HOST_PROTOCOL, build })
	})

	test('hello answers with protocol, build, executable, FDA state and roots', async () => {
		const hello = helloResponseSchema.parse(await client.hello())
		assert.equal(hello.protocol, TERMINAL_HOST_PROTOCOL)
		assert.equal(hello.pid, serve.child.pid)
		assert.equal(hello.build, build)
		assert.equal(hello.executable, realpathSync(bin))
		assert.ok((FDA_STATES as readonly string[]).includes(hello.fda))
		assert.deepEqual(hello.roots, [root])
		// hello is answered whatever version the request names.
		const other = await rawRequest(serve.control, '{"v":99,"op":"hello"}\n')
		assert.equal(other.ok, true)
		assert.equal(other.protocol, TERMINAL_HOST_PROTOCOL)
	})

	test('version, bad JSON and unknown ops are refused', async () => {
		const version = await rawRequest(serve.control, '{"v":2,"op":"list"}\n')
		assert.equal(version.ok, false)
		assert.equal(version.code, 'version')
		assert.equal((await rawRequest(serve.control, 'not json\n')).code, 'invalid')
		assert.equal((await rawRequest(serve.control, '[1,2]\n')).code, 'invalid')
		assert.equal((await rawRequest(serve.control, '{"v":1,"op":"explode"}\n')).code, 'invalid')
	})

	test('control socket is private', () => {
		assert.equal(statSync(serve.control).mode & 0o777, 0o600)
		assert.equal(statSync(join(work, 'main')).mode & 0o777, 0o700)
	})

	test('a second serve with the same lock exits 75', async () => {
		const second = spawn(
			bin,
			['serve', '--control', serve.control, '--lock', serve.lock, '--ledger', serve.ledger, '--root', root],
			{ stdio: 'ignore' },
		)
		const code = await new Promise<number | null>(resolve => second.once('exit', resolve))
		assert.equal(code, 75)
		// The running host still answers on its socket.
		assert.equal((await client.hello()).pid, serve.child.pid)
	})

	test('sockets outside the roots or with bad names are refused before anything starts', async () => {
		const base = { program: '/bin/sh', args: ['-c', 'exit 0'], env: BASE_ENV, cwd: '/tmp', gate: false }
		const bad = [
			`/tmp/hr-th-other-${shortId()}/a.sock`,
			`${root}/a b.sock`,
			`${root}/a.socket`,
			`${root}/../escape.sock`,
			`${root}/sub/a.sock`,
			`${root}/profiles/Work/a.sock`,
			`${root}/profiles/profile-0123/a.sock`,
			`${root}/profiles/work/x/a.sock`,
			`${root}/${'a'.repeat(65)}.sock`,
			`${root}/${'a'.repeat(100)}.sock`,
			'relative/a.sock',
		]
		for (const socket of bad) {
			await assert.rejects(client.create({ ...base, socket }), (error: unknown) => {
				assert.ok(error instanceof TerminalHostError)
				assert.equal(error.kind, 'refused')
				assert.equal(error.code, 'root', socket)
				return true
			})
		}
		const socket = `${root}/inv-${shortId()}.sock`
		const invalid: Record<string, unknown>[] = [
			{ program: 'sh' },
			{ program: '/no/such/program' },
			{ cwd: 'tmp' },
			{ cwd: '/no/such/dir' },
			{ env: { 'A=B': 'x' } },
			{ env: { A: 'x\0y' } },
			{ env: { A: 1 } },
			{ args: 'x' },
			{ args: ['a\0b'] },
			{ gate: 'yes' },
			{ rlimitNofile: 0 },
			{ rlimitNofile: 1.5 },
		]
		for (const change of invalid) {
			const response = await rawRequest(
				serve.control,
				`${JSON.stringify({ v: 1, op: 'create', socket, ...base, ...change })}\n`,
			)
			assert.equal(response.ok, false, JSON.stringify(change))
			assert.equal(response.code, 'invalid', JSON.stringify(change))
		}
		assert.equal(existsSync(socket), false)
	})

	test(
		'gated create waits for the first client: first output, size, termios and process state',
		{
			skip: noPython,
		},
		async () => {
			const socket = `${root}/gate-${shortId()}.sock`
			const script =
				'echo FIRST-LINE; echo "PID=$$"; echo "SIZE=$(stty size)"; ' +
				'stty -a | tr " " "\\n" | grep -qx iutf8 && echo IUTF8=on; ' +
				'echo "UMASK=$(umask)"; echo "NOFILE=$(ulimit -n)"; exec "$1" -I -c "$2"'
			const created = createResponseSchema.parse(
				await client.create({
					socket,
					program: '/bin/sh',
					args: ['-c', script, 'sh', PYTHON as string, SIGNAL_CHECK],
					env: BASE_ENV,
					cwd: '/tmp',
					gate: true,
					rlimitNofile: 777,
				}),
			)
			assert.equal(created.result, 'created')
			assert.ok(created.masterPid)
			assert.equal(statSync(root).mode & 0o777, 0o700)

			const raw = await attach(socket, 'CHECK-DONE')
			// dtach's attach client writes home + erase-below as its first output on every attach.
			const ESC = String.fromCharCode(27)
			const output = raw.startsWith(`${ESC}[H${ESC}[J`) ? raw.slice(6) : raw
			const lines = output.split('\n').map(line => line.trim())
			// The program started only once a client was attached, so its very first line is not lost.
			assert.equal(lines[0], 'FIRST-LINE', raw)
			assert.ok(lines.includes('SIZE=40 120'), output)
			assert.ok(lines.includes('IUTF8=on'), output)
			assert.ok(lines.includes('UMASK=0022'), output)
			assert.ok(lines.includes('NOFILE=777'), output)
			assert.ok(lines.includes('IGNORED='), output)
			assert.ok(lines.includes('BLOCKED='), output)
			const shellPid = Number(/PID=(\d+)/.exec(output)?.[1])
			assert.ok(shellPid > 0)

			// The shell (now python, same pid) is the master's direct child; the master is `dtach -n <socket>`.
			assert.equal(Number(await psField(shellPid, 'ppid')), created.masterPid)
			const masterArgs = await psField(created.masterPid as number, 'command')
			assert.ok(masterArgs.startsWith(`${DTACH} -n ${socket} -E -r winch `), masterArgs)
			assert.ok(masterArgs.includes(' gate --rlimit-nofile 777 -- /bin/sh -c '), masterArgs)
			assert.equal(await psField(shellPid, 'sigmask'), '0')

			const looked = lookupResponseSchema.parse(await client.lookup(socket))
			assert.equal(looked.state, 'live')
			assert.equal(looked.masterPid, created.masterPid)
			assert.equal(looked.ledger?.masterPid, created.masterPid)
			assert.equal(looked.ledger?.hostPid, serve.child.pid)
			assert.equal(looked.ledger?.hostBuild, build)

			// Idempotent: the same socket answers `existing` with the same master.
			const again = await client.create({
				socket,
				program: '/bin/sh',
				args: ['-c', 'exit 3'],
				env: BASE_ENV,
				cwd: '/tmp',
				gate: true,
			})
			assert.deepEqual(again, { ok: true, result: 'existing', masterPid: created.masterPid })
		},
	)

	test('gate=false runs the program at once, with exactly the requested environment and cwd', async () => {
		const socket = `${root}/nogate-${shortId()}.sock`
		const out = join(work, `env-${shortId()}`)
		const env = { ...BASE_ENV, HELM_TEST_MARK: 'a b=c' }
		const created = await client.create({
			socket,
			program: '/bin/sh',
			args: ['-c', 'env > "$1.tmp"; pwd >> "$1.tmp"; mv "$1.tmp" "$1"; exec sleep 600', 'sh', out],
			env,
			cwd: work,
			gate: false,
		})
		assert.equal(created.result, 'created')
		const text = await waitFor('the program to run without a client', () =>
			existsSync(out) ? readFileSync(out, 'utf8') : null,
		)
		const lines = text.trim().split('\n')
		const cwd = lines.pop()
		assert.equal(cwd && realpathSync(cwd), realpathSync(work))
		const seen = new Map(lines.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
		for (const [key, value] of Object.entries(env)) assert.equal(seen.get(key), value, key)
		// Only what sh itself adds, nothing from the host or dtach.
		for (const key of seen.keys()) assert.ok(key in env || ['PWD', 'SHLVL', '_', 'OLDPWD'].includes(key), key)
		const masterArgs = await psField(created.masterPid as number, 'command')
		assert.ok(masterArgs.startsWith(`${DTACH} -n ${socket} -E -r winch /bin/sh -c `), masterArgs)
	})

	test('profile sockets get private profile directories', async () => {
		const profile = 'profile-0123456789ab'
		const socket = `${root}/profiles/${profile}/p-${shortId()}.sock`
		const created = await client.create({
			socket,
			program: '/bin/sh',
			args: ['-c', 'exec sleep 600'],
			env: BASE_ENV,
			cwd: '/tmp',
			gate: false,
		})
		assert.equal(created.result, 'created')
		assert.equal(statSync(`${root}/profiles`).mode & 0o777, 0o700)
		assert.equal(statSync(`${root}/profiles/${profile}`).mode & 0o777, 0o700)
	})

	test('lookup and list follow masters through exit, kill and a stale socket file', async () => {
		const absent = `${root}/absent-${shortId()}.sock`
		const nothing = lookupResponseSchema.parse(await client.lookup(absent))
		assert.equal(nothing.state, 'absent')
		assert.equal(nothing.masterPid, null)
		assert.equal(nothing.ledger, null)
		await assert.rejects(client.lookup('/tmp/elsewhere.sock'), (error: unknown) => {
			assert.ok(error instanceof TerminalHostError)
			assert.equal(error.code, 'root')
			return true
		})

		const term = `${root}/term-${shortId()}.sock`
		const stale = `${root}/stale-${shortId()}.sock`
		const opts = { program: '/bin/sh', args: ['-c', 'exec sleep 600'], env: BASE_ENV, cwd: '/tmp', gate: false }
		const a = await client.create({ ...opts, socket: term })
		const b = await client.create({ ...opts, socket: stale })
		const listed = listResponseSchema.parse(await client.list())
		const sockets = listed.entries.map(entry => entry.socket)
		assert.ok(sockets.includes(term) && sockets.includes(stale))

		// SIGTERM: dtach removes its socket.
		process.kill(a.masterPid as number, 'SIGTERM')
		await waitFor('the master to exit', () => !alive(a.masterPid as number))
		await waitFor('the socket to be absent', async () => (await client.lookup(term)).state === 'absent')
		const afterTerm = listResponseSchema.parse(await client.list())
		assert.ok(!afterTerm.entries.some(entry => entry.socket === term))
		assert.equal((await client.lookup(term)).ledger?.masterPid, a.masterPid)

		// SIGKILL leaves the socket file behind: provably dead (ECONNREFUSED, no master).
		process.kill(b.masterPid as number, 'SIGKILL')
		await waitFor('the master to exit', () => !alive(b.masterPid as number))
		assert.ok(existsSync(stale))
		const dead = lookupResponseSchema.parse(await client.lookup(stale))
		assert.equal(dead.state, 'dead')
		assert.equal(dead.masterPid, null)

		// A create on the stale socket replaces it with a new master.
		const replaced = await client.create({ ...opts, socket: stale })
		assert.equal(replaced.result, 'created')
		assert.notEqual(replaced.masterPid, b.masterPid)
		assert.equal((await client.lookup(stale)).state, 'live')
		const ledgerLines = readFileSync(serve.ledger, 'utf8').trim().split('\n')
		assert.ok(ledgerLines.every(line => !line.includes('sleep') && !line.includes('PATH')))
		assert.equal(statSync(serve.ledger).mode & 0o777, 0o600)
	})

	test('the gate starts the program after --gate-wait-ms without any client', async () => {
		const second = startServe('timeout', [root2], ['--gate-wait-ms', '300'])
		await ready(second)
		const c = new TerminalHostClient({ control: second.control, createTimeoutMs: 20_000 })
		const socket = `${root2}/wait-${shortId()}.sock`
		const out = join(work, `started-${shortId()}`)
		const created = await c.create({
			socket,
			program: '/bin/sh',
			args: ['-c', 'echo started > "$1"; exec sleep 600', 'sh', out],
			env: BASE_ENV,
			cwd: '/tmp',
			gate: true,
		})
		assert.equal(created.result, 'created')
		await waitFor('the program to start after the gate timeout', () => existsSync(out), 10_000)
		const masterArgs = await psField(created.masterPid as number, 'command')
		assert.ok(masterArgs.includes(' gate --wait-ms 300 -- /bin/sh -c '), masterArgs)
		// The master is still running (the gate never ends the session on its own).
		assert.ok(alive(created.masterPid as number))
	})

	test('list compacts a ledger over 1 MiB down to live masters', async () => {
		const dir = join(work, 'compact')
		mkdirSync(dir, { mode: 0o700 })
		const dead = JSON.stringify({
			socket: `${root}/gone.sock`,
			masterPid: 1,
			startSec: 0,
			startUsec: 0,
			hostPid: 1,
			hostBuild: 'old',
			createdAt: new Date(0).toISOString(),
		})
		const lines = Array.from({ length: Math.ceil((1.2 * 1024 * 1024) / dead.length) }, () => dead)
		writeFileSync(join(dir, 'created.jsonl'), `${lines.join('\n')}\n{"torn":\n`, { mode: 0o600 })
		const third = startServe('compact', [root])
		await ready(third)
		const c = new TerminalHostClient({ control: third.control })
		assert.deepEqual((await c.list()).entries, [])
		assert.equal(statSync(third.ledger).size, 0)
		third.child.kill('SIGTERM')
	})

	test('the owner rule counts every dtach mode that names the socket', () => {
		const sock = `${root}/rule.sock`
		const rule = (exec: string, ...argv: string[]) =>
			execFileSync(bin, ['owner-rule', sock, exec, ...argv], { encoding: 'utf8' }).trim()
		for (const flag of ['-n', '-N', '-A', '-a', '-c'])
			assert.equal(rule('/opt/homebrew/bin/dtach', 'dtach', flag, sock, '-E'), 'owner', flag)
		// The executable path alone identifies dtach (argv[0] may be anything).
		assert.equal(rule('/usr/local/bin/dtach', 'x', '-A', sock, '/bin/sh'), 'owner')
		assert.equal(rule('/bin/sh', '/opt/homebrew/bin/dtach', '-a', sock), 'owner')
		// Not dtach, another socket, a prefix, a flag that is not a mode, or the socket without a flag.
		assert.equal(rule('/bin/sh', 'sh', '-A', sock), 'none')
		assert.equal(rule('/opt/homebrew/bin/dtach', 'dtach', '-A', `${sock}x`), 'none')
		assert.equal(rule('/opt/homebrew/bin/dtach', 'dtach', '-A', `${root}/rule`), 'none')
		assert.equal(rule('/opt/homebrew/bin/dtach', 'dtach', '-r', sock), 'none')
		assert.equal(rule('/opt/homebrew/bin/dtach', 'dtach', sock), 'none')
	})

	test(
		'a refused socket still named by a legacy dtach -A master is unknown, never removed',
		{ skip: noPython },
		async () => {
			mkdirSync(root, { recursive: true, mode: 0o700 })
			const id = shortId()
			const sockA = `${root}/legacy-${id}.sock`
			const moved = `${root}/legacy-${id}-moved.sock`
			// A legacy master: `dtach -A` through a pty; its client is killed once the socket is up.
			const legacy = `
import os, pty, sys, time, signal
dtach, sock = sys.argv[1], sys.argv[2]
pid, fd = pty.fork()
if pid == 0:
    os.execv(dtach, [dtach, '-A', sock, '-E', '-r', 'winch', '/bin/sh', '-c', 'exec sleep 600'])
import subprocess
# Wait until the forked master has called setsid (its pgid is its own pid): before that, killing the client
# hangs up the pty and SIGHUP kills the master too (seen under heavy load).
end = time.time() + 20
while time.time() < end:
    out = subprocess.run(['/bin/ps', '-axww', '-o', 'pid=,pgid=,command='], capture_output=True, text=True).stdout
    ready = False
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0] != str(pid) and parts[0] == parts[1] and ('dtach -A ' + sock + ' ') in parts[2]:
            ready = True
    if ready and os.path.exists(sock):
        break
    time.sleep(0.05)
# SIGKILL: on SIGTERM the client restores termios with TCSADRAIN and waits for this unread pty forever.
# The master runs in its own session and survives.
os.kill(pid, signal.SIGKILL)
os.waitpid(pid, 0)
os.close(fd)
`
			await execFileAsync(PYTHON as string, ['-I', '-c', legacy, DTACH as string, sockA], { timeout: 20_000 })
			const { stdout } = await execFileAsync('/bin/ps', ['-axww', '-o', 'pid=,command='])
			const masterLine = stdout.split('\n').find(line => line.includes(`dtach -A ${sockA} `))
			assert.ok(masterLine, 'the legacy master runs')
			const masterPid = Number(/^\s*(\d+)/.exec(masterLine as string)?.[1])
			try {
				assert.equal((await client.lookup(sockA)).state, 'live')

				// Renamed away, the master still serves the moved socket and still names sockA in its argv.
				execFileSync('/bin/mv', [sockA, moved])
				assert.equal((await client.lookup(moved)).state, 'live')
				// A socket file at sockA that refuses connections (bound, never listening).
				execFileSync(PYTHON as string, [
					'-I',
					'-c',
					'import socket, sys; s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])',
					sockA,
				])
				const before = statSync(sockA)
				assert.ok(before.isSocket())

				const looked = lookupResponseSchema.parse(await client.lookup(sockA))
				assert.equal(looked.state, 'unknown')
				await assert.rejects(
					client.create({
						socket: sockA,
						program: '/bin/sh',
						args: ['-c', 'exec sleep 600'],
						env: BASE_ENV,
						cwd: '/tmp',
						gate: false,
					}),
					(error: unknown) => {
						assert.ok(error instanceof TerminalHostError)
						assert.equal(error.code, 'unknown-socket')
						return true
					},
				)
				const after = statSync(sockA)
				assert.equal(after.ino, before.ino, 'the refused socket was not removed')
				assert.ok(alive(masterPid))
			} finally {
				try {
					process.kill(masterPid, 'SIGTERM')
				} catch {}
			}
		},
	)

	describe('with a fake dtach launcher', { skip: noCc }, () => {
		// Acts like `dtach -n`: forks a fake master (same argv) that listens on the socket and writes its pid,
		// then the launcher itself lingers FAKE_LINGER_MS before exiting. FAKE_STARTED_OUT records every start.
		const FAKE_DTACH = `
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
static void note(const char *path, int value) {
	char text[32], tmp[1100];
	if (!path) return;
	snprintf(text, sizeof text, "%d\\n", value);
	snprintf(tmp, sizeof tmp, "%s.tmp", path);
	int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600);
	if (fd < 0) return;
	write(fd, text, strlen(text));
	close(fd);
	rename(tmp, path);
}
int main(int argc, char **argv) {
	if (argc < 3 || strcmp(argv[1], "-n") != 0) return 2;
	const char *linger = getenv("FAKE_LINGER_MS");
	long ms = linger ? atol(linger) : 7000;
	note(getenv("FAKE_STARTED_OUT"), getpid());
	pid_t pid = fork();
	if (pid < 0) return 1;
	if (pid == 0) {
		setsid();
		int null = open("/dev/null", O_RDWR);
		dup2(null, 0); dup2(null, 1); dup2(null, 2);
		int s = socket(AF_UNIX, SOCK_STREAM, 0);
		struct sockaddr_un a;
		memset(&a, 0, sizeof a);
		a.sun_family = AF_UNIX;
		strncpy(a.sun_path, argv[2], sizeof a.sun_path - 1);
		if (bind(s, (struct sockaddr *)&a, sizeof a) != 0 || listen(s, 8) != 0) _exit(1);
		note(getenv("FAKE_PID_OUT"), getpid());
		for (;;) { int c = accept(s, 0, 0); if (c >= 0) close(c); }
	}
	struct timespec t = { ms / 1000, (ms % 1000) * 1000000L };
	nanosleep(&t, 0);
	return 0;
}
`
		let fakeServe: Serve
		let fake: TerminalHostClient

		before(async () => {
			const dir = join(work, 'fake')
			mkdirSync(dir, { recursive: true })
			writeFileSync(join(dir, 'fake.c'), FAKE_DTACH)
			execFileSync(CC as string, ['-O0', '-o', join(dir, 'dtach'), join(dir, 'fake.c')])
			fakeServe = startServe('fake-host', [root3], ['--dtach', join(dir, 'dtach')])
			await ready(fakeServe)
			fake = new TerminalHostClient({ control: fakeServe.control, createTimeoutMs: 20_000 })
		})

		function fakeCreate(name: string, env: Record<string, string>) {
			return {
				socket: `${root3}/${name}.sock`,
				program: '/bin/sh',
				args: ['-c', 'exit 0'],
				env: { ...BASE_ENV, ...env },
				cwd: '/tmp',
				gate: false,
			}
		}

		test('a launcher that has not exited is never taken for the master; a create queued past 3 s starts nothing', async () => {
			const id = shortId()
			const pidOut = join(work, `fake-master-${id}`)
			const slowStarted = join(work, `fake-started-slow-${id}`)
			const lateStarted = join(work, `fake-started-late-${id}`)
			const slow = fake.create(
				fakeCreate(`slow-${id}`, { FAKE_LINGER_MS: '7000', FAKE_PID_OUT: pidOut, FAKE_STARTED_OUT: slowStarted }),
			)
			// Queued behind the slow create once its launcher runs.
			await waitFor('the slow launcher to start', () => existsSync(slowStarted))
			// Settled at once: it is refused while the slow create's checks are still awaited below.
			const late = fake.create(fakeCreate(`late-${id}`, { FAKE_STARTED_OUT: lateStarted })).then(
				() => null,
				(error: unknown) => error,
			)

			const created = createResponseSchema.parse(await slow)
			const launcherPid = Number(readFileSync(slowStarted, 'utf8'))
			const masterPid = Number(readFileSync(pidOut, 'utf8'))
			assert.equal(created.result, 'created')
			assert.notEqual(created.masterPid, launcherPid)
			assert.equal(created.masterPid, masterPid)
			assert.equal((await fake.lookup(`${root3}/slow-${id}.sock`)).state, 'live')

			const error = await late
			assert.ok(error instanceof TerminalHostError, String(error))
			assert.equal(error.kind, 'refused')
			assert.equal(error.code, 'spawn')
			assert.equal(error.message, 'the request waited too long; nothing was started')
			assert.equal(existsSync(lateStarted), false)
			assert.equal(existsSync(`${root3}/late-${id}.sock`), false)
		})

		test('a queued create whose requester went away starts nothing', async () => {
			const id = shortId()
			const holdStarted = join(work, `fake-started-hold-${id}`)
			const goneStarted = join(work, `fake-started-gone-${id}`)
			// Holds the create queue about 2 s (under the 3 s budget) and exits cleanly.
			const hold = fake.create(
				fakeCreate(`hold-${id}`, {
					FAKE_LINGER_MS: '2000',
					FAKE_PID_OUT: join(work, `fake-master-hold-${id}`),
					FAKE_STARTED_OUT: holdStarted,
				}),
			)
			await waitFor('the holding launcher to start', () => existsSync(holdStarted))
			const gone = `${root3}/gone-${id}.sock`
			await new Promise<void>((resolve, reject) => {
				const socket = createConnection({ path: fakeServe.control })
				socket.on('error', reject)
				socket.on('connect', () => {
					socket.write(
						`${JSON.stringify({ v: 1, op: 'create', ...fakeCreate(`gone-${id}`, { FAKE_STARTED_OUT: goneStarted }) })}\n`,
					)
					// Long enough for the host to read the line, then the requester leaves.
					setTimeout(() => {
						socket.destroy()
						resolve()
					}, 300)
				})
			})
			assert.equal((await hold).result, 'created')
			await waitFor('the host to drop the gone request', () =>
				fakeServe.log().includes(`create gone-${id}.sock not started: the requester is gone`),
			)
			assert.equal(existsSync(goneStarted), false)
			assert.equal(existsSync(gone), false)
		})
	})

	test('launch: the child is its own responsible process, keeps env and cwd, starts unblocked', () => {
		const out = execFileSync(bin, ['launch', '--', '/bin/sh', '-c', '"$0" responsible $$', bin], {
			encoding: 'utf8',
		})
		const launched = JSON.parse(out.trim())
		assert.equal(launched.responsiblePid, launched.pid)
		// Without launch, the shell is someone else's responsibility.
		const direct = JSON.parse(execFileSync('/bin/sh', ['-c', '"$0" responsible $$', bin], { encoding: 'utf8' }).trim())
		assert.notEqual(direct.responsiblePid, direct.pid)

		const env = execFileSync(
			bin,
			['launch', '--', '/bin/sh', '-c', 'echo "MARK=$HELM_LAUNCH_MARK"; pwd; ps -o sigmask= -p $$'],
			{ encoding: 'utf8', cwd: work, env: { ...BASE_ENV, HELM_LAUNCH_MARK: 'a b' } },
		)
		const [mark, cwd, mask] = env
			.trim()
			.split('\n')
			.map(line => line.trim())
		assert.equal(mark, 'MARK=a b')
		assert.equal(realpathSync(cwd), realpathSync(work))
		assert.equal(mask, '0')
	})

	test('launch drops loader injection and Node switches from the environment it passes on', () => {
		// node, not /bin/sh: SIP strips DYLD_* itself for system binaries, which would hide a missing scrub.
		const out = execFileSync(
			bin,
			['launch', '--', process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'],
			{
				encoding: 'utf8',
				env: {
					...BASE_ENV,
					DYLD_HELM_TEST: '1',
					ELECTRON_RUN_AS_NODE: '1',
					NODE_OPTIONS: '--no-warnings',
					HELM_LAUNCH_KEEP: 'yes',
				},
			},
		)
		const seen = JSON.parse(out) as Record<string, string>
		assert.equal(seen.HELM_LAUNCH_KEEP, 'yes')
		for (const key of ['DYLD_HELM_TEST', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'])
			assert.equal(seen[key], undefined, key)
	})

	test('create never passes DYLD_* to the terminal program', async () => {
		const socket = `${root}/dyld-${shortId()}.sock`
		const out = join(work, `dyld-${shortId()}`)
		const script =
			'require("fs").writeFileSync(process.argv[1], JSON.stringify(process.env)); setTimeout(() => {}, 600000)'
		const created = await client.create({
			socket,
			program: process.execPath,
			args: ['-e', script, out],
			env: { ...BASE_ENV, DYLD_HELM_TEST: '1', NODE_OPTIONS: '--no-warnings', HELM_KEEP: 'yes' },
			cwd: work,
			gate: false,
		})
		assert.equal(created.result, 'created')
		const text = await waitFor('the program to write its environment', () =>
			existsSync(out) ? readFileSync(out, 'utf8') : null,
		)
		const seen = JSON.parse(text) as Record<string, string>
		assert.equal(seen.HELM_KEEP, 'yes')
		assert.equal(seen.NODE_OPTIONS, '--no-warnings')
		assert.equal(seen.DYLD_HELM_TEST, undefined)
	})

	test('launch: exit codes pass through, a signal death is 128 + signal, a missing program is 127', () => {
		const status = (...argv: string[]) => {
			try {
				execFileSync(bin, ['launch', '--', ...argv], { stdio: 'ignore' })
				return 0
			} catch (error) {
				return (error as { status: number }).status
			}
		}
		assert.equal(status('/bin/sh', '-c', 'exit 0'), 0)
		assert.equal(status('/bin/sh', '-c', 'exit 7'), 7)
		assert.equal(status('/bin/sh', '-c', 'kill -USR1 $$'), 128 + 30)
		assert.equal(status('/no/such/program'), 127)
		assert.equal(status(), 64)
	})

	test('launch: SIGTERM sent to the launcher reaches the child', async () => {
		const child = spawn(
			bin,
			['launch', '--', '/bin/sh', '-c', 'trap "echo GOT-TERM; exit 42" TERM; echo READY; while :; do sleep 0.1; done'],
			{ stdio: ['ignore', 'pipe', 'ignore'] },
		)
		let out = ''
		child.stdout?.on('data', data => {
			out += data
		})
		const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
		await waitFor('the child to be ready', () => out.includes('READY'))
		child.kill('SIGTERM')
		assert.equal(await exited, 42)
		assert.ok(out.includes('GOT-TERM'), out)
	})

	test('responsible mode prints one JSON line per pid', () => {
		const out = execFileSync(bin, ['responsible', String(process.pid)], { encoding: 'utf8' })
			.trim()
			.split('\n')
		assert.equal(out.length, 1)
		const parsed = JSON.parse(out[0])
		assert.equal(parsed.pid, process.pid)
		assert.equal(typeof parsed.responsiblePid, 'number')
		assert.ok(parsed.responsiblePath === null || typeof parsed.responsiblePath === 'string')
	})

	test('the host never logs environment or arguments', () => {
		const log = serve.log()
		assert.match(log, /create [a-z]+-[0-9a-f]+\.sock created/)
		assert.ok(!log.includes('HELM_TEST_MARK') && !log.includes('sleep 600') && !log.includes('/usr/bin:/bin'), log)
	})
})
