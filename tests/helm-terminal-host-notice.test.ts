// The terminal host notice (design §3.14, §9 ruling 148; Jakub's pick D48 B): which row the terminal pane shows for
// main's status, and the workspace wiring that keeps a refused new terminal from leaving a dead tab.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import noticeModule from '../app/src/renderer/terminal-host-notice-model.ts'
import type { TerminalHostStatus } from '../app/src/shared.ts'

const {
	TERMINAL_HOST_NOTICE_COPY,
	hostAcceptsTerminals,
	hostRefusesNewTerminals,
	isTerminalHostError,
	terminalHostNotice,
} = noticeModule

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

function host(health: TerminalHostStatus['health']): TerminalHostStatus {
	return {
		routing: 'host',
		health,
		legacyReason: null,
		detail: null,
		fda: health === 'no-fda' ? 'denied' : null,
		build: null,
		checkedAt: null,
	}
}

function legacy(reason: TerminalHostStatus['legacyReason']): TerminalHostStatus {
	return {
		routing: 'legacy',
		health: 'legacy',
		legacyReason: reason,
		detail: null,
		fda: null,
		build: null,
		checkedAt: null,
	}
}

test('installed but unavailable: a warning row with Retry, its own words per cause', () => {
	const stopped = terminalHostNotice(host('down'), 0, false)
	assert.deepEqual(stopped, {
		kind: 'stopped',
		tone: 'warning',
		action: 'retry',
		title: 'Terminal host is not running',
		detail: 'New terminals start once it is back; open tabs keep working. Run helm doctor for details.',
	})
	const noAccess = terminalHostNotice(host('no-fda'), 0, false)
	assert.equal(noAccess?.kind, 'no-access')
	assert.equal(noAccess?.action, 'retry')
	assert.match(noAccess?.detail ?? '', /System Settings → Privacy & Security → Full Disk Access/)
	assert.equal(terminalHostNotice(host('incompatible'), 0, false)?.kind, 'incompatible')
	for (const kind of ['stopped', 'no-access', 'incompatible', 'reboot', 'not-installed'] as const)
		assert.match(TERMINAL_HOST_NOTICE_COPY[kind].detail, /Run helm doctor for details\.$/, kind)
})

test('a healthy or not yet asked host says nothing; neither does a launch that never uses the host', () => {
	assert.equal(terminalHostNotice(host('ok'), 0, false), null)
	assert.equal(terminalHostNotice(host('unknown'), 0, false), null)
	assert.equal(terminalHostNotice(legacy('disabled'), 0, false), null, 'side-by-side, harness: no hint')
	assert.equal(terminalHostNotice(null, 0, false), null)
})

test('after a reboot: one row for every waiting tab, and missing disk access is still named', () => {
	const reboot = terminalHostNotice(host('down'), 3, false)
	assert.equal(reboot?.kind, 'reboot')
	assert.equal(reboot?.title, 'Waiting for the terminal host')
	assert.equal(
		reboot?.detail,
		'Restored terminals reconnect by themselves when it is back. Run helm doctor for details.',
	)
	assert.equal(reboot?.action, 'retry')
	// Before main's first answer, and while a healthy answer has not reconnected them yet: still waiting.
	assert.equal(terminalHostNotice(null, 1, false)?.kind, 'reboot')
	assert.equal(terminalHostNotice(host('ok'), 1, false)?.kind, 'reboot')
	// Only Jakub can grant the access, so that is what the row says even with waiting tabs.
	assert.equal(terminalHostNotice(host('no-fda'), 2, false)?.kind, 'no-access')
})

test('not installed: a quiet info row with Dismiss, gone for good once dismissed', () => {
	const hint = terminalHostNotice(legacy('not-installed'), 0, false)
	assert.equal(hint?.kind, 'not-installed')
	assert.equal(hint?.tone, 'info')
	assert.equal(hint?.action, 'dismiss')
	assert.equal(terminalHostNotice(legacy('invalid-marker'), 0, false)?.kind, 'not-installed')
	assert.equal(terminalHostNotice(legacy('not-installed'), 0, true), null)
})

test('a new terminal is asked of main first only while the host last refused; waiting tabs retry on a healthy answer', () => {
	assert.equal(hostRefusesNewTerminals(host('down')), true)
	assert.equal(hostRefusesNewTerminals(host('no-fda')), true)
	assert.equal(hostRefusesNewTerminals(host('incompatible')), true)
	assert.equal(hostRefusesNewTerminals(host('unknown')), true, 'not asked yet: ask before building a tab')
	assert.equal(hostRefusesNewTerminals(host('ok')), false)
	assert.equal(hostRefusesNewTerminals(legacy('not-installed')), false)
	assert.equal(hostRefusesNewTerminals(null), false)
	assert.equal(hostAcceptsTerminals(host('ok')), true)
	assert.equal(hostAcceptsTerminals(legacy('not-installed')), true, 'uninstalled: restores go the old way again')
	assert.equal(hostAcceptsTerminals(host('down')), false)
	assert.equal(hostAcceptsTerminals(host('unknown')), false)
	assert.equal(hostAcceptsTerminals(null), false)
})

test("a refusal is recognised by main's prefixes, also wrapped by the IPC rejection", () => {
	const main = read('app/src/terminal-host-main.ts')
	for (const prefix of ["'Terminal host unavailable: '", "'Terminal host did not confirm: '"])
		assert.ok(main.includes(prefix), `main still says ${prefix}`)
	assert.equal(
		isTerminalHostError(
			new Error(
				"Error invoking remote method 'pty:spawn': Error: Terminal host unavailable: The terminal host is not running.",
			),
		),
		true,
	)
	assert.equal(isTerminalHostError(new Error('Terminal host did not confirm: timed out')), true)
	assert.equal(isTerminalHostError(new Error('The profile changed while the terminal was starting.')), false)
	assert.equal(isTerminalHostError(null), false)
})

test('workspace: a refused new terminal leaves no tab; a refused restore waits, dimmed, and reconnects by itself', () => {
	const workspace = read('app/src/renderer/terminal-workspace.ts')
	// Every way to a new terminal goes through newTerminal(), never straight to createTerminal().
	assert.doesNotMatch(workspace, /if \(tabsReady\) void createTerminal\(\)/)
	assert.equal(workspace.match(/void newTerminal\(\)/g)?.length, 3, '+, ⌘T and the empty pane action')
	assert.match(workspace, /await newTerminal\(true\)\.catch/)
	assert.match(workspace, /if \(!hostRefusesNewTerminals\(hostStatus\)\) return createTerminal\(\)/)
	assert.match(
		workspace,
		/if \(isTerminalHostError\(result\) && !tab\.closed\) \{\s*discardUnstartedTab\(tab, previouslyShown\)/,
	)
	assert.match(workspace, /waitForHost\(tab, opts\.sessionId\)/)
	assert.match(workspace, /tab\.holder\.dataset\.hostWaiting = ''/)
	assert.match(workspace, /if \(hostAcceptsTerminals\(status\)\) void reconnectWaitingTabs\(\)/)
	const css = read('app/src/renderer/terminal-host-notice.css')
	assert.match(css, /\.term-holder\[data-host-waiting\] \.term-mount \{\s*opacity: 0\.55;/)
	assert.match(css, /#terminal-host-notice \{\s*grid-area: notice;/)
	assert.match(read('app/src/renderer/terminal-well.css'), /grid-template-areas: "notice" "terms" "dock";/)
	assert.match(
		read('app/src/renderer/index.html'),
		/<div id="terminal-host-notice" hidden><\/div>\s*<div id="terms"><\/div>/,
	)
	assert.match(
		read('app/src/renderer/styles.css'),
		/@import "\.\/terminal-well\.css";\n@import "\.\/terminal-host-notice\.css";/,
	)
})
