// `helm doctor [--probe] [--json]` (docs/plans/terminal-host/proposal.md §2.5): where Helm's terminals get
// their file access from. Read-only except `--probe`, which starts one throwaway session through the host
// under its own root (/tmp/helm-probe-<uid>) and removes it (and leftovers of earlier probes) again.
//
// A terminal's origin is proven only by the host's ledger (master pid + start time). The responsible
// process macOS reports for a shell is shown as information only: for orphaned processes it is no proof.
// Never prints environments.

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { type DesktopProcess, type DesktopState, readDesktopState } from './desktop-app.js'
import { type HostClient, type HostState, readHostState } from './installer.js'
import {
	DESKTOP_BUNDLE_ID,
	type LedgerEntry,
	SIGNING_CERT_NAME,
	TERMINAL_HOST_BUNDLE_ID,
	TERMINAL_HOST_PROTOCOL,
	type TerminalHostPaths,
	parseLedger,
} from './protocol.js'
import { type CommandRunner, firstLine } from './run.js'
import {
	type SigningStatus,
	designatedRequirementMatches,
	expectedDesignatedRequirement,
	readSigningStatus,
} from './signing.js'

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info'

export interface DoctorCheck {
	status: CheckStatus
	label: string
	detail: string
}

export interface DoctorSection {
	title: string
	checks: DoctorCheck[]
}

export interface DoctorDeps {
	paths: TerminalHostPaths
	uid: number
	home: string
	run: CommandRunner
	repoRoot: string
	client(control: string): HostClient
	/** Socket roots to scan (default: the live root /tmp/helm-<uid>). */
	socketRoots?: string[]
	/** The probe's own root (default /tmp/helm-probe-<uid>). */
	probeRoot?: string
	tccDb?: string
	nodePath?: string
	now?(): Date
	sleep?(ms: number): Promise<void>
	kill?(pid: number, signal: NodeJS.Signals): void
	exists?(path: string): boolean
}

const SQLITE = '/usr/bin/sqlite3'
export const LSOF = '/usr/sbin/lsof'
export const SYSTEM_TCC_DB = '/Library/Application Support/com.apple.TCC/TCC.db'
export const TCC_CLIENTS = [
	TERMINAL_HOST_BUNDLE_ID,
	DESKTOP_BUNDLE_ID,
	'com.github.Electron',
	'com.apple.Terminal',
] as const

// ---------- process table ----------

export interface ProcessRow {
	pid: number
	ppid: number
	/** Start time in epoch seconds (ps lstart under TZ=UTC); null when unparsable. */
	startSec: number | null
	args: string
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const LSTART = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/

/** `ps -o lstart` (LC_ALL=C, TZ=UTC), e.g. `Wed Dec 17 14:26:05 2026` → epoch seconds. */
export function parseLstartUtc(text: string): number | null {
	const match = LSTART.exec(text.replace(/ +/g, ' ').trim())
	if (!match) return null
	const month = MONTHS.indexOf(match[1] ?? '')
	if (month < 0) return null
	const ms = Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]))
	return Number.isFinite(ms) ? ms / 1000 : null
}

const ROW = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/

/** `ps -A -ww -o pid=,ppid=,lstart=,args=` (LC_ALL=C, TZ=UTC) → rows; malformed lines skipped. */
export function parseProcessTable(output: string): ProcessRow[] {
	const rows: ProcessRow[] = []
	for (const line of output.split('\n')) {
		const match = ROW.exec(line)
		if (!match) continue
		rows.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			startSec: parseLstartUtc(match[3] ?? ''),
			args: match[4] ?? '',
		})
	}
	return rows
}

export async function readProcessTable(run: CommandRunner): Promise<ProcessRow[] | null> {
	const result = await run('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,lstart=,args='], {
		env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
	})
	return result.code === 0 ? parseProcessTable(result.stdout) : null
}

/** A dtach command line → its mode flag and socket (dtach's own argv never has spaces in Helm's sockets). */
export function dtachInvocation(args: string): { flag: string; socket: string } | null {
	const words = args.trim().split(/\s+/)
	if (!/(^|\/)dtach$/.test(words[0] ?? '')) return null
	const index = words.findIndex(
		word => word === '-A' || word === '-a' || word === '-c' || word === '-n' || word === '-N',
	)
	if (index === -1 || !words[index + 1]) return null
	return { flag: words[index] as string, socket: words[index + 1] as string }
}

export interface SessionProcesses {
	master: ProcessRow | null
	shell: ProcessRow | null
}

/**
 * The master of `socket`: a dtach with -A/-n naming it. With -A the attach client has the same argv, so
 * the master is the one with a non-dtach child (its shell); failing that the daemonized one (ppid 1).
 */
export function sessionProcesses(rows: readonly ProcessRow[], socket: string): SessionProcesses {
	const candidates = rows.filter(row => {
		const call = dtachInvocation(row.args)
		return call !== null && call.socket === socket && (call.flag === '-A' || call.flag === '-n')
	})
	const childrenOf = (pid: number) => rows.filter(row => row.ppid === pid && dtachInvocation(row.args) === null)
	let master = candidates.find(row => childrenOf(row.pid).length > 0) ?? null
	if (!master) {
		const daemonized = candidates.filter(row => row.ppid === 1)
		master =
			daemonized.length === 1 ? (daemonized[0] ?? null) : candidates.length === 1 ? (candidates[0] ?? null) : null
	}
	const shells = master ? childrenOf(master.pid) : []
	return { master, shell: shells.length === 1 ? (shells[0] ?? null) : null }
}

/** The ledger entry that created this exact master (same socket, pid AND start second), if any. */
export function ledgerMatch(entries: readonly LedgerEntry[], socket: string, master: ProcessRow): LedgerEntry | null {
	if (master.startSec === null) return null
	return (
		entries.find(
			entry => entry.socket === socket && entry.masterPid === master.pid && entry.startSec === master.startSec,
		) ?? null
	)
}

/** The ledger entry for this master by pid AND start second, whatever socket it was created for (a moved one). */
export function ledgerMatchByMaster(entries: readonly LedgerEntry[], master: ProcessRow): LedgerEntry | null {
	if (master.startSec === null) return null
	return entries.find(entry => entry.masterPid === master.pid && entry.startSec === master.startSec) ?? null
}

/** `lsof -t <socket>` (read-only): pids holding it; [] when nothing does; null when lsof failed. */
export async function socketHolders(run: CommandRunner, socket: string): Promise<number[] | null> {
	const result = await run(LSOF, ['-t', socket], { timeoutMs: 5_000 })
	const pids = result.stdout
		.split('\n')
		.map(line => line.trim())
		.filter(line => /^\d+$/.test(line))
		.map(Number)
	if (result.code === 0) return pids
	// lsof exits 1 when no process has the file open.
	if (result.code === 1 && pids.length === 0 && !result.stderr.trim()) return []
	return null
}

export interface MovedSession extends SessionProcesses {
	master: ProcessRow
	/** The socket path the master was started with (its argv), before terminal transfer moved it. */
	from: string
}

/**
 * A live terminal moved by terminal transfer (app/src/terminal-transfer*): dtach's master keeps its ORIGINAL
 * socket path in argv, so no argv names `socket`. Its master is the dtach master among `holders` (lsof);
 * macOS lsof usually finds no holder for a renamed socket by its new path, so failing that, the one master
 * started for the same session id (`<id>.sock`) under another path that no longer exists.
 */
export function movedSession(
	rows: readonly ProcessRow[],
	socket: string,
	holders: readonly number[] | null,
	exists: (path: string) => boolean,
): MovedSession | null {
	const originals = new Set<string>()
	for (const row of rows) {
		const call = dtachInvocation(row.args)
		if (call && call.socket !== socket && (call.flag === '-A' || call.flag === '-n')) originals.add(call.socket)
	}
	if (holders && holders.length > 0)
		for (const from of originals) {
			const found = sessionProcesses(rows, from)
			if (found.master && holders.includes(found.master.pid)) return { ...found, master: found.master, from }
		}
	const sameId = [...originals].filter(from => basename(from) === basename(socket) && !exists(from))
	if (sameId.length !== 1) return null
	const from = sameId[0] as string
	const found = sessionProcesses(rows, from)
	return found.master ? { ...found, master: found.master, from } : null
}

// ---------- responsible process (information only) ----------

export interface Responsible {
	pid: number
	responsiblePid: number | null
	responsiblePath: string | null
}

/** `<host> responsible <pid>…` → JSON lines. */
export function parseResponsible(output: string): Map<number, Responsible> {
	const map = new Map<number, Responsible>()
	for (const line of output.split('\n')) {
		if (!line.trim()) continue
		try {
			const value = JSON.parse(line) as Record<string, unknown>
			if (typeof value.pid !== 'number') continue
			map.set(value.pid, {
				pid: value.pid,
				responsiblePid: typeof value.responsiblePid === 'number' ? value.responsiblePid : null,
				responsiblePath: typeof value.responsiblePath === 'string' ? value.responsiblePath : null,
			})
		} catch {
			// skip
		}
	}
	return map
}

/** `/x/Foo.app/Contents/MacOS/Foo` → `/x/Foo.app`; a plain binary → null. */
export function bundleOfExecutable(path: string): string | null {
	return /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(path)?.[1] ?? null
}

// ---------- TCC (best effort) ----------

export type TccValue = 'allowed' | 'denied' | 'limited' | 'unknown'

export interface TccReading {
	readable: boolean
	detail: string | null
	/** client (bundle id or path) → value. */
	clients: Map<string, TccValue>
}

export function tccValue(authValue: number): TccValue {
	return authValue === 2 ? 'allowed' : authValue === 0 ? 'denied' : authValue === 3 ? 'limited' : 'unknown'
}

/** sqlite3 `client|client_type|auth_value` lines → client → value (any allowed row wins). */
export function parseTccRows(output: string): Map<string, TccValue> {
	const map = new Map<string, TccValue>()
	for (const line of output.split('\n')) {
		const parts = line.split('|')
		if (parts.length < 3) continue
		const client = parts.slice(0, -2).join('|')
		const value = tccValue(Number(parts[parts.length - 1]))
		if (map.get(client) !== 'allowed') map.set(client, value)
	}
	return map
}

export async function readTcc(run: CommandRunner, db: string = SYSTEM_TCC_DB): Promise<TccReading> {
	const sql = "SELECT client, client_type, auth_value FROM access WHERE service = 'kTCCServiceSystemPolicyAllFiles';"
	const result = await run(SQLITE, ['-readonly', db, sql], { timeoutMs: 5_000 })
	if (result.code !== 0)
		return { readable: false, detail: 'unknown (this terminal has no Full Disk Access)', clients: new Map() }
	return { readable: true, detail: null, clients: parseTccRows(result.stdout) }
}

// ---------- terminals ----------

/** `held`: something holds the socket, but no dtach master among the holders. */
export type TerminalOrigin = 'host' | 'outside' | 'no-master' | 'held' | 'unknown'

export interface TerminalReport {
	socket: string
	masterPid: number | null
	shellPid: number | null
	origin: TerminalOrigin
	/** Terminal transfer moved it here; its master was started with this socket path. */
	movedFrom: string | null
	/** lsof holders, only read when no master's argv names the socket (null: not read or lsof failed). */
	holders: number[] | null
	responsible: { pid: number | null; path: string | null; gone: boolean } | null
	/** TCC value for the responsible identity (outside terminals), when known. */
	responsibleTcc: TccValue | null
	verdict: string
}

/** Sockets in the live root that are not terminals: Helm's Claude hooks hub (app/src/claude-remote/hub.ts). */
const NON_TERMINAL_SOCKETS = new Set(['claude-remote.sock'])

/** A terminal socket name as app/src/sessions.ts makes them (`<session id>.sock`). */
export function isTerminalSocketName(name: string): boolean {
	return /^[a-z0-9-]{1,64}\.sock$/i.test(name) && !NON_TERMINAL_SOCKETS.has(name)
}

/** Every terminal socket directly under each root and under `<root>/profiles/<profile>/`. */
export async function listSockets(roots: readonly string[]): Promise<string[]> {
	const sockets: string[] = []
	const scan = async (dir: string) => {
		let names: string[]
		try {
			names = await readdir(dir)
		} catch {
			return
		}
		for (const name of names.sort()) if (isTerminalSocketName(name)) sockets.push(join(dir, name))
	}
	for (const root of roots) {
		await scan(root)
		let profiles: string[] = []
		try {
			profiles = await readdir(join(root, 'profiles'))
		} catch {
			// no profiles dir
		}
		for (const profile of profiles.sort()) await scan(join(root, 'profiles', profile))
	}
	return sockets
}

export function fdaWords(fda: string | null): string {
	return fda === 'granted'
		? 'has Full Disk Access'
		: fda === 'denied'
			? 'has NO Full Disk Access'
			: 'Full Disk Access unknown'
}

export interface VerdictExtra {
	movedFrom?: string | null
	holders?: readonly number[] | null
	/** Why the origin is unknown (default: the process table was unreadable). */
	unknown?: string
}

export function terminalVerdict(
	origin: TerminalOrigin,
	hostFda: string | null,
	responsible: TerminalReport['responsible'],
	tcc: TccValue | null,
	extra: VerdictExtra = {},
): string {
	const moved = extra.movedFrom ? `moved here from ${extra.movedFrom} (terminal transfer) · ` : ''
	if (origin === 'host') return `${moved}created by the host, which ${fdaWords(hostFda)}`
	if (origin === 'no-master') return 'no master process (nothing holds the socket file)'
	if (origin === 'held')
		return `held by pid ${(extra.holders ?? []).join(', ')}, but no dtach master among them (access unknown)`
	if (origin === 'unknown') return extra.unknown ?? 'process table unreadable'
	const who = responsible?.path ? ` · responsible: ${responsible.path}${tcc ? ` (Full Disk Access: ${tcc})` : ''}` : ''
	return `${moved}created outside the host — access unknown${who}`
}

export interface TerminalScan {
	terminals: TerminalReport[]
	note: string | null
}

export async function scanTerminals(
	deps: DoctorDeps,
	rows: ProcessRow[] | null,
	ledger: LedgerEntry[],
	hostFda: string | null,
	tcc: TccReading,
): Promise<TerminalScan> {
	const roots = deps.socketRoots ?? [`/tmp/helm-${deps.uid}`]
	const exists = deps.exists ?? existsSync
	const sockets = await listSockets(roots)
	interface Found {
		socket: string
		processes: SessionProcesses
		origin: TerminalOrigin
		extra: VerdictExtra
	}
	const found: Found[] = []
	for (const socket of sockets) {
		if (!rows) {
			found.push({ socket, processes: { master: null, shell: null }, origin: 'unknown', extra: {} })
			continue
		}
		const processes = sessionProcesses(rows, socket)
		if (processes.master) {
			const origin = ledgerMatch(ledger, socket, processes.master) ? 'host' : 'outside'
			found.push({ socket, processes, origin, extra: {} })
			continue
		}
		// No argv names it: a terminal moved by terminal transfer keeps its original path in the master's argv.
		const holders = await socketHolders(deps.run, socket)
		const moved = movedSession(rows, socket, holders, exists)
		if (moved) {
			const origin = ledgerMatchByMaster(ledger, moved.master) ? 'host' : 'outside'
			found.push({ socket, processes: moved, origin, extra: { movedFrom: moved.from, holders } })
		} else if (holders === null)
			found.push({
				socket,
				processes,
				origin: 'unknown',
				extra: { holders, unknown: 'no master names this socket and lsof failed: cannot tell' },
			})
		else if (holders.length > 0) found.push({ socket, processes, origin: 'held', extra: { holders } })
		else found.push({ socket, processes, origin: 'no-master', extra: { holders } })
	}
	let responsible = new Map<number, Responsible>()
	let note: string | null = null
	const shells = found.map(item => item.processes.shell?.pid).filter((pid): pid is number => typeof pid === 'number')
	if (shells.length > 0 && existsSync(deps.paths.executable)) {
		const result = await deps.run(deps.paths.executable, ['responsible', ...shells.map(String)], { timeoutMs: 5_000 })
		if (result.code === 0) responsible = parseResponsible(result.stdout)
		else note = `responsible process unavailable: ${firstLine(result.stderr) || result.code}`
	} else if (shells.length > 0) note = 'responsible process unavailable (the host bundle is not installed)'
	const terminals = found.map(({ socket, processes, origin, extra }): TerminalReport => {
		const reading = processes.shell ? responsible.get(processes.shell.pid) : undefined
		const resp = reading
			? { pid: reading.responsiblePid, path: reading.responsiblePath, gone: reading.responsiblePath === null }
			: null
		let respTcc: TccValue | null = null
		if (origin === 'outside' && resp?.path && tcc.readable) {
			const bundle = bundleOfExecutable(resp.path)
			respTcc = tcc.clients.get(resp.path) ?? null
			if (!respTcc && bundle) respTcc = tcc.clients.get(bundle) ?? null
		}
		return {
			socket,
			masterPid: processes.master?.pid ?? null,
			shellPid: processes.shell?.pid ?? null,
			origin,
			movedFrom: extra.movedFrom ?? null,
			holders: extra.holders ? [...extra.holders] : null,
			responsible: resp,
			responsibleTcc: respTcc,
			verdict: terminalVerdict(origin, hostFda, resp, respTcc, extra),
		}
	})
	return { terminals, note }
}

/** Bundle ids of `responsible` paths, for TCC lookups keyed by bundle id. */
export async function addBundleIds(run: CommandRunner, terminals: TerminalReport[], tcc: TccReading): Promise<void> {
	if (!tcc.readable) return
	const cache = new Map<string, string | null>()
	for (const terminal of terminals) {
		if (terminal.origin !== 'outside' || terminal.responsibleTcc || !terminal.responsible?.path) continue
		const bundle = bundleOfExecutable(terminal.responsible.path)
		if (!bundle) continue
		if (!cache.has(bundle)) {
			const read = await run('/usr/bin/plutil', [
				'-extract',
				'CFBundleIdentifier',
				'raw',
				join(bundle, 'Contents', 'Info.plist'),
			])
			cache.set(bundle, read.code === 0 ? read.stdout.trim() || null : null)
		}
		const id = cache.get(bundle)
		if (id) {
			terminal.responsibleTcc = tcc.clients.get(id) ?? null
			terminal.verdict = terminalVerdict(terminal.origin, null, terminal.responsible, terminal.responsibleTcc, {
				movedFrom: terminal.movedFrom,
			})
		}
	}
}

// ---------- probe ----------

export interface ProbeCheck {
	name: string
	ok: boolean
	detail: string
}

export interface ProbeResult {
	ok: boolean
	skipped: string | null
	checks: ProbeCheck[]
	cleanup: string[]
}

/**
 * The probe session's script. Paths come as positional parameters, never inside the script text:
 * $1 result file, $2 repository root (for git), $3 node, $4 the Documents folder.
 */
export const PROBE_SCRIPT = [
	'out="$1.tmp"',
	': > "$out"',
	'check() { name="$1"; shift; if err=$("$@" 2>&1 >/dev/null); then printf "%s\\tok\\n" "$name" >> "$out"; else printf "%s\\tfail\\t%s\\n" "$name" "$(printf "%s" "$err" | head -n 1)" >> "$out"; fi; }',
	'check ls ls "$4"',
	'check git git -C "$2" rev-parse --git-dir',
	'check node "$3" -e "require(\\"fs\\").readdirSync(process.argv[1])" "$4"',
	'mv "$out" "$1"',
].join('\n')

/** The probe's result file → checks (missing names fail). */
export function parseProbeResult(text: string): ProbeCheck[] {
	const byName = new Map<string, ProbeCheck>()
	for (const line of text.split('\n')) {
		const [name, state, ...rest] = line.split('\t')
		if (!name || !state) continue
		byName.set(name, { name, ok: state === 'ok', detail: state === 'ok' ? 'ok' : rest.join(' ').trim() || 'failed' })
	}
	return ['ls', 'git', 'node'].map(name => byName.get(name) ?? { name, ok: false, detail: 'no result' })
}

/** `dtach -n <probeRoot>/probe-<hex>.sock …` exactly: the only processes the probe may ever signal. */
export function probeSocketOf(args: string, probeRoot: string): string | null {
	const words = args.trim().split(/\s+/)
	if (!/(^|\/)dtach$/.test(words[0] ?? '') || words[1] !== '-n') return null
	const socket = words[2] ?? ''
	const prefix = `${probeRoot}/probe-`
	if (!socket.startsWith(prefix) || !/^[0-9a-f]{8,64}\.sock$/.test(socket.slice(prefix.length))) return null
	return socket
}

async function ensureProbeRoot(root: string, uid: number): Promise<void> {
	await mkdir(root, { recursive: true, mode: 0o700 })
	const stat = lstatSync(root)
	if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid)
		throw new Error(`${root} is not a private directory of this user`)
	if ((stat.mode & 0o777) !== 0o700) await chmod(root, 0o700)
}

async function killProbeMasters(deps: DoctorDeps, probeRoot: string, only?: string): Promise<string[]> {
	const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal))
	const rows = (await readProcessTable(deps.run)) ?? []
	const done: string[] = []
	for (const row of rows) {
		const socket = probeSocketOf(row.args, probeRoot)
		if (!socket || (only && socket !== only)) continue
		try {
			kill(row.pid, 'SIGTERM')
			done.push(`stopped probe master ${row.pid}`)
		} catch {
			// already gone
		}
	}
	return done
}

async function removeProbeSockets(probeRoot: string, only?: string): Promise<string[]> {
	const removed: string[] = []
	let names: string[] = []
	try {
		names = await readdir(probeRoot)
	} catch {
		return removed
	}
	for (const name of names) {
		if (!/^probe-[0-9a-f]{8,64}\.sock$/.test(name)) continue
		const path = join(probeRoot, name)
		if (only && path !== only) continue
		await unlink(path).then(
			() => removed.push(`removed ${path}`),
			() => undefined,
		)
	}
	return removed
}

export async function runProbe(deps: DoctorDeps, hostFda: string | null): Promise<ProbeResult> {
	if (hostFda !== 'granted')
		return { ok: false, skipped: 'the host has no Full Disk Access (or does not answer)', checks: [], cleanup: [] }
	const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
	const probeRoot = deps.probeRoot ?? `/tmp/helm-probe-${deps.uid}`
	const cleanup: string[] = []
	await ensureProbeRoot(probeRoot, deps.uid)
	// Leftovers of an earlier probe first.
	cleanup.push(...(await killProbeMasters(deps, probeRoot)))
	if (cleanup.length > 0) await sleep(200)
	cleanup.push(...(await removeProbeSockets(probeRoot)))

	const socket = `${probeRoot}/probe-${randomBytes(8).toString('hex')}.sock`
	const tmp = await mkdtemp(join(tmpdir(), 'helm-probe-'))
	await chmod(tmp, 0o700)
	const resultFile = join(tmp, 'result')
	const home = deps.home
	try {
		const env: Record<string, string> = {
			HOME: home,
			PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
			USER: process.env.USER ?? '',
			LANG: process.env.LANG ?? 'en_US.UTF-8',
		}
		try {
			await deps.client(deps.paths.control).create({
				socket,
				program: '/bin/sh',
				args: [
					'-c',
					PROBE_SCRIPT,
					'helm-probe',
					resultFile,
					deps.repoRoot,
					deps.nodePath ?? process.execPath,
					join(home, 'Documents'),
				],
				env,
				cwd: home,
				gate: false,
			})
		} catch (error) {
			return {
				ok: false,
				skipped: `the host did not start the probe session: ${error instanceof Error ? error.message : error}`,
				checks: [],
				cleanup,
			}
		}
		const deadline = Date.now() + 10_000
		let text: string | null = null
		while (Date.now() < deadline) {
			text = await readFile(resultFile, 'utf8').catch(() => null)
			if (text !== null) break
			await sleep(100)
		}
		if (text === null)
			return { ok: false, skipped: 'the probe session wrote no result within 10 s', checks: [], cleanup }
		const checks = parseProbeResult(text)
		return { ok: checks.every(check => check.ok), skipped: null, checks, cleanup }
	} finally {
		cleanup.push(...(await killProbeMasters(deps, probeRoot, socket)))
		cleanup.push(...(await removeProbeSockets(probeRoot, socket)))
		await rm(tmp, { recursive: true, force: true })
	}
}

export function probeLines(probe: ProbeResult): string[] {
	if (probe.skipped) return [`  ✗ probe: ${probe.skipped}`]
	return probe.checks.map(check => `  ${check.ok ? '✓' : '✗'} ${check.name} ~/Documents: ${check.detail}`)
}

// ---------- sections ----------

export function signingSection(status: SigningStatus, now: Date): DoctorSection {
	const checks: DoctorCheck[] = []
	checks.push(
		status.keychainExists
			? { status: 'ok', label: 'keychain', detail: status.keychain }
			: { status: 'fail', label: 'keychain', detail: `missing (${status.keychain}); run: helm signing setup` },
	)
	if (status.keychainExists) {
		if (status.identity === 'missing')
			checks.push({ status: 'fail', label: 'identity', detail: status.detail ?? 'missing' })
		else
			checks.push({
				status: 'ok',
				label: 'identity',
				detail: `"${SIGNING_CERT_NAME}"${status.identity === 'untrusted' ? ' (self-signed, outside the trust settings: expected)' : ''}`,
			})
	}
	if (status.certificate) {
		const days = Math.floor((status.certificate.notAfter.getTime() - now.getTime()) / 86_400_000)
		checks.push({ status: 'info', label: 'certificate', detail: `SHA-1 ${status.certificate.sha1}` })
		checks.push({
			status: days < 0 ? 'fail' : days < 60 ? 'warn' : 'ok',
			label: 'expires',
			detail: `${status.certificate.notAfter.toISOString().slice(0, 10)} (${days < 0 ? 'expired' : `${days} days`})`,
		})
	}
	return { title: 'Signing', checks }
}

export function hostSection(state: HostState, signing: SigningStatus | null): DoctorSection {
	const checks: DoctorCheck[] = []
	const installed = state.bundle || state.plist || state.marker.state !== 'absent' || state.launchd.loaded
	if (!installed) {
		checks.push({
			status: 'fail',
			label: 'host',
			detail:
				'not installed: new terminals are created by Helm itself, without Full Disk Access of their own (run: helm fda install)',
		})
		return { title: 'Terminal host', checks }
	}
	if (state.marker.state === 'valid')
		checks.push({
			status: 'ok',
			label: 'enabled',
			detail: `new terminals go through the host (marker build ${state.marker.value.build})`,
		})
	else if (state.marker.state === 'invalid')
		checks.push({ status: 'fail', label: 'enabled', detail: `the installed marker is invalid: ${state.marker.detail}` })
	else
		checks.push({
			status: 'fail',
			label: 'enabled',
			detail: 'no: Helm still creates terminals itself (after the grant run: helm terminal-host enable)',
		})
	checks.push(
		state.bundle
			? { status: 'ok', label: 'bundle', detail: 'present' }
			: { status: 'fail', label: 'bundle', detail: 'missing' },
	)
	checks.push(
		state.plist
			? { status: 'ok', label: 'LaunchAgent', detail: 'present' }
			: { status: 'fail', label: 'LaunchAgent', detail: 'plist missing' },
	)
	checks.push(
		state.launchd.loaded
			? {
					status: state.launchd.pid ? 'ok' : 'warn',
					label: 'launchd',
					detail: `${state.launchd.state ?? 'loaded'}${state.launchd.pid ? `, pid ${state.launchd.pid}` : ''}`,
				}
			: { status: 'fail', label: 'launchd', detail: 'not loaded' },
	)
	if (state.hello.ok) {
		const hello = state.hello.value
		checks.push({
			status: hello.protocol === TERMINAL_HOST_PROTOCOL ? 'ok' : 'fail',
			label: 'hello',
			detail: `protocol ${hello.protocol}${hello.protocol === TERMINAL_HOST_PROTOCOL ? '' : ` (this Helm speaks ${TERMINAL_HOST_PROTOCOL})`}, build ${hello.build}, pid ${hello.pid}`,
		})
		checks.push({
			status: hello.fda === 'granted' ? 'ok' : 'fail',
			label: 'Full Disk Access',
			detail: `${hello.fda}${hello.fdaDetail ? ` (${hello.fdaDetail})` : ''}`,
		})
		if (state.marker.state === 'valid' && state.marker.value.build !== hello.build)
			checks.push({
				status: 'warn',
				label: 'build',
				detail: `running ${hello.build}, enabled with ${state.marker.value.build} (run: helm terminal-host enable)`,
			})
	} else checks.push({ status: 'fail', label: 'hello', detail: `${state.hello.kind}: ${state.hello.message}` })
	if (state.bundle) {
		const sha1 = signing?.certificate?.sha1
		const expected = sha1 ? expectedDesignatedRequirement(TERMINAL_HOST_BUNDLE_ID, sha1) : null
		const matchesCert = sha1 ? designatedRequirementMatches(state.requirement, TERMINAL_HOST_BUNDLE_ID, sha1) : false
		const matchesMarker =
			state.marker.state !== 'valid' ||
			(state.requirement !== null && state.requirement === state.marker.value.designatedRequirement)
		checks.push({
			status: matchesCert && matchesMarker ? 'ok' : 'fail',
			label: 'requirement',
			detail: `${state.requirement ?? 'unsigned or unreadable'}${
				!matchesCert
					? ` (expected ${expected ?? 'a signing certificate'})`
					: !matchesMarker
						? ' (differs from the enabled marker)'
						: ''
			}`,
		})
	}
	checks.push({
		status: 'info',
		label: 'ledger',
		detail: `${state.ledger.entries} entries, ${state.ledger.bytes} bytes`,
	})
	return { title: 'Terminal host', checks }
}

export interface DesktopResponsible {
	readings: Map<number, Responsible>
	/** Why there are no readings (no host bundle, the helper failed). */
	note: string | null
}

/** `<host> responsible <pid>…` for the running desktops (read-only; needs the installed host bundle). */
export async function readDesktopResponsible(
	deps: Pick<DoctorDeps, 'paths' | 'run' | 'exists'>,
	processes: readonly DesktopProcess[],
): Promise<DesktopResponsible> {
	if (processes.length === 0) return { readings: new Map(), note: null }
	if (!(deps.exists ?? existsSync)(deps.paths.executable))
		return { readings: new Map(), note: 'responsible process unavailable (the terminal host is not installed)' }
	const result = await deps.run(deps.paths.executable, ['responsible', ...processes.map(proc => String(proc.pid))], {
		timeoutMs: 5_000,
	})
	if (result.code !== 0)
		return {
			readings: new Map(),
			note: `responsible process unavailable: ${firstLine(result.stderr) || result.code}`,
		}
	return { readings: parseResponsible(result.stdout), note: null }
}

/** A desktop process is its own responsible process (Helm.app's own grant applies) or not. */
export function desktopResponsibleCheck(proc: DesktopProcess, reading: Responsible | undefined): DoctorCheck {
	const label = `pid ${proc.pid} responsible`
	if (!reading || (reading.responsiblePid === null && reading.responsiblePath === null))
		return { status: 'info', label, detail: 'unknown' }
	const itself = reading.responsiblePid === proc.pid || reading.responsiblePath === proc.executable
	const name = proc.kind === 'signed' ? 'Helm.app' : 'this Electron'
	if (itself)
		return {
			status: 'ok',
			label,
			detail: `${name} itself${proc.kind === 'signed' ? ': its own Full Disk Access grant applies' : ''}`,
		}
	const who = `${reading.responsiblePath ?? 'unknown path'}${reading.responsiblePid ? ` (pid ${reading.responsiblePid})` : ''}`
	return {
		status: proc.kind === 'signed' ? 'warn' : 'info',
		label,
		detail: `${who}, not ${name} itself: it runs under that process's access${
			proc.kind === 'signed' ? ' (start it with bun run start once the terminal host is installed)' : ''
		}`,
	}
}

export function desktopSection(
	state: DesktopState,
	signing: SigningStatus | null,
	responsible?: DesktopResponsible,
): DoctorSection {
	const checks: DoctorCheck[] = []
	if (state.marker.state === 'valid') {
		checks.push({
			status: 'ok',
			label: 'Helm.app',
			detail: `installed from Electron ${state.marker.value.electronVersion}`,
		})
		if (!state.bundle) checks.push({ status: 'fail', label: 'bundle', detail: 'missing (run: helm desktop install)' })
		else {
			const sha1 = signing?.certificate?.sha1
			const ok = sha1 ? designatedRequirementMatches(state.requirement, DESKTOP_BUNDLE_ID, sha1) : false
			checks.push({
				status: ok ? 'ok' : 'fail',
				label: 'requirement',
				detail: `${state.requirement ?? 'unsigned or unreadable'}${ok ? '' : ` (expected ${sha1 ? expectedDesignatedRequirement(DESKTOP_BUNDLE_ID, sha1) : 'a signing certificate'})`}`,
			})
		}
		checks.push(
			state.checkoutElectron === state.marker.value.electronVersion
				? { status: 'ok', label: 'Electron', detail: `matches the checkout (${state.checkoutElectron})` }
				: {
						status: 'warn',
						label: 'Electron',
						detail: `checkout has ${state.checkoutElectron ?? 'unknown'}: bun run start launches plain Electron until helm desktop install`,
					},
		)
	} else if (state.marker.state === 'invalid')
		checks.push({ status: 'fail', label: 'Helm.app', detail: `marker invalid: ${state.marker.detail}` })
	else
		checks.push({
			status: 'fail',
			label: 'Helm.app',
			detail: 'not installed: Helm runs as the unsigned node_modules Electron (run: helm fda install)',
		})
	if (state.processes.length === 0) checks.push({ status: 'info', label: 'running', detail: 'no Helm desktop process' })
	for (const proc of state.processes) {
		checks.push({
			status: proc.kind === 'signed' ? 'ok' : proc.kind === 'plain' ? 'warn' : 'info',
			label: `pid ${proc.pid}`,
			detail: `${proc.kind === 'signed' ? 'signed Helm.app' : proc.kind === 'plain' ? 'plain node_modules Electron' : 'other Electron app'}: ${proc.executable}`,
		})
		if (responsible && responsible.note === null && proc.kind !== 'other')
			checks.push(desktopResponsibleCheck(proc, responsible.readings.get(proc.pid)))
	}
	if (responsible?.note) checks.push({ status: 'info', label: 'responsible', detail: responsible.note })
	return { title: 'Desktop', checks }
}

export function tccSection(tcc: TccReading): DoctorSection {
	if (!tcc.readable)
		return {
			title: 'Full Disk Access (TCC)',
			checks: [{ status: 'info', label: 'TCC', detail: tcc.detail ?? 'unknown' }],
		}
	return {
		title: 'Full Disk Access (TCC)',
		checks: TCC_CLIENTS.map(client => {
			const value = tcc.clients.get(client) ?? null
			return { status: 'info' as const, label: client, detail: value ?? 'no entry' }
		}),
	}
}

export function terminalsSection(scan: TerminalScan): DoctorSection {
	const checks: DoctorCheck[] = scan.terminals.map(terminal => ({
		status: terminal.origin === 'host' ? 'ok' : terminal.origin === 'outside' ? 'warn' : 'info',
		label: terminal.socket,
		detail: [
			terminal.masterPid ? `master ${terminal.masterPid}` : null,
			terminal.shellPid ? `shell ${terminal.shellPid}` : null,
			terminal.verdict,
		]
			.filter(Boolean)
			.join(' · '),
	}))
	if (scan.terminals.length === 0) checks.push({ status: 'info', label: 'terminals', detail: 'no terminal sockets' })
	checks.push({
		status: 'info',
		label: 'note',
		detail: scan.note ?? 'the responsible process is information only: for orphaned processes it is no proof',
	})
	return { title: 'Terminals', checks }
}

// ---------- report ----------

export interface DoctorReport {
	ok: boolean
	sections: DoctorSection[]
	terminals: TerminalReport[]
	probe: ProbeResult | null
}

export async function runDoctor(deps: DoctorDeps, options: { probe: boolean }): Promise<DoctorReport> {
	const now = (deps.now ?? (() => new Date()))()
	const signing = await readSigningStatus(deps)
	const host = await readHostState({ paths: deps.paths, run: deps.run, uid: deps.uid, client: deps.client })
	const desktop = await readDesktopState({ paths: deps.paths, run: deps.run, repoRoot: deps.repoRoot })
	const tcc = await readTcc(deps.run, deps.tccDb)
	let ledger: LedgerEntry[] = []
	try {
		ledger = parseLedger(await readFile(deps.paths.ledger, 'utf8'))
	} catch {
		// no ledger
	}
	const hostFda = host.hello.ok ? host.hello.value.fda : null
	const rows = await readProcessTable(deps.run)
	const scan = await scanTerminals(deps, rows, ledger, hostFda, tcc)
	await addBundleIds(deps.run, scan.terminals, tcc)
	const sections = [
		signingSection(signing, now),
		hostSection(host, signing),
		desktopSection(desktop, signing, await readDesktopResponsible(deps, desktop.processes)),
		tccSection(tcc),
		terminalsSection(scan),
	]
	const probe = options.probe ? await runProbe(deps, hostFda) : null
	const ok =
		sections.every(section => section.checks.every(check => check.status !== 'fail')) && (probe === null || probe.ok)
	return { ok, sections, terminals: scan.terminals, probe }
}

const MARK: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' }

export function formatSection(section: DoctorSection): string[] {
	const width = Math.min(24, Math.max(...section.checks.map(check => check.label.length), 0))
	return [
		section.title,
		...section.checks.map(check => `  ${MARK[check.status]} ${check.label.padEnd(width)}  ${check.detail}`),
	]
}

export function formatReport(report: DoctorReport): string[] {
	const lines: string[] = []
	for (const section of report.sections) {
		lines.push(...formatSection(section), '')
	}
	if (report.probe) lines.push('Probe', ...probeLines(report.probe), '')
	lines.push(report.ok ? 'All good.' : 'Problems found.')
	return lines
}

export function reportJson(report: DoctorReport): unknown {
	return report
}

export function defaultHome(): string {
	return homedir()
}
