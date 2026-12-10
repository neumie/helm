// Who has a Helm terminal's foreground: its shell or a program the shell started. The renderer's input-mode guard
// (renderer/terminal-input-modes.ts) asks before it lets xterm send a mouse or focus report, so a mouse mode left on
// by a program that is gone (a reboot-recreated shell under a restored snapshot, a TUI that died without resetting
// its modes, a new program started after it) never types `[<35;12;7M` into whatever runs now.
//
// The answer is the process table only (`ps`): the shell is the dtach master's child (or, without dtach, the pty's
// own process), and its controlling terminal's foreground process group (`tpgid`) says who reads the keyboard. Never
// output, titles or screen contents. Anything unclear answers null: the guard then lets reports through rather than
// guess.
import { execFile } from 'node:child_process'

export interface ProcessRow {
	pid: number
	ppid: number
	pgid: number
	tpgid: number
	args: string
}

/** The foreground of a terminal: its shell itself (`shell`) or another process group, by id. */
export type TerminalForeground = { shell: boolean; pgid: number } | null

/** `ps -A -ww -o pid=,ppid=,pgid=,tpgid=,args=` → rows; malformed lines are skipped. */
export function parseProcessRows(output: string): ProcessRow[] {
	const rows: ProcessRow[] = []
	for (const line of output.split('\n')) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/.exec(line)
		if (!match) continue
		rows.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			tpgid: Number(match[4]),
			args: match[5] ?? '',
		})
	}
	return rows
}

/** The socket a dtach command line attaches to (`-A`, `-a`, `-c`, `-n`), or null. */
export function dtachSocket(args: string): string | null {
	const words = args.trim().split(/\s+/)
	if (!/(^|\/)dtach$/.test(words[0] ?? '')) return null
	const flag = words.findIndex(word => word === '-A' || word === '-a' || word === '-c' || word === '-n')
	return flag === -1 ? null : (words[flag + 1] ?? null)
}

/**
 * The foreground of the terminal whose pty child is `clientPid`. With dtach that child is only the attach client:
 * the shell is the child of the master, the other dtach process naming the same socket. Without dtach (`dtach`
 * false) the pty child is the shell itself.
 */
export function terminalForeground(rows: readonly ProcessRow[], clientPid: number, dtach: boolean): TerminalForeground {
	const byPid = new Map(rows.map(row => [row.pid, row]))
	const client = byPid.get(clientPid)
	if (!client) return null
	let shell: ProcessRow | undefined
	if (!dtach) shell = client
	else {
		const socket = dtachSocket(client.args)
		if (!socket) return null
		const masters = new Set(
			rows.filter(row => row.pid !== clientPid && dtachSocket(row.args) === socket).map(row => row.pid),
		)
		const shells = rows.filter(row => masters.has(row.ppid) && dtachSocket(row.args) === null)
		// One master, one shell. Anything else (a renamed socket after a terminal transfer, a race) is unclear.
		if (shells.length !== 1) return null
		shell = shells[0]
	}
	if (!shell || shell.tpgid <= 0) return null
	return { shell: shell.tpgid === shell.pgid, pgid: shell.tpgid }
}

export type ProcessTableReader = () => Promise<string>

const PS_ARGS = ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,tpgid=,args=']

export const readProcessTable: ProcessTableReader = () =>
	new Promise((resolve, reject) => {
		execFile('/bin/ps', PS_ARGS, { timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		)
	})

/**
 * One `ps` for every terminal that asks at about the same time: answers within `freshMs` of a read share it, and
 * a read already running is joined, never repeated.
 */
export function createForegroundProbe(
	read: ProcessTableReader = readProcessTable,
	now: () => number = Date.now,
	freshMs = 250,
): (clientPid: number, dtach: boolean) => Promise<TerminalForeground> {
	let last: { at: number; rows: ProcessRow[] } | null = null
	let running: Promise<ProcessRow[]> | null = null
	const table = (): Promise<ProcessRow[]> => {
		if (last && now() - last.at <= freshMs) return Promise.resolve(last.rows)
		if (running) return running
		running = read()
			.then(output => {
				const rows = parseProcessRows(output)
				last = { at: now(), rows }
				return rows
			})
			.finally(() => {
				running = null
			})
		return running
	}
	return async (clientPid, dtach) => {
		try {
			return terminalForeground(await table(), clientPid, dtach)
		} catch {
			return null
		}
	}
}
