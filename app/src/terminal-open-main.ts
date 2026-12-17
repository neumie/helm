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
 * used: `dtach -A` (or, with terminal host routing, the host's `dtach -n` before main's `dtach -a` client) then creates
 * the session with the shell running the command, at the renderer's real size. So the terminal is an ordinary Helm
 * terminal from the first byte: same registry row, socket, buffers, close and restore.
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
	isValidSessionId(sessionId: string): boolean
	/** Ordinary terminals of this profile may start (no unresolved terminal-transfer recovery). */
	transferAllows(profileId: string): boolean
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
	/** How long a folder may take to answer (a hung network mount must not hold the one open slot). */
	folderTimeoutMs?: number
}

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

/** C0/C1 controls, bidi overrides/isolates and other invisible format characters: never printed to a caller's TTY. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu
export const printableTitle = (title: string) => title.replace(UNPRINTABLE, '').trim().slice(0, 200)

/** The settle value of an open whose terminal-host create got no answer (TerminalOpener.uncertain). */
const UNCERTAIN = 'terminal-host-uncertain'

/** At most this many withdrawn ids are remembered; each id is fresh, so an old one never comes back. */
const WITHDRAWN_MAX = 256

interface PendingOpen {
	launch: TerminalLaunch
	taken: boolean
	settle(result: { pid: number | null } | Error): void
}

export class TerminalOpener {
	readonly #deps: TerminalOpenDependencies
	readonly #pending = new Map<string, PendingOpen>()
	/** Opens given up before their pty:spawn: a late restore of one must not start a plain shell in their place. */
	readonly #withdrawn = new Set<string>()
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
		const folder = await settleWithin(canonicalDirectory(command.cwd), this.#deps.folderTimeoutMs ?? 5000, signal)
		if (folder === 'timeout')
			throw refuse(`Folder ${JSON.stringify(command.cwd)} did not answer in time. Nothing was opened.`)
		if (signal.aborted || folder === 'aborted') throw refuse('helm term open was cancelled. Nothing was opened.')
		const cwd = folder
		if (cwd === null)
			throw refuse(`Folder ${JSON.stringify(command.cwd)} does not exist or cannot be opened. Nothing was opened.`)
		if (cwd.length > 2048 || hasControl(cwd))
			throw refuse("That folder's real path is too long or has control characters. Nothing was opened.")
		const current = this.#deps.profile()
		if (
			!current ||
			current.id !== profile.id ||
			!this.#deps.allowsToken(profile.token) ||
			this.#deps.registry() !== registry
		)
			throw refuse('The active Helm profile changed. Nothing was opened; try again.')
		if (!this.#deps.transferAllows(profile.id))
			throw refuse('Helm is still recovering a terminal transfer. Nothing was opened; try again in a moment.')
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
			this.#withdraw(sessionId, registry, profile.id)
			throw refuse('The Helm window is not ready (it is starting, reloading or closed). Nothing was opened; try again.')
		}
		const timer = setTimeout(() => pending.settle(new Error('timeout')), this.#deps.timeoutMs ?? 20_000)
		const result = await started
		clearTimeout(timer)
		if (result instanceof Error) {
			if (!pending.taken) {
				// The renderer never asked for it: nothing runs, and a late restore of this id is refused (withdrawn).
				this.#withdraw(sessionId, registry, profile.id)
				throw refuse('The Helm window did not open the terminal in time. Nothing was started; try again.')
			}
			if (result.message === UNCERTAIN) {
				// The terminal host was asked to start it but never answered and the socket gave no clear answer: it MAY
				// run for a moment (main kills it by its path now and again later). Its row goes and the id is withdrawn,
				// so it never comes back as a plain shell; the caller is told to look before opening it again.
				this.#withdraw(sessionId, registry, profile.id)
				throw refuse(
					`Helm asked the terminal host to start terminal ${sessionId} but got no answer, so it may be running. Check helm term ls before opening it again.`,
				)
			}
			if (result.message === 'timeout') {
				this.#pending.delete(sessionId)
				throw refuse(
					`Helm started terminal ${sessionId} but did not confirm it in time. Check helm term ls before opening it again.`,
				)
			}
			// pty.spawn itself failed: dtach never ran, so the row would only come back as a plain shell later.
			this.#withdraw(sessionId, registry, profile.id)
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

	/**
	 * pty:spawn asked the terminal host to start the launch, the answer never came and its socket's state is unclear:
	 * the terminal may be running. main kills whatever starts for it by its path; the row goes and the id is
	 * withdrawn as for a failed start, only the caller's wording differs (it is told to check, not that nothing ran).
	 */
	uncertain(sessionId: string): void {
		const pending = this.#pending.get(sessionId)
		if (!pending?.taken) return
		pending.settle(new Error(UNCERTAIN))
	}

	/** A restore of this id must not run (main refuses it in pty:spawn): its open was given up. */
	withdrawn(sessionId: string): boolean {
		return this.#withdrawn.has(sessionId)
	}

	/** Helm quits: opens still waiting for the renderer are given up, so their rows do not restore as plain shells. */
	dispose(): void {
		for (const [sessionId, pending] of this.#pending) {
			if (pending.taken) continue
			const registry = this.#deps.registry()
			const profile = this.#deps.profile()
			if (registry && profile) this.#withdraw(sessionId, registry, profile.id)
			else this.#remember(sessionId)
			pending.settle(new Error('quit'))
		}
	}

	#withdraw(sessionId: string, registry: TerminalRegistryView, profileId: string): void {
		this.#pending.delete(sessionId)
		this.#remember(sessionId)
		// Only through the registry that is current for the same profile: a stale instance (profile switched meanwhile)
		// would save its old document over the profile's sessions.json.
		if (this.#deps.registry() === registry && this.#deps.profile()?.id === profileId) registry.remove(sessionId)
	}

	#remember(sessionId: string): void {
		this.#withdrawn.add(sessionId)
		if (this.#withdrawn.size > WITHDRAWN_MAX) {
			const oldest = this.#withdrawn.values().next().value
			if (oldest !== undefined) this.#withdrawn.delete(oldest)
		}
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
				// Ordinary terminals only: scheduled run-owned sessions and legacy `review:<uuid>` rows are not tabs.
				const ordinary = (meta?.backing ?? 'ordinary') === 'ordinary'
				return meta && ordinary && !meta.scheduledClosePending && this.#deps.isValidSessionId(sessionId)
					? [{ sessionId, meta }]
					: []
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
			const title = printableTitle(row.meta.customName ?? row.meta.lastTitle ?? '') || null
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
	const dtachBySocket = new Map<number, string>()
	for (const [pid, entry] of table) {
		// ps joins argv with spaces, so a socket path is matched whole after its flag, never by splitting words.
		if (!/^(?:\S*\/)?dtach /.test(entry.command)) continue
		const command = `${entry.command} `
		const socket = sockets.find(path =>
			[' -A ', ' -a ', ' -n ', ' -c '].some(flag => command.includes(`${flag}${path} `)),
		)
		if (socket) dtachBySocket.set(pid, socket)
	}
	const result = new Map<string, number>()
	for (const [pid, entry] of table) {
		const socket = dtachBySocket.get(entry.ppid)
		if (socket && !dtachBySocket.has(pid) && !result.has(socket)) result.set(socket, pid)
	}
	return result
}

/** The promise's value, or 'timeout' / 'aborted' if it does not settle in time (its late result is ignored). */
export function settleWithin<T>(
	promise: Promise<T>,
	ms: number,
	signal: AbortSignal,
): Promise<T | 'timeout' | 'aborted'> {
	return new Promise(resolve => {
		const timer = setTimeout(() => finish('timeout'), ms)
		const onAbort = () => finish('aborted')
		const finish = (value: T | 'timeout' | 'aborted') => {
			clearTimeout(timer)
			signal.removeEventListener('abort', onAbort)
			resolve(value)
		}
		if (signal.aborted) return finish('aborted')
		signal.addEventListener('abort', onAbort, { once: true })
		promise.then(finish, () => finish(null as T))
	})
}

/** lsof prints bytes it will not show as `\xNN` (and controls as `\n`, `\t`, … or `^X`): back to text, or null. */
export function decodeLsofName(name: string): string | null {
	if (/\\[^x\\]|\^[@-_]/.test(name)) return null
	const bytes: number[] = []
	for (let index = 0; index < name.length; ) {
		if (name.startsWith('\\\\', index)) {
			bytes.push(0x5c)
			index += 2
		} else if (name[index] === '\\' && /^x[0-9a-fA-F]{2}$/.test(name.slice(index + 1, index + 4))) {
			bytes.push(Number.parseInt(name.slice(index + 2, index + 4), 16))
			index += 4
		} else {
			const point = name.codePointAt(index) as number
			bytes.push(...Buffer.from(String.fromCodePoint(point), 'utf8'))
			index += point > 0xffff ? 2 : 1
		}
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes))
	} catch {
		return null
	}
}

const run = (file: string, args: string[], env?: NodeJS.ProcessEnv) =>
	new Promise<string | null>(resolve => {
		execFile(file, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024, env }, (error, stdout) => {
			if (!error) return resolve(stdout)
			// lsof exits 1 when one of several pids is gone; its output is still the answer. A timeout, signal or full
			// buffer is not: its output may be cut off.
			const exitedOne = (error as { code?: unknown }).code === 1 && !(error as { killed?: boolean }).killed
			resolve(exitedOne && stdout ? stdout : null)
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
	// A UTF-8 locale makes lsof print non-ASCII names as they are (Helm from the Dock has no LANG).
	const out = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')], {
		...process.env,
		LC_ALL: 'en_US.UTF-8',
	})
	if (out === null) return result
	let pid: number | null = null
	for (const line of out.split('\n')) {
		if (line.startsWith('p')) pid = Number(line.slice(1)) || null
		else if (line.startsWith('n') && pid !== null && !result.has(pid)) {
			const name = decodeLsofName(line.slice(1))
			if (name !== null) result.set(pid, name)
		}
	}
	return result
}

export default {
	TerminalOpener,
	LAUNCH_SCRIPT,
	launchShellArgs,
	canonicalDirectory,
	shellsBySocket,
	settleWithin,
	decodeLsofName,
	printableTitle,
	readProcessTable,
	readProcessCwds,
}
