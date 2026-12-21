import { useEffect, useRef } from 'react'
import '@xterm/xterm/css/xterm.css'
import type {
	BuffersApi,
	PtyApi,
	RestoredSession,
	TabGroup,
	TabGroupActionAuthorization,
	TabGroupActionIntent,
	TabGroupsApi,
	TerminalHostApi,
	TerminalHostStatus,
	TerminalPlacementCommitCommand,
	TerminalPlacementCommitResult,
	TerminalPreferencesSnapshot,
} from '../shared'
import { effectiveShortcuts } from '../shortcuts'
import { THEME_PRESETS } from '../theme-presets'
import {
	agentDockAgentsLayout,
	agentDockNotify,
	agentDockPaneHeight,
	agentDockPosition,
	mountAgentDock,
} from './agent-dock-layout'
import {
	AGENT_DOCK_TERMINAL_TEXT,
	type AgentDockArrivalKind,
	type AgentDockFixture,
	type AgentDockRevealMode,
	type AgentDockScenario,
	CLAUDE_CODE_TERMINAL_TEXT,
	createAgentDockFixture,
} from './agent-dock/agent-dock-fixtures'
import type { AgentDockPosition, AgentsLayout } from './agent-dock/presentation'
import { TERM_FONT_DEFAULT, type appearance as productionAppearance, termThemeFromTokens } from './appearance'
import { ICONS, iconNode } from './icons/icons'
import { mountSidebarLayout } from './sidebar-layout'
import type { TerminalTopicLinks } from './terminal-topic-links'
import { type MountedTerminalWorkspace, type TerminalWorkspaceHelm, mountTerminalWorkspace } from './terminal-workspace'

export interface TerminalWorkspaceFixtureOptions {
	sessions?: RestoredSession[]
	groups?: TabGroup[]
	/** Opens the production Background dialog after hydration (after `viewBackground`, when both are set). */
	openBackground?: boolean
	/**
	 * Story only: after hydration, shows this parked session in the main area through its
	 * Background-dialog row (a pointer click on "Open and keep in background").
	 */
	viewBackground?: string
	/** Exposed only by the dedicated browser harness for bridge-effect assertions. */
	expose?: boolean
	/** Opt-in task-sidebar layout proof; default terminal workloads stay unchanged. */
	sidebarVisibility?: boolean
	/**
	 * Browsers keep ⌘1–⌘9 for their own tabs, so a story can let ⌥1–⌥9 / ⌃1–⌃9
	 * stand in: the relay re-dispatches them as the ⌘ events Helm receives in
	 * Electron. Off everywhere else.
	 */
	relayPrimaryDigits?: boolean
	/**
	 * Story only: renders under a bundled preset (tokens on :root + the matching xterm theme)
	 * without touching the persisted appearance; omitted keeps the production appearance.
	 */
	theme?: keyof typeof THEME_PRESETS
	/**
	 * Opt-in agent-dock proof: mounts the production dock layout with an in-memory
	 * AgentDockApi fed by reducer-built Okena fixtures. `position` is written to the
	 * dock's layout preference before mount; omitted, it keeps whatever is stored
	 * (the production default when nothing is). `output` writes a
	 * recorded-looking shell session into the active terminal (`'claude-code'`: the
	 * bottom of a Claude Code session, its own rules right above the dock); `open` then
	 * clicks that entry (or the Agents entry), like a pointer would.
	 */
	agentDock?: {
		scenario?: AgentDockScenario | null
		position?: AgentDockPosition
		output?: boolean | 'claude-code'
		open?: AgentDockOpenFixture
		/** Story only: once the terminal is ready, press ⌘⇧J from the focused xterm (the real window-capture path). */
		focusDock?: boolean
		/** Story only: `afterMs` after the terminal is ready, a new agent's item of `kind` arrives. */
		arrive?: { kind: AgentDockArrivalKind; afterMs: number }
		/** The Agents pane's grouping, stored like Jakub's switch before the dock mounts (else the stored one). */
		agentsLayout?: AgentsLayout
		/** Story only, with `open: 'agents'`: then click this agent's row (by its short name), like a pointer would. */
		openAgent?: string
		/**
		 * Story only: Jakub's dragged pane height, stored before the dock mounts; the height stored before is
		 * put back on unmount, so it never leaks into other stories.
		 */
		paneHeight?: number
		/** Story only, with `open`: pins the pane edge's hover or drag look (the pointer cannot be pinned). */
		resizeLook?: 'hover' | 'drag'
		/** Story only: what "Show in Okena" answers (default: focused and raised). */
		revealMode?: AgentDockRevealMode
		/** Story only, with `open`: then the pane takes the keys (its key hints show), as after ⌘⇧J. */
		focusPane?: boolean
		/** Story only, with `open`: then press ⌘O in the pane, like Jakub's keys would (the pane takes focus first). */
		reveal?: boolean
	}
	/** Topic links in the terminals (`Q205`, `JVS·16`, helm://topic/…), as production wires them to the Topics column. */
	topicLinks?: TerminalTopicLinks
	/**
	 * Opt-in terminal host proof (§9 ruling 148): main's read-only status as the workspace receives it. While it
	 * refuses terminals (host routing, health down/no-fda/incompatible) a new terminal's pty:spawn is refused like
	 * main refuses it; `restore: 'refused'` refuses restored sessions too (after a reboot no master is left to attach
	 * to), `'live'` (default) attaches them (dtach -a needs no host). `snapshots`: each restored tab's last screen.
	 */
	terminalHost?: {
		status: TerminalHostStatus
		restore?: 'live' | 'refused'
		snapshots?: Record<string, string>
		/** How long the fixture's Retry takes to answer (default 300 ms). */
		retryMs?: number
	}
}

export type AgentDockOpenFixture = 'question' | 'permission' | 'plan' | 'turn' | 'orphaned' | 'agents'

/** Queue entry each `agentDock.open` value clicks (entry aria-labels start "Kind, name …"). */
const AGENT_DOCK_OPEN_SELECTOR: Record<AgentDockOpenFixture, string> = {
	question: '.agent-dock-entry[aria-label^="Question,"]',
	permission: '.agent-dock-entry[aria-label^="Permission,"]',
	plan: '.agent-dock-entry[aria-label^="Plan,"]',
	turn: '.agent-dock-entry[data-kind="turn"]',
	orphaned: '.agent-dock-entry[data-tone="orphaned"]',
	agents: '.agent-dock-agents-entry',
}

export interface TerminalWorkspaceFixture {
	helm: TerminalWorkspaceHelm
	calls: {
		placement: TerminalPlacementCommitCommand[]
		/** PTY writes, including exact terminal shortcut bytes. */
		writes: Array<{ id: number; data: string; binary?: boolean }>
		/** Only the opt-in sidebar and terminal host fixtures record spawn calls (`refused`: the host refused it). */
		spawns: Array<{ sessionId: string | null; refused?: true }>
	}
	/** Pushes a stateful preference snapshot through the production subscription. */
	emitPreferences(snapshot: TerminalPreferencesSnapshot): void
	/** Read-only current state for browser assertions and controlled revisions. */
	preferenceSnapshot(): TerminalPreferencesSnapshot
	/** Makes exact terminal input assertions independent between browser steps. */
	clearWrites(): void
	/** Listener count is observable so fixture cleanup is testable. */
	preferenceListenerCount(): number
	/** Present only with the opt-in `agentDock` option. */
	agentDock?: AgentDockFixture
	/** Present only with `agentDock`: the same position write Settings → Appearance makes. */
	setAgentDockPosition?(position: AgentDockPosition): void
	/** Present only with `agentDock`: the same notifications write Settings → Appearance makes. */
	setAgentDockNotify?(on: boolean): void
	/** Present only with `terminalHost`: main publishes a new status (e.g. the host is back). */
	setTerminalHostStatus?(status: TerminalHostStatus): void
	/** Present only with `terminalHost`: the next Retry finds the host in this state (main publishes it then). */
	setTerminalHostRetryAnswer?(status: TerminalHostStatus): void
	/** Emits raw PTY output through the production terminal write path. */
	emitData(sessionId: string, data: string): void
	emitExit(sessionId: string, code: number): void
	/** Emits the narrow Shell-menu event through the real workspace subscription. */
	emitTabPrevious(): void
	/** Emits the narrow Shell-menu event through the real workspace subscription. */
	emitTabNext(): void
	/** Browser-only control: exercises the production mount cleanup boundary. */
	dispose(): void
	/** Browser-only control: the next session close is refused before renderer disposal. */
	refuseNextClose(): void
	/** Browser-only control: the next durable placement completion waits for settlement. */
	deferNextPlacement(): void
	rejectDeferredPlacement(): void
	resolveDeferredPlacement(): void
}

function shellNode<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	id?: string,
	className?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag)
	if (id) node.id = id
	if (className) node.className = className
	return node
}

/**
 * The static #bg-root markup from index.html (toggle: icon, current name, count; hidden popover).
 * Exported so stories can lay several toggles side by side without mounting a workspace each.
 */
export function backgroundRootNode(): HTMLDivElement {
	const bgRoot = shellNode('div', 'bg-root')
	const toggle = shellNode('button', 'bg-toggle')
	toggle.type = 'button'
	toggle.hidden = true
	toggle.title = 'Background terminals'
	toggle.setAttribute('aria-label', 'Background terminals')
	toggle.setAttribute('aria-haspopup', 'dialog')
	toggle.setAttribute('aria-expanded', 'false')
	const svg = iconNode(ICONS.backgroundStack)
	const current = shellNode('span', 'bg-current', 'bg-current')
	current.hidden = true
	const count = shellNode('span', 'bg-count', 'bg-count')
	count.textContent = '0'
	toggle.append(svg, current, count)
	const popover = shellNode('div', 'bg-popover', 'menu-panel menu-end')
	popover.hidden = true
	popover.setAttribute('role', 'dialog')
	popover.setAttribute('aria-label', 'Background terminals')
	const popoverHeader = shellNode('div', undefined, 'bg-header')
	popoverHeader.textContent = 'Background terminals'
	popover.append(popoverHeader, shellNode('div', 'bg-rows'))
	bgRoot.append(toggle, popover)
	return bgRoot
}

/** Builds only the static production shell; mountTerminalWorkspace renders terminal UI. */
function buildShell(root: HTMLElement, sidebarVisibility = false, agentDock = false): void {
	root.replaceChildren()
	const header = shellNode('header', 'topbar')
	const chrome = shellNode('div', undefined, 'topbar-left')
	chrome.setAttribute('aria-hidden', 'true')
	const strip = shellNode('div', 'tab-strip-region', 'topbar-right')
	strip.dataset.testid = 'tab-strip-region'
	const controls = shellNode('div', undefined, 'tab-strip-controls')
	controls.append(shellNode('div', 'tabs'))
	const newTab = shellNode('button', 'new-tab')
	newTab.type = 'button'
	newTab.title = 'New terminal'
	newTab.setAttribute('aria-label', 'New terminal')
	newTab.textContent = '+'
	controls.append(newTab)
	const dragSpace = shellNode('div', 'topbar-drag-space', 'topbar-drag-space')
	dragSpace.setAttribute('aria-hidden', 'true')
	const bgRoot = backgroundRootNode()
	strip.append(controls, dragSpace, bgRoot)
	header.append(chrome, strip)
	const content = shellNode('div', 'content')
	content.append(shellNode('aside', 'left'), shellNode('div', 'divider'))
	if (sidebarVisibility) {
		const left = content.querySelector<HTMLElement>('#left')
		if (!left) throw new Error('Missing fixture task sidebar')
		left.setAttribute('aria-label', 'Tasks')
		const title = shellNode('h2')
		title.textContent = 'Tasks'
		const note = shellNode('input')
		note.setAttribute('aria-label', 'Task sidebar note')
		note.value = 'Retained task draft'
		left.append(title, note)
	}
	const right = shellNode('main', 'right')
	const hostNotice = shellNode('div', 'terminal-host-notice')
	hostNotice.hidden = true
	right.append(hostNotice, shellNode('div', 'terms'))
	if (agentDock) {
		const dock = shellNode('section', 'agent-dock')
		dock.hidden = true
		right.append(dock)
	}
	const empty = shellNode('div', 'no-terms')
	empty.hidden = true
	const emptyCard = shellNode('div', undefined, 'no-terms-card')
	const emptyTitle = shellNode('div', undefined, 'no-terms-title')
	emptyTitle.textContent = 'No terminal open'
	const emptyDetail = shellNode('div', undefined, 'no-terms-detail')
	emptyDetail.textContent = 'Press ⌘T to start one.'
	emptyCard.append(emptyTitle, emptyDetail, shellNode('div', undefined, 'no-terms-action'))
	empty.append(emptyCard)
	right.append(empty)
	content.append(right)
	root.append(header, content)
}

function copySession(session: RestoredSession): RestoredSession {
	return { ...session }
}

function membersFor(sessions: readonly RestoredSession[], groupId: string): string[] {
	return sessions
		.filter(session => session.groupId === groupId && session.placementEligible)
		.map(session => session.sessionId)
}

/**
 * Stateful, in-memory implementation of the narrow production bridge. It deliberately
 * models only renderer-visible ids and metadata: no Electron, daemon, paths, or caps.
 */
export function createTerminalWorkspaceFixture(
	options: TerminalWorkspaceFixtureOptions = {},
): TerminalWorkspaceFixture {
	const sessions = (options.sessions ?? fixtureSessions()).map(copySession)
	const groups = (options.groups ?? fixtureGroups()).map(group => ({ ...group }))
	let authoritativeOrder = sessions.map(session => session.sessionId)
	const calls: TerminalWorkspaceFixture['calls'] = { placement: [], writes: [], spawns: [] }
	const ptyBySession = new Map<string, number>()
	const ptyExitListeners = new Set<(id: number, exitCode: number) => void>()
	const ptyDataListeners = new Set<(id: number, data: string) => void>()
	let nextPty = 1
	let deferredPlacement: { settle: (accepted: boolean) => void } | null = null
	let deferNextPlacement = false
	let refuseNextClose = false
	const tabPreviousListeners = new Set<() => void>()
	const tabNextListeners = new Set<() => void>()
	const preferenceListeners = new Set<(snapshot: TerminalPreferencesSnapshot) => void>()
	let preferences: TerminalPreferencesSnapshot = {
		defaultCwd: null,
		effectiveCwd: '/',
		usingFallback: false,
		revision: 0,
		optionAsMeta: true,
		shortcuts: effectiveShortcuts(),
	}
	const emitPreferences = (snapshot: TerminalPreferencesSnapshot) => {
		preferences = {
			...snapshot,
			shortcuts: Object.fromEntries(
				Object.entries(snapshot.shortcuts).map(([action, bindings]) => [
					action,
					bindings.map(binding => ({ ...binding })),
				]),
			) as TerminalPreferencesSnapshot['shortcuts'],
		}
		for (const listener of preferenceListeners) listener(preferences)
	}
	const noOpUnsubscribe = () => {}

	const placementCommit = async (
		command: TerminalPlacementCommitCommand,
	): Promise<TerminalPlacementCommitResult | null> => {
		calls.placement.push(command)
		if (deferNextPlacement) {
			deferNextPlacement = false
			const accepted = await new Promise<boolean>(resolve => {
				deferredPlacement = { settle: resolve }
			})
			if (!accepted) return null
		}
		if (command.type === 'set-collapsed') {
			const group = groups.find(candidate => candidate.id === command.groupId)
			if (!group) return null
			if (command.surface === 'strip') group.collapsedStrip = command.collapsed
			else group.collapsedBackground = command.collapsed
		} else {
			const order = [...command.strip, ...command.background]
			authoritativeOrder = [...order, ...authoritativeOrder.filter(id => !order.includes(id))]
			for (const session of sessions) {
				const index = order.indexOf(session.sessionId)
				if (index >= 0) session.parked = index >= command.strip.length
			}
			if (command.type === 'set-membership') {
				const session = sessions.find(candidate => candidate.sessionId === command.terminalId)
				if (session) session.groupId = command.groupId
			}
		}
		const order = authoritativeOrder.filter(sessionId =>
			sessions.some(session => session.sessionId === sessionId && session.placementEligible),
		)
		return {
			registryEpoch: calls.placement.length,
			affectedIds:
				command.type === 'set-collapsed'
					? []
					: command.type === 'set-membership'
						? [command.terminalId]
						: command.affectedIds,
			authoritativeOrder: order,
			authoritativeGroups: groups.map(group => ({ ...group, memberIds: membersFor(sessions, group.id) })),
		}
	}

	const tabGroups: TabGroupsApi = {
		list: async () => groups.map(group => ({ ...group })),
		create: async (name, sessionIds) => {
			const group: TabGroup = {
				id: `group-${(groups.length + 1).toString(16).padStart(8, '0')}`,
				name,
				color: 'blue',
				collapsedStrip: false,
				collapsedBackground: false,
			}
			groups.push(group)
			for (const id of sessionIds) {
				const session = sessions.find(candidate => candidate.sessionId === id)
				if (session) session.groupId = group.id
			}
			return { ...group }
		},
		rename: async (groupId, name) => {
			const group = groups.find(candidate => candidate.id === groupId)
			if (!group) return null
			group.name = name
			return { ...group }
		},
		setColor: async (groupId, color) => {
			const group = groups.find(candidate => candidate.id === groupId)
			if (!group) return null
			group.color = color
			return { ...group }
		},
		delete: async groupId => {
			const index = groups.findIndex(group => group.id === groupId)
			if (index < 0) return false
			groups.splice(index, 1)
			for (const session of sessions) if (session.groupId === groupId) session.groupId = null
			return true
		},
		setMembership: async (sessionId, groupId) => {
			const session = sessions.find(candidate => candidate.sessionId === sessionId)
			if (!session) return false
			session.groupId = groupId
			return true
		},
		setCollapsed: async (groupId, surface, collapsed) => {
			const group = groups.find(candidate => candidate.id === groupId)
			if (!group) return false
			if (surface === 'strip') group.collapsedStrip = collapsed
			else group.collapsedBackground = collapsed
			return true
		},
		move: async (groupId, parked) =>
			membersFor(sessions, groupId).map(sessionId => {
				const session = sessions.find(candidate => candidate.sessionId === sessionId)
				if (session) session.parked = parked
				return sessionId
			}),
		intent: async (intent: TabGroupActionIntent): Promise<TabGroupActionAuthorization | null> => {
			const groupId = 'groupId' in intent ? intent.groupId : null
			if (groupId && !groups.some(group => group.id === groupId)) return null
			return { intent, memberIds: groupId ? membersFor(sessions, groupId) : [] }
		},
	}

	// Main's terminal host status and its refusals (terminal-host-main.ts): published first, then the spawn rejects.
	const hostOptions = options.terminalHost
	let hostStatus = hostOptions?.status ?? null
	let hostRetryAnswer: TerminalHostStatus | null = null
	const hostListeners = new Set<(status: TerminalHostStatus) => void>()
	const publishHostStatus = (status: TerminalHostStatus) => {
		hostStatus = status
		for (const listener of hostListeners) listener(status)
	}
	const hostRefuses = () =>
		hostStatus?.routing === 'host' &&
		(hostStatus.health === 'down' || hostStatus.health === 'no-fda' || hostStatus.health === 'incompatible')
	const restoredLive = new Set(hostOptions?.restore === 'refused' ? [] : sessions.map(session => session.sessionId))
	const terminalHost: TerminalHostApi | undefined = hostOptions
		? {
				status: async () => hostStatus,
				retry: async () => {
					await new Promise(resolve => setTimeout(resolve, hostOptions.retryMs ?? 300))
					if (hostRetryAnswer) {
						publishHostStatus(hostRetryAnswer)
						hostRetryAnswer = null
					}
					return hostStatus
				},
				onChange: listener => {
					hostListeners.add(listener)
					return () => hostListeners.delete(listener)
				},
			}
		: undefined

	const pty: PtyApi = {
		spawn: async (_cols, _rows, sessionId) => {
			// A live master attaches without the host (dtach -a); a new one, or one gone after a reboot, needs it.
			if (hostOptions && hostRefuses() && !(sessionId !== undefined && restoredLive.has(sessionId))) {
				calls.spawns.push({ sessionId: sessionId ?? null, refused: true })
				throw new Error(
					"Error invoking remote method 'pty:spawn': Error: Terminal host unavailable: The terminal host is not running.",
				)
			}
			if (options.sidebarVisibility || hostOptions) calls.spawns.push({ sessionId: sessionId ?? null })
			if (sessionId !== undefined) restoredLive.add(sessionId)
			const id = nextPty++
			const bound = sessionId ?? `fresh-${id}`
			ptyBySession.set(bound, id)
			if (!sessions.some(session => session.sessionId === bound)) {
				sessions.push({
					sessionId: bound,
					title: 'zsh',
					customName: null,
					parked: false,
					groupId: null,
					agentRunning: false,
					agentAttention: false,
					placementEligible: true,
				})
			}
			return { id, sessionId: bound }
		},
		write: (id, data, binary) => {
			calls.writes.push(binary ? { id, data, binary: true } : { id, data })
			for (const listener of ptyDataListeners) listener(id, data)
		},
		resize: () => {},
		// No process table in a fixture: unknown, so the input-mode guard lets every report through. Browser tests
		// replace it to play a shell or another program in front.
		foreground: async () => null,
		kill: id => {
			for (const listener of ptyExitListeners) listener(id, 0)
		},
		onData: listener => {
			ptyDataListeners.add(listener)
			return () => ptyDataListeners.delete(listener)
		},
		onExit: listener => {
			ptyExitListeners.add(listener)
			return () => ptyExitListeners.delete(listener)
		},
	}
	const buffers: BuffersApi = {
		read: async sessionId => hostOptions?.snapshots?.[sessionId] ?? null,
		save: () => {},
		saveAndAck: async () => true,
		onFlush: () => noOpUnsubscribe,
		flushed: () => {},
	}
	const helm = {
		pty,
		sessions: {
			list: async () => sessions.map(copySession),
			placementCommit,
			onScheduledOpen: () => noOpUnsubscribe,
			onExternalOpen: () => noOpUnsubscribe,
			groups: tabGroups,
			setTitle: () => {},
			setCustomName: () => {},
			setActivity: () => {},
			closeWithGrace: async () => {
				if (!refuseNextClose) return null
				refuseNextClose = false
				return false
			},
			undoClose: async () => false,
		},
		terminalTransfer: {
			profileToken: () => 'storybook:1',
			preflight: async () => ({ status: 'unavailable' as const, reason: 'no-targets' as const }),
			move: async () => ({ status: 'rejected' as const, reason: 'fixture' }),
			onEvent: () => noOpUnsubscribe,
			ack: async () => true,
		},
		buffers,
		...(terminalHost ? { terminalHost } : {}),
		external: { open: async () => true },
		appearance: { listThemes: async () => [], onFontStep: () => noOpUnsubscribe, setUiScale: () => {} },
		terminalPreferences: {
			get: async () => preferences,
			update: async update => {
				if (update.revision !== preferences.revision) throw new Error('Terminal settings changed in another window.')
				emitPreferences({ ...preferences, ...update, revision: preferences.revision + 1 })
				return preferences
			},
			resetShortcuts: async revision => {
				if (revision !== preferences.revision) throw new Error('Terminal settings changed in another window.')
				emitPreferences({ ...preferences, shortcuts: effectiveShortcuts(), revision: preferences.revision + 1 })
				return preferences
			},
			chooseDefaultCwd: async () => null,
			resetDefaultCwd: async () => {
				emitPreferences({ ...preferences, defaultCwd: null, revision: preferences.revision + 1 })
				return preferences
			},
			onChanged: listener => {
				preferenceListeners.add(listener)
				return () => preferenceListeners.delete(listener)
			},
			recordShortcut: async () => null,
			cancelShortcutRecorder: () => {},
		},
		tabs: {
			onNew: () => noOpUnsubscribe,
			onClose: () => noOpUnsubscribe,
			onBackground: () => noOpUnsubscribe,
			onPrevious: listener => {
				tabPreviousListeners.add(listener)
				return () => tabPreviousListeners.delete(listener)
			},
			onNext: listener => {
				tabNextListeners.add(listener)
				return () => tabNextListeners.delete(listener)
			},
			guardNativeDoubleClick: () => true,
		},
		profiles: {
			list: async () => ({ error: 'fixture' }),
			onChanged: () => noOpUnsubscribe,
			create: async () => ({ error: 'fixture' }),
			update: async () => ({ error: 'fixture' }),
			archive: async () => ({ error: 'fixture' }),
			restore: async () => ({ error: 'fixture' }),
			activate: async () => ({ error: 'fixture' }),
		},
		platform: 'darwin' as NodeJS.Platform,
		uiPreview: null,
		termCmd: null,
		termScroll: null,
		titleStickyMs: 0,
	} satisfies TerminalWorkspaceHelm
	return {
		helm,
		calls,
		emitPreferences,
		preferenceSnapshot: () => preferences,
		clearWrites() {
			calls.writes.splice(0)
		},
		preferenceListenerCount: () => preferenceListeners.size,
		...(hostOptions
			? {
					setTerminalHostStatus: publishHostStatus,
					setTerminalHostRetryAnswer: (status: TerminalHostStatus) => {
						hostRetryAnswer = status
					},
				}
			: {}),
		emitData(sessionId, data) {
			const id = ptyBySession.get(sessionId)
			if (id !== undefined) for (const listener of ptyDataListeners) listener(id, data)
		},
		emitExit(sessionId, code) {
			const id = ptyBySession.get(sessionId)
			if (id !== undefined) for (const listener of ptyExitListeners) listener(id, code)
		},
		emitTabPrevious() {
			for (const listener of tabPreviousListeners) listener()
		},
		emitTabNext() {
			for (const listener of tabNextListeners) listener()
		},
		dispose() {},
		refuseNextClose() {
			refuseNextClose = true
		},
		deferNextPlacement() {
			deferNextPlacement = true
		},
		rejectDeferredPlacement() {
			deferredPlacement?.settle(false)
			deferredPlacement = null
		},
		resolveDeferredPlacement() {
			deferredPlacement?.settle(true)
			deferredPlacement = null
		},
	}
}

/**
 * Story-only preset: its tokens go on :root (inline, as appearance.ts applies them) and
 * xterm gets the matching theme through the workspace's appearance seam; nothing persists.
 * `restore` puts back whatever inline tokens were there before.
 */
export function applyPresetTheme(id: keyof typeof THEME_PRESETS): {
	appearance: typeof productionAppearance
	restore(): void
} {
	const tokens = THEME_PRESETS[id]?.tokens ?? {}
	const style = document.documentElement.style
	const previous = Object.keys(tokens).map(key => [key, style.getPropertyValue(key)] as const)
	for (const [key, value] of Object.entries(tokens)) style.setProperty(key, value)
	const appearance = {
		getTermTheme: () => termThemeFromTokens(tokens),
		getTermFontSize: () => TERM_FONT_DEFAULT,
		subscribe: () => () => {},
		stepTermFontSize: () => {},
	} as unknown as typeof productionAppearance
	return {
		appearance,
		restore() {
			for (const [key, value] of previous) {
				if (value) style.setProperty(key, value)
				else style.removeProperty(key)
			}
		},
	}
}

/** Production mount host used identically by Storybook and Playwright. */
export function TerminalWorkspaceFixtureView({ options = {} }: { options?: TerminalWorkspaceFixtureOptions }) {
	const rootRef = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const root = rootRef.current
		if (!root) return
		buildShell(root, options.sidebarVisibility, options.agentDock !== undefined)
		let arriveTimer: ReturnType<typeof setTimeout> | null = null
		const fixture = createTerminalWorkspaceFixture(options)
		// Registered before the mount so the stand-in chord never reaches the workspace or xterm.
		const disposeRelay = options.relayPrimaryDigits ? relayPrimaryDigits() : () => {}
		const theme = options.theme ? applyPresetTheme(options.theme) : null
		const workspace: MountedTerminalWorkspace = mountTerminalWorkspace({
			root,
			helm: fixture.helm,
			...(theme ? { appearance: theme.appearance } : {}),
			...(options.topicLinks ? { topicLinks: options.topicLinks } : {}),
		})
		const sidebarLayout = options.sidebarVisibility
			? mountSidebarLayout({ root, fitActive: () => workspace.fitActive() })
			: null
		let agentDockLayout: { dispose(): void } | null = null
		let unmounted = false
		let restorePaneHeight = () => {}
		if (options.agentDock) {
			const { scenario = 'busy', position, agentsLayout, paneHeight } = options.agentDock
			if (position) agentDockPosition.set(position)
			if (agentsLayout) agentDockAgentsLayout.set(agentsLayout)
			if (paneHeight !== undefined) {
				const stored = agentDockPaneHeight.get()
				agentDockPaneHeight.set(paneHeight)
				restorePaneHeight = () => agentDockPaneHeight.set(stored)
			}
			const dockFixture = createAgentDockFixture(scenario)
			if (options.agentDock.revealMode) dockFixture.setRevealMode(options.agentDock.revealMode)
			fixture.agentDock = dockFixture
			fixture.setAgentDockPosition = agentDockPosition.set
			fixture.setAgentDockNotify = agentDockNotify.set
			// Mount after this effect's commit, as production mounts outside any React render.
			queueMicrotask(() => {
				if (unmounted) return
				agentDockLayout = mountAgentDock({
					root,
					fitActive: () => workspace.fitActive(),
					api: dockFixture.api,
					platform: fixture.helm.platform,
					initialSent: dockFixture.sent(),
					revealTerminal: sessionId => workspace.revealTerminal(sessionId),
				})
			})
		}
		fixture.dispose = () => {
			unmounted = true
			disposeRelay()
			agentDockLayout?.dispose()
			restorePaneHeight()
			sidebarLayout?.dispose()
			workspace.dispose()
			theme?.restore()
		}
		if (options.expose)
			(window as Window & { __helmWorkspaceFixture?: TerminalWorkspaceFixture }).__helmWorkspaceFixture = fixture
		void workspace.ready.then(() => {
			const toggle = root.querySelector<HTMLButtonElement>('#bg-toggle')
			const viewed = options.viewBackground
			if (viewed && toggle) {
				toggle.click()
				root.querySelector<HTMLElement>(`.bg-row[data-tab-id="${CSS.escape(viewed)}"] .bg-open`)?.click()
				// The open is a placement commit: wait until the toggle names the shown terminal.
				const current = root.querySelector<HTMLElement>('#bg-current')
				const reopen = () => {
					if (unmounted) return
					if (current?.hidden) requestAnimationFrame(reopen)
					else if (options.openBackground) toggle.click()
				}
				reopen()
			} else if (options.openBackground) toggle?.click()
			if (options.agentDock?.output) {
				// The default fixture's active tab is the 'shell' session.
				fixture.emitData(
					'shell',
					options.agentDock.output === 'claude-code' ? CLAUDE_CODE_TERMINAL_TEXT : AGENT_DOCK_TERMINAL_TEXT,
				)
			}
			if (options.agentDock?.focusDock)
				requestAnimationFrame(() => {
					if (unmounted) return
					// Jakub's path: keys in the terminal, then ⌘⇧J (the dock's window-capture listener).
					root.querySelector<HTMLElement>('.term-holder.active .xterm-helper-textarea')?.focus({ preventScroll: true })
					window.dispatchEvent(
						new KeyboardEvent('keydown', {
							key: 'J',
							code: 'KeyJ',
							metaKey: true,
							shiftKey: true,
							bubbles: true,
							cancelable: true,
						}),
					)
				})
			const arrive = options.agentDock?.arrive
			if (arrive)
				arriveTimer = setTimeout(() => {
					if (!unmounted) fixture.agentDock?.emitArrival(arrive.kind)
				}, arrive.afterMs)
			const open = options.agentDock?.open
			if (open)
				requestAnimationFrame(() => {
					if (unmounted) return
					// A pointer click (detail 1): the pane opens and xterm keeps focus.
					const click = (node: Element | null | undefined) =>
						node?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
					click(root.querySelector(AGENT_DOCK_OPEN_SELECTOR[open]))
					const look = options.agentDock?.resizeLook
					if (look) {
						// The pane sizes before paint; its edge is there within a frame or two.
						let frames = 0
						const pin = () => {
							if (unmounted) return
							const edge = root.querySelector<HTMLElement>('.agent-dock-resize')
							if (edge) edge.dataset.resize = look
							else if (++frames < 60) requestAnimationFrame(pin)
						}
						requestAnimationFrame(pin)
					}
					const agent = options.agentDock?.openAgent
					if (open === 'agents' && agent)
						requestAnimationFrame(() => {
							if (unmounted) return
							click(
								[...root.querySelectorAll<HTMLElement>('.agent-dock-agent')].find(
									row => row.querySelector('.agent-dock-agent-name')?.textContent === agent,
								),
							)
						})
					const reveal = options.agentDock?.reveal
					if (reveal || options.agentDock?.focusPane)
						// Two frames: the pane (and an agent's detail) is open; its keys take ⌘O.
						requestAnimationFrame(() =>
							requestAnimationFrame(() => {
								const pane = root.querySelector<HTMLElement>('.agent-dock-pane')
								if (unmounted || !pane) return
								pane.focus({ preventScroll: true })
								if (reveal)
									pane.dispatchEvent(
										new KeyboardEvent('keydown', {
											key: 'o',
											code: 'KeyO',
											metaKey: true,
											bubbles: true,
											cancelable: true,
										}),
									)
							}),
						)
				})
		})
		return () => {
			unmounted = true
			if (arriveTimer !== null) clearTimeout(arriveTimer)
			disposeRelay()
			agentDockLayout?.dispose()
			restorePaneHeight()
			sidebarLayout?.dispose()
			workspace.dispose()
			theme?.restore()
			if (options.expose)
				(window as Window & { __helmWorkspaceFixture?: TerminalWorkspaceFixture }).__helmWorkspaceFixture = undefined
		}
	}, [options])
	return <div id="app" className="terminal-workspace-fixture" ref={rootRef} />
}

/** Story-only ⌥/⌃ + digit → ⌘ + digit relay (see `relayPrimaryDigits`). */
function relayPrimaryDigits(): () => void {
	const onKeydown = (event: KeyboardEvent) => {
		if (!event.isTrusted || event.metaKey) return
		if (!/^Digit[1-9]$/.test(event.code) || !(event.altKey || event.ctrlKey) || event.shiftKey) return
		event.preventDefault()
		event.stopImmediatePropagation()
		const init = { key: event.code.slice(5), code: event.code, metaKey: true, repeat: event.repeat }
		window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
	}
	window.addEventListener('keydown', onKeydown, { capture: true })
	return () => window.removeEventListener('keydown', onKeydown, { capture: true })
}

export function fixtureSessions(): RestoredSession[] {
	return [
		{
			sessionId: 'shell',
			title: 'zsh',
			customName: 'active shell',
			parked: false,
			groupId: null,
			agentRunning: false,
			agentAttention: false,
			placementEligible: true,
		},
		{
			sessionId: 'compile',
			title: 'compile',
			customName: null,
			parked: false,
			groupId: 'group-000000a1',
			agentRunning: true,
			agentAttention: false,
			placementEligible: true,
		},
		{
			sessionId: 'tests',
			title: 'tests',
			customName: null,
			parked: true,
			groupId: 'group-000000b2',
			agentRunning: false,
			agentAttention: true,
			placementEligible: true,
		},
		{
			sessionId: 'logs',
			title: 'logs',
			customName: 'release logs',
			parked: true,
			groupId: 'group-000000b2',
			agentRunning: false,
			agentAttention: false,
			placementEligible: true,
		},
	]
}

export function fixtureGroups(): TabGroup[] {
	return [
		{ id: 'group-000000a1', name: 'Build', color: 'blue', collapsedStrip: false, collapsedBackground: false },
		{ id: 'group-000000b2', name: 'Review', color: 'purple', collapsedStrip: false, collapsedBackground: false },
	]
}

/** Main's terminal host status in each state the notice knows (§9 ruling 148), for stories and browser tests. */
export function fixtureTerminalHostStatus(
	state: 'ok' | 'down' | 'no-fda' | 'incompatible' | 'not-installed' | 'disabled',
): TerminalHostStatus {
	if (state === 'not-installed' || state === 'disabled')
		return {
			routing: 'legacy',
			health: 'legacy',
			legacyReason: state,
			detail: null,
			fda: null,
			build: null,
			checkedAt: null,
		}
	return {
		routing: 'host',
		health: state,
		legacyReason: null,
		detail: state === 'ok' ? null : 'The terminal host is not running.',
		fda: state === 'ok' ? 'granted' : state === 'no-fda' ? 'denied' : null,
		build: state === 'ok' ? 'fixture' : null,
		checkedAt: '2026-12-21T09:00:00.000Z',
	}
}

/** Each fixture session's last screen, written before its pty attaches (the production restore path). */
export const TERMINAL_HOST_SNAPSHOTS: Record<string, string> = {
	shell: [
		'~/Documents/code/neumie/helm main',
		'❯ git status',
		'On branch main',
		"Your branch is up to date with 'origin/main'.",
		'',
		'nothing to commit, working tree clean',
		'',
		'~/Documents/code/neumie/helm main',
		'❯ ',
	].join('\r\n'),
	compile: ['❯ npm run build', '', '> helm@0.1.0 build', '> tsc -p tsconfig.json', '', '❯ '].join('\r\n'),
	tests: ['❯ npm test', '', '# tests 1204', '# pass 1204', '# fail 0', '', '❯ '].join('\r\n'),
	logs: ['❯ helm logs -f', '[helm] daemon listening on :7474', '[helm] poller: 0 new tasks'].join('\r\n'),
}
