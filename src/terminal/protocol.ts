import { z } from 'zod'

/**
 * `helm term`: open a terminal in the running Helm desktop and list its terminals. The commands travel over the
 * desktop's private control socket (the one `helm open` uses) with its discovery-token authority, and only when a
 * `hello` lists the `terminal` feature. Nothing is reachable from the network.
 */
export const TERMINAL_FEATURE = 'terminal'
/** One command line: at most this many arguments, each and all together bounded (the wire itself is 512 KiB). */
export const TERMINAL_LIMITS = { args: 256, arg: 8192, command: 32768, title: 200, path: 2048, list: 500 } as const
/** Terminals opened per minute by the whole host, and one open at a time. */
export const TERMINAL_OPEN_RATE = 12

const hasNul = (value: string) => value.includes('\u0000')
const noControls = (value: string) => {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index)
		if (code < 32 || (code >= 127 && code <= 159)) return false
	}
	return true
}
const path = z.string().min(1).max(TERMINAL_LIMITS.path).refine(noControls)
const title = z.string().trim().min(1).max(TERMINAL_LIMITS.title).refine(noControls)
const sessionId = z.string().regex(/^[a-z0-9-]{1,64}$/i)

export const terminalOpenCommandSchema = z
	.object({
		action: z.literal('term-open'),
		/** Absolute folder the shell starts in; the desktop checks it is a real directory. */
		cwd: path,
		title: title.optional(),
		/**
		 * argv of the command to run in the new shell; absent = just a shell. Each argument is quoted for the shell,
		 * so it reaches the program as it is (no shell syntax).
		 */
		command: z
			.array(
				z
					.string()
					.max(TERMINAL_LIMITS.arg)
					.refine(value => !hasNul(value)),
			)
			.min(1)
			.max(TERMINAL_LIMITS.args)
			.refine(args => args.reduce((sum, arg) => sum + arg.length + 1, 0) <= TERMINAL_LIMITS.command)
			.refine(args => (args[0] ?? '') !== '')
			.optional(),
		/** Select the new tab and bring Helm to the front. Without it the tab is added without taking focus. */
		focus: z.boolean().optional(),
	})
	.strict()
export type TerminalOpenCommand = z.infer<typeof terminalOpenCommandSchema>
export const terminalListCommandSchema = z.object({ action: z.literal('term-list') }).strict()

export const terminalOpenedSchema = z
	.object({
		sessionId,
		/** The Helm profile whose terminal list it joined. */
		profileId: z.string().min(1).max(200),
		title: title.nullable(),
		cwd: path,
		/** Process id of the shell the command runs in, when Helm could read it. */
		pid: z.number().int().positive().nullable(),
	})
	.strict()
export type TerminalOpened = z.infer<typeof terminalOpenedSchema>

export const terminalEntrySchema = z
	.object({
		sessionId,
		title: z.string().max(TERMINAL_LIMITS.title).nullable(),
		/** In the tab strip (`tab`) or in the background list (`background`). */
		place: z.enum(['tab', 'background']),
		/** Whether its dtach session answers: `unknown` when the probe could not tell. */
		live: z.enum(['live', 'dead', 'unknown']),
		/** The shell's current folder, when Helm could read it (best effort). */
		cwd: path.nullable(),
	})
	.strict()
export type TerminalEntry = z.infer<typeof terminalEntrySchema>
export const terminalListSchema = z
	.object({
		profileId: z.string().min(1).max(200),
		terminals: z.array(terminalEntrySchema).max(TERMINAL_LIMITS.list),
	})
	.strict()
export type TerminalList = z.infer<typeof terminalListSchema>

/** POSIX single-quote quoting: the shell passes the word through unchanged (no expansion of any kind). */
export function shellQuote(word: string): string {
	if (word !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word
	return `'${word.replace(/'/g, `'\\''`)}'`
}
