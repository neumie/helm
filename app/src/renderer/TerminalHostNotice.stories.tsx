// The terminal host notice (design §3.14, §9 ruling 148; Jakub's pick D48 B · lišta nahoře). Every story mounts the
// production terminal workspace through terminal-workspace-fixtures.tsx with main's status as the workspace receives
// it; the row, the refused "+", the dimmed waiting tabs and their reconnect are the production code.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { terminalHostHintDismissed } from './terminal-host-notice-model'
import {
	TERMINAL_HOST_SNAPSHOTS,
	TerminalWorkspaceFixtureView,
	fixtureSessions,
	fixtureTerminalHostStatus,
} from './terminal-workspace-fixtures'

const meta: Meta<typeof TerminalWorkspaceFixtureView> = {
	title: 'Views/Terminal host notice',
	component: TerminalWorkspaceFixtureView,
	parameters: { layout: 'fullscreen' },
	// The not-installed hint is dismissed once for good: every story starts from "never dismissed".
	beforeEach: () => {
		terminalHostHintDismissed.set(false)
	},
}

export default meta
type Story = StoryObj<typeof TerminalWorkspaceFixtureView>

const stripSessions = fixtureSessions().map(session => ({ ...session, parked: false }))

/** Installed but not running: a warning row with Retry; "+" opens nothing; open tabs keep working. */
export const NotRunning: Story = {
	args: {
		options: {
			sessions: stripSessions,
			expose: true,
			terminalHost: { status: fixtureTerminalHostStatus('down'), snapshots: TERMINAL_HOST_SNAPSHOTS },
		},
	},
}

/** Running without Full Disk Access: the same row, the longer way to fix it (two lines). */
export const NoDiskAccess: Story = {
	args: {
		options: {
			sessions: stripSessions,
			expose: true,
			terminalHost: { status: fixtureTerminalHostStatus('no-fda'), snapshots: TERMINAL_HOST_SNAPSHOTS },
		},
	},
}

/** After a reboot: one row for every restored tab; each keeps its last screen, dimmed, and reconnects by itself. */
export const AfterReboot: Story = {
	args: {
		options: {
			sessions: stripSessions,
			expose: true,
			terminalHost: {
				status: fixtureTerminalHostStatus('down'),
				restore: 'refused',
				snapshots: TERMINAL_HOST_SNAPSHOTS,
			},
		},
	},
}

/** Not installed yet (terminals start the old way): a quiet info row with Dismiss, shown until dismissed once. */
export const NotInstalled: Story = {
	args: {
		options: {
			sessions: stripSessions,
			expose: true,
			terminalHost: { status: fixtureTerminalHostStatus('not-installed'), snapshots: TERMINAL_HOST_SNAPSHOTS },
		},
	},
}

/** The host speaks another protocol than this Helm: the same warning row, reinstall to fix it. */
export const OutOfDate: Story = {
	args: {
		options: {
			sessions: stripSessions,
			terminalHost: { status: fixtureTerminalHostStatus('incompatible'), snapshots: TERMINAL_HOST_SNAPSHOTS },
		},
	},
}

/** With the agent dock on top the row stays the pane's first row, above the dock. */
export const NotRunningDockOnTop: Story = {
	args: {
		options: {
			sessions: stripSessions,
			agentDock: { scenario: 'busy', position: 'top' },
			terminalHost: { status: fixtureTerminalHostStatus('down'), snapshots: TERMINAL_HOST_SNAPSHOTS },
		},
	},
}
