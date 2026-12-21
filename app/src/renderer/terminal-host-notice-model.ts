// The terminal host notice's decision and words (design §3.14, §9 ruling 148): pure, no React and no CSS, so
// node tests read it directly. The view is terminal-host-notice.tsx; the workspace (terminal-workspace.ts) owns the
// waiting tabs, the Retry and the reconnect.

import type { TerminalHostStatus } from '../shared'
import { storedPreference } from './stored-preference'

export type TerminalHostNoticeKind = 'stopped' | 'no-access' | 'incompatible' | 'reboot' | 'not-installed'

export interface TerminalHostNotice {
	kind: TerminalHostNoticeKind
	tone: 'warning' | 'info'
	title: string
	detail: string
	/** Warnings retry the host; the not-installed hint has nothing to retry and is dismissed once for good. */
	action: 'retry' | 'dismiss'
}

/** The words of each state (UI English). Picked with the D48 proposals; `incompatible` follows their pattern. */
export const TERMINAL_HOST_NOTICE_COPY: Record<TerminalHostNoticeKind, { title: string; detail: string }> = {
	stopped: {
		title: 'Terminal host is not running',
		detail: 'New terminals start once it is back; open tabs keep working. Run helm doctor for details.',
	},
	'no-access': {
		title: 'Terminal host has no Full Disk Access',
		detail:
			'Turn it on in System Settings → Privacy & Security → Full Disk Access, then retry. Run helm doctor for details.',
	},
	incompatible: {
		title: 'Terminal host is out of date',
		detail:
			'Reinstall it with helm terminal-host install, then retry; open tabs keep working. Run helm doctor for details.',
	},
	reboot: {
		title: 'Waiting for the terminal host',
		detail: 'Restored terminals reconnect by themselves when it is back. Run helm doctor for details.',
	},
	'not-installed': {
		title: 'Terminals have no Full Disk Access of their own',
		detail: 'Set up the terminal host with helm terminal-host install. Run helm doctor for details.',
	},
}

/** Main's message prefixes for a refused start (terminal-host-main.ts). An IPC rejection wraps them, hence includes. */
const HOST_ERROR_MARKERS = ['Terminal host unavailable: ', 'Terminal host did not confirm: '] as const

/** A pty:spawn refused because of the terminal host (nothing of the old way was started in its place). */
export function isTerminalHostError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
	return HOST_ERROR_MARKERS.some(marker => message.includes(marker))
}

/** The host's last answer refuses new terminals: a new one is started only after main confirms it. */
export function hostRefusesNewTerminals(status: TerminalHostStatus | null): boolean {
	return status?.routing === 'host' && status.health !== 'ok'
}

/** Waiting tabs may try again: the host answered healthy, or routing went back to in-process (uninstalled). */
export function hostAcceptsTerminals(status: TerminalHostStatus | null): boolean {
	return status !== null && (status.routing === 'legacy' || status.health === 'ok')
}

function notice(kind: TerminalHostNoticeKind): TerminalHostNotice {
	return {
		kind,
		tone: kind === 'not-installed' ? 'info' : 'warning',
		...TERMINAL_HOST_NOTICE_COPY[kind],
		action: kind === 'not-installed' ? 'dismiss' : 'retry',
	}
}

/**
 * What the pane says, or null for nothing. `waiting`: restored tabs whose start the host refused (they keep their
 * last screen and reconnect by themselves): one row for all of them. Missing Full Disk Access is named even then,
 * because only Jakub can fix it. `hintDismissed`: Jakub dismissed the not-installed hint (it never comes back).
 */
export function terminalHostNotice(
	status: TerminalHostStatus | null,
	waiting: number,
	hintDismissed: boolean,
): TerminalHostNotice | null {
	if (status?.routing === 'host' && status.health === 'no-fda') return notice('no-access')
	if (waiting > 0) return notice('reboot')
	if (!status) return null
	if (status.routing === 'legacy') {
		const hint = status.legacyReason === 'not-installed' || status.legacyReason === 'invalid-marker'
		return hint && !hintDismissed ? notice('not-installed') : null
	}
	if (status.health === 'down') return notice('stopped')
	if (status.health === 'incompatible') return notice('incompatible')
	return null
}

/** Jakub dismissed the not-installed hint: remembered in renderer storage, never shown again. */
export const terminalHostHintDismissed = storedPreference<boolean>(
	'helm.terminalHost.hintDismissed',
	raw => raw === '1',
	value => (value ? '1' : null),
)
