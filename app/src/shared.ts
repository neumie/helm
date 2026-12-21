// IPC surface shared by preload (implements) and renderer (consumes as `window.helm`).

import type {
	AgentDockActRequest,
	AgentDockActResult,
	AgentDockMessageResult,
	AgentDockPromptRequest,
	AgentDockRevealResult,
	AgentDockSnapshot,
} from './agent-dock/model'
import type {
	DaemonApi,
	HelmResult,
	ProfilesApi,
	RunContextDraft,
	RunContextLoad,
	RunContextReset,
	RunContextSave,
} from './shared-helm'
import type { ShortcutAction, ShortcutChord } from './shortcuts'
import type { TabGroupColor } from './tab-group-colors'

/**
 * Main↔renderer terminal-transfer event shape. Prepare freezes and validates
 * the source; checkpoint captures the stable screen after client detach.
 */
export type TerminalTransferEventType = 'prepare' | 'checkpoint' | 'commit' | 'rollback'

/** Main→source-renderer command for one token-bound terminal hand-off. */
export interface TerminalTransferEvent {
	type: TerminalTransferEventType
	transactionId: string
	sessionId: string
	sourceProfileId: string
	destinationProfileId: string
	profileToken: string
}

export type TerminalTransferMoveResult =
	| { status: 'moved' }
	| { status: 'busy' | 'quarantined' }
	| { status: 'rejected'; reason: string }

export interface PtySpawnResult {
	id: number
	/** dtach session backing this pty; null when persistence is unavailable. */
	sessionId: string | null
	/** Output already produced by a prestarted shell, replayed before live data. */
	prelude?: string
	/**
	 * Restoring a session: `created` when dtach had to start a new shell under it (its master was gone, e.g. after
	 * a reboot), `existing` when it attached to the live master. Absent for a new terminal.
	 */
	attached?: 'created' | 'existing'
}

/** Who has a terminal's foreground (main reads the process table): its shell itself, or another process group. */
export type PtyForeground = { shell: boolean; pgid: number } | null

/** Who starts new dtach masters (app/src/terminal-host-main.ts): Electron itself (`dtach -A`) or the terminal host. */
export type TerminalHostRouting = 'legacy' | 'host'
/** `legacy` = in-process routing; `unknown` = host routing, not asked yet; the rest = the last hello's answer. */
export type TerminalHostHealth = 'legacy' | 'unknown' | 'ok' | 'down' | 'no-fda' | 'incompatible'

/** Read-only terminal host status (no paths, no environment). The renderer's notice: design §9 ruling 148. */
export interface TerminalHostStatus {
	routing: TerminalHostRouting
	health: TerminalHostHealth
	/** Why routing is legacy: this launch never uses the live host, or the host is not (validly) installed. */
	legacyReason: 'disabled' | 'not-installed' | 'invalid-marker' | null
	detail: string | null
	fda: 'granted' | 'denied' | 'unknown' | null
	build: string | null
	checkedAt: string | null
}

export interface TerminalHostApi {
	status(): Promise<TerminalHostStatus | null>
	/** The notice's Retry: main asks the host once now, then answers the status (null when the gate refuses). */
	retry(): Promise<TerminalHostStatus | null>
	onChange(listener: (status: TerminalHostStatus) => void): () => void
}

/** Read-only eligibility for a controller-backed cross-profile terminal transfer. */
export type TerminalTransferPreflight =
	| { status: 'available'; targetProfileIds: string[] }
	| {
			status: 'unavailable'
			reason: 'busy' | 'stale-profile' | 'invalid-session' | 'missing-source' | 'run-owned' | 'no-targets'
	  }

/** Restricted controller-backed transfer bridge; paths and profile tokens stay preload/main-owned. */
export interface TerminalTransferApi {
	/** Captured at preload creation; used only to authenticate transfer events. */
	profileToken(): string
	/** The preload supplies the renderer's captured profile token automatically. */
	preflight(sessionId: string): Promise<TerminalTransferPreflight>
	/** Starts a controller-backed move of this renderer-owned ordinary terminal. */
	move(sessionId: string, destinationProfileId: string): Promise<TerminalTransferMoveResult>
	/** Main sends only token-bound transfer commands to the current renderer. */
	onEvent(listener: (event: TerminalTransferEvent) => void): () => void
	/** Acknowledge a controller prepare/checkpoint/commit/rollback command. */
	ack(event: TerminalTransferEvent, result: unknown): Promise<boolean>
}

/** A durable ordinary terminal workspace: reattached when live, recreated with the same identity after reboot. */
export interface RestoredSession {
	sessionId: string
	/** Last OSC title seen for the tab, or null (renderer falls back to "zsh"). */
	title: string | null
	/** Manual rename pin — wins over `title`, never overwritten by OSC. */
	customName: string | null
	/** Parked when the previous run ended — restores headless into the background popover. */
	parked: boolean
	/** Opaque tab-group membership, or null when ungrouped. */
	groupId: string | null
	/** Last protocol-observed activity retained across inactive profile restore. */
	agentRunning: boolean
	agentAttention: boolean
	/** False only for exited/missing local rows; run-owned sessions remain placeable. */
	placementEligible: boolean
}

export type TabGroupSurface = 'strip' | 'background'

/**
 * Narrow renderer→main placement operation. This deliberately carries only
 * terminal IDs and requested placement metadata: never a registry document,
 * path, process identity, or scheduled-run ownership evidence.
 */
export type TerminalPlacementCommitCommand =
	| {
			type: 'move'
			affectedIds: string[]
			groupId?: string
			strip: string[]
			background: string[]
			/** Binding-time-only membership replay for previously unbound terminals. */
			memberships?: Array<{ terminalId: string; groupId: string | null }>
	  }
	| {
			type: 'set-membership'
			terminalId: string
			groupId: string | null
			strip: string[]
			background: string[]
	  }
	| {
			type: 'set-collapsed'
			groupId: string
			surface: TabGroupSurface
			collapsed: boolean
	  }

/** Main-authoritative group facts for placement; this is not a registry snapshot. */
export interface TerminalPlacementGroup extends TabGroup {
	memberIds: string[]
}

/** Result of one synchronous main-registry placement transaction. */
export interface TerminalPlacementCommitResult {
	registryEpoch: number
	affectedIds: string[]
	authoritativeOrder: string[]
	authoritativeGroups: TerminalPlacementGroup[]
}

/** Persisted tab-group definition; members remain on their individual session records. */
export interface TabGroup {
	id: string
	name: string
	color: TabGroupColor
	collapsedStrip: boolean
	collapsedBackground: boolean
}

/** Declarative group actions; their PTY/DOM effects belong to a later adapter. */
export type TabGroupActionIntent =
	| { type: 'rename'; groupId: string; name: string }
	| { type: 'move'; sessionId: string; groupId: string | null }
	| { type: 'open-all'; groupId: string }
	| { type: 'restore-all'; groupId: string }
	| { type: 'move-all-background'; groupId: string }
	| { type: 'close-all'; groupId: string }

/** Main-validated action plus the current profile registry's authoritative members. */
export interface TabGroupActionAuthorization {
	intent: TabGroupActionIntent
	memberIds: string[]
}

export interface TabGroupsApi {
	list(): Promise<TabGroup[]>
	create(name: string, sessionIds: string[]): Promise<TabGroup | null>
	rename(groupId: string, name: string): Promise<TabGroup | null>
	setColor(groupId: string, color: TabGroupColor): Promise<TabGroup | null>
	delete(groupId: string): Promise<boolean>
	setMembership(sessionId: string, groupId: string | null): Promise<boolean>
	setCollapsed(groupId: string, surface: TabGroupSurface, collapsed: boolean): Promise<boolean>
	/** Persists one group's strip/background placement; it never moves a PTY. */
	move(groupId: string, parked: boolean): Promise<string[] | null>
	/** Validates a declarative action and snapshots current members without controlling PTYs. */
	intent(intent: TabGroupActionIntent): Promise<TabGroupActionAuthorization | null>
}

export interface PtyApi {
	/** Pass a durable sessionId to reattach its master or recreate its missing shell after reboot. */
	spawn(cols: number, rows: number, sessionId?: string): Promise<PtySpawnResult>
	/** Binary strings preserve xterm's exact eight-bit packets; text stays UTF-8. */
	write(id: number, data: string, binary?: boolean): void
	resize(id: number, cols: number, rows: number): void
	/** Who has the terminal's foreground now; null when unclear. Only the input-mode guard asks. */
	foreground(id: number): Promise<PtyForeground>
	/** Kills the pty AND its dtach session for real (explicit tab close). */
	kill(id: number): void
	onData(listener: (id: number, data: string) => void): () => void
	/** `detail.attachFailed`: a `dtach -a` client that never attached exited; its session is kept. */
	onExit(listener: (id: number, exitCode: number, detail?: PtyExitDetail) => void): () => void
}

/** Extra facts about a pty exit (absent for an ordinary exit). */
export interface PtyExitDetail {
	/** The `dtach -a` client never attached (no master answered): the session's row and snapshot are kept. */
	attachFailed?: true
}

/** Result of a soft close: the session lives for graceMs more, undoable. */
export interface GraceClose {
	sessionId: string
	graceMs: number
}

/** Main-to-current-renderer scheduled handoff. It deliberately contains no daemon descriptor or identity. */
export interface ScheduledTerminalOpen extends RestoredSession {
	ptyId: number
}

/** Main asks the current renderer to restore a session it just made for `helm term open` (terminal-open-main.ts). */
export interface ExternalTerminalOpen {
	sessionId: string
	/** Pinned tab name, like a manual rename; null = follow the shell's title. */
	customName: string | null
	/** Select the new tab; otherwise it joins the strip without taking focus. */
	focus: boolean
}

export interface SessionsApi {
	/** Durable ordinary workspaces from the previous run, oldest first. */
	list(): Promise<RestoredSession[]>
	/**
	 * Atomic, profile-token-fenced placement persistence used by TerminalPlacement.
	 */
	placementCommit(command: TerminalPlacementCommitCommand): Promise<TerminalPlacementCommitResult | null>
	/** Main-only scheduled adoption asks the current token-bound renderer to mount an opaque PTY. */
	onScheduledOpen(listener: (terminal: ScheduledTerminalOpen) => boolean | Promise<boolean>): () => void
	/** `helm term open`: restore a fresh session main registered; its own pty:spawn then starts the command. */
	onExternalOpen(listener: (terminal: ExternalTerminalOpen) => void): () => void
	/** Profile-token-scoped tab-group metadata and membership mutations. */
	groups: TabGroupsApi
	/** Persist the tab title so a restored tab gets its label back. */
	setTitle(sessionId: string, title: string): void
	/** Persist (or clear, with null) the manual rename pin. */
	setCustomName(sessionId: string, name: string | null): void
	/** Persist only protocol-owned OSC activity for restore/transfer continuity. */
	setActivity(sessionId: string, activity: { agentRunning: boolean; agentAttention: boolean }): void
	/**
	 * Soft-close a tab: detaches the pty client now, kills the session only
	 * after the grace period. Null means already dead; false refuses close when
	 * durable ownership cannot be checkpointed.
	 */
	closeWithGrace(ptyId: number): Promise<GraceClose | null | false>
	/** Cancel a pending grace kill. True = session alive, reattach it. */
	undoClose(sessionId: string): Promise<boolean>
}

/**
 * Terminal buffer snapshots (app/src/buffers.ts): dtach preserves the process,
 * not the screen, so restored tabs replay a serialized xterm buffer before the
 * live pty stream attaches. Renderer serializes; main owns the file IO.
 */
export interface BuffersApi {
	/** Stored snapshot for a session being reattached, or null. */
	read(sessionId: string): Promise<string | null>
	/** Persist a serialized snapshot (fire-and-forget; main validates + caps). */
	save(sessionId: string, data: string): void
	/** Transfer-only acknowledged snapshot write. */
	saveAndAck(sessionId: string, data: string, transactionId: string): Promise<boolean>
	/** Main asks the renderer to serialize + save every session-backed tab NOW
	 *  (quit/window-close path, before the pty clients detach). */
	onFlush(listener: () => void): () => void
	/** Renderer signals the requested flush is complete. */
	flushed(): void
}

export interface ConfigApi {
	getDaemonUrl(): string
}

/** Main-owned, global ordinary-terminal launch preference. */
export interface TerminalPreferencesSnapshot {
	defaultCwd: string | null
	effectiveCwd: string
	usingFallback: boolean
	revision: number
	optionAsMeta: boolean
	shortcuts: Record<ShortcutAction, ShortcutChord[]>
}

export interface TerminalPreferencesUpdate {
	revision: number
	defaultCwd?: string | null
	optionAsMeta?: boolean
	shortcuts?: Record<ShortcutAction, ShortcutChord[]>
}

export interface TerminalPreferencesApi {
	get(): Promise<TerminalPreferencesSnapshot>
	update(update: TerminalPreferencesUpdate): Promise<TerminalPreferencesSnapshot>
	resetShortcuts(revision: number): Promise<TerminalPreferencesSnapshot>
	/** Opens the OS folder picker. Null means the user cancelled. */
	chooseDefaultCwd(): Promise<TerminalPreferencesSnapshot | null>
	resetDefaultCwd(): Promise<TerminalPreferencesSnapshot>
	onChanged(listener: (snapshot: TerminalPreferencesSnapshot) => void): () => void
	/** Captures one valid Primary shortcut in main without exposing raw input. */
	recordShortcut(): Promise<ShortcutChord | null>
	cancelShortcutRecorder(): void
}

export type PiAgentStatusIntegrationStatus = 'external' | 'not-installed' | 'conflict' | 'unavailable'

export interface PiAgentStatusIntegrationSnapshot {
	status: PiAgentStatusIntegrationStatus
	message: string
}

export interface AgentIntegrationsApi {
	piStatus(): Promise<PiAgentStatusIntegrationSnapshot>
}

export type RemotePairingDeviceState = 'active' | 'expired' | 'revoked'
export interface RemotePairingDevice {
	id: string
	label: string
	createdAt: number
	expiresAt: number
	revokedAt: number | null
	state: RemotePairingDeviceState
}
export type RemotePairingSnapshot =
	| { availability: 'available'; origin: string; devices: RemotePairingDevice[] }
	| { availability: 'unavailable'; message: string }
export interface RemotePairingPresentation {
	code: string
	qrDataUrl: string
	expiresAt: number
	origin: string
}
export type RemotePairingMutationResult =
	| { kind: 'created'; presentation: RemotePairingPresentation }
	| { kind: 'cancelled' | 'revoked' | 'not-found' | 'error'; message?: string }

/** Main-owned Remote operator surface. It never exposes control paths or tokens. */
export interface RemotePairingApi {
	status(): Promise<RemotePairingSnapshot>
	pair(label: string): Promise<RemotePairingMutationResult>
	revoke(deviceId: string): Promise<RemotePairingMutationResult>
}

/** Narrow OS-browser handoff; main accepts only bounded HTTP(S) URLs. */
export interface ExternalApi {
	open(url: string): Promise<boolean>
}

/**
 * Screenshot-harness hook: `--ui-preview=<page>` auto-navigates the sidebar.
 * `new-item` opens the pushed capture composer without mutating daemon state.
 * `background` parks one running + one exited session and opens the popover;
 * `background-strip` parks them but keeps the popover closed (strip + badge shot).
 * `background-park` parks the ACTIVE tab (after any --term-cmd output landed) so
 * a relaunch can verify parked snapshot restore; `background-open` opens the
 * first parked holder while keeping it backgrounded; `background-restore` moves
 * the first startup-parked session back to a tab; `background-drag` holds a real
 * Background-origin terminal drag over trailing header whitespace with its exact
 * slot ghost; `background-grouped-tab-drag` projects one parked group member into
 * an existing strip group; `background-group-drag` drags the whole named group.
 * `rename-edit` opens the inline tab-rename editor on the active tab (input
 * styling + select-all shot); `rename` commits the fixed pin "deploy watch" on
 * the active tab through the same commit path (relaunch verifies pin restore).
 * `tab-drag` holds a three-tab pointer drag over slot 0 for visual QA;
 * `running-tab` shows active progress and `attention-tab` an unseen completion.
 */
export type UiPreview =
	| 'list'
	| 'project-list'
	| 'queue-list'
	| 'planned-list'
	| 'new-item'
	| 'detail'
	| 'queue-detail'
	| 'planned-detail'
	| 'archive-detail'
	| 'task'
	| 'settings'
	| 'appearance'
	| 'background'
	| 'background-strip'
	| 'background-park'
	| 'background-open'
	| 'background-restore'
	| 'background-drag'
	| 'background-grouped-tab-drag'
	| 'background-group-drag'
	| 'rename'
	| 'rename-edit'
	| 'tab-drag'
	| 'running-tab'
	| 'attention-tab'

/** Shell-menu terminal accelerators fire in main; renderer subscribes here. */
export interface TabsApi {
	onNew(listener: () => void): () => void
	onClose(listener: () => void): () => void
	/** Move the active tab to the background (⌘⇧B). */
	onBackground(listener: () => void): () => void
	/** Shell-menu foreground terminal cycling (⌘⌥←). */
	onPrevious(listener: () => void): () => void
	/** Shell-menu foreground terminal cycling (⌘⌥→). */
	onNext(listener: () => void): () => void
	/** Arm the native frame guard for this tab's second click. */
	guardNativeDoubleClick(): boolean
}

/** A theme file from <userData>/themes/<id>.json (docs/design-system.md §2.8). */
export interface ThemeListEntry {
	id: string
	name: string
	/** CSS custom-property overrides ('--token': value). */
	tokens: Record<string, string>
}

/** Appearance: theme files (main owns the dir) + font-size menu accelerators. */
export interface AppearanceApi {
	/** Presets first (seeded on first call), then custom files alphabetically. */
	listThemes(): Promise<ThemeListEntry[]>
	/** View menu Bigger/Smaller/Reset text (cmd+= / cmd+- / cmd+0): +1 / -1 / 0. */
	onFontStep(listener: (step: number) => void): () => void
	/** Settings → Appearance UI scale, relayed by main to Document Review and the file viewer (§9 ruling 108). */
	setUiScale(scale: number): void
}

/** helm://item/<id> and helm://topic/… deep links (main's open-url handler) land here. */
export interface NavApi {
	onOpenItem(listener: (itemId: string) => void): () => void
	/**
	 * helm://topic/<ref>[/q/<n>] links main received (open-url): the raw URL, which the renderer parses again
	 * (src/topics/topic-links.ts) before it opens the topic. Absent from an older preload.
	 */
	onOpenTopic?(listener: (url: string) => void): () => void
	/** Back/forward from main: native three-finger swipe, Go menu (cmd+[ / cmd+]),
	 *  and app-command mouse buttons all normalize to one channel. */
	onGo(listener: (direction: 'back' | 'forward') => void): () => void
}

/**
 * Agent dock IPC channels (reserved; main/preload implement them).
 * - snapshot: main → renderer push of the full `AgentDockSnapshot` while shown: on content change, a 10 s freshness refresh, and right after setVisible(true).
 * - setVisible: renderer → main `send`; main polls the dock sources fast only while some window shows the dock.
 * - ack: renderer → main `invoke(itemId)`; resolves true when the item was acked (turns, orphaned and unconfirmed items only).
 * - act: renderer → main `invoke(AgentDockActRequest)`; main validates it, re-reads the session's source (CAS) and answers the
 *   dialog / sends the reply. Resolves with the outcome; the receipt also arrives in the next snapshot.
 * - prompt: renderer → main `invoke(AgentDockPromptRequest)`; a reply from the agent detail to an agent with no open
 *   item, behind the same CAS as a turn reply; its receipt arrives on the session (`DockSession.reply`).
 * - message: renderer → main `invoke(sessionKey)`; the agent's last assistant message, read live through its source.
 * - reveal: renderer → main `invoke(sessionKey)`; "Show in Okena": main re-reads Okena's layout, focuses the agent's
 *   pane (`focus_terminal`) and raises the Okena app. Okena panes only (the window shows Helm terminals itself).
 * - setNotify: renderer → main `send(boolean)`; Settings → Appearance "Notify when Helm is in the background"
 *   (agent-dock/notifier.ts; main's default is on until the renderer reports).
 * - openItem: main → renderer push `(itemId | null, profileToken)` after Jakub clicked a dock notification: open the
 *   pane on that item, else on the next one waiting.
 * Renderer → main messages carry the session profile token last, like the other preload channels.
 */
/** Signals column IPC (main: app/src/signals-main.ts). Renderer never touches the daemon or Okena directly. */
export const SIGNALS_IPC = {
	/** main → renderer push of the latest SignalsBridgeState. */
	snapshot: 'signals:snapshot',
	/** invoke → current SignalsBridgeState (and starts pushes for this window). */
	subscribe: 'signals:subscribe',
	/** send(visible): the Signals column is (not) on screen; main polls the daemon only while some window shows it. */
	setVisible: 'signals:set-visible',
	update: 'signals:update',
	routed: 'signals:routed',
	open: 'signals:open',
	okenaProjects: 'signals:okena-projects',
	newAgent: 'signals:new-agent',
	/** invoke → the filtered mail log (heads only). */
	filtered: 'signals:filtered',
	/** invoke(id) → show that filtered mail's sender again (unmute it, or add it to the include list). */
	include: 'signals:include',
	/** invoke(id) → never show that mail thread's sender (exclude list); its open threads close. */
	mute: 'signals:mute',
	/** invoke(id, {text}) → saves Jakub's answer on an agent ask (`POST /api/signals/:id/reply`). */
	reply: 'signals:reply',
	/** invoke(id, {text}) → posts Jakub's reply to a Slack thread and closes it (`/:id/slack-reply`). */
	slackReply: 'signals:slack-reply',
	/** invoke(id) → never show that Slack thread's sender; its open threads close (`/:id/slack-mute`). */
	slackMute: 'signals:slack-mute',
	/** invoke(id) → show a filtered Slack sender again (`/filtered/:id/slack-include`). */
	slackInclude: 'signals:slack-include',
	/**
	 * invoke(id, index, url) → opens link `index` of agent ask `id`, as main re-reads it from the daemon,
	 * only while it still equals `url` (the link the renderer showed; else 409 `The links changed`).
	 */
	openLink: 'signals:open-link',
	/**
	 * invoke(id, url) → opens a URL written in agent ask/answer `id`'s title or body, as main re-reads
	 * it from the daemon, only while that text still makes `url` a link (else 409).
	 */
	openTextLink: 'signals:open-text-link',
} as const

/** What main pushes: the daemon snapshot, or null with why it is unavailable. */
/** Topics column (app/src/topics-main.ts): read while the column is on screen; Jakub answers questions. */
export const TOPICS_IPC = {
	/** main → renderer push of the latest TopicsBridgeState. */
	snapshot: 'topics:snapshot',
	/** invoke → current TopicsBridgeState. */
	subscribe: 'topics:subscribe',
	/** send(visible): the Topics column is (not) on screen; main reads the daemon only while some window shows it. */
	setVisible: 'topics:set-visible',
	/** invoke(slug) → one topic with questions, decisions, links and history. */
	detail: 'topics:detail',
	/** invoke(slug, questionId, text) → Jakub's answer (closes its Signals ask). */
	answer: 'topics:answer',
	/** invoke(url) → opens a pull request link of a topic in the browser. */
	open: 'topics:open',
	/** invoke(slug, status, from) → closes, pauses or reopens the topic as Jakub (409 when it moved). */
	setStatus: 'topics:set-status',
	/** invoke(slug, until, from) → snoozes the topic as Jakub (paused until `until`; null = no date). */
	snooze: 'topics:snooze',
	/**
	 * invoke(slug, text, as) → Jakub's own entry on the topic: `note` = a history note (live event
	 * `topic.note`), `decision` = a decision (`topic.decision`). The dispatcher wakes on both.
	 */
	write: 'topics:write',
	/**
	 * invoke(slug) → asks the dispatcher agent for a brief on the topic: one request typed into its terminal
	 * through the agent dock (topic-brief.ts). A second click within 30 s answers with the first request.
	 */
	brief: 'topics:brief',
	/** invoke(query) → topics found by id, a question's number or words (GET /api/topics/find). */
	find: 'topics:find',
	/**
	 * invoke(slug, visualId) → an image visual's bytes, read by main from the daemon (bounded, type checked);
	 * the renderer shows them through a `blob:` URL (docs/plans/topics/visuals.md §6).
	 */
	visualImage: 'topics:visual-image',
	/** invoke(slug, visualId, hidden) → hides (or shows again) a visual as Jakub. */
	visualHidden: 'topics:visual-hidden',
	/** main → renderer push: Escape was pressed inside an embedded live page (the page takes the keys back). */
	embedEscape: 'topics:embed-escape',
} as const

/**
 * The partition every embedded live page (`<webview>`) of a topic runs in: in-memory, never `persist:`.
 * Main refuses a webview with any other partition (app/src/topic-embed.ts).
 */
export const TOPIC_EMBED_PARTITION = 'topic-embed'

/** An image visual's bytes as main read them from the daemon. */
export interface TopicVisualBytes {
	type: import('./shared-helm').TopicImageType
	bytes: Uint8Array
}

/** Whether the Topics column offers "Brief me" (topic-brief.ts `dispatcherView`). */
export interface TopicsDispatcherView {
	/** A dispatcher terminal is set and the agent dock lists a Claude session there. */
	ready: boolean
	/** The dispatcher's name as the dock shows it, or the label it was registered with. */
	name: string | null
	/** Why the action is off; when ready, a note (it is working: the request waits). Null: nothing to say. */
	why: string | null
}

/** What happened to a brief request. */
export type TopicBriefResult =
	| { ok: true; delivery: 'typed' | 'queued'; agent: string }
	| { ok: false; error: string; uncertain?: boolean }

/** How Jakub's entry from the topic page is recorded (limits and checks: src/topics/write-rules.ts). */
export type TopicWriteAs = import('../../src/topics/write-rules').TopicWriteKind

/** What the daemon recorded for Jakub's entry: the history note, or the decision. */
export type TopicWriteResult =
	| { as: 'note'; event: import('./shared-helm').TopicEvent }
	| { as: 'decision'; decision: import('./shared-helm').TopicDecision }

export interface TopicsBridgeState {
	snapshot: import('./shared-helm').TopicsSnapshot | null
	/** Daemon unreachable / error text; null when the snapshot is fresh. */
	error: string | null
	/** ms since epoch of the last successful read. */
	at: number | null
	/** The brief action's dispatcher (absent from an older main: the action is not offered). */
	dispatcher?: TopicsDispatcherView
}

export interface TopicsApi {
	onSnapshot(listener: (state: TopicsBridgeState) => void): () => void
	subscribe(): Promise<TopicsBridgeState>
	setVisible(visible: boolean): void
	detail(slug: string): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicDetail>>
	answer(
		slug: string,
		questionId: number,
		text: string,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicQuestion>>
	/** Opens a GitHub pull request URL (main checks it is one). */
	open(url: string): Promise<import('./shared-helm').HelmResult<true>>
	/**
	 * Closes, pauses or reopens a topic as Jakub; `from` = the status shown (refused when it moved). `dropOpen`:
	 * closing also drops these open questions (refused when another one is open).
	 */
	setStatus(
		slug: string,
		status: import('./shared-helm').TopicStatus,
		from: import('./shared-helm').TopicStatus,
		dropOpen?: number[],
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicDetail>>
	/** Snoozes a topic as Jakub: paused until `until` (ISO; null = paused with no date). */
	snooze(
		slug: string,
		until: string | null,
		from: import('./shared-helm').TopicStatus,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicDetail>>
	/** Jakub writes what should happen: a history note, or a decision. */
	write(slug: string, text: string, as: TopicWriteAs): Promise<import('./shared-helm').HelmResult<TopicWriteResult>>
	/** Asks the dispatcher for a brief on the topic (typed into its terminal). */
	brief(slug: string): Promise<TopicBriefResult>
	/** Finds topics by id (HELM·7), a question's number (Q187) or words; best first. */
	find(query: string): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicFindResult>>
	/** An image visual's bytes (main reads them from the daemon). */
	visualImage(slug: string, visualId: number): Promise<import('./shared-helm').HelmResult<TopicVisualBytes>>
	/** Hides (or shows again) a visual as Jakub. */
	setVisualHidden(
		slug: string,
		visualId: number,
		hidden: boolean,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').TopicVisual>>
	/** Escape pressed inside an embedded live page. */
	onEmbedEscape(listener: () => void): () => void
}

export interface SignalsBridgeState {
	snapshot: import('./shared-helm').SignalsSnapshot | null
	/** Daemon unreachable / protocol mismatch / error text; null when snapshot is fresh. */
	error: string | null
	/** ms since epoch of the last successful read. */
	at: number | null
}

/** An Okena parent project `n` can start a worktree in. */
export interface SignalOkenaProject {
	/** Okena project id (passed back verbatim to newAgent). */
	id: string
	name: string
	/** `owner/repo` from the checkout's origin remote, when it could be read. */
	repo: string | null
}

export interface SignalOkenaProjects {
	projects: SignalOkenaProject[]
	/** Project id whose origin matches the requested repo exactly once; null = Jakub picks. */
	suggested: string | null
}

/** `n`: new worktree in an Okena project, then Claude with the prompt. */
export interface SignalNewAgentRequest {
	signalId: number
	projectId: string
	/** New or existing branch name (validated by main as a git ref name). */
	branch: string
	/** Only `claude` is supported in slice 1 (Okena's `claude start`). */
	agent: 'claude'
	prompt: string
}

export interface SignalNewAgentResult {
	terminalId: string
	sessionId: string | null
	/** Display name for the routed receipt (terminal/branch). */
	agentName: string
}

export interface SignalsApi {
	/** Push pattern; returns unsubscribe. */
	onSnapshot(listener: (state: SignalsBridgeState) => void): () => void
	subscribe(): Promise<SignalsBridgeState>
	setVisible(visible: boolean): void
	update(
		id: number,
		patch: import('./shared-helm').SignalUpdate,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalThread>>
	routed(
		id: number,
		body: import('./shared-helm').SignalRouted,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalThread>>
	/** Opens a thread's source: https://github.com/… in the browser or message:// in Mail. */
	open(url: string): Promise<import('./shared-helm').HelmResult<true>>
	okenaProjects(repo: string | null): Promise<import('./shared-helm').HelmResult<SignalOkenaProjects>>
	newAgent(request: SignalNewAgentRequest): Promise<import('./shared-helm').HelmResult<SignalNewAgentResult>>
	/** Mail the rules kept out of Needs you (last 7 days, heads only). */
	filtered(): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalFilteredPage>>
	/** Always show this filtered mail's sender (`signals.mail.includeSenders`, from the next poll). */
	include(id: number): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalIncludeResult>>
	/** Never show this mail thread's sender (`signals.mail.excludeSenders`); its open threads close now. */
	mute?(id: number): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalMuteResult>>
	/** Saves Jakub's answer on an agent ask (delivery to the agent is the dock's prompt path, separately). */
	reply(
		id: number,
		body: import('./shared-helm').SignalReply,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalThread>>
	/** Posts Jakub's reply to a Slack thread/DM and closes it (`/:id/slack-reply`, Helm only). */
	slackReply(
		id: number,
		body: { text: string },
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalThread>>
	/** Never show that Slack thread's sender (`x`); its open threads close. */
	slackMute?(id: number): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalSlackMuteResult>>
	/** Show a filtered Slack sender again (`i`). */
	slackInclude?(
		id: number,
	): Promise<import('./shared-helm').HelmResult<import('./shared-helm').SignalSlackIncludeResult>>
	/**
	 * Opens link `index` of agent ask `id`; main re-reads the thread and opens only its stored http(s)
	 * link, and only when it is still `url` (the one shown), else 409 `The links changed; look at the ask again.`
	 */
	openLink(id: number, index: number, url: string): Promise<import('./shared-helm').HelmResult<true>>
	/**
	 * Opens `url`, a URL written in agent thread `id`'s title or body; main re-reads the thread and
	 * opens it only while that text still makes it a link (`signalTextLinks`), else 409.
	 */
	openTextLink?(id: number, url: string): Promise<import('./shared-helm').HelmResult<true>>
}

export const AGENT_DOCK_IPC = {
	snapshot: 'agent-dock:snapshot',
	setVisible: 'agent-dock:set-visible',
	ack: 'agent-dock:ack',
	act: 'agent-dock:act',
	prompt: 'agent-dock:prompt',
	message: 'agent-dock:message',
	reveal: 'agent-dock:reveal',
	setNotify: 'agent-dock:set-notify',
	openItem: 'agent-dock:open-item',
} as const

/** Agent dock (Okena + Helm-terminal Claude sessions): read the queue, ack, and answer from the pane. No control socket yet. */
export interface AgentDockApi {
	/** Push pattern like NavApi; returns unsubscribe. */
	onSnapshot(listener: (snapshot: AgentDockSnapshot) => void): () => void
	setVisible(visible: boolean): void
	/** Jakub acknowledged an item (marks a turn's assistant message seen). Open asks are refused. */
	ack(itemId: number): Promise<boolean>
	/** Jakub answered from the dock. Never rejects for a refusal: the outcome says what happened. */
	act(request: AgentDockActRequest): Promise<AgentDockActResult>
	/** Jakub replied from the agent detail (the agent owes him nothing). Never rejects for a refusal. */
	prompt(request: AgentDockPromptRequest): Promise<AgentDockActResult>
	/** The agent's full last message, read live through its source (memory only). */
	lastMessage(session: string): Promise<AgentDockMessageResult>
	/** Show an Okena agent's terminal: focus its pane in Okena and raise the app. Never rejects for a refusal. */
	reveal(session: string): Promise<AgentDockRevealResult>
	/** Settings → Appearance: notify when Helm is in the background (main shows the notifications). */
	setNotify(enabled: boolean): void
	/** Main: Jakub clicked a dock notification; open the pane on this item (null: nothing to open). Returns unsubscribe. */
	onOpenItem(listener: (itemId: number | null) => void): () => void
}

export interface RunContextWindowApi {
	open(itemId: string): Promise<void>
}

/** Restricted preload surface for the dedicated editor window. */
export interface RunContextEditorApi {
	/** Narrow keyboard surface for this editor only; never a raw preference document. */
	platform: NodeJS.Platform
	/** Captured before first editor input; projected updates arrive via subscription. */
	saveBindings: ShortcutChord[]
	onSaveBindingsChanged(listener: (bindings: ShortcutChord[]) => void): () => void
	load(): Promise<HelmResult<RunContextLoad>>
	save(revision: number, document: RunContextDraft): Promise<HelmResult<RunContextSave>>
	reset(revision: number): Promise<HelmResult<RunContextReset>>
	setDirty(dirty: boolean): void
	close(discard: boolean): void
	cancelClose(): void
	onCloseRequested(listener: () => void): () => void
}

export interface HelmApi {
	pty: PtyApi
	sessions: SessionsApi
	/** Cross-profile terminal-transfer discovery and controller-backed move. */
	terminalTransfer: TerminalTransferApi
	/** Read-only terminal host routing/health (optional: story fixtures omit it). */
	terminalHost?: TerminalHostApi
	/** Buffer snapshot IO (restore-before-attach; main owns the files). */
	buffers: BuffersApi
	config: ConfigApi
	/** Global starting folder for newly-created ordinary terminals. */
	terminalPreferences: TerminalPreferencesApi
	/** Explicitly managed coding-agent integrations; never installed silently. */
	agentIntegrations: AgentIntegrationsApi
	/** Native Remote device pairing/revocation projection, never generic control access. */
	remotePairing: RemotePairingApi
	/** Open a safe web URL in the host's default browser. */
	external: ExternalApi
	/** Theme files + font-size accelerators (docs/design-system.md §2.8). */
	appearance: AppearanceApi
	tabs: TabsApi
	/** Deep-link navigation pushed from main (helm:// protocol). */
	nav: NavApi
	/** Agent dock. Preload always exposes it; main may never push a snapshot. */
	agentDock: AgentDockApi
	/** Daemon data bridge: main-process poller + HTTP command proxy (src/helm-bridge.ts). */
	daemon: DaemonApi
	/** Signals column: threads from the daemon, open/route actions (app/src/signals-main.ts). */
	signals: SignalsApi
	/** Topics column: long-running work, its state, questions and history (app/src/topics-main.ts). */
	topics: TopicsApi
	/** Profile management and coordinated app/daemon switching. */
	profiles: ProfilesApi
	/** Opens/focuses the full-size external editor for one Item. */
	runContext: RunContextWindowApi
	/** Native, profile-fenced repository document review; no renderer path authority. */
	documentReview: {
		open(itemId?: string, artifactName?: string): Promise<import('./document-review/types').ReviewResult<boolean>>
	}
	/** Host OS, for platform-specific keybindings/layout ('darwin' on macOS). */
	platform: NodeJS.Platform
	/** Set only on `--ui-preview=…` screenshot runs; null in normal use. */
	uiPreview: UiPreview | null
	/** Set only on `--ui-theme=<presetId>` screenshot runs; null in normal use. */
	uiTheme: string | null
	/** Screenshot-harness only: `--term-cmd=<base64>` — decoded command typed
	 *  into the first tab's shell after startup (verifies output/restore paths). */
	termCmd: string | null
	/** Screenshot-harness only: `--term-scroll=<top|middle>` — scroll the active
	 *  terminal before capture (verifies scrollbar extremes/mid-travel). */
	termScroll: 'top' | 'middle' | null
	/** Test override (`HELM_TITLE_STICKY_MS`, like `HELM_CLOSE_GRACE_MS`) for the
	 *  restored-title stickiness window; null = TITLE_STICKY_WINDOW_MS default. */
	titleStickyMs: number | null
}
