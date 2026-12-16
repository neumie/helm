// Which claude process is a Helm terminal's own Claude Code, read from the process table only (`ps`).
//
// Claude Code's hooks come from ~/.claude/settings.json (user-hooks.ts), so every claude whose
// environment carries a Helm terminal's HELM_CLAUDE_REMOTE_* variables reports: the terminal's
// own top-level `claude`, but also a claude a tool started inside it, one inside tmux, or a
// background session. The hub admits a claude pid only when this module attests it:
//
//   - it is a direct child of the terminal's shell, where the shell is the dtach master's one
//     non-dtach child for the terminal's socket (as in terminal-foreground.ts), and its command
//     line runs Claude Code (`isClaudeCommand`). A claude a tool started, one in a
//     tmux/screen/zellij pane, a daemonized background session or a wrapper script's child are
//     not; neither is the shell itself (`exec claude` stays unreported) or any other program;
//   - its own environment (`ps -E`, this user's processes only) shows HELM_CLAUDE_REMOTE_TOKEN
//     (an environment `ps` cannot show refuses: never fail open) and none of CLAUDECODE (a parent
//     Claude Code started it), TMUX / STY / ZELLIJ, OKENA_TERMINAL_ID.
//
// Its identity is (pid, start time): the hub ends the session once that pair leaves the table,
// and before typing a reply checks that this claude holds the terminal's foreground (`tpgid`).
// Never output, titles, silence or screen contents.
import { execFile } from 'node:child_process'
import { dtachSocket } from '../terminal-foreground'

export interface ProcessEntry {
	pid: number
	ppid: number
	pgid: number
	tpgid: number
	/** `ps -o lstart` under LC_ALL=C and TZ=UTC, spaces collapsed: with the pid, the process's identity. */
	start: string
	args: string
}

const ROW =
	/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/

/** `ps -A -ww -o pid=,ppid=,pgid=,tpgid=,lstart=,args=` (LC_ALL=C) → rows; malformed lines are skipped. */
export function parseProcessTable(output: string): ProcessEntry[] {
	const rows: ProcessEntry[] = []
	for (const line of output.split('\n')) {
		const match = ROW.exec(line)
		if (!match) continue
		rows.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			pgid: Number(match[3]),
			tpgid: Number(match[4]),
			start: (match[5] ?? '').replace(/ +/g, ' '),
			args: match[6] ?? '',
		})
	}
	return rows
}

/**
 * The shell of the terminal whose dtach socket is `socket`: the one non-dtach child of the
 * processes naming that socket (the master; the attach client has no children). Null when there
 * is none or more than one (the master gone, two shells in a race).
 */
export function terminalShell(rows: readonly ProcessEntry[], socket: string): ProcessEntry | null {
	const holders = new Set(rows.filter(row => dtachSocket(row.args) === socket).map(row => row.pid))
	if (holders.size === 0) return null
	const shells = rows.filter(row => holders.has(row.ppid) && dtachSocket(row.args) === null)
	return shells.length === 1 ? (shells[0] ?? null) : null
}

export type TreeAttestation =
	| { ok: true; start: string }
	/** `start` is set when the process exists: the refusal holds for that process's whole life. */
	| { ok: false; reason: string; start?: string }

/** Whether `pid` is the terminal's top-level claude by the process tree (see the file comment). */
export function attestByTree(rows: readonly ProcessEntry[], pid: number, socket: string): TreeAttestation {
	const claude = rows.find(row => row.pid === pid)
	if (!claude) return { ok: false, reason: 'not running' }
	const shell = terminalShell(rows, socket)
	// A live claude whose terminal has no clear shell (the master gone, two shells) stays refused.
	if (!shell) return { ok: false, reason: 'terminal shell not found', start: claude.start }
	// The hook names its pid itself: the shell (forged by a tool child), vim or a script under the
	// shell must never pass, or a reply would be typed into it.
	if (claude.ppid !== shell.pid) return { ok: false, reason: 'not started by the terminal shell', start: claude.start }
	if (!isClaudeCommand(claude.args)) return { ok: false, reason: 'not Claude Code', start: claude.start }
	return { ok: true, start: claude.start }
}

/**
 * Whether a command line runs Claude Code: `claude …` (the native binary by its PATH name or by
 * `~/.local/share/claude/versions/<version>`), or Node/Bun running the npm package's `claude`
 * shim or `@anthropic-ai/claude-code/cli.js`. A path with a space fails (fail closed).
 */
export function isClaudeCommand(args: string): boolean {
	const [first = '', second = ''] = args.split(' ')
	if (isClaudeProgram(first)) return true
	return /(^|\/)(node|bun)$/.test(first) && (isClaudeProgram(second) || CLAUDE_CLI.test(second))
}

const CLAUDE_CLI = /\/@anthropic-ai\/claude-code\/cli\.m?js$/

function isClaudeProgram(path: string): boolean {
	return /(^|\/)claude$/.test(path) || /\/claude\/versions\/\d+\.\d+\.\d+$/.test(path)
}

/** Inherited variables that mean "not this terminal's own session" (see the file comment). */
const BLOCKING_ENV = ['CLAUDECODE', 'TMUX', 'STY', 'ZELLIJ', 'OKENA_TERMINAL_ID'] as const

/** What a Helm terminal's claude always has in its environment (token.ts sets it at the spawn). */
const REQUIRED_ENV = 'HELM_CLAUDE_REMOTE_TOKEN'

/**
 * Why `ps -E -ww -o command= -p <pid>` output (arguments then the environment, space separated)
 * rules this claude out, else null: a blocking variable, or no Helm token in sight (`ps` shows no
 * environment for some processes; then nothing can be checked). An argument that happens to read
 * `TMUX=…` refuses too: a false match only leaves that claude without the dock.
 */
export function inheritedBlocker(output: string): string | null {
	const words = output.split(/\s+/)
	for (const name of BLOCKING_ENV) if (words.some(word => word.startsWith(`${name}=`))) return name
	if (!words.some(word => word.startsWith(`${REQUIRED_ENV}=`))) return `no visible ${REQUIRED_ENV}`
	return null
}

/** Whether claude `pid` (started at `start`) holds the foreground of the terminal whose socket is `socket`. */
export function holdsForeground(rows: readonly ProcessEntry[], pid: number, start: string, socket: string): boolean {
	const claude = rows.find(row => row.pid === pid)
	if (!claude || claude.start !== start) return false
	const shell = terminalShell(rows, socket)
	if (!shell || shell.tpgid <= 0) return false
	return shell.tpgid === claude.pgid
}

export interface ProcessReader {
	/** The whole table (`parseProcessTable` input). */
	table(): Promise<string>
	/** One process's arguments and environment (`inheritedBlocker` input); rejects when it is gone. */
	environment(pid: number): Promise<string>
}

const PS = '/bin/ps'
// UTC: `lstart` is printed in local time, and a timezone change must not make every claude look
// like a new process (the liveness sweep would end all their sessions).
const PS_ENV = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }

function run(args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(PS, args, { env: PS_ENV, timeout: 3000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		)
	})
}

export const psProcessReader: ProcessReader = {
	table: () => run(['-A', '-ww', '-o', 'pid=,ppid=,pgid=,tpgid=,lstart=,args=']),
	environment: pid => run(['-E', '-ww', '-o', 'command=', '-p', String(pid)]),
}
