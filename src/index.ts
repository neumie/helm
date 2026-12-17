import { dirname, join } from 'node:path'
import { loadOrCreateLocalControlToken } from './auth/local-control.js'
import { loadOrCreateRemoteSignalsCapability, remoteSignalsAuthorized } from './auth/remote-signals-capability.js'
import { ResidentLeaseManager } from './auth/scoped-capability.js'
import { unknownConfigPaths } from './config-document.js'
import { loadConfig } from './config.js'
import { DB, migrateProfileDatabasesToShared } from './db/client.js'
import { TopicAnswerDelivery } from './events/terminal-delivery.js'
import { OkenaClient } from './extensions/okena/client.js'
import { DeployWatcher } from './github/deploy-watcher.js'
import { GhIssueClient } from './github/issues.js'
import { ItemEnricher } from './items/enricher.js'
import { ItemIssueSettler, ItemIssues } from './items/issues.js'
import { validateProfileKnowledgeConfiguration } from './knowledge/bindings.js'
import { KnowledgeIntegration } from './knowledge/integration.js'
import { KnowledgeOutboxDrainer } from './knowledge/outbox-drainer.js'
import { createKnowledgeProviderRegistry } from './knowledge/registry.js'
import { PlanStatusWatcher } from './plan/status-watcher.js'
import { Poller } from './poller/poller.js'
import { configureProfileRuntime } from './profiles/runtime.js'
import { ProfileStore } from './profiles/store.js'
import { createProvider } from './providers/registry.js'
import { Drainer } from './queue/drainer.js'
import { scheduledReporterCommand } from './scheduled-runs/reporter-command.js'
import { ScheduledRunService } from './scheduled-runs/service.js'
import { createApp } from './server/app.js'
import { createGithubSignalReader } from './signals/github-source.js'
import { createCanUnmuteSender, createIncludeSender, createMuteSender } from './signals/include-sender.js'
import { MailReadOnClose } from './signals/mail-mark-read.js'
import { createMailSignalReader } from './signals/mail-source.js'
import { SlackActions } from './signals/slack-actions.js'
import { createSlackSignalReader } from './signals/slack-source.js'
import { createCanUnmuteSlackUser, createIncludeSlackUser, createMuteSlackUser } from './signals/slack-users.js'
import { SignalsWatcher } from './signals/watcher.js'
import { createSolver } from './solver/registry.js'
import { createSpawner } from './spawner/registry.js'
import { createClaudeTerminalReader } from './topics/claude-session.js'
import { parseEmbedHosts } from './topics/embed-policy.js'
import { TopicsMirror } from './topics/mirror.js'
import { TopicsObserver, providerTaskReader } from './topics/observer.js'
import { noteUndeliveredAnswer } from './topics/signals-bridge.js'
import { TopicSnoozeWaker } from './topics/snooze-waker.js'
import { TailnetEmbedHosts } from './topics/tailnet.js'
import { TopicTerminalAnswers } from './topics/terminal-answers.js'
import { createTerminalPromptReader } from './topics/terminal-prompt-reader.js'
import { TopicVisualFiles } from './topics/visual-files.js'
import { scrubAgentSessionEnv } from './util/agent-session-env.js'
import { log } from './util/logger.js'

async function main() {
	process.title = 'helm'
	log.info('helm', 'Starting Helm...')
	// A daemon started from an agent's terminal (`npm run dev`) must not hand that session's identity and
	// model proxy to the agents, almanac, gh and okena it spawns. launchd's daemon has none of it, and one
	// started from Jakub's own shell keeps its Claude/Anthropic configuration (no session identity there).
	const scrubbedAgentEnv = scrubAgentSessionEnv(process.env)
	if (scrubbedAgentEnv.length > 0)
		log.info('helm', `Dropped the launching agent session's environment: ${scrubbedAgentEnv.join(', ')}`)

	const { config, configPath, raw } = loadConfig()
	log.info('helm', `Loaded config: ${config.projects.length} project(s), poll every ${config.polling.intervalSeconds}s`)
	for (const path of unknownConfigPaths(raw)) {
		log.warn('helm', `Ignoring unknown config field: ${path} (not in schema — check for typos/removed options)`)
	}

	const profiles = new ProfileStore(
		process.cwd(),
		config.projects.map(project => project.slug),
	)
	validateProfileKnowledgeConfiguration(config, profiles.getState())
	const profileRuntime = profiles.activeRuntime()
	migrateProfileDatabasesToShared(
		profileRuntime.dbPath,
		profiles.getState().profiles.map(profile => ({
			profileId: profile.id,
			dbPath: join(profiles.profilesDir, profile.id, 'helm.db'),
		})),
		profileRuntime.profile.id,
	)
	configureProfileRuntime(profileRuntime)
	const db = new DB(profileRuntime.dbPath, () => profiles.activeProfile().id)
	const registeredProfileIds = () => profiles.registeredProfileIds()
	log.info('helm', `Active profile: ${profileRuntime.profile.name}`)
	const provider = createProvider(config.provider)
	log.info('helm', `Provider: ${provider.name}`)
	let knowledgeDelivery: KnowledgeOutboxDrainer | undefined
	const knowledge = config.knowledge
		? new KnowledgeIntegration(
				config,
				profileId => profiles.runtimeFor(profileId).profile,
				createKnowledgeProviderRegistry(config),
				() => knowledgeDelivery?.wake(),
			)
		: undefined

	const solver = await createSolver(config)
	log.info(
		'helm',
		`Solver configured: ${config.solver.type}, agent: ${config.solver.agent}, active: ${solver.constructor.name}`,
	)
	const spawner = await createSpawner(config)
	log.info('helm', `Spawner configured: ${config.spawner.name}, active: ${spawner.constructor.name}`)

	// Solve runs are tracked on GitHub issues in the project's repository (task =
	// body, start/result = comments). Best effort: off without a remote or gh.
	const itemIssues = config.github.issues ? new ItemIssues(new GhIssueClient()) : undefined
	const queue = new Drainer(
		config,
		db,
		provider,
		solver,
		undefined,
		() => profiles.getState().profiles.map(profile => profile.id),
		() => profiles.activeProfile().id,
		knowledge,
		itemIssues,
	)
	// Direct Item start routes must stay closed until durable scheduled sessions
	// have restored their shared solve-capacity reservations.
	queue.fenceStartupAdmission()

	// The Drainer recovers stale `processing` Items on start(); queued Items are
	// pulled from the DB by the Drainer's lanes.
	const queuedSolveItems = db.items.countQueuedByKind('solve')
	if (queuedSolveItems > 0) {
		log.info('helm', `Found ${queuedSolveItems} queued solve Item(s)`)
	}

	const enricher = new ItemEnricher(config, db.items, provider, 3, {
		storeForProfile: profileId => db.forProfile(profileId).items,
	})
	const poller = new Poller(config, db, provider, enricher, () => profiles.activeRuntime())
	const deployWatcher = new DeployWatcher(config, db, registeredProfileIds)
	const planStatusWatcher = new PlanStatusWatcher(config, db, registeredProfileIds)
	const issueSettler = itemIssues ? new ItemIssueSettler(itemIssues, config, db, registeredProfileIds) : undefined
	if (knowledge) knowledgeDelivery = new KnowledgeOutboxDrainer(db, knowledge, registeredProfileIds)
	// Signals are global (not per profile) and poll whenever enabled; not gated by the task sidebar watch.
	// Topics: live worktrees/PRs/tasks around each topic, read-only, in memory.
	const topicsObserver = new TopicsObserver(db, { task: providerTaskReader(provider) })
	const topicsMirror = new TopicsMirror(db, () => config.topics.mirrorDir)
	// Image bytes of topic visuals: the daemon's own copy next to the global helm.db (topics are global).
	const topicVisualFiles = new TopicVisualFiles(join(dirname(profileRuntime.dbPath), 'topic-visuals'))
	try {
		const swept = topicVisualFiles.sweep(db.topics.allVisualShas())
		if (swept > 0) log.info('topics', `Removed ${swept} topic image file(s) no visual uses`)
	} catch (err) {
		log.warn('topics', `Topic image sweep failed: ${err instanceof Error ? err.message : err}`)
	}
	// Jakub's own tailnet (`*.<tailnet>.ts.net`) for the topic embed allowlist, read from Tailscale in the background.
	const tailnetEmbedHosts = new TailnetEmbedHosts()
	void tailnetEmbedHosts.start()
	const topicSnoozeWaker = new TopicSnoozeWaker(() => db.topics, { onWoken: () => topicsMirror.changed() })
	// A question bound to an agent's terminal closes when Jakub answers that agent there (terminal-answers.ts).
	// Claude Code's own session registry: which Okena terminal runs which Claude session (claude-session.ts).
	const claudeTerminals = createClaudeTerminalReader()
	const topicTerminalAnswers = new TopicTerminalAnswers(
		db,
		createTerminalPromptReader({ terminals: claudeTerminals }),
		{
			onAnswered: () => topicsMirror.changed(),
		},
	)
	// Answers to Topic questions bound to an Okena terminal are typed into it (docs/live-events.md); an asking
	// agent that moved to another terminal (`claude --resume`) is found by its Claude session.
	const okena = new OkenaClient()
	const topicAnswerDelivery = new TopicAnswerDelivery({
		store: db.topics,
		events: db.events,
		clients: () => {
			const ids = okena.profileIds()
			return ids.length > 0 ? ids.map(id => okena.forProfile(id)) : [okena]
		},
		sessions: {
			terminalOf: session => claudeTerminals.terminalOf(session),
			sessionOf: async terminal => (await claudeTerminals.session(terminal))?.sessionId ?? null,
		},
		onUndelivered: (job, outcome) => {
			if (outcome.state === 'failed' || outcome.state === 'unconfirmed')
				noteUndeliveredAnswer(
					db,
					job.questionId,
					{ state: outcome.state, detail: outcome.detail },
					outcome.terminal ?? job.terminal,
					new Date(),
				)
		},
	})
	const signalsWatcher = new SignalsWatcher(config, db, {
		github: createGithubSignalReader(config),
		mail: createMailSignalReader(config),
		slack: createSlackSignalReader(config),
	})
	const slackActions = new SlackActions()
	// The only resident-admission lease is daemon-memory scoped. Scheduled recovery
	// still starts before HTTP and queue admission, even while recurrence is disabled.
	const residentLeases = new ResidentLeaseManager()
	const localControlToken = await loadOrCreateLocalControlToken()
	// Dismissing a mail thread marks its messages read in Apple Mail (signals.mail.markReadOnDone).
	const mailReadOnClose = new MailReadOnClose(config, {
		messagesOf: id => db.signals.mailMessages(id),
		stillClosed: id => db.signals.get(id)?.state === 'done',
	})
	// Helm Remote's capability for the Signals and Topics remote routes (docs/remote/signals-v1.md,
	// docs/remote/topics-v1.md). Its failure only leaves Remote Signals and Topics off (503); never log
	// the value.
	const remoteSignalsCapability = await loadOrCreateRemoteSignalsCapability().catch((err: unknown) => {
		log.warn(
			'signals',
			`Remote Signals and Topics are off: ${err instanceof Error ? err.message : 'capability unavailable'}`,
		)
		return undefined
	})
	const scheduledRuns = new ScheduledRunService(config, db, queue, {
		profiles: () => profiles.getState().profiles.map(profile => profiles.runtimeFor(profile.id)),
		hasResidentLease: () => residentLeases.isActive(),
		reporterCommand: scheduledReporterCommand(),
	})

	// Start API server
	const app = createApp(
		config,
		configPath,
		db,
		queue,
		poller,
		provider,
		spawner,
		enricher,
		{
			store: profiles,
			runtime: () => profiles.activeRuntime(),
			applyRuntime: configureProfileRuntime,
			localControlToken,
			scheduled: {
				service: scheduledRuns,
				controlToken: localControlToken,
				residentLeases,
				profileIds: () => profiles.registeredProfileIds(),
			},
			knowledge,
			signals: {
				watcher: signalsWatcher,
				includeSender: createIncludeSender(configPath, config),
				muteSender: createMuteSender(configPath, config),
				canUnmuteSender: createCanUnmuteSender(config),
				slackReply: (thread, text) => slackActions.reply(thread, text),
				muteSlackUser: createMuteSlackUser(configPath, config),
				includeSlackUser: createIncludeSlackUser(configPath, config),
				canUnmuteSlackUser: createCanUnmuteSlackUser(config),
				onThreadClosed: (thread, by, before) => mailReadOnClose.closed(thread, by, before),
				remoteAuthorized: remoteSignalsCapability
					? c => remoteSignalsAuthorized(c.req.header('Authorization'), remoteSignalsCapability)
					: undefined,
			},
			topics: {
				// Helm Remote reads Topics with the same capability as Signals (docs/remote/topics-v1.md).
				remoteAuthorized: remoteSignalsCapability
					? c => remoteSignalsAuthorized(c.req.header('Authorization'), remoteSignalsCapability)
					: undefined,
				onChanged: () => topicsMirror.changed(),
				okenaWebUrl: () => config.topics.okenaWebUrl,
				visualFiles: topicVisualFiles,
				embedHosts: () => [...parseEmbedHosts(config.topics.embedHosts), ...tailnetEmbedHosts.hosts()],
				// No embedded page may be the daemon itself (Electron's embed session refuses its port anyway).
				daemonPort: config.server.port,
				live: {
					live: topic => topicsObserver.liveFor(topic),
					observedAt: () => topicsObserver.observedAt(),
					refresh: () => topicsObserver.refresh(),
				},
			},
		},
		scheduledRuns,
		watching => {
			deployWatcher.setWatching(watching)
			planStatusWatcher.setWatching(watching)
		},
	)
	// Restore durable scheduled agents into the shared solve budget before either
	// HTTP routes or direct Item-start surfaces can admit work. Disabled recurrence
	// still recovers sessions.
	await scheduledRuns.start()
	queue.openStartupAdmission()
	queue.start()

	const { serve } = await import('@hono/node-server')
	serve({ fetch: app.fetch, port: config.server.port, hostname: config.server.host }, () => {
		log.success('helm', `API: http://${config.server.host}:${config.server.port}/api (clients: helm + extension)`)
	})

	// Start polling
	poller.start()

	// One-time backfill of eligible display, assessment, and branch enrichment.
	enricher.backfill()

	// Start read-only background observation independently of the queue.
	deployWatcher.start()
	planStatusWatcher.start()
	issueSettler?.start()
	knowledgeDelivery?.start()
	signalsWatcher.start()
	topicsObserver.start()
	topicsMirror.start()
	topicSnoozeWaker.start()
	topicAnswerDelivery.start()
	topicTerminalAnswers.start()

	// Graceful shutdown. Enricher/Drainer/HTTP do not yet expose a complete
	// admission-and-drain contract, so SQLite deliberately remains open until
	// process termination rather than being closed after only observer drains.
	let shuttingDown: Promise<void> | null = null
	const shutdown = () => {
		shuttingDown ??= (async () => {
			log.info('helm', 'Shutting down...')
			topicSnoozeWaker.stop()
			tailnetEmbedHosts.stop()
			const pollingStopped = poller.stop()
			enricher.stop()
			queue.stop()
			await Promise.allSettled([
				pollingStopped,
				deployWatcher.stop(),
				planStatusWatcher.stop(),
				issueSettler?.stop(),
				scheduledRuns.stop(),
				knowledgeDelivery?.stop(),
				signalsWatcher.stop(),
				topicsObserver.stop(),
				topicsMirror.stop(),
				topicAnswerDelivery.stop(),
				topicTerminalAnswers.stop(),
			])
			process.exit(0)
		})()
		return shuttingDown
	}
	process.on('SIGINT', () => void shutdown())
	process.on('SIGTERM', () => void shutdown())
}

main().catch(err => {
	log.error('helm', 'Fatal error', err)
	process.exit(1)
})
