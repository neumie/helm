import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { refuse } from '../../src/document-review/refusal'
import type { TerminalEntry, TerminalList, TerminalOpenCommand, TerminalOpened } from '../../src/terminal/protocol'

/**
 * `helm term open` in the desktop. The CLI's command never reaches the renderer: main keeps a one-shot launch for
 * a fresh session id, registers that id as an ordinary terminal (title pinned like a manual rename) and asks the
 * current renderer to restore it. The renderer's ordinary `pty:spawn` for that id is the one place the launch is
 * used: `dtach -A` then creates the session with the shell running the command, at the renderer's real size. So the
 * terminal is an ordinary Helm terminal from the first byte: same registry row, socket, buffers, close and restore.
 */

/** What `pty:spawn` runs for a launched session instead of a plain login shell. */
export interface TerminalLaunch {
	sessionId: string
	profileId: string
	cwd: string
	/** The program dtach runs: the user's shell, or /bin/sh for a shell that is not POSIX (fish, nu, …). */
	program: string
	/** Its arguments, e.g. ['-l'] or ['-l', '-i', '-c', LAUNCH_SCRIPT, shell, ...command]. */
	shellArgs: string[]
}

export interface RendererOpen {
	sessionId: string
	customName: string | null
	focus: boolean
}

export interface TerminalRegistryView {
	add(sessionId: string): void
	remove(sessionId: string): void
	setCustomName(sessionId: string, name: string | null): void
	ids(): string[]
	get(sessionId: string):
		| {
				createdAt: string
				order?: number
				lastTitle?: string
				customName?: string
				parked?: boolean
				backing?: string
				scheduledClosePending?: boolean
		  }
		| undefined
}

export interface TerminalOpenDependencies {
	/** The active profile and its session-IPC token; null while Helm switches profiles or closes. */
	profile(): { id: string; token: string } | null
	allowsToken(token: string): boolean
	/** Persistent terminal support of the active profile; null without dtach. */
	registry(): TerminalRegistryView | null
	socketPath(sessionId: string): string
	newSessionId(): string
	shell(): string
	/** Ask the current renderer to restore this session; false when no ready window takes it. */
	openInRenderer(open: RendererOpen, profileToken: string): boolean
	focusWindow(): void
	probe(socket: string): Promise<'live' | 'dead' | 'unknown'>
	/** pid → {ppid, command} of every process, or null when the table could not be read. */
	processes(): Promise<Map<number, { ppid: number; command: string }> | null>
	/** Current folder of each pid that could be read. */
	cwds(pids: number[]): Promise<Map<number, string>>
	sleep(ms: number): Promise<void>
	/** How long the renderer has to start the terminal. */
	timeoutMs?: number
}

/** The exact shell argv for one launch (pure). Without a command: the same login shell as New terminal. */
/** Shells whose `-c SCRIPT ARG0 ARGS…` sets `$0` and `"$@"` the POSIX way. */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'yash'])
/**
 * Runs the command word for word from the positional parameters (never parsed as shell text, so nothing in it can
 * be quoted wrongly), then the tab continues as an ordinary login shell ($0) in the same folder.
 */
export const LAUNCH_SCRIPT = '"$@"; exec "$0" -l'

export function launchShellArgs(
	shell: string,
	command: string[] | undefined,
): { program: string; shellArgs: string[] } {
	if (!command?.length) return { program: shell, shellArgs: ['-l'] }
	// An interactive login shell reads the same startup files as any Helm terminal (PATH, aliases). A shell that is
	// not POSIX runs the command through /bin/sh instead, then still becomes itself.
	const posix = POSIX_SHELLS.has(basename(shell).replace(/^-/, ''))
	return {
		program: posix ? shell : '/bin/sh',
		shellArgs: [...(posix ? ['-l', '-i'] : ['-l']), '-c', LAUNCH_SCRIPT, shell, ...command],
	}
}

/** A real, accessible folder, by its canonical path; null otherwise. */
export async function canonicalDirectory(path: string): Promise<string | null> {
	try {
		const canonical = await realpath(path)
		if (!(await stat(canonical)).isDirectory()) return null
		await access(canonical, constants.R_OK | constants.X_OK)
		return canonical
	} catch {
		return null
	}
}

const hasControl = (text: string) => {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index)
		if (code < 32 || (code >= 127 && code <= 159)) return true
	}
	return false
}

interface PendingOpen {
	launch: TerminalLaunch
	taken: boolean
	settle(result: { pid: number | null } | Error): void
}

export class TerminalOpener {
	readonly #deps: TerminalOpenDependencies
	readonly #pending = new Map<string, PendingOpen>()
	constructor(deps: TerminalOpenDependencies) {
		this.#deps = deps
	}

	async open(command: TerminalOpenCommand, signal: AbortSignal): Promise<TerminalOpened> {
		const profile = this.#deps.profile()
		if (!profile || !this.#deps.allowsToken(profile.token))
			throw refuse('No Helm profile is active (Helm is starting, switching profiles or closing). Nothing was opened.')
		const registry = this.#deps.registry()
		if (!registry)
			throw refuse('Persistent Helm terminals are unavailable here (dtach is missing). Nothing was opened.')
		const cwd = await canonicalDirectory(command.cwd)
		if (cwd === null)
			throw refuse(
				`Folder ${basename(command.cwd) || command.cwd} does not exist or cannot be opened. Nothing was opened.`,
			)
		if (signal.aborted) throw refuse('helm term open was cancelled. Nothing was opened.')
		const current = this.#deps.profile()
		if (!current || current.id !== profile.id || !this.#deps.allowsToken(profile.token))
			throw refuse('The active Helm profile changed. Nothing was opened; try again.')
		const sessionId = this.#deps.newSessionId()
		const title = command.title?.trim() || null
		const launch: TerminalLaunch = {
			sessionId,
			profileId: profile.id,
			cwd,
			...launchShellArgs(this.#deps.shell(), command.command),
		}
		let settle!: PendingOpen['settle']
		const started = new Promise<{ pid: number | null } | Error>(resolve => {
			settle = resolve
		})
		const pending: PendingOpen = { launch, taken: false, settle: result => settle(result) }
		this.#pending.set(sessionId, pending)
		registry.add(sessionId)
		if (title) registry.setCustomName(sessionId, title)
		const sent = this.#deps.openInRenderer(
			{ sessionId, customName: title, focus: command.focus === true },
			profile.token,
		)
		if (!sent) {
			this.#forget(sessionId, registry)
			throw refuse('The Helm window is not ready (it is starting, reloading or closed). Nothing was opened; try again.')
		}
		const timer = setTimeout(() => pending.settle(new Error('timeout')), this.#deps.timeoutMs ?? 20_000)
		const result = await started
		clearTimeout(timer)
		if (result instanceof Error) {
			if (!pending.taken) {
				// The renderer never asked for it: nothing runs. Drop the row so no plain shell appears later.
				this.#forget(sessionId, registry)
				throw refuse('The Helm window did not open the terminal in time. Nothing was started; try again.')
			}
			this.#pending.delete(sessionId)
			if (result.message === 'timeout')
				throw refuse(
					`Helm started terminal ${sessionId} but did not confirm it in time. Check helm term ls before opening it again.`,
				)
			throw refuse(`Helm could not start terminal ${sessionId}: ${result.message.slice(0, 160)}`)
		}
		this.#pending.delete(sessionId)
		if (command.focus) this.#deps.focusWindow()
		return { sessionId, profileId: profile.id, title, cwd, pid: result.pid }
	}

	/**
	 * Called by `pty:spawn` for a restored session id: the launch to run instead of a plain shell, once, and only in
	 * the profile it was made for. Null for every ordinary terminal.
	 */
	take(sessionId: string, profileId: string): TerminalLaunch | null {
		const pending = this.#pending.get(sessionId)
		if (!pending || pending.taken || pending.launch.profileId !== profileId) return null
		pending.taken = true
		return pending.launch
	}

	/** `pty:spawn` started the launch (or failed to). Finds the shell's pid best-effort, then answers the CLI. */
	async started(sessionId: string, error?: Error): Promise<void> {
		const pending = this.#pending.get(sessionId)
		if (!pending?.taken) return
		if (error) {
			pending.settle(error)
			return
		}
		pending.settle({ pid: await this.#shellPid(this.#deps.socketPath(sessionId)) })
	}

	#forget(sessionId: string, registry: TerminalRegistryView): void {
		this.#pending.delete(sessionId)
		registry.remove(sessionId)
	}

	/** The dtach master forks the shell; dtach -A clients have no children. A few tries: the fork is not instant. */
	async #shellPid(socket: string): Promise<number | null> {
		for (let attempt = 0; attempt < 6; attempt++) {
			const table = await this.#deps.processes()
			if (table) {
				const shells = shellsBySocket(table, [socket])
				const pid = shells.get(socket)
				if (pid) return pid
			}
			await this.#deps.sleep(150)
		}
		return null
	}

	/** `helm term ls`: the active profile's ordinary terminals in their order. */
	async list(signal: AbortSignal): Promise<TerminalList> {
		const profile = this.#deps.profile()
		const registry = this.#deps.registry()
		if (!profile || !registry) throw refuse('No Helm profile with persistent terminals is active. Nothing to list.')
		const rows = registry
			.ids()
			.flatMap(sessionId => {
				const meta = registry.get(sessionId)
				return meta && meta.backing !== 'run-owned' && !meta.scheduledClosePending ? [{ sessionId, meta }] : []
			})
			.sort(
				(a, b) =>
					(a.meta.order ?? Number.MAX_SAFE_INTEGER) - (b.meta.order ?? Number.MAX_SAFE_INTEGER) ||
					a.meta.createdAt.localeCompare(b.meta.createdAt),
			)
			.slice(0, 500)
		const sockets = rows.map(row => this.#deps.socketPath(row.sessionId))
		const [live, table] = await Promise.all([
			Promise.all(sockets.map(socket => this.#deps.probe(socket).catch(() => 'unknown' as const))),
			this.#deps.processes().catch(() => null),
		])
		if (signal.aborted) throw refuse('helm term ls was cancelled.')
		const shells = table ? shellsBySocket(table, sockets) : new Map<string, number>()
		const cwds = shells.size ? await this.#deps.cwds([...shells.values()]).catch(() => new Map()) : new Map()
		const terminals: TerminalEntry[] = rows.map((row, index) => {
			const socket = sockets[index] as string
			const pid = shells.get(socket)
			const cwd = pid !== undefined ? (cwds.get(pid) ?? null) : null
			const title = (row.meta.customName ?? row.meta.lastTitle ?? '').slice(0, 200) || null
			return {
				sessionId: row.sessionId,
				title,
				place: row.meta.parked ? 'background' : 'tab',
				live: live[index] ?? 'unknown',
				cwd: cwd && cwd.length <= 2048 && !hasControl(cwd) ? cwd : null,
			}
		})
		return { profileId: profile.id, terminals }
	}
}

/**
 * For each socket, the pid of the shell its dtach master runs (pure). A dtach process names its socket right after
 * `-A`/`-a`/`-n`/`-c` in argv; only the master has a child (the shell). Sockets renamed since (terminal transfer)
 * are not found: their master keeps the old path in argv.
 */
export function shellsBySocket(
	table: Map<number, { ppid: number; command: string }>,
	sockets: readonly string[],
): Map<string, number> {
	const wanted = new Set(sockets)
	const dtachBySocket = new Map<number, string>()
	for (const [pid, entry] of table) {
		const words = entry.command.split(/\s+/)
		if (!/(^|\/)dtach$/.test(words[0] ?? '')) continue
		const flag = words.findIndex(word => word === '-A' || word === '-a' || word === '-n' || word === '-c')
		const socket = flag >= 0 ? words[flag + 1] : undefined
		if (socket && wanted.has(socket)) dtachBySocket.set(pid, socket)
	}
	const result = new Map<string, number>()
	for (const [pid, entry] of table) {
		const socket = dtachBySocket.get(entry.ppid)
		if (socket && !dtachBySocket.has(pid) && !result.has(socket)) result.set(socket, pid)
	}
	return result
}

const run = (file: string, args: string[]) =>
	new Promise<string | null>(resolve => {
		execFile(file, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
			// lsof exits 1 when one of several pids is gone; its output is still the answer.
			resolve(error && !stdout ? null : stdout)
		})
	})

/** `ps` once: every process's parent and command line. */
export async function readProcessTable(): Promise<Map<number, { ppid: number; command: string }> | null> {
	const out = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,command='])
	if (out === null) return null
	const table = new Map<number, { ppid: number; command: string }>()
	for (const line of out.split('\n')) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
		if (match) table.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] as string })
	}
	return table
}

/** `lsof` once for all pids: each one's current folder. */
export async function readProcessCwds(pids: number[]): Promise<Map<number, string>> {
	const result = new Map<number, string>()
	if (!pids.length) return result
	const out = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')])
	if (out === null) return result
	let pid: number | null = null
	for (const line of out.split('\n')) {
		if (line.startsWith('p')) pid = Number(line.slice(1)) || null
		else if (line.startsWith('n') && pid !== null && !result.has(pid)) result.set(pid, line.slice(1))
	}
	return result
}

export default {
	TerminalOpener,
	LAUNCH_SCRIPT,
	launchShellArgs,
	canonicalDirectory,
	shellsBySocket,
	readProcessTable,
	readProcessCwds,
}
