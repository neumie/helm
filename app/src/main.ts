import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
	BaseWindow,
	BrowserWindow,
	Menu,
	Notification,
	app,
	dialog,
	ipcMain,
	powerMonitor,
	protocol,
	screen,
	session,
	shell,
} from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import * as pty from 'node-pty'
import { localControlTokenPath, readLocalControlToken } from '../../src/auth/local-control'
import { REVIEW_NAMESPACE_HELD } from '../../src/document-review/control-server'
import { PlanWorkspace } from '../../src/plan/workspace'
import { remoteTerminalEnvironment } from '../../src/remote/terminal-metadata'
import { scheduledSessionId, scheduledSocketPath } from '../../src/scheduled-runs/session-path'
import { terminalHostPaths } from '../../src/terminal-host/protocol'
import { agentSessionEnvFilter, scrubAgentSessionEnv } from '../../src/util/agent-session-env'
import { createAgentDockMain } from './agent-dock-main'
import { agentDockNotifyOptions } from './agent-dock-notify-main'
import { APP_NAME, macApplicationMenu } from './app-menu'
import { BufferStore } from './buffers'
import { claudeUserSettingsPath } from './claude-remote/user-hooks'
import { WINDOW_BACKGROUNDS } from './design-tokens.generated'
import { createReviewControl } from './document-review/control'
import { helmPrivatePaths, plistWorkingDirectory } from './document-review/viewer-file'
import type { HelmPrivatePaths } from './document-review/viewer-file'
import { VIEWER_SCHEME, VIEWER_SCHEME_PRIVILEGES } from './document-review/viewer-protocol'
import { createViewerSessionFactory } from './document-review/viewer-session'
import { DocumentReviewWindows } from './document-review/window'
import { parseExternalHttpUrl } from './external-url'
import { HelmBridge } from './helm-bridge'
import { guardNativeTabDoubleClick, installNativeWindowZoomGuard } from './native-window-zoom'
import { PiAgentStatusIntegration } from './pi-agent-status-integration'
import { ProfileSwitchCoordinator } from './profile-switch'
import { parseProfileSwitchAttestationLaunch } from './profile-switch-attestation'
import { reloadOrCreateProfileWindow } from './profile-window-load'
import { AppProfileStore } from './profiles'
import { parseHelmDestination, parseHelmTopicDestination } from './protocol'
import type { HelmItemDestination } from './protocol'
import { encodePtyInput } from './pty-input'
import { RemotePairingController, requireRemotePairingSender } from './remote-pairing'
import { RendererCrashRecovery, sendToLiveRenderer } from './renderer-lifecycle'
import { RunContextWindows } from './run-context-window'
import {
	ScheduledAttentionAdoptionCoordinator,
	type ScheduledSessionOwnership,
	scheduledDtachAttachArgs,
} from './scheduled-adoption-main'
import { ScheduledAttentionNotifier, showNativeAttentionNotification } from './scheduled-attention-notifier'
import { ElectronResidencyController } from './scheduled-residency'
import { createSessionIpcGate } from './session-ipc-gate'
import * as sessions from './sessions'
import {
	AGENT_DOCK_IPC,
	type PiAgentStatusIntegrationSnapshot,
	type PtyExitDetail,
	type PtyForeground,
	type PtySpawnResult,
	SIGNALS_IPC,
	TOPICS_IPC,
	type TerminalPlacementCommitCommand,
	type TerminalTransferEvent,
} from './shared'
import type { HelmResult, ProfileActivationResult, ProfileKnowledgeBinding, ProfilesState } from './shared-helm'
import { recordedShortcutInput } from './shortcut-recorder'
import { type ShortcutAction, type ShortcutChord, electronAccelerator, matchingShortcutAction } from './shortcuts'
import {
	SIDE_BY_SIDE_ENV,
	SIDE_BY_SIDE_READ_ONLY_ERROR,
	SIDE_BY_SIDE_TITLE,
	type SideBySideLaunch,
	homeIsolated,
	parseSideBySideLaunch,
	sideBySideRequested,
	startupPolicy,
} from './side-by-side'
import { SignalsAskResolver } from './signals-ask-resolver'
import { SignalsMain, createSignalsDaemonRequest } from './signals-main'
import { SignalsRemoteReplies } from './signals-remote-replies'
import { isTabGroupColor } from './tab-group-colors'
import { createForegroundProbe } from './terminal-foreground'
import {
	HOST_UNCERTAIN_KILL_DELAYS_MS,
	type HostCreateOutcome,
	type HostSpawnKind,
	TERMINAL_HOST_UNAVAILABLE_PREFIX,
	type TerminalHostCreateInput,
	createTerminalHostMain,
	hostAbandonAction,
	hostRestoreAction,
	hostUncertainAction,
	isTerminalHostUncertain,
	warmOriginMatches,
} from './terminal-host-main'
import { TerminalOpener, readProcessCwds, readProcessTable } from './terminal-open-main'
import { TerminalPreferencesStore, type TerminalPreferencesUpdate } from './terminal-preferences'
import { createTerminalTransferIpcGate } from './terminal-transfer-ipc-gate'
import { TerminalTransferMainAdapter, type TerminalTransferProfileStorage } from './terminal-transfer-main'
import { TerminalWarmPool, type WarmProcess } from './terminal-warm'
import { listThemes, seedPresetFiles } from './theme-files'
import { PRESET_EARLIER_VALUES, THEME_PRESETS } from './theme-presets'
import { installTopicEmbedGuards } from './topic-embed'
import { TopicsMain, createDaemonBytesRequest } from './topics-main'
import {
	type ShortcutRoute,
	type ShortcutWindowKind,
	type ShortcutTarget as WindowShortcutTarget,
	focusedShortcutTarget,
	routeShortcut,
	shortcutEffect,
} from './window-shortcuts'

// HELM_URL preferred; VIGIL_URL still honored (legacy compat).
const daemonUrl = process.env.HELM_URL ?? process.env.VIGIL_URL ?? 'http://localhost:7474'
/** The daemon's port, which no embedded topic page may reach (topic-embed.ts). */
function daemonPort(url: string): number {
	try {
		const parsed = new URL(url)
		if (parsed.port !== '') return Number(parsed.port)
		return parsed.protocol === 'https:' ? 443 : 80
	} catch {
		return 7474
	}
}

// Single owner of daemon HTTP: one poller + command proxy, pushed to the
// renderer over IPC (the file:// renderer can't fetch :7474 itself).
const helmBridge = new HelmBridge(daemonUrl, token => token === sessionProfileToken(), {
	localControlToken: readLocalControlToken,
	// Side-by-side dev instance never writes to the operator's daemon (task
	// watch, mismatch restart, lease, profiles, Items). Requested-but-invalid
	// launches exit below before the bridge starts.
	...(sideBySideRequested(process.env) ? { readOnly: { error: SIDE_BY_SIDE_READ_ONLY_ERROR } } : {}),
})
// Main-owned only: its local-control token and resident capability never cross IPC.
const scheduledResidency = new ElectronResidencyController({
	request: helmBridge.scheduledResidentLease.bind(helmBridge),
})
let profileSwitchCoordinator: ProfileSwitchCoordinator | null = null
let pendingEditorQuit = false
const runContextWindows = new RunContextWindows(helmBridge, __dirname, {
	onAllClosed: () => {
		if (!pendingEditorQuit) return
		pendingEditorQuit = false
		app.quit()
	},
	onCloseCancelled: () => {
		pendingEditorQuit = false
		quitRequested = false
	},
	canOpen: () => !profileSwitchCoordinator?.isSwitching(),
	shortcutSaveBindings: () => currentTerminalPreferences.shortcuts.runContextSave,
	profileToken: () => sessionProfileToken(),
	allowsProfileToken: token => token === sessionProfileToken(),
})

// --- CLI modes ---------------------------------------------------------------
// `electron . --screenshot=<path> [--user-data-dir-tmp]` renders the window
// without focusing it, waits for the sidebar + shell prompt to paint,
// writes a full-window PNG, and exits 0.
const screenshotPath = process.argv.find(a => a.startsWith('--screenshot='))?.slice('--screenshot='.length) || null
// Explicit release-canary mode. Parse and fail-closed validate its complete
// private namespace BEFORE any profile/session store can touch userData.
const profileSwitchAttestationLaunch = parseProfileSwitchAttestationLaunch(process.argv, process.env)
if (profileSwitchAttestationLaunch) {
	// Burn the one-launch capability before any renderer/PTY inherits the env.
	fs.rmSync(path.join(profileSwitchAttestationLaunch.root, '.attestation-capability'), { force: true })
	process.env.HELM_PROFILE_SWITCH_ATTESTATION_CAPABILITY = ''
}
const profileSwitchAttestationPath = profileSwitchAttestationLaunch?.evidencePath ?? null
const profileSwitchAttestationMarker = profileSwitchAttestationLaunch?.marker ?? null
const profileSwitchAttestationMode = profileSwitchAttestationLaunch !== null
let attestationActivationPolicyProhibited = false
let attestationWindowEverShown = false
let attestationWindowEverFocused = false
if (profileSwitchAttestationMode && process.platform === 'darwin') {
	// Prohibited is stronger than merely hiding the BrowserWindow: AppKit cannot
	// activate this process, steal focus, or present a Dock/menu-bar identity.
	app.setActivationPolicy('prohibited')
	attestationActivationPolicyProhibited = true
}

// `--ui-preview=<…|background-drag|tab-drag|…>` forwards a deterministic destination/interaction to the renderer
// (via preload additionalArguments) so screenshot runs can capture a specific
// sidebar page. `--ui-theme=<presetId>` applies a theme preset for the run
// (no persistence) so theme presets are screenshot-verifiable.
const uiPreviewArg = process.argv.find(a => a.startsWith('--ui-preview=')) || null
const uiThemeArg = process.argv.find(a => a.startsWith('--ui-theme=')) || null

// `--term-cmd=<base64>` (screenshot runs): the renderer types the decoded
// command into the first tab's shell after startup — lets the harness put real
// output into a terminal so buffer-snapshot restore is screenshot-verifiable.
// `--term-scroll=<top|middle>` scrolls the active terminal before capture so
// the overlay scrollbar's extremes/mid-travel are screenshot-verifiable.
const termCmdArg = process.argv.find(a => a.startsWith('--term-cmd=')) || null
const termScrollArg = process.argv.find(a => a.startsWith('--term-scroll=')) || null

// `--window-size=WxH` (screenshot runs): capture at a specific window size so
// layout-dependent behavior (terminal fit/reflow) is verifiable at more than
// the default bounds. Ignored outside screenshot mode; clamped to minimums.
function parseWindowSize(): { width: number; height: number } | null {
	const arg = process.argv.find(a => a.startsWith('--window-size='))?.slice('--window-size='.length)
	const match = arg?.match(/^(\d{3,5})x(\d{3,5})$/)
	if (!match) return null
	return { width: Number(match[1]), height: Number(match[2]) }
}
const windowSizeArg = parseWindowSize()

// Helm restarted from an agent's terminal inherits that agent session's environment (CLAUDE_CODE_*,
// ANTHROPIC_BASE_URL, OKENA_*, …). Drop it before anything spawns, so terminals, dtach, the okena CLI
// and every other child start as if Helm had been opened from the Dock (src/util/agent-session-env.ts;
// a Dock launch keeps its launchctl configuration, only session identity goes).
const scrubbedAgentEnv = scrubAgentSessionEnv(process.env)
if (scrubbedAgentEnv.length > 0)
	console.log(`[helm] dropped the launching agent session's environment: ${scrubbedAgentEnv.join(', ')}`)

// `HELM_SIDE_BY_SIDE=1 … --user-data-dir=<dedicated>` (app/scripts/side-by-side.sh):
// a worktree dev instance beside the operator's running Helm. Fail closed
// before any profile/socket state is touched; the policy below then skips every
// singleton/owner effect (protocol handlers, scheduled lease/attention,
// document-review control host, daemon + Remote pairing writes).
let sideBySideLaunch: SideBySideLaunch | null = null
try {
	sideBySideLaunch = parseSideBySideLaunch({
		argv: process.argv,
		env: process.env,
		appDataDir: app.getPath('appData'),
		appName: APP_NAME,
		uid: typeof process.getuid === 'function' ? process.getuid() : 0,
		screenshot: screenshotPath !== null,
		attestation: profileSwitchAttestationMode,
		homeDir: os.homedir(),
	})
} catch (error) {
	console.error(`[helm] side-by-side launch refused: ${error instanceof Error ? error.message : String(error)}`)
	process.exit(2)
}
// Own dtach namespace (inherited by sessions.socketNamespaceRoot()); never /tmp/helm-<uid>.
if (sideBySideLaunch) process.env.HELM_SOCKET_DIR = sideBySideLaunch.socketRoot
const launchPolicy = startupPolicy({
	screenshot: screenshotPath !== null,
	attestation: profileSwitchAttestationMode,
	sideBySide: sideBySideLaunch !== null,
	customUserData: process.argv.some(a => a.startsWith('--user-data-dir=')),
	tmpUserData: process.argv.includes('--user-data-dir-tmp'),
	agentDockEnv: process.env.HELM_AGENT_DOCK,
	isolatedHome: homeIsolated(os.homedir(), os.userInfo().homedir),
	socketDirOverride: process.env.HELM_SOCKET_DIR !== undefined,
})
// Who starts new dtach masters (terminal-host-main.ts): the terminal host once it is installed, in the operator's
// own Helm only (or a side-by-side run under an isolated HOME, whose host lives in that HOME). Evaluated live per
// terminal; harness and other isolated runs keep in-process `dtach -A`.
const terminalHost = createTerminalHostMain({ enabled: launchPolicy.terminalHost, paths: terminalHostPaths() })
// The soft RLIMIT_NOFILE a node-pty child (and so a `dtach -A` shell) starts with; the host is a launchd job with
// launchd's limit, so it applies this one to the shells it starts. Read once, asynchronously; unknown = not sent.
let terminalRlimitNofile: number | undefined
execFile('/bin/sh', ['-c', 'ulimit -Sn'], { timeout: 3000 }, (error, stdout) => {
	const value = Number.parseInt(String(stdout).trim(), 10)
	if (!error && /^\d+$/.test(String(stdout).trim()) && Number.isSafeInteger(value) && value > 0)
		terminalRlimitNofile = value
})

app.setName(profileSwitchAttestationMode ? 'Helm Attestation' : APP_NAME)
// Process-local and allowed only once, before `ready`: every launch policy registers it (it is not an OS effect).
// Review and viewer windows load from helm-viewer://app on their own in-memory sessions (viewer-session.ts).
protocol.registerSchemesAsPrivileged([{ scheme: VIEWER_SCHEME, privileges: { ...VIEWER_SCHEME_PRIVILEGES } }])
// Must run before anything touches userData so a screenshot run never fights a
// running Helm instance over the same profile (locks, window-state writes).
// --user-data-dir=<path> is the STABLE variant: two harness runs sharing one
// profile can verify relaunch behavior (session registry, parked terminals).
const userDataDirArg = process.argv.find(a => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length)
if (userDataDirArg) {
	fs.mkdirSync(path.resolve(userDataDirArg), { recursive: true })
	app.setPath('userData', path.resolve(userDataDirArg))
} else if (process.argv.includes('--user-data-dir-tmp')) {
	app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'helm-')))
} else if (!app.isPackaged && !screenshotPath && !profileSwitchAttestationMode) {
	// Unpackaged electron . keeps Chromium's Electron userData even after setName.
	// That directory has no session registry, so startup invents an empty shell.
	const helmData = path.join(app.getPath('appData'), APP_NAME)
	fs.mkdirSync(helmData, { recursive: true })
	app.setPath('userData', helmData)
}

const appProfiles = new AppProfileStore(app.getPath('userData'))
// Global by design: unlike sessions/buffers, a terminal launch preference does
// not change when the active Helm profile changes.
const terminalPreferences = new TerminalPreferencesStore(app.getPath('userData'))
// Keyboard dispatch runs before every renderer key event. Keep its validated
// snapshot in memory; never stat/read/parse preferences on each terminal key.
let currentTerminalPreferences = terminalPreferences.snapshot()
const piAgentStatusIntegration = new PiAgentStatusIntegration()
// Remote is global and independent of Item daemon availability. The controller
// fixes its owner-private root itself; renderers cannot select paths or routes.
const remotePairing = new RemotePairingController()
let reviewPrivatePaths: Promise<HelmPrivatePaths> | null = null
const documentReviewWindows = new DocumentReviewWindows({
	distDir: __dirname,
	viewerSession: createViewerSessionFactory(
		(partition, options) => session.fromPartition(partition, options),
		__dirname,
	),
	// Plain `helm open` refuses Helm's own state by path and inode: this checkout's daemon files and the launchd
	// daemon's working directory (the operator's daemon may run from another checkout).
	privatePaths: () => {
		reviewPrivatePaths ??= (async () => {
			let launchd: string | null = null
			try {
				launchd = plistWorkingDirectory(
					await fs.promises.readFile(
						path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.helm.daemon.plist'),
						'utf8',
					),
				)
			} catch {
				/* no launchd daemon installed */
			}
			return helmPrivatePaths({
				home: os.homedir(),
				userData: app.getPath('userData'),
				daemonRoots: [path.resolve(app.getAppPath(), '..'), ...(launchd ? [launchd] : [])],
				authFile: localControlTokenPath(),
				uid: process.getuid?.() ?? null,
			})
		})()
		return reviewPrivatePaths
	},
	profileToken: () => sessionProfileToken(),
	allowsToken: token => acceptsSessionIpcToken(token) && !profileSwitchCoordinator?.isSwitching(),
	profileId: () => sessionProfileId,
	profileDir: id => appProfiles.profileDir(id),
	registry: id => {
		const storage = transferStorageForProfile(id)
		if (!storage) throw new Error('Review profile storage is unavailable.')
		return storage.registry
	},
	mainWindow: () => mainWindow,
	// A BaseWindow never fires browser-window-created: each document view gets the shortcut dispatcher itself.
	onViewCreated: contents =>
		contents.on('before-input-event', (event, input) => dispatchShortcutInput({ review: contents }, event, input)),
	planArtifact: (id, name) => {
		const item = helmBridge.getSnapshot().items?.find(item => item.id === id)
		if (!item?.plan || item.profileId !== sessionProfileId) return null
		try {
			return new PlanWorkspace(item.plan.worktreePath, item.plan.planDirName).reviewArtifactPath(name)
		} catch {
			return null
		}
	},
	onAllClosed: () => {
		if (pendingEditorQuit && !runContextWindows.hasDirtyWindows()) {
			pendingEditorQuit = false
			app.quit()
		}
	},
})
let sessionProfileId = appProfiles.activeProfileId()
let sessionProfileGeneration = 0
const documentReviewControl = createReviewControl({
	windows: documentReviewWindows,
	profileId: () => sessionProfileId,
	profileToken: () => sessionProfileToken(),
	allowsToken: token => acceptsSessionIpcToken(token) && !profileSwitchCoordinator?.isSwitching(),
	terminals: {
		open: (command, signal) => terminalOpener.open(command, signal),
		list: signal => terminalOpener.list(signal),
	},
})
// `helm term open`/`ls` (terminal-open-main.ts): a CLI-made launch reaches only main's own pty:spawn below.
const terminalOpener = new TerminalOpener({
	profile: () =>
		sessionIpcAdmissionOpen && !profileSwitchCoordinator?.isSwitching()
			? { id: sessionProfileId, token: sessionProfileToken() }
			: null,
	allowsToken: token => acceptsSessionIpcToken(token) && !profileSwitchCoordinator?.isSwitching(),
	registry: () => getSessionSupport()?.registry ?? null,
	socketPath: sessionId => sessions.socketPath(sessionId),
	isValidSessionId: sessionId => sessions.isValidSessionId(sessionId),
	transferAllows: profileId => !terminalTransferMain?.isBusy() && ordinarySessionAllowed(undefined, profileId),
	newSessionId: () => sessions.newSessionId(),
	shell: () => defaultShell(),
	openInRenderer: (open, token) => {
		const win = mainWindow
		if (!win || win.isDestroyed() || win.webContents.isLoading() || !sessionIpcAdmissionOpen) return false
		win.webContents.send('terminal-open:open', open, token)
		return true
	},
	focusWindow: () => focusAndRestoreMainWindow(),
	probe: socket => sessions.probeSocket(socket),
	processes: () => readProcessTable(),
	cwds: pids => readProcessCwds(pids),
	sleep: ms => new Promise(done => setTimeout(done, ms)),
})
let reviewControlStart: Promise<void> | null = null
let reviewControlStopped = false
let reviewControlStop: Promise<void> | null = null
let authoritativeProfilesState: ProfilesState = {
	version: 2,
	generation: 0,
	activeProfileId: sessionProfileId,
	profiles: appProfiles.getState().profiles,
}
/** Closed across daemon commitment until the target socket namespace is installed. */
let sessionIpcAdmissionOpen = true
const sessionProfileToken = () => `${sessionProfileId}:${sessionProfileGeneration}`
const acceptsSessionToken = (token: unknown) => token === sessionProfileToken()
const acceptsSessionIpcToken = (token: unknown) => sessionIpcAdmissionOpen && acceptsSessionToken(token)
const sessionIpcGate = createSessionIpcGate(acceptsSessionIpcToken)
// Signals asks that follow their Okena terminal (signals-ask-resolver.ts): the dock's Okena polls
// show prompts typed into a terminal; an open ask bound to it closes as answered there. Off in a
// side-by-side dev instance (no daemon writes) and wherever the dock does not run.
const signalsAskResolver = sideBySideRequested(process.env)
	? undefined
	: new SignalsAskResolver({
			request: createSignalsDaemonRequest(daemonUrl, { controlToken: () => readLocalControlToken() }),
			log: message => console.info(`[helm] signals: ${message}`),
		})
// Agent dock + Claude in Helm terminals (agent-dock-main.ts). Harness runs
// (screenshot, attestation, custom/tmp userData) never poll the operator's live
// Okena unless HELM_AGENT_DOCK=1 opts in (side-by-side dev instances do by
// default); HELM_AGENT_DOCK=0 disables it. See startupPolicy().
const agentDock = createAgentDockMain({
	enabled: launchPolicy.agentDock,
	socketRoot: sessions.socketNamespaceRoot(),
	distDir: __dirname,
	userDataDir: app.getPath('userData'),
	electronPath: process.execPath,
	activeProfileId: () => sessionProfileId,
	writeAttached: (ref, data) => {
		if (ref.profileId !== sessionProfileId) return false
		for (const entry of ptys.values()) {
			if (entry.sessionId !== ref.terminalId || entry.backing !== 'ordinary') continue
			if (!ordinarySessionAllowed(ref.terminalId) || terminalTransferMain?.isSessionBusy(ref.terminalId)) return false
			entry.proc.write(data)
			return true
		}
		return false
	},
	// Null (409 "not reachable") for a quarantined session too: writeAttached's false must not fall through to a push.
	dtachSocket: ref => {
		if (!sessions.isValidSessionProfileId(ref.profileId)) return null
		if (!ordinarySessionAllowed(ref.terminalId, ref.profileId)) return null
		if (terminalTransferMain?.isSessionBusy(ref.terminalId)) return null
		return sessions.socketPathForProfile(ref.profileId, ref.terminalId)
	},
	// Process attestation reads the socket the terminal's dtach master was started on, busy or not.
	terminalSocket: ref =>
		sessions.isValidSessionProfileId(ref.profileId)
			? sessions.socketPathForProfile(ref.profileId, ref.terminalId)
			: null,
	claudeSettingsPath: launchPolicy.claudeUserHooks ? claudeUserSettingsPath() : null,
	dtachBinary: () => sessions.resolveDtachBinary(),
	terminalName: ref =>
		ref.profileId === sessionProfileId ? getSessionSupport()?.registry.get(ref.terminalId)?.customName : undefined,
	publish: snapshot =>
		sendToLiveRenderer(mainWindow?.webContents, AGENT_DOCK_IPC.snapshot, snapshot, sessionProfileToken()),
	isFocused: () => mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isFocused(),
	acceptsIpc: (sender, profileToken) => sessionIpcGate.allows(profileToken) && sender === mainWindow?.webContents,
	// Background notifications + the Dock badge (agent-dock/notifier.ts): only where the dock runs (startupPolicy).
	notify: agentDockNotifyOptions({
		Notification,
		dock: app.dock,
		mainWindow: () => mainWindow,
		focusAndRestore: () => focusAndRestoreMainWindow(),
		sendOpenItem: itemId =>
			sendToLiveRenderer(mainWindow?.webContents, AGENT_DOCK_IPC.openItem, itemId, sessionProfileToken()),
		idleBadge: sideBySideLaunch ? 'dev' : '',
	}),
	...(signalsAskResolver ? { prompts: signalsAskResolver } : {}),
})
// Signals answers Jakub gave on his phone (Helm Remote saves them with replyVia 'remote'): claimed
// from the daemon and typed into the asking agent through the dock's own CAS paths
// (signals-remote-replies.ts). Only the operator's own Helm with the dock (startupPolicy).
const signalsRemoteReplies = launchPolicy.signalsRemoteReplies
	? new SignalsRemoteReplies({
			request: createSignalsDaemonRequest(daemonUrl, { controlToken: () => readLocalControlToken() }),
			dock: agentDock,
			log: message => console.info(`[helm] signals: ${message}`),
		})
	: null
/**
 * Helm's own terminal lifecycle tells the hub a terminal (and its Claude session) is gone.
 * `profileId` is the terminal's owner, captured before the asynchronous kill/reap (a profile
 * switch can land in between).
 */
const claudeTerminalClosed = (sessionId: string, profileId: string) =>
	agentDock.terminalClosed({ profileId, terminalId: sessionId })
// Signals column (signals-main.ts): polls the daemon only while the column is on screen;
// opens github.com / Mail links and starts agents through the Okena CLI. A side-by-side
// dev instance reads only: no daemon writes, no source polls, no new agents.
const execFileAsync = promisify(execFile)
const signalsReadOnly = sideBySideRequested(process.env)
const signalsMain = new SignalsMain({
	request: createSignalsDaemonRequest(
		daemonUrl,
		signalsReadOnly ? { readOnlyError: SIDE_BY_SIDE_READ_ONLY_ERROR } : { controlToken: () => readLocalControlToken() },
	),
	acceptsIpc: (sender, profileToken) => sessionIpcGate.allows(profileToken) && sender === mainWindow?.webContents,
	publish: state => sendToLiveRenderer(mainWindow?.webContents, SIGNALS_IPC.snapshot, state, sessionProfileToken()),
	exec: (file, args, options) =>
		execFileAsync(file, [...args], { ...options, encoding: 'utf8', maxBuffer: options.maxBuffer ?? 1024 * 1024 }),
	openExternal: url => shell.openExternal(url),
	userDataDir: app.getPath('userData'),
	readOnly: signalsReadOnly,
	readOnlyError: SIDE_BY_SIDE_READ_ONLY_ERROR,
})
// Topics column (topics-main.ts): reads only while the column is on screen; Jakub's answers carry the
// control token so they are recorded as his. Read-only in a side-by-side run, like Signals. "Brief me"
// asks the dispatcher agent through the agent dock.
const topicsMain = new TopicsMain({
	request: createSignalsDaemonRequest(
		daemonUrl,
		signalsReadOnly ? { readOnlyError: SIDE_BY_SIDE_READ_ONLY_ERROR } : { controlToken: () => readLocalControlToken() },
	),
	// Image visuals: binary reads from the daemon, bounded and type checked in TopicsMain.visualImage.
	requestBytes: createDaemonBytesRequest(daemonUrl),
	acceptsIpc: (sender, profileToken) => sessionIpcGate.allows(profileToken) && sender === mainWindow?.webContents,
	publish: state => sendToLiveRenderer(mainWindow?.webContents, TOPICS_IPC.snapshot, state, sessionProfileToken()),
	openExternal: url => shell.openExternal(url),
	readOnly: signalsReadOnly,
	readOnlyError: SIDE_BY_SIDE_READ_ONLY_ERROR,
	// "Brief me" types into the dispatcher's terminal through the agent dock (topic-brief.ts).
	dock: launchPolicy.agentDock ? agentDock : null,
})
// Transfer preflight is narrower than ordinary terminal IPC: it also requires
// the current main renderer. A future move must add the controller's complete
// snapshot/detach/attach capability hand-off before any move channel exists.
const terminalTransferIpcGate = createTerminalTransferIpcGate(
	acceptsSessionIpcToken,
	() => mainWindow?.webContents ?? null,
)
sessions.configureSessionProfile(sessionProfileId)

// --- helm:// deep links -------------------------------------------------------
// The app owns the `helm://` scheme (the extension's "Open" link is
// helm://item/<id> — the browser dashboard is gone) and ALSO registers the
// legacy `vigil://` scheme so pre-rename links keep working; the handler
// treats both identically. Skipped for screenshot/attestation/side-by-side
// runs: a non-owner instance must not steal the OS-level handler registration.
// On macOS an UNPACKAGED run (electron .) can't always claim the scheme —
// LaunchServices wants CFBundleURLTypes in the bundle's Info.plist — so a
// failed registration is logged, not fatal; a packaged Helm carries the scheme.
if (launchPolicy.protocolHandlers) {
	for (const scheme of ['helm', 'vigil']) {
		if (!app.setAsDefaultProtocolClient(scheme)) {
			console.warn(`[helm] could not register as ${scheme}:// handler (unpackaged dev run?)`)
		}
	}
}

/** Deep link that arrived before the window/renderer was ready; delivered on load. */
let rendererProfileEpoch: number | null = null
const startupOpenItem = process.argv.find(argument => argument.startsWith('--open-item='))?.slice('--open-item='.length)
function decodeStartupOpenItem(raw: string | undefined): string | null {
	if (!raw) return null
	try {
		const decoded = decodeURIComponent(raw)
		return decoded && !decoded.includes('/') ? decoded : null
	} catch {
		return null
	}
}
let pendingOpenItem: { itemId: string; epoch: number | null } | null = (() => {
	const itemId = decodeStartupOpenItem(startupOpenItem)
	return itemId ? { itemId, epoch: null } : null
})()
let pendingProfileDestination: HelmItemDestination | null = null
/** Profile-qualified destinations are serialized so a late link cannot supersede an unknown explicit switch. */
let deepLinkDelivery: Promise<void> = Promise.resolve()

function deliverOpenItem(itemId: string, epoch: number | null = null): void {
	pendingOpenItem = { itemId, epoch }
	const win = mainWindow
	if (!win || win.isDestroyed()) {
		// Document windows are BaseWindows: they count, as they did when they were BrowserWindows.
		if (app.isReady() && BaseWindow.getAllWindows().length === 0) createWindow()
		return
	}
	if (win.isMinimized()) win.restore()
	win.show()
	win.focus()
	if (!win.webContents.isLoading()) flushPendingOpenItem(win, epoch)
}

function flushPendingOpenItem(win: BrowserWindow, loadEpoch: number | null = rendererProfileEpoch): void {
	const pending = pendingOpenItem
	if (!pending || win.isDestroyed()) return
	// A prior renderer load may finish after a newer switch; it may neither
	// deliver nor clear the newer operation's requested Item.
	if (pending.epoch !== null && pending.epoch !== loadEpoch) return
	try {
		win.webContents.send('nav:open-item', pending.itemId)
		if (pendingOpenItem === pending) pendingOpenItem = null
	} catch (error) {
		console.warn('[helm] Could not deliver pending Item; retaining it for the next renderer load:', error)
	}
}

// macOS delivers protocol launches/activations here (registered before `ready`
// so a cold-start URL isn't missed). Windows/Linux would need a
// single-instance lock + `second-instance` argv scan instead — not wired.
async function routeDestination(destination: HelmItemDestination): Promise<void> {
	// A completion may itself be superseded. Loop until the authoritative
	// coordinator has no admitted operation before considering a deep-link switch.
	for (
		let pending = profileSwitchCoordinator?.pendingOperation();
		pending;
		pending = profileSwitchCoordinator?.pendingOperation()
	) {
		await pending
	}
	// The desktop shows no Items (the left column is Signals + Settings, §3.25), so an Item link only
	// raises the window. It never switches the profile: that detaches every terminal and reloads the
	// renderer for an Item nothing would show.
	deliverOpenItem(destination.itemId)
}

/**
 * A topic link (helm://topic/<ref>[/q/<n>]) that arrived before the renderer could take it; delivered on load.
 * Topics are global, so it never waits for or causes a profile switch. Only the latest one is kept.
 */
let pendingOpenTopic: string | null = null

function deliverOpenTopic(url: string): void {
	pendingOpenTopic = url
	const win = mainWindow
	if (!win || win.isDestroyed()) {
		if (app.isReady() && BaseWindow.getAllWindows().length === 0) createWindow()
		return
	}
	if (win.isMinimized()) win.restore()
	win.show()
	win.focus()
	if (!win.webContents.isLoading()) flushPendingOpenTopic(win)
}

function flushPendingOpenTopic(win: BrowserWindow): void {
	const url = pendingOpenTopic
	if (url === null || win.isDestroyed()) return
	try {
		win.webContents.send('nav:open-topic', url)
		if (pendingOpenTopic === url) pendingOpenTopic = null
	} catch (error) {
		console.warn('[helm] Could not deliver a topic link; retaining it for the next renderer load:', error)
	}
}

function enqueueDestination(destination: HelmItemDestination): void {
	deepLinkDelivery = deepLinkDelivery
		.catch(error => console.warn('[helm] previous deep-link delivery failed:', error))
		.then(() => routeDestination(destination))
}

app.on('open-url', (event, url) => {
	event.preventDefault()
	// The dev instance never routes deep links or switches profiles: a helm:// URL
	// LaunchServices hands it belongs to the operator's Helm.
	if (sideBySideLaunch) {
		console.warn('[helm] open-url ignored: side-by-side instance')
		return
	}
	// A topic link opens the topic in the Topics column (the renderer re-parses the URL itself).
	if (parseHelmTopicDestination(url)) {
		deliverOpenTopic(url)
		return
	}
	const destination = parseHelmDestination(url)
	if (!destination) return
	if (!app.isReady()) {
		pendingProfileDestination = destination
		return
	}
	enqueueDestination(destination)
})

interface PtyEntry {
	proc: pty.IPty
	/** Backing dtach session; null = plain non-persistent shell. */
	sessionId: string | null
	/** Scheduled clients detach only; they never signal/unlink another owner’s master. */
	backing: sessions.SessionBacking
	profileToken: string
	ready: boolean
	pendingOutput: string[]
	/**
	 * A host-routed `dtach -a` client that has not shown it attached yet (dtach's first output on a successful
	 * attach is its clear-screen sequence). If it exits non-zero first, the ATTACH failed (master missing,
	 * socket refused): that is never the end of the session, so its registry row and snapshot are never reaped.
	 */
	attachPending?: boolean
}

/** dtach's attach client writes this as its first output on every successful attach (verified with dtach 0.9). */
const DTACH_ATTACH_CLEAR = '\x1b[H\x1b[J'

const ptys = new Map<number, PtyEntry>()
let nextPtyId = 1
let mainWindow: BrowserWindow | null = null

const SHORTCUT_RECORD_TIMEOUT_MS = 15_000
interface ActiveShortcutRecorder {
	window: BrowserWindow
	cancel(): void
	record(input: Parameters<typeof recordedShortcutInput>[0]): ReturnType<typeof recordedShortcutInput>
}
let shortcutRecorder: ActiveShortcutRecorder | null = null
let menuShortcutHandlers: Partial<Record<ShortcutAction, (target: ShortcutTarget | null) => void>> = {}
type ShortcutTarget = WindowShortcutTarget<BrowserWindow, WebContents>
/** A focused document window resolves to its shown view, never to the cockpit (window-shortcuts.ts). */
function focusedTarget(): ShortcutTarget | null {
	return focusedShortcutTarget(documentReviewWindows.focused(), BrowserWindow.getFocusedWindow(), mainWindow)
}

/** Captures one renderer-owned Primary chord in main, never raw terminal input. */
function recordShortcut(win: BrowserWindow): Promise<ShortcutChord | null> {
	shortcutRecorder?.cancel()
	return new Promise(resolve => {
		let done = false
		const finish = (value: ShortcutChord | null) => {
			if (done) return
			done = true
			clearTimeout(timeout)
			win.removeListener('blur', cancel)
			win.webContents.removeListener('destroyed', cancel)
			win.webContents.removeListener('did-start-loading', cancel)
			if (shortcutRecorder?.cancel === cancel) shortcutRecorder = null
			resolve(value)
		}
		const cancel = () => finish(null)
		const timeout = setTimeout(cancel, SHORTCUT_RECORD_TIMEOUT_MS)
		shortcutRecorder = {
			window: win,
			cancel,
			record: input => {
				const recorded = recordedShortcutInput(input, process.platform)
				if (recorded.complete) finish(recorded.value)
				return recorded
			},
		}
		win.on('blur', cancel)
		win.webContents.on('destroyed', cancel)
		win.webContents.on('did-start-loading', cancel)
	})
}

function cancelShortcutRecorder(): void {
	shortcutRecorder?.cancel()
}

/**
 * Electron accelerators are printable-key based. This dispatcher is the sole
 * authoritative physical-code menu path and is installed for every Helm window.
 */
function dispatchShortcutInput(
	target: ShortcutTarget,
	event: { preventDefault(): void },
	input: Parameters<typeof recordedShortcutInput>[0],
): void {
	const recorder = shortcutRecorder
	if ('window' in target && recorder?.window === target.window) {
		const recorded = recorder.record(input)
		// Recorder arbitration deliberately precedes persistent shortcuts.
		if (recorded.consume) event.preventDefault()
		if (recorded.consume) return
	}
	if (
		input.type !== 'keyDown' ||
		input.isAutoRepeat ||
		input.isComposing ||
		input.key === 'Dead' ||
		input.key === 'Process' ||
		!input.code
	)
		return
	const key = {
		code: input.code,
		metaKey: input.meta === true,
		ctrlKey: input.control === true,
		altKey: input.alt === true,
		shiftKey: input.shift === true,
	}
	const action = matchingShortcutAction(currentTerminalPreferences.shortcuts, 'menu', key, process.platform)
	const route = routeShortcut(shortcutWindowKind(target), action, key, process.platform)
	if (route.kind === 'pass') return
	event.preventDefault()
	runShortcutRoute(target, route)
}

/** Document views have their own zoom, close and open; every other window is the cockpit's. */
function shortcutWindowKind(target: ShortcutTarget): ShortcutWindowKind {
	return 'review' in target ? 'document' : 'cockpit'
}
function runShortcutRoute(target: ShortcutTarget, route: ShortcutRoute): void {
	const effect = shortcutEffect(target, route)
	// A document route acts on that view only: its window's other views and the cockpit are never touched.
	if (effect.kind === 'action') menuShortcutHandlers[effect.action]?.(effect.target)
	else if (effect.kind === 'zoom') documentReviewWindows.zoom(effect.view, effect.step)
	else if (effect.kind === 'close-view') documentReviewWindows.closeViewOf(effect.view)
	else if (effect.kind === 'open-file') void documentReviewWindows.chooseFileFromMenu(effect.view)
}

app.on('browser-window-created', (_event, window) => {
	window.webContents.on('before-input-event', (event, input) => dispatchShortcutInput({ window }, event, input))
})

function defaultShell(): string {
	if (process.platform === 'win32') return process.env.COMSPEC ?? 'powershell.exe'
	return process.env.SHELL ?? '/bin/zsh'
}

// --- dtach session persistence ---------------------------------------------------
// Tabs are dtach sessions (see src/sessions.ts for the okena port). Persistence
// is resolved lazily and degrades to the classic non-persistent spawn when dtach
// is missing (logged once) or during screenshot runs (a throwaway capture must
// not leave detached shells behind).

interface SessionSupport {
	dtach: string
	registry: sessions.SessionRegistry
	/** Buffer snapshots (<userData>/buffers): restore-before-attach screen state. */
	buffers: BufferStore
}

let sessionSupport: SessionSupport | null | undefined
let scheduledAdoption: ScheduledAttentionAdoptionCoordinator | null = null
let scheduledRestoreChain: Promise<void> = Promise.resolve()
let scheduledAttentionNotifier: ScheduledAttentionNotifier | null = null
let terminalTransferMain: TerminalTransferMainAdapter | null = null
let terminalTransferRecovery: Promise<void> = Promise.resolve()
const pendingTerminalTransferEvents = new Map<
	string,
	{
		sender: Electron.WebContents
		event: TerminalTransferEvent
		resolve: (value: unknown) => void
		reject: (error: Error) => void
		timer: NodeJS.Timeout
	}
>()

function dispatchTerminalTransferEvent(sender: Electron.WebContents, event: TerminalTransferEvent): Promise<unknown> {
	return new Promise((resolve, reject) => {
		if (sender.isDestroyed() || !terminalTransferIpcGate.allows(sender, event.profileToken)) {
			reject(new Error('source renderer is unavailable'))
			return
		}
		const timer = setTimeout(() => {
			pendingTerminalTransferEvents.delete(event.transactionId)
			reject(new Error('terminal transfer renderer acknowledgement timed out'))
		}, 5_000)
		pendingTerminalTransferEvents.set(event.transactionId, { sender, event, resolve, reject, timer })
		sender.send('terminal-transfer:event', event)
	})
}

/** Detach only Helm's client; resolve after its final data/exit events, never kill the dtach master. */
async function detachPtyForTransfer(sessionId: string): Promise<boolean> {
	for (const [ptyId, entry] of ptys) {
		if (entry.sessionId !== sessionId) continue
		ptys.delete(ptyId)
		return new Promise(resolve => {
			let settled = false
			const finish = (detached: boolean): void => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				exitListener.dispose()
				resolve(detached)
			}
			const exitListener = entry.proc.onExit(() => finish(true))
			const timer = setTimeout(() => finish(false), 2_000)
			try {
				entry.proc.kill()
			} catch {
				// Kill did not begin, so restore the still-owned client entry.
				ptys.set(ptyId, entry)
				finish(false)
			}
		})
	}
	return false
}

function ordinarySessionAllowed(sessionId?: string, profileId = sessionProfileId): boolean {
	if (!terminalTransferMain) return false
	const exclusion = terminalTransferMain.quarantinedSessions()
	return (
		!exclusion.unavailable &&
		(!sessionId ||
			!exclusion.identities.some(identity => identity.profileId === profileId && identity.sessionId === sessionId))
	)
}

function ordinaryGroupAllowed(groupId: string): boolean {
	const members = getSessionSupport()?.registry.groupMembers(groupId)
	return !!members && ordinarySessionAllowed() && members.every(id => ordinarySessionAllowed(id))
}

function getSessionSupport(): SessionSupport | null {
	// Session IPC is closed while the daemon identity is committed but the new
	// socket namespace is not installed. Never resolve mutable profile paths then.
	if (!sessionIpcAdmissionOpen) return null
	if (sessionSupport !== undefined) return sessionSupport
	// Screenshot runs are non-persistent (a throwaway capture must not leave
	// detached shells behind) UNLESS HELM_SOCKET_DIR points at an isolated test
	// pool — that combination exists so the dtach reattach path (restore → fit
	// → pty resize → WINCH) is screenshot-verifiable without touching the real
	// /tmp/helm-<uid> sessions.
	if ((screenshotPath && !process.env.HELM_SOCKET_DIR) || process.platform === 'win32') {
		sessionSupport = null
		return null
	}
	const dtach = sessions.resolveDtachBinary()
	if (!dtach) {
		console.warn(
			'[helm] dtach not found (checked /opt/homebrew/bin, /usr/local/bin, PATH) — terminals will not survive restarts',
		)
		sessionSupport = null
		return null
	}
	// Over-long socket dirs (AF_UNIX sun_path cap) would mint sessions whose
	// liveness can never be probed again (node EINVALs the connect while dtach
	// happily serves) — the next launch would see live masters as dead. Refuse
	// persistence up front instead.
	if (!sessions.socketDirUsable()) {
		console.warn(
			`[helm] socket dir path too long for unix sockets (${sessions.socketDir()}) — terminals will not survive restarts`,
		)
		sessionSupport = null
		return null
	}
	sessions.ensureSocketDir()
	const profileDir = appProfiles.profileDir(sessionProfileId)
	sessionSupport = {
		dtach,
		registry: new sessions.SessionRegistry(path.join(profileDir, 'sessions.json')),
		buffers: new BufferStore(path.join(profileDir, 'buffers')),
	}
	return sessionSupport
}

/** Profile-explicit transfer storage; never derive it from mutable active paths. */
function transferStorageForProfile(profileId: string): TerminalTransferProfileStorage | null {
	if (!sessions.isValidSessionProfileId(profileId)) return null
	if (profileId === sessionProfileId) {
		const support = getSessionSupport()
		if (support) {
			return {
				registry: support.registry,
				buffers: support.buffers,
				registryPath: support.registry.filePath,
				bufferDir: path.join(appProfiles.profileDir(profileId), 'buffers'),
			}
		}
	}
	const profileDir = appProfiles.profileDir(profileId)
	return {
		registry: new sessions.SessionRegistry(path.join(profileDir, 'sessions.json')),
		buffers: new BufferStore(path.join(profileDir, 'buffers')),
		registryPath: path.join(profileDir, 'sessions.json'),
		bufferDir: path.join(profileDir, 'buffers'),
	}
}

// Soft close: explicit tab close detaches the client and arms this timer; the
// session dies only when it fires (okena soft_close.rs semantics; 5s default
// from okena settings.rs:494). Undo cancels the timer and the tab reattaches.
const graceCloseSupports = new Map<string, SessionSupport | null>()
const graceCloser = new sessions.GraceCloser(sessions.closeGraceMs(), undefined, sessionId => {
	if (!ordinarySessionAllowed(sessionId)) return null
	const support = graceCloseSupports.get(sessionId) ?? null
	const profileId = sessionProfileId
	graceCloseSupports.delete(sessionId)
	// Capture storage before the asynchronous kill. Namespace/crash cleanup may
	// clear the map, but cannot discard this admitted finalizer's ownership.
	return () => {
		support?.registry.remove(sessionId)
		support?.buffers.remove(sessionId)
		claudeTerminalClosed(sessionId, profileId)
	}
})

/**
 * Kill only the pty CLIENT processes. With dtach this DETACHES: the client
 * dies, the forked master (and the shell under it) keeps running for the next
 * launch — okena's `detach_all` / Drop behavior (pty_manager.rs:799-807,
 * 1130-1140: "On drop, just detach - don't kill sessions"). For non-persistent
 * ptys this is the old kill-everything, unchanged.
 *
 * An explicit close still in its undo window is finished on quit, not cancelled.
 * Open tabs only detach, so their masters restore next launch.
 */
function wrapWarmProcess(proc: pty.IPty): WarmProcess {
	return {
		resize: (cols, rows) => proc.resize(cols, rows),
		kill: () => proc.kill(),
		onData: listener => {
			const disposable = proc.onData(listener)
			return () => disposable.dispose()
		},
		onExit: listener => {
			const disposable = proc.onExit(({ exitCode }) => listener(exitCode))
			return () => disposable.dispose()
		},
	}
}

const WARM_READY_MS = 150
const WARM_RETRY_MS = 5_000

const warmPtyBySession = new Map<string, pty.IPty>()
/** Host-routed warm shells: their socket, captured before the host's create (never the mutable active profile). */
const warmSocketBySession = new Map<string, string>()
const warmTerminals = new TerminalWarmPool({
	enabled: () => !profileSwitchAttestationMode && getSessionSupport() !== null,
	cwd: () => terminalPreferences.snapshot().effectiveCwd,
	profileToken: () => sessionProfileToken(),
	spawn: (cwd, profileToken) => {
		const support = getSessionSupport()
		if (!support || profileToken !== sessionProfileToken()) throw new Error('Terminal warmup is unavailable.')
		const sessionId = sessions.newSessionId()
		warmTerminals.reserveUnclaimed(sessionId)
		if (terminalHost.routing() === 'host') return spawnHostWarm(support, sessionId, cwd, profileToken)
		const proc = pty.spawn(support.dtach, sessions.buildSessionArgs(sessionId, defaultShell()), {
			name: 'xterm-256color',
			cols: 120,
			rows: 40,
			cwd,
			env: terminalEnv(sessionId, support),
		})
		warmPtyBySession.set(sessionId, proc)
		return { sessionId, proc: wrapWarmProcess(proc) }
	},
	killSession: sessionId => {
		warmPtyBySession.delete(sessionId)
		const socket = warmSocketBySession.get(sessionId)
		warmSocketBySession.delete(sessionId)
		void (socket ? sessions.killSessionAt(socket) : sessions.killSession(sessionId))
	},
	scheduleReady: callback => {
		const timer = setTimeout(callback, WARM_READY_MS)
		timer.unref()
		return { cancel: () => clearTimeout(timer) }
	},
	scheduleRetry: callback => {
		const timer = setTimeout(callback, WARM_RETRY_MS)
		timer.unref()
		return { cancel: () => clearTimeout(timer) }
	},
})

/** The warm shell's master comes from the terminal host; Electron's pty child is only its `dtach -a` client. */
async function spawnHostWarm(
	support: SessionSupport,
	sessionId: string,
	cwd: string,
	profileToken: string,
): Promise<{ sessionId: string; proc: WarmProcess }> {
	const owningProfile = sessionProfileId
	const socket = sessions.socketPathForProfile(owningProfile, sessionId)
	const shell = defaultShell()
	const stillCurrent = () =>
		acceptsSessionIpcToken(profileToken) &&
		sessionProfileId === owningProfile &&
		getSessionSupport() === support &&
		ordinarySessionAllowed(sessionId, owningProfile)
	try {
		await terminalHost.create(hostCreateInput(sessionId, support, socket, shell, ['-l'], cwd))
	} catch (error) {
		// A master may still appear for an unanswered create: kill it by its path now and once more later. The id
		// stays reserved as unclaimed, so a restore never adopts it.
		if (isTerminalHostUncertain(error)) killHostSocketNowAndLater(socket)
		else warmTerminals.releaseUnclaimed(sessionId)
		throw error
	}
	if (!stillCurrent()) {
		void sessions.killSessionAt(socket)
		throw new Error('The profile changed while the terminal was warming up.')
	}
	let proc: pty.IPty
	try {
		proc = pty.spawn(support.dtach, sessions.buildAttachArgs(socket), {
			name: 'xterm-256color',
			cols: 120,
			rows: 40,
			cwd,
			env: terminalEnv(sessionId, support),
		})
	} catch (error) {
		void sessions.killSessionAt(socket)
		throw error
	}
	warmPtyBySession.set(sessionId, proc)
	warmSocketBySession.set(sessionId, socket)
	return { sessionId, proc: wrapWarmProcess(proc) }
}

/**
 * The terminal host's create request for one session: the program's COMPLETE environment, exactly as node-pty
 * would have given it to the shell under `dtach -A` (undefined values dropped, PWD = cwd, TERM = the pty name).
 */
function hostCreateInput(
	sessionId: string,
	support: SessionSupport,
	socket: string,
	program: string,
	args: string[],
	cwd: string,
): TerminalHostCreateInput {
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(terminalEnv(sessionId, support)))
		if (typeof value === 'string') env[key] = value
	env.PWD = cwd
	env.TERM = 'xterm-256color'
	return {
		socket,
		program,
		args,
		env,
		cwd,
		gate: true,
		...(terminalRlimitNofile !== undefined ? { rlimitNofile: terminalRlimitNofile } : {}),
	}
}

function killAllPtyClients(): void {
	graceCloser.finalizeAll()
	graceCloseSupports.clear()
	warmTerminals.discard()
	// Clear the map BEFORE killing: the pty onExit handler treats "still in the
	// map" as exited-on-its-own and reaps the session — a detach-kill must never
	// be reapable (see the onExit comment).
	const entries = [...ptys.values()]
	ptys.clear()
	for (const entry of entries) {
		try {
			entry.proc.kill()
		} catch {
			// already exited
		}
	}
}

// --- Window bounds persistence -------------------------------------------------

const MIN_WIDTH = 960
const MIN_HEIGHT = 620
const DEFAULT_BOUNDS = { width: 1400, height: 900 } as const
const SAVE_BOUNDS_DEBOUNCE_MS = 400

interface WindowState {
	x?: number
	y?: number
	width: number
	height: number
}

function windowStateFile(): string {
	return path.join(app.getPath('userData'), 'window-state.json')
}

function restoreWindowState(): WindowState {
	try {
		const raw = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8')) as Record<string, unknown>
		const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
		const { width, height, x, y } = raw
		if (!num(width) || !num(height)) return { ...DEFAULT_BOUNDS }
		const state: WindowState = {
			width: Math.max(MIN_WIDTH, Math.round(width)),
			height: Math.max(MIN_HEIGHT, Math.round(height)),
		}
		if (num(x) && num(y)) {
			// Restore position only while the title bar still lands on a connected
			// display — a detached monitor must not strand the window off-screen.
			const visible = screen.getAllDisplays().some(d => {
				const a = d.workArea
				return x >= a.x - 100 && x <= a.x + a.width - 100 && y >= a.y && y <= a.y + a.height - 40
			})
			if (visible) {
				state.x = Math.round(x)
				state.y = Math.round(y)
			}
		}
		return state
	} catch {
		return { ...DEFAULT_BOUNDS }
	}
}

let saveBoundsTimer: NodeJS.Timeout | null = null

function saveWindowState(win: BrowserWindow): void {
	if (win.isDestroyed()) return
	try {
		// Normal bounds, so a maximized/fullscreen quit restores the pre-zoom size.
		fs.writeFileSync(windowStateFile(), JSON.stringify(win.getNormalBounds()))
	} catch {
		// best-effort; next launch falls back to defaults
	}
}

function trackWindowState(win: BrowserWindow): void {
	const schedule = () => {
		if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
		saveBoundsTimer = setTimeout(() => saveWindowState(win), SAVE_BOUNDS_DEBOUNCE_MS)
	}
	win.on('move', schedule)
	win.on('resize', schedule)
	win.on('close', () => {
		if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
		saveWindowState(win)
	})
}

// --- Buffer snapshot flush (quit path) --------------------------------------------

// The renderer owns serialization, so quitting must round-trip: main asks
// (buffers:flush), the renderer serializes + saves every session-backed tab,
// then acks (buffers:flushed). Bounded by a timeout — a hung renderer can't
// wedge quit, it just costs at most the last autosave interval of output.
const BUFFER_FLUSH_TIMEOUT_MS = 800

function flushRendererBuffers(win: BrowserWindow, timeoutMs: number): Promise<void> {
	return new Promise(resolve => {
		if (win.isDestroyed() || win.webContents.isDestroyed() || !getSessionSupport()) {
			resolve()
			return
		}
		const expectedProfileToken = sessionProfileToken()
		let settled = false
		const finish = (): void => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			ipcMain.removeListener('buffers:flushed', onFlushed)
			resolve()
		}
		const onFlushed = (_event: Electron.IpcMainEvent, profileToken: unknown): void => {
			if (sessionIpcAdmissionOpen && profileToken === expectedProfileToken) finish()
		}
		const timer = setTimeout(finish, timeoutMs)
		ipcMain.on('buffers:flushed', onFlushed)
		win.webContents.send('buffers:flush', expectedProfileToken)
	})
}

/** True once app.quit() started — a flush-intercepted close must resume QUIT, not just re-close. */
let quitRequested = false
/** Set only after guarded before-quit has stopped resident admission. */
let residencyStoppedForQuit = false
const rendererCrashRecovery = new RendererCrashRecovery({
	isQuitting: () => quitRequested,
	beforeReload: () => {
		cancelShortcutRecorder()
		killAllPtyClients()
	},
})

// --- Screenshot harness ----------------------------------------------------------

const SCREENSHOT_SETTLE_MS = 3000
const SCREENSHOT_LOAD_TIMEOUT_MS = 20_000
const SCREENSHOT_FLUSH_TIMEOUT_MS = 1500

function captureScreenshot(win: BrowserWindow, outPath: string): void {
	const resolved = path.resolve(outPath)
	const fail = (err: unknown): void => {
		console.error('[helm] screenshot failed:', err)
		killAllPtyClients()
		app.exit(1)
	}
	const loadTimeout = setTimeout(() => fail(new Error('window never finished loading')), SCREENSHOT_LOAD_TIMEOUT_MS)
	// Listener attaches before loadFile is called, so the load event cannot be missed.
	win.webContents.once('did-finish-load', () => {
		clearTimeout(loadTimeout)
		// Settle so the sidebar (or its waiting state) and the shell prompt paint.
		setTimeout(() => {
			win.webContents
				.capturePage()
				.then(image => {
					fs.mkdirSync(path.dirname(resolved), { recursive: true })
					fs.writeFileSync(resolved, image.toPNG())
					console.log(`[helm] screenshot written: ${resolved}`)
					// Screenshot runs exit via app.exit (no window close events), so
					// the buffer flush must happen here — a persistent-pool run
					// (HELM_SOCKET_DIR) relies on it to verify snapshot restore.
					void flushRendererBuffers(win, SCREENSHOT_FLUSH_TIMEOUT_MS).then(() => {
						killAllPtyClients()
						app.exit(0)
					})
				})
				.catch(fail)
		}, SCREENSHOT_SETTLE_MS)
	})
}

function restoreScheduledAdoptions(profileToken: string): void {
	const coordinator = scheduledAdoption
	if (!coordinator) return
	// Every renderer generation queues behind completion recovery. A stale token
	// simply causes that generation's restore to no-op before the next one runs.
	scheduledRestoreChain = scheduledRestoreChain
		.then(async () => {
			await coordinator.recoverAmbiguous()
			await coordinator.restore(profileToken)
		})
		.catch(error => console.warn('[helm] scheduled terminal restoration deferred:', error))
}

/** Unmistakable dev marker: fixed window title plus a click-through pill over the renderer. */
function markSideBySideWindow(win: BrowserWindow): void {
	win.on('page-title-updated', event => {
		event.preventDefault()
		win.setTitle(SIDE_BY_SIDE_TITLE)
	})
	win.webContents.on('did-finish-load', () => {
		void win.webContents
			.insertCSS(
				`body::after{content:'DOCK DEV · read-only daemon';position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;padding:1px 10px;border-radius:999px;background:#c2410c;color:#fff;font:600 10px/16px -apple-system,system-ui,sans-serif;letter-spacing:.04em;opacity:.92}`,
			)
			.catch(() => undefined)
	})
}

function createWindow(): BrowserWindow {
	// Screenshot runs use fixed bounds (default or --window-size) for
	// deterministic captures.
	const state = screenshotPath
		? {
				width: Math.max(MIN_WIDTH, windowSizeArg?.width ?? DEFAULT_BOUNDS.width),
				height: Math.max(MIN_HEIGHT, windowSizeArg?.height ?? DEFAULT_BOUNDS.height),
			}
		: restoreWindowState()
	const win = new BrowserWindow({
		...state,
		minWidth: MIN_WIDTH,
		minHeight: MIN_HEIGHT,
		title: launchPolicy.windowTitle,
		show: false,
		backgroundColor: WINDOW_BACKGROUNDS.dark,
		// Keep native traffic lights while rendering the cockpit into the titlebar.
		// AppKit zoom is disabled by installNativeWindowZoomGuard() before creation;
		// CSS no-drag and BrowserWindow capability flags cannot enforce that alone.
		titleBarStyle: 'hidden',
		trafficLightPosition: { x: 14, y: 12 },
		// Also disable the exposed green-control capabilities at Electron's API layer.
		...(process.platform === 'darwin' ? { maximizable: false, fullscreenable: false } : {}),
		webPreferences: {
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			// Topic live pages are <webview> guests; topic-embed.ts refuses every one main did not hand out and
			// strips/hardens its preferences. Only this window has the tag.
			webviewTag: true,
			// Screenshot/attestation runs are unfocused or hidden; keep them painting.
			backgroundThrottling: !screenshotPath && !profileSwitchAttestationMode,
			...(uiPreviewArg || uiThemeArg || termCmdArg || termScrollArg
				? {
						additionalArguments: [uiPreviewArg, uiThemeArg, termCmdArg, termScrollArg].filter(
							(arg): arg is string => arg !== null,
						),
					}
				: {}),
		},
	})
	if (profileSwitchAttestationMode) {
		win.on('show', () => {
			attestationWindowEverShown = true
		})
		win.on('focus', () => {
			attestationWindowEverFocused = true
		})
	}
	// Terminal web-links + sidebar external links open in the default browser, never a new Electron window.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:/.test(url)) void shell.openExternal(url)
		return { action: 'deny' }
	})
	// Topic live pages (<webview>, topic-embed.ts): only pages main handed out in a topic detail, in the in-memory
	// topic-embed session, sandboxed with no preload; and this window never navigates away from its index.html.
	installTopicEmbedGuards({
		contents: win.webContents,
		indexUrl: pathToFileURL(path.join(__dirname, 'index.html')).href,
		fromPartition: (partition, options) => session.fromPartition(partition, options),
		daemonPort: daemonPort(daemonUrl),
		allowed: url => topicsMain.isIssuedEmbed(url),
		hostAllowed: host => topicsMain.isEmbedHost(host),
		openExternal: url => shell.openExternal(url),
		sendEscape: () => sendToLiveRenderer(win.webContents, TOPICS_IPC.embedEscape, sessionProfileToken()),
		log: message => console.warn(message),
	})
	if (sideBySideLaunch) markSideBySideWindow(win)
	win.on('focus', () => agentDock.poke())
	// A reloading/crashed renderer no longer shows the dock or Signals; the new one re-announces them
	// (a closed window's webContents emits 'destroyed', which SignalsMain watches itself).
	win.webContents.on('did-start-loading', () => {
		agentDock.setVisible(false)
		signalsMain.forget(win.webContents)
		topicsMain.forget(win.webContents)
	})
	win.webContents.on('render-process-gone', (_event, details) => {
		agentDock.setVisible(false)
		signalsMain.forget(win.webContents)
		topicsMain.forget(win.webContents)
		if (screenshotPath || profileSwitchAttestationMode) return
		const recovering = rendererCrashRecovery.recover(win.webContents, details)
		console.error(
			recovering
				? `[helm] Renderer exited (${details.reason}, code ${details.exitCode}); detaching PTY clients and reloading.`
				: `[helm] Renderer exited (${details.reason}, code ${details.exitCode}); automatic recovery is unavailable.`,
		)
	})
	win.on('closed', () => {
		agentDock.setVisible(false)
		cancelShortcutRecorder()
		if (mainWindow === win) mainWindow = null
		killAllPtyClients()
	})
	// Quit/close buffer flush: serialize every tab's screen BEFORE the renderer
	// (and its xterm instances) is torn down — dtach preserves processes, not
	// screens, so this snapshot is what the next launch paints. Intercept once,
	// flush (bounded), then resume the close/quit that was interrupted.
	let buffersFlushed = false
	win.on('close', event => {
		if (buffersFlushed) return
		event.preventDefault()
		void flushRendererBuffers(win, BUFFER_FLUSH_TIMEOUT_MS).then(() => {
			buffersFlushed = true
			if (win.isDestroyed()) return
			if (quitRequested) app.quit()
			else win.close()
		})
	})
	if (screenshotPath) {
		captureScreenshot(win, screenshotPath)
		// showInactive: window must paint for capturePage, but never steal focus.
		win.once('ready-to-show', () => win.showInactive())
	} else if (profileSwitchAttestationMode) {
		// Never surface or focus the branded canary window. BrowserWindow still has
		// real bounds and backgroundThrottling=false, so xterm can render evidence.
	} else {
		trackWindowState(win)
		win.once('ready-to-show', () => win.show())
	}
	// A helm:// deep link may land before the renderer is up (cold start).
	win.webContents.on('did-finish-load', () => {
		flushPendingOpenItem(win, rendererProfileEpoch)
		flushPendingOpenTopic(win)
		if (!profileSwitchAttestationMode) {
			restoreScheduledAdoptions(sessionProfileToken())
			warmTerminals.ensure()
		}
	})
	// Native macOS three-finger swipe (System Settings "Swipe between pages"):
	// swiping right = back, left = forward — same channel as the Go menu.
	win.on('swipe', (_event, direction) => {
		if (direction === 'right') win.webContents.send('nav:go', 'back')
		else if (direction === 'left') win.webContents.send('nav:go', 'forward')
	})
	// Mice that report back/forward as app commands (renderer also handles
	// plain button-3/4 pointer events itself).
	win.on('app-command', (_event, command) => {
		if (command === 'browser-backward') win.webContents.send('nav:go', 'back')
		else if (command === 'browser-forward') win.webContents.send('nav:go', 'forward')
	})
	void win.loadFile(path.join(__dirname, 'index.html'))
	mainWindow = win
	return win
}

async function syncProfilesFromDaemon(): Promise<void> {
	const result = await helmBridge.listProfiles()
	if (result.error !== undefined) return
	authoritativeProfilesState = result.data
	appProfiles.applyDaemonState(result.data)
	sessionProfileId = result.data.activeProfileId
	sessions.configureSessionProfile(sessionProfileId)
}

const PROFILE_WINDOW_LOAD_TIMEOUT_MS = 15_000

function reloadOrCreateWindowForProfile(epoch: number): Promise<void> {
	rendererProfileEpoch = epoch
	return reloadOrCreateProfileWindow({
		existing: mainWindow,
		createWindow,
		epoch,
		currentEpoch: () => rendererProfileEpoch,
		onLoaded: () => {
			const win = mainWindow
			if (win && !win.isDestroyed()) flushPendingOpenItem(win, epoch)
		},
		timeoutMs: PROFILE_WINDOW_LOAD_TIMEOUT_MS,
	})
}

function installSessionNamespace(profileId: string): void {
	// This is deliberately the only mutable-namespace install seam. It runs
	// while admission is closed; a failure leaves external IPC fail-closed.
	sessionProfileId = profileId
	sessions.configureSessionProfile(profileId)
	sessionSupport = undefined
}

function createProfileSwitchCoordinator(): ProfileSwitchCoordinator {
	return new ProfileSwitchCoordinator({
		currentState: () => authoritativeProfilesState,
		listProfiles: () => helmBridge.listProfiles(),
		beginRunContextDrain: () =>
			documentReviewWindows.hasDirty() ? { ok: false } : runContextWindows.beginProfileSwitchDrain(),
		flushBuffers: async () => {
			await documentReviewWindows.closeForProfileSwitch()
			if (mainWindow && !mainWindow.isDestroyed()) await flushRendererBuffers(mainWindow, BUFFER_FLUSH_TIMEOUT_MS)
		},
		beginFence: target => helmBridge.beginProfileSwitch(target),
		advanceLocalGeneration: () => {
			sessionProfileGeneration += 1
		},
		restorePrecommitGeneration: () => {
			sessionProfileGeneration -= 1
		},
		activateDaemon: target => helmBridge.activateProfile(target),
		installAuthoritativeState: state => {
			authoritativeProfilesState = state
			appProfiles.applyDaemonState(state)
		},
		closeSessionIpc: () => {
			sessionIpcAdmissionOpen = false
			cancelShortcutRecorder()
		},
		flushOldRegistryBestEffort: () => sessionSupport?.registry.flush(),
		detachOldClients: () => {
			killAllPtyClients()
			sessionSupport = undefined
		},
		installSessionNamespace,
		openSessionIpc: () => {
			sessionIpcAdmissionOpen = true
		},
		reloadOrCreateWindow: reloadOrCreateWindowForProfile,
		queueOrDeliverItem: (itemId, epoch) => deliverOpenItem(itemId, epoch),
		refreshMenuBestEffort: buildMenu,
		log: (message, detail) => console.warn(`[helm] ${message}`, detail ?? ''),
	})
}

function activateProfile(profileId: string, openItemId?: string): Promise<HelmResult<ProfileActivationResult>> {
	// The daemon's active profile is global; a dev instance must not switch the operator's.
	if (!launchPolicy.daemonWrites) return Promise.resolve({ error: SIDE_BY_SIDE_READ_ONLY_ERROR, status: 403 })
	if (terminalTransferMain?.isBusy()) return Promise.resolve({ error: 'A terminal transfer is in progress.' })
	if (!profileSwitchCoordinator) return Promise.resolve({ error: 'Helm is still starting.' })
	return profileSwitchCoordinator.switchTo(profileId, openItemId)
}

interface ProfileSwitchAttestationEvidence {
	schemaVersion: 1
	result: 'passed' | 'failed'
	platform: string
	startedAt: string
	finishedAt: string
	marker: string
	paths: {
		userDataDir: string
		socketRoot: string
		homeDir: string
		workSocket: string | null
		targetSocketDir: string | null
	}
	daemon: {
		baseUrl: string
		activationCalls: string[]
		readyProfiles: string[]
		mixedSnapshotObserved: boolean
		snapshotObservations: Array<{
			expectedProfileId: string
			snapshotProfileId: string | null
			authoritativeProfileId: string
			itemProfileIds: string[]
		}>
	}
	window: {
		activationPolicyProhibited: boolean
		everShown: boolean
		everFocused: boolean
		visibleAtStart: boolean
		focusedAtStart: boolean
		visibleAtEnd: boolean
		focusedAtEnd: boolean
		before: { browserWindowId: number; webContentsId: number } | null
		after: { browserWindowId: number; webContentsId: number } | null
		sameBrowserWindow: boolean
		sameWebContents: boolean
		reloadCount: number
	}
	workSession: {
		sessionId: string | null
		socketPath: string | null
		socketProbeBefore: sessions.SocketProbe | null
		socketProbeAfter: sessions.SocketProbe | null
		socketExistsAfter: boolean
		masterHolderPidsBefore: number[]
		masterHolderPidsAfter: number[]
		preservedMasterPids: number[]
		oldAttachClientPid: number | null
		oldAttachClientDetached: boolean
		newAttachClientPid: number | null
		newAttachClientAlive: boolean
		attachClientReplaced: boolean
	}
	buffer: {
		snapshotContainsMarkerAfterFlush: boolean
		snapshotContainsMarkerAfterReturn: boolean
		rendererMarkerVisibleAfterReturn: boolean
		restoreObservation: 'dom'
	}
	assertions: Record<string, boolean>
	error?: string
}

const ATTESTATION_TIMEOUT_MS = 25_000

function attestationError(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function attestationPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function waitForAttestation<T>(label: string, read: () => T | null | Promise<T | null>): Promise<T> {
	const deadline = Date.now() + ATTESTATION_TIMEOUT_MS
	while (Date.now() < deadline) {
		const value = await read()
		if (value !== null) return value
		await new Promise(resolve => setTimeout(resolve, 100))
	}
	throw new Error(`Timed out waiting for ${label}`)
}

function writeAttestationEvidence(file: string, evidence: ProfileSwitchAttestationEvidence): void {
	const resolved = path.resolve(file)
	fs.mkdirSync(path.dirname(resolved), { recursive: true })
	const temporary = `${resolved}.tmp-${process.pid}`
	fs.writeFileSync(temporary, JSON.stringify(evidence, null, 2))
	fs.renameSync(temporary, resolved)
}

/**
 * Flag-gated macOS release canary. It does not add an automation API: its only
 * controls are the normal startup terminal command and production coordinator.
 */
async function runProfileSwitchAttestation(): Promise<void> {
	const marker = profileSwitchAttestationMarker
	if (!profileSwitchAttestationPath || !marker)
		throw new Error('Profile-switch attestation requires an evidence path and marker.')
	const evidence: ProfileSwitchAttestationEvidence = {
		schemaVersion: 1,
		result: 'failed',
		platform: process.platform,
		startedAt: new Date().toISOString(),
		finishedAt: '',
		marker,
		paths: {
			userDataDir: app.getPath('userData'),
			socketRoot: process.env.HELM_SOCKET_DIR ?? '',
			homeDir: process.env.HOME ?? '',
			workSocket: null,
			targetSocketDir: null,
		},
		daemon: {
			baseUrl: daemonUrl,
			activationCalls: [],
			readyProfiles: [],
			mixedSnapshotObserved: false,
			snapshotObservations: [],
		},
		window: {
			activationPolicyProhibited: attestationActivationPolicyProhibited,
			everShown: false,
			everFocused: false,
			visibleAtStart: false,
			focusedAtStart: false,
			visibleAtEnd: false,
			focusedAtEnd: false,
			before: null,
			after: null,
			sameBrowserWindow: false,
			sameWebContents: false,
			reloadCount: 0,
		},
		workSession: {
			sessionId: null,
			socketPath: null,
			socketProbeBefore: null,
			socketProbeAfter: null,
			socketExistsAfter: false,
			masterHolderPidsBefore: [],
			masterHolderPidsAfter: [],
			preservedMasterPids: [],
			oldAttachClientPid: null,
			oldAttachClientDetached: false,
			newAttachClientPid: null,
			newAttachClientAlive: false,
			attachClientReplaced: false,
		},
		buffer: {
			snapshotContainsMarkerAfterFlush: false,
			snapshotContainsMarkerAfterReturn: false,
			rendererMarkerVisibleAfterReturn: false,
			restoreObservation: 'dom',
		},
		assertions: {},
	}
	const observeDaemonSnapshot = (expectedProfileId: string): void => {
		const snapshot = helmBridge.getSnapshot()
		const snapshotProfileId = snapshot.status?.profile?.id ?? null
		const itemProfileIds = [
			...new Set((snapshot.items ?? []).map(item => item.profileId).filter((id): id is string => id !== undefined)),
		]
		const authoritativeProfileId = authoritativeProfilesState.activeProfileId
		const mixed =
			snapshotProfileId !== expectedProfileId ||
			authoritativeProfileId !== expectedProfileId ||
			snapshot.items === null ||
			itemProfileIds.some(id => id !== snapshotProfileId)
		evidence.daemon.snapshotObservations.push({
			expectedProfileId,
			snapshotProfileId,
			authoritativeProfileId,
			itemProfileIds,
		})
		evidence.daemon.mixedSnapshotObserved ||= mixed
		if (mixed) throw new Error(`Mixed daemon snapshot observed while expecting ${expectedProfileId}.`)
	}
	try {
		if (process.platform !== 'darwin') throw new Error('Profile-switch attestation requires macOS.')
		const win = await waitForAttestation('initial BrowserWindow', () => (mainWindow?.isDestroyed() ? null : mainWindow))
		evidence.window.before = {
			browserWindowId: win.id,
			webContentsId: win.webContents.id,
		}
		evidence.window.visibleAtStart = win.isVisible()
		evidence.window.focusedAtStart = win.isFocused()
		await waitForAttestation('initial renderer load', () => (!win.webContents.isLoading() ? true : null))
		// Start counting only after the startup document settled; the two profile
		// transitions below must account for exactly two same-webContents reloads.
		win.webContents.on('did-finish-load', () => {
			evidence.window.reloadCount += 1
		})
		const initial = await waitForAttestation('Work dtach client', () => {
			for (const entry of ptys.values()) if (entry.sessionId !== null) return entry
			return null
		})
		const sessionId = initial.sessionId
		if (!sessionId) throw new Error('Initial terminal was not session-backed.')
		const support = getSessionSupport()
		if (!support) throw new Error('dtach session support is unavailable.')
		const workSocket = sessions.socketPath(sessionId)
		evidence.paths.workSocket = workSocket
		evidence.workSession.sessionId = sessionId
		evidence.workSession.socketPath = workSocket
		await waitForAttestation('marker snapshot after normal renderer flush', async () => {
			await flushRendererBuffers(win, BUFFER_FLUSH_TIMEOUT_MS)
			return support.buffers.read(sessionId)?.includes(marker) ? true : null
		})
		evidence.buffer.snapshotContainsMarkerAfterFlush = true
		evidence.workSession.socketProbeBefore = await sessions.probeSocket(workSocket)
		evidence.workSession.masterHolderPidsBefore = await sessions.pidsHoldingSocket(workSocket)
		evidence.workSession.oldAttachClientPid = initial.proc.pid
		if (!attestationPidAlive(initial.proc.pid)) throw new Error('Initial dtach attach client is not alive.')

		const targetId = 'profile-aaaaaaaaaaaa'
		const target = await activateProfile(targetId)
		if (target.error !== undefined) throw new Error(`A → B activation failed: ${target.error}`)
		evidence.daemon.readyProfiles.push(authoritativeProfilesState.activeProfileId)
		observeDaemonSnapshot(targetId)
		evidence.paths.targetSocketDir = sessions.socketDir()
		await waitForAttestation('old Work attach client to detach', () =>
			initial.proc.pid !== undefined && !attestationPidAlive(initial.proc.pid) ? true : null,
		)
		evidence.workSession.oldAttachClientDetached = true
		if ((await sessions.probeSocket(workSocket)) !== 'live') throw new Error('Work dtach socket did not survive A → B.')

		const returned = await activateProfile('work')
		if (returned.error !== undefined) throw new Error(`B → A activation failed: ${returned.error}`)
		evidence.daemon.readyProfiles.push(authoritativeProfilesState.activeProfileId)
		observeDaemonSnapshot('work')
		const returnedEntry = await waitForAttestation('reattached Work dtach client', () => {
			for (const entry of ptys.values()) if (entry.sessionId === sessionId) return entry
			return null
		})
		await waitForAttestation('reattached Work client to become live', () =>
			attestationPidAlive(returnedEntry.proc.pid) ? true : null,
		)
		evidence.window.after = {
			browserWindowId: win.id,
			webContentsId: win.webContents.id,
		}
		evidence.window.visibleAtEnd = win.isVisible()
		evidence.window.focusedAtEnd = win.isFocused()
		evidence.window.everShown = attestationWindowEverShown
		evidence.window.everFocused = attestationWindowEverFocused
		evidence.workSession.newAttachClientPid = returnedEntry.proc.pid
		evidence.workSession.newAttachClientAlive = true
		evidence.workSession.attachClientReplaced = returnedEntry.proc.pid !== initial.proc.pid
		evidence.workSession.socketProbeAfter = await sessions.probeSocket(workSocket)
		evidence.workSession.socketExistsAfter = fs.existsSync(workSocket)
		evidence.workSession.masterHolderPidsAfter = await sessions.pidsHoldingSocket(workSocket)
		evidence.workSession.preservedMasterPids = evidence.workSession.masterHolderPidsBefore.filter(
			pid => pid !== initial.proc.pid && attestationPidAlive(pid),
		)
		evidence.buffer.snapshotContainsMarkerAfterReturn =
			getSessionSupport()?.buffers.read(sessionId)?.includes(marker) === true
		evidence.buffer.rendererMarkerVisibleAfterReturn = await waitForAttestation(
			'marker in reloaded terminal DOM',
			async () => {
				const found = await win.webContents.executeJavaScript(
					`(() => { const marker = ${JSON.stringify(marker)}; const nodes = document.querySelectorAll('.xterm-screen, .xterm-accessibility, .xterm-accessibility-tree, .xterm-rows, [aria-label]'); return [...nodes].some(node => (node.textContent || node.getAttribute('aria-label') || '').includes(marker)) || document.body.innerText.includes(marker) })()`,
					true,
				)
				return found ? true : null
			},
		)
		evidence.window.sameBrowserWindow = evidence.window.before.browserWindowId === evidence.window.after.browserWindowId
		evidence.window.sameWebContents = evidence.window.before.webContentsId === evidence.window.after.webContentsId
		evidence.assertions = {
			sameBrowserWindow: evidence.window.sameBrowserWindow,
			sameWebContents: evidence.window.sameWebContents,
			workSocketLive:
				evidence.workSession.socketProbeBefore === 'live' && evidence.workSession.socketProbeAfter === 'live',
			workMasterSurvived: evidence.workSession.preservedMasterPids.length > 0,
			oldAttachDetached: evidence.workSession.oldAttachClientDetached,
			newAttachReattached: evidence.workSession.newAttachClientAlive && evidence.workSession.attachClientReplaced,
			bufferPersisted:
				evidence.buffer.snapshotContainsMarkerAfterFlush && evidence.buffer.snapshotContainsMarkerAfterReturn,
			bufferRestoredInRenderer: evidence.buffer.rendererMarkerVisibleAfterReturn,
			activationOrder: evidence.daemon.readyProfiles.join(',') === `${targetId},work`,
			noMixedSnapshot: !evidence.daemon.mixedSnapshotObserved && evidence.daemon.snapshotObservations.length === 2,
			namespaceIsolation:
				evidence.paths.targetSocketDir !== null && evidence.paths.targetSocketDir !== path.dirname(workSocket),
			privateLaunchPaths:
				profileSwitchAttestationLaunch !== null &&
				evidence.paths.userDataDir === profileSwitchAttestationLaunch.userDataDir &&
				evidence.paths.socketRoot === profileSwitchAttestationLaunch.socketRoot &&
				evidence.paths.homeDir === profileSwitchAttestationLaunch.homeDir,
			windowNeverActivated:
				evidence.window.activationPolicyProhibited &&
				!evidence.window.everShown &&
				!evidence.window.everFocused &&
				!evidence.window.visibleAtStart &&
				!evidence.window.focusedAtStart &&
				!evidence.window.visibleAtEnd &&
				!evidence.window.focusedAtEnd,
		}
		if (!Object.values(evidence.assertions).every(Boolean))
			throw new Error('One or more profile-switch assertions failed.')
		evidence.result = 'passed'
	} catch (error) {
		evidence.error = attestationError(error)
	} finally {
		evidence.window.everShown = attestationWindowEverShown
		evidence.window.everFocused = attestationWindowEverFocused
		const currentWindow = mainWindow
		if (currentWindow && !currentWindow.isDestroyed()) {
			evidence.window.visibleAtEnd = currentWindow.isVisible()
			evidence.window.focusedAtEnd = currentWindow.isFocused()
		}
		if (
			evidence.window.everShown ||
			evidence.window.everFocused ||
			evidence.window.visibleAtEnd ||
			evidence.window.focusedAtEnd
		) {
			evidence.result = 'failed'
			evidence.error = 'Attestation BrowserWindow became visible or focused.'
		}
		evidence.finishedAt = new Date().toISOString()
		writeAttestationEvidence(profileSwitchAttestationPath, evidence)
	}
	if (evidence.result !== 'passed') throw new Error(evidence.error ?? 'Profile-switch attestation failed.')
}

function profileMenu(): Electron.MenuItemConstructorOptions {
	const state = appProfiles.getState()
	return {
		label: 'Profile',
		submenu: state.profiles
			.filter(profile => profile.archivedAt === null)
			.map(profile => ({
				label: profile.name,
				type: 'radio' as const,
				checked: profile.id === state.activeProfileId,
				click: () => {
					void activateProfile(profile.id).then(result => {
						if (result.error === undefined) return
						void dialog.showMessageBox({
							type: 'warning',
							message: 'Could not switch profiles',
							detail: result.error,
						})
					})
				},
			})),
	}
}

function buildMenu(): void {
	const send =
		(channel: string, ...args: unknown[]) =>
		() =>
			mainWindow?.webContents.send(channel, ...args)
	const bindings = currentTerminalPreferences.shortcuts
	const closeFocused = (target: ShortcutTarget | null = focusedTarget()) => {
		if (!target) return
		if ('review' in target) documentReviewWindows.closeViewOf(target.review)
		else if (target.window !== mainWindow) target.window.close()
		else mainWindow?.webContents.send('tab:close')
	}
	menuShortcutHandlers = {
		newTerminal: send('tab:new'),
		closeFocused,
		moveTerminalToBackground: send('tab:background'),
		previousTerminal: send('tab:previous'),
		nextTerminal: send('tab:next'),
		fontBigger: send('font:step', 1),
		fontSmaller: send('font:step', -1),
		fontReset: send('font:step', 0),
		sidebarBack: send('nav:go', 'back'),
		sidebarForward: send('nav:go', 'forward'),
	}
	const menuItem = (label: string, action: keyof typeof bindings): Electron.MenuItemConstructorOptions => {
		const binding = bindings[action][0]
		return {
			label,
			...(binding ? { accelerator: electronAccelerator(binding), registerAccelerator: false } : {}),
			click: () => {
				const target = focusedTarget()
				if (!target) return
				const route = routeShortcut(
					shortcutWindowKind(target),
					action,
					{ code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
					process.platform,
				)
				if (route.kind !== 'pass' && route.kind !== 'swallow') runShortcutRoute(target, route)
			},
		}
	}
	// A reload drops a document window's bound caller state and memory-only threads, so only the cockpit reloads.
	const reload = (force: boolean): Electron.MenuItemConstructorOptions => ({
		label: force ? 'Force Reload' : 'Reload',
		accelerator: force ? 'CmdOrCtrl+Shift+R' : 'CmdOrCtrl+R',
		click: () => {
			// BrowserWindow.getFocusedWindow() is null while a document window (a BaseWindow) is focused.
			const target = BrowserWindow.getFocusedWindow()
			if (!target) return
			if (force) target.webContents.reloadIgnoringCache()
			else target.webContents.reload()
		},
	})
	const template: Electron.MenuItemConstructorOptions[] = [
		...(process.platform === 'darwin' ? [macApplicationMenu(profileMenu())] : [profileMenu()]),
		{
			label: 'File',
			submenu: [
				{
					label: 'Open document…',
					// No accelerator: macOS ignores registerAccelerator:false, and a menu ⌘O would also fire in the
					// cockpit, where ⌘O belongs to the agent dock. The shortcut dispatcher runs ⌘O in document windows.
					click: () => {
						void documentReviewWindows.chooseFileFromMenu(documentReviewWindows.focused()?.contents ?? undefined)
					},
				},
			],
		},
		{
			label: 'Shell',
			submenu: [
				menuItem('New Terminal', 'newTerminal'),
				menuItem('Close', 'closeFocused'),
				menuItem('Move Terminal to Background', 'moveTerminalToBackground'),
				menuItem('Previous Terminal', 'previousTerminal'),
				menuItem('Next Terminal', 'nextTerminal'),
			],
		},
		{ role: 'editMenu' },
		{
			label: 'View',
			submenu: [
				menuItem('Bigger text', 'fontBigger'),
				menuItem('Smaller text', 'fontSmaller'),
				menuItem('Reset text size', 'fontReset'),
				{ type: 'separator' },
				reload(false),
				reload(true),
				{ role: 'toggleDevTools' },
			],
		},
		{
			label: 'Go',
			submenu: [menuItem('Back', 'sidebarBack'), menuItem('Forward', 'sidebarForward')],
		},
		{ label: 'Window', submenu: [{ role: 'minimize' }] },
	]
	Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

interface SpawnArgs {
	cols: number
	rows: number
	profileToken: string
	/** Restored session to reattach; omitted = create a fresh session. */
	sessionId?: string
}

// Helm is usually launched via `bun run start` / `npm start`, and those
// launchers inject npm_config_*/npm_lifecycle_*/BUN_* vars into our process.
// Passing them into the interactive shell breaks tooling in the user's rc
// files (nvm hard-errors on npm_config_prefix). Inherited terminal-session
// identity is the same class of leak: it makes Helm shells restore a parent
// Terminal.app session. Spawn shells with a scrubbed environment instead.
function shellEnv(): Record<string, string> {
	const env: Record<string, string> = {}
	const agentSessionEnv = agentSessionEnvFilter(process.env)
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue
		if (key.startsWith('npm_') || key.startsWith('BUN_') || key === 'NODE_ENV' || key === 'INIT_CWD') continue
		// The dev instance's own launch knobs must not leak into Helms/CLIs started from its terminals.
		if (sideBySideLaunch && (key === SIDE_BY_SIDE_ENV || key === 'HELM_SOCKET_DIR' || key === 'HELM_AGENT_DOCK_DIR'))
			continue
		// A Helm started from an agent session (Claude Code, Codex, an Okena pane) must not make its
		// terminals look like that session's children: claude there would run as a child session
		// (no Remote Control) against the parent's ANTHROPIC_BASE_URL proxy, the Claude hooks preload
		// would skip it, and `helm dock watch` would register the launcher's session.
		// main scrubs process.env at startup too; this keeps shells clean whatever set it later.
		if (agentSessionEnv(key, value)) continue
		// Inherited terminal-session identity makes every new shell restore and save
		// the parent Terminal.app/iTerm session. That is slow and wrong for Helm.
		if (
			key === 'TERM_SESSION_ID' ||
			key === 'TERM_PROGRAM_VERSION' ||
			key === 'ITERM_SESSION_ID' ||
			key === 'WEZTERM_PANE' ||
			key === 'WT_SESSION' ||
			key === 'KONSOLE_DBUS_SESSION' ||
			key === 'VSCODE_INJECTION' ||
			key === 'VSCODE_SHELL_INTEGRATION'
		)
			continue
		env[key] = value
	}
	env.TERM_PROGRAM = 'Helm'
	env.SHELL_SESSIONS_DISABLE = '1'
	// Non-secret capability hint: the explicitly installed global Pi extension
	// stays inert everywhere except an ordinary Helm terminal shell.
	env.HELM_TERMINAL_AGENT_STATUS = '1'
	// `helm dock` in a dev-instance terminal targets the dev spool, not the operator's.
	if (sideBySideLaunch) env.HELM_AGENT_DOCK_DIR = path.join(app.getPath('userData'), 'agent-dock')
	return env
}

/** Both ordinary spawn sites: scrubbed shell env, Helm terminal identity and (dtach terminals) the Claude hub's. */
function terminalEnv(sessionId: string | null, support: SessionSupport | null): Record<string, string> {
	const identity = sessionId && support ? { sessionId, registryFile: support.registry.filePath } : null
	return agentDock.terminalEnvironment(remoteTerminalEnvironment(shellEnv(), identity), identity?.sessionId ?? null)
}

const scheduledOpenAcks = new Map<number, { resolve(opened: boolean): void; timer: NodeJS.Timeout }>()

/** Main-to-current-renderer open, fenced by both sender and profile token. */
function openScheduledRenderer(terminal: import('./shared').ScheduledTerminalOpen): Promise<boolean> {
	const win = mainWindow
	const token = sessionProfileToken()
	if (!win || win.isDestroyed() || !sessionIpcAdmissionOpen) return Promise.resolve(false)
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			scheduledOpenAcks.delete(terminal.ptyId)
			resolve(false)
		}, 30_000)
		scheduledOpenAcks.set(terminal.ptyId, {
			resolve: opened => {
				clearTimeout(timer)
				resolve(opened)
			},
			timer,
		})
		win.webContents.send('scheduled-adoption:open', terminal, token)
	})
}

/** Spawn only a lowercase dtach attach client. It cannot create/rebind a master. */
async function attachScheduledPty(input: {
	sessionId: string
	ownership: ScheduledSessionOwnership
	descriptor: { socketPath: string; mode: 'attach-existing'; redraw: 'winch' }
}): Promise<{ ptyId: number }> {
	if (!acceptsSessionIpcToken(sessionProfileToken()) || input.ownership.profileId !== sessionProfileId)
		throw new Error('Scheduled session profile changed')
	const support = getSessionSupport()
	if (!support) throw new Error('Persistent terminal support is unavailable')
	const expectedSocket = scheduledSocketPath(input.ownership.profileId, scheduledSessionId(input.ownership.runId))
	if (
		input.descriptor.socketPath !== expectedSocket ||
		input.descriptor.mode !== 'attach-existing' ||
		input.descriptor.redraw !== 'winch'
	)
		throw new Error('Scheduled attach descriptor is invalid')
	const ptyId = nextPtyId++
	const token = sessionProfileToken()
	const proc = pty.spawn(support.dtach, scheduledDtachAttachArgs(expectedSocket), {
		name: 'xterm-256color',
		cols: 80,
		rows: 24,
		cwd: os.homedir(),
		env: shellEnv(),
	})
	const entry: PtyEntry = {
		proc,
		sessionId: input.sessionId,
		backing: 'run-owned',
		profileToken: token,
		ready: false,
		pendingOutput: [],
	}
	ptys.set(ptyId, entry)
	proc.onData(data => {
		if (!entry.ready) {
			entry.pendingOutput.push(data)
			return
		}
		sendToLiveRenderer(mainWindow?.webContents, 'pty:data', ptyId, data, token)
	})
	proc.onExit(({ exitCode }) => {
		const selfExit = ptys.has(ptyId)
		ptys.delete(ptyId)
		if (selfExit) {
			if (entry.ready) void scheduledAdoption?.terminalExited(input.sessionId, input.ownership)
			sendToLiveRenderer(mainWindow?.webContents, 'pty:exit', ptyId, exitCode, token)
		}
	})
	return { ptyId }
}

function detachScheduledPty(ptyId: number): void {
	const entry = ptys.get(ptyId)
	if (!entry || entry.backing !== 'run-owned') return
	ptys.delete(ptyId)
	try {
		entry.proc.kill()
	} catch {
		// Only the attach client is ours; never infer or signal the scheduled master.
	}
}

const scheduledRegistryAdapter = {
	registerRunOwned(sessionId: string, ownership: ScheduledSessionOwnership): boolean {
		return transferStorageForProfile(ownership.profileId)?.registry.registerRunOwned(sessionId, ownership) ?? false
	},
	markRunOwnedClosePending(sessionId: string, ownership: ScheduledSessionOwnership): boolean {
		return (
			transferStorageForProfile(ownership.profileId)?.registry.markRunOwnedClosePending(sessionId, ownership) ?? false
		)
	},
	removeRunOwned(sessionId: string, ownership: ScheduledSessionOwnership): boolean {
		const storage = transferStorageForProfile(ownership.profileId)
		if (!storage?.registry.removeRunOwned(sessionId, ownership)) return false
		storage.buffers.remove(sessionId)
		return true
	},
	listRunOwned() {
		return (getSessionSupport()?.registry.listRunOwned() ?? []).map(entry => ({
			sessionId: entry.sessionId,
			ownership: entry.ownership,
			closePending: entry.meta.scheduledClosePending === true,
			restored: {
				sessionId: entry.sessionId,
				title: entry.meta.lastTitle ?? null,
				customName: entry.meta.customName ?? null,
				parked: entry.meta.parked === true,
				groupId: entry.meta.groupId ?? null,
				agentRunning: entry.meta.agentRunning === true,
				agentAttention: entry.meta.agentAttention === true,
				placementEligible: true,
			},
		}))
	},
}

// Renderer may request a durable attention row, but never an attach descriptor
// or authority. The captured token and sender fence prevent late/old renderers
// from adopting into a newly activated profile; main mints both opaque UUIDs.
ipcMain.handle(
	'daemon:scheduled:open-terminal',
	async (event, profileId: unknown, runId: unknown, revision: unknown, profileToken: unknown) => {
		if (
			event.sender !== mainWindow?.webContents ||
			!sessionIpcGate.allows(profileToken) ||
			typeof profileId !== 'string' ||
			typeof runId !== 'string' ||
			typeof revision !== 'number' ||
			!Number.isInteger(revision) ||
			profileId !== sessionProfileId ||
			!scheduledAdoption
		)
			return { error: 'Scheduled terminal is unavailable in the current profile.', status: 409 }
		const result = await scheduledAdoption.adopt({
			profileId,
			runId,
			revision,
			adoptionId: randomUUID(),
			adopter: randomUUID(),
			profileToken: String(profileToken),
		})
		return result.status === 'completed' || result.status === 'ambiguous'
			? { data: { status: result.status } }
			: { error: 'Scheduled terminal could not be opened.', status: 409 }
	},
)

ipcMain.handle(
	'scheduled-adoption:opened',
	(event, ptyId: unknown, sessionId: unknown, profileToken: unknown, opened: unknown) => {
		const validPtyId = typeof ptyId === 'number' ? ptyId : null
		const ack = validPtyId === null ? undefined : scheduledOpenAcks.get(validPtyId)
		const entry = validPtyId === null ? undefined : ptys.get(validPtyId)
		if (
			validPtyId === null ||
			!ack ||
			!entry ||
			entry.backing !== 'run-owned' ||
			entry.sessionId !== sessionId ||
			!sessionIpcGate.allows(profileToken) ||
			event.sender !== mainWindow?.webContents
		)
			return false
		scheduledOpenAcks.delete(validPtyId)
		if (opened !== true) {
			ack.resolve(false)
			return false
		}
		entry.ready = true
		for (const data of entry.pendingOutput.splice(0))
			sendToLiveRenderer(mainWindow?.webContents, 'pty:data', validPtyId, data, entry.profileToken)
		ack.resolve(true)
		return true
	},
)

agentDock.registerIpc(ipcMain)
signalsMain.registerIpc(ipcMain)
topicsMain.registerIpc(ipcMain)

ipcMain.handle('external:open', async (event, value: unknown, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken) || event.sender !== mainWindow?.webContents) return false
	const href = parseExternalHttpUrl(value)
	if (!href) return false
	try {
		await shell.openExternal(href)
		return true
	} catch {
		return false
	}
})

function requireCurrentTerminalPreferencesSender(event: IpcMainInvokeEvent, profileToken: unknown): BrowserWindow {
	sessionIpcGate.require(profileToken)
	const win = mainWindow
	if (!win || win.isDestroyed() || event.sender !== win.webContents)
		throw new Error('Terminal settings are unavailable.')
	return win
}

function publishTerminalPreferences(snapshot: ReturnType<TerminalPreferencesStore['snapshot']>): void {
	currentTerminalPreferences = snapshot
	buildMenu()
	mainWindow?.webContents.send('terminal-preferences:changed', snapshot, sessionProfileToken())
	runContextWindows.publishShortcutSaveBindings(snapshot.shortcuts.runContextSave, sessionProfileToken())
}

ipcMain.handle('terminal-preferences:get', (event, profileToken: unknown) => {
	requireCurrentTerminalPreferencesSender(event, profileToken)
	return terminalPreferences.snapshot()
})

ipcMain.handle('terminal-preferences:update', (event, update: TerminalPreferencesUpdate, profileToken: unknown) => {
	requireCurrentTerminalPreferencesSender(event, profileToken)
	const snapshot = terminalPreferences.update(update)
	publishTerminalPreferences(snapshot)
	return snapshot
})

ipcMain.handle('terminal-preferences:reset-shortcuts', (event, revision: unknown, profileToken: unknown) => {
	requireCurrentTerminalPreferencesSender(event, profileToken)
	if (!Number.isSafeInteger(revision)) throw new Error('Invalid terminal preferences revision.')
	const snapshot = terminalPreferences.resetShortcuts(revision as number)
	publishTerminalPreferences(snapshot)
	return snapshot
})

ipcMain.handle('terminal-preferences:record-shortcut', async (event, profileToken: unknown) => {
	const win = requireCurrentTerminalPreferencesSender(event, profileToken)
	const recorded = await recordShortcut(win)
	// A reload/profile switch/blur may have completed the recorder late.
	if (!sessionIpcGate.allows(profileToken) || event.sender !== mainWindow?.webContents) return null
	return recorded
})

ipcMain.on('terminal-preferences:cancel-recorder', (event, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken) || event.sender !== mainWindow?.webContents) return
	cancelShortcutRecorder()
})

ipcMain.handle('terminal-preferences:choose', async (event, profileToken: unknown) => {
	const win = requireCurrentTerminalPreferencesSender(event, profileToken)
	const current = terminalPreferences.snapshot()
	const result = await dialog.showOpenDialog(win, {
		title: 'Choose terminal starting folder',
		defaultPath: current.effectiveCwd,
		properties: ['openDirectory', 'createDirectory'],
	})
	// A profile switch reloads the renderer while the native dialog may still be
	// open. Re-authenticate after the await so that stale renderer authority can
	// never persist a late choice, even though this preference is global.
	requireCurrentTerminalPreferencesSender(event, profileToken)
	if (result.canceled || !result.filePaths[0]) return null
	const snapshot = terminalPreferences.setDefaultCwd(result.filePaths[0])
	publishTerminalPreferences(snapshot)
	warmTerminals.discard()
	warmTerminals.ensure()
	return snapshot
})

ipcMain.handle('terminal-preferences:reset', (event, profileToken: unknown) => {
	requireCurrentTerminalPreferencesSender(event, profileToken)
	const snapshot = terminalPreferences.resetDefaultCwd()
	publishTerminalPreferences(snapshot)
	warmTerminals.discard()
	warmTerminals.ensure()
	return snapshot
})

function requireCurrentAgentIntegrationsSender(event: IpcMainInvokeEvent, profileToken: unknown): void {
	sessionIpcGate.require(profileToken)
	if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents)
		throw new Error('Agent integrations are unavailable.')
}

/** Remote authority is global, but stale profile renderers/subframes still have
 * no authority to read local credentials, open native dialogs, or mutate it. */
function requireCurrentRemotePairingSender(event: IpcMainInvokeEvent, profileToken: unknown): BrowserWindow {
	return requireRemotePairingSender(
		event,
		profileToken,
		token => sessionIpcGate.require(token),
		() => mainWindow,
	)
}

function remotePairingError(error: unknown): string {
	const message = error instanceof Error ? error.message : ''
	return message === 'Enter a device name.' || message === 'Device names must be 1 to 80 characters.'
		? message
		: 'Helm Remote could not complete this operation. Retry from Remote settings.'
}

function publicAgentIntegrationSnapshot(
	snapshot: Awaited<ReturnType<PiAgentStatusIntegration['status']>>,
): PiAgentStatusIntegrationSnapshot {
	return { status: snapshot.status, message: snapshot.message }
}

ipcMain.handle('agent-integrations:pi-status', async (event, profileToken: unknown) => {
	requireCurrentAgentIntegrationsSender(event, profileToken)
	const result = await piAgentStatusIntegration.status()
	requireCurrentAgentIntegrationsSender(event, profileToken)
	return publicAgentIntegrationSnapshot(result)
})

ipcMain.handle('remote-pairing:status', async (event, profileToken: unknown) => {
	const isCurrent = () => {
		try {
			requireCurrentRemotePairingSender(event, profileToken)
			return true
		} catch {
			return false
		}
	}
	requireCurrentRemotePairingSender(event, profileToken)
	const snapshot = await remotePairing.status(isCurrent)
	requireCurrentRemotePairingSender(event, profileToken)
	return snapshot
})

ipcMain.handle('remote-pairing:pair', async (event, label: unknown, profileToken: unknown) => {
	if (!launchPolicy.remotePairingWrites) return { kind: 'error' as const, message: SIDE_BY_SIDE_READ_ONLY_ERROR }
	const isCurrent = () => {
		try {
			requireCurrentRemotePairingSender(event, profileToken)
			return true
		} catch {
			return false
		}
	}
	const win = requireCurrentRemotePairingSender(event, profileToken)
	try {
		const result = await remotePairing.pair(label, isCurrent, async () => {
			requireCurrentRemotePairingSender(event, profileToken)
			const response = await dialog.showMessageBox(win, {
				type: 'warning',
				buttons: ['Pair device', 'Cancel'],
				defaultId: 1,
				cancelId: 1,
				noLink: true,
				message: 'Pair this device with Helm Remote?',
				detail:
					'This grants this device personal access to read, prompt, interrupt, and answer questionnaires for current and future Pi conversations for 90 days, until revoked. This access is not scoped to the current Helm profile.',
			})
			requireCurrentRemotePairingSender(event, profileToken)
			return response.response === 0
		})
		requireCurrentRemotePairingSender(event, profileToken)
		return result
	} catch (error) {
		requireCurrentRemotePairingSender(event, profileToken)
		return { kind: 'error' as const, message: remotePairingError(error) }
	}
})

ipcMain.handle('remote-pairing:revoke', async (event, deviceId: unknown, profileToken: unknown) => {
	if (!launchPolicy.remotePairingWrites) return { kind: 'error' as const, message: SIDE_BY_SIDE_READ_ONLY_ERROR }
	const isCurrent = () => {
		try {
			requireCurrentRemotePairingSender(event, profileToken)
			return true
		} catch {
			return false
		}
	}
	const win = requireCurrentRemotePairingSender(event, profileToken)
	try {
		const result = await remotePairing.revoke(deviceId, isCurrent, async () => {
			requireCurrentRemotePairingSender(event, profileToken)
			const response = await dialog.showMessageBox(win, {
				type: 'warning',
				buttons: ['Revoke device', 'Cancel'],
				defaultId: 1,
				cancelId: 1,
				noLink: true,
				message: 'Revoke this Remote device?',
				detail: 'The device will lose its personal Remote access immediately. This cannot be undone.',
			})
			requireCurrentRemotePairingSender(event, profileToken)
			return response.response === 0
		})
		requireCurrentRemotePairingSender(event, profileToken)
		return result
	} catch (error) {
		requireCurrentRemotePairingSender(event, profileToken)
		return { kind: 'error' as const, message: remotePairingError(error) }
	}
})

function publishOrdinaryPty(
	event: IpcMainInvokeEvent,
	args: SpawnArgs,
	proc: pty.IPty,
	sessionId: string | null,
	owningProfile: string,
	support: SessionSupport | null,
	prelude?: string,
	attached?: 'created' | 'existing',
	attachPending = false,
): PtySpawnResult {
	const id = nextPtyId++
	ptys.set(id, {
		proc,
		sessionId,
		backing: 'ordinary',
		profileToken: args.profileToken,
		ready: true,
		pendingOutput: [],
		...(attachPending ? { attachPending: true } : {}),
	})
	const contents = event.sender
	let attachOutput = attachPending ? '' : null
	proc.onData(data => {
		if (attachOutput !== null) {
			attachOutput += data
			if (attachOutput.length >= DTACH_ATTACH_CLEAR.length) {
				const entry = ptys.get(id)
				if (entry && attachOutput.startsWith(DTACH_ATTACH_CLEAR)) entry.attachPending = false
				attachOutput = null
			}
		}
		sendToLiveRenderer(contents, 'pty:data', id, data, args.profileToken)
	})
	proc.onExit(({ exitCode }) => {
		// Only a pty still in the map exited ON ITS OWN (shell `exit`, external
		// kill). Every helm-initiated kill — quit detach (killAllPtyClients),
		// hard kill (pty:kill), soft close (session:close-with-grace) — removes
		// the entry BEFORE killing and owns its own session teardown, so it must
		// not be reaped here: quit means detach, and a probe false negative on
		// the way out used to get a LIVE session's socket unlinked (the
		// vanishing-socket bug — quit destroyed what persistence was supposed
		// to keep).
		const selfEntry = ptys.get(id)
		const selfExit = selfEntry !== undefined
		ptys.delete(id)
		// A `dtach -a` client that never attached says nothing about the session: keep its row and snapshot.
		const attachFailed = selfEntry?.attachPending === true && exitCode !== 0
		if (attachFailed && sessionId)
			console.warn(`[helm] terminal ${sessionId}: dtach could not attach (exit ${exitCode}); its session is kept`)
		if (selfExit && !attachFailed && sessionId && support && selfEntry?.backing !== 'run-owned') {
			const sid = sessionId
			if (!ordinarySessionAllowed(sid, owningProfile)) return
			void sessions.reapSessionIfDead(sid).then(dead => {
				if (dead && ordinarySessionAllowed(sid, owningProfile)) {
					support.registry.remove(sid)
					support.buffers.remove(sid)
					claudeTerminalClosed(sid, owningProfile)
				}
			})
		}
		// attachFailed: the exit is the `-a` client's, not the session's (for the coming outage UI; older renderers
		// ignore the extra argument).
		if (!terminalTransferMain?.isSessionBusy(sessionId ?? ''))
			sendToLiveRenderer(
				contents,
				'pty:exit',
				id,
				exitCode,
				args.profileToken,
				...(attachFailed ? [{ attachFailed: true } satisfies PtyExitDetail] : []),
			)
	})
	return { id, sessionId, ...(prelude ? { prelude } : {}), ...(attached ? { attached } : {}) }
}

ipcMain.handle('pty:spawn', async (event, args: SpawnArgs) => {
	sessionIpcGate.require(args.profileToken)
	if (!ordinarySessionAllowed(sessions.isValidSessionId(args.sessionId) ? args.sessionId : undefined))
		throw new Error('Terminal transfer recovery is unresolved.')
	const shell = defaultShell()
	const support = getSessionSupport()
	const owningProfile = sessionProfileId
	const cols = Math.max(2, Math.floor(args.cols) || 80)
	const rows = Math.max(2, Math.floor(args.rows) || 24)
	const cwd = terminalPreferences.snapshot().effectiveCwd
	const restoring = sessions.isValidSessionId(args.sessionId)
	// Decided once per spawn, before any await (terminal-host-main.ts): `host` never falls back to `dtach -A`.
	const routing = terminalHost.routing()
	// A `helm term open` that main gave up on (the CLI was told nothing started): never a plain shell in its place.
	if (restoring && terminalOpener.withdrawn(args.sessionId as string)) throw new Error('This terminal was withdrawn.')
	if (!restoring && support) {
		const claimed = warmTerminals.claim(args.profileToken, cwd)
		if (claimed) {
			const proc = warmPtyBySession.get(claimed.sessionId)
			const warmSocket = warmSocketBySession.get(claimed.sessionId)
			warmPtyBySession.delete(claimed.sessionId)
			warmSocketBySession.delete(claimed.sessionId)
			// Warmed under the other routing (an install or uninstall since): never hand out that kind of master.
			if (!proc || !warmOriginMatches(warmSocket !== undefined, routing)) {
				if (proc) console.log('[helm] dropped a terminal warmed before the terminal host routing changed')
				try {
					claimed.proc.kill()
				} catch {
					// already exited
				}
				void (warmSocket ? sessions.killSessionAt(warmSocket) : sessions.killSession(claimed.sessionId))
			} else {
				support.registry.add(claimed.sessionId)
				const published = publishOrdinaryPty(
					event,
					args,
					proc,
					claimed.sessionId,
					owningProfile,
					support,
					claimed.prelude,
				)
				try {
					proc.resize(cols, rows)
				} catch {
					// The prestarted shell can exit between claim and resize.
				}
				return published
			}
		}
	}
	if (routing === 'host') return spawnHostPty(event, args, support, owningProfile, cols, rows, cwd, restoring)

	// With dtach: the pty child is the dtach CLIENT (`dtach -A <sock> -E -r winch
	// <shell> -l`). `-A` makes one spawn path serve both fresh tabs (creates the
	// session) and restored tabs (attaches to the surviving socket); `-r winch`
	// makes dtach SIGWINCH the program on attach so vim/less repaint after a
	// reattach. See src/sessions.ts for the okena citations.
	let file = shell
	let argv = process.platform === 'win32' ? [] : ['-l']
	let sessionId: string | null = null
	// A restored session whose master is gone (the Mac rebooted) gets a new shell under the old snapshot: the
	// renderer must then turn off the input modes that snapshot replays (mouse tracking, focus reports), or xterm
	// types every mouse move into the new shell and whatever it starts. Only a definite `dead` counts; an unclear
	// probe keeps the restored modes, as for a live reattach.
	let attached: 'created' | 'existing' | undefined
	if (support && restoring) {
		const probe = await sessions.probeSocket(sessions.socketPath(args.sessionId as string))
		sessionIpcGate.require(args.profileToken)
		if (sessionProfileId !== owningProfile || !ordinarySessionAllowed(args.sessionId as string))
			throw new Error('The profile changed while the terminal was restoring.')
		attached = probe === 'dead' ? 'created' : 'existing'
	}
	// `helm term open`: main's own one-shot launch for this fresh id (never anything the renderer sent) runs the
	// CLI's command in the new shell, in the CLI's folder. Every other restore gets the plain login shell.
	const launch = support && restoring ? terminalOpener.take(args.sessionId as string, owningProfile) : null
	if (launch) attached = undefined
	if (support) {
		sessionId = restoring ? (args.sessionId as string) : sessions.newSessionId()
		file = support.dtach
		argv = sessions.buildSessionArgs(sessionId, launch?.program ?? shell, launch?.shellArgs)
		if (!restoring) support.registry.add(sessionId)
	}

	let proc: pty.IPty
	try {
		proc = pty.spawn(file, argv, {
			name: 'xterm-256color',
			cols,
			rows,
			// cwd is main-owned. The renderer can select it only through the OS folder
			// picker above and can never smuggle an arbitrary path into pty:spawn.
			cwd: launch?.cwd ?? cwd,
			env: terminalEnv(sessionId, support),
		})
	} catch (error) {
		if (launch) void terminalOpener.started(launch.sessionId, error instanceof Error ? error : new Error(String(error)))
		throw error
	}
	if (launch) void terminalOpener.started(launch.sessionId)
	if (!restoring) warmTerminals.ensure()
	return publishOrdinaryPty(event, args, proc, sessionId, owningProfile, support, undefined, attached)
})

/**
 * pty:spawn with terminal host routing (docs/plans/terminal-host/proposal.md). Electron never starts a master here:
 * the host does (`dtach -n` under its own identity, so the shell keeps the host's Full Disk Access), and node-pty
 * only runs the `dtach -a` CLIENT. The profile and the socket path are captured before the first await and
 * everything after it is built from them. When the host is unavailable nothing falls back to `dtach -A` or a plain
 * shell, and a restored row or snapshot is never removed for it.
 */
async function spawnHostPty(
	event: IpcMainInvokeEvent,
	args: SpawnArgs,
	support: SessionSupport | null,
	owningProfile: string,
	cols: number,
	rows: number,
	cwd: string,
	restoring: boolean,
): Promise<PtySpawnResult> {
	if (!support) throw new Error(`${TERMINAL_HOST_UNAVAILABLE_PREFIX}persistent terminals are unavailable (no dtach).`)
	const shell = defaultShell()
	const sessionId = restoring ? (args.sessionId as string) : sessions.newSessionId()
	const socket = sessions.socketPathForProfile(owningProfile, sessionId)
	const recheck = (): boolean => {
		try {
			sessionIpcGate.require(args.profileToken)
		} catch {
			return false
		}
		return (
			sessionProfileId === owningProfile &&
			getSessionSupport() === support &&
			ordinarySessionAllowed(sessionId, owningProfile)
		)
	}
	const profileChanged = () => new Error('The profile changed while the terminal was starting.')

	let kind: HostSpawnKind = restoring ? 'restore' : 'fresh'
	let attached: 'created' | 'existing' | undefined
	let launch: ReturnType<typeof terminalOpener.take> = null
	let create: { program: string; args: string[]; cwd: string } | null = null
	if (restoring) {
		const probe = await sessions.probeSocket(socket)
		if (!recheck()) throw new Error('The profile changed while the terminal was restoring.')
		launch = terminalOpener.take(sessionId, owningProfile)
		if (launch) {
			kind = 'launch'
			create = { program: launch.program, args: launch.shellArgs, cwd: launch.cwd }
		} else if (hostRestoreAction(probe) === 'create') {
			create = { program: shell, args: ['-l'], cwd }
			// Until the host answers: a master found only by a later probe was this create's only after a dead one.
			attached = probe === 'dead' ? 'created' : 'existing'
		} else attached = 'existing'
	} else {
		// Fresh: no row yet. It is added only once the master exists and this call is still current, so no other
		// renderer can know the id before then (and a profile switch meanwhile leaves no row in the old profile).
		create = { program: shell, args: ['-l'], cwd }
	}
	const launchFailed = (error: unknown) => {
		if (launch) void terminalOpener.started(sessionId, error instanceof Error ? error : new Error(String(error)))
	}

	if (create) {
		let outcome: HostCreateOutcome
		try {
			const response = await terminalHost.create(
				hostCreateInput(sessionId, support, socket, create.program, create.args, create.cwd),
			)
			outcome = { answered: response.result }
		} catch (error) {
			if (!isTerminalHostUncertain(error)) {
				// Definite: nothing was started. A restored row and its snapshot stay; a fresh id never had a row.
				launchFailed(error)
				throw error
			}
			// The host may have started it: only the socket can tell.
			const probe = await sessions.probeSocket(socket)
			const next = hostUncertainAction(kind, probe)
			if (next.action === 'fail') {
				if (next.kill) killHostSocketNowAndLater(socket)
				if (next.report === 'uncertain') terminalOpener.uncertain(sessionId)
				else if (next.report === 'failed') {
					const failed = new Error(
						`${TERMINAL_HOST_UNAVAILABLE_PREFIX}the terminal host did not confirm the start and nothing is running.`,
					)
					launchFailed(failed)
					throw failed
				}
				throw error
			}
			outcome = { uncertain: probe }
		}
		if ('answered' in outcome) {
			if (kind !== 'restore' && outcome.answered === 'existing')
				console.error(
					`[helm] terminal ${sessionId}: the terminal host found a master already running for a brand-new id; it is left alone`,
				)
			if (!launch) attached = outcome.answered
		}
		if (!recheck()) {
			const abandon = hostAbandonAction(kind, outcome)
			if (abandon === 'kill') void sessions.killSessionAt(socket)
			else if (abandon === 'warn')
				console.error(`[helm] terminal ${sessionId}: not killing a master this call did not create`)
			launchFailed(profileChanged())
			throw profileChanged()
		}
	}

	let proc: pty.IPty
	try {
		proc = pty.spawn(support.dtach, sessions.buildAttachArgs(socket), {
			name: 'xterm-256color',
			cols,
			rows,
			cwd: launch?.cwd ?? cwd,
			env: terminalEnv(sessionId, support),
		})
	} catch (error) {
		// No client: a master this call created for a fresh tab or a `helm term open` would only run unseen.
		if (kind !== 'restore') void sessions.killSessionAt(socket)
		launchFailed(error)
		throw error
	}
	// Synchronously after the last recheck (nothing awaited since): the fresh row is committed only now.
	if (kind === 'fresh') support.registry.add(sessionId)
	if (launch) void terminalOpener.started(sessionId)
	if (!restoring) warmTerminals.ensure()
	return publishOrdinaryPty(event, args, proc, sessionId, owningProfile, support, undefined, attached, true)
}

/** A master an unanswered create may still start: killed by its captured path now and again later. */
function killHostSocketNowAndLater(socket: string): void {
	for (const delay of HOST_UNCERTAIN_KILL_DELAYS_MS) {
		if (delay === 0) void sessions.killSessionAt(socket)
		else setTimeout(() => void sessions.killSessionAt(socket), delay).unref()
	}
}

// The input-mode guard's question (renderer/terminal-input-modes.ts): who has this terminal's foreground, its
// shell or another process group. Read from the process table only; scheduled run-owned clients and anything
// unclear answer null, and the guard then never guesses.
const ptyForeground = createForegroundProbe()
// Read-only terminal host routing/health for the renderer's notice (design §9 ruling 148). No paths, no
// environment; gated like every other session IPC. `retry` is the notice's Retry: one hello now (deduplicated,
// a healthy answer reused for 5 s), never a terminal start; the 30 s recheck while unhealthy stays the only timer.
ipcMain.handle('terminal-host:status', (_event, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => terminalHost.status()),
)
ipcMain.handle('terminal-host:retry', (_event, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => terminalHost.retry()),
)
let lastTerminalHostRouting = terminalHost.routing()
terminalHost.onChange(status => {
	// A shell warmed under the other routing would hand out the wrong master (an install or uninstall while running).
	if (status.routing !== lastTerminalHostRouting) {
		lastTerminalHostRouting = status.routing
		warmTerminals.discard()
		warmTerminals.ensure()
	}
	const win = mainWindow
	if (!win || win.isDestroyed() || !sessionIpcAdmissionOpen) return
	sendToLiveRenderer(win.webContents, 'terminal-host:changed', status, sessionProfileToken())
})
ipcMain.handle('pty:foreground', async (_event, id: unknown, profileToken: unknown): Promise<PtyForeground> => {
	if (!sessionIpcGate.allows(profileToken) || typeof id !== 'number') return null
	const entry = ptys.get(id)
	if (!entry || entry.backing !== 'ordinary') return null
	return ptyForeground(entry.proc.pid, entry.sessionId !== null)
})

ipcMain.on('pty:write', (_event, id: number, data: unknown, profileToken: unknown, binary: unknown = false) => {
	if (!sessionIpcGate.allows(profileToken)) return
	const entry = ptys.get(id)
	if (
		!entry ||
		!ordinarySessionAllowed(entry.sessionId ?? undefined) ||
		terminalTransferMain?.isSessionBusy(entry.sessionId ?? '')
	)
		return
	const input = encodePtyInput(data, binary)
	if (input !== null) entry.proc.write(input)
})

ipcMain.on('pty:resize', (_event, id: number, cols: number, rows: number, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken)) return
	const entry = ptys.get(id)
	if (
		!entry ||
		!ordinarySessionAllowed(entry.sessionId ?? undefined) ||
		terminalTransferMain?.isSessionBusy(entry.sessionId ?? '') ||
		!(cols > 0) ||
		!(rows > 0)
	)
		return
	try {
		entry.proc.resize(Math.floor(cols), Math.floor(rows))
	} catch {
		// pty already exited
	}
})

// Immediate hard kill — SIGTERM the socket holders and unlink the socket
// (okena kill_session, session_backend.rs:398-442). Used for the renderer's
// spawn-race cleanup (tab closed before spawn resolved); interactive tab
// closes go through session:close-with-grace instead.
ipcMain.on('pty:kill', (_event, id: number, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken)) return
	const entry = ptys.get(id)
	if (
		!entry ||
		!ordinarySessionAllowed(entry.sessionId ?? undefined) ||
		terminalTransferMain?.isSessionBusy(entry.sessionId ?? '')
	)
		return
	ptys.delete(id)
	if (entry.sessionId && entry.backing !== 'run-owned') {
		const sid = entry.sessionId
		const support = getSessionSupport()
		const profileId = sessionProfileId
		graceCloser.undo(sid) // a hard kill supersedes any pending grace timer
		graceCloseSupports.delete(sid)
		void sessions.killSession(sid).then(() => {
			support?.registry.remove(sid)
			support?.buffers.remove(sid)
			claudeTerminalClosed(sid, profileId)
		})
	}
	try {
		entry.proc.kill()
	} catch {
		// already exited
	}
})

// Explicit tab close (× / cmd+W): okena-style soft close. Detach the client
// NOW (tab disappears, session keeps running) and arm the grace timer; the
// session is killed for real only when the timer fires. Returns the grace
// window so the renderer can show an Undo toast, or null when the pty had no
// session (non-persistent fallback → the client kill was the real kill).
ipcMain.handle('session:close-with-grace', async (_event, id: number, profileToken: unknown) => {
	if (terminalTransferMain?.isBusy() || !sessionIpcGate.allows(profileToken)) return false
	const entry = ptys.get(id)
	if (!entry) return null
	if (
		!ordinarySessionAllowed(entry.sessionId ?? undefined) ||
		terminalTransferMain?.isSessionBusy(entry.sessionId ?? '')
	)
		return false
	if (entry.sessionId && entry.backing === 'run-owned') {
		const ownership = getSessionSupport()?.registry.get(entry.sessionId)?.scheduledOwnership
		if (!ownership || !scheduledAdoption) return false
		return (await scheduledAdoption.close(entry.sessionId, id, ownership)) === 'rejected' ? false : null
	}
	ptys.delete(id)
	try {
		entry.proc.kill()
	} catch {
		// already exited
	}
	if (!entry.sessionId) return null
	graceCloseSupports.set(entry.sessionId, getSessionSupport())
	graceCloser.schedule(entry.sessionId)
	return { sessionId: entry.sessionId, graceMs: graceCloser.graceMs }
})

// Undo a soft close: cancel the pending kill. True = session untouched, the
// renderer may reattach it as a new tab. False = timer already fired (or
// nothing pending) — nothing to restore.
ipcMain.handle('session:undo-close', (_event, sessionId: unknown, profileToken: unknown) => {
	if (
		!sessionIpcGate.allows(profileToken) ||
		!sessions.isValidSessionId(sessionId) ||
		!ordinarySessionAllowed(sessionId)
	)
		return false
	const undone = graceCloser.undo(sessionId)
	if (undone) graceCloseSupports.delete(sessionId)
	return undone
})

// Startup restore: live dtach masters reattach; ordinary registry workspaces
// whose masters died in a machine reboot recreate a fresh shell under the same
// identity. Explicit close removes the row, while unknown and run-owned
// identities remain fail-closed in planSessionRestore().
ipcMain.handle('sessions:list', async (_event, profileToken: unknown) => {
	await terminalTransferRecovery
	if (!sessionIpcGate.allows(profileToken)) return []
	const support = getSessionSupport()
	if (!support) return []
	const owningProfile = sessionProfileId
	const allowsSession = (id: string) => sessionIpcGate.allows(profileToken) && ordinarySessionAllowed(id, owningProfile)
	if (!ordinarySessionAllowed(undefined, owningProfile)) return []
	// The warm pool's unclaimed dtach master is live but not a workspace. Adopting
	// it here turned every launch into an extra empty zsh tab.
	const warmIds = new Set(warmTerminals.unclaimedSessionIds())
	const scan = await sessions.scanSessions(id => allowsSession(id) && !warmIds.has(id))
	warmIds.clear()
	for (const id of warmTerminals.unclaimedSessionIds()) warmIds.add(id)
	scan.live = scan.live.filter(session => !warmIds.has(session.sessionId))
	scan.unknownIds = scan.unknownIds.filter(id => !warmIds.has(id))
	// A live socket with no registry row and no snapshot is not a workspace. Adopting
	// it restored the previous launch's prestarted shell as an empty zsh tab.
	const known = new Set(support.registry.ids())
	scan.live = scan.live.filter(
		session => known.has(session.sessionId) || support.buffers.read(session.sessionId) !== null,
	)
	// Profile switching closes IPC admission while this asynchronous probe is in
	// flight. A late old-renderer request must not mutate or publish another
	// profile's registry after the await.
	if (!sessionIpcGate.allows(profileToken) || support !== getSessionSupport()) return []
	const plan = sessions.planSessionRestore(support.registry, scan, allowsSession)
	// Registry ownership is the durable workspace truth. Missing sockets after a
	// reboot must not erase scrollback before dtach -A recreates their shell.
	const keepSnapshotIds = new Set(plan.keepSnapshotIds)
	for (const identity of terminalTransferMain?.quarantinedSessions().identities ?? []) {
		if (identity.profileId === owningProfile) keepSnapshotIds.add(identity.sessionId)
	}
	if (!ordinarySessionAllowed(undefined, owningProfile)) return []
	support.buffers.removeOrphans(keepSnapshotIds)
	return plan.sessions.map(
		({ sessionId, title, customName, parked, groupId, agentRunning, agentAttention, placementEligible }) => ({
			sessionId,
			title,
			customName,
			parked,
			groupId,
			agentRunning,
			agentAttention,
			placementEligible,
		}),
	)
})

const TAB_GROUP_ACTION_TYPES = new Set<sessions.TabGroupActionIntent['type']>([
	'rename',
	'move',
	'open-all',
	'restore-all',
	'move-all-background',
	'close-all',
])

/** Validate a declarative action only; this adapter must never control a PTY. */
function parseTabGroupActionIntent(value: unknown): sessions.TabGroupActionIntent | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
	const input = value as Record<string, unknown>
	if (
		typeof input.type !== 'string' ||
		!TAB_GROUP_ACTION_TYPES.has(input.type as sessions.TabGroupActionIntent['type'])
	)
		return null
	return sessions.tabGroupActionIntent(input.type as sessions.TabGroupActionIntent['type'], {
		groupId: input.groupId,
		name: input.name,
		sessionId: input.sessionId,
		targetGroupId: input.type === 'move' ? input.groupId : undefined,
	})
}

function parseTerminalPlacementCommit(value: unknown): TerminalPlacementCommitCommand | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	const input = value as Record<string, unknown>
	const sessionIds = (candidate: unknown): candidate is string[] =>
		Array.isArray(candidate) &&
		candidate.length <= 100 &&
		candidate.every(sessions.isValidSessionId) &&
		new Set(candidate).size === candidate.length
	if (input.type === 'move') {
		return sessionIds(input.affectedIds) &&
			input.affectedIds.length > 0 &&
			(input.groupId === undefined || sessions.isValidTabGroupId(input.groupId)) &&
			sessionIds(input.strip) &&
			sessionIds(input.background)
			? (() => {
					const memberships = input.memberships
					if (
						memberships !== undefined &&
						(!Array.isArray(memberships) ||
							memberships.length > 100 ||
							!memberships.every(
								entry =>
									typeof entry === 'object' &&
									entry !== null &&
									sessions.isValidSessionId((entry as { terminalId?: unknown }).terminalId) &&
									((entry as { groupId?: unknown }).groupId === null ||
										sessions.isValidTabGroupId((entry as { groupId?: unknown }).groupId)),
							) ||
							new Set(memberships.map(entry => (entry as { terminalId: string }).terminalId)).size !==
								memberships.length)
					)
						return null
					return {
						type: 'move' as const,
						affectedIds: input.affectedIds,
						...(typeof input.groupId === 'string' ? { groupId: input.groupId } : {}),
						strip: input.strip,
						background: input.background,
						...(memberships
							? { memberships: memberships as Array<{ terminalId: string; groupId: string | null }> }
							: {}),
					}
				})()
			: null
	}
	if (input.type === 'set-membership') {
		return sessions.isValidSessionId(input.terminalId) &&
			(input.groupId === null || sessions.isValidTabGroupId(input.groupId)) &&
			sessionIds(input.strip) &&
			sessionIds(input.background)
			? {
					type: 'set-membership',
					terminalId: input.terminalId,
					groupId: input.groupId,
					strip: input.strip,
					background: input.background,
				}
			: null
	}
	if (input.type === 'set-collapsed') {
		return sessions.isValidTabGroupId(input.groupId) &&
			(input.surface === 'strip' || input.surface === 'background') &&
			typeof input.collapsed === 'boolean'
			? { type: 'set-collapsed', groupId: input.groupId, surface: input.surface, collapsed: input.collapsed }
			: null
	}
	return null
}

// Tab groups are persisted metadata only. PTY/DOM effects for declarative
// actions are intentionally deferred to the renderer adapter slice.
ipcMain.handle('tab-groups:list', (_event, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, [], () => getSessionSupport()?.registry.getGroups() ?? []),
)

// Canonical same-profile placement persistence. The renderer sends only narrow
// placement facts; main retains the complete registry and run-owned evidence.
ipcMain.handle('sessions:placement:commit', (_event, value: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		const command = parseTerminalPlacementCommit(value)
		if (!command || !ordinarySessionAllowed()) return null
		if (command.type === 'set-collapsed') {
			if (!ordinaryGroupAllowed(command.groupId)) return null
		} else if (![...command.strip, ...command.background].every(id => ordinarySessionAllowed(id))) return null
		return getSessionSupport()?.registry.commitPlacement(command) ?? null
	}),
)

ipcMain.handle('tab-groups:create', (_event, name: unknown, sessionIds: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		if (
			typeof name !== 'string' ||
			!Array.isArray(sessionIds) ||
			sessionIds.length > 100 ||
			!sessionIds.every(sessions.isValidSessionId) ||
			!ordinarySessionAllowed() ||
			!sessionIds.every(id => ordinarySessionAllowed(id))
		)
			return null
		return getSessionSupport()?.registry.createGroup(name, sessionIds) ?? null
	}),
)

ipcMain.handle('tab-groups:rename', (_event, groupId: unknown, name: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		if (!sessions.isValidTabGroupId(groupId) || typeof name !== 'string' || !ordinaryGroupAllowed(groupId)) return null
		return getSessionSupport()?.registry.renameGroup(groupId, name) ?? null
	}),
)

ipcMain.handle('tab-groups:set-color', (_event, groupId: unknown, color: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		if (!sessions.isValidTabGroupId(groupId) || !isTabGroupColor(color) || !ordinaryGroupAllowed(groupId)) return null
		return getSessionSupport()?.registry.setGroupColor(groupId, color) ?? null
	}),
)

ipcMain.handle('tab-groups:delete', (_event, groupId: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, false, () =>
		sessions.isValidTabGroupId(groupId) && ordinaryGroupAllowed(groupId)
			? (getSessionSupport()?.registry.deleteGroup(groupId) ?? false)
			: false,
	),
)

ipcMain.handle('tab-groups:set-membership', (_event, sessionId: unknown, groupId: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, false, () => {
		if (
			!sessions.isValidSessionId(sessionId) ||
			!ordinarySessionAllowed(sessionId) ||
			(groupId !== null && (!sessions.isValidTabGroupId(groupId) || !ordinaryGroupAllowed(groupId)))
		)
			return false
		return getSessionSupport()?.registry.setSessionGroup(sessionId, groupId) ?? false
	}),
)

ipcMain.handle(
	'tab-groups:set-collapsed',
	(_event, groupId: unknown, surface: unknown, collapsed: unknown, profileToken: unknown) =>
		sessionIpcGate.handle(profileToken, false, () => {
			if (
				!sessions.isValidTabGroupId(groupId) ||
				!ordinaryGroupAllowed(groupId) ||
				(surface !== 'strip' && surface !== 'background') ||
				typeof collapsed !== 'boolean'
			)
				return false
			return getSessionSupport()?.registry.setGroupCollapsed(groupId, surface, collapsed) ?? false
		}),
)

ipcMain.handle('tab-groups:move', (_event, groupId: unknown, parked: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		if (!sessions.isValidTabGroupId(groupId) || typeof parked !== 'boolean' || !ordinaryGroupAllowed(groupId))
			return null
		return getSessionSupport()?.registry.moveGroup(groupId, parked) ?? null
	}),
)

ipcMain.handle('tab-groups:intent', (_event, value: unknown, profileToken: unknown) =>
	sessionIpcGate.handle(profileToken, null, () => {
		const intent = parseTabGroupActionIntent(value)
		if (!intent) return null
		const registry = getSessionSupport()?.registry
		if (!registry) return null
		if (intent.type === 'move') {
			return ordinarySessionAllowed(intent.sessionId) &&
				registry.get(intent.sessionId) &&
				(intent.groupId === null || registry.getGroups().some(group => group.id === intent.groupId))
				? { intent, memberIds: [] }
				: null
		}
		const memberIds = registry.groupMembers(intent.groupId)
		return memberIds && ordinarySessionAllowed() && memberIds.every(id => ordinarySessionAllowed(id))
			? { intent, memberIds }
			: null
	}),
)

ipcMain.on('session:set-activity', (_event, sessionId: unknown, activity: unknown, profileToken: unknown) => {
	if (
		!sessionIpcGate.allows(profileToken) ||
		!sessions.isValidSessionId(sessionId) ||
		!ordinarySessionAllowed(sessionId) ||
		!activity ||
		typeof activity !== 'object'
	)
		return
	const value = activity as { agentRunning?: unknown; agentAttention?: unknown }
	if (typeof value.agentRunning !== 'boolean' || typeof value.agentAttention !== 'boolean') return
	getSessionSupport()?.registry.setActivity(sessionId, {
		agentRunning: value.agentRunning,
		agentAttention: value.agentAttention,
	})
})

ipcMain.on('session:title', (_event, sessionId: unknown, title: unknown, profileToken: unknown) => {
	if (
		!sessionIpcGate.allows(profileToken) ||
		!sessions.isValidSessionId(sessionId) ||
		!ordinarySessionAllowed(sessionId) ||
		typeof title !== 'string'
	)
		return
	getSessionSupport()?.registry.setTitle(sessionId, title)
})

// Manual rename pin: persist so the name survives relaunch/park; null clears.
ipcMain.on('session:set-custom-name', (_event, sessionId: unknown, name: unknown, profileToken: unknown) => {
	if (
		!sessionIpcGate.allows(profileToken) ||
		!sessions.isValidSessionId(sessionId) ||
		!ordinarySessionAllowed(sessionId) ||
		(name !== null && typeof name !== 'string')
	)
		return
	getSessionSupport()?.registry.setCustomName(sessionId, name)
})

// --- Terminal buffer snapshots (app/src/buffers.ts) ------------------------------
// The renderer serializes (it owns the Terminal); main owns the file IO. Saves
// are fire-and-forget and size-capped in the store; reads happen once per
// reattach, BEFORE the live pty stream is written into the fresh xterm.

ipcMain.on('buffer:save', (_event, sessionId: unknown, data: unknown, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken)) return
	const support = getSessionSupport()
	if (
		!support ||
		!sessions.isValidSessionId(sessionId) ||
		!ordinarySessionAllowed(sessionId) ||
		typeof data !== 'string'
	)
		return
	support.buffers.save(sessionId, data)
})

ipcMain.handle('buffer:read', (_event, sessionId: unknown, profileToken: unknown) => {
	if (!sessionIpcGate.allows(profileToken)) return null
	const support = getSessionSupport()
	if (!support || !sessions.isValidSessionId(sessionId) || !ordinarySessionAllowed(sessionId)) return null
	return support.buffers.read(sessionId)
})

ipcMain.handle(
	'buffer:save-and-ack',
	(event, sessionId: unknown, data: unknown, profileToken: unknown, transactionId: unknown) => {
		if (
			!terminalTransferIpcGate.allows(event.sender, profileToken) ||
			!sessions.isValidSessionId(sessionId) ||
			typeof data !== 'string' ||
			typeof transactionId !== 'string'
		)
			return false
		const pending = pendingTerminalTransferEvents.get(transactionId)
		if (
			!pending ||
			pending.sender !== event.sender ||
			pending.event.sessionId !== sessionId ||
			pending.event.profileToken !== profileToken ||
			(pending.event.type !== 'prepare' && pending.event.type !== 'checkpoint')
		)
			return false
		const support = getSessionSupport()
		return support?.buffers.save(sessionId, data) ?? false
	},
)

ipcMain.on('config:get', event => {
	event.returnValue = { daemonUrl, sessionProfileToken: sessionProfileToken() }
})

ipcMain.on('window:guard-tab-double-click', (event, profileToken: unknown) => {
	const window = mainWindow
	const allowed = window !== null && event.sender === window.webContents && sessionIpcGate.allows(profileToken)
	event.returnValue = allowed ? guardNativeTabDoubleClick(window.getNativeWindowHandle()) : false
})

ipcMain.handle('terminal-transfer:ack', (event, command: unknown, result: unknown, profileToken: unknown) => {
	if (!terminalTransferIpcGate.allows(event.sender, profileToken) || !command || typeof command !== 'object')
		return false
	const transactionId = (command as { transactionId?: unknown }).transactionId
	if (typeof transactionId !== 'string') return false
	const pending = pendingTerminalTransferEvents.get(transactionId)
	if (!pending || pending.sender !== event.sender) return false
	pendingTerminalTransferEvents.delete(transactionId)
	clearTimeout(pending.timer)
	pending.resolve(result)
	return true
})

ipcMain.handle('terminal-transfer:preflight', (event, sessionId: unknown, profileToken: unknown) =>
	terminalTransferIpcGate.handle(
		event.sender,
		profileToken,
		{ status: 'unavailable' as const, reason: 'stale-profile' as const },
		() => {
			if (!terminalTransferMain || !sessions.isValidSessionId(sessionId))
				return { status: 'unavailable' as const, reason: 'invalid-session' as const }
			return terminalTransferMain.preflight({
				sourceProfileId: sessionProfileId,
				sessionId,
				profileToken: profileToken as string,
				destinationProfileIds: appProfiles
					.getState()
					.profiles.filter(profile => profile.archivedAt === null)
					.map(profile => profile.id),
			})
		},
	),
)

ipcMain.handle(
	'terminal-transfer:move',
	async (event, sessionId: unknown, destinationProfileId: unknown, profileToken: unknown) =>
		terminalTransferIpcGate.handle(
			event.sender,
			profileToken,
			Promise.resolve({ status: 'rejected' as const, reason: 'stale-profile' }),
			async () => {
				if (
					!terminalTransferMain ||
					!sessions.isValidSessionId(sessionId) ||
					!sessions.isValidSessionProfileId(destinationProfileId)
				)
					return { status: 'rejected' as const, reason: 'admission-unavailable' }
				const destination = appProfiles.getState().profiles.find(profile => profile.id === destinationProfileId)
				if (!destination || destination.archivedAt !== null)
					return { status: 'rejected' as const, reason: 'destination-unavailable' }
				const entry = [...ptys.values()].find(candidate => candidate.sessionId === sessionId)
				if (!entry || graceCloser.has(sessionId)) return { status: 'rejected' as const, reason: 'session-ineligible' }
				const capability = {
					profileToken: profileToken as string,
					sessionId,
					dispatch: (command: TerminalTransferEvent) => dispatchTerminalTransferEvent(event.sender, command),
				}
				if (!terminalTransferMain.registerRendererCapability(capability))
					return { status: 'rejected' as const, reason: 'admission-unavailable' }
				try {
					const result = await terminalTransferMain.move({
						sourceProfileId: sessionProfileId,
						destinationProfileId,
						sessionId,
						profileToken: profileToken as string,
					})
					return result.status === 'moved'
						? { status: 'moved' as const }
						: result.status === 'busy'
							? { status: 'busy' as const }
							: result.status === 'quarantined'
								? { status: 'quarantined' as const }
								: { status: 'rejected' as const, reason: result.reason }
				} finally {
					terminalTransferMain.unregisterRendererCapability(sessionId, capability)
				}
			},
		),
)

// --- Themes (<userData>/themes/*.json, docs/design-system.md §2.8) --------------
// Main owns the directory (theme-files.ts): every list writes missing preset files
// and rewrites untouched ones with the current presets (§9 ruling 97); any other
// *.json dropped in the dir shows up in the Appearance theme picker. The renderer
// bundles THEME_PRESETS as its synchronous fallback, so this IPC is never on the
// first-paint path.

function themesDir(): string {
	return path.join(app.getPath('userData'), 'themes')
}

ipcMain.handle('themes:list', () => {
	const dir = themesDir()
	try {
		seedPresetFiles(dir, THEME_PRESETS, PRESET_EARLIER_VALUES)
	} catch (err) {
		console.warn('[helm] theme seeding failed:', err)
	}
	return listThemes(dir, THEME_PRESETS)
})

// UI scale reach (§9 ruling 108): the cockpit reports its Settings → Appearance scale, and Document Review and the
// file viewer follow it. They run in their own in-memory session, so the cockpit's localStorage never reaches them.
ipcMain.on('appearance:ui-scale', (event, scale: unknown) => {
	const win = mainWindow
	if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
		return
	documentReviewWindows.setUiScale(scale)
})

helmBridge.registerIpc()
runContextWindows.registerIpc()
documentReviewWindows.registerIpc()

function applyProfileMutation(result: Awaited<ReturnType<HelmBridge['createProfile']>>): void {
	if (result.error !== undefined) return
	authoritativeProfilesState = result.data.state
	appProfiles.applyDaemonState(result.data.state)
	buildMenu()
	for (const window of BrowserWindow.getAllWindows()) window.webContents.send('profiles:changed')
}

const staleProfileRenderer = (token: unknown) =>
	acceptsSessionToken(token) ? null : { error: 'Profile changed — reload Helm and try again.', status: 409 }

ipcMain.handle('profiles:list', async (_event, profileToken: unknown) => {
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	const result = await helmBridge.listProfiles()
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	if (result.error === undefined) {
		authoritativeProfilesState = result.data
		appProfiles.applyDaemonState(result.data)
		buildMenu()
	}
	return result
})
ipcMain.handle('profiles:create', async (_event, name: string, enabledProjects: string[], profileToken: unknown) => {
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	const result = await helmBridge.createProfile(name, enabledProjects)
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	applyProfileMutation(result)
	return result
})
ipcMain.handle(
	'profiles:update',
	async (
		_event,
		id: string,
		body: { name?: string; enabledProjects?: string[]; knowledgeBindings?: ProfileKnowledgeBinding[] },
		profileToken: unknown,
	) => {
		if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
		const result = await helmBridge.updateProfile(id, body)
		if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
		applyProfileMutation(result)
		return result
	},
)
ipcMain.handle('profiles:archive', async (_event, id: string, profileToken: unknown) => {
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	const result = await helmBridge.archiveProfile(id)
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	applyProfileMutation(result)
	return result
})
ipcMain.handle('profiles:restore', async (_event, id: string, profileToken: unknown) => {
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	const result = await helmBridge.restoreProfile(id)
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	applyProfileMutation(result)
	return result
})
ipcMain.handle('profiles:activate', (_event, id: string, profileToken: unknown) => {
	if (staleProfileRenderer(profileToken)) return staleProfileRenderer(profileToken)
	return activateProfile(id)
})

void app.whenReady().then(async () => {
	if (profileSwitchAttestationMode) app.dock?.hide()
	terminalHost.start()
	// Electron 43 hardcodes windowShouldZoom=YES even for maximizable:false.
	// Install the AppKit delegate override before constructing any BrowserWindow.
	installNativeWindowZoomGuard()
	app.setAboutPanelOptions({
		applicationName: APP_NAME,
		applicationVersion: app.getVersion(),
	})
	await syncProfilesFromDaemon()
	terminalTransferMain = new TerminalTransferMainAdapter({
		userDataDir: app.getPath('userData'),
		runtime: {
			storageForProfile: transferStorageForProfile,
			currentProfile: () => ({
				profileId: sessionProfileId,
				token: sessionProfileToken(),
			}),
		},
		detachAttachClient: sessionId => detachPtyForTransfer(sessionId),
		// A post-detach ambiguous failure remains journaled rather than creating
		// another client/session from mutable namespace state.
		attachSourceClient: () => false,
	})
	// Journal recovery happens before a renderer can invoke sessions:list. A
	// quarantine is deliberately retained/fenced rather than repaired by guess.
	terminalTransferRecovery = terminalTransferMain.recoverStartup().then(result => {
		if (result.status === 'quarantined') console.warn('[helm] terminal transfer recovery quarantined:', result.reason)
	})
	await terminalTransferRecovery
	if (launchPolicy.scheduledAttention) {
		scheduledAdoption = new ScheduledAttentionAdoptionCoordinator({
			daemon: {
				reserve: async ownership => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention<{ revision: number; adoption: { capability: string } }>(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/reserve`,
						ownership,
						token,
					)
					if (!result.data) throw new Error('Scheduled attention adoption is unavailable')
					return { revision: result.data.revision, capability: result.data.adoption.capability }
				},
				descriptor: async input => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention<{
						socketPath: string
						mode: 'attach-existing'
						redraw: 'winch'
					}>(
						`/scheduled-runs/runs/${encodeURIComponent(input.runId)}/attention-adoption/attach-descriptor`,
						input,
						token,
					)
					if (!result.data) throw new Error('Scheduled attention adoption is unavailable')
					return result.data
				},
				complete: async ownership => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/complete`,
						{ ...ownership, ownershipRegistered: true },
						token,
					)
					if (!result.data) throw new Error('Scheduled attention adoption is unavailable')
				},
				recoverCompletion: async ownership => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/recover-completion`,
						{ ...ownership, ownershipRegistered: true },
						token,
					)
					if (!result.data) throw new Error('Scheduled attention recovery is unavailable')
				},
				rollback: async ownership => {
					const token = await readLocalControlToken()
					await helmBridge.scheduledAttention(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/rollback`,
						ownership,
						token,
					)
				},
				finalize: async ownership => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/finalize`,
						ownership,
						token,
					)
					if (!result.data) throw new Error('Scheduled attention finalization is unavailable')
				},
				restoreDescriptor: async ownership => {
					const token = await readLocalControlToken()
					const result = await helmBridge.scheduledAttention<
						{ socketPath: string; mode: 'attach-existing'; redraw: 'winch' } | { state: 'dead' }
					>(
						`/scheduled-runs/runs/${encodeURIComponent(ownership.runId)}/attention-adoption/completed-owner/attach-descriptor`,
						ownership,
						token,
					)
					if (!result.data) throw new Error('Scheduled attention adoption is unavailable')
					return result.data
				},
			},
			attach: { attach: attachScheduledPty, detach: detachScheduledPty },
			registry: scheduledRegistryAdapter,
			renderer: { open: openScheduledRenderer },
			newSessionId: sessions.newSessionId,
			isCurrent: (profileId, token) => profileId === sessionProfileId && acceptsSessionIpcToken(token),
		})
	}
	profileSwitchCoordinator = createProfileSwitchCoordinator()
	if (launchPolicy.scheduledAttention) {
		scheduledAttentionNotifier = new ScheduledAttentionNotifier({
			list: async () => {
				const token = await readLocalControlToken()
				const result = await helmBridge.scheduledAttentionRead<
					Array<{
						profileId: string
						runId: string
						revision: number
						scheduleName: string
						reportSummary: string
						notificationClaimedAt: string | null
						notificationDeliveredAt: string | null
					}>
				>('/scheduled-runs/attention-notifications', token)
				if (!result.data) throw new Error('Scheduled attention notifications are unavailable')
				return result.data
			},
			claim: async input => {
				const token = await readLocalControlToken()
				const result = await helmBridge.scheduledAttention<typeof input>(
					`/scheduled-runs/runs/${encodeURIComponent(input.runId)}/attention-notification/claim`,
					{ profileId: input.profileId, revision: input.revision },
					token,
				)
				return result.data ?? null
			},
			markDelivered: async input => {
				const token = await readLocalControlToken()
				const result = await helmBridge.scheduledAttention(
					`/scheduled-runs/runs/${encodeURIComponent(input.runId)}/attention-notification/delivered`,
					{ profileId: input.profileId, revision: input.revision },
					token,
				)
				return result.data !== undefined
			},
			notification: content => {
				const native = new Notification(content)
				return {
					show: () => showNativeAttentionNotification(native),
					onClick: listener => native.on('click', listener),
				}
			},
			focusAndRestore: () => focusAndRestoreMainWindow(),
			activateProfile: async profileId => {
				const result = await activateProfile(profileId)
				return result.data !== undefined && sessionProfileId === profileId
			},
			currentProfileToken: profileId =>
				profileId === sessionProfileId && mainWindow && !mainWindow.isDestroyed() && sessionIpcAdmissionOpen
					? sessionProfileToken()
					: null,
			adopt: input => scheduledAdoption?.adopt(input) ?? Promise.resolve({ status: 'rejected' }),
		})
	}
	if (!profileSwitchAttestationMode) buildMenu()
	helmBridge.start()
	// Screenshot and attestation harnesses use isolated lifecycle control and must
	// never admit or poll real scheduled work as a side effect of their fixture;
	// side-by-side dev instances leave the lease to the operator's Helm.
	if (launchPolicy.scheduledResidency) void scheduledResidency.start()
	createWindow()
	agentDock.start()
	signalsRemoteReplies?.start()
	// After sleep or a locked screen the Okena stream may be half-open: reconnect and sweep now.
	powerMonitor.on('resume', () => agentDock.resume())
	powerMonitor.on('unlock-screen', () => agentDock.resume())
	if (sideBySideLaunch) app.dock?.setBadge('dev')
	if (launchPolicy.documentReviewControl) {
		reviewControlStart = startReviewControlAfterRestart().catch(() => {
			console.warn(
				'[helm] document review CLI control unavailable; existing hosts and private state were left untouched',
			)
		})
	}
	// A click must fence against an actual current BrowserWindow/token.
	if (launchPolicy.scheduledAttentionNotifier) scheduledAttentionNotifier?.start()
	if (profileSwitchAttestationMode) {
		void runProfileSwitchAttestation()
			.then(() => app.quit())
			.catch(error => {
				console.error('[helm] profile-switch attestation failed:', error)
				process.exitCode = 1
				app.quit()
			})
	}
	if (pendingProfileDestination) {
		const destination = pendingProfileDestination
		pendingProfileDestination = null
		enqueueDestination(destination)
	}
	if (!profileSwitchAttestationMode) {
		app.on('activate', () => {
			// Document windows are BaseWindows: they count, as they did when they were BrowserWindows.
			if (BaseWindow.getAllWindows().length === 0) createWindow()
		})
	}
})

/**
 * A restart can start the next Helm while the previous one is still quitting: its review host still holds the
 * private namespace for a moment. Wait for it (a minute at most) instead of leaving the waiting agents without a host.
 */
async function startReviewControlAfterRestart(): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await documentReviewControl.start()
			return
		} catch (error) {
			const held = error instanceof Error && error.message === REVIEW_NAMESPACE_HELD
			if (!held || attempt >= 60 || reviewControlStopped || reviewControlStop) throw error
			await new Promise(done => setTimeout(done, 1000))
		}
	}
}

/** A notification click: the main window forward, restored if minimized, shown if hidden. */
function focusAndRestoreMainWindow(): void {
	const win = mainWindow
	if (!win || win.isDestroyed()) return
	if (win.isMinimized()) win.restore()
	win.show()
	win.focus()
}

app.on('window-all-closed', () => {
	killAllPtyClients()
	app.quit()
})

// Quit detaches (clients die, dtach sessions live on for the next launch) —
// the pre-dtach behavior of killing the shells is gone by design. Buffer
// snapshots are flushed by the window-close interception (the renderer still
// holds every xterm buffer after the clients detach).
let reviewQuitConfirmation: Promise<void> | null = null
let reviewArchiveDrainedForQuit = false
let reviewArchiveQuitDrain: Promise<void> | null = null
/**
 * Quit or restart keeps review callers (S13): their feedback and windows come back with the next Helm and their
 * CLIs wait for it. Only when Helm cannot write them down does it ask, as before, whether to disconnect them.
 */
function confirmReviewDisconnectForQuit(): void {
	if (reviewQuitConfirmation) return
	reviewQuitConfirmation = dialog
		.showMessageBox({
			type: 'warning',
			message: 'Helm could not keep a document review for after the restart',
			detail:
				'Keep Helm open, or disconnect review feedback before quitting. The original terminal agents keep running; outstanding outcomes may remain unknown.',
			buttons: ['Keep reviewing', 'Disconnect reviews and quit'],
			defaultId: 0,
			cancelId: 0,
		})
		.then(async response => {
			if (response.response !== 1) return
			try {
				await documentReviewWindows.stopOwned()
				reviewArchiveDrainedForQuit = true
				app.quit()
			} catch {
				await dialog.showMessageBox({
					type: 'warning',
					message: 'Review content needs saving',
					detail:
						'Helm stayed open. Reopen the document and retry or explicitly discard its unsaved reply before quitting. The original conversation was not changed.',
				})
			}
		})
		.finally(() => {
			reviewQuitConfirmation = null
		})
}
app.on('before-quit', event => {
	if (reviewQuitConfirmation) {
		event.preventDefault()
		return
	}
	if (terminalTransferMain?.isBusy()) {
		event.preventDefault()
		void terminalTransferMain.whenIdle().then(() => app.quit())
		return
	}
	if (runContextWindows.hasDirtyWindows() || documentReviewWindows.hasDirty()) {
		// Keep the main window, bridge, and attached dtach clients alive until
		// every dirty editor explicitly saves/discards. Keep editing cancels quit.
		event.preventDefault()
		pendingEditorQuit = true
		quitRequested = false
		documentReviewWindows.resumeAfterCancelledQuit()
		runContextWindows.requestCloseAll()
		documentReviewWindows.requestCloseAll()
		void documentReviewWindows.showArchiveRecovery().catch(async () => {
			await dialog.showMessageBox({
				type: 'warning',
				message: 'Review recovery unavailable',
				detail:
					'Finish the local draft or close another review window, then retry quitting to open unsaved reply recovery.',
			})
		})
		return
	}
	if (!reviewArchiveDrainedForQuit) {
		event.preventDefault()
		if (!reviewArchiveQuitDrain) {
			reviewArchiveQuitDrain = documentReviewWindows
				.suspendForQuit()
				.then(() => {
					// A reply that could not be saved still needs Jakub before the window goes away.
					if (documentReviewWindows.hasDirty()) {
						documentReviewWindows.resumeAfterCancelledQuit()
						app.quit()
						return
					}
					reviewArchiveDrainedForQuit = true
					app.quit()
				})
				.catch(() => {
					documentReviewWindows.resumeAfterCancelledQuit()
					confirmReviewDisconnectForQuit()
				})
				.finally(() => {
					reviewArchiveQuitDrain = null
				})
		}
		return
	}
	if (!reviewControlStopped) {
		event.preventDefault()
		if (!reviewControlStop) {
			reviewControlStop = Promise.resolve(reviewControlStart)
				.then(() => documentReviewControl.stop())
				.finally(() => {
					reviewControlStopped = true
					app.quit()
				})
		}
		return
	}
	if (!residencyStoppedForQuit) {
		event.preventDefault()
		// Phone answers (signals-remote-replies.ts): drain the delivery in flight and hand back owed
		// claims/receipts while the dock and daemon are still up; bounded (REMOTE_REPLY_STOP_MS).
		void Promise.all([
			scheduledResidency.stop(),
			scheduledAttentionNotifier?.stop(),
			signalsRemoteReplies?.stop(),
		]).finally(() => {
			residencyStoppedForQuit = true
			app.quit()
		})
		return
	}
	// The control host is stopped: opens still waiting for the window are given up before the registry's last flush.
	terminalOpener.dispose()
	quitRequested = true
})

app.on('will-quit', () => {
	profileSwitchCoordinator?.stop()
	// Already stopped and drained by before-quit (the same promise again); a backstop for a quit
	// that skipped it. Before the dock: it starts no new delivery.
	void signalsRemoteReplies?.stop()
	agentDock.stop()
	signalsMain.stop()
	topicsMain.stop()
	terminalHost.dispose()
	// before-quit waits for stop/revoke before re-entering app.quit, so bridge
	// shutdown always follows the final resident lease attempt. Release the
	// provider watch first so a quit does not leave ClientCare polling on.
	helmBridge.releaseTaskWatch()
	helmBridge.stop()
	killAllPtyClients()
	sessionSupport?.registry.flush()
})
