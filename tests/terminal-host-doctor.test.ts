import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { runDoctorCli } from '../src/cli/doctor.js'
import {
	type DoctorDeps,
	PROBE_SCRIPT,
	bundleOfExecutable,
	desktopResponsibleCheck,
	dtachInvocation,
	formatReport,
	ledgerMatch,
	ledgerMatchByMaster,
	movedSession,
	parseLstartUtc,
	parseProbeResult,
	parseProcessTable,
	parseResponsible,
	parseTccRows,
	probeSocketOf,
	runDoctor,
	runProbe,
	sessionProcesses,
	socketHolders,
	terminalVerdict,
} from '../src/terminal-host/doctor.js'
import { type CreateRequest, type LedgerEntry, terminalHostPaths } from '../src/terminal-host/protocol.js'
import type { RunOptions, RunResult } from '../src/terminal-host/run.js'

const execFileAsync = promisify(execFile)

test('lstart (TZ=UTC) → epoch seconds', () => {
	assert.equal(parseLstartUtc('Wed Dec 17 14:26:05 2026'), Date.UTC(2026, 11, 17, 14, 26, 5) / 1000)
	assert.equal(parseLstartUtc('Mon Jan  5 01:02:03 2026'), Date.UTC(2026, 0, 5, 1, 2, 3) / 1000)
	assert.equal(parseLstartUtc('nonsense'), null)
})

const TABLE = [
	// -A: client (child of node-pty, ppid 900) and master (daemonized, ppid 1) share argv.
	'  100   900 Wed Dec 17 10:00:00 2026 /opt/homebrew/bin/dtach -A /tmp/helm-501/aaa.sock -E -r winch /bin/zsh -l',
	'  101     1 Wed Dec 17 10:00:00 2026 /opt/homebrew/bin/dtach -A /tmp/helm-501/aaa.sock -E -r winch /bin/zsh -l',
	'  102   101 Wed Dec 17 10:00:01 2026 /bin/zsh -l',
	// -n from the host: master only, its gate exec'd into the shell.
	'  200     1 Wed Dec 17 11:00:00 2026 /opt/homebrew/bin/dtach -n /tmp/helm-501/profiles/p1/bbb.sock -E -r winch /x/helm-terminal-host gate -- /bin/zsh -l',
	'  201   200 Wed Dec 17 11:00:00 2026 /bin/zsh -l',
	// An attach client for bbb (not a master).
	'  202   900 Wed Dec 17 11:05:00 2026 /opt/homebrew/bin/dtach -a /tmp/helm-501/profiles/p1/bbb.sock -E -r winch',
	'garbage line',
].join('\n')

test('process table, masters and shells', () => {
	const rows = parseProcessTable(TABLE)
	assert.equal(rows.length, 6)
	assert.deepEqual(dtachInvocation(rows[0]?.args ?? ''), { flag: '-A', socket: '/tmp/helm-501/aaa.sock' })
	assert.equal(dtachInvocation('/bin/zsh -l'), null)
	const a = sessionProcesses(rows, '/tmp/helm-501/aaa.sock')
	assert.equal(a.master?.pid, 101)
	assert.equal(a.shell?.pid, 102)
	const b = sessionProcesses(rows, '/tmp/helm-501/profiles/p1/bbb.sock')
	assert.equal(b.master?.pid, 200)
	assert.equal(b.shell?.pid, 201)
	assert.deepEqual(sessionProcesses(rows, '/tmp/helm-501/none.sock'), { master: null, shell: null })
})

test('ledger proves origin only with the same socket, pid AND start second', () => {
	const rows = parseProcessTable(TABLE)
	const master = rows.find(row => row.pid === 200)
	assert.ok(master)
	const entry: LedgerEntry = {
		socket: '/tmp/helm-501/profiles/p1/bbb.sock',
		masterPid: 200,
		startSec: Date.UTC(2026, 11, 17, 11, 0, 0) / 1000,
		startUsec: 123,
		hostPid: 50,
		hostBuild: 'b1',
		createdAt: 'x',
	}
	assert.equal(ledgerMatch([entry], entry.socket, master), entry)
	assert.equal(ledgerMatch([{ ...entry, startSec: entry.startSec + 1 }], entry.socket, master), null)
	assert.equal(ledgerMatch([{ ...entry, masterPid: 201 }], entry.socket, master), null)
	assert.equal(ledgerMatch([entry], '/tmp/helm-501/other.sock', master), null)
})

test('responsible, TCC rows and verdicts', () => {
	const map = parseResponsible(
		'{"pid":102,"responsiblePid":55,"responsiblePath":"/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"}\n{"pid":201,"responsiblePid":null,"responsiblePath":null}\nnot json\n',
	)
	assert.equal(map.get(102)?.responsiblePid, 55)
	assert.equal(map.get(201)?.responsiblePath, null)
	assert.equal(
		bundleOfExecutable('/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'),
		'/System/Applications/Utilities/Terminal.app',
	)
	assert.equal(bundleOfExecutable('/opt/homebrew/bin/dtach'), null)
	const tcc = parseTccRows(
		'com.apple.Terminal|0|2\ncom.github.Electron|0|0\n/opt/homebrew/bin/node|1|2\ncom.github.Electron|1|2\n',
	)
	assert.equal(tcc.get('com.apple.Terminal'), 'allowed')
	assert.equal(tcc.get('com.github.Electron'), 'allowed')
	assert.equal(tcc.get('/opt/homebrew/bin/node'), 'allowed')
	assert.match(terminalVerdict('host', 'granted', null, null), /created by the host, which has Full Disk Access/)
	assert.match(
		terminalVerdict('outside', null, { pid: 55, path: '/x/Terminal', gone: false }, 'denied'),
		/created outside the host — access unknown · responsible: \/x\/Terminal \(Full Disk Access: denied\)/,
	)
})

test('the probe touches only exact probe masters', () => {
	const root = '/tmp/helm-probe-501'
	assert.equal(
		probeSocketOf(`/opt/homebrew/bin/dtach -n ${root}/probe-0123abcd.sock /bin/sh -c x`, root),
		`${root}/probe-0123abcd.sock`,
	)
	assert.equal(probeSocketOf(`/opt/homebrew/bin/dtach -A ${root}/probe-0123abcd.sock /bin/sh`, root), null)
	assert.equal(probeSocketOf('/opt/homebrew/bin/dtach -n /tmp/helm-501/probe-0123abcd.sock /bin/sh', root), null)
	assert.equal(probeSocketOf(`/opt/homebrew/bin/dtach -n ${root}/0123abcd.sock /bin/sh`, root), null)
	assert.equal(probeSocketOf(`node x dtach -n ${root}/probe-0123abcd.sock`, root), null)
})

test('the probe script runs ls, git and node against a folder and reports each', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'hr-th-probe-'))
	try {
		const docs = join(dir, 'Documents')
		mkdirSync(docs)
		const result = join(dir, 'result')
		const repo = join(dir, 'repo')
		mkdirSync(repo)
		await execFileAsync('git', ['init', '-q', repo])
		await execFileAsync('/bin/sh', ['-c', PROBE_SCRIPT, 'helm-probe', result, repo, process.execPath, docs])
		assert.deepEqual(
			parseProbeResult(readFileSync(result, 'utf8')).map(check => [check.name, check.ok]),
			[
				['ls', true],
				['git', true],
				['node', true],
			],
		)
		// A folder that does not exist fails ls and node; a non-repo fails git, with the reason.
		await execFileAsync('/bin/sh', [
			'-c',
			PROBE_SCRIPT,
			'helm-probe',
			result,
			docs,
			process.execPath,
			join(dir, 'missing'),
		])
		const failed = parseProbeResult(readFileSync(result, 'utf8'))
		assert.deepEqual(
			failed.map(check => check.ok),
			[false, false, false],
		)
		assert.match(failed[0]?.detail ?? '', /No such file/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
	assert.deepEqual(
		parseProbeResult('ls\tok\n').map(check => check.ok),
		[true, false, false],
	)
})

function fakeRun(handler: (command: string, args: string[]) => Partial<RunResult> | undefined) {
	const calls: { command: string; args: string[]; options?: RunOptions }[] = []
	const run = async (command: string, args: readonly string[], options?: RunOptions): Promise<RunResult> => {
		calls.push({ command, args: [...args], options })
		const result = handler(command, [...args]) ?? {}
		return { code: result.code ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
	}
	return { run, calls }
}

test('runProbe: skipped without FDA; kills leftovers and its own master by exact argv only; reports checks', async () => {
	const base = mkdtempSync(join('/tmp', 'hr-th-'))
	try {
		const probeRoot = join(base, 'p')
		const docs = join(base, 'Documents')
		mkdirSync(docs)
		let created: CreateRequest | null = null
		const killed: number[] = []
		const leftover = `${probeRoot}/probe-00112233.sock`
		const { run } = fakeRun(command => {
			if (command !== '/bin/ps') return undefined
			const own = created
				? `  302     1 Wed Dec 17 11:00:00 2026 /opt/homebrew/bin/dtach -n ${created.socket} /bin/sh -c x\n`
				: ''
			return {
				stdout: `  300     1 Wed Dec 17 11:00:00 2026 /opt/homebrew/bin/dtach -n ${leftover} /bin/sh -c x\n  301     1 Wed Dec 17 11:00:00 2026 /opt/homebrew/bin/dtach -A /tmp/helm-501/live.sock /bin/zsh\n${own}`,
			}
		})
		const deps: DoctorDeps = {
			paths: terminalHostPaths(base),
			uid: process.getuid?.() ?? 0,
			home: base,
			run,
			repoRoot: process.cwd(),
			probeRoot,
			sleep: async () => undefined,
			kill: pid => {
				killed.push(pid)
			},
			client: () => ({
				hello: async () => {
					throw new Error('unused')
				},
				create: async request => {
					created = { v: 1, op: 'create', ...request }
					// Run the script as the host would (without dtach), with the request's own argv.
					await execFileAsync(request.program, request.args, { cwd: request.cwd, env: request.env })
					return { ok: true, result: 'created', masterPid: 302 }
				},
				lookup: async () => ({ ok: true, state: 'absent', masterPid: null, ledger: null }),
				list: async () => ({ ok: true, entries: [] }),
			}),
		}
		const skipped = await runProbe(deps, 'denied')
		assert.equal(skipped.ok, false)
		assert.match(skipped.skipped ?? '', /no Full Disk Access/)
		assert.deepEqual(killed, [])
		const result = await runProbe(deps, 'granted')
		assert.equal(result.skipped, null)
		assert.deepEqual(
			result.checks.map(check => [check.name, check.ok]),
			[
				['ls', true],
				['git', true],
				['node', true],
			],
		)
		assert.equal(result.ok, true)
		// 300 = leftover, 302 = own probe master; never 301 (a live terminal).
		assert.deepEqual(killed, [300, 302])
		const request = created as CreateRequest | null
		assert.ok(request)
		assert.equal(request.gate, false)
		assert.deepEqual(Object.keys(request.env).sort(), ['HOME', 'LANG', 'PATH', 'USER'])
		assert.match(request.socket, new RegExp(`^${probeRoot}/probe-[0-9a-f]{16}\\.sock$`))
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

test('runDoctor: nothing installed → problems, terminals listed as outside, TCC unknown; JSON and text', async () => {
	const base = mkdtempSync(join('/tmp', 'hr-th-'))
	try {
		const live = join(base, 'live')
		mkdirSync(join(live, 'profiles', 'p1'), { recursive: true })
		writeFileSync(join(live, 'aaa.sock'), '')
		writeFileSync(join(live, 'profiles', 'p1', 'bbb.sock'), '')
		writeFileSync(join(live, 'notes.txt'), '')
		writeFileSync(join(live, 'claude-remote.sock'), '')
		const table = TABLE.replaceAll('/tmp/helm-501', live)
		const { run, calls } = fakeRun((command, args) => {
			if (command === '/bin/ps' && args.includes('pid=,ppid=,lstart=,args=')) return { stdout: table }
			if (command === '/bin/ps')
				return { stdout: '  9 /x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /x/app\n' }
			if (command === '/bin/launchctl') return { code: 113 }
			if (command === '/usr/bin/sqlite3') return { code: 14, stderr: 'authorization denied' }
			return { code: 1 }
		})
		const deps: DoctorDeps = {
			paths: terminalHostPaths(base),
			uid: 501,
			home: base,
			run,
			repoRoot: base,
			socketRoots: [live],
			client: () => ({
				hello: async () => {
					const { TerminalHostError } = await import('../src/terminal-host/client.js')
					throw new TerminalHostError('unreachable', 'The terminal host is not running.')
				},
				create: async () => {
					throw new Error('no')
				},
				lookup: async () => {
					throw new Error('no')
				},
				list: async () => {
					throw new Error('no')
				},
			}),
		}
		const report = await runDoctor(deps, { probe: false })
		assert.equal(report.ok, false)
		assert.deepEqual(
			report.terminals.map(terminal => [
				terminal.socket.slice(live.length),
				terminal.masterPid,
				terminal.shellPid,
				terminal.origin,
			]),
			[
				['/aaa.sock', 101, 102, 'outside'],
				['/profiles/p1/bbb.sock', 200, 201, 'outside'],
			],
		)
		// ps for the terminal scan ran with UTC + C locale.
		const ps = calls.find(call => call.command === '/bin/ps' && call.args.includes('pid=,ppid=,lstart=,args='))
		assert.equal(ps?.options?.env?.TZ, 'UTC')
		assert.equal(ps?.options?.env?.LC_ALL, 'C')
		const text = formatReport(report).join('\n')
		assert.match(text, /Signing\n {2}✗ keychain/)
		assert.match(text, /Terminal host\n {2}✗ host +not installed/)
		assert.match(text, /unknown \(this terminal has no Full Disk Access\)/)
		assert.match(text, /plain node_modules Electron/)
		assert.match(text, /created outside the host — access unknown/)
		assert.match(text, /Problems found\./)
		// The CLI wrapper: JSON + exit 1; never prints an environment.
		const out: string[] = []
		assert.equal(await runDoctorCli(['--json'], { out: line => out.push(line), err: () => undefined }, deps), 1)
		const json = JSON.parse(out.join('\n'))
		assert.equal(json.ok, false)
		assert.equal(json.terminals.length, 2)
		assert.equal(await runDoctorCli(['--bogus'], { out: () => undefined, err: () => undefined }, deps), 2)
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

test('runDoctor: a terminal in the ledger is the host’s', async () => {
	const base = mkdtempSync(join('/tmp', 'hr-th-'))
	try {
		const live = join(base, 'live')
		mkdirSync(join(live, 'profiles', 'p1'), { recursive: true })
		writeFileSync(join(live, 'profiles', 'p1', 'bbb.sock'), '')
		const paths = terminalHostPaths(base)
		mkdirSync(paths.dir, { recursive: true })
		const socket = join(live, 'profiles', 'p1', 'bbb.sock')
		writeFileSync(
			paths.ledger,
			`${JSON.stringify({ socket, masterPid: 200, startSec: Date.UTC(2026, 11, 17, 11, 0, 0) / 1000, startUsec: 5, hostPid: 9, hostBuild: 'b1', createdAt: 'x' })}\n{torn`,
		)
		const { run } = fakeRun((command, args) => {
			if (command === '/bin/ps' && args.includes('pid=,ppid=,lstart=,args='))
				return { stdout: TABLE.replaceAll('/tmp/helm-501', live) }
			if (command === '/bin/launchctl') return { code: 113 }
			return { code: 1 }
		})
		const report = await runDoctor(
			{
				paths,
				uid: 501,
				home: base,
				run,
				repoRoot: base,
				socketRoots: [live],
				client: () => ({
					hello: async () => ({
						ok: true,
						protocol: 1,
						pid: 9,
						build: 'b1',
						executable: '/x',
						fda: 'granted',
						roots: [],
					}),
					create: async () => {
						throw new Error('no')
					},
					lookup: async () => {
						throw new Error('no')
					},
					list: async () => {
						throw new Error('no')
					},
				}),
			},
			{ probe: false },
		)
		assert.equal(report.terminals[0]?.origin, 'host')
		assert.match(report.terminals[0]?.verdict ?? '', /created by the host, which has Full Disk Access/)
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

// ---------- moved terminals (terminal transfer) ----------

// A master started for /L/aaa.sock (host, -n) and one for /L/ccc.sock (-A), both moved into profile p2:
// dtach keeps the ORIGINAL path in argv; only the socket files moved.
const MOVED_TABLE = [
	'  300     1 Wed Dec 17 09:00:00 2026 /opt/homebrew/bin/dtach -n /L/aaa.sock -E -r winch /x/helm-terminal-host gate -- /bin/zsh -l',
	'  301   300 Wed Dec 17 09:00:00 2026 /bin/zsh -l',
	'  310     1 Wed Dec 17 09:30:00 2026 /opt/homebrew/bin/dtach -A /L/ccc.sock -E -r winch /bin/zsh -l',
	'  311   310 Wed Dec 17 09:30:01 2026 /bin/zsh -l',
	'  320   900 Wed Dec 17 09:40:00 2026 /usr/bin/vim notes',
].join('\n')

test('movedSession: by an lsof holder, else by session id with the original socket gone', () => {
	const rows = parseProcessTable(MOVED_TABLE)
	const gone = () => false
	const byHolder = movedSession(rows, '/L/profiles/p2/whatever.sock', [310], gone)
	assert.equal(byHolder?.master.pid, 310)
	assert.equal(byHolder?.shell?.pid, 311)
	assert.equal(byHolder?.from, '/L/ccc.sock')
	const byId = movedSession(rows, '/L/profiles/p2/aaa.sock', [], gone)
	assert.equal(byId?.master.pid, 300)
	assert.equal(byId?.from, '/L/aaa.sock')
	// The original still exists: that master serves it, not this socket.
	assert.equal(
		movedSession(rows, '/L/profiles/p2/aaa.sock', [], path => path === '/L/aaa.sock'),
		null,
	)
	// A non-dtach holder is not a master; no id match either.
	assert.equal(movedSession(rows, '/L/profiles/p2/zzz.sock', [320], gone), null)
	// Two masters for the same id elsewhere: ambiguous, never guessed.
	const twice = parseProcessTable(
		`${MOVED_TABLE}\n  330     1 Wed Dec 17 09:50:00 2026 /opt/homebrew/bin/dtach -n /L/profiles/p3/aaa.sock /bin/zsh`,
	)
	assert.equal(movedSession(twice, '/L/profiles/p2/aaa.sock', [], gone), null)
	const master = rows.find(row => row.pid === 300)
	assert.ok(master)
	const entry: LedgerEntry = {
		socket: '/L/aaa.sock',
		masterPid: 300,
		startSec: Date.UTC(2026, 11, 17, 9, 0, 0) / 1000,
		startUsec: 1,
		hostPid: 9,
		hostBuild: 'b1',
		createdAt: 'x',
	}
	assert.equal(ledgerMatchByMaster([entry], master), entry)
	assert.equal(ledgerMatchByMaster([{ ...entry, startSec: entry.startSec + 1 }], master), null)
})

test('socketHolders: pids, nothing (exit 1), or failure', async () => {
	const answer = (result: Partial<RunResult>) => async (): Promise<RunResult> => ({
		code: result.code ?? 0,
		stdout: result.stdout ?? '',
		stderr: result.stderr ?? '',
	})
	assert.deepEqual(await socketHolders(answer({ stdout: '12\n34\n' }), '/s'), [12, 34])
	assert.deepEqual(await socketHolders(answer({ code: 1 }), '/s'), [])
	assert.equal(await socketHolders(answer({ code: 1, stderr: 'lsof: status error' }), '/s'), null)
	assert.equal(await socketHolders(answer({ code: -1, stderr: 'ENOENT' }), '/s'), null)
})

test('runDoctor: moved terminals report their origin; no master only when nothing holds the socket', async () => {
	const base = mkdtempSync(join('/tmp', 'hr-th-'))
	try {
		const live = join(base, 'live')
		const p2 = join(live, 'profiles', 'p2')
		mkdirSync(p2, { recursive: true })
		for (const name of ['aaa.sock', 'ccc.sock', 'ddd.sock', 'eee.sock', 'fff.sock']) writeFileSync(join(p2, name), '')
		const table = MOVED_TABLE.replaceAll('/L/', `${live}/`)
		const paths = terminalHostPaths(base)
		mkdirSync(paths.dir, { recursive: true })
		writeFileSync(
			paths.ledger,
			`${JSON.stringify({ socket: `${live}/aaa.sock`, masterPid: 300, startSec: Date.UTC(2026, 11, 17, 9, 0, 0) / 1000, startUsec: 1, hostPid: 9, hostBuild: 'b1', createdAt: 'x' })}\n`,
		)
		const lsofCalls: string[] = []
		const { run } = fakeRun((command, args) => {
			if (command === '/bin/ps' && args.includes('pid=,ppid=,lstart=,args=')) return { stdout: table }
			if (command === '/usr/sbin/lsof') {
				const socket = args.at(-1) as string
				lsofCalls.push(socket.slice(live.length))
				if (socket.endsWith('/ccc.sock')) return { stdout: '310\n' }
				if (socket.endsWith('/ddd.sock')) return { stdout: '320\n' }
				if (socket.endsWith('/fff.sock')) return { code: -1, stderr: 'lsof timed out' }
				return { code: 1 }
			}
			if (command === '/bin/launchctl') return { code: 113 }
			return { code: 1 }
		})
		const report = await runDoctor(
			{
				paths,
				uid: 501,
				home: base,
				run,
				repoRoot: base,
				socketRoots: [live],
				client: () => ({
					hello: async () => ({
						ok: true,
						protocol: 1,
						pid: 9,
						build: 'b1',
						executable: '/x',
						fda: 'granted',
						roots: [],
					}),
					create: async () => {
						throw new Error('no')
					},
					lookup: async () => {
						throw new Error('no')
					},
					list: async () => {
						throw new Error('no')
					},
				}),
			},
			{ probe: false },
		)
		const rows = report.terminals.map(terminal => [
			terminal.socket.slice(live.length),
			terminal.origin,
			terminal.masterPid,
			terminal.shellPid,
			terminal.movedFrom?.slice(live.length) ?? null,
		])
		assert.deepEqual(rows, [
			['/profiles/p2/aaa.sock', 'host', 300, 301, '/aaa.sock'],
			['/profiles/p2/ccc.sock', 'outside', 310, 311, '/ccc.sock'],
			['/profiles/p2/ddd.sock', 'held', null, null, null],
			['/profiles/p2/eee.sock', 'no-master', null, null, null],
			['/profiles/p2/fff.sock', 'unknown', null, null, null],
		])
		const verdicts = report.terminals.map(terminal => terminal.verdict)
		assert.match(
			verdicts[0] ?? '',
			/^moved here from .*\/aaa\.sock \(terminal transfer\) · created by the host, which has Full Disk Access$/,
		)
		assert.match(verdicts[1] ?? '', /^moved here from .*\/ccc\.sock \(terminal transfer\) · created outside the host/)
		assert.match(verdicts[2] ?? '', /held by pid 320, but no dtach master among them/)
		assert.equal(verdicts[3], 'no master process (nothing holds the socket file)')
		assert.match(verdicts[4] ?? '', /lsof failed/)
		// lsof only for sockets no argv names, read-only (-t PATH).
		assert.deepEqual(lsofCalls, [
			'/profiles/p2/aaa.sock',
			'/profiles/p2/ccc.sock',
			'/profiles/p2/ddd.sock',
			'/profiles/p2/eee.sock',
			'/profiles/p2/fff.sock',
		])
		assert.match(formatReport(report).join('\n'), /✓ .*aaa\.sock +master 300 · shell 301 · moved here from/)
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})

// ---------- desktop responsible process ----------

test('desktop responsible: Helm.app itself, or another process whose access it runs under', () => {
	const signed = {
		pid: 701,
		kind: 'signed' as const,
		executable: '/Users/x/.helm/desktop/Helm.app/Contents/MacOS/Electron',
	}
	const self = desktopResponsibleCheck(signed, { pid: 701, responsiblePid: 701, responsiblePath: signed.executable })
	assert.equal(self.status, 'ok')
	assert.match(self.detail, /^Helm\.app itself: its own Full Disk Access grant applies$/)
	const terminal = desktopResponsibleCheck(signed, {
		pid: 701,
		responsiblePid: 55,
		responsiblePath: '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
	})
	assert.equal(terminal.status, 'warn')
	assert.match(terminal.detail, /Terminal \(pid 55\), not Helm\.app itself: it runs under that process's access/)
	const plain = desktopResponsibleCheck(
		{ pid: 9, kind: 'plain', executable: '/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron' },
		{ pid: 9, responsiblePid: 55, responsiblePath: '/x/Terminal' },
	)
	assert.equal(plain.status, 'info')
	assert.match(plain.detail, /not this Electron itself/)
	assert.equal(desktopResponsibleCheck(signed, undefined).detail, 'unknown')
})

test('runDoctor: the running desktop shows its responsible process via the host helper', async () => {
	const base = mkdtempSync(join('/tmp', 'hr-th-'))
	try {
		const paths = terminalHostPaths(base)
		mkdirSync(dirname(paths.executable), { recursive: true })
		writeFileSync(paths.executable, '')
		const exe = join(paths.desktopBundle, 'Contents', 'MacOS', 'Electron')
		const responsibleCalls: string[][] = []
		const { run } = fakeRun((command, args) => {
			if (command === '/bin/ps' && args.includes('pid=,args='))
				return {
					stdout: `  700 ${paths.executable} launch -- ${exe} /r/app\n  701 ${exe} /r/app\n`,
				}
			if (command === paths.executable && args[0] === 'responsible') {
				responsibleCalls.push(args)
				return { stdout: `${JSON.stringify({ pid: 701, responsiblePid: 701, responsiblePath: exe })}\n` }
			}
			if (command === '/bin/launchctl') return { code: 113 }
			return { code: 1 }
		})
		const report = await runDoctor(
			{
				paths,
				uid: 501,
				home: base,
				run,
				repoRoot: base,
				socketRoots: [join(base, 'none')],
				client: () => ({
					hello: async () => {
						throw new Error('down')
					},
					create: async () => {
						throw new Error('no')
					},
					lookup: async () => {
						throw new Error('no')
					},
					list: async () => {
						throw new Error('no')
					},
				}),
			},
			{ probe: false },
		)
		assert.deepEqual(responsibleCalls, [['responsible', '701']])
		const text = formatReport(report).join('\n')
		assert.match(text, /pid 701 +signed Helm\.app/)
		assert.match(text, /pid 701 responsible +Helm\.app itself/)
		assert.doesNotMatch(text, /pid 700/)
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})
