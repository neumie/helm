import { isAbsolute, resolve } from 'node:path'
import {
	defaultReviewRoot,
	helloReview,
	listTerminals,
	openTerminal,
	reviewCallFailure,
} from '../document-review/client.js'
import { TERMINAL_FEATURE, TERMINAL_LIMITS } from '../terminal/protocol.js'
import type { TerminalList, TerminalOpenCommand, TerminalOpened } from '../terminal/protocol.js'

export const TERM_HELP = `Usage: helm term open [--cwd DIR] [--title TEXT] [--focus] [--json] [--] [COMMAND [ARG…]]
       helm term ls [--json]

Open a terminal in the running Helm desktop, or list its terminals.

  open   A new Helm terminal (tab) in DIR (default: the current folder), running
         COMMAND in a login shell. It is an ordinary Helm terminal: kept in its dtach
         session across Helm restarts, renamable and closable like any other.
         When COMMAND ends, the same tab continues as a normal shell in that folder.
         Every ARG reaches COMMAND exactly as given (no shell syntax: for pipes,
         &&, globs or variables use  -- sh -c '…'). Without COMMAND it is a
         plain shell. Options end at the first word that is not an option, or at --.
           --cwd DIR      folder the shell starts in (must exist)
           --title TEXT   tab name, pinned like a manual rename
           --focus        select the new tab and bring Helm to the front; without
                          it the tab is added without taking focus
           --json         print {sessionId, profileId, title, cwd, pid} as JSON
         Prints the new terminal's session id.
  ls     The active Helm profile's terminals: session id, tab or background,
         whether its session is alive, title and the shell's current folder.

The Helm desktop must be running (an updated one: older desktops say so). The
terminal joins the desktop's active profile. Nothing is opened to the network.

Example:
  helm term open --cwd ~/vault --title "Nákupy" -- claude --resume <session id>
`

const control = (code: number) => code < 32 || (code >= 127 && code <= 159)
const hasControl = (text: string) => [...text].some(char => control(char.charCodeAt(0)))

export interface TermOpenArguments {
	kind: 'open'
	cwd: string | null
	title: string | null
	focus: boolean
	json: boolean
	command: string[]
}
export type TermArguments = TermOpenArguments | { kind: 'ls'; json: boolean } | { kind: 'help' }

/** Pure argument parsing; every mistake is refused before the desktop is contacted. */
export function parseTermArguments(args: string[]): TermArguments {
	const [sub, ...rest] = args
	if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') return { kind: 'help' }
	if (sub === 'ls' || sub === 'list') {
		let json = false
		for (const arg of rest) {
			if (arg === '--json' && !json) json = true
			else if (arg === '--help' || arg === '-h') return { kind: 'help' }
			else throw new Error(`Unknown argument for helm term ls: ${arg}. Run helm term help.`)
		}
		return { kind: 'ls', json }
	}
	if (sub !== 'open') throw new Error(`Unknown helm term command: ${sub}. Use open or ls (helm term help).`)
	const parsed: TermOpenArguments = { kind: 'open', cwd: null, title: null, focus: false, json: false, command: [] }
	const seen = new Set<string>()
	let index = 0
	for (; index < rest.length; index++) {
		const arg = rest[index] as string
		if (arg === '--') {
			index++
			break
		}
		if (!arg.startsWith('-') || arg === '-') break
		if (arg === '--help' || arg === '-h') return { kind: 'help' }
		if (seen.has(arg)) throw new Error(`Repeated option: ${arg}. Nothing was opened.`)
		seen.add(arg)
		if (arg === '--focus') parsed.focus = true
		else if (arg === '--json') parsed.json = true
		else if (arg === '--cwd' || arg === '--title') {
			const value = rest[++index]
			if (value === undefined || value === '') throw new Error(`Expected a value for ${arg}. Nothing was opened.`)
			if (arg === '--cwd') parsed.cwd = value
			else parsed.title = value
		} else throw new Error(`Unknown option for helm term open: ${arg}. Run helm term help.`)
	}
	parsed.command = rest.slice(index)
	if (parsed.command.length && parsed.command[0] === '')
		throw new Error('The command name is empty. Nothing was opened.')
	if (parsed.title !== null) {
		const title = parsed.title.trim()
		if (!title || title.length > TERMINAL_LIMITS.title || hasControl(title))
			throw new Error(`--title must be one line of at most ${TERMINAL_LIMITS.title} characters. Nothing was opened.`)
		parsed.title = title
	}
	if (parsed.command.length > TERMINAL_LIMITS.args)
		throw new Error(`The command has more than ${TERMINAL_LIMITS.args} arguments. Nothing was opened.`)
	if (parsed.command.some(arg => arg.length > TERMINAL_LIMITS.arg || arg.includes('\u0000')))
		throw new Error(`A command argument is too long (over ${TERMINAL_LIMITS.arg} characters). Nothing was opened.`)
	if (parsed.command.reduce((sum, arg) => sum + arg.length + 1, 0) > TERMINAL_LIMITS.command)
		throw new Error(`The command is longer than ${TERMINAL_LIMITS.command} characters. Nothing was opened.`)
	return parsed
}

export interface TermCliDependencies {
	root: string
	cwd(): string
	stdout(text: string): Promise<void>
	stderr(text: string): void
}
const write = (text: string) =>
	new Promise<void>((done, fail) => {
		// A reader that went away (EPIPE) must not crash the CLI after Helm already acted.
		process.stdout.once('error', fail)
		process.stdout.write(text, error => (error ? fail(error) : done()))
	})
const defaults = (): TermCliDependencies => ({
	root: defaultReviewRoot(),
	cwd: () => process.cwd(),
	stdout: write,
	stderr: text => process.stderr.write(text),
})

const oneLine = (text: string) =>
	text
		.replace(/[\r\n]+/g, ' ')
		.trim()
		.slice(0, 400)
/** The desktop is not there: no discovery file, or nothing listens on its socket. */
const NOT_RUNNING =
	'The Helm desktop is not running (or is still starting). Start Helm, then run helm term again. Nothing was opened.'

function explain(error: unknown, opening: boolean): string {
	const failure = reviewCallFailure(error)
	// No discovery file (readDiscovery) or nothing listening: the desktop is not there.
	if (failure === null && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return NOT_RUNNING
	if (failure === 'unreachable') return NOT_RUNNING
	if (opening && (failure === 'lost' || failure === 'timeout' || failure === 'malformed'))
		return 'Helm did not confirm the terminal; it may still have opened. Check with helm term ls before opening it again.'
	if (failure === 'restarting') return 'Helm is restarting. Nothing was opened; try again once it is back.'
	return oneLine(error instanceof Error ? error.message : String(error))
}

const shownTitle = (title: string | null) => (title === null ? '' : title)
function formatList(list: TerminalList): string {
	if (!list.terminals.length) return `No terminals in Helm profile ${list.profileId}.\n`
	const rows = list.terminals.map(entry => [
		entry.sessionId,
		entry.place,
		entry.live,
		shownTitle(entry.title).replace(/[\r\n\t]+/g, ' '),
		entry.cwd ?? '',
	])
	const header = ['ID', 'PLACE', 'LIVE', 'TITLE', 'CWD']
	const widths = header.map((name, column) =>
		Math.min(column === 3 ? 40 : 64, Math.max(name.length, ...rows.map(row => (row[column] as string).length))),
	)
	const line = (row: string[]) =>
		row
			.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] as number)))
			.join('  ')
			.trimEnd()
	return `${[line(header), ...rows.map(line)].join('\n')}\n`
}

/** Runs `helm term`; resolves with the process exit code. */
export async function runTermCli(args: string[], deps: TermCliDependencies = defaults()): Promise<number> {
	let parsed: TermArguments
	try {
		parsed = parseTermArguments(args)
	} catch (error) {
		deps.stderr(`${oneLine((error as Error).message)}\n`)
		return 2
	}
	if (parsed.kind === 'help') {
		await deps.stdout(TERM_HELP)
		return 0
	}
	const opening = parsed.kind === 'open'
	try {
		const hello = await helloReview(deps.root)
		if (!hello.features.includes(TERMINAL_FEATURE)) {
			deps.stderr(
				'This Helm desktop cannot open terminals for helm term yet: update and restart it. Nothing was done.\n',
			)
			return 1
		}
		if (parsed.kind === 'ls') {
			const list = await listTerminals(deps.root)
			await deps.stdout(parsed.json ? `${JSON.stringify(list)}\n` : formatList(list))
			return 0
		}
		let cwd: string
		if (parsed.cwd !== null && isAbsolute(parsed.cwd)) cwd = resolve(parsed.cwd)
		else {
			try {
				cwd = resolve(deps.cwd(), parsed.cwd ?? '.')
			} catch {
				deps.stderr('The current folder no longer exists; pass --cwd DIR. Nothing was opened.\n')
				return 2
			}
		}
		if (cwd.length > TERMINAL_LIMITS.path || hasControl(cwd)) {
			deps.stderr('The folder path is too long or has control characters. Nothing was opened.\n')
			return 2
		}
		const command: Omit<TerminalOpenCommand, 'action'> = {
			cwd,
			...(parsed.title !== null ? { title: parsed.title } : {}),
			...(parsed.command.length ? { command: parsed.command } : {}),
			...(parsed.focus ? { focus: true } : {}),
		}
		const opened: TerminalOpened = await openTerminal(command, deps.root)
		try {
			await deps.stdout(parsed.json ? `${JSON.stringify(opened)}\n` : `${opened.sessionId}\n`)
		} catch {
			// The terminal runs; only printing its id failed (closed pipe).
			deps.stderr(`Opened Helm terminal ${opened.sessionId}, but its id could not be printed.\n`)
			return 0
		}
		if (!parsed.json)
			deps.stderr(
				`Opened Helm terminal ${opened.sessionId}${opened.title ? ` "${opened.title}"` : ''} in ${opened.cwd}${
					opened.pid ? ` (shell pid ${opened.pid})` : ''
				}.\n`,
			)
		return 0
	} catch (error) {
		deps.stderr(`${explain(error, opening)}\n`)
		return 1
	}
}
