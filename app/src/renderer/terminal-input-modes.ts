// Input modes a program asked the terminal for (mouse tracking, focus reports) belong to that program. xterm keeps
// them until someone turns them off, so a mode outlives its owner when:
//   - Helm restores a snapshot (SerializeAddon replays ?1000h/?1003h/?1004h, TerminalSnapshotModesAddon ?1006h)
//     over a shell that dtach had to create again (the Mac rebooted, the old program is gone);
//   - the program exited while Helm was not attached (dtach keeps no output for a detached client), or died
//     without resetting them;
//   - a new program starts after such a death and never asked for mouse reports.
// xterm then types every mouse move (`ESC[<35;12;7M`) and focus change (`ESC[I`) into whatever reads the terminal.
//
// Two fixes, both keyed to the process table, never to output: a recreated shell gets `recreatedShellReset` after
// the snapshot replay, and `InputModeGuard` holds every mouse/focus report until main says who has the terminal's
// foreground. The shell itself, or a process group other than the one that turned the mode on, means the mode is
// stale: the report is dropped and the modes are turned off. A live reattached TUI keeps its modes (it does not
// re-send them on SIGWINCH), and an unknown answer lets reports through instead of guessing.

/** Turns off every mouse tracking mode and encoding, and focus reports (DECRST; `?1005`/`?1015` are harmless no-ops
 * in xterm 6, listed for older encodings). */
export const MOUSE_AND_FOCUS_OFF =
	'\x1b[?9l\x1b[?1000l\x1b[?1001l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?1004l'

/** DECSET parameters that make xterm send input reports on its own (mouse tracking, focus). */
export const REPORTING_MODES: ReadonlySet<number> = new Set([9, 1000, 1001, 1002, 1003, 1004])

/**
 * After a snapshot replay over a shell dtach created again: leave a dead TUI's alternate screen (only when it is
 * on: `?1049l` on the normal screen restores a saved cursor), soft-reset (DECSTR: cursor shown, attributes,
 * margins, keypad/cursor-key/paste modes) and turn off mouse and focus reports. The fresh shell sets what it wants
 * after this.
 */
export function recreatedShellReset(alternateScreen: boolean): string {
	return `${alternateScreen ? '\x1b[?1049l' : ''}\x1b[!p${MOUSE_AND_FOCUS_OFF}`
}

/**
 * When a running terminal's modes turn out stale (the shell is at its prompt, or another program is in front):
 * leave a dead TUI's alternate screen, show the cursor, stop mouse and focus reports. Bracketed paste and cursor
 * keys stay as they are: the shell at its prompt may have set them itself.
 */
export function staleModesReset(alternateScreen: boolean): string {
	return `${alternateScreen ? '\x1b[?1049l' : ''}\x1b[?25h${MOUSE_AND_FOCUS_OFF}`
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reports are escape sequences
const SGR_REPORTS = /^(?:\x1b\[<\d+;\d+;\d+[Mm])+$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reports are escape sequences
const URXVT_REPORTS = /^(?:\x1b\[\d+;\d+;\d+M)+$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reports are escape sequences
const X10_REPORTS = /^(?:\x1b\[M[\s\S]{3})+$/

/** A chunk xterm sends on its own because of a reporting mode: mouse reports (SGR, URXVT, X10/UTF-8) or a focus
 * report. Keys never look like this. */
export function isInputReport(data: string): boolean {
	if (data === '\x1b[I' || data === '\x1b[O') return true
	return SGR_REPORTS.test(data) || URXVT_REPORTS.test(data) || X10_REPORTS.test(data)
}

/** Who has the terminal's foreground (main's `ps` answer): the shell itself, or a process group; null = unknown. */
export type ForegroundAnswer = { shell: boolean; pgid: number } | null

export interface InputModeGuardDeps {
	/** Ask main who has the foreground now. */
	probe(): Promise<ForegroundAnswer>
	/** Hand one chunk on to the pty, unchanged. */
	send(data: string, binary: boolean): void
	/** The modes are stale: turn them off in xterm. */
	reset(): void
	now(): number
	/** How long one answer is trusted while reports flow. */
	freshMs?: number
	/** A probe that takes longer than this counts as unknown. */
	probeTimeoutMs?: number
}

/** Reports held while a probe runs, at most; older reports past it are dropped (a mouse move lost, never a key). */
const HELD_REPORTS_MAX = 256

/** Who the reporting modes belong to: not known (restored, adopt the program in front), nobody (Helm turned them
 * off; reports can only be left over), or the process group that turned one on. */
type ModeOwner = { kind: 'unknown' } | { kind: 'off' } | { kind: 'group'; pgid: number }

/**
 * Holds mouse and focus reports until it knows they still have an owner, keeping everything the pty gets in order
 * (a key typed while a report waits waits behind it).
 */
export class InputModeGuard {
	private readonly deps: InputModeGuardDeps
	private readonly freshMs: number
	private readonly probeTimeoutMs: number
	private readonly held: { data: string; binary: boolean }[] = []
	private answer: { at: number; value: ForegroundAnswer } | null = null
	private probing = false
	private disposed = false
	private owner: ModeOwner = { kind: 'unknown' }
	/** A reporting mode was just turned on live: the next answer names its owner. */
	private claiming = false
	/** Bumped when a mode is turned on, so an answer read before it cannot name the owner. */
	private epoch = 0

	constructor(deps: InputModeGuardDeps) {
		this.deps = deps
		this.freshMs = deps.freshMs ?? 1000
		this.probeTimeoutMs = deps.probeTimeoutMs ?? 1500
	}

	/** Everything xterm sends (onData and onBinary) goes through here. */
	input(data: string, binary: boolean): void {
		if (this.disposed) return
		if (this.held.length === 0 && !isInputReport(data)) {
			this.deps.send(data, binary)
			return
		}
		this.held.push({ data, binary })
		if (this.held.length > HELD_REPORTS_MAX) {
			const index = this.held.findIndex(chunk => isInputReport(chunk.data))
			if (index !== -1) this.held.splice(index, 1)
		}
		this.drain()
	}

	/** The live program just turned a reporting mode on: whoever has the foreground now owns it. */
	modeEnabled(): void {
		if (this.disposed) return
		this.epoch++
		this.owner = { kind: 'unknown' }
		this.claiming = true
		this.answer = null
		this.ask()
	}

	/** Restored over a live master: ask at once, so stale restored modes go before the first mouse move. */
	check(): void {
		if (this.disposed) return
		this.answer = null
		this.ask()
	}

	/** Helm turned the modes off itself (a recreated shell): any report until a program turns one on is left over. */
	cleared(): void {
		this.owner = { kind: 'off' }
		this.claiming = false
	}

	dispose(): void {
		this.disposed = true
		this.held.length = 0
	}

	private fresh(): boolean {
		return this.answer !== null && this.deps.now() - this.answer.at <= this.freshMs
	}

	private ask(): void {
		if (this.probing || this.disposed) return
		this.probing = true
		const epoch = this.epoch
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<ForegroundAnswer>(resolve => {
			timer = setTimeout(() => resolve(null), this.probeTimeoutMs)
		})
		void Promise.race([this.deps.probe().catch(() => null), timeout]).then(value => {
			clearTimeout(timer)
			this.probing = false
			if (this.disposed) return
			if (epoch !== this.epoch) {
				// A mode was turned on while this ran: ask again so the owner is who is in front now.
				this.ask()
				return
			}
			this.answer = { at: this.deps.now(), value }
			if (this.claiming) {
				this.claiming = false
				this.owner = value ? { kind: 'group', pgid: value.pgid } : { kind: 'unknown' }
			} else if (this.verdict(value) === 'stale') this.turnOff()
			this.drain()
		})
	}

	/** What a report gets under this answer: sent, dropped as left over, or dropped and the modes turned off. */
	private verdict(value: ForegroundAnswer): 'send' | 'drop' | 'stale' {
		if (this.owner.kind === 'off') return 'drop'
		if (value === null) return 'send'
		if (this.owner.kind === 'unknown') {
			if (value.shell) return 'stale'
			// Restored modes with a live program in front: it is their owner.
			this.owner = { kind: 'group', pgid: value.pgid }
			return 'send'
		}
		return value.pgid === this.owner.pgid ? 'send' : 'stale'
	}

	private turnOff(): void {
		this.owner = { kind: 'off' }
		this.claiming = false
		this.deps.reset()
	}

	private drain(): void {
		while (this.held.length > 0) {
			const chunk = this.held[0] as { data: string; binary: boolean }
			if (!isInputReport(chunk.data)) {
				this.held.shift()
				this.deps.send(chunk.data, chunk.binary)
				continue
			}
			if (this.claiming || !this.fresh()) {
				this.ask()
				return
			}
			this.held.shift()
			const verdict = this.verdict(this.answer?.value ?? null)
			if (verdict === 'send') this.deps.send(chunk.data, chunk.binary)
			else if (verdict === 'stale') this.turnOff()
		}
	}
}
