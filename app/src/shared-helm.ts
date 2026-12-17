// Helm daemon wire types + the HelmBridge IPC surface.
//
// The contract types below mirror src/items/contract.ts and the daemon's
// narrow response contracts. Update these copies in the same slice; the
// compatibility typecheck protects both directions of the shared DTOs.

export type DashboardTone = 'gray' | 'blue' | 'green' | 'amber' | 'red'
export type DashboardActionTone = 'primary' | 'muted' | 'danger'

export type AssessmentVerdict = 'clear' | 'needs_clarification' | 'human_decision' | 'not_code' | 'security'
export interface Assessment {
	intent: string
	verdict: AssessmentVerdict
	clarifyingQuestions: string[]
	securityNote: string | null
	assessedAt: string
}
export type ItemStatus = 'inbox' | 'ready' | 'active' | 'running' | 'review' | 'done' | 'failed' | 'cancelled'
export type WorkMode = 'agent' | 'manual'
export type SolverEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const ITEM_STATUSES: ItemStatus[] = [
	'inbox',
	'ready',
	'active',
	'running',
	'review',
	'done',
	'failed',
	'cancelled',
]

export type DashboardActionId = 'approve' | 'reject' | 'start' | 'cancel' | 'retry' | 'reopen'
export type RunOutcome = 'ok' | 'errored' | 'no_result' | 'cancelled'

/** The cheap on-demand agent passes runnable from the item detail. */
export type AiPass = 'display-name' | 'branch-name' | 'assess'

export interface DeploymentEntry {
	environment: string
	state: string
	url: string | null
	updatedAt: string | null
}
export interface GithubIssueLink {
	owner: string
	repo: string
	number: number
	url: string
	state: 'open' | 'closed'
}

export interface DeployState {
	merged: boolean
	mergedAt: string | null
	mergeSha: string | null
	deployments: DeploymentEntry[]
	checkedAt: string
}

export type DescriptionBlock =
	| { type: 'text'; text: string; heading?: number }
	| { type: 'image'; url: string; name?: string; contentType?: string }

/** One plan-dir markdown file (prd.md / …) for the detail preview. */
export interface PlanArtifact {
	name: string
	content: string
}

export interface SourceTask {
	title: string
	description?: string
	descriptionBlocks?: DescriptionBlock[]
	/** The description as markdown (GitHub issue body); the sidebar renders `descriptionBlocks`. */
	descriptionMarkdown?: string
	metadata?: Record<string, string>
	comments?: Array<{ author: string; createdAt: string; body: string }>
	attachments?: Array<{ name: string; url: string; contentType?: string }>
	projectContext?: string
}

export interface RunContextDraft {
	version: 1
	blocks: Array<Record<string, unknown>>
	markdown: string
}

export interface RunContextPlainDocument {
	version: 2
	text: string
	images: Array<{ type: 'image'; url: string; name?: string; contentType?: string }>
	updatedAt: string
}

export type RunContextDocument = (RunContextDraft | RunContextPlainDocument) & { updatedAt: string }

export interface RunContextLoad {
	item: { id: string; title: string; projectSlug: string | null; status: ItemStatus }
	source: SourceTask
	document: RunContextDocument | null
	revision: number
}

export interface RunContextSave {
	document: RunContextDocument | null
	revision: number
}

export interface RunContextReset extends RunContextSave {
	source: SourceTask
}

export interface DashboardAction {
	id: DashboardActionId
	label: string
	tone: DashboardActionTone
}

export interface DashboardLink {
	label: string
	url: string | null
}

export interface DashboardGroup {
	id: string
	label: string
	position: number
	size: number
	siblingIds: string[]
}

export interface DashboardForkContext {
	itemId: string
	branchName: string
	baseRef: string
}

export interface DashboardPlan {
	worktreePath: string
	branchName: string | null
	planDirName: string
	readmePath: string
}

export interface TicketQueueSummary {
	total: number
	open: number
	readyForAgent: number
	readyForHuman: number
}

export interface PlanStatus {
	stage: 'planning' | 'plan_ready' | 'tickets_ready'
	specName: string | null
	localTickets: TicketQueueSummary
	githubTickets: TicketQueueSummary
	githubAvailable: boolean
	checkedAt: string
}

export type RunObservationSource = 'none' | 'solve' | 'loop'
export type RunObservationState = 'idle' | 'running' | 'review' | 'completed' | 'failed' | 'cancelled' | 'unknown'

export interface RunObservationEvent {
	type: string
	label: string
	tone: DashboardTone
	createdAt: string | null
}

export interface RunObservation {
	source: RunObservationSource
	state: RunObservationState
	stateLabel: string
	summary: string | null
	events: RunObservationEvent[]
	log: {
		path: string | null
		available: boolean
		content: string
		truncated: boolean
	}
	pr: {
		url: string | null
		state: string | null
		merged: boolean | null
	}
	almanac: {
		runId: string | null
		statusPath: string | null
		status: string | null
		round: string | null
		summary: string | null
		failureReason: string | null
	}
}

export type KnowledgeSource =
	| {
			role: 'master' | 'recent' | 'search'
			path: string
			title: string
			heading: string | null
			hash: string
			sourceUpdatedAt: string
			characters: number
	  }
	| {
			sourceRef: string
			role: string
			label: string
			heading: string | null
			contentHash: string
			sourceHash: string
			characters: number
			range: { start: number; end: number; unit: 'utf16-code-units' }
	  }

export interface KnowledgeDeliverySummary {
	id: string
	state: 'pending' | 'delivering' | 'delivered' | 'blocked'
	providerId: string | null
	candidateCount: number
	attemptCount: number
	lastErrorCode: string | null
	lastErrorMessage: string | null
	updatedAt: string
	deliveredAt: string | null
}

export interface KnowledgeSnapshot {
	id: string
	profileId: string
	itemId: string
	projectSlug: string
	purpose: 'planning' | 'solve'
	sequence: number
	query: string
	characterBudget: number | null
	context: string
	manifest: KnowledgeSource[]
	provider: {
		bindingId: string
		providerId: string
		providerType: string
		providerProjectId: string
		briefRef: string
		revision: string
		generatedAt: string
		contextHash: string
		protocolVersion: number
	} | null
	createdAt: string
}

export interface DashboardItem {
	id: string
	/** Added in protocol 31; Work is the compatibility fallback during rollout. */
	profileId?: string
	kind: 'solve' | 'loop'
	executionMode: 'solve' | 'loop'
	status: ItemStatus
	workMode: WorkMode | null
	projectSlug: string | null
	title: string
	displayName: string | null
	assessment: Assessment | null
	source: { provider: string; externalId: string; url?: string } | null
	/** True for ingested (captured-context) Items — e.g. an email. */
	captured: boolean
	/** Operator-authored narrative/comments replace the source for future runs. */
	runContextEdited: boolean
	/** Single-item routes only: the "create source task" action applies. */
	canCreateSourceTask?: boolean
	canAssignProject: boolean
	baseRef: string | null
	spawner: string | null
	groupId: string | null
	group: DashboardGroup | null
	branchName: string | null
	forkContext: DashboardForkContext | null
	plan: DashboardPlan | null
	planStatus: PlanStatus | null
	resultSummary: string | null
	solveInputSnapshot: string | null
	knowledgeSnapshot?: KnowledgeSnapshot | null
	knowledgeDeliveries?: KnowledgeDeliverySummary[]
	knowledgeRecovery?: { candidateCount: number } | null
	/** Stored per-item solve selections (`null` = follow daemon defaults). Solve only. */
	solverAgent: 'claude' | 'codex' | 'pi' | null
	solverModel: string | null
	solverEffort: SolverEffort | null
	solverWorkspace: SolverWorkspace | null
	errorMessage: string | null
	errorPhase: string | null
	runOutcome: RunOutcome | null
	deployState: DeployState | null
	/** GitHub issue tracking the Item's runs; null when untracked (optional: older daemons omit it). */
	githubIssue?: GithubIssueLink | null
	sourceTask?: SourceTask | null
	// Detail-only (omitted from list rows): the user's plan files and Okena action preview.
	planArtifacts?: PlanArtifact[]
	okenaWorkspace?: OkenaWorkspacePreview | null
	card: {
		state: string
		statusLabel: string
		statusTone: DashboardTone
		pulse: boolean
	}
	allowedActions: DashboardAction[]
	runObservation: RunObservation
	links: {
		source: DashboardLink | null
		branch: DashboardLink | null
		pr: DashboardLink | null
	}
	createdAt: string
	queuedAt: string | null
	startedAt: string | null
	completedAt: string | null
	plannedAt: string | null
	updatedAt: string
}

export const UNTITLED_ITEM_TITLE = 'Untitled item'

export type CreateItemInput =
	| {
			kind: 'solve'
			title?: string
			projectSlug?: string | null
			prompt?: string
			baseRef?: string
			baseItemId?: string
			spawner?: string
			parallelism?: number
			intent?: 'queue' | 'plan'
	  }
	| {
			kind: 'loop'
			title: string
			projectSlug: string
			prdPath: string
			baseRef?: string
			baseItemId?: string
			spawner?: string
			mode?: 'once' | 'afk'
			provider?: 'claude' | 'codex'
			model?: string
			effort?: string
			iterations?: number
			noOversee?: boolean
			parallelism?: number
			intent?: 'queue' | 'plan'
	  }

export interface AssignItemInput {
	projectSlug: string
	title?: string
}

export interface PlanInfo {
	worktreePath: string
	branchName: string | null
	planDirName: string
	readmePath: string
	spawner: string
	solverAgent: 'claude' | 'codex' | 'pi'
	hint: string
}

export interface OkenaWorkspacePreview {
	state: 'open' | 'main' | 'register' | 'local' | 'remote' | 'create' | 'standalone' | 'unavailable'
	label: string
	detail: string
	branchName: string
	worktreePath?: string
}

export interface OkenaOpenInfo {
	worktreePath: string
	projectId: string
	terminalId: string
	createdWorkspace: boolean
	focused: boolean
	/** Legacy wire field; focus is input-free and this is always false. */
	notified: boolean
	activated: boolean
	hint: string
}

export interface QueueStatus {
	paused: boolean
	pending: number
	active: number
	/** null means unlimited; the total is unlimited if either lane is. */
	maxConcurrency: number | null
	activeTasks: Array<{ taskId: string; title: string; startedAt: string }>
	lanes?: {
		solve: { pending: number; active: number; maxConcurrency: number | null }
		loop: { pending: number; active: number; maxConcurrency: number | null }
	}
}

export interface ProfileKnowledgeBinding {
	projectSlug: string
	providerId: string
	providerProjectId: string
	characterBudget: number
	allowSharedProject: boolean
}

export interface HelmProfile {
	id: string
	name: string
	createdAt: string
	enabledProjects: string[]
	knowledgeBindings: ProfileKnowledgeBinding[]
	archivedAt: string | null
}

export interface ProfilesState {
	version: 2
	generation: number
	activeProfileId: string
	profiles: HelmProfile[]
}

export interface ProfilesDocument extends ProfilesState {
	configuredProjects: string[]
	configuredKnowledgeProviders: Array<{ id: string; type: 'hold' }>
}

export interface ProfileMutationResult {
	profile: HelmProfile
	state: ProfilesState
}

export interface ProfileActivationResult {
	state: ProfilesState
	applied: boolean
}

export interface DaemonStatus {
	protocolVersion: number
	buildId: string
	uptime: number
	queue: QueueStatus
	projects: string[]
	pollInterval: number
	/** Profile-bound executing scheduled agents; absent only during mixed-version restart. */
	scheduledRuns?: { running: number }
	/** Protocol 31; absent only while an older daemon is being restarted. */
	profile?: HelmProfile
	profileGeneration?: number
}

/** One curated model choice for an agent CLI (src/solver/models.ts). */
export interface ModelOption {
	id: string
	label: string
}

export interface AppConfig {
	projectColors?: Record<string, string>
	projects?: Array<{
		slug: string
		repoPath?: string
		baseBranch?: string
		color?: string
	}>
	solver?: {
		type?: 'default' | 'okena'
		agent?: 'claude' | 'codex' | 'pi'
		model?: string
		workspace?: SolverWorkspace
		concurrency?: number | null
		loopConcurrency?: number | null
	}
	spawner?: { name?: string }
	spawnerAdapters?: Array<{ name: string; available: boolean }>
	/** Curated per-agent model options for model pickers (server-owned). */
	modelCatalog?: Record<'claude' | 'codex' | 'pi', ModelOption[]>
	provider?: Record<string, unknown>
	polling?: Record<string, unknown>
	server?: Record<string, unknown>
	github?: Record<string, unknown>
	scheduledRuns?: { enabled?: boolean; systemTargetsEnabled?: boolean }
}

export type ConfigFieldInput = 'text' | 'password' | 'number' | 'boolean' | 'select' | 'color' | 'textarea'

export interface ConfigFieldOption {
	value: string
	label: string
}

export interface ConfigEditField {
	path: string[]
	label: string
	input: ConfigFieldInput
	required?: boolean
	secret?: boolean
	placeholder?: string
	options?: ConfigFieldOption[]
	/** Number fields may persist null; switching back restores this finite default. */
	unlimited?: { finiteDefault: number }
}

export interface ConfigEditFieldControl extends ConfigEditField {
	type: 'field'
}

export interface ConfigEditListControl {
	type: 'list'
	path: string[]
	addLabel: string
	emptyLabel: string
	itemTitlePath: string[]
	defaultItem: Record<string, unknown>
	fields: ConfigEditField[]
}

export type ConfigEditControl = ConfigEditFieldControl | ConfigEditListControl

export interface ConfigEditSection {
	id: string
	title: string
	description?: string
	controls: ConfigEditControl[]
}

export interface ConfigDocument {
	config: Record<string, unknown>
	dashboard: AppConfig
	edit: { sections: ConfigEditSection[] }
	secretRedaction: string
}

/**
 * PUT /api/config response. `applied: true` means the save was written AND the
 * daemon is restarting itself (launchd KeepAlive respawn) to load it — expect
 * a ~2s unreachable blip. `applied: false` means the save was written but a
 * restart is still needed: `pendingRuns` carries the active-run count when
 * that's the reason (absent when the daemon isn't launchd-managed).
 */
export interface ConfigSaveResult {
	message: string
	applied: boolean
	pendingRuns?: number
}

/** POST /api/daemon/restart response (guard failures arrive as `{ error }`). */
export interface DaemonRestartResult {
	message: string
	applied: boolean
}

// Scheduled-run contracts copied from src/scheduled-runs/contract.ts. Ordinary
// list/history projections stay display-safe; only the no-store editor contract
// carries a prompt through the profile-fenced local-control bridge.
export interface ScheduledSchedule {
	id: string
	profileId: string
	revision: number
	name: string
	enabled: boolean
	target: { kind: 'project'; projectSlug: string; baseRef?: string } | { kind: 'system' }
	agent: 'claude' | 'codex' | 'pi'
	model?: string
	effort?: SolverEffort
	maximumRuntimeMinutes: number
	cron: string
	cadenceKind: 'hourly' | 'daily' | 'weekly' | 'cron'
	timezone: string
	nextRunAt: string | null
	disabledReason: string | null
	archivedAt: string | null
	createdAt: string
	updatedAt: string
}

export interface ScheduledScheduleEditor extends ScheduledSchedule {
	prompt: string
}

export type ScheduledRunState =
	| 'admitted'
	| 'preparing'
	| 'launching'
	| 'running'
	| 'reported_quiet'
	| 'closing'
	| 'closed_quiet'
	| 'needs_attention'
	| 'cancel_requested'
	| 'timeout_requested'
	| 'cancelled'
	| 'timed_out'
	| 'failed'
	| 'interrupted'
	| 'quarantined'
	| 'session_lost'
	| 'skipped_overlap'
	| 'skipped_misfire'
	| 'skipped_profile_archived'
	| 'skipped_project_disabled'
	| 'skipped_system_targets_disabled'
	| 'skipped_capacity'

export interface ScheduledRun {
	id: string
	profileId: string
	scheduleId: string
	scheduleRevision: number
	scheduledFor: string
	localCivilSlot: string
	utcOffsetMinutes: number
	state: ScheduledRunState
	revision: number
	reportKind: 'quiet' | 'needs_attention' | null
	reportSummary: string | null
	startedAt: string | null
	reportedAt: string | null
	closedAt: string | null
	missedCount: number
	missedMany: boolean
	sessionAvailability: 'available' | 'unavailable'
	terminalResolvedAt: string | null
	notificationClaimedAt: string | null
	notificationDeliveredAt: string | null
	createdAt: string
	updatedAt: string
}

export type ScheduledTargetInput =
	| { kind: 'project'; projectSlug: string; baseRef?: string }
	| { kind: 'system'; riskAcknowledgement: 'broad-host-access' }

export interface ScheduledScheduleInput {
	name: string
	enabled: boolean
	definition: {
		prompt: string
		target: ScheduledTargetInput
		agent: 'claude' | 'codex' | 'pi'
		model?: string
		effort?: SolverEffort
		maximumRuntimeMinutes: number
	}
	cron: string
	cadenceKind: 'hourly' | 'daily' | 'weekly' | 'cron'
	timezone: string
}

// ---------------------------------------------------------------------------
// HelmBridge wire shapes (helm-specific, not copied from web/).

/**
 * Daemon response envelope, passed through verbatim: the daemon answers
 * `{ data }` on success and `{ error }` on failure; a network-level failure
 * becomes `{ error: <message> }` in the bridge.
 */
export type HelmResult<T> =
	| { data: T; error?: undefined; status?: undefined }
	| { data?: undefined; error: string; status?: number; sessionMayExist?: true }

/**
 * Full state pushed over `daemon:snapshot`. `status`/`items`/`config` are null
 * until their first successful fetch (`config` is fetched once, then only on
 * demand after a config save).
 */
export interface HelmSnapshot {
	/** Last poll reached the daemon. The topbar connection dot reads this. */
	reachable: boolean
	status: DaemonStatus | null
	items: DashboardItem[] | null
	config: AppConfig | null
}

/** Where a solve run executes (`src/solver/workspace.ts`). */
export type SolverWorkspace = 'worktree' | 'main'

/**
 * Optional body for item action / plan routes. approve/start/retry/plan accept
 * a solver agent, model/effort overrides (`null` clears a stored per-item
 * override), and an execution-workspace override (`null` = config default).
 */
export interface SolverAgentBody {
	solverAgent?: 'claude' | 'codex' | 'pi'
	solverModel?: string | null
	solverEffort?: SolverEffort | null
	solverWorkspace?: SolverWorkspace | null
	executionMode?: 'agent' | 'loop'
}

/**
 * Renderer-facing bridge API (preload implements over ipcRenderer). All
 * daemon HTTP happens in the main process — the file:// renderer never
 * fetches :7474 directly (CORS).
 */
export interface DaemonApi {
	/** Returns the bridge's current snapshot and starts `onSnapshot` pushes for this window. */
	subscribe(): Promise<HelmSnapshot>
	/** Full snapshot pushed whenever polled state actually changed. Returns unsubscribe. */
	onSnapshot(listener: (snapshot: HelmSnapshot) => void): () => void
	item(id: string): Promise<HelmResult<DashboardItem>>
	itemAction(id: string, action: DashboardActionId, body?: SolverAgentBody): Promise<HelmResult<DashboardItem>>
	plan(id: string, body?: SolverAgentBody): Promise<HelmResult<PlanInfo>>
	openOkena(id: string): Promise<HelmResult<OkenaOpenInfo>>
	retryKnowledgeDelivery(itemId: string, deliveryId: string): Promise<HelmResult<{ retried: true }>>
	recoverKnowledgeDelivery(itemId: string): Promise<HelmResult<{ recovered: true; deliveryId: string }>>
	aiPass(id: string, pass: AiPass): Promise<HelmResult<DashboardItem>>
	createItem(body: CreateItemInput): Promise<HelmResult<DashboardItem | DashboardItem[]>>
	assignItem(id: string, body: AssignItemInput): Promise<HelmResult<DashboardItem>>
	/** Promote a captured (ingested) Item into a real task in the source system. */
	sourceTask(id: string): Promise<HelmResult<DashboardItem>>
	setStatus(id: string, status: ItemStatus): Promise<HelmResult<DashboardItem>>
	config(): Promise<HelmResult<ConfigDocument>>
	updateConfig(body: Record<string, unknown>): Promise<HelmResult<ConfigSaveResult>>
	/** Deferred config apply: restart the (idle, launchd-managed) daemon. */
	restartDaemon(): Promise<HelmResult<DaemonRestartResult>>
	/** Pause when running, resume when paused (reads the latest snapshot). */
	pauseToggle(): Promise<HelmResult<{ paused: boolean }>>
	poll(): Promise<HelmResult<{ message: string }>>
	/** Automatic provider polling runs only while the task sidebar is visible. */
	pollWatch(watching: boolean): Promise<HelmResult<{ watching: boolean }>>
	listScheduledRuns(profileId: string): Promise<HelmResult<ScheduledSchedule[]>>
	loadScheduledRun(profileId: string, id: string): Promise<HelmResult<ScheduledScheduleEditor>>
	activeScheduledRuns(profileId: string): Promise<HelmResult<ScheduledRun[]>>
	createScheduledRun(profileId: string, body: ScheduledScheduleInput): Promise<HelmResult<ScheduledSchedule>>
	updateScheduledRun(
		profileId: string,
		id: string,
		body: ScheduledScheduleInput & { revision: number },
	): Promise<HelmResult<ScheduledSchedule>>
	scheduledRunAction(
		profileId: string,
		id: string,
		action: 'archive' | 'enable' | 'disable' | 'run',
		revision?: number,
	): Promise<HelmResult<ScheduledSchedule | ScheduledRun>>
	scheduledRunHistory(profileId: string, id: string, limit?: number): Promise<HelmResult<ScheduledRun[]>>
	cancelScheduledRun(profileId: string, runId: string, revision: number): Promise<HelmResult<ScheduledRun>>
	/** Renderer supplies only safe run identity; main mints adoption identities and owns descriptors. */
	openScheduledTerminal(profileId: string, runId: string, revision: number): Promise<HelmResult<{ status: string }>>
}

/** Main-process-owned profile surface: activation coordinates terminal safety and relaunch. */
export interface ProfilesApi {
	list(): Promise<HelmResult<ProfilesDocument>>
	onChanged(listener: () => void): () => void
	create(name: string, enabledProjects: string[]): Promise<HelmResult<ProfileMutationResult>>
	update(
		id: string,
		body: { name?: string; enabledProjects?: string[]; knowledgeBindings?: ProfileKnowledgeBinding[] },
	): Promise<HelmResult<ProfileMutationResult>>
	archive(id: string): Promise<HelmResult<ProfileMutationResult>>
	restore(id: string): Promise<HelmResult<ProfileMutationResult>>
	activate(id: string): Promise<HelmResult<ProfileActivationResult>>
}

// ---------- Signals (copy of src/signals/contract.ts; type-only, update in the same slice) ----------

export type SignalSource = 'github' | 'mail' | 'agent' | 'slack'
/** Sources a poller reads and reports health for (agent asks are pushed, never polled). */
export type SignalPollSource = 'github' | 'mail' | 'slack'
export type SignalKind =
	| 'review'
	| 'comments'
	| 'ci'
	| 'mention'
	| 'mail'
	| 'sentry'
	| 'ask'
	| 'dm'
	| 'thread'
	| 'answer'
export type SignalState = 'new' | 'seen' | 'snoozed' | 'done'
export type SignalOwner = 'jakub' | 'managed'
export type SignalRouteHow = 'sent' | 'started' | 'replied'
/** Who closed a done thread by hand: Jakub through Helm, or an agent through `helm signal`. */
export type SignalCloser = 'jakub' | 'agent'
/** Where Jakub's answer to an ask was written: the desktop (`helm`) or the phone (`remote`). */
export type SignalReplyVia = 'helm' | 'remote'
export type SignalSourceStatus = 'ok' | 'disabled' | 'unavailable' | 'needs_permission' | 'error'

/** One thread from `GET /api/signals` (heads only; title/head are third-party data). */
export interface SignalThread {
	id: number
	threadKey: string
	source: SignalSource
	kind: SignalKind
	reasons: SignalKind[]
	ref: string
	fullRef: string
	title: string
	head: string
	actor: string | null
	url: string | null
	repo: string | null
	number: number | null
	branch: string | null
	state: SignalState
	owner: SignalOwner
	snoozedUntil: string | null
	lastActivityAt: string
	active: boolean
	closedReason: string | null
	/** A done thread closed by hand: who (null otherwise; absent from an older daemon). */
	closedBy?: SignalCloser | null
	note: string | null
	noteAt: string | null
	managedBy: string | null
	routedAgent: string | null
	routedHow: SignalRouteHow | null
	routedAt: string | null
	/** Agent asks and answers only (null/[] otherwise): body (line breaks kept), http(s) links, the asking Okena terminal (asks only). */
	body: string | null
	links: string[]
	/** Agent asks only ([] otherwise): quick answers the agent offered; absent from daemons before them. */
	choices?: string[]
	/** Agent asks and answers only: the Topic slug it belongs to; absent from older daemons. */
	topic?: string | null
	askTerminal: string | null
	/** Agent asks only: Jakub's answer, kept on the thread whether or not it was delivered. */
	reply: string | null
	replyAt: string | null
	/** Where the reply was written (null without one or before this was recorded; absent from an older daemon). */
	replyVia?: SignalReplyVia | null
	/** When Helm on the Mac took a phone reply for typing (never re-taken; absent from an older daemon). */
	replyClaimedAt?: string | null
	createdAt: string
	updatedAt: string
}

export interface SignalSourceHealth {
	source: SignalPollSource
	status: SignalSourceStatus
	detail: string | null
	lastPollAt: string | null
	lastOkAt: string | null
}

export interface SignalsSnapshot {
	threads: SignalThread[]
	sources: SignalSourceHealth[]
	seq: number
	generatedAt: string
	/** Mail kept out of Needs you in the last 7 days; absent from an older daemon. */
	filteredCount?: number
}

export type SignalFilterReason = 'newsletter' | 'campaign' | 'junk' | 'auto-reply' | 'excluded' | 'bot'
export type SignalFilterSource = 'mail' | 'slack'

/** One filtered mail (heads only), `GET /api/signals/filtered`. */
export interface SignalFilteredEntry {
	id: number
	source: SignalFilterSource
	senderName: string
	senderAddress: string
	/** The address the include list matches (Hide My Email relay decoded). */
	senderIdentity: string
	subject: string
	reason: SignalFilterReason
	mailbox: string | null
	url: string | null
	receivedAt: string
	lastSeenAt: string
	/** Only a mute (exact exclude entry) keeps it out: `i` unmutes instead of always showing. */
	unmute?: true
}

export interface SignalFilteredPage {
	entries: SignalFilteredEntry[]
	total: number
	retentionDays: number
}

/** `POST /api/signals/filtered/:id/include` response. */
export interface SignalIncludeResult {
	address: string
	/** Went onto the include list. */
	added: boolean
	/** Its exact entry left the exclude list (it was muted); absent from older daemons. */
	unmuted?: boolean
}

/** `POST /api/signals/:id/mute` response (`x`, Helm only). */
export interface SignalMuteResult {
	/** Now on the exclude list (relay-decoded). */
	address: string
	added: boolean
	/** Its exact entry left the include list. */
	unincluded: boolean
	/** Jakub's open mail threads from it, closed now. */
	threadIds: number[]
}

/** `POST /api/signals/:id/slack-mute` / `/filtered/:id/slack-include` response. */
export interface SignalSlackMuteResult {
	userId: string
	added: boolean
	unincluded: boolean
	threadIds: number[]
}

/** `POST /api/signals/filtered/:id/slack-include` response. */
export interface SignalSlackIncludeResult {
	userId: string
	added: boolean
	unmuted?: boolean
}

/** `POST /api/signals/:id` body (any subset). */
export interface SignalUpdate {
	state?: SignalState
	owner?: SignalOwner
	snoozedUntil?: string
	managedBy?: string | null
}

/** `POST /api/signals/:id/routed` body. */
export interface SignalRouted {
	agent: string
	how: SignalRouteHow
	/** `replied` only: the reply it typed in, as read; a newer reply refuses the receipt (409). */
	replyAt?: string
}

/** `POST /api/signals/:id/reply` body: Jakub's answer to an agent ask. */
export interface SignalReply {
	text: string
}

/** `POST /api/signals/:id/reply-claim` and `…/reply-claim/release` body (Helm only): the reply read. */
export interface SignalReplyClaim {
	replyAt: string
}

/**
 * `POST /api/signals/:id/answered` body (Helm only): Jakub prompted the ask's terminal at
 * `promptAt`, matched against the ask's `lastActivityAt` = `activityAt`.
 */
export interface SignalAnswered {
	activityAt: string
	promptAt: string
}

// --- Topics (copied from src/topics/contract.ts; parity checked in tests/contracts/maintenance.ts) ---

export type TopicStatus = 'active' | 'paused' | 'done'
export type TopicTurn = 'jakub' | 'agent' | 'others' | 'idle'
export type TopicQuestionFor = 'jakub' | 'others'
export type TopicQuestionState = 'open' | 'answered' | 'dropped'
export type TopicLinkKind = 'branch' | 'pr' | 'task' | 'meeting' | 'doc' | 'url'
export type TopicEventKind =
	| 'created'
	| 'note'
	| 'state'
	| 'next'
	| 'question'
	| 'answer'
	| 'decision'
	| 'link'
	| 'meeting'
	| 'agent'
	| 'worktree'
	| 'pr'
	| 'task'

export interface Topic {
	id: number
	slug: string
	/** Its readable id `HELM·7` (src/topics/topic-id.ts): the area's code at creation and its number under it. */
	code: string
	seq: number
	title: string
	area: string
	status: TopicStatus
	/** What is going on, a short prose paragraph ('' when not written yet). */
	state: string
	next: string
	/** Set by hand (`helm topic set --turn`); null = derived (deriveTurn). */
	turnOverride: TopicTurn | null
	/** Who outside the topic is on the move when nobody here is (e.g. "JVS"); '' when nobody. */
	waitingOn: string
	/**
	 * A paused topic comes back by itself at this time (`helm topic snooze`), or earlier when a new
	 * question for Jakub arrives; null = not snoozed (protocol 72).
	 */
	snoozedUntil: string | null
	createdAt: string
	updatedAt: string
}

export interface TopicQuestion {
	id: number
	topicId: number
	text: string
	for: TopicQuestionFor
	/** Where it came from ("P6", "spec Q1"); '' when not said. */
	source: string
	state: TopicQuestionState
	answer: string | null
	/** The Signals ask that carries a question for Jakub (closed together); null otherwise. */
	signalId: number | null
	askedBy: string
	askedAt: string
	resolvedAt: string | null
	resolvedBy: string | null
	/** The Okena terminal of the agent waiting on it: Helm types the answer there. */
	terminal: string | null
	/** How the answer reached that terminal; null when nothing is (or was) delivered. */
	delivery: TopicQuestionDelivery | null
	/** What to look at before answering (`helm topic ask --link`): credential-free http(s) only. */
	links: TopicQuestionLink[]
}

/** One reference of a question: an http(s) URL and its one-line label ('' = show the URL). */
export interface TopicQuestionLink {
	url: string
	label: string
}

export type TopicDeliveryState = 'pending' | 'sending' | 'delivered' | 'queued' | 'failed' | 'unconfirmed'

export interface TopicQuestionDelivery {
	state: TopicDeliveryState
	detail: string | null
	attempts: number
	at: string | null
}

export interface TopicDecision {
	id: number
	topicId: number
	/** What holds now: the decision itself, short. */
	text: string
	/** What was being decided, the question it answers ('' = not said, as every older decision). */
	question: string
	/** The topic question this decision settles, null when none. */
	questionId: number | null
	/** Who decided ("Jakub"); '' = whoever recorded it (`by`). */
	decidedBy: string
	/** Who recorded it. */
	by: string
	/** When it was decided (may be earlier than recorded). */
	at: string
	/** Where it was decided ("call 4. 12."); '' when not said. */
	source: string
	createdAt: string
}

export interface TopicLink {
	id: number
	topicId: number
	kind: TopicLinkKind
	ref: string
	label: string
	createdAt: string
}

export interface TopicEvent {
	id: number
	topicId: number
	at: string
	kind: TopicEventKind
	text: string
	/** What an answer or a decision replies to: the question ('' when none; older answers read "question → answer"). */
	context: string
	/** Who or what: an agent's name, Jakub, Okena, GitHub, ClientCare. */
	source: string
}

/** A visual on a topic (docs/plans/topics/visuals.md): an image Helm keeps, or a live page it embeds. */
export type TopicVisualKind = 'image' | 'page'
export type TopicImageType = 'png' | 'jpeg' | 'webp'

export interface TopicVisualImage {
	/** Sniffed from the bytes, never the caller's name or declared type. */
	type: TopicImageType
	width: number
	height: number
	bytes: number
	/** Content address of the stored file (lowercase hex). */
	sha256: string
}

export interface TopicVisual {
	id: number
	topicId: number
	/** The question it belongs to (shown with it); null = the whole topic. */
	questionId: number | null
	kind: TopicVisualKind
	/** One line; '' = none (the UI then shows the page's host or "Image"). */
	label: string
	/** Page only: the credential-free http(s) URL. */
	url: string | null
	/** Image only. */
	image: TopicVisualImage | null
	/** '' = none. A later visual with the same key replaces this one. */
	key: string
	/** When it was hidden (by hand or replaced); null = shown. */
	hiddenAt: string | null
	replacedBy: number | null
	/** Page only: whether the URL is on the embed allowlist now (config can change after attaching). */
	embeddable: boolean
	by: string
	createdAt: string
}

/** An Okena worktree whose branch matches one of the topic's `branch` links. */
export interface TopicWorktree {
	name: string
	branch: string
	/** The parent project's name (the repository), '' when unknown. */
	repo: string
	/** The Okena status board column it sits in ("Human", "Agent"), null when none or unknown. */
	column: string | null
	/** What that column means for the topic (Human → jakub …), null when it means nothing. */
	columnTurn: TopicTurn | null
	/** An agent in one of its terminals is working right now (Okena lifecycle). */
	working: boolean
	/** The name of the terminal its agent works in (Okena), '' when unknown. Older daemons omit it. */
	agent?: string
	/** The Okena terminal its agent runs in ("Show in Okena"), null when none. Older daemons omit it. */
	terminal?: TopicWorktreeTerminal | null
	/**
	 * In a column that means Jakub, no agent working: the agent's last message in its terminal (bounded
	 * Markdown), null when it could not be read. Absent otherwise and from older daemons.
	 */
	message?: TopicAgentMessage | null
}

export interface TopicWorktreeTerminal {
	profile: string
	id: string
}

export interface TopicAgentMessage {
	text: string
	/** An earlier part was left out (it is in the terminal). */
	clipped: boolean
}

export interface TopicPullRequest {
	url: string
	repo: string
	number: number
	title: string
	state: 'open' | 'merged' | 'closed' | null
	draft: boolean
}

export interface TopicTask {
	id: string
	title: string
	status: string
	url: string | null
}

/** What Helm sees right now around a topic (TopicsObserver); never stored. */
export interface TopicLive {
	worktrees: TopicWorktree[]
	pullRequests: TopicPullRequest[]
	tasks: TopicTask[]
	/** Open Signals asks filed with `--topic <slug>` (not the ones that carry its own questions). */
	asks: number
	/** When the observation was made; null before the first one (or when the observer is off). */
	observedAt: string | null
	/** A source that could not be read this time (shown, never guessed around). */
	unavailable: string[]
}

export interface TopicCounts {
	questionsForJakub: number
	questionsForOthers: number
	decisions: number
	links: number
}

export interface TopicTurnView {
	turn: TopicTurn
	/** "You: 3 questions, 2 worktrees" */
	text: string
	/** True when `turnOverride` decided it. */
	manual: boolean
}

export interface TopicSummary extends Topic {
	counts: TopicCounts
	live: TopicLive
	turn: TopicTurnView
}

export interface TopicDetail extends TopicSummary {
	questions: TopicQuestion[]
	decisions: TopicDecision[]
	links: TopicLink[]
	events: TopicEvent[]
	/** Newest first: every shown visual and the newest 30 hidden ones. */
	visuals: TopicVisual[]
}

/** One topic `GET /api/topics/find` found, best first. */
export interface TopicFindHit {
	slug: string
	field: 'id' | 'question-id' | 'title' | 'slug' | 'area' | 'next' | 'state' | 'question'
	question: Pick<TopicQuestion, 'id' | 'text' | 'state' | 'for'> | null
}

export interface TopicFindResult {
	query: string
	hits: TopicFindHit[]
}

export interface TopicsSnapshot {
	topics: TopicSummary[]
	observedAt: string | null
}
