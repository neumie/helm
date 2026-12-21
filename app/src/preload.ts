import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type {
	AgentDockActRequest,
	AgentDockActResult,
	AgentDockMessageResult,
	AgentDockPromptRequest,
	AgentDockRevealResult,
	AgentDockSnapshot,
} from './agent-dock/model'
import type {
	AGENT_DOCK_IPC,
	AgentDockApi,
	AgentIntegrationsApi,
	ExternalTerminalOpen,
	GraceClose,
	HelmApi,
	PtyExitDetail,
	PtyForeground,
	PtySpawnResult,
	RestoredSession,
	SIGNALS_IPC,
	ScheduledTerminalOpen,
	SignalNewAgentRequest,
	SignalNewAgentResult,
	SignalOkenaProjects,
	SignalsApi,
	SignalsBridgeState,
	TOPICS_IPC,
	TabGroup,
	TabGroupActionAuthorization,
	TerminalHostApi,
	TerminalHostStatus,
	TerminalPlacementCommitResult,
	TerminalPreferencesSnapshot,
	TerminalTransferEvent,
	TerminalTransferMoveResult,
	TerminalTransferPreflight,
	ThemeListEntry,
	TopicBriefResult,
	TopicVisualBytes,
	TopicWriteAs,
	TopicWriteResult,
	TopicsApi,
	TopicsBridgeState,
	UiPreview,
} from './shared'
import type {
	DaemonApi,
	HelmResult,
	HelmSnapshot,
	ProfilesApi,
	SignalFilteredPage,
	SignalIncludeResult,
	SignalMuteResult,
	SignalReply,
	SignalRouted,
	SignalSlackIncludeResult,
	SignalSlackMuteResult,
	SignalThread,
	SignalUpdate,
	TopicDetail,
	TopicFindResult,
	TopicQuestion,
	TopicStatus,
	TopicVisual,
} from './shared-helm'

// Captured synchronously at preload time so the renderer gets the URL without an async hop.
const { daemonUrl, sessionProfileToken } = ipcRenderer.sendSync('config:get') as {
	daemonUrl: string
	sessionProfileToken: string
}

// --ui-preview=<...> arrives via webPreferences.additionalArguments; keep this
// allowlist aligned with UiPreview so every deterministic app/terminal state is capturable.
const uiPreviewArg = process.argv.find(arg => arg.startsWith('--ui-preview='))?.slice('--ui-preview='.length)
const UI_PREVIEWS: readonly UiPreview[] = [
	'list',
	'project-list',
	'queue-list',
	'planned-list',
	'new-item',
	'detail',
	'queue-detail',
	'planned-detail',
	'archive-detail',
	'task',
	'settings',
	'appearance',
	'background',
	'background-strip',
	'background-park',
	'background-open',
	'background-restore',
	'background-drag',
	'background-grouped-tab-drag',
	'background-group-drag',
	'rename',
	'rename-edit',
	'tab-drag',
	'running-tab',
	'attention-tab',
]
const uiPreview: UiPreview | null = UI_PREVIEWS.find(page => page === uiPreviewArg) ?? null

// --ui-theme=<presetId>: screenshot runs verify a theme preset visually.
const uiTheme = process.argv.find(arg => arg.startsWith('--ui-theme='))?.slice('--ui-theme='.length) ?? null

// --term-cmd=<base64>: screenshot runs type a command into the first tab's
// shell (base64 so shell metacharacters/spaces survive the argv hop).
function decodeTermCmd(): string | null {
	const raw = process.argv.find(arg => arg.startsWith('--term-cmd='))?.slice('--term-cmd='.length)
	if (!raw) return null
	try {
		return Buffer.from(raw, 'base64').toString('utf8')
	} catch {
		return null
	}
}
const termCmd = decodeTermCmd()

// --term-scroll=<top|middle>: screenshot runs verify scrollbar travel extremes.
const termScrollArg = process.argv.find(arg => arg.startsWith('--term-scroll='))?.slice('--term-scroll='.length)
const termScroll = termScrollArg === 'top' || termScrollArg === 'middle' ? termScrollArg : null

// HELM_TITLE_STICKY_MS: test override for the restored-title stickiness window
// (same convention as HELM_CLOSE_GRACE_MS in sessions.ts).
const titleStickyEnv = Number(process.env.HELM_TITLE_STICKY_MS)
const titleStickyMs = Number.isFinite(titleStickyEnv) && titleStickyEnv > 0 ? titleStickyEnv : null

// Literal channel names: this sandboxed preload may only require `electron`.
// Typed against the shared constant, so a renamed channel fails typecheck.
const AGENT_DOCK_CHANNELS: typeof AGENT_DOCK_IPC = {
	snapshot: 'agent-dock:snapshot',
	setVisible: 'agent-dock:set-visible',
	ack: 'agent-dock:ack',
	act: 'agent-dock:act',
	prompt: 'agent-dock:prompt',
	message: 'agent-dock:message',
	reveal: 'agent-dock:reveal',
	setNotify: 'agent-dock:set-notify',
	openItem: 'agent-dock:open-item',
}
const TOPICS_CHANNELS: typeof TOPICS_IPC = {
	snapshot: 'topics:snapshot',
	subscribe: 'topics:subscribe',
	setVisible: 'topics:set-visible',
	detail: 'topics:detail',
	answer: 'topics:answer',
	open: 'topics:open',
	setStatus: 'topics:set-status',
	snooze: 'topics:snooze',
	write: 'topics:write',
	brief: 'topics:brief',
	find: 'topics:find',
	visualImage: 'topics:visual-image',
	visualHidden: 'topics:visual-hidden',
	embedEscape: 'topics:embed-escape',
}
const SIGNALS_CHANNELS: typeof SIGNALS_IPC = {
	snapshot: 'signals:snapshot',
	subscribe: 'signals:subscribe',
	setVisible: 'signals:set-visible',
	update: 'signals:update',
	routed: 'signals:routed',
	open: 'signals:open',
	okenaProjects: 'signals:okena-projects',
	newAgent: 'signals:new-agent',
	filtered: 'signals:filtered',
	include: 'signals:include',
	mute: 'signals:mute',
	reply: 'signals:reply',
	slackReply: 'signals:slack-reply',
	slackMute: 'signals:slack-mute',
	slackInclude: 'signals:slack-include',
	openLink: 'signals:open-link',
	openTextLink: 'signals:open-text-link',
}

function subscribe<Args extends unknown[]>(channel: string, listener: (...args: Args) => void): () => void {
	const handler = (_event: IpcRendererEvent, ...args: unknown[]) => listener(...(args as Args))
	ipcRenderer.on(channel, handler)
	return () => ipcRenderer.removeListener(channel, handler)
}

// All daemon command channels resolve with the daemon's { data } | { error }
// envelope (the bridge never rejects), so the cast is one shared seam.
function invokeHelm<T>(channel: string, ...args: unknown[]): Promise<HelmResult<T>> {
	return ipcRenderer.invoke(channel, ...args, sessionProfileToken) as Promise<HelmResult<T>>
}

const api: HelmApi = {
	pty: {
		spawn: (cols, rows, sessionId) =>
			ipcRenderer.invoke('pty:spawn', {
				cols,
				rows,
				sessionId,
				profileToken: sessionProfileToken,
			}) as Promise<PtySpawnResult>,
		write: (id, data, binary) => ipcRenderer.send('pty:write', id, data, sessionProfileToken, binary),
		resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows, sessionProfileToken),
		foreground: id => ipcRenderer.invoke('pty:foreground', id, sessionProfileToken) as Promise<PtyForeground>,
		kill: id => ipcRenderer.send('pty:kill', id, sessionProfileToken),
		onData: listener =>
			subscribe<[number, string, string]>('pty:data', (id, data, profileToken) => {
				if (profileToken === sessionProfileToken) listener(id, data)
			}),
		onExit: listener =>
			subscribe<[number, number, string, PtyExitDetail?]>('pty:exit', (id, exitCode, profileToken, detail) => {
				if (profileToken !== sessionProfileToken) return
				if (detail?.attachFailed === true) listener(id, exitCode, { attachFailed: true })
				else listener(id, exitCode)
			}),
	},
	sessions: {
		list: () => ipcRenderer.invoke('sessions:list', sessionProfileToken) as Promise<RestoredSession[]>,
		placementCommit: command =>
			ipcRenderer.invoke(
				'sessions:placement:commit',
				command,
				sessionProfileToken,
			) as Promise<TerminalPlacementCommitResult | null>,
		onScheduledOpen: listener =>
			subscribe<[ScheduledTerminalOpen, string]>('scheduled-adoption:open', (terminal, profileToken) => {
				if (profileToken !== sessionProfileToken) return
				void Promise.resolve(listener(terminal))
					.then(opened =>
						ipcRenderer.invoke(
							'scheduled-adoption:opened',
							terminal.ptyId,
							terminal.sessionId,
							profileToken,
							opened === true,
						),
					)
					.catch(() => undefined)
			}),
		onExternalOpen: listener =>
			subscribe<[ExternalTerminalOpen, string]>('terminal-open:open', (terminal, profileToken) => {
				if (profileToken === sessionProfileToken) listener(terminal)
			}),
		groups: {
			list: () => ipcRenderer.invoke('tab-groups:list', sessionProfileToken) as Promise<TabGroup[]>,
			create: (name, sessionIds) =>
				ipcRenderer.invoke('tab-groups:create', name, sessionIds, sessionProfileToken) as Promise<TabGroup | null>,
			rename: (groupId, name) =>
				ipcRenderer.invoke('tab-groups:rename', groupId, name, sessionProfileToken) as Promise<TabGroup | null>,
			setColor: (groupId, color) =>
				ipcRenderer.invoke('tab-groups:set-color', groupId, color, sessionProfileToken) as Promise<TabGroup | null>,
			delete: groupId => ipcRenderer.invoke('tab-groups:delete', groupId, sessionProfileToken) as Promise<boolean>,
			setMembership: (sessionId, groupId) =>
				ipcRenderer.invoke('tab-groups:set-membership', sessionId, groupId, sessionProfileToken) as Promise<boolean>,
			setCollapsed: (groupId, surface, collapsed) =>
				ipcRenderer.invoke(
					'tab-groups:set-collapsed',
					groupId,
					surface,
					collapsed,
					sessionProfileToken,
				) as Promise<boolean>,
			move: (groupId, parked) =>
				ipcRenderer.invoke('tab-groups:move', groupId, parked, sessionProfileToken) as Promise<string[] | null>,
			intent: intent =>
				ipcRenderer.invoke(
					'tab-groups:intent',
					intent,
					sessionProfileToken,
				) as Promise<TabGroupActionAuthorization | null>,
		},
		setTitle: (sessionId, title) => ipcRenderer.send('session:title', sessionId, title, sessionProfileToken),
		setCustomName: (sessionId, name) =>
			ipcRenderer.send('session:set-custom-name', sessionId, name, sessionProfileToken),
		setActivity: (sessionId, activity) =>
			ipcRenderer.send('session:set-activity', sessionId, activity, sessionProfileToken),
		closeWithGrace: ptyId =>
			ipcRenderer.invoke('session:close-with-grace', ptyId, sessionProfileToken) as Promise<GraceClose | null | false>,
		undoClose: sessionId =>
			ipcRenderer.invoke('session:undo-close', sessionId, sessionProfileToken) as Promise<boolean>,
	},
	terminalTransfer: {
		profileToken: () => sessionProfileToken,
		preflight: sessionId =>
			ipcRenderer.invoke(
				'terminal-transfer:preflight',
				sessionId,
				sessionProfileToken,
			) as Promise<TerminalTransferPreflight>,
		move: (sessionId, destinationProfileId) =>
			ipcRenderer.invoke(
				'terminal-transfer:move',
				sessionId,
				destinationProfileId,
				sessionProfileToken,
			) as Promise<TerminalTransferMoveResult>,
		onEvent: listener =>
			subscribe<[TerminalTransferEvent]>('terminal-transfer:event', event => {
				if (event.profileToken === sessionProfileToken) listener(event)
			}),
		ack: (event, result) =>
			ipcRenderer.invoke('terminal-transfer:ack', event, result, sessionProfileToken) as Promise<boolean>,
	},
	terminalHost: {
		status: () => ipcRenderer.invoke('terminal-host:status', sessionProfileToken) as Promise<TerminalHostStatus | null>,
		retry: () => ipcRenderer.invoke('terminal-host:retry', sessionProfileToken) as Promise<TerminalHostStatus | null>,
		onChange: listener =>
			subscribe<[TerminalHostStatus, string]>('terminal-host:changed', (status, profileToken) => {
				if (profileToken === sessionProfileToken) listener(status)
			}),
	} satisfies TerminalHostApi,
	buffers: {
		read: sessionId => ipcRenderer.invoke('buffer:read', sessionId, sessionProfileToken) as Promise<string | null>,
		save: (sessionId, data) => ipcRenderer.send('buffer:save', sessionId, data, sessionProfileToken),
		saveAndAck: (sessionId, data, transactionId) =>
			ipcRenderer.invoke(
				'buffer:save-and-ack',
				sessionId,
				data,
				sessionProfileToken,
				transactionId,
			) as Promise<boolean>,
		onFlush: listener =>
			subscribe<[string]>('buffers:flush', profileToken => {
				if (profileToken === sessionProfileToken) listener()
			}),
		flushed: () => ipcRenderer.send('buffers:flushed', sessionProfileToken),
	},
	config: {
		getDaemonUrl: () => daemonUrl,
	},
	terminalPreferences: {
		get: () => ipcRenderer.invoke('terminal-preferences:get', sessionProfileToken),
		update: update => ipcRenderer.invoke('terminal-preferences:update', update, sessionProfileToken),
		resetShortcuts: revision =>
			ipcRenderer.invoke('terminal-preferences:reset-shortcuts', revision, sessionProfileToken),
		chooseDefaultCwd: () => ipcRenderer.invoke('terminal-preferences:choose', sessionProfileToken),
		resetDefaultCwd: () => ipcRenderer.invoke('terminal-preferences:reset', sessionProfileToken),
		onChanged: listener =>
			subscribe<[TerminalPreferencesSnapshot, string]>('terminal-preferences:changed', (snapshot, profileToken) => {
				if (profileToken === sessionProfileToken) listener(snapshot)
			}),
		recordShortcut: () => ipcRenderer.invoke('terminal-preferences:record-shortcut', sessionProfileToken),
		cancelShortcutRecorder: () => ipcRenderer.send('terminal-preferences:cancel-recorder', sessionProfileToken),
	},
	agentIntegrations: {
		piStatus: () => ipcRenderer.invoke('agent-integrations:pi-status', sessionProfileToken),
	} satisfies AgentIntegrationsApi,
	remotePairing: {
		status: () => ipcRenderer.invoke('remote-pairing:status', sessionProfileToken),
		pair: label => ipcRenderer.invoke('remote-pairing:pair', label, sessionProfileToken),
		revoke: deviceId => ipcRenderer.invoke('remote-pairing:revoke', deviceId, sessionProfileToken),
	},
	external: {
		open: url => ipcRenderer.invoke('external:open', url, sessionProfileToken) as Promise<boolean>,
	},
	appearance: {
		listThemes: () => ipcRenderer.invoke('themes:list') as Promise<ThemeListEntry[]>,
		onFontStep: listener => subscribe('font:step', listener),
		setUiScale: scale => ipcRenderer.send('appearance:ui-scale', scale),
	},
	daemon: {
		subscribe: () => ipcRenderer.invoke('daemon:subscribe') as Promise<HelmSnapshot>,
		onSnapshot: listener => subscribe('daemon:snapshot', listener),
		item: id => invokeHelm('daemon:item', id),
		itemAction: (id, action, body) => invokeHelm('daemon:itemAction', id, action, body),
		plan: (id, body) => invokeHelm('daemon:plan', id, body),
		openOkena: id => invokeHelm('daemon:openOkena', id),
		retryKnowledgeDelivery: (itemId, deliveryId) => invokeHelm('daemon:retryKnowledgeDelivery', itemId, deliveryId),
		recoverKnowledgeDelivery: itemId => invokeHelm('daemon:recoverKnowledgeDelivery', itemId),
		aiPass: (id, pass) => invokeHelm('daemon:aiPass', id, pass),
		createItem: body => invokeHelm('daemon:createItem', body),
		assignItem: (id, body) => invokeHelm('daemon:assignItem', id, body),
		sourceTask: id => invokeHelm('daemon:sourceTask', id),
		setStatus: (id, status) => invokeHelm('daemon:setStatus', id, status),
		config: () => invokeHelm('daemon:config'),
		updateConfig: body => invokeHelm('daemon:updateConfig', body),
		restartDaemon: () => invokeHelm('daemon:restart'),
		pauseToggle: () => invokeHelm('daemon:pauseToggle'),
		poll: () => invokeHelm('daemon:poll'),
		pollWatch: watching => invokeHelm('daemon:pollWatch', watching),
		listScheduledRuns: profileId => invokeHelm('daemon:scheduled:list', profileId),
		loadScheduledRun: (profileId, id) => invokeHelm('daemon:scheduled:load', profileId, id),
		activeScheduledRuns: profileId => invokeHelm('daemon:scheduled:active', profileId),
		createScheduledRun: (profileId, body) => invokeHelm('daemon:scheduled:create', profileId, body),
		updateScheduledRun: (profileId, id, body) => invokeHelm('daemon:scheduled:update', profileId, id, body),
		scheduledRunAction: (profileId, id, action, revision) =>
			invokeHelm('daemon:scheduled:action', profileId, id, action, revision),
		scheduledRunHistory: (profileId, id, limit) => invokeHelm('daemon:scheduled:history', profileId, id, limit),
		cancelScheduledRun: (profileId, runId, revision) =>
			invokeHelm('daemon:scheduled:cancel-run', profileId, runId, revision),
		openScheduledTerminal: (profileId, runId, revision) =>
			invokeHelm('daemon:scheduled:open-terminal', profileId, runId, revision),
	} satisfies DaemonApi,
	profiles: {
		list: () => invokeHelm('profiles:list'),
		onChanged: listener => subscribe('profiles:changed', listener),
		create: (name, enabledProjects) => invokeHelm('profiles:create', name, enabledProjects),
		update: (id, body) => invokeHelm('profiles:update', id, body),
		archive: id => invokeHelm('profiles:archive', id),
		restore: id => invokeHelm('profiles:restore', id),
		activate: id => invokeHelm('profiles:activate', id),
	} satisfies ProfilesApi,
	runContext: {
		open: itemId => ipcRenderer.invoke('run-context:open', itemId) as Promise<void>,
	},
	documentReview: {
		open: (itemId, name) => ipcRenderer.invoke('document-review:open', sessionProfileToken, itemId, name),
	},
	tabs: {
		onNew: listener => subscribe('tab:new', listener),
		onClose: listener => subscribe('tab:close', listener),
		onBackground: listener => subscribe('tab:background', listener),
		onPrevious: listener => subscribe('tab:previous', listener),
		onNext: listener => subscribe('tab:next', listener),
		guardNativeDoubleClick: () => ipcRenderer.sendSync('window:guard-tab-double-click', sessionProfileToken) as boolean,
	},
	agentDock: {
		onSnapshot: listener =>
			subscribe<[AgentDockSnapshot, string]>(AGENT_DOCK_CHANNELS.snapshot, (snapshot, profileToken) => {
				if (profileToken === sessionProfileToken) listener(snapshot)
			}),
		setVisible: visible => ipcRenderer.send(AGENT_DOCK_CHANNELS.setVisible, visible === true, sessionProfileToken),
		ack: itemId => ipcRenderer.invoke(AGENT_DOCK_CHANNELS.ack, itemId, sessionProfileToken) as Promise<boolean>,
		act: (request: AgentDockActRequest) =>
			ipcRenderer.invoke(AGENT_DOCK_CHANNELS.act, request, sessionProfileToken) as Promise<AgentDockActResult>,
		prompt: (request: AgentDockPromptRequest) =>
			ipcRenderer.invoke(AGENT_DOCK_CHANNELS.prompt, request, sessionProfileToken) as Promise<AgentDockActResult>,
		lastMessage: (session: string) =>
			ipcRenderer.invoke(AGENT_DOCK_CHANNELS.message, session, sessionProfileToken) as Promise<AgentDockMessageResult>,
		reveal: (session: string) =>
			ipcRenderer.invoke(AGENT_DOCK_CHANNELS.reveal, session, sessionProfileToken) as Promise<AgentDockRevealResult>,
		setNotify: enabled => ipcRenderer.send(AGENT_DOCK_CHANNELS.setNotify, enabled === true, sessionProfileToken),
		onOpenItem: listener =>
			subscribe<[unknown, string]>(AGENT_DOCK_CHANNELS.openItem, (itemId, profileToken) => {
				if (profileToken !== sessionProfileToken) return
				if (itemId === null || (typeof itemId === 'number' && Number.isSafeInteger(itemId) && itemId > 0))
					listener(itemId)
			}),
	} satisfies AgentDockApi,
	signals: {
		onSnapshot: listener =>
			subscribe<[SignalsBridgeState, string]>(SIGNALS_CHANNELS.snapshot, (state, profileToken) => {
				if (profileToken === sessionProfileToken) listener(state)
			}),
		subscribe: () => ipcRenderer.invoke(SIGNALS_CHANNELS.subscribe, sessionProfileToken) as Promise<SignalsBridgeState>,
		setVisible: visible => ipcRenderer.send(SIGNALS_CHANNELS.setVisible, visible === true, sessionProfileToken),
		update: (id: number, patch: SignalUpdate) => invokeHelm<SignalThread>(SIGNALS_CHANNELS.update, id, patch),
		routed: (id: number, body: SignalRouted) => invokeHelm<SignalThread>(SIGNALS_CHANNELS.routed, id, body),
		open: (url: string) => invokeHelm<true>(SIGNALS_CHANNELS.open, url),
		okenaProjects: (repo: string | null) => invokeHelm<SignalOkenaProjects>(SIGNALS_CHANNELS.okenaProjects, repo),
		newAgent: (request: SignalNewAgentRequest) => invokeHelm<SignalNewAgentResult>(SIGNALS_CHANNELS.newAgent, request),
		filtered: () => invokeHelm<SignalFilteredPage>(SIGNALS_CHANNELS.filtered),
		include: (id: number) => invokeHelm<SignalIncludeResult>(SIGNALS_CHANNELS.include, id),
		mute: (id: number) => invokeHelm<SignalMuteResult>(SIGNALS_CHANNELS.mute, id),
		reply: (id: number, body: SignalReply) => invokeHelm<SignalThread>(SIGNALS_CHANNELS.reply, id, body),
		slackReply: (id: number, body: { text: string }) => invokeHelm<SignalThread>(SIGNALS_CHANNELS.slackReply, id, body),
		slackMute: (id: number) => invokeHelm<SignalSlackMuteResult>(SIGNALS_CHANNELS.slackMute, id),
		slackInclude: (id: number) => invokeHelm<SignalSlackIncludeResult>(SIGNALS_CHANNELS.slackInclude, id),
		openLink: (id: number, index: number, url: string) => invokeHelm<true>(SIGNALS_CHANNELS.openLink, id, index, url),
		openTextLink: (id: number, url: string) => invokeHelm<true>(SIGNALS_CHANNELS.openTextLink, id, url),
	} satisfies SignalsApi,
	topics: {
		onSnapshot: listener =>
			subscribe<[TopicsBridgeState, string]>(TOPICS_CHANNELS.snapshot, (state, profileToken) => {
				if (profileToken === sessionProfileToken) listener(state)
			}),
		subscribe: () => ipcRenderer.invoke(TOPICS_CHANNELS.subscribe, sessionProfileToken) as Promise<TopicsBridgeState>,
		setVisible: visible => ipcRenderer.send(TOPICS_CHANNELS.setVisible, visible === true, sessionProfileToken),
		detail: (slug: string) => invokeHelm<TopicDetail>(TOPICS_CHANNELS.detail, slug),
		answer: (slug: string, questionId: number, text: string) =>
			invokeHelm<TopicQuestion>(TOPICS_CHANNELS.answer, slug, questionId, text),
		open: (url: string) => invokeHelm<true>(TOPICS_CHANNELS.open, url),
		setStatus: (slug: string, status: TopicStatus, from: TopicStatus, dropOpen?: number[]) =>
			invokeHelm<TopicDetail>(TOPICS_CHANNELS.setStatus, slug, status, from, dropOpen ?? null),
		snooze: (slug: string, until: string | null, from: TopicStatus) =>
			invokeHelm<TopicDetail>(TOPICS_CHANNELS.snooze, slug, until, from),
		write: (slug: string, text: string, as: TopicWriteAs) =>
			invokeHelm<TopicWriteResult>(TOPICS_CHANNELS.write, slug, text, as),
		brief: (slug: string) =>
			ipcRenderer.invoke(TOPICS_CHANNELS.brief, slug, sessionProfileToken) as Promise<TopicBriefResult>,
		find: (query: string) => invokeHelm<TopicFindResult>(TOPICS_CHANNELS.find, query),
		visualImage: (slug: string, visualId: number) =>
			invokeHelm<TopicVisualBytes>(TOPICS_CHANNELS.visualImage, slug, visualId),
		setVisualHidden: (slug: string, visualId: number, hidden: boolean) =>
			invokeHelm<TopicVisual>(TOPICS_CHANNELS.visualHidden, slug, visualId, hidden === true),
		onEmbedEscape: listener =>
			subscribe<[string]>(TOPICS_CHANNELS.embedEscape, profileToken => {
				if (profileToken === sessionProfileToken) listener()
			}),
	} satisfies TopicsApi,
	nav: {
		onOpenItem: listener => subscribe('nav:open-item', listener),
		onOpenTopic: listener =>
			subscribe<[unknown]>('nav:open-topic', url => {
				if (typeof url === 'string') listener(url)
			}),
		onGo: listener =>
			subscribe<[string]>('nav:go', direction => {
				if (direction === 'back' || direction === 'forward') listener(direction)
			}),
	},
	platform: process.platform,
	uiPreview,
	uiTheme,
	termCmd,
	termScroll,
	titleStickyMs,
}

contextBridge.exposeInMainWorld('helm', api)
