// Mouse and focus reports after a restore (app/src/renderer/terminal-input-modes.ts, app/src/terminal-foreground.ts).
// Jakub 2026-12-10: after a Mac reboot the dispatcher's restored Helm terminal typed mouse-move escapes into its new
// Claude session. The snapshot replayed `?1003h ?1006h ?1004h` from the program that ran before the reboot; dtach
// had to start a new shell, nobody turned the modes off, and xterm reported every mouse move to the pty.
// CJS default-import pattern: app modules load through tsx as CommonJS.
import assert from 'node:assert/strict'
import test from 'node:test'
import inputModesModule from '../app/src/renderer/terminal-input-modes.ts'
import foregroundModule from '../app/src/terminal-foreground.ts'

const { InputModeGuard, isInputReport, recreatedShellReset, staleModesReset, MOUSE_AND_FOCUS_OFF, REPORTING_MODES } =
	inputModesModule
const { parseProcessRows, terminalForeground, dtachSocket, createForegroundProbe } = foregroundModule

type Answer = { shell: boolean; pgid: number } | null

function harness(initial: Answer) {
	let answer: Answer = initial
	let clock = 0
	const sent: string[] = []
	let resets = 0
	let probes = 0
	const pending: Array<() => void> = []
	let auto = true
	const guard = new InputModeGuard({
		probe: () => {
			probes++
			return new Promise(resolve => {
				const settle = () => resolve(answer)
				if (auto) queueMicrotask(settle)
				else pending.push(settle)
			})
		},
		send: data => sent.push(data),
		reset: () => resets++,
		now: () => clock,
		freshMs: 1000,
	})
	return {
		guard,
		sent,
		get resets() {
			return resets
		},
		get probes() {
			return probes
		},
		set answer(value: Answer) {
			answer = value
		},
		tick(ms: number) {
			clock += ms
		},
		hold() {
			auto = false
		},
		release() {
			for (const settle of pending.splice(0)) settle()
		},
	}
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))
const MOVE = '\x1b[<35;12;7M'
const SHELL = { shell: true, pgid: 100 }
const CLAUDE = { shell: false, pgid: 200 }

test('mouse and focus reports are recognised; keys never are', () => {
	for (const report of [
		MOVE,
		'\x1b[<0;1;1m',
		'\x1b[<64;3;4M\x1b[<64;3;4M',
		'\x1b[0;12;7M',
		'\x1b[M`!!',
		'\x1b[I',
		'\x1b[O',
	])
		assert.equal(isInputReport(report), true, JSON.stringify(report))
	for (const key of ['a', '\r', '\x1b[A', '\x1b[5~', '\x1bOA', '\x1b[200~paste\x1b[201~', '\x1b[1;5C', '\x1b'])
		assert.equal(isInputReport(key), false, JSON.stringify(key))
})

test('the resets turn off every mouse mode, encoding and focus reports; the alternate screen only when it is on', () => {
	for (const mode of [9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016, 1004])
		assert.ok(MOUSE_AND_FOCUS_OFF.includes(`\x1b[?${mode}l`), `?${mode}l`)
	for (const mode of [9, 1000, 1001, 1002, 1003, 1004]) assert.ok(REPORTING_MODES.has(mode))
	// A recreated shell: leave the dead TUI's screen first, then DECSTR (it clears the saved cursor ?1049l restores).
	assert.equal(recreatedShellReset(true), `\x1b[?1049l\x1b[!p${MOUSE_AND_FOCUS_OFF}`)
	assert.equal(recreatedShellReset(false), `\x1b[!p${MOUSE_AND_FOCUS_OFF}`)
	// A live shell at its prompt keeps bracketed paste and cursor keys: no DECSTR.
	assert.equal(staleModesReset(true), `\x1b[?1049l\x1b[?25h${MOUSE_AND_FOCUS_OFF}`)
	assert.ok(!staleModesReset(false).includes('\x1b[!p'))
	assert.ok(!staleModesReset(false).includes('?1049l'))
})

test('a recreated shell drops every left-over report, even once a new program is in front', async () => {
	const h = harness(CLAUDE)
	h.guard.cleared()
	h.guard.input(MOVE, false)
	h.guard.input('\x1b[I', false)
	h.guard.input('x', false)
	await settle()
	assert.deepEqual(h.sent, ['x'])
	assert.equal(h.resets, 0)
	// The new program turns mouse tracking on itself: from then on it owns its reports.
	h.guard.modeEnabled()
	await settle()
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, ['x', MOVE])
})

test('restored over a live master with the shell in front: the restored modes go at once', async () => {
	const h = harness(SHELL)
	h.guard.check()
	await settle()
	assert.equal(h.resets, 1)
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [])
	assert.equal(h.resets, 1)
})

test('restored over a live TUI: it owns the restored modes and keeps them; a new program after it does not', async () => {
	const h = harness(CLAUDE)
	h.guard.check()
	await settle()
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	assert.equal(h.resets, 0)
	// It died without resetting; something else runs now.
	h.answer = { shell: false, pgid: 300 }
	h.tick(1500)
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	assert.equal(h.resets, 1)
})

test('a program that turned mouse on and exited (shell back in front): the next report turns it off', async () => {
	const h = harness(CLAUDE)
	h.guard.modeEnabled()
	await settle()
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	h.answer = SHELL
	h.tick(1500)
	h.guard.input(MOVE, false)
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	assert.equal(h.resets, 1)
})

test('a shell that turned mouse on itself keeps it', async () => {
	const h = harness(SHELL)
	h.guard.modeEnabled()
	await settle()
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	assert.equal(h.resets, 0)
})

test('an unknown answer never guesses: reports pass', async () => {
	const h = harness(null)
	h.guard.check()
	await settle()
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
	assert.equal(h.resets, 0)
})

test('keys typed while a report waits for its answer stay behind it, in order; one probe per freshness window', async () => {
	const h = harness(CLAUDE)
	h.hold()
	h.guard.input(MOVE, false)
	h.guard.input('a', false)
	h.guard.input(MOVE, false)
	h.guard.input('b', false)
	assert.deepEqual(h.sent, [])
	assert.equal(h.probes, 1)
	h.release()
	await settle()
	assert.deepEqual(h.sent, [MOVE, 'a', MOVE, 'b'])
	h.guard.input(MOVE, false)
	await settle()
	assert.equal(h.probes, 1)
	h.guard.input('c', false)
	assert.deepEqual(h.sent, [MOVE, 'a', MOVE, 'b', MOVE, 'c'])
})

test('a mode turned on while a probe runs is owned by who is in front after it', async () => {
	const h = harness(SHELL)
	h.hold()
	h.guard.check()
	h.answer = CLAUDE
	h.guard.modeEnabled()
	h.release()
	await settle()
	h.release()
	await settle()
	assert.equal(h.resets, 0)
	h.guard.input(MOVE, false)
	await settle()
	assert.deepEqual(h.sent, [MOVE])
})

// The dispatcher's terminal as `ps -A -ww -o pid=,ppid=,pgid=,tpgid=,args=` showed it (2026-12-10): Electron's pty
// child is the dtach client, the master is its child, the shell the master's child, Claude in front.
const PS = `    1     0     1     0 /sbin/launchd
 7182     1  7182     0 /Applications/Helm.app/Contents/MacOS/Helm
 7188  7182  7188  7188 /opt/homebrew/bin/dtach -A /tmp/helm-501/904e2aed.sock -E -r winch /bin/zsh -l
 7189  7188  7189     0 /opt/homebrew/bin/dtach -A /tmp/helm-501/904e2aed.sock -E -r winch /bin/zsh -l
 7190  7189  7190 23568 /bin/zsh -l
23568  7190 23568 23568 claude --resume
 7219  7214  7219     0 /opt/homebrew/bin/dtach -A /tmp/helm-501/d4f43e0b.sock -E -r winch /bin/zsh -l
 7220  7219  7220  7220 /bin/zsh -l
 7214  7182  7214  7214 /opt/homebrew/bin/dtach -A /tmp/helm-501/d4f43e0b.sock -E -r winch /bin/zsh -l
 9000  7182  9000  9000 /bin/zsh -l
not a row
`

test('the foreground comes from the process table: dtach client → master → shell → its terminal’s group', () => {
	const rows = parseProcessRows(PS)
	assert.equal(rows.length, 10)
	assert.equal(dtachSocket(rows[2]?.args ?? ''), '/tmp/helm-501/904e2aed.sock')
	assert.equal(dtachSocket('/bin/zsh -l'), null)
	assert.deepEqual(terminalForeground(rows, 7188, true), { shell: false, pgid: 23568 })
	assert.deepEqual(terminalForeground(rows, 7214, true), { shell: true, pgid: 7220 })
	// Without dtach the pty child is the shell.
	assert.deepEqual(terminalForeground(rows, 9000, false), { shell: true, pgid: 9000 })
	// Unclear: unknown client, no master/shell (a renamed socket after a transfer), no controlling terminal.
	assert.equal(terminalForeground(rows, 4242, true), null)
	assert.equal(terminalForeground(parseProcessRows(PS.replace(/^ 7190 .*\n/m, '')), 7188, true), null)
	assert.equal(terminalForeground(parseProcessRows(' 5 1 5 0 /bin/zsh -l'), 5, false), null)
})

test('one ps serves every terminal asking at once; a failing read answers unknown', async () => {
	let reads = 0
	let now = 0
	const probe = createForegroundProbe(
		async () => {
			reads++
			return PS
		},
		() => now,
		250,
	)
	const [a, b] = await Promise.all([probe(7188, true), probe(7214, true)])
	assert.deepEqual(a, { shell: false, pgid: 23568 })
	assert.deepEqual(b, { shell: true, pgid: 7220 })
	assert.equal(reads, 1)
	now = 300
	await probe(7188, true)
	assert.equal(reads, 2)
	const failing = createForegroundProbe(async () => {
		throw new Error('ps failed')
	})
	assert.equal(await failing(7188, true), null)
})
