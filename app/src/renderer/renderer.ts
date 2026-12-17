import '@xterm/xterm/css/xterm.css'
import './styles.css'
import { type TopicLinkTarget, parseTopicLink } from '../../../src/topics/topic-links.js'
import { mountAgentDock } from './agent-dock-layout'
import { appearance } from './appearance'
import {
	clearLegacyLeftColumnPreference,
	focusActiveTerminal,
	memoryLeftColumnMode,
	mountLeftColumn,
	mountSignalsShortcut,
} from './left-column'
import { mountSidebarLayout } from './sidebar-layout'
import { mountSidebar } from './sidebar/SidebarRoot'
import { mountSignals } from './signals/Signals'
import { createDockService, createSignalsService } from './signals/services'
import { mountTerminalWorkspace } from './terminal-workspace'
import { mountTopics } from './topics/Topics'
import { createTopicsService } from './topics/services'

// Apply the persisted theme/scale/font-size before anything paints or mounts.
appearance.init()

function el<T extends HTMLElement>(id: string): T {
	const node = document.getElementById(id)
	if (!node) throw new Error(`missing #${id}`)
	return node as T
}

const leftPane = el<HTMLElement>('left')

// ---------- left column: Signals, with Settings one click away (§3.25) ----------
// There is no task list. The Signals header's Settings button swaps the column to the sidebar
// app rooted at Settings (profiles, scheduled runs, appearance…); Back from its root returns.
// Every launch starts in Topics (Signals without its bridge, below): the mode is not stored.

clearLegacyLeftColumnPreference(window.localStorage)
const signalsApi = window.helm.signals
// An older preload without the Topics bridge keeps the column Signals-only (no switch).
const topicsApi = window.helm.topics as typeof window.helm.topics | undefined
// One Topics service: the column reads it, and terminal topic links ask it which area codes exist.
const topicsService = topicsApi ? createTopicsService(topicsApi, window.helm.agentDock) : null
// Every launch starts in Topics (Jakub 2026-12-09); a preload without its bridge stays in Signals.
const columnMode = memoryLeftColumnMode(topicsApi ? 'topics' : 'signals')
// Back from the Settings root returns to the view that opened it.
let settingsOpener: 'signals' | 'topics' = topicsApi ? 'topics' : 'signals'
const openSettings = (from: 'signals' | 'topics') => {
	settingsOpener = from
	columnMode.set('settings')
}
const column = mountLeftColumn({
	left: leftPane,
	mode: columnMode,
	mountSignals: host =>
		mountSignals(host, {
			service: createSignalsService(signalsApi),
			dock: createDockService(window.helm.agentDock),
			onOpenSettings: () => openSettings('signals'),
			...(topicsApi ? { onSwitchColumn: (view: 'signals' | 'topics') => columnMode.set(view) } : {}),
			onLeave: () => focusActiveTerminal(document),
			mod: window.helm.platform === 'darwin' ? 'cmd' : 'ctrl',
		}),
	...(topicsService
		? {
				mountTopics: (host: HTMLElement) =>
					mountTopics(host, {
						service: topicsService,
						onOpenSettings: () => openSettings('topics'),
						onSwitchColumn: view => columnMode.set(view),
						onLeave: () => focusActiveTerminal(document),
						mod: window.helm.platform === 'darwin' ? 'cmd' : 'ctrl',
					}),
			}
		: {}),
	mountSettings: host => {
		mountSidebar(host, {
			base: 'settings',
			onExit: () => columnMode.set(settingsOpener),
			shown: { get: () => columnMode.get() === 'settings', subscribe: columnMode.subscribe },
		})
		return undefined
	},
})

// The workspace receives the preload-captured bridge explicitly. ADR-0003's
// canonical ID-based placement module owns placement; runtime Tab/xterm objects
// are only ID-keyed projection adapters.
// Terminal topic links (`Q205`, `JVS·16`, helm://topic/… text or OSC 8) open in the Topics column, never through the OS.
const openTopicLink = (target: TopicLinkTarget): void => {
	if (!column.openTopicLink(target)) return
	layout.show()
}
const topicAreaCodes = (): ReadonlySet<string> =>
	new Set((topicsService?.getState().snapshot?.topics ?? []).flatMap(topic => (topic.code ? [topic.code] : [])))
const workspace = mountTerminalWorkspace({
	root: document,
	helm: window.helm,
	appearance,
	...(topicsService ? { topicLinks: { open: openTopicLink, knownCode: code => topicAreaCodes().has(code) } } : {}),
})

// Width/visibility are renderer presentation preferences, never placement mutations. The daemon task
// watch follows a task list on screen, and this column has none, so it stays off; main polls Signals
// only while Signals is on screen.
const layout = mountSidebarLayout({
	root: document,
	fitActive: () => workspace.fitActive(),
	column: {
		mode: column.mode,
		subscribe: column.subscribe,
		setSignalsVisible: visible => signalsApi.setVisible(visible),
		setTopicsVisible: visible => topicsApi?.setVisible(visible),
	},
})
// helm://topic/… from outside Helm (open-url in main): parsed again here before it opens anything.
window.helm.nav.onOpenTopic?.(url => {
	const target = parseTopicLink(url)
	if (target) openTopicLink(target)
})
mountSignalsShortcut({
	window,
	platform: window.helm.platform,
	column,
	showColumn: () => layout.show(),
	focusTerminal: () => focusActiveTerminal(document),
})
// Read-only Okena Claude agent dock. An older preload without the bridge leaves
// #agent-dock hidden and the terminal pane full height.
const agentDock = window.helm.agentDock
if (agentDock)
	mountAgentDock({
		root: document,
		fitActive: () => workspace.fitActive(),
		api: agentDock,
		platform: window.helm.platform,
		revealTerminal: sessionId => workspace.revealTerminal(sessionId),
	})

// Profile activation reloads this renderer after its bridge fence and buffer
// flush. The mount remains profile-token-bound through window.helm for its full
// lifetime; no other namespace can reuse it.
void workspace.ready
