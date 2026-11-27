import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { dispatchSolveItem } from '../src/actions/dispatcher.js'
import {
	CONFIG_SECRET_REDACTION,
	buildConfigDocument,
	configSchemaAcceptsPath,
	unknownConfigPaths,
} from '../src/config-document.js'
import { configSchema } from '../src/config.js'
import type { HelmConfig } from '../src/config.js'
import { DB } from '../src/db/client.js'
import { MIGRATIONS } from '../src/db/schema.js'
import { DeployWatcher, httpUrlOrNull, parsePrUrl } from '../src/github/deploy-watcher.js'
import { ItemCommands } from '../src/items/commands.js'
import { buildItemExecutionContext } from '../src/items/context.js'
import { toDashboardItem, toDashboardItems } from '../src/items/contract.js'
import { resolveItemWorkspace } from '../src/items/identity.js'
import { observeItemRun } from '../src/items/observation.js'
import type { ItemPayload, SolverEffort } from '../src/items/schema.js'
import { PlanStatusWatcher, parseGithubPlanQueues } from '../src/plan/status-watcher.js'
import { PlanWorkspace } from '../src/plan/workspace.js'
import { Poller } from '../src/poller/poller.js'
import { ProviderUnavailableError } from '../src/providers/provider.js'
import { Drainer } from '../src/queue/drainer.js'
import { AlmanacLoopRunner } from '../src/queue/loop-runner.js'
import type { LoopRunParams, LoopRunResult, LoopRunner } from '../src/queue/loop-runner.js'
import { processLoopItem, processSolveItem } from '../src/queue/worker.js'
import { createApp } from '../src/server/app.js'
import { apiRoutes } from '../src/server/routes/api.js'
import { createAgentAdapter } from '../src/solver/agent-adapter.js'
import { buildPlanningPrompt, buildPrompt } from '../src/solver/prompt-builder.js'
import type { SolveParams, SolveResult, Solver } from '../src/solver/solver.js'
import {
	createSpawner,
	createSpawnerRegistry,
	listSpawnerAdapters,
	spawnerNameSchema,
} from '../src/spawner/registry.js'
import type { PlanningSessionParams, PlanningSessionResult, Spawner } from '../src/spawner/spawner.js'
import type { SolverResult as SolverResultFile } from '../src/types.js'
import { phaseError, taskCancelled } from '../src/util/errors.js'
import { createWorktree, withRepoLock } from '../src/worktree/manager.js'

// apiRoutes enqueues newly-created Items for background AI enrichment; tests that
// don't inspect that handoff can use a no-op stub.
const fakeEnricher = { enqueue() {} }

function recordPreparedPlan(
	commands: ItemCommands,
	id: string,
	fields: Parameters<ItemCommands['recordPlanPrepared']>[1],
) {
	commands.beginPlanning(id)
	return commands.recordPlanPrepared(id, fields)
}

function withTempDb(fn: (db: DB) => Promise<void> | void) {
	const dir = mkdtempSync(join(tmpdir(), 'helm-items-'))
	const db = new DB(join(dir, 'helm.db'))
	return Promise.resolve(fn(db)).finally(() => {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	})
}

function git(cwd: string, args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function gitWorkspaceConfig(t: TestContext): HelmConfig {
	const repoPath = mkdtempSync(join(tmpdir(), 'helm-item-fixture-repo-'))
	t.after(() => rmSync(repoPath, { recursive: true, force: true }))
	git(repoPath, ['init', '-b', 'main'])
	git(repoPath, [
		'-c',
		'user.name=Helm Test',
		'-c',
		'user.email=helm@example.test',
		'commit',
		'--allow-empty',
		'-m',
		'fixture',
	])
	return { ...config, projects: [{ ...config.projects[0], repoPath }] }
}

function gitFixtureWorktree(config: HelmConfig, path: string, branch: string): void {
	git(config.projects[0].repoPath, ['worktree', 'add', '-b', branch, path, 'main'])
}

function parseJsonObject(value: string, source: string): Record<string, unknown> {
	try {
		return JSON.parse(value) as Record<string, unknown>
	} catch (error) {
		throw new Error(`Could not parse JSON from ${source}`, { cause: error })
	}
}

function readJsonObject(path: string): Record<string, unknown> {
	return parseJsonObject(readFileSync(path, 'utf-8'), path)
}

function solvePayload(db: DB, id: string): Extract<ItemPayload, { kind: 'solve' }> {
	const item = db.items.get(id)
	if (!item || item.payload.kind !== 'solve') throw new Error(`Expected solve Item ${id}`)
	return item.payload
}

const config: HelmConfig = {
	provider: {
		type: 'contember',
		apiBaseUrl: 'https://example.test',
		projectSlug: 'helm',
		apiToken: 'token',
		statuses: ['new'],
	},
	projects: [{ slug: 'helm', repoPath: '/repo', baseBranch: 'main' }],
	polling: { intervalSeconds: 60 },
	solver: {
		type: 'default',
		agent: 'claude',
		workspace: 'worktree',
		concurrency: 2,
		loopConcurrency: 1,
		timeoutMinutes: 30,
		branchNaming: { enabled: false },
		displayName: { enabled: false },
		triage: { enabled: false },
		modelGuidance: {},
	},
	spawner: { name: 'default' },
	scheduledRuns: { enabled: false, systemTargetsEnabled: false },
	server: { port: 7474, host: 'localhost' },
	github: {
		createPrs: false,
		postComments: true,
		prPrefix: '[Helm]',
		trackDeployments: false,
		deployPollSeconds: 120,
	},
}

const queue = {
	getStatus: () => ({ paused: false, pending: 0, active: 0, maxConcurrency: 2, activeTasks: [] }),
	enqueue: () => undefined,
	processOne: () => true,
	canProcessOneItem: () => ({ ok: true as const }),
	processOneItem: () => true,
	canRetryItem: () => ({ ok: true as const }),
	cancel: () => false,
	cancelItem: () => false,
	retryItem: () => {
		throw new Error('not implemented')
	},
	pause: () => undefined,
	resume: () => undefined,
	wake: () => undefined,
}

const poller = { pollOnce: async () => undefined }
const provider = {
	name: 'fake',
	pollNewTasks: async () => [],
	getTaskContext: async () => null,
	resolveTaskSummary: async () => null,
	postComment: async () => null,
}
const spawner = {
	name: 'fake',
	startPlanningSession: async () => {
		throw new Error('not implemented')
	},
}

function configEditPathArrays(document: ReturnType<typeof buildConfigDocument>): string[][] {
	return document.edit.sections.flatMap(section =>
		section.controls.flatMap(control => {
			if (control.type === 'field') return [control.path]
			return control.fields.map(field => [...control.path, '*', ...field.path])
		}),
	)
}

function configEditPaths(document: ReturnType<typeof buildConfigDocument>): string[] {
	return configEditPathArrays(document).map(path => path.join('.'))
}

test('DB migration drops legacy Task + chat storage, keeps Items and poll_state', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-schema-reset-'))
	const dbPath = join(dir, 'helm.db')
	const db = new DB(dbPath)
	db.close()

	const sqlite = new Database(dbPath, { readonly: true })
	try {
		const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
			name: string
		}>
		const tableNames = tables.map(table => table.name)
		// Legacy Task model is gone.
		assert.equal(tableNames.includes('tasks'), false)
		assert.equal(tableNames.includes('event_log'), false)
		assert.equal(tableNames.includes('chat_sessions'), false)
		assert.equal(tableNames.includes('chat_messages'), false)
		// Item model + provider watermark survive.
		assert.equal(tableNames.includes('items'), true)
		assert.equal(tableNames.includes('item_events'), true)
		assert.equal(tableNames.includes('poll_state'), true)
	} finally {
		sqlite.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('DB migration permits unassigned Item identity without changing existing Items or events', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-unassigned-migration-'))
	const dbPath = join(dir, 'helm.db')
	const legacy = new Database(dbPath)
	try {
		for (const migration of MIGRATIONS.filter(entry => entry.version <= 30)) {
			legacy.exec(migration.sql)
			legacy.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(migration.version)
		}
		legacy
			.prepare(
				`INSERT INTO items (id, kind, status, project_slug, title, base_ref, payload, created_at, updated_at)
				 VALUES ('assigned-before-v31', 'solve', 'ready', 'helm', 'Existing', 'main', '{"kind":"solve","prompt":"x"}', ?, ?)`,
			)
			.run('2026-07-30T00:00:00.000Z', '2026-07-30T00:00:00.000Z')
		legacy
			.prepare('INSERT INTO item_events (profile_id, item_id, event_type, created_at) VALUES (?, ?, ?, ?)')
			.run('work', 'assigned-before-v31', 'existing_event', '2026-07-30T00:00:01.000Z')
	} finally {
		legacy.close()
	}

	const db = new DB(dbPath)
	try {
		assert.equal(db.items.get('assigned-before-v31')?.projectSlug, 'helm')
		assert.equal(db.items.get('assigned-before-v31')?.baseRef, 'main')
		assert.equal(db.items.getEvents('assigned-before-v31')[0]?.eventType, 'existing_event')
		const sqlite = new Database(dbPath)
		try {
			const columns = sqlite.prepare('PRAGMA table_info(items)').all() as Array<{ name: string; notnull: number }>
			assert.equal(columns.find(column => column.name === 'project_slug')?.notnull, 0)
			assert.equal(columns.find(column => column.name === 'base_ref')?.notnull, 0)
			assert.throws(
				() =>
					sqlite
						.prepare(
							`INSERT INTO items (id, kind, status, project_slug, title, base_ref, payload, created_at, updated_at)
							 VALUES ('invalid-half-assigned', 'solve', 'ready', NULL, 'Invalid', 'main', '{"kind":"solve","prompt":"x"}', ?, ?)`,
						)
						.run('2026-07-30T00:00:00.000Z', '2026-07-30T00:00:00.000Z'),
				/CHECK constraint failed/,
			)
			assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [])
		} finally {
			sqlite.close()
		}
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('DB migration renames legacy loop Items and removes harden Items', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-remove-harden-'))
	const dbPath = join(dir, 'helm.db')
	const legacy = new Database(dbPath)
	try {
		for (const migration of MIGRATIONS.filter(entry => entry.version <= 19)) {
			legacy.exec(migration.sql)
			legacy.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(migration.version)
		}
		const insertItem = legacy.prepare(`
INSERT INTO items (id, kind, status, project_slug, title, base_ref, payload, created_at, updated_at)
VALUES (?, ?, 'done', 'helm', ?, 'main', ?, '2026-07-13T00:00:00.000Z', '2026-07-13T00:00:00.000Z')
`)
		insertItem.run('legacy-harden', 'harden', 'Legacy harden', JSON.stringify({ kind: 'harden', target: 'src' }))
		insertItem.run(
			'legacy-loop',
			'ralph',
			'Legacy loop',
			JSON.stringify({ kind: 'ralph', prdPath: 'docs/plans/legacy/prd.md' }),
		)
		legacy
			.prepare('INSERT INTO item_events (item_id, event_type, created_at) VALUES (?, ?, ?)')
			.run('legacy-harden', 'loop_completed', '2026-07-13T00:00:00.000Z')
	} finally {
		legacy.close()
	}

	const db = new DB(dbPath)
	try {
		assert.equal(db.items.get('legacy-harden'), null)
		assert.equal(db.items.getEvents('legacy-harden').length, 0)
		assert.equal(db.items.get('legacy-loop')?.kind, 'loop')
		assert.equal(db.items.get('legacy-loop')?.payload.kind, 'loop')
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('DB migration moves automatic triage rows to Inbox and manual rows to Queue', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-inbox-migration-'))
	const dbPath = join(dir, 'helm.db')
	const legacy = new Database(dbPath)
	try {
		for (const migration of MIGRATIONS.filter(entry => entry.version <= 20)) {
			legacy.exec(migration.sql)
			legacy.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(migration.version)
		}
		const insert = legacy.prepare(`
INSERT INTO items (id, kind, status, project_slug, title, source, base_ref, payload, created_at, updated_at)
VALUES (?, 'solve', 'triage', 'helm', ?, ?, 'main', ?, '2026-07-14T00:00:00.000Z', '2026-07-14T00:00:00.000Z')
`)
		insert.run(
			'automatic',
			'Automatic task',
			JSON.stringify({ provider: 'contember', externalId: 'task-1' }),
			JSON.stringify({ kind: 'solve', prompt: 'automatic' }),
		)
		insert.run('manual', 'Manual plan', null, JSON.stringify({ kind: 'solve', prompt: 'manual' }))
		legacy
			.prepare('INSERT INTO item_events (item_id, event_type, payload, created_at) VALUES (?, ?, ?, ?)')
			.run(
				'automatic',
				'item_status_set',
				JSON.stringify({ from: 'triage', to: 'triage', status: 'triage' }),
				'2026-07-14T00:00:00.000Z',
			)
	} finally {
		legacy.close()
	}

	const db = new DB(dbPath)
	try {
		assert.equal(db.items.get('automatic')?.status, 'inbox')
		assert.equal(db.items.get('automatic')?.queuedAt, null)
		assert.equal(db.items.get('manual')?.status, 'ready')
		assert.equal(db.items.get('manual')?.queuedAt, '2026-07-14T00:00:00.000Z')
		assert.deepEqual(parseJsonObject(String(db.items.getEvents('automatic')[0]?.payload), 'migrated event'), {
			from: 'inbox',
			to: 'inbox',
			status: 'inbox',
		})
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('DB migration moves previously planned waiting Items into human-owned Active work', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-planned-active-migration-'))
	const dbPath = join(dir, 'helm.db')
	const legacy = new Database(dbPath)
	try {
		for (const migration of MIGRATIONS.filter(entry => entry.version <= 22)) {
			legacy.exec(migration.sql)
			legacy.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(migration.version)
		}
		legacy
			.prepare(`
INSERT INTO items (
  id, kind, status, work_mode, project_slug, title, source, base_ref, payload,
  worktree_path, branch_name, plan_dir_name, planned_at, created_at, updated_at
) VALUES (?, 'solve', 'inbox', NULL, 'helm', ?, ?, 'main', ?, ?, ?, ?, ?, ?, ?)
`)
			.run(
				'planned-before-active',
				'Planned task',
				JSON.stringify({ provider: 'contember', externalId: 'planned-task' }),
				JSON.stringify({ kind: 'solve', prompt: 'planned' }),
				'/tmp/planned-before-active',
				'feat/planned-task',
				'2026-07-15-planned-task',
				'2026-07-15T10:00:00.000Z',
				'2026-07-15T09:00:00.000Z',
				'2026-07-15T10:00:00.000Z',
			)
	} finally {
		legacy.close()
	}

	const db = new DB(dbPath)
	try {
		const item = db.items.get('planned-before-active')
		assert.equal(item?.status, 'active')
		assert.equal(item?.workMode, 'manual')
		assert.equal(item?.startedAt, '2026-07-15T10:00:00.000Z')
	} finally {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('Drainer defaults to paused and persists explicit queue admission choices across restarts', () =>
	withTempDb(db => {
		const fresh = new Drainer(config, db, provider, {} as never)
		assert.equal(fresh.isPaused(), true) // default: automatic admission is off

		fresh.resume()
		assert.equal(fresh.isPaused(), false)

		// A new Drainer on the same DB (simulating a daemon restart) stays resumed.
		const resumed = new Drainer(config, db, provider, {} as never)
		assert.equal(resumed.isPaused(), false)

		resumed.pause()
		const afterPause = new Drainer(config, db, provider, {} as never)
		assert.equal(afterPause.isPaused(), true)
	}))

test('Drainer quiesce blocks direct starts and retries without persisting pause', () =>
	withTempDb(db => {
		const drainer = new Drainer(config, db, provider, {} as never)
		drainer.resume()
		drainer.start()
		assert.equal(drainer.quiesce(), true)
		assert.equal(drainer.isQuiescing(), true)
		assert.equal(drainer.quiesce(), false) // second caller cannot acquire/release the first guard
		assert.equal(drainer.processOneItem('missing'), false)
		assert.throws(() => drainer.retryItem('missing'), /restarting/)
		assert.equal(drainer.isPaused(), false)
		drainer.unquiesce()
		assert.equal(drainer.isQuiescing(), false)
		drainer.stop()
	}))

test('unknownConfigPaths flags config keys the schema does not recognize', () => {
	const base = {
		provider: { type: 'contember', apiBaseUrl: 'https://x.test', projectSlug: 'v', apiToken: 't' },
		projects: [{ slug: 'v', repoPath: '/r' }],
	}
	assert.deepEqual(unknownConfigPaths(base), [])
	assert.deepEqual(unknownConfigPaths({ ...base, solver: { concurrency: 4 } }), [])
	assert.deepEqual(unknownConfigPaths({ ...base, solver: { setupDelaySeconds: 9 }, bogus: 1 }), [
		'solver.setupDelaySeconds',
		'bogus',
	])
})

class FakeSolveSolver implements Solver {
	readonly calls: SolveParams[] = []
	maxConcurrent = 0
	private active = 0

	constructor(
		private readonly worktreeRoot: string,
		private readonly delayMs = 0,
		private readonly resultPatch: Partial<SolverResultFile> = {},
	) {}

	async solve(params: SolveParams): Promise<SolveResult> {
		this.calls.push(params)
		this.active++
		this.maxConcurrent = Math.max(this.maxConcurrent, this.active)
		try {
			if (this.delayMs > 0) await sleep(this.delayMs)
			// Main-workspace runs execute in the canonical checkout, like real solvers.
			const worktreePath =
				params.workspaceMode === 'main'
					? params.projectConfig.repoPath
					: (params.existingWorktreePath ?? join(this.worktreeRoot, params.taskId))
			mkdirSync(worktreePath, { recursive: true })
			const taskContext = params.onWorktreeReady(worktreePath)
			void taskContext
			mkdirSync(dirname(params.resultPath), { recursive: true })
			writeFileSync(
				params.resultPath,
				JSON.stringify({
					summary: `Solved ${params.taskTitle}`,
					filesChanged: ['src/example.ts'],
					...this.resultPatch,
				}),
				'utf-8',
			)
			return {
				worktreePath,
				branchName: params.branchName,
				outcome: {
					exitCode: 0,
					events: [{ type: 'command', detail: `ran ${params.taskTitle}` }],
					rawOutput: 'ok',
				},
			}
		} finally {
			this.active--
		}
	}
}

class SnapshotMutatingSolver implements Solver {
	constructor(private readonly worktreeRoot: string) {}

	async solve(params: SolveParams): Promise<SolveResult> {
		const worktreePath = params.existingWorktreePath ?? join(this.worktreeRoot, params.taskId)
		mkdirSync(worktreePath, { recursive: true })
		const workspace = new PlanWorkspace(worktreePath, params.planDirName)
		const prompt = buildPrompt(params.onWorktreeReady(worktreePath), {
			planDirName: params.planDirName,
			worktreePath,
			resultPath: params.resultPath,
		})
		const snapshot = (params as { onPromptSnapshot?: (prompt: string) => void }).onPromptSnapshot
		snapshot?.(prompt)
		workspace.writeReadme('AFTER snapshot artifact')
		mkdirSync(dirname(params.resultPath), { recursive: true })
		writeFileSync(
			params.resultPath,
			JSON.stringify({ summary: `Solved ${params.taskTitle}`, filesChanged: ['src/example.ts'] }),
			'utf-8',
		)
		return {
			worktreePath,
			branchName: params.branchName,
			outcome: {
				exitCode: 0,
				events: [],
			},
		}
	}
}

class CancellingWorktreeSolver implements Solver {
	constructor(private readonly worktreeRoot: string) {}

	async solve(params: SolveParams): Promise<SolveResult> {
		const worktreePath = join(this.worktreeRoot, params.taskId)
		mkdirSync(worktreePath, { recursive: true })
		params.onWorktreeReady(worktreePath)
		throw taskCancelled()
	}
}

class FakePlanningSpawner implements Spawner {
	readonly calls: PlanningSessionParams[] = []

	constructor(
		private readonly worktreeRoot: string,
		readonly name = 'fake',
	) {}

	async startPlanningSession(params: PlanningSessionParams): Promise<PlanningSessionResult> {
		this.calls.push(params)
		const worktreePath = params.existingWorktreePath ?? join(this.worktreeRoot, params.branchName.replace(/\//g, '-'))
		mkdirSync(worktreePath, { recursive: true })
		const workspace = new PlanWorkspace(worktreePath, params.planDirName)
		const taskContext = params.onWorktreeReady(worktreePath)
		workspace.writeContext(`Task: ${taskContext.title}\n\nDescription:\n${taskContext.description ?? ''}\n`)
		workspace.writePlanningPrompt('fake planning prompt')
		return {
			worktreePath,
			branchName: params.branchName,
			hint: `planned ${params.taskTitle}`,
		}
	}
}

class FakeLoopRunner implements LoopRunner {
	readonly calls: LoopRunParams[] = []

	get loopCalls(): LoopRunParams[] {
		return this.calls.filter(call => call.payload.kind === 'loop')
	}

	constructor(
		private readonly delayMs = 0,
		private readonly runId = 'loop-run-1',
	) {}

	async runLoop(params: LoopRunParams): Promise<LoopRunResult> {
		this.calls.push(params)
		params.onRunId(this.runId)
		if (this.delayMs > 0) await sleep(this.delayMs)
		return { runId: this.runId, exitCode: 0 }
	}
}

class FailingLoopRunner implements LoopRunner {
	async runLoop(params: LoopRunParams): Promise<LoopRunResult> {
		params.onRunId(`${params.payload.kind}-failed-run`)
		throw phaseError('loop', `${params.payload.kind} runner failed`)
	}
}

async function waitFor(assertion: () => boolean, message: string): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (assertion()) return
		await sleep(10)
	}
	throw new Error(message)
}

test('Config Document redacts dashboard config and validates edit metadata against schema paths', () => {
	const document = buildConfigDocument(
		{
			...config,
			provider: { ...config.provider, apiToken: 'secret-token', taskBaseUrl: 'https://tasks.example.test/' },
			solver: { ...config.solver, transformer: 'stale-transformer' },
		},
		config,
	)

	assert.equal('apiToken' in document.dashboard.provider, false)
	assert.equal(document.dashboard.taskBaseUrl, 'https://tasks.example.test/')
	assert.deepEqual(document.dashboard.spawner, { name: 'default' })
	assert.deepEqual(document.dashboard.spawnerAdapters, listSpawnerAdapters())
	assert.equal((document.dashboard.solver as Record<string, unknown>).transformer, undefined)
	assert.equal((document.config.solver as Record<string, unknown>).transformer, undefined)
	assert.equal(document.config.provider.apiToken, CONFIG_SECRET_REDACTION)

	const editablePaths = configEditPaths(document)
	assert.ok(!editablePaths.includes('solver.transformer'))
	assert.ok(editablePaths.includes('spawner.name'))
	assert.ok(editablePaths.includes('provider.apiToken'))
	assert.deepEqual(
		// Validate on segment arrays — model ids in record keys contain dots.
		configEditPathArrays(document)
			.filter(path => !configSchemaAcceptsPath(path))
			.map(path => path.join('.')),
		[],
	)
})

test('Config Document shows the owning provider for curated AI helper models', () => {
	const document = buildConfigDocument(
		{
			...config,
			solver: {
				...config.solver,
				branchNaming: { enabled: true, model: 'gpt-5.6-luna' },
				displayName: { enabled: true, agent: 'claude', model: 'gpt-5.6-luna' },
			},
		},
		config,
	)

	assert.equal(document.config.solver.branchNaming.agent, 'codex')
	assert.equal(document.config.solver.displayName.agent, 'codex')
})

test('Agent Adapter selects command shape, labels, interactive commands, and timeline parsing', () => {
	const claude = createAgentAdapter({ ...config.solver, agent: 'claude', model: 'claude-opus-4' })
	assert.equal(claude.agent, 'claude')
	assert.equal(claude.label, 'Claude Code')
	assert.deepEqual(claude.buildHeadlessInvocation(), {
		command: 'claude',
		args: ['-p', '--output-format', 'json', '--dangerously-skip-permissions', '--model', 'claude-opus-4'],
		label: 'claude-invoker',
	})
	assert.deepEqual(claude.buildHeadlessInvocation('high'), {
		command: 'claude',
		args: [
			'-p',
			'--output-format',
			'json',
			'--dangerously-skip-permissions',
			'--model',
			'claude-opus-4',
			'--effort',
			'high',
		],
		label: 'claude-invoker',
	})
	assert.equal(
		claude.buildInteractiveCommand('.helm-prompt.txt', '/tmp/work tree', 'max'),
		"cd '/tmp/work tree' && 'claude' '--dangerously-skip-permissions' '--effort' 'max' '--model' 'claude-opus-4' \"$(cat '.helm-prompt.txt')\"",
	)
	assert.deepEqual(
		claude.parseTimeline(
			JSON.stringify([
				{ type: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] },
			]),
		),
		[{ type: 'command', detail: 'npm test' }],
	)

	const codex = createAgentAdapter({ ...config.solver, agent: 'codex', model: 'gpt-5' })
	assert.equal(codex.agent, 'codex')
	assert.equal(codex.label, 'Codex')
	assert.deepEqual(codex.buildHeadlessInvocation(), {
		command: 'codex',
		args: [
			'exec',
			'--dangerously-bypass-approvals-and-sandbox',
			'--sandbox',
			'danger-full-access',
			'-',
			'--model',
			'gpt-5',
		],
		label: 'codex-invoker',
	})
	assert.deepEqual(codex.buildHeadlessInvocation('xhigh'), {
		command: 'codex',
		args: [
			'exec',
			'--dangerously-bypass-approvals-and-sandbox',
			'--sandbox',
			'danger-full-access',
			'-',
			'--model',
			'gpt-5',
			'--config',
			'model_reasoning_effort="xhigh"',
		],
		label: 'codex-invoker',
	})
	assert.deepEqual(codex.parseTimeline('codex raw output'), [])
	assert.equal(
		codex.buildInteractiveCommand('docs/plans/demo/.planning-prompt.txt', '/tmp/work tree', 'xhigh'),
		"cd '/tmp/work tree' && 'codex' '--dangerously-bypass-approvals-and-sandbox' '--sandbox' 'danger-full-access' '--config' 'model_reasoning_effort=\"xhigh\"' '--model' 'gpt-5' \"$(cat 'docs/plans/demo/.planning-prompt.txt')\"",
	)

	const pi = createAgentAdapter({ ...config.solver, agent: 'pi', model: 'openai-codex/gpt-5.6-luna' })
	assert.equal(pi.agent, 'pi')
	assert.equal(pi.label, 'Pi')
	assert.deepEqual(pi.buildHeadlessInvocation('max'), {
		command: 'pi',
		args: ['--mode', 'json', '--approve', '--model', 'openai-codex/gpt-5.6-luna', '--thinking', 'max'],
		label: 'pi-invoker',
	})
	assert.deepEqual(pi.buildInteractiveInvocation('high'), {
		command: 'pi',
		args: ['--approve', '--model', 'openai-codex/gpt-5.6-luna', '--thinking', 'high'],
		label: 'pi-interactive',
	})
	assert.equal(
		pi.buildInteractiveCommand('docs/plans/demo/.planning-prompt.txt', '/tmp/work tree', 'max'),
		"cd '/tmp/work tree' && 'pi' '--approve' '--thinking' 'max' '--model' 'openai-codex/gpt-5.6-luna' \"$(cat 'docs/plans/demo/.planning-prompt.txt')\"",
	)
	assert.deepEqual(pi.parseTimeline('pi jsonl'), [])
})

test('config routes use Config Document and preserve redacted secrets while rejecting stale fields', async () => {
	await withTempDb(async db => {
		const dir = mkdtempSync(join(tmpdir(), 'helm-config-document-'))
		const configPath = join(dir, 'helm.config.json')
		writeFileSync(
			configPath,
			JSON.stringify(
				{
					...config,
					provider: { ...config.provider, apiToken: 'secret-token' },
					solver: { ...config.solver, transformer: 'stale-transformer' },
				},
				null,
				'\t',
			),
			'utf-8',
		)
		const api = apiRoutes({
			config,
			configPath,
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const safeRes = await api.request('/config')
		assert.equal(safeRes.status, 200)
		const safeBody = (await safeRes.json()) as { data: ReturnType<typeof buildConfigDocument>['dashboard'] }
		assert.equal('apiToken' in safeBody.data.provider, false)
		assert.deepEqual(safeBody.data.spawner, { name: 'default' })
		assert.deepEqual(safeBody.data.spawnerAdapters, listSpawnerAdapters())
		assert.equal((safeBody.data.solver as Record<string, unknown>).transformer, undefined)

		const fullRes = await api.request('/config/full')
		assert.equal(fullRes.status, 200)
		const fullBody = (await fullRes.json()) as { data: ReturnType<typeof buildConfigDocument> }
		assert.equal(fullBody.data.config.provider.apiToken, CONFIG_SECRET_REDACTION)
		assert.ok(!configEditPaths(fullBody.data).includes('solver.transformer'))

		const update = structuredClone(fullBody.data.config) as Record<string, unknown>
		const polling = update.polling as Record<string, unknown>
		polling.intervalSeconds = 120
		const solver = update.solver as Record<string, unknown>
		solver.transformer = 'stale-transformer'

		const updateRes = await api.request('/config', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(update),
		})

		assert.equal(updateRes.status, 400)
		const failedUpdate = (await updateRes.json()) as { error: string; details: { formErrors: string[] } }
		assert.equal(failedUpdate.error, 'Validation failed')
		assert.match(failedUpdate.details.formErrors.join('\n'), /Unknown config field: solver\.transformer/)
		const unchanged = readJsonObject(configPath)
		const unchangedSolver = unchanged.solver as Record<string, unknown> | undefined
		assert.equal(unchangedSolver?.transformer, 'stale-transformer')

		update.solver = Object.fromEntries(Object.entries(solver).filter(([key]) => key !== 'transformer'))
		const cleanUpdateRes = await api.request('/config', {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(update),
		})

		assert.equal(cleanUpdateRes.status, 200)
		const saved = readJsonObject(configPath)
		const savedProvider = saved.provider as Record<string, unknown> | undefined
		const savedSolver = saved.solver as Record<string, unknown> | undefined
		const savedSpawner = saved.spawner as Record<string, unknown> | undefined
		const savedPolling = saved.polling as Record<string, unknown> | undefined
		assert.equal(savedProvider?.apiToken, 'secret-token')
		assert.equal(savedSolver?.transformer, undefined)
		assert.equal(savedSpawner?.name, 'default')
		assert.equal(savedPolling?.intervalSeconds, 120)

		rmSync(dir, { recursive: true, force: true })
	})
})

test('ItemCommands creates queued source-less solve Items with default BaseRef', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)

		const item = commands.createSolveItem({
			title: 'Ship AFK dashboard',
			projectSlug: 'helm',
			prompt: 'Build the new Item dashboard.',
		})

		assert.equal(item.kind, 'solve')
		assert.equal(item.status, 'ready')
		assert.equal(item.projectSlug, 'helm')
		assert.equal(item.title, 'Ship AFK dashboard')
		assert.equal(item.baseRef, 'main')
		assert.equal(item.source, null)
		assert.deepEqual(item.payload, { kind: 'solve', prompt: 'Build the new Item dashboard.' })

		const roundTripped = db.items.get(item.id)
		assert.deepEqual(roundTripped, item)
	})
})

test('CLI add posts to the running daemon (headless) and creates queued Item kinds', async () => {
	// Headless control plane: `helm add` is a pure HTTP client. Stand up the real
	// /api routes on an ephemeral port, point the CLI at it via $HELM_URL, and
	// assert the daemon (not the CLI) wrote the rows. The CLI never opens the DB —
	// it does not read HELM_CONFIG or run from the repo cwd.
	const dir = mkdtempSync(join(tmpdir(), 'helm-cli-add-'))
	const db = new DB(join(dir, 'helm.db'))
	const app = new Hono()
	app.route(
		'/api',
		apiRoutes({
			config,
			configPath: join(dir, 'helm.config.json'),
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		}),
	)
	// port 0 → OS-assigned; execFile (async) keeps the event loop free so this
	// in-process server can answer the subprocess's request (execFileSync would deadlock).
	const server = await new Promise<{ close: () => void; port: number }>(res => {
		const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: { port: number }) =>
			res({ close: () => s.close(), port: info.port }),
		)
	})
	const execFileAsync = promisify(execFile)
	const cliPath = resolve('src/cli/helm.ts')
	const tsxBin = resolve('node_modules/.bin/tsx')
	// No cwd / HELM_CONFIG — only the daemon URL. Proves it runs from anywhere.
	const env = { ...process.env, HELM_URL: `http://127.0.0.1:${server.port}` }
	const run = (extra: string[]) => execFileAsync(tsxBin, [cliPath, 'add', ...extra], { env })

	try {
		await run([
			'solve',
			'--project',
			'helm',
			'--title',
			'CLI solve',
			'--prompt',
			'Ship a CLI-created solve.',
			'--base-ref',
			'feature/base',
			'--parallelism',
			'2',
		])
		await run([
			'loop',
			'--project',
			'helm',
			'--title',
			'CLI loop',
			'--prd-path',
			'docs/plans/afk-rework/prd.md',
			'--mode',
			'afk',
			'--provider',
			'codex',
			'--iterations',
			'3',
			'--no-oversee',
		])
		const items = db.items.list({ projectSlug: 'helm', limit: 10 })
		const solveItems = items.filter(item => item.title === 'CLI solve')
		assert.equal(solveItems.length, 2)
		assert.equal(new Set(solveItems.map(item => item.groupId)).size, 1)
		assert.ok(solveItems[0].groupId)
		assert.equal(solveItems[0].status, 'ready')
		assert.equal(solveItems[0].baseRef, 'feature/base')
		assert.deepEqual(solveItems[0].payload, {
			kind: 'solve',
			prompt: 'Ship a CLI-created solve.',
		})

		const loop = items.find(item => item.title === 'CLI loop')
		assert.ok(loop)
		assert.equal(loop.status, 'ready')
		assert.deepEqual(loop.payload, {
			kind: 'loop',
			prdPath: 'docs/plans/afk-rework/prd.md',
			mode: 'afk',
			provider: 'codex',
			iterations: 3,
			noOversee: true,
		})
	} finally {
		server.close()
		db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})

test('ItemCommands fans out solve Items with shared GroupId and independent lifecycle', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)

		const items = commands.createSolveItems({
			title: 'Parallel solve attempt',
			projectSlug: 'helm',
			prompt: 'Try several implementations.',
			parallelism: 3,
		})

		assert.equal(items.length, 3)
		assert.equal(new Set(items.map(item => item.id)).size, 3)
		assert.equal(new Set(items.map(item => item.groupId)).size, 1)
		assert.ok(items[0].groupId)
		assert.deepEqual(
			items.map(item => item.status),
			['ready', 'ready', 'ready'],
		)
		assert.equal(new Set(items.map(item => resolveItemWorkspace(item).branchName)).size, 3)

		commands.startItem(items[0].id)
		commands.failItem(items[0].id, 'attempt failed', 'solve')
		commands.cancelQueuedItem(items[1].id)
		commands.startItem(items[2].id)
		commands.completeSolveItem(items[2].id, {
			worktreePath: '/tmp/helm-parallel-3',
			branchName: 'helm/item/parallel-3',
			planDirName: 'parallel-3',
			resultSummary: 'third attempt ready',
		})
		assert.equal(db.items.get(items[0].id)?.status, 'failed')
		assert.equal(db.items.get(items[1].id)?.status, 'cancelled')
		assert.equal(db.items.get(items[2].id)?.status, 'review')
		const retried = commands.retryItem(items[1].id)
		assert.equal(retried.status, 'ready')
		assert.equal(retried.groupId, items[1].groupId)

		const stored = items.map(item => {
			const reloaded = db.items.get(item.id)
			assert.ok(reloaded)
			return reloaded
		})
		assert.deepEqual(
			stored.map(item => item.status),
			['failed', 'ready', 'review'],
		)
		assert.deepEqual(
			stored.map(item => item.resultSummary),
			[null, null, 'third attempt ready'],
		)
	})
})

test('ItemCommands only cancels processing Items through the processing cancellation path', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard processing cancel',
			projectSlug: 'helm',
			prompt: 'Do not cancel this through the active-run path.',
		})

		assert.throws(
			() => commands.cancelProcessingItem(item.id, 'cancelled from wrong state', 'solve'),
			/Only running Items can be cancelled during execution/,
		)
		assert.equal(db.items.get(item.id)?.status, 'ready')

		commands.startItem(item.id)
		const cancelled = commands.cancelProcessingItem(item.id, 'cancelled while running', 'solve')
		assert.equal(cancelled.status, 'cancelled')
		assert.equal(cancelled.errorPhase, 'solve')
	})
})

test('ItemCommands only fails processing Items through the execution failure path', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard processing failure',
			projectSlug: 'helm',
			prompt: 'Do not fail this through the active-run path.',
		})

		assert.throws(
			() => commands.failItem(item.id, 'failed from wrong state', 'solve'),
			/Only running Items can fail during execution/,
		)
		assert.equal(db.items.get(item.id)?.status, 'ready')

		commands.startItem(item.id)
		const failed = commands.failItem(item.id, 'failed while running', 'solve')
		assert.equal(failed.status, 'failed')
		assert.equal(failed.errorPhase, 'solve')
	})
})

test('ItemCommands only completes processing Items through execution completion paths', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const solve = commands.createSolveItem({
			title: 'Guard solve completion',
			projectSlug: 'helm',
			prompt: 'Do not complete this before execution starts.',
		})
		const loop = commands.createLoopItem({
			title: 'Guard loop completion',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})

		assert.throws(
			() =>
				commands.completeSolveItem(solve.id, {
					worktreePath: '/tmp/helm-guard-solve',
					branchName: 'helm/item/guard-solve',
					planDirName: 'guard-solve',
					resultSummary: 'Should not complete',
				}),
			/Only running solve Items can complete through Solver/,
		)
		assert.equal(db.items.get(solve.id)?.status, 'ready')
		assert.throws(
			() => commands.completeLoopItem(loop.id, { resultSummary: 'Should not complete' }),
			/Only running loop executions can complete through almanac/,
		)
		assert.equal(db.items.get(loop.id)?.status, 'ready')

		commands.startItem(solve.id)
		const completedSolve = commands.completeSolveItem(solve.id, {
			worktreePath: '/tmp/helm-guard-solve',
			branchName: 'helm/item/guard-solve',
			planDirName: 'guard-solve',
			resultSummary: 'Solve completion guarded',
		})
		assert.equal(completedSolve.status, 'review')

		commands.startItem(loop.id)
		const completedLoop = commands.completeLoopItem(loop.id, { resultSummary: 'Loop completion guarded' })
		assert.equal(completedLoop.status, 'done')
	})
})

test('ItemCommands only records AlmanacRunId for processing loop Items', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Guard loop run id',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})

		assert.throws(
			() => commands.recordAlmanacRunId(item.id, 'loop-guard-run-1'),
			/Only running loop Items can record AlmanacRunId/,
		)
		assert.equal(db.items.get(item.id)?.almanacRunId, null)
		assert.deepEqual(db.items.getEvents(item.id), [])

		commands.startItem(item.id)
		const updated = commands.recordAlmanacRunId(item.id, 'loop-guard-run-1')
		assert.equal(updated.almanacRunId, 'loop-guard-run-1')
		assert.deepEqual(
			db.items.getEvents(item.id).map(event => event.eventType),
			['item_started', 'almanac_run_started'],
		)
	})
})

test('ItemCommands only records solve input snapshots for processing solve Items', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard solve snapshot',
			projectSlug: 'helm',
			prompt: 'Do not snapshot this before execution starts.',
		})

		assert.throws(
			() => commands.recordSolveInputSnapshot(item.id, 'queued prompt snapshot'),
			/Only running solve Items can record solve input snapshots/,
		)
		assert.equal(db.items.get(item.id)?.solveInputSnapshot, null)

		commands.startItem(item.id)
		const updated = commands.recordSolveInputSnapshot(item.id, 'processing prompt snapshot')
		assert.equal(updated.solveInputSnapshot, 'processing prompt snapshot')
	})
})

test('ItemCommands only records dispatch PRs for review solve Items', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard dispatch PR',
			projectSlug: 'helm',
			prompt: 'Do not record PR dispatch before solve completion.',
		})
		const prUrl = 'https://github.com/neumie/helm/pull/204'

		assert.throws(() => commands.recordDispatchPr(item.id, { prUrl }), /Only review solve Items can record PR dispatch/)
		assert.equal(db.items.get(item.id)?.prUrl, null)
		assert.deepEqual(db.items.getEvents(item.id), [])

		commands.startItem(item.id)
		assert.throws(() => commands.recordDispatchPr(item.id, { prUrl }), /Only review solve Items can record PR dispatch/)

		commands.completeSolveItem(item.id, {
			worktreePath: '/tmp/helm-guard-dispatch',
			branchName: 'helm/item/guard-dispatch',
			planDirName: 'guard-dispatch',
			resultSummary: 'Ready for dispatch',
		})
		const updated = commands.recordDispatchPr(item.id, { prUrl, shippedByAgent: true })

		assert.equal(updated.prUrl, prUrl)
		assert.deepEqual(
			db.items.getEvents(item.id).map(event => event.eventType),
			['item_started', 'solve_completed', 'pr_created'],
		)
	})
})

test('ItemCommands only records dispatch events for review solve Items', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard dispatch events',
			projectSlug: 'helm',
			prompt: 'Do not record dispatch events before solve completion.',
		})
		const loop = commands.createLoopItem({
			title: 'No loop dispatch events',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})

		assert.throws(
			() => commands.recordDispatchSkipped(item.id, 'github.createPrs disabled'),
			/Only review solve Items can record dispatch skips/,
		)
		assert.throws(
			() => commands.recordDispatchComment(item.id, 'comment-queued'),
			/Only review solve Items can record dispatch comments/,
		)
		assert.throws(() => commands.recordActionCompleted(loop.id), /Only review solve Items can record action completion/)
		assert.deepEqual(db.items.getEvents(item.id), [])
		assert.deepEqual(db.items.getEvents(loop.id), [])

		commands.startItem(item.id)
		assert.throws(() => commands.recordActionCompleted(item.id), /Only review solve Items can record action completion/)

		commands.completeSolveItem(item.id, {
			worktreePath: '/tmp/helm-guard-dispatch-events',
			branchName: 'helm/item/guard-dispatch-events',
			planDirName: 'guard-dispatch-events',
			resultSummary: 'Ready for dispatch events',
		})
		commands.recordDispatchSkipped(item.id, 'github.createPrs disabled')
		commands.recordDispatchComment(item.id, 'comment-review')
		commands.recordActionCompleted(item.id)

		assert.deepEqual(
			db.items.getEvents(item.id).map(event => event.eventType),
			['item_started', 'solve_completed', 'dispatch_skipped', 'comment_posted', 'action_completed'],
		)
	})
})

test('ItemCommands only records generic run events for matching Item lifecycles', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const solve = commands.createSolveItem({
			title: 'Guard generic solve events',
			projectSlug: 'helm',
			prompt: 'Do not record solve events outside a solve run.',
		})
		const loop = commands.createLoopItem({
			title: 'Guard generic loop events',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})

		assert.throws(
			() => commands.recordEvent(solve.id, 'solve_command', { detail: 'npm test' }),
			/Only running solve Items can record solve events/,
		)
		commands.startItem(loop.id)
		assert.throws(
			() => commands.recordEvent(loop.id, 'solve_command', { detail: 'npm test' }),
			/Only running solve Items can record solve events/,
		)
		assert.equal(
			db.items.getEvents(solve.id).some(event => event.eventType === 'solve_command'),
			false,
		)
		assert.equal(
			db.items.getEvents(loop.id).some(event => event.eventType === 'solve_command'),
			false,
		)

		commands.startItem(solve.id)
		commands.recordEvent(solve.id, 'solve_command', { detail: 'npm test' })
		assert.throws(
			() => commands.recordEvent(solve.id, 'dispatch_failed', { error: 'network failed' }),
			/Only review solve Items can record dispatch failures/,
		)
		commands.completeSolveItem(solve.id, {
			worktreePath: '/tmp/helm-guard-generic-events',
			branchName: 'helm/item/guard-generic-events',
			planDirName: 'guard-generic-events',
			resultSummary: 'Ready for dispatch',
		})
		commands.recordEvent(solve.id, 'dispatch_failed', { error: 'network failed' })

		assert.deepEqual(
			db.items.getEvents(solve.id).map(event => event.eventType),
			['item_started', 'solve_command', 'solve_completed', 'dispatch_failed'],
		)
	})
})

test('ItemCommands rejects reserved lifecycle events through generic recordEvent', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard reserved generic events',
			projectSlug: 'helm',
			prompt: 'Do not forge lifecycle events through recordEvent.',
		})
		const reservedEvents = [
			'item_approved',
			'item_rejected',
			'item_started',
			'item_retried',
			'item_recovered',
			'item_cancelled',
			'item_failed',
			'solve_completed',
			'almanac_run_started',
			'loop_completed',
			'planning_started',
			'planning_failed',
			'plan_prepared',
			'pr_created',
			'comment_posted',
			'dispatch_skipped',
			'action_completed',
		]

		for (const eventType of reservedEvents) {
			assert.throws(() => commands.recordEvent(item.id, eventType, { forged: true }), {
				message: `Use the dedicated ItemCommands method to record ${eventType}`,
			})
		}

		assert.deepEqual(db.items.getEvents(item.id), [])
	})
})

test('ItemCommands records plan preparation through the planning lifecycle path', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Prepare plan through commands',
			projectSlug: 'helm',
			prompt: 'Keep planning lifecycle writes behind ItemCommands.',
		})
		const planned = recordPreparedPlan(commands, item.id, {
			worktreePath: '/tmp/helm-plan-command',
			branchName: 'helm/item/plan-command',
			planDirName: 'plan-command',
			spawner: 'default',
		})

		assert.equal(planned.worktreePath, '/tmp/helm-plan-command')
		assert.equal(planned.branchName, 'helm/item/plan-command')
		assert.equal(planned.planDirName, 'plan-command')
		assert.equal(planned.status, 'active')
		assert.equal(planned.workMode, 'manual')
		assert.deepEqual(
			db.items.getEvents(item.id).map(event => event.eventType),
			['planning_started', 'plan_prepared'],
		)

		commands.startItem(item.id)
		assert.throws(
			() =>
				recordPreparedPlan(commands, item.id, {
					worktreePath: '/tmp/helm-plan-command-2',
					branchName: 'helm/item/plan-command-2',
					planDirName: 'plan-command-2',
					spawner: 'default',
				}),
			/Only Inbox, Queue, or active Items can begin planning/,
		)
		assert.equal(db.items.get(item.id)?.worktreePath, '/tmp/helm-plan-command')
	})
})

test('ItemCommands restores lifecycle ownership when planning fails to launch', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = db.items.create({
			kind: 'solve',
			status: 'inbox',
			projectSlug: 'helm',
			title: 'Planning launch fails',
			source: { provider: 'contember', externalId: 'planning-fails' },
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Plan this.' },
		})

		const planning = commands.beginPlanning(item.id)
		assert.equal(planning.status, 'active')
		assert.equal(planning.workMode, 'manual')
		const restored = commands.abortPlanning(item.id, item)
		assert.equal(restored.status, 'inbox')
		assert.equal(restored.workMode, null)
		assert.equal(restored.startedAt, null)
		assert.deepEqual(
			db.items.getEvents(item.id).map(event => event.eventType),
			['planning_started', 'planning_failed'],
		)
	})
})

test('ItemCommands only records execution workspace identity for processing Items', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Guard execution workspace identity',
			projectSlug: 'helm',
			prompt: 'Do not persist execution identity before execution starts.',
		})

		assert.throws(
			() =>
				commands.recordExecutionWorkspaceIdentity(item.id, {
					worktreePath: '/tmp/helm-execution-workspace',
					branchName: 'helm/item/execution-workspace',
					planDirName: 'execution-workspace',
				}),
			/Only running Items can record execution workspace identity/,
		)
		assert.equal(db.items.get(item.id)?.worktreePath, null)

		commands.startItem(item.id)
		const updated = commands.recordExecutionWorkspaceIdentity(item.id, {
			worktreePath: '/tmp/helm-execution-workspace',
			branchName: 'helm/item/execution-workspace',
			planDirName: 'execution-workspace',
		})

		assert.equal(updated.worktreePath, '/tmp/helm-execution-workspace')
		assert.equal(updated.branchName, 'helm/item/execution-workspace')
		assert.equal(updated.planDirName, 'execution-workspace')
	})
})

test('server creates queued loop Items with PRD path and almanac flags', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'loop',
				title: 'Run AFK PRD',
				projectSlug: 'helm',
				prdPath: 'docs/plans/afk-rework/prd.md',
				baseRef: 'release/afk',
				mode: 'afk',
				provider: 'codex',
				model: 'gpt-5',
				effort: 'high',
				iterations: 3,
				noOversee: true,
			}),
		})

		assert.equal(res.status, 201)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(body.data.kind, 'loop')
		assert.equal(body.data.status, 'ready')
		assert.equal(body.data.baseRef, 'release/afk')

		const stored = db.items.get(body.data.id)
		assert.deepEqual(stored?.payload, {
			kind: 'loop',
			prdPath: 'docs/plans/afk-rework/prd.md',
			mode: 'afk',
			provider: 'codex',
			model: 'gpt-5',
			effort: 'high',
			iterations: 3,
			noOversee: true,
		})
	})
})

test('server creates prompt-only drafts and requires one-way project assignment before work', async () => {
	await withTempDb(async db => {
		const enqueued: string[] = []
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: { enqueue: (items: Array<{ id: string }>) => enqueued.push(...items.map(item => item.id)) } as never,
		})

		const createdResponse = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: '   ',
				prompt: 'Capture this now and choose the repository later.',
			}),
		})
		assert.equal(createdResponse.status, 201)
		const created = (await createdResponse.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(created.data.title, 'Untitled item')
		assert.equal(created.data.projectSlug, null)
		assert.equal(created.data.baseRef, null)
		assert.equal(created.data.status, 'ready')
		assert.equal(created.data.canAssignProject, true)
		assert.deepEqual(
			created.data.allowedActions.map(action => action.id),
			['cancel'],
		)
		assert.deepEqual(enqueued, [created.data.id])
		assert.throws(
			() => new ItemCommands(db.items, config).setSolveItemAgent(created.data.id, 'codex'),
			/Assign a project/,
		)

		const before = JSON.stringify(db.items.get(created.data.id))
		const start = await api.request(`/items/${created.data.id}/start`, { method: 'POST' })
		assert.equal(start.status, 400)
		assert.match(((await start.json()) as { error: string }).error, /Assign a project/)
		const plan = await api.request(`/items/${created.data.id}/plan`, { method: 'POST' })
		assert.equal(plan.status, 400)
		assert.match(((await plan.json()) as { error: string }).error, /Assign a project/)
		const assess = await api.request(`/items/${created.data.id}/ai/assess`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{}',
		})
		assert.equal(assess.status, 400)
		assert.match(((await assess.json()) as { error: string }).error, /Assign a project/)
		const reviewStatus = await api.request(`/items/${created.data.id}/status`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'review' }),
		})
		assert.equal(reviewStatus.status, 400)
		assert.match(((await reviewStatus.json()) as { error: string }).error, /Assign a project/)
		await assert.rejects(
			processSolveItem(created.data.id, config, db, provider as never, {} as never),
			/Assign a project/,
		)
		assert.equal(JSON.stringify(db.items.get(created.data.id)), before)

		const planAtCreation = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ kind: 'solve', prompt: 'Plan this later.', intent: 'plan' }),
		})
		assert.equal(planAtCreation.status, 400)
		assert.equal(db.items.list().length, 1)

		const doneResponse = await api.request(`/items/${created.data.id}/status`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'done' }),
		})
		assert.equal(doneResponse.status, 200)
		const done = (await doneResponse.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(done.data.canAssignProject, false)
		assert.equal(
			(
				await api.request(`/items/${created.data.id}/assign`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ projectSlug: 'helm' }),
				})
			).status,
			400,
		)
		const readyResponse = await api.request(`/items/${created.data.id}/status`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'ready' }),
		})
		assert.equal(readyResponse.status, 200)
		const ready = (await readyResponse.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(ready.data.canAssignProject, true)

		const assignedResponse = await api.request(`/items/${created.data.id}/assign`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ projectSlug: 'helm', title: 'Configure draft Item' }),
		})
		assert.equal(assignedResponse.status, 200)
		const assigned = (await assignedResponse.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(assigned.data.title, 'Configure draft Item')
		assert.equal(assigned.data.projectSlug, 'helm')
		assert.equal(assigned.data.baseRef, 'main')
		assert.equal(assigned.data.canAssignProject, false)
		assert.deepEqual(
			assigned.data.allowedActions.map(action => action.id),
			['start', 'cancel'],
		)
		assert.equal(db.items.getEvents(created.data.id).at(-1)?.eventType, 'item_assigned')
		assert.equal(
			(
				await api.request(`/items/${created.data.id}/assign`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ projectSlug: 'helm' }),
				})
			).status,
			400,
		)
	})
})

test('server creates title-only drafts without synthesizing a prompt', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const response = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ kind: 'solve', title: 'Fix title-only capture', prompt: '   ' }),
		})
		assert.equal(response.status, 201)
		const created = (await response.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(created.data.title, 'Fix title-only capture')
		assert.equal(created.data.projectSlug, null)
		const stored = db.items.get(created.data.id)
		assert.ok(stored)
		assert.deepEqual(stored.payload, { kind: 'solve' })
		const context = buildItemExecutionContext(stored)
		assert.equal(context.title, 'Fix title-only capture')
		assert.equal(context.description, undefined)
	})
})

test('server rejects unassigned drafts with neither a title nor a prompt', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		for (const body of [{ kind: 'solve' }, { kind: 'solve', title: '   ', prompt: '   ' }]) {
			const response = await api.request('/items', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})
			assert.equal(response.status, 400)
			assert.deepEqual(await response.json(), { error: 'Add a title or prompt' })
		}
		assert.deepEqual(db.items.list(), [])
	})
})

test('server creates parallel solve Items through dashboard contract and enqueues enrichment', async () => {
	await withTempDb(async db => {
		const enqueued: string[] = []
		const recordingEnricher = {
			enqueue(items: Array<{ id: string }>) {
				enqueued.push(...items.map(item => item.id))
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: recordingEnricher as never,
		})

		const res = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: 'Parallel API solve',
				projectSlug: 'helm',
				prompt: 'Create multiple attempts.',
				parallelism: 2,
			}),
		})

		assert.equal(res.status, 201)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem>[] }
		assert.equal(body.data.length, 2)
		assert.equal(new Set(body.data.map(item => item.id)).size, 2)
		assert.equal(new Set(body.data.map(item => item.groupId)).size, 1)
		assert.ok(body.data[0].groupId)
		assert.deepEqual(body.data[0].group, {
			id: body.data[0].groupId,
			label: 'Group 1/2',
			position: 1,
			size: 2,
			siblingIds: body.data.map(item => item.id),
		})
		assert.deepEqual(body.data[1].group, {
			id: body.data[0].groupId,
			label: 'Group 2/2',
			position: 2,
			size: 2,
			siblingIds: body.data.map(item => item.id),
		})
		assert.deepEqual(
			body.data.map(item => item.status),
			['ready', 'ready'],
		)
		assert.equal(db.items.list({ projectSlug: 'helm' }).length, 2)
		assert.deepEqual(
			enqueued,
			body.data.map(item => item.id),
		)
	})
})

test('server sends manually created plan-intent Items straight to Queue', async () => {
	await withTempDb(async db => {
		let wakeCount = 0
		const trackingQueue = {
			...queue,
			wake: () => {
				wakeCount++
			},
			processOneItem: () => true,
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: trackingQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: 'Plan before queue',
				projectSlug: 'helm',
				prompt: 'Prepare plan artifacts first.',
				intent: 'plan',
			}),
		})

		assert.equal(res.status, 201)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(body.data.status, 'ready')
		assert.ok(body.data.queuedAt)
		assert.deepEqual(
			body.data.allowedActions.map(action => action.id),
			['start', 'cancel'],
		)
		assert.equal(wakeCount, 1)

		const stored = db.items.get(body.data.id)
		assert.equal(stored?.status, 'ready')
		assert.ok(stored?.queuedAt)

		const startRes = await api.request(`/items/${body.data.id}/start`, { method: 'POST' })
		assert.equal(startRes.status, 200)
	})
})

test('server Item list expands grouped siblings across pagination windows', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const siblings = commands.createSolveItems({
			title: 'Paginated grouped Item',
			projectSlug: 'helm',
			prompt: 'Keep siblings together even when the page is small.',
			parallelism: 2,
		})
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items?limit=1')

		assert.equal(res.status, 200)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem>[] }
		assert.deepEqual(
			body.data.map(item => item.id),
			siblings.map(item => item.id),
		)
		assert.deepEqual(
			body.data.map(item => item.group?.label),
			['Group 1/2', 'Group 2/2'],
		)
	})
})

test('server dashboard list keeps old actionable Items beyond the archive window', async () => {
	await withTempDb(async db => {
		const actionable = db.items.create({
			id: 'old-actionable-item',
			kind: 'solve',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Old task run today',
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Stay visible while actionable.' },
		})
		await sleep(5)
		for (let index = 0; index < 55; index++) {
			db.items.create({
				id: `archived-item-${index}`,
				kind: 'solve',
				status: 'done',
				projectSlug: 'helm',
				title: `Archived Item ${index}`,
				baseRef: 'main',
				payload: { kind: 'solve', prompt: 'Already archived.' },
			})
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items')

		assert.equal(res.status, 200)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem>[] }
		assert.equal(
			body.data.some(item => item.id === actionable.id),
			true,
		)
		assert.equal(body.data.filter(item => item.status === 'done').length, 50)
	})
})

test('server creates a new Item forked from an existing Item branch', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const base = commands.createSolveItem({
			title: 'Base attempt',
			projectSlug: 'helm',
			prompt: 'Build the first attempt.',
		})
		const baseWithBranch = recordPreparedPlan(commands, base.id, {
			worktreePath: '/tmp/helm-base-attempt',
			branchName: 'helm/item/base-attempt',
			planDirName: 'base-attempt',
			spawner: 'default',
		})
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: 'Forked follow-up',
				projectSlug: 'helm',
				prompt: 'Continue from the base attempt branch.',
				baseItemId: base.id,
			}),
		})

		assert.equal(res.status, 201)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		const forked = db.items.get(body.data.id)
		assert.ok(forked)
		assert.equal(forked.baseRef, 'helm/item/base-attempt')
		assert.equal(body.data.baseRef, 'helm/item/base-attempt')
		assert.notEqual(resolveItemWorkspace(forked).branchName, baseWithBranch.branchName)
		assert.deepEqual(toDashboardItem(baseWithBranch).forkContext, {
			itemId: base.id,
			branchName: 'helm/item/base-attempt',
			baseRef: 'helm/item/base-attempt',
		})
	})
})

test('withRepoLock serializes work per repo and keeps repos independent', async () => {
	const order: string[] = []
	const gate = { resolve: () => {} }
	const first = withRepoLock('/repo/a', async () => {
		order.push('a1-start')
		await new Promise<void>(resolve => {
			gate.resolve = resolve
		})
		order.push('a1-end')
	})
	const second = withRepoLock('/repo/a', async () => {
		order.push('a2')
	})
	const other = withRepoLock('/repo/b', async () => {
		order.push('b1')
	})

	await other // repo/b is not blocked by repo/a's in-flight lock
	assert.deepEqual(order, ['a1-start', 'b1'])

	gate.resolve()
	await Promise.all([first, second])
	assert.deepEqual(order, ['a1-start', 'b1', 'a1-end', 'a2'])

	// A rejection must not wedge the lock for the next caller.
	await withRepoLock('/repo/a', async () => {
		throw new Error('boom')
	}).catch(() => {})
	await withRepoLock('/repo/a', async () => {
		order.push('a3')
	})
	assert.deepEqual(order.at(-1), 'a3')
})

test('createWorktree can fork from a local Item branch BaseRef', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-fork-worktree-'))
	try {
		const repoPath = join(dir, 'repo')
		mkdirSync(repoPath)
		git(repoPath, ['init', '-b', 'main'])
		git(repoPath, ['config', 'user.email', 'helm@example.test'])
		git(repoPath, ['config', 'user.name', 'Helm Test'])
		writeFileSync(join(repoPath, 'README.md'), 'main\n')
		git(repoPath, ['add', 'README.md'])
		git(repoPath, ['commit', '-m', 'init'])
		git(repoPath, ['switch', '-c', 'helm/item/base-attempt'])
		writeFileSync(join(repoPath, 'base.txt'), 'base branch content\n')
		git(repoPath, ['add', 'base.txt'])
		git(repoPath, ['commit', '-m', 'base attempt'])
		git(repoPath, ['switch', 'main'])

		const worktreePath = await createWorktree(
			repoPath,
			'helm/item/base-attempt',
			'helm/item/forked-attempt',
			join(dir, 'worktrees'),
		)

		assert.equal(git(worktreePath, ['branch', '--show-current']), 'helm/item/forked-attempt')
		assert.equal(readFileSync(join(worktreePath, 'base.txt'), 'utf-8'), 'base branch content\n')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('server creates parallel loop Items with shared GroupId', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const loopRes = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'loop',
				title: 'Parallel loop run',
				projectSlug: 'helm',
				prdPath: 'docs/plans/afk-rework/prd.md',
				parallelism: 2,
			}),
		})
		assert.equal(loopRes.status, 201)
		const loopBody = (await loopRes.json()) as { data: ReturnType<typeof toDashboardItem>[] }
		assert.equal(loopBody.data.length, 2)
		assert.equal(new Set(loopBody.data.map(item => item.groupId)).size, 1)
		assert.deepEqual(
			db.items
				.list({ projectSlug: 'helm' })
				.map(item => item.kind)
				.sort(),
			['loop', 'loop'],
		)
	})
})

test('Item workspace identity is item-scoped and preserves captured BaseRef', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Ship AFK dashboard item',
			projectSlug: 'helm',
			prompt: 'Build the new Item dashboard.',
			baseRef: 'release/afk',
		})
		const changedConfig = {
			...config,
			projects: [{ ...config.projects[0], baseBranch: 'develop' }],
		}
		const reader = new ItemCommands(db.items, changedConfig)

		const reloaded = reader.getItem(item.id)
		assert.equal(reloaded?.baseRef, 'release/afk')
		assert.ok(reloaded)
		const firstIdentity = resolveItemWorkspace(reloaded)
		const createdDay = new Date(reloaded.createdAt).toISOString().slice(0, 10)
		assert.deepEqual(firstIdentity, {
			baseRef: 'release/afk',
			planDirName: `${createdDay}-ship-afk-dashboard-item-${reloaded.id.slice(0, 8)}`,
			branchName: `helm/item/ship-afk-dashboard-item-${reloaded.id.slice(0, 8)}`,
			existingWorktreePath: undefined,
		})

		const worktreePath = join(tmpdir(), `helm-item-worktree-${reloaded.id}`)
		const stored = db.items.update(reloaded.id, {
			planDirName: 'stored-plan',
			branchName: 'stored-branch',
			worktreePath,
		})
		assert.equal(resolveItemWorkspace(stored).existingWorktreePath, undefined)

		mkdirSync(worktreePath, { recursive: true })
		assert.deepEqual(resolveItemWorkspace(stored), {
			baseRef: 'release/afk',
			planDirName: 'stored-plan',
			branchName: 'stored-branch',
			existingWorktreePath: worktreePath,
		})
		rmSync(worktreePath, { recursive: true, force: true })
	})
})

test('Drainer runs queued solve Items oldest-first through the Solver and Item Store', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-worktrees-'))
		const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
		const commands = new ItemCommands(db.items, singleSolveConfig)
		const newer = commands.createSolveItem({
			title: 'Newer solve',
			projectSlug: 'helm',
			prompt: 'Run after the older solve Item.',
		})
		const older = commands.createSolveItem({
			title: 'Older solve',
			projectSlug: 'helm',
			prompt: 'Run before the newer solve Item.',
			baseRef: 'release/afk',
		})
		db.items.update(newer.id, { queuedAt: '2026-06-19T12:00:02.000Z', workMode: 'agent' })
		db.items.update(older.id, { queuedAt: '2026-06-19T12:00:01.000Z', workMode: 'agent' })
		const solver = new FakeSolveSolver(worktreeRoot, 10)
		const drainer = new Drainer(singleSolveConfig, db, provider, solver)

		try {
			drainer.start()
			drainer.resume()

			await waitFor(
				() => db.items.get(older.id)?.status === 'review' && db.items.get(newer.id)?.status === 'review',
				'queued solve Items did not finish',
			)

			assert.deepEqual(
				solver.calls.map(call => call.taskId),
				[older.id, newer.id],
			)
			assert.equal(solver.maxConcurrent, 1)
			assert.equal(solver.calls[0].projectConfig.baseBranch, 'release/afk')
			assert.equal(solver.calls[0].canonicalContext.title, 'Older solve')
			assert.equal(solver.calls[0].canonicalContext.description, 'Run before the newer solve Item.')

			const olderDone = db.items.get(older.id)
			const olderPlanDate = olderDone ? new Date(olderDone.createdAt).toISOString().slice(0, 10) : ''
			assert.equal(olderDone?.resultSummary, 'Solved Older solve')
			assert.match(olderDone?.worktreePath ?? '', /helm-drainer-worktrees-/)
			assert.match(olderDone?.branchName ?? '', /^helm\/item\/older-solve-/)
			assert.ok(olderDone?.planDirName?.startsWith(`${olderPlanDate}-older-solve-`))
			assert.deepEqual(
				db.items.getEvents(older.id).map(event => event.eventType),
				['item_started', 'solve_command', 'solve_completed', 'dispatch_skipped', 'action_completed'],
			)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer lets an owning-profile run finish while admission switches profiles', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-drainer-profile-switch-'))
	const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-profile-worktrees-'))
	let activeProfile = 'work'
	const db = new DB(join(root, 'helm.db'), () => activeProfile)
	const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
	const workCommands = new ItemCommands(db.forProfile('work').items, singleSolveConfig)
	const workItem = workCommands.createSolveItem({
		title: 'Continue Work run',
		projectSlug: 'helm',
		prompt: 'Finish after profile activation.',
	})
	db.forProfile('work').items.update(workItem.id, { workMode: 'agent' })
	const solver = new FakeSolveSolver(worktreeRoot, 50)
	const drainer = new Drainer(singleSolveConfig, db, provider, solver, undefined, undefined, () => activeProfile)
	try {
		drainer.start()
		drainer.resume()
		await waitFor(() => db.forProfile('work').items.get(workItem.id)?.status === 'running', 'Work run did not start')

		activeProfile = 'profile-aaaaaaaaaaaa'
		const personalCommands = new ItemCommands(db.forProfile(activeProfile).items, singleSolveConfig)
		const personalItem = personalCommands.createSolveItem({
			title: 'Personal run',
			projectSlug: 'helm',
			prompt: 'Start after global capacity is free.',
		})
		db.forProfile(activeProfile).items.update(personalItem.id, { workMode: 'agent' })
		drainer.profileChanged()

		await waitFor(
			() =>
				db.forProfile('work').items.get(workItem.id)?.status === 'review' &&
				db.forProfile(activeProfile).items.get(personalItem.id)?.status === 'review',
			'profile-scoped runs did not finish',
		)
		assert.deepEqual(
			solver.calls.map(call => call.taskTitle),
			['Continue Work run', 'Personal run'],
		)
		assert.equal(solver.maxConcurrent, 1)
		assert.equal(db.items.get(workItem.id), null)
	} finally {
		drainer.stop()
		db.close()
		rmSync(root, { recursive: true, force: true })
		rmSync(worktreeRoot, { recursive: true, force: true })
	}
})

test('Drainer applies finite and unlimited lane limits to direct and automatic starts independently', async t => {
	const budgets = [
		{ concurrency: 3, loopConcurrency: 2 },
		{ concurrency: null, loopConcurrency: 2 },
		{ concurrency: 3, loopConcurrency: null },
		{ concurrency: null, loopConcurrency: null },
	]
	for (const { automatic, concurrency, loopConcurrency } of [false, true].flatMap(automatic =>
		budgets.map(budget => ({ automatic, ...budget })),
	)) {
		await withTempDb(async db => {
			const root = mkdtempSync(join(tmpdir(), 'helm-lane-limits-'))
			const config = gitWorkspaceConfig(t)
			const limitsConfig = { ...config, solver: { ...config.solver, concurrency, loopConcurrency } }
			const commands = new ItemCommands(db.items, limitsConfig)
			const admittedLoops = loopConcurrency ?? 12
			const items = Array.from({ length: admittedLoops + 1 }, (_, index) => {
				const item = commands.createLoopItem({ title: `Loop ${index}`, projectSlug: 'helm', prdPath: 'spec.md' })
				const worktreePath = join(root, String(index))
				gitFixtureWorktree(config, worktreePath, `helm/loop-${index}`)
				recordPreparedPlan(commands, item.id, {
					worktreePath,
					branchName: `helm/loop-${index}`,
					planDirName: `loop-${index}`,
					spawner: 'default',
				})
				commands.setItemStatus(item.id, 'ready')
				if (automatic) db.items.update(item.id, { workMode: 'agent' })
				return item
			})
			let release: () => void = () => {}
			const held = new Promise<void>(resolve => {
				release = resolve
			})
			const loopRunner: LoopRunner = {
				async runLoop() {
					await held
					return { runId: null, exitCode: 0 }
				},
			}
			const drainer = new Drainer(limitsConfig, db, provider, new FakeSolveSolver(root), loopRunner)
			try {
				drainer.start()
				for (let index = 0; index < (concurrency ?? 12); index++) {
					assert.equal(drainer.reserveExternalSolve(`scheduled-${index}`), true)
				}
				assert.equal(drainer.reserveExternalSolve('scheduled-overflow'), concurrency === null)
				const solve = commands.createSolveItem({ title: 'Agent admission', projectSlug: 'helm' })
				assert.equal(drainer.canProcessOneItem(solve.id).ok, concurrency === null)
				if (automatic) drainer.resume()
				else {
					for (const item of items.slice(0, admittedLoops)) assert.equal(drainer.processOneItem(item.id), true)
				}
				const status = drainer.getStatus()
				assert.equal(status.lanes?.loop.maxConcurrency, loopConcurrency)
				assert.equal(status.lanes?.loop.active, automatic && loopConcurrency === null ? items.length : admittedLoops)
				assert.equal(status.lanes?.solve.maxConcurrency, concurrency)
				assert.equal(
					status.maxConcurrency,
					concurrency === null || loopConcurrency === null ? null : concurrency + loopConcurrency,
				)
				assert.deepEqual(JSON.parse(JSON.stringify(status)), status, 'wire status must not leak Infinity')
				const overflow = items[admittedLoops]
				if (loopConcurrency !== null) {
					assert.deepEqual(drainer.canProcessOneItem(overflow.id), { ok: false, reason: 'capacity' })
					assert.equal(drainer.processOneItem(overflow.id), false)
					assert.equal(db.items.get(overflow.id)?.status, 'ready')
				} else if (!automatic) {
					assert.equal(drainer.processOneItem(overflow.id), true)
				}
				release()
				await waitFor(() => drainer.getStatus().lanes?.loop.active === 0, 'loops did not drain')
				if (!automatic && loopConcurrency !== null) assert.equal(drainer.processOneItem(overflow.id), true)
				await waitFor(() => items.every(item => db.items.get(item.id)?.status === 'done'), 'loops did not finish')
			} finally {
				drainer.stop()
				release()
				await waitFor(() => drainer.getStatus().lanes?.loop.active === 0, 'loop cleanup did not drain')
				rmSync(root, { recursive: true, force: true })
			}
		})
	}
})

test('Drainer runs queued loop Items through the loop lane and captures AlmanacRunId', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-loop-worktree-'))
		gitFixtureWorktree(config, worktreePath, 'helm/item/loop')
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Run implementation loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
			mode: 'once',
			provider: 'codex',
		})
		db.items.update(item.id, { workMode: 'agent' })
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/loop',
			planDirName: 'afk-rework',
			spawner: 'default',
		})
		db.items.update(item.id, { status: 'ready', workMode: 'agent' })
		const solver = new FakeSolveSolver(worktreePath)
		const loopRunner = new FakeLoopRunner(10, 'loop-afk-rework-1')
		const drainer = new Drainer(config, db, provider, solver, loopRunner)

		try {
			drainer.start()
			drainer.resume()

			await waitFor(() => db.items.get(item.id)?.status === 'done', 'queued loop Item did not finish')

			assert.equal(solver.calls.length, 0)
			assert.equal(loopRunner.loopCalls.length, 1)
			assert.equal(loopRunner.loopCalls[0].worktreePath, worktreePath)
			assert.equal(loopRunner.loopCalls[0].branchName, 'helm/item/loop')
			assert.equal(loopRunner.loopCalls[0].payload.prdPath, 'docs/plans/afk-rework/prd.md')
			assert.equal(db.items.get(item.id)?.almanacRunId, 'loop-afk-rework-1')
			assert.equal(db.items.get(item.id)?.resultSummary, 'almanac loop run completed')
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['planning_started', 'plan_prepared', 'item_started', 'almanac_run_started', 'loop_completed'],
			)
		} finally {
			drainer.stop()
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('planned solve Items can run Almanac on the same Item and worktree', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-planned-solve-loop-'))
		gitFixtureWorktree(config, worktreePath, 'helm/item/prepared-plan')
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Execute prepared plan',
			projectSlug: 'helm',
			prompt: 'Implement the prepared plan.',
		})
		const planDirName = '2026-07-15-prepared-plan'
		const workspace = new PlanWorkspace(worktreePath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Prepared spec', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/prepared-plan',
			planDirName,
			spawner: 'default',
		})
		commands.setSolveExecution(item.id, {
			mode: 'loop',
			prdPath: workspace.loopArtifactPath(),
			options: { mode: 'once' },
		})
		const solver = new FakeSolveSolver(worktreePath)
		const loopRunner = new FakeLoopRunner(0, 'planned-loop-run')
		const drainer = new Drainer(config, db, provider, solver, loopRunner)

		try {
			drainer.start()
			assert.equal(drainer.processOneItem(item.id), true)
			await waitFor(() => db.items.get(item.id)?.status === 'review', 'planned solve loop did not finish')

			const completed = db.items.get(item.id)
			assert(completed)
			assert.equal(completed.kind, 'solve')
			assert.equal(completed?.worktreePath, worktreePath)
			assert.equal(completed?.almanacRunId, 'planned-loop-run')
			assert.equal(completed?.runOutcome, 'ok')
			assert.equal(solver.calls.length, 0)
			assert.equal(loopRunner.loopCalls[0].payload.prdPath, `${workspace.rel.dir}/spec.md`)
			assert.equal(toDashboardItem(completed).executionMode, 'loop')
		} finally {
			drainer.stop()
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('Drainer runs loop Items oldest-first', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-loop-order-'))
		const newerWorktree = join(worktreeRoot, 'newer')
		const olderWorktree = join(worktreeRoot, 'older')
		gitFixtureWorktree(config, newerWorktree, 'helm/item/newer-loop')
		gitFixtureWorktree(config, olderWorktree, 'helm/item/older-loop')
		const commands = new ItemCommands(db.items, config)
		const newerLoop = commands.createLoopItem({
			title: 'Newer loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		const olderLoop = commands.createLoopItem({
			title: 'Older loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/older/prd.md',
		})
		db.items.update(newerLoop.id, { queuedAt: '2026-06-19T12:00:02.000Z', workMode: 'agent' })
		db.items.update(olderLoop.id, { queuedAt: '2026-06-19T12:00:01.000Z', workMode: 'agent' })
		recordPreparedPlan(commands, newerLoop.id, {
			worktreePath: newerWorktree,
			branchName: 'helm/item/newer-loop',
			planDirName: 'newer-loop',
			spawner: 'default',
		})
		recordPreparedPlan(commands, olderLoop.id, {
			worktreePath: olderWorktree,
			branchName: 'helm/item/older-loop',
			planDirName: 'older-loop',
			spawner: 'default',
		})
		db.items.update(newerLoop.id, { status: 'ready', workMode: 'agent' })
		db.items.update(olderLoop.id, { status: 'ready', workMode: 'agent' })
		const solver = new FakeSolveSolver(worktreeRoot)
		const loopRunner = new FakeLoopRunner(10, 'loop-order-run')
		const drainer = new Drainer(config, db, provider, solver, loopRunner)

		try {
			drainer.start()
			drainer.resume()

			await waitFor(
				() => db.items.get(olderLoop.id)?.status === 'done' && db.items.get(newerLoop.id)?.status === 'done',
				'queued loop Items did not finish',
			)

			assert.deepEqual(
				loopRunner.calls.map(call => call.itemId),
				[olderLoop.id, newerLoop.id],
			)
			assert.equal(solver.calls.length, 0)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('AlmanacLoopRunner cancellation writes loop stop signal and preserves worktree', async () => {
	const worktreePath = mkdtempSync(join(tmpdir(), 'helm-loop-cancel-worktree-'))
	const fakeBin = mkdtempSync(join(tmpdir(), 'helm-fake-almanac-'))
	const outputLogPath = join(worktreePath, 'loop.log')
	const loopPlanDir = join(worktreePath, 'docs', 'plans', 'afk-rework')
	mkdirSync(loopPlanDir, { recursive: true })
	writeFileSync(join(loopPlanDir, 'prompt.md'), '# Loop prompt', 'utf-8')
	const almanacPath = join(fakeBin, 'almanac')
	writeFileSync(
		almanacPath,
		[
			'#!/bin/sh',
			'echo "Run ID: loop-cancel-test"',
			'while [ ! -f .loop-stop ]; do',
			'  sleep 0.01',
			'done',
			'echo "stop seen"',
		].join('\n'),
		'utf-8',
	)
	chmodSync(almanacPath, 0o755)

	const oldPath = process.env.PATH
	process.env.PATH = `${fakeBin}:${oldPath ?? ''}`
	const controller = new AbortController()
	let runId: string | null = null

	try {
		await assert.rejects(
			new AlmanacLoopRunner().runLoop({
				projectConfig: config.projects[0],
				solverConfig: config.solver,
				itemId: 'item-loop-cancel',
				itemTitle: 'Cancel loop',
				payload: {
					kind: 'loop',
					prdPath: 'docs/plans/afk-rework/prd.md',
					mode: 'once',
					provider: 'codex',
				},
				worktreePath,
				branchName: 'helm/item/cancel-loop',
				planDirName: 'cancel-loop',
				outputLogPath,
				signal: controller.signal,
				onRunId: id => {
					runId = id
					controller.abort()
				},
			}),
			(err: unknown) => err instanceof Error && err.name === 'AbortError',
		)

		assert.equal(runId, 'loop-cancel-test')
		assert.equal(existsSync(join(worktreePath, '.loop-stop')), true)
		assert.equal(existsSync(worktreePath), true)
		assert.match(readFileSync(join(loopPlanDir, 'prompt.md'), 'utf-8'), /HELM GITHUB QUEUE ASSOCIATION/)
		assert.match(readFileSync(outputLogPath, 'utf-8'), /stop seen/)
	} finally {
		process.env.PATH = oldPath
		rmSync(worktreePath, { recursive: true, force: true })
		rmSync(fakeBin, { recursive: true, force: true })
	}
})

test('AlmanacLoopRunner generates a missing loop prompt before launch', async () => {
	const worktreePath = mkdtempSync(join(tmpdir(), 'helm-loop-prompt-worktree-'))
	const fakeBin = mkdtempSync(join(tmpdir(), 'helm-fake-almanac-bin-'))
	const fakeHome = mkdtempSync(join(tmpdir(), 'helm-fake-almanac-home-'))
	const specName = 'prepared-spec'
	const planDir = join(worktreePath, 'docs', 'plans', specName)
	const promptScript = join(fakeHome, 'skills', 'loop', 'loop', 'scripts', 'prompt.sh')
	const outputLogPath = join(worktreePath, 'loop.log')
	mkdirSync(planDir, { recursive: true })
	mkdirSync(dirname(promptScript), { recursive: true })
	writeFileSync(join(planDir, 'spec.md'), '# Spec', 'utf-8')
	writeFileSync(
		promptScript,
		[
			'#!/bin/sh',
			'mkdir -p "docs/plans/$1"',
			'echo "# Generated loop prompt" > "docs/plans/$1/prompt.md"',
			'echo "Generated prompt"',
		].join('\n'),
		'utf-8',
	)
	chmodSync(promptScript, 0o755)
	const almanacPath = join(fakeBin, 'almanac')
	writeFileSync(
		almanacPath,
		[
			'#!/bin/sh',
			`grep -q "Exact Hold context" "docs/plans/${specName}/.helm-knowledge-context.md" || exit 9`,
			'echo "Run ID: loop-prompt-test"',
		].join('\n'),
		'utf-8',
	)
	chmodSync(almanacPath, 0o755)

	const oldPath = process.env.PATH
	const oldHome = process.env.ALMANAC_HOME
	process.env.PATH = `${fakeBin}:${oldPath ?? ''}`
	process.env.ALMANAC_HOME = fakeHome
	try {
		const result = await new AlmanacLoopRunner().runLoop({
			projectConfig: config.projects[0],
			solverConfig: config.solver,
			itemId: 'item-loop-prompt',
			itemTitle: 'Prepare loop prompt',
			payload: {
				kind: 'loop',
				prdPath: `docs/plans/${specName}/spec.md`,
				mode: 'once',
				provider: 'codex',
			},
			worktreePath,
			branchName: 'helm/item/prepare-loop',
			planDirName: specName,
			outputLogPath,
			knowledgeContext: 'Exact Hold context',
			onRunId() {},
		})
		assert.equal(result.runId, 'loop-prompt-test')
		assert.equal(existsSync(join(planDir, 'prompt.md')), true)
		const prompt = readFileSync(join(planDir, 'prompt.md'), 'utf-8')
		assert.match(prompt, /HELM GITHUB QUEUE ASSOCIATION/)
		assert.match(prompt, /HELM EXTERNAL PROJECT KNOWLEDGE/)
		assert.equal(prompt.includes(`docs/plans/${specName}/spec.md`), true)
		assert.equal(existsSync(join(planDir, '.helm-knowledge-context.md')), false)
		assert.match(readFileSync(outputLogPath, 'utf-8'), /Generated prompt/)

		writeFileSync(almanacPath, ['#!/bin/sh', 'echo "Run ID: loop-without-knowledge"'].join('\n'), 'utf-8')
		chmodSync(almanacPath, 0o755)
		const withoutKnowledge = await new AlmanacLoopRunner().runLoop({
			projectConfig: config.projects[0],
			solverConfig: config.solver,
			itemId: 'item-loop-prompt',
			itemTitle: 'Prepare loop prompt',
			payload: {
				kind: 'loop',
				prdPath: `docs/plans/${specName}/spec.md`,
				mode: 'once',
				provider: 'codex',
			},
			worktreePath,
			branchName: 'helm/item/prepare-loop',
			planDirName: specName,
			outputLogPath,
			onRunId() {},
		})
		assert.equal(withoutKnowledge.runId, 'loop-without-knowledge')
		assert.doesNotMatch(readFileSync(join(planDir, 'prompt.md'), 'utf-8'), /HELM EXTERNAL PROJECT KNOWLEDGE/)
	} finally {
		process.env.PATH = oldPath
		if (oldHome === undefined) Reflect.deleteProperty(process.env, 'ALMANAC_HOME')
		else process.env.ALMANAC_HOME = oldHome
		rmSync(worktreePath, { recursive: true, force: true })
		rmSync(fakeBin, { recursive: true, force: true })
		rmSync(fakeHome, { recursive: true, force: true })
	}
})

test('processLoopItem uses the current planned-Item selection instead of stale first-run options', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-loop-current-selection-'))
		gitFixtureWorktree(config, worktreePath, 'helm/item/current-loop-selection')
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Retry planned loop with another model',
			projectSlug: 'helm',
			prompt: 'Implement the plan.',
		})
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/current-loop-selection',
			planDirName: 'current-loop-selection',
			spawner: 'default',
		})
		commands.setSolveExecution(item.id, {
			mode: 'loop',
			prdPath: 'docs/plans/current-loop-selection/spec.md',
			options: { mode: 'afk', provider: 'claude', model: 'claude-fable-5', effort: 'max', iterations: 3 },
		})
		commands.setSolveItemAgent(item.id, 'codex')
		commands.setSolveItemModel(item.id, 'gpt-5.6-sol')
		commands.setSolveItemEffort(item.id, 'xhigh')
		commands.setItemStatus(item.id, 'ready')
		const runner = new FakeLoopRunner()

		try {
			await processLoopItem(item.id, config, db, runner)
			assert.equal(runner.calls.length, 1)
			assert.deepEqual(runner.calls[0]?.payload, {
				kind: 'loop',
				prdPath: 'docs/plans/current-loop-selection/spec.md',
				mode: 'afk',
				provider: 'codex',
				model: 'gpt-5.6-sol',
				effort: 'xhigh',
				iterations: 3,
			})
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('processLoopItem runs a loop in Main when the plan was prepared there', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-loop-main-workspace-'))
		const mainConfig: HelmConfig = {
			...config,
			projects: [{ ...config.projects[0], repoPath }],
			solver: { ...config.solver, workspace: 'main' },
		}
		const commands = new ItemCommands(db.items, mainConfig)
		const item = commands.createSolveItem({
			title: 'Run planned loop in Main',
			projectSlug: 'helm',
			prompt: 'Implement the plan.',
		})
		const planDirName = 'main-loop-plan'
		const workspace = new PlanWorkspace(repoPath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Main plan', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath: repoPath,
			branchName: null,
			planDirName,
			spawner: 'default',
		})
		commands.setSolveItemWorkspace(item.id, 'main')
		commands.setSolveExecution(item.id, {
			mode: 'loop',
			prdPath: `${workspace.rel.dir}/spec.md`,
			options: { mode: 'afk', iterations: 2 },
		})
		commands.setItemStatus(item.id, 'ready')
		const runner = new FakeLoopRunner()

		try {
			await processLoopItem(item.id, mainConfig, db, runner)
			assert.equal(runner.calls.length, 1)
			assert.equal(runner.calls[0]?.worktreePath, repoPath)
			assert.equal(db.items.get(item.id)?.status, 'review')
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
		}
	})
})

test('processLoopItem records loop runner failures through ItemCommands', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-loop-fail-worktree-'))
		gitFixtureWorktree(config, worktreePath, 'helm/item/fail-loop')
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Fail loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/fail-loop',
			planDirName: 'fail-loop',
			spawner: 'default',
		})
		db.items.update(item.id, { status: 'ready', workMode: 'agent' })

		try {
			await processLoopItem(item.id, config, db, new FailingLoopRunner())

			const failed = db.items.get(item.id)
			assert.equal(failed?.status, 'failed')
			assert.equal(failed?.almanacRunId, 'loop-failed-run')
			assert.equal(failed?.errorPhase, 'loop')
			assert.equal(failed?.errorMessage, 'loop runner failed')
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['planning_started', 'plan_prepared', 'item_started', 'almanac_run_started', 'item_failed'],
			)
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('Drainer routes solve Item pause, retry, cancel, start, and resume through Item lifecycle', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-lifecycle-'))
		const commands = new ItemCommands(db.items, config)
		const pausedItem = commands.createSolveItem({
			title: 'Paused solve',
			projectSlug: 'helm',
			prompt: 'Do not start until asked.',
		})
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(config, db, provider, solver)

		try {
			drainer.pause()
			drainer.start()
			await sleep(20)
			assert.equal(db.items.get(pausedItem.id)?.status, 'ready')
			assert.equal(solver.calls.length, 0)

			assert.equal(drainer.cancelItem(pausedItem.id), true)
			assert.equal(db.items.get(pausedItem.id)?.status, 'cancelled')
			assert.equal(drainer.retryItem(pausedItem.id).status, 'ready')
			assert.equal(drainer.processOneItem(pausedItem.id), true)

			await waitFor(() => db.items.get(pausedItem.id)?.status === 'review', 'manually started Item did not finish')

			const resumedItem = commands.createSolveItem({
				title: 'Resumed solve',
				projectSlug: 'helm',
				prompt: 'Start when drainer resumes.',
			})
			db.items.update(resumedItem.id, { workMode: 'agent' })
			drainer.resume()
			await waitFor(() => db.items.get(resumedItem.id)?.status === 'review', 'resumed Item did not finish')

			assert.deepEqual(
				db.items.getEvents(pausedItem.id).map(event => event.eventType),
				[
					'item_cancelled',
					'item_retried',
					'item_started',
					'solve_command',
					'solve_completed',
					'dispatch_skipped',
					'action_completed',
				],
			)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer direct starts enforce lane capacity and scheduled reservations', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-direct-capacity-'))
		const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
		const commands = new ItemCommands(db.items, singleSolveConfig)
		const firstSolve = commands.createSolveItem({ title: 'First direct solve', projectSlug: 'helm', prompt: 'First.' })
		const secondSolve = commands.createSolveItem({
			title: 'Second direct solve',
			projectSlug: 'helm',
			prompt: 'Second.',
		})
		const firstLoop = commands.createLoopItem({
			title: 'First direct loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/direct-first/prd.md',
		})
		const secondLoop = commands.createLoopItem({
			title: 'Second direct loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/direct-second/prd.md',
		})
		const firstLoopWorktree = join(worktreeRoot, 'first-loop')
		const secondLoopWorktree = join(worktreeRoot, 'second-loop')
		for (const [item, worktreePath, planDirName] of [
			[firstLoop, firstLoopWorktree, 'direct-first'],
			[secondLoop, secondLoopWorktree, 'direct-second'],
		] as const) {
			gitFixtureWorktree(config, worktreePath, `helm/item/${planDirName}`)
			recordPreparedPlan(commands, item.id, {
				worktreePath,
				branchName: `helm/item/${planDirName}`,
				planDirName,
				spawner: 'default',
			})
			db.items.update(item.id, { status: 'ready', workMode: null })
		}
		const solver = new FakeSolveSolver(worktreeRoot, 50)
		const loopRunner = new FakeLoopRunner(50)
		const drainer = new Drainer(singleSolveConfig, db, provider, solver, loopRunner)
		try {
			drainer.start()
			assert.equal(drainer.reserveExternalSolve('scheduled-run'), true)
			assert.deepEqual(drainer.canProcessOneItem(firstSolve.id), { ok: false, reason: 'capacity' })
			// Planned execution switches preflight against the requested lane, not
			// the Item's currently persisted lane.
			assert.deepEqual(drainer.canProcessOneItem(firstLoop.id, 'solve'), { ok: false, reason: 'capacity' })
			assert.equal(drainer.processOneItem(firstSolve.id), false)
			assert.equal(drainer.releaseExternalSolve('scheduled-run'), true)
			assert.deepEqual(drainer.canProcessOneItem(firstSolve.id), { ok: true })
			assert.equal(drainer.processOneItem(firstSolve.id), true)
			assert.deepEqual(drainer.canProcessOneItem(secondSolve.id), { ok: false, reason: 'capacity' })
			assert.deepEqual(drainer.canProcessOneItem(secondSolve.id, 'loop'), { ok: true })
			assert.equal(drainer.processOneItem(secondSolve.id), false)
			assert.equal(drainer.processOneItem(firstLoop.id), true)
			assert.deepEqual(drainer.canProcessOneItem(secondLoop.id), { ok: false, reason: 'capacity' })
			assert.equal(drainer.processOneItem(secondLoop.id), false)
			await waitFor(
				() => db.items.get(firstSolve.id)?.status === 'review' && db.items.get(firstLoop.id)?.status === 'done',
				'direct capacity runs did not finish',
			)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer rejects direct starts and retries while stopped', () =>
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Stopped direct solve',
			projectSlug: 'helm',
			prompt: 'Do not start.',
		})
		const drainer = new Drainer(config, db, provider, {} as never)
		assert.equal(drainer.processOneItem(item.id), false)
		assert.throws(() => drainer.retryItem(item.id), /Drainer is stopped/)
	}))

test('Drainer leaves ownership-undecided Queue Items until Start agent is chosen', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-manual-'))
		const commands = new ItemCommands(db.items, config)
		const manualItem = commands.createSolveItem({
			title: 'Manual solve',
			projectSlug: 'helm',
			prompt: 'Run from Queue without an Inbox gate.',
		})
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(config, db, provider, solver)

		try {
			drainer.start()
			drainer.resume()
			await new Promise(resolve => setImmediate(resolve))
			assert.equal(db.items.get(manualItem.id)?.status, 'ready')
			assert.equal(db.items.get(manualItem.id)?.workMode, null)
			assert.equal(solver.calls.length, 0)

			assert.equal(drainer.processOneItem(manualItem.id), true)
			await waitFor(() => db.items.get(manualItem.id)?.status === 'review', 'explicit agent run did not finish')
			assert.equal(db.items.get(manualItem.id)?.workMode, 'agent')
			assert.equal(solver.calls.length, 1)
			assert.equal(solver.calls[0].taskId, manualItem.id)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer refuses to manually start Items outside Queue or Inbox', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-start-guard-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Already completed solve',
			projectSlug: 'helm',
			prompt: 'Do not run this Item again without retry.',
		})
		commands.startItem(item.id)
		commands.completeSolveItem(item.id, {
			worktreePath: worktreeRoot,
			branchName: 'helm/item/already-completed',
			planDirName: 'already-completed',
			resultSummary: 'Already done',
		})
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(config, db, provider, solver)

		try {
			drainer.start()

			assert.equal(drainer.processOneItem(item.id), false)
			assert.equal(db.items.get(item.id)?.status, 'review')
			assert.equal(solver.calls.length, 0)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer recovers stale processing Items before scheduling lanes', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-stale-items-'))
		const loopWorktree = mkdtempSync(join(tmpdir(), 'helm-stale-loop-'))
		gitFixtureWorktree(config, loopWorktree, 'helm/item/recover-stale-loop')
		const commands = new ItemCommands(db.items, config)
		const solveItem = commands.createSolveItem({
			title: 'Recover stale solve',
			projectSlug: 'helm',
			prompt: 'Continue after daemon restart.',
		})
		const loopItem = commands.createLoopItem({
			title: 'Recover stale loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		commands.startItem(solveItem.id)
		commands.startItem(loopItem.id)
		commands.recordExecutionWorkspaceIdentity(loopItem.id, {
			worktreePath: loopWorktree,
			branchName: 'helm/item/recover-stale-loop',
			planDirName: 'recover-stale-loop',
		})

		const solver = new FakeSolveSolver(worktreeRoot)
		const loopRunner = new FakeLoopRunner(0, 'loop-recovered-1')
		const drainer = new Drainer(config, db, provider, solver, loopRunner)

		try {
			// Pause so we observe recovery (→ queued) before the lanes re-run them.
			drainer.pause()
			drainer.start()

			assert.equal(db.items.get(solveItem.id)?.status, 'ready')
			assert.equal(db.items.get(loopItem.id)?.status, 'ready')
			assert.deepEqual(
				db.items.getEvents(solveItem.id).map(event => event.eventType),
				['item_started', 'item_recovered'],
			)
			assert.deepEqual(
				db.items.getEvents(loopItem.id).map(event => event.eventType),
				['item_started', 'item_recovered'],
			)

			drainer.resume()

			await waitFor(
				() => db.items.get(solveItem.id)?.status === 'review' && db.items.get(loopItem.id)?.status === 'done',
				'recovered Items did not finish',
			)

			assert.equal(solver.calls.length, 1)
			assert.equal(loopRunner.loopCalls.length, 1)
			assert.equal(db.items.get(loopItem.id)?.almanacRunId, 'loop-recovered-1')
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
			rmSync(loopWorktree, { recursive: true, force: true })
		}
	})
})

test('solve Items display the immutable prompt snapshot captured before invocation', async t => {
	const config = gitWorkspaceConfig(t)
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-snapshot-worktrees-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Snapshot solve',
			projectSlug: 'helm',
			prompt: 'Use stored solve input.',
		})
		const planDirName = 'snapshot-plan'
		const worktreePath = join(worktreeRoot, 'planned-worktree')
		gitFixtureWorktree(config, worktreePath, 'helm/item/snapshot-solve')
		const workspace = new PlanWorkspace(worktreePath, planDirName)
		workspace.writeReadme('BEFORE snapshot artifact')
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/snapshot-solve',
			planDirName,
			spawner: 'default',
		})

		try {
			await processSolveItem(item.id, config, db, provider, new SnapshotMutatingSolver(worktreeRoot))

			const stored = db.items.get(item.id)
			assert.ok(stored)
			assert.equal(stored.status, 'review')
			const dashboard = toDashboardItem(stored)
			const solveInputSnapshot = dashboard.solveInputSnapshot
			assert.equal(typeof solveInputSnapshot, 'string')
			assert.match(solveInputSnapshot ?? '', /BEFORE snapshot artifact/)
			assert.doesNotMatch(solveInputSnapshot ?? '', /AFTER snapshot artifact/)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem uses the selected agent and effort', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-agent-'))
		const item = db.items.create({
			kind: 'solve',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Run with Codex',
			source: null,
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Use selected agent.', solverAgent: 'codex', solverEffort: 'xhigh' },
		})
		const solver = new FakeSolveSolver(worktreeRoot)

		try {
			await processSolveItem(item.id, config, db, provider, solver)

			assert.equal(solver.calls[0].solverConfig.agent, 'codex')
			assert.equal(solver.calls[0].solverEffort, 'xhigh')
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test("processSolveItem hands the solver this Item's Okena terminal bindings in its own profile", async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-okena-bindings-'))
		const item = db.items.create({
			kind: 'solve',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Bind the solve terminal',
			source: null,
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Bind it.' },
		})
		const solver = new FakeSolveSolver(worktreeRoot)

		try {
			await processSolveItem(item.id, config, db, provider, solver)

			const bindings = solver.calls[0].okenaTerminals
			assert.equal(bindings?.itemId, item.id)
			assert.equal(bindings?.record('solve', { okenaProfileId: null, projectId: 'p', terminalId: 't-1' }), true)
			assert.equal(db.forProfile(item.profileId).okenaTerminals.forItem(item.id).get('solve', 'p')?.terminalId, 't-1')
			assert.equal(db.forProfile('elsewhere').okenaTerminals.forItem(item.id).get('solve', 'p'), null)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test("processSolveItem never hands config's model to another agent", async () => {
	const piConfig = { ...config, solver: { ...config.solver, agent: 'pi' as const, model: 'xai/grok-4.7' } }
	const cases: Array<[Record<string, string>, string | undefined]> = [
		[{ solverAgent: 'claude' }, undefined],
		[{ solverAgent: 'claude', solverModel: 'claude-opus-5-5' }, 'claude-opus-5-5'],
		[{}, 'xai/grok-4.7'],
		[{ solverAgent: 'pi' }, 'xai/grok-4.7'],
	]
	for (const [selection, model] of cases) {
		await withTempDb(async db => {
			const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-model-'))
			const item = db.items.create({
				kind: 'solve',
				status: 'ready',
				projectSlug: 'helm',
				title: 'Run with the right model',
				source: null,
				baseRef: 'main',
				payload: { kind: 'solve', prompt: 'Use selected agent.', ...selection },
			})
			const solver = new FakeSolveSolver(worktreeRoot)
			try {
				await processSolveItem(item.id, piConfig, db, provider, solver)
				assert.equal(solver.calls[0].solverConfig.model, model, JSON.stringify(selection))
			} finally {
				rmSync(worktreeRoot, { recursive: true, force: true })
			}
		})
	}
})

test('processSolveItem waits for source branch naming before creating a worktree', { timeout: 5_000 }, async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-source-branch-wait-'))
		const namingConfig: HelmConfig = {
			...config,
			solver: {
				...config.solver,
				branchNaming: { enabled: true },
				displayName: { enabled: true },
			},
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const sourceTitle = 'Open the Okena workspace for this source task quickly'
		const item = commands.createSolveItem({
			title: sourceTitle,
			projectSlug: 'helm',
			prompt: 'Use the source task context.',
			source: { provider: 'Email', externalId: 'email:fast-start' },
			capturedContext: { title: sourceTitle },
		})
		const solver = new FakeSolveSolver(worktreeRoot)
		let displayNameCalls = 0
		const rejectingDisplayName = async () => {
			displayNameCalls++
			throw new Error('source display naming must remain background-only')
		}
		let releaseNaming!: (value: string | null) => void
		let namingStarted!: () => void
		const namingGate = new Promise<string | null>(resolve => {
			releaseNaming = resolve
		})
		const namingStartedGate = new Promise<void>(resolve => {
			namingStarted = resolve
		})

		try {
			const running = processSolveItem(item.id, namingConfig, db, provider, solver, undefined, {
				displayName: { runOneShot: rejectingDisplayName },
				workspaceName: {
					runOneShot: async () => {
						namingStarted()
						return namingGate
					},
					branchExists: () => false,
				},
			})
			await namingStartedGate
			assert.equal(displayNameCalls, 0)
			assert.equal(solver.calls.length, 0)
			assert.equal(db.items.get(item.id)?.worktreePath, null)

			releaseNaming('fix/open-in-okena')
			await running

			assert.equal(displayNameCalls, 0)
			assert.equal(db.items.get(item.id)?.branchName, 'fix/open-in-okena')
			assert.equal(solver.calls.length, 1)
			assert.equal(solver.calls[0].branchName, 'fix/open-in-okena')
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem falls back to the deterministic source branch when naming fails', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-source-branch-fallback-'))
		const namingConfig: HelmConfig = {
			...config,
			solver: { ...config.solver, branchNaming: { enabled: true } },
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const item = commands.createSolveItem({
			title: 'Source naming fallback',
			projectSlug: 'helm',
			prompt: 'Continue when the naming helper is unavailable.',
			source: { provider: 'Email', externalId: 'email:naming-fallback' },
			capturedContext: { title: 'Source naming fallback' },
		})
		const solver = new FakeSolveSolver(worktreeRoot)

		try {
			await processSolveItem(item.id, namingConfig, db, provider, solver, undefined, {
				workspaceName: {
					runOneShot: async () => {
						throw new Error('naming unavailable')
					},
					branchExists: () => false,
				},
			})

			assert.equal(solver.calls.length, 1)
			assert.match(solver.calls[0].branchName, /^helm\/item\//)
			assert.match(db.items.get(item.id)?.branchName ?? '', /^helm\/item\//)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem skips source branch naming when disabled', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-source-branch-disabled-'))
		const disabledConfig: HelmConfig = { ...config, solver: { ...config.solver, branchNaming: { enabled: false } } }
		const commands = new ItemCommands(db.items, disabledConfig)
		const item = commands.createSolveItem({
			title: 'Source naming disabled',
			projectSlug: 'helm',
			prompt: 'Use the deterministic branch.',
			source: { provider: 'Email', externalId: 'email:naming-disabled' },
			capturedContext: { title: 'Source naming disabled' },
		})
		const solver = new FakeSolveSolver(worktreeRoot)
		let namingCalled = false

		try {
			await processSolveItem(item.id, disabledConfig, db, provider, solver, undefined, {
				workspaceName: {
					runOneShot: async () => {
						namingCalled = true
						return 'fix/must-not-run'
					},
					branchExists: () => false,
				},
			})

			assert.equal(namingCalled, false)
			assert.match(solver.calls[0].branchName, /^helm\/item\//)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem cancels before creating a worktree when source branch naming is cancelled', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-source-branch-cancel-'))
		const namingConfig: HelmConfig = {
			...config,
			solver: { ...config.solver, branchNaming: { enabled: true } },
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const item = commands.createSolveItem({
			title: 'Source naming cancellation',
			projectSlug: 'helm',
			prompt: 'Stop before workspace creation.',
			source: { provider: 'Email', externalId: 'email:naming-cancel' },
			capturedContext: { title: 'Source naming cancellation' },
		})
		const solver = new FakeSolveSolver(worktreeRoot)

		try {
			await processSolveItem(item.id, namingConfig, db, provider, solver, undefined, {
				workspaceName: {
					runOneShot: async () => {
						throw taskCancelled()
					},
					branchExists: () => false,
				},
			})

			assert.equal(solver.calls.length, 0)
			assert.equal(commands.getItem(item.id)?.status, 'cancelled')
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem awaits missing display naming before solver invocation', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-display-name-'))
		const namingConfig: HelmConfig = {
			...config,
			solver: { ...config.solver, displayName: { enabled: true } },
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const item = commands.createSolveItem({
			title: 'Fix login',
			projectSlug: 'helm',
			prompt: 'Name before solving.',
		})
		const delegate = new FakeSolveSolver(worktreeRoot)
		const solver: Solver = {
			solve: params => {
				assert.equal(commands.getItem(item.id)?.displayName, 'Repair login flow')
				return delegate.solve(params)
			},
		}

		try {
			await processSolveItem(item.id, namingConfig, db, provider, solver, undefined, {
				displayName: { runOneShot: async () => 'Repair login flow' },
			})

			assert.equal(commands.getItem(item.id)?.displayName, 'Repair login flow')
			assert.equal(delegate.calls.length, 1)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem continues after best-effort display naming failure', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-display-name-failure-'))
		const namingConfig: HelmConfig = {
			...config,
			solver: { ...config.solver, displayName: { enabled: true } },
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const item = commands.createSolveItem({ title: 'Fix login', projectSlug: 'helm', prompt: 'Still solve.' })
		const solver = new FakeSolveSolver(worktreeRoot)

		try {
			await processSolveItem(item.id, namingConfig, db, provider, solver, undefined, {
				displayName: {
					runOneShot: async () => {
						throw new Error('naming unavailable')
					},
				},
			})

			assert.equal(commands.getItem(item.id)?.displayName, null)
			assert.equal(commands.getItem(item.id)?.status, 'review')
			assert.equal(solver.calls.length, 1)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem enforces zero, double, wrong, and late Solver readiness callbacks', async () => {
	await withTempDb(async db => {
		const root = mkdtempSync(join(tmpdir(), 'helm-solver-readiness-'))
		const commands = new ItemCommands(db.items, config)
		const runInvalid = async (
			name: string,
			run: (params: SolveParams, worktreePath: string) => Promise<SolveResult>,
		) => {
			const item = commands.createSolveItem({ title: name, projectSlug: 'helm', prompt: name })
			await processSolveItem(item.id, config, db, provider, { solve: params => run(params, join(root, item.id)) })
			assert.equal(commands.getItem(item.id)?.status, 'failed')
		}
		try {
			await runInvalid('zero readiness', async (params, worktreePath) => ({
				worktreePath,
				branchName: params.branchName,
				outcome: { exitCode: 0, events: [] },
			}))
			await runInvalid('double readiness', async (params, worktreePath) => {
				mkdirSync(worktreePath, { recursive: true })
				params.onWorktreeReady(worktreePath)
				params.onWorktreeReady(worktreePath)
				throw new Error('unreachable')
			})
			await runInvalid('wrong readiness path', async (params, worktreePath) => {
				const returnedPath = `${worktreePath}-returned`
				mkdirSync(worktreePath, { recursive: true })
				mkdirSync(returnedPath, { recursive: true })
				params.onWorktreeReady(worktreePath)
				return { worktreePath: returnedPath, branchName: params.branchName, outcome: { exitCode: 0, events: [] } }
			})
			await runInvalid('wrong readiness branch', async (params, worktreePath) => {
				mkdirSync(worktreePath, { recursive: true })
				params.onWorktreeReady(worktreePath)
				return {
					worktreePath,
					branchName: `${params.branchName}-wrong`,
					outcome: { exitCode: 0, events: [] },
				}
			})

			const lateItem = commands.createSolveItem({ title: 'late readiness', projectSlug: 'helm', prompt: 'late' })
			let late: (() => void) | undefined
			const lateSolver: Solver = {
				async solve(params) {
					const worktreePath = join(root, lateItem.id)
					mkdirSync(worktreePath, { recursive: true })
					params.onWorktreeReady(worktreePath)
					late = () => params.onWorktreeReady(worktreePath)
					mkdirSync(dirname(params.resultPath), { recursive: true })
					writeFileSync(params.resultPath, JSON.stringify({ summary: 'late', filesChanged: [] }))
					return { worktreePath, branchName: params.branchName, outcome: { exitCode: 0, events: [] } }
				},
			}
			await processSolveItem(lateItem.id, config, db, provider, lateSolver)
			const eventsBefore = db.items.getEvents(lateItem.id)
			assert.doesNotThrow(() => late?.())
			assert.deepEqual(db.items.getEvents(lateItem.id), eventsBefore)
			assert.equal(commands.getItem(lateItem.id)?.status, 'review')
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

test('solve Item cancellation preserves the newly-created worktree identity', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-cancelled-solve-worktrees-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Cancelled solve',
			projectSlug: 'helm',
			prompt: 'Create worktree, then cancel before returning a solve result.',
		})

		try {
			await processSolveItem(item.id, config, db, provider, new CancellingWorktreeSolver(worktreeRoot))

			const stored = db.items.get(item.id)
			assert.equal(stored?.status, 'cancelled')
			assert.equal(stored?.worktreePath, join(worktreeRoot, item.id))
			assert.ok(stored?.branchName)
			assert.ok(stored?.planDirName)
			assert.equal(existsSync(join(worktreeRoot, item.id)), true)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem dispatches pre-shipped PR URLs for solve Items without opening another PR', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-preship-worktrees-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Pre-shipped solve',
			projectSlug: 'helm',
			prompt: 'Use the PR URL in solver-result.json.',
		})
		const prUrl = 'https://github.com/neumie/helm/pull/77'

		try {
			await processSolveItem(item.id, config, db, provider, new FakeSolveSolver(worktreeRoot, 0, { prUrl }))

			const stored = db.items.get(item.id)
			assert.equal(stored?.status, 'review')
			assert.equal(stored?.prUrl, prUrl)
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['item_started', 'solve_command', 'solve_completed', 'pr_created', 'action_completed'],
			)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Run Observation normalizes solve logs, events, and PR status into Dashboard Contract', async () => {
	await withTempDb(async db => {
		const logRoot = mkdtempSync(join(tmpdir(), 'helm-observe-solve-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Observe solve Item',
			projectSlug: 'helm',
			prompt: 'Capture dashboard observation.',
		})
		const prUrl = 'https://github.com/neumie/helm/pull/91'

		try {
			writeFileSync(join(logRoot, `${item.id}.log`), 'agent boot\nagent done\n', 'utf-8')
			commands.startItem(item.id)
			commands.recordEvent(item.id, 'solve_command', { detail: 'npm test' })
			commands.completeSolveItem(item.id, {
				worktreePath: '/tmp/helm-observe-solve',
				branchName: 'helm/item/observe-solve',
				planDirName: 'observe-solve',
				resultSummary: 'Solve observation complete',
			})
			commands.recordDispatchPr(item.id, { prUrl, shippedByAgent: true })
			const stored = db.items.get(item.id)
			assert.ok(stored)

			const contract = toDashboardItem(
				stored,
				await observeItemRun(stored, {
					store: db.items,
					logRoot,
					readPrStatus: url => ({ url, state: 'OPEN', merged: false }),
				}),
			)

			assert.equal(contract.runObservation.source, 'solve')
			assert.equal(contract.runObservation.state, 'review')
			assert.equal(contract.runObservation.summary, 'Solve observation complete')
			assert.deepEqual(contract.runObservation.pr, { url: prUrl, state: 'OPEN', merged: false })
			assert.equal(contract.runObservation.log.available, true)
			assert.match(contract.runObservation.log.content, /agent done/)
			assert.deepEqual(
				contract.runObservation.events.map(event => event.label),
				['Item started', 'npm test', 'Solve completed: Solve observation complete', 'PR created: PR #91'],
			)
		} finally {
			rmSync(logRoot, { recursive: true, force: true })
		}
	})
})

test('Run Observation normalizes almanac status.tsv for loop Items', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-observe-loop-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Observe loop',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		const runId = 'loop-afk-rework-99'
		const worktreePath = join(worktreeRoot, 'worktree')
		const statusPath = join(worktreePath, '.almanac', 'runs', runId, 'status.tsv')

		try {
			mkdirSync(join(worktreePath, '.almanac', 'runs', runId), { recursive: true })
			writeFileSync(
				statusPath,
				[
					`id\t${runId}`,
					'type\tloop',
					'target\tdocs/plans/afk-rework/prd.md',
					'pid\t12345',
					`status_file\t.almanac/runs/${runId}/status.tsv`,
					'started_at\t2026-06-19T12:00:00Z',
					'status\trunning',
					'finished_at\t',
					'round\t3',
					'summary\titeration 3/10',
				].join('\n'),
				'utf-8',
			)
			commands.startItem(item.id)
			commands.recordExecutionWorkspaceIdentity(item.id, {
				worktreePath,
				branchName: 'helm/item/observe-loop',
				planDirName: 'observe-loop',
			})
			commands.recordAlmanacRunId(item.id, runId)
			const stored = db.items.get(item.id)
			assert.ok(stored)

			const contract = toDashboardItem(stored, await observeItemRun(stored, { store: db.items }))

			assert.equal(contract.runObservation.source, 'loop')
			assert.equal(contract.runObservation.state, 'running')
			assert.equal(contract.runObservation.summary, 'iteration 3/10')
			assert.deepEqual(contract.runObservation.almanac, {
				runId,
				statusPath,
				status: 'running',
				round: '3',
				summary: 'iteration 3/10',
				failureReason: null,
			})
			assert.deepEqual(
				contract.runObservation.events.map(event => event.label),
				['Item started', `Almanac run started: ${runId}`],
			)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Run Observation surfaces almanac failure_reason when loop summary is absent', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-observe-loop-failure-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Observe loop failure',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		const runId = 'loop-items-42'
		const worktreePath = join(worktreeRoot, 'worktree')
		const statusPath = join(worktreePath, '.almanac', 'runs', runId, 'status.tsv')

		try {
			mkdirSync(join(worktreePath, '.almanac', 'runs', runId), { recursive: true })
			writeFileSync(
				statusPath,
				[
					`id\t${runId}`,
					'type\tloop',
					'target\tdocs/plans/afk-rework/prd.md',
					'pid\t12345',
					`status_file\t.almanac/runs/${runId}/status.tsv`,
					'started_at\t2026-06-22T12:00:00Z',
					'status\tfailed',
					'failure_reason\texit=1; reviewer failed mid-round',
				].join('\n'),
				'utf-8',
			)
			commands.startItem(item.id)
			commands.recordExecutionWorkspaceIdentity(item.id, {
				worktreePath,
				branchName: 'helm/item/observe-loop-failure',
				planDirName: 'observe-loop-failure',
			})
			commands.recordAlmanacRunId(item.id, runId)
			const stored = db.items.get(item.id)
			assert.ok(stored)

			const contract = toDashboardItem(stored, await observeItemRun(stored, { store: db.items }))

			assert.equal(contract.runObservation.state, 'failed')
			assert.equal(contract.runObservation.summary, 'exit=1; reviewer failed mid-round')
			assert.deepEqual(contract.runObservation.almanac, {
				runId,
				statusPath,
				status: 'failed',
				round: null,
				summary: 'exit=1; reviewer failed mid-round',
				failureReason: 'exit=1; reviewer failed mid-round',
			})
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('server opens every Item in Okena and persists a newly-created workspace without changing lifecycle', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Open workspace',
			projectSlug: 'helm',
			prompt: 'Inspect this Item manually.',
		})
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-open-okena-route-'))
		const openerCalls: Record<string, unknown>[] = []
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			createPlanningSpawner: createSpawner,
			openItemInOkena: async params => {
				openerCalls.push(params)
				return {
					worktreePath,
					projectId: 'okena-project-1',
					terminalId: 'okena-terminal-1',
					createdWorkspace: true,
					focused: true,
					notified: false,
					activated: true,
				}
			},
			inspectItemOkenaWorkspace: async params => ({
				state: 'create',
				label: 'Create branch & workspace',
				detail: params.branchName,
				branchName: params.branchName,
			}),
		})

		try {
			const detailResponse = await api.request(`/items/${item.id}`)
			assert.equal(detailResponse.status, 200)
			const detail = (await detailResponse.json()) as {
				data: { okenaWorkspace: { state: string; label: string } }
			}
			assert.equal(detail.data.okenaWorkspace.state, 'create')
			assert.equal(detail.data.okenaWorkspace.label, 'Create branch & workspace')

			const response = await api.request(`/items/${item.id}/open-okena`, { method: 'POST' })
			assert.equal(response.status, 200)
			const body = (await response.json()) as {
				data: { worktreePath: string; projectId: string; terminalId: string; hint: string }
			}
			assert.equal(body.data.worktreePath, worktreePath)
			assert.equal(body.data.projectId, 'okena-project-1')
			assert.equal(body.data.terminalId, 'okena-terminal-1')
			assert.equal(body.data.hint, 'Focused in Okena')
			assert.equal(openerCalls[0]?.workspaceMode, 'worktree')
			// Focus prefers the Item's own terminal by id, bound to the Item's profile.
			const bindings = openerCalls[0]?.okenaTerminals as { itemId: string } | undefined
			assert.equal(bindings?.itemId, item.id)

			const stored = commands.getItem(item.id)
			assert.ok(stored)
			assert.equal(stored.status, 'ready')
			assert.equal(stored.workMode, null)
			assert.equal(stored.worktreePath, worktreePath)
			assert.equal(stored.branchName, resolveItemWorkspace(item).branchName)
			assert.equal(stored.planDirName, resolveItemWorkspace(item).planDirName)
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('Open in Okena opens the main checkout for an Item whose only workspace is still the checkout', async () => {
	await withTempDb(async db => {
		const repo = mkdtempSync(join(tmpdir(), 'helm-open-okena-main-pointer-'))
		const pointerConfig = configSchema.parse({
			...config,
			projects: [{ slug: 'helm', repoPath: repo, baseBranch: 'main' }],
		})
		const commands = new ItemCommands(db.items, pointerConfig)
		const item = commands.createSolveItem({ title: 'Ran in Main', projectSlug: 'helm', prompt: 'Inspect.' })
		// An earlier Main run recorded the checkout, then a restart recovered it;
		// its next run is a Worktree run.
		commands.setSolveItemWorkspace(item.id, 'main')
		commands.startItem(item.id)
		commands.recordExecutionWorkspaceIdentity(item.id, { worktreePath: repo, branchName: null, planDirName: 'p' })
		commands.recoverStaleProcessingItems()
		commands.setSolveItemWorkspace(item.id, 'worktree')
		const openerCalls: Record<string, unknown>[] = []
		const inspected: Record<string, unknown>[] = []
		const api = apiRoutes({
			config: pointerConfig,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			createPlanningSpawner: createSpawner,
			openItemInOkena: async params => {
				openerCalls.push(params)
				return {
					worktreePath: repo,
					projectId: 'okena-main',
					terminalId: 'okena-terminal-1',
					createdWorkspace: false,
					focused: true,
					notified: false,
					activated: true,
				}
			},
			inspectItemOkenaWorkspace: async params => {
				inspected.push(params)
				return { state: 'main', label: 'Focus main', detail: repo, branchName: null }
			},
		})
		try {
			assert.equal((await api.request(`/items/${item.id}`)).status, 200)
			assert.equal(inspected[0]?.workspaceMode, 'main')
			const response = await api.request(`/items/${item.id}/open-okena`, { method: 'POST' })
			assert.equal(response.status, 200)
			assert.equal(openerCalls[0]?.workspaceMode, 'main')
			assert.equal(openerCalls[0]?.existingWorktreePath, undefined)
			const stored = commands.getItem(item.id)
			assert.equal(stored?.worktreePath, repo)
			assert.equal(stored?.status, 'ready')
		} finally {
			rmSync(repo, { recursive: true, force: true })
		}
	})
})

test('Okena detail preview uses the configured main workspace default', async () => {
	await withTempDb(async db => {
		const mainConfig = configSchema.parse({
			...config,
			solver: { ...config.solver, workspace: 'main' },
		})
		const commands = new ItemCommands(db.items, mainConfig)
		const item = commands.createSolveItem({ title: 'Main preview', projectSlug: 'helm', prompt: 'Inspect.' })
		let inspectedWorkspace: string | undefined
		const api = apiRoutes({
			config: mainConfig,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			createPlanningSpawner: createSpawner,
			openItemInOkena: async () => {
				throw new Error('not called')
			},
			inspectItemOkenaWorkspace: async params => {
				inspectedWorkspace = params.workspaceMode
				return {
					state: 'main',
					label: 'Focus main checkout',
					detail: 'Main',
					branchName: params.branchName,
					worktreePath: mainConfig.projects[0].repoPath,
				}
			},
		})

		const response = await api.request(`/items/${item.id}`)
		assert.equal(response.status, 200)
		assert.equal(inspectedWorkspace, 'main')
		const body = (await response.json()) as { data: { okenaWorkspace: { state: string } } }
		assert.equal(body.data.okenaWorkspace.state, 'main')
	})
})

test('Okena workspace identity replaces stale paths but refuses conflicting live worktrees', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'Workspace identity', projectSlug: 'helm', prompt: 'Inspect.' })
		const first = mkdtempSync(join(tmpdir(), 'helm-okena-live-worktree-'))
		const second = mkdtempSync(join(tmpdir(), 'helm-okena-replacement-worktree-'))
		try {
			commands.recordOkenaWorkspaceIdentity(item.id, {
				worktreePath: first,
				branchName: 'helm/item/first',
				planDirName: 'first',
			})
			assert.throws(
				() =>
					commands.recordOkenaWorkspaceIdentity(item.id, {
						worktreePath: second,
						branchName: 'helm/item/second',
						planDirName: 'second',
					}),
				/different live worktree/,
			)
			rmSync(first, { recursive: true, force: true })
			const replaced = commands.recordOkenaWorkspaceIdentity(item.id, {
				worktreePath: second,
				branchName: 'helm/item/second',
				planDirName: 'second',
			})
			assert.equal(replaced.worktreePath, second)
			assert.equal(replaced.status, 'ready')
		} finally {
			rmSync(first, { recursive: true, force: true })
			rmSync(second, { recursive: true, force: true })
		}
	})
})

test('server refuses to race Okena workspace creation before a running Item records its worktree', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'Running without path', projectSlug: 'helm', prompt: 'Wait.' })
		commands.startItem(item.id)
		let called = false
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			createPlanningSpawner: createSpawner,
			openItemInOkena: async () => {
				called = true
				throw new Error('should not run')
			},
		})

		const response = await api.request(`/items/${item.id}/open-okena`, { method: 'POST' })
		assert.equal(response.status, 409)
		assert.equal(called, false)
	})
})

test('server returns unknown and empty Run Observation fields when sources are missing', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Missing observation sources',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		const runId = 'loop-missing-1'
		const missingWorktree = join(tmpdir(), 'helm-missing-observation-worktree')
		commands.startItem(item.id)
		commands.recordExecutionWorkspaceIdentity(item.id, {
			worktreePath: missingWorktree,
			branchName: 'helm/item/missing-observation',
			planDirName: 'missing-observation',
		})
		commands.recordAlmanacRunId(item.id, runId)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request(`/items/${item.id}`)

		assert.equal(res.status, 200)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(body.data.runObservation.source, 'loop')
		assert.equal(body.data.runObservation.state, 'unknown')
		assert.equal(body.data.runObservation.almanac.runId, runId)
		assert.match(body.data.runObservation.almanac.statusPath ?? '', /status\.tsv$/)
		assert.equal(body.data.runObservation.log.available, false)
		assert.deepEqual(
			body.data.runObservation.events.map(event => event.label),
			['Item started', `Almanac run started: ${runId}`],
		)
	})
})

test('dispatchSolveItem opens fallback PRs and posts provider comments only for matching Source Items', async () => {
	await withTempDb(async db => {
		const prConfig = {
			...config,
			github: { ...config.github, createPrs: true, postComments: true },
		}
		const commands = new ItemCommands(db.items, prConfig)
		const sourceItem = commands.createSolveItem({
			title: 'Dispatch source Item',
			projectSlug: 'helm',
			prompt: 'Open a PR and comment on the source task.',
			baseRef: 'release/afk',
			source: {
				provider: 'contember',
				externalId: 'task-dispatch',
				url: 'https://example.test/tasks/task-dispatch',
			},
		})
		const localItem = commands.createSolveItem({
			title: 'Dispatch local Item',
			projectSlug: 'helm',
			prompt: 'Open a PR without provider comment.',
			baseRef: 'release/local',
		})
		commands.approveItem(sourceItem.id)
		commands.startItem(sourceItem.id)
		commands.completeSolveItem(sourceItem.id, {
			worktreePath: '/tmp/helm-source-worktree',
			branchName: 'helm/item/source',
			planDirName: 'source-plan',
			resultSummary: 'Solved source Item',
		})
		commands.startItem(localItem.id)
		commands.completeSolveItem(localItem.id, {
			worktreePath: '/tmp/helm-local-worktree',
			branchName: 'helm/item/local',
			planDirName: 'local-plan',
			resultSummary: 'Solved local Item',
		})
		const pushed: Array<{ worktreePath: string; branchName: string }> = []
		const prs: Array<{ worktreePath: string; branchName: string; baseBranch: string; title: string; body: string }> = []
		const comments: Array<{ externalId: string; markdown: string }> = []
		const commentProvider = {
			...provider,
			name: 'contember',
			postComment: async (externalId: string, markdown: string) => {
				comments.push({ externalId, markdown })
				return 'comment-1'
			},
		}
		const sideEffects = {
			pushBranch: (worktreePath: string, branchName: string) => {
				pushed.push({ worktreePath, branchName })
			},
			createPr: (opts: {
				worktreePath: string
				branchName: string
				baseBranch: string
				title: string
				body: string
			}) => {
				prs.push(opts)
				return `https://github.com/neumie/helm/pull/${prs.length}`
			},
		}

		await dispatchSolveItem({
			itemId: sourceItem.id,
			result: {
				summary: 'Solved source Item',
				filesChanged: ['src/source.ts'],
				prTitle: 'Source PR',
				prBody: 'Source body',
			},
			config: prConfig,
			commands,
			provider: commentProvider,
			sideEffects,
		})
		await dispatchSolveItem({
			itemId: localItem.id,
			result: {
				summary: 'Solved local Item',
				filesChanged: ['src/local.ts'],
				prTitle: 'Local PR',
				prBody: 'Local body',
			},
			config: prConfig,
			commands,
			provider: commentProvider,
			sideEffects,
		})

		assert.deepEqual(pushed, [
			{ worktreePath: '/tmp/helm-source-worktree', branchName: 'helm/item/source' },
			{ worktreePath: '/tmp/helm-local-worktree', branchName: 'helm/item/local' },
		])
		assert.deepEqual(
			prs.map(pr => ({ branchName: pr.branchName, baseBranch: pr.baseBranch, title: pr.title, body: pr.body })),
			[
				{
					branchName: 'helm/item/source',
					baseBranch: 'release/afk',
					title: '[Helm] Source PR',
					body: 'Source body\n\n---\n**Source:** https://example.test/tasks/task-dispatch',
				},
				{ branchName: 'helm/item/local', baseBranch: 'release/local', title: '[Helm] Local PR', body: 'Local body' },
			],
		)
		assert.deepEqual(comments, [
			{ externalId: 'task-dispatch', markdown: '**Helm**: Solved. PR: https://github.com/neumie/helm/pull/1' },
		])
		assert.equal(db.items.get(sourceItem.id)?.prUrl, 'https://github.com/neumie/helm/pull/1')
		assert.equal(db.items.get(localItem.id)?.prUrl, 'https://github.com/neumie/helm/pull/2')
		assert.deepEqual(
			db.items.getEvents(sourceItem.id).map(event => event.eventType),
			['item_approved', 'item_started', 'solve_completed', 'pr_created', 'comment_posted', 'action_completed'],
		)
		assert.deepEqual(
			db.items.getEvents(localItem.id).map(event => event.eventType),
			['item_started', 'solve_completed', 'pr_created', 'action_completed'],
		)
	})
})

test('dispatchSolveItem never posts a provider comment for a captured (email) Item, even when source.provider matches', async () => {
	await withTempDb(async db => {
		const prConfig = { ...config, github: { ...config.github, createPrs: true, postComments: true } }
		const commands = new ItemCommands(db.items, prConfig)
		// A captured Item whose source.provider is spoofed to equal the active
		// provider name — the capturedContext guard must still suppress the comment.
		const captured = commands.createSolveItem({
			title: 'Ingested email',
			projectSlug: 'helm',
			prompt: 'Fix the thing from the email.',
			source: { provider: 'contember', externalId: 'email:abc' },
			capturedContext: { title: 'Ingested email' },
		})
		commands.approveItem(captured.id)
		commands.startItem(captured.id)
		commands.completeSolveItem(captured.id, {
			worktreePath: '/tmp/helm-captured',
			branchName: 'helm/item/captured',
			planDirName: 'captured-plan',
			resultSummary: 'done',
		})
		const comments: Array<{ externalId: string }> = []
		const commentProvider = {
			...provider,
			name: 'contember',
			postComment: async (externalId: string) => {
				comments.push({ externalId })
				return 'comment-1'
			},
		}
		await dispatchSolveItem({
			itemId: captured.id,
			result: { summary: 'done', filesChanged: [], prTitle: 'PR', prBody: 'body' },
			config: prConfig,
			commands,
			provider: commentProvider,
			sideEffects: {
				pushBranch: () => undefined,
				createPr: () => 'https://github.com/neumie/helm/pull/9',
			},
		})

		assert.deepEqual(comments, []) // provider-less Item → no comment
		assert.equal(
			db.items.getEvents(captured.id).some(e => e.eventType === 'comment_posted'),
			false,
		)
	})
})

test('ItemStore validates payload kind and shape at the persistence seam', async () => {
	await withTempDb(db => {
		const store = db.items

		assert.throws(
			() =>
				store.create({
					id: 'item-invalid',
					kind: 'solve',
					status: 'ready',
					projectSlug: 'helm',
					title: 'Bad payload',
					source: null,
					baseRef: 'main',
					groupId: null,
					payload: { kind: 'solve', prompt: '' },
				}),
			/payload/i,
		)

		assert.throws(
			() =>
				store.create({
					id: 'item-mismatch',
					kind: 'solve',
					status: 'ready',
					projectSlug: 'helm',
					title: 'Wrong kind',
					source: null,
					baseRef: 'main',
					groupId: null,
					payload: { kind: 'loop', prdPath: 'docs/plans/x/prd.md' },
				}),
			/payload kind/i,
		)
	})
})

test('ItemStore rejects invalid lifecycle updates without corrupting the row', async () => {
	await withTempDb(db => {
		const item = db.items.create({
			id: 'item-status-guard',
			kind: 'solve',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Status guard',
			source: null,
			baseRef: 'main',
			groupId: null,
			payload: { kind: 'solve', prompt: 'Keep this Item valid.' },
		})
		const invalidUpdate = { status: 'ghost' } as unknown as Parameters<typeof db.items.update>[1]

		assert.throws(() => db.items.update(item.id, invalidUpdate), /Item validation failed/)
		assert.equal(db.items.get(item.id)?.status, 'ready')
	})
})

test('server exposes created Items through the dashboard contract', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const createRes = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: 'Create contract item',
				projectSlug: 'helm',
				prompt: 'Expose through server-owned contract.',
				spawner: 'default',
			}),
		})

		assert.equal(createRes.status, 201)
		const created = (await createRes.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(created.data.kind, 'solve')
		assert.equal(created.data.baseRef, 'main')
		assert.equal(created.data.spawner, 'default')
		assert.equal(created.data.source, null)
		assert.deepEqual(created.data.card, {
			state: 'ready',
			statusLabel: 'Ready',
			statusTone: 'gray',
			pulse: false,
		})
		assert.deepEqual(
			created.data.allowedActions.map(a => a.id),
			['start', 'cancel'],
		)
		assert.deepEqual(created.data.links, {
			source: null,
			branch: null,
			pr: null,
		})
		assert.equal('payloadJson' in created.data, false)
		assert.equal('queued_at' in created.data, false)

		const readRes = await api.request(`/items/${created.data.id}`)
		assert.equal(readRes.status, 200)
		const read = (await readRes.json()) as {
			data: ReturnType<typeof toDashboardItem> & { okenaWorkspace?: unknown }
		}
		// The detail route enriches with source/plan content and a best-effort,
		// environment-dependent Okena preview. Excluding that preview, it matches
		// the deterministic creation contract.
		const { okenaWorkspace: _okenaWorkspace, ...stableDetail } = read.data
		assert.deepEqual(stableDetail, { ...created.data, sourceTask: null, planArtifacts: [] })
	})
})

test('server rejects Item creation with an unavailable Spawner adapter', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				kind: 'solve',
				title: 'Missing spawner',
				projectSlug: 'helm',
				prompt: 'Do not store this Item.',
				spawner: 'missing-spawner-zz-test',
			}),
		})

		assert.equal(res.status, 400)
		const body = (await res.json()) as { error: string }
		assert.match(body.error, /Spawner adapter not installed/)
		assert.deepEqual(
			db.items.list().map(item => item.title),
			[],
		)
	})
})

test('server plans Items through Spawner and records reusable Item workspace identity', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-item-plans-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Plan Item flow',
			projectSlug: 'helm',
			prompt: 'Write a plan for this Item.',
			baseRef: 'release/plan',
		})
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})

		try {
			const firstRes = await api.request(`/items/${item.id}/plan`, { method: 'POST' })

			assert.equal(firstRes.status, 200)
			const first = (await firstRes.json()) as {
				data: {
					worktreePath: string
					branchName: string
					planDirName: string
					readmePath: string
					spawner: string
					hint: string
				}
			}
			assert.equal(first.data.spawner, 'fake')
			assert.match(first.data.branchName, /^helm\/item\/plan-item-flow-/)
			const planDate = new Date(item.createdAt).toISOString().slice(0, 10)
			assert.ok(first.data.planDirName.startsWith(`${planDate}-plan-item-flow-`))
			assert.equal(planningSpawner.calls[0].projectConfig.baseBranch, 'release/plan')
			assert.equal(planningSpawner.calls[0].existingWorktreePath, undefined)
			assert.equal(planningSpawner.calls[0].replaceExistingSession, false)
			assert.equal(planningSpawner.calls[0].canonicalContext.title, 'Plan Item flow')
			assert.equal(planningSpawner.calls[0].canonicalContext.description, 'Write a plan for this Item.')
			assert.match(readFileSync(first.data.readmePath, 'utf-8'), /Planning agent started/)
			assert.match(
				readFileSync(new PlanWorkspace(first.data.worktreePath, first.data.planDirName).contextPath, 'utf-8'),
				/Write a plan for this Item\./,
			)

			const stored = db.items.get(item.id)
			assert.equal(stored?.worktreePath, first.data.worktreePath)
			assert.equal(stored?.branchName, first.data.branchName)
			assert.equal(stored?.planDirName, first.data.planDirName)
			assert.equal(stored?.status, 'active')
			assert.equal(stored?.workMode, 'manual')
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['planning_started', 'plan_prepared'],
			)

			const secondRes = await api.request(`/items/${item.id}/plan`, { method: 'POST' })
			assert.equal(secondRes.status, 200)
			const second = (await secondRes.json()) as { data: { worktreePath: string; planDirName: string } }
			assert.equal(second.data.worktreePath, first.data.worktreePath)
			assert.equal(second.data.planDirName, first.data.planDirName)
			assert.equal(planningSpawner.calls[1].existingWorktreePath, first.data.worktreePath)
			assert.equal(planningSpawner.calls[1].replaceExistingSession, true)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('server plans source-backed solve Items with provider task context', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-source-item-plans-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Stored source summary',
			projectSlug: 'helm',
			prompt: 'Stored fallback prompt.',
			source: {
				provider: provider.name,
				externalId: 'task-plan-source',
				url: 'https://example.test/tasks/task-plan-source',
			},
		})
		const sourceProvider = {
			...provider,
			getTaskContext: async (externalId: string) => {
				assert.equal(externalId, 'task-plan-source')
				return {
					title: 'Provider source title',
					description: 'Provider source description.',
					metadata: { Priority: 'P1' },
				}
			},
		}
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: sourceProvider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/plan`, { method: 'POST' })

			assert.equal(res.status, 200)
			assert.equal(planningSpawner.calls[0].canonicalContext.title, 'Provider source title')
			assert.equal(planningSpawner.calls[0].canonicalContext.description, 'Provider source description.')
			assert.deepEqual(planningSpawner.calls[0].canonicalContext.metadata, {
				Priority: 'P1',
				'Item ID': item.id,
				Kind: 'solve',
				BaseRef: 'main',
				Source: 'task-plan-source',
				'Source URL': 'https://example.test/tasks/task-plan-source',
			})
			const body = (await res.json()) as { data: { worktreePath: string; planDirName: string } }
			assert.match(
				readFileSync(new PlanWorkspace(body.data.worktreePath, body.data.planDirName).contextPath, 'utf-8'),
				/Provider source description\./,
			)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('server rejects planning for processing Items before mutating workspace identity', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-processing-plan-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Already running plan',
			projectSlug: 'helm',
			prompt: 'Do not re-plan during execution.',
		})
		commands.startItem(item.id)
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/plan`, { method: 'POST' })

			assert.equal(res.status, 400)
			const body = (await res.json()) as { error: string }
			assert.match(body.error, /Running Items cannot be planned/)
			assert.equal(planningSpawner.calls.length, 0)
			const stored = db.items.get(item.id)
			assert.equal(stored?.worktreePath, null)
			assert.equal(stored?.branchName, null)
			assert.equal(stored?.planDirName, null)
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['item_started'],
			)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('server plans Items with the per-Item selected Spawner', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-selected-spawner-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Plan with selected spawner',
			projectSlug: 'helm',
			prompt: 'Open this planning session in the selected spawner.',
			spawner: 'okena',
		})
		const defaultSpawner = new FakePlanningSpawner(worktreeRoot, 'default')
		const selectedSpawner = new FakePlanningSpawner(worktreeRoot, 'okena')
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: defaultSpawner,
			enricher: fakeEnricher as never,
			createPlanningSpawner: async (_config, name) => {
				assert.equal(name, 'okena')
				return selectedSpawner
			},
		})

		try {
			const res = await api.request(`/items/${item.id}/plan`, { method: 'POST' })

			assert.equal(res.status, 200)
			const body = (await res.json()) as { data: { spawner: string } }
			assert.equal(body.data.spawner, 'okena')
			assert.equal(defaultSpawner.calls.length, 0)
			assert.equal(selectedSpawner.calls.length, 1)
			assert.equal(db.items.get(item.id)?.spawner, 'okena')
			const event = db.items.getEvents(item.id).find(candidate => candidate.eventType === 'plan_prepared')
			assert(event)
			assert.equal(JSON.parse(event.payload ?? '{}').spawner, 'okena')
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Spawner registry discovers installed adapters and resolves the default adapter', async () => {
	const adapters = listSpawnerAdapters()
	assert.equal(adapters.find(adapter => adapter.name === 'default')?.available, true)
	assert.equal(adapters.find(adapter => adapter.name === 'okena')?.available, true)

	const defaultSpawner = await createSpawner(config, 'default')
	assert.equal(defaultSpawner.name, 'default')
})

test('Spawner registry discovers extension adapter files without a closed name enum', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-spawner-registry-'))
	const adapterDir = join(root, 'tmux')
	mkdirSync(adapterDir, { recursive: true })
	writeFileSync(
		join(adapterDir, 'spawner.mjs'),
		`
export async function createSpawner() {
\treturn {
\t\tname: 'tmux',
\t\tasync startPlanningSession(params) {
\t\t\treturn { worktreePath: '/tmp/tmux-plan', branchName: params.branchName, hint: 'tmux ready' }
\t\t},
\t}
}
`,
		'utf-8',
	)

	try {
		const registry = createSpawnerRegistry({ extensionDirUrl: pathToFileURL(root) })

		assert.equal(spawnerNameSchema.parse('tmux'), 'tmux')
		assert.deepEqual(
			registry.listAdapters().filter(adapter => adapter.name === 'tmux'),
			[{ name: 'tmux', available: true }],
		)

		const selected = await registry.create(config, 'tmux')
		assert.equal(selected.name, 'tmux')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('Spawner registry uses config spawner name as the default planning surface', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-spawner-default-'))
	const adapterDir = join(root, 'tmux')
	mkdirSync(adapterDir, { recursive: true })
	writeFileSync(
		join(adapterDir, 'spawner.mjs'),
		`
export function createSpawner() {
\treturn {
\t\tname: 'tmux',
\t\tasync startPlanningSession(params) {
\t\t\treturn { worktreePath: '/tmp/tmux-plan', branchName: params.branchName, hint: 'tmux ready' }
\t\t},
\t}
}
`,
		'utf-8',
	)

	try {
		const registry = createSpawnerRegistry({ extensionDirUrl: pathToFileURL(root) })
		const parsed = configSchema.parse({ ...config, spawner: { name: 'tmux' } })
		const selected = await registry.create(parsed)
		const document = buildConfigDocument(parsed, parsed)

		assert.equal(selected.name, 'tmux')
		assert.equal(document.dashboard.spawner.name, 'tmux')
		assert.ok(configEditPaths(document).includes('spawner.name'))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('server planning route accepts loop Items through the Spawner seam', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-loop-item-plans-'))
		const loop = db.items.create({
			kind: 'loop',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Plan loop run',
			source: null,
			baseRef: 'main',
			payload: { kind: 'loop', prdPath: 'docs/plans/afk-rework/prd.md' },
		})
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})

		try {
			const loopRes = await api.request(`/items/${loop.id}/plan`, { method: 'POST' })
			assert.equal(loopRes.status, 200)
			const loopBody = (await loopRes.json()) as { data: { planDirName: string } }
			assert.equal(
				planningSpawner.calls[0].canonicalContext.description,
				'Run almanac loop for PRD: docs/plans/afk-rework/prd.md',
			)
			assert.equal(db.items.get(loop.id)?.planDirName, loopBody.data.planDirName)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Dashboard Contract includes optional source, branch, and PR links', async () => {
	await withTempDb(db => {
		const item = db.items.create({
			kind: 'solve',
			status: 'review',
			projectSlug: 'helm',
			title: 'Review linked Item',
			source: {
				provider: 'contember',
				externalId: 'task-123',
				url: 'https://example.test/tasks/task-123',
			},
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Ship linked Item.' },
		})

		const contract = toDashboardItem({
			...item,
			branchName: 'helm/item-contract',
			prUrl: 'https://github.com/neumie/helm/pull/123',
		})

		assert.deepEqual(contract.card, {
			state: 'review',
			statusLabel: 'Review',
			statusTone: 'amber',
			pulse: false,
		})
		assert.deepEqual(contract.links, {
			source: { label: 'task-123', url: 'https://example.test/tasks/task-123' },
			branch: { label: 'helm/item-contract', url: 'https://github.com/neumie/helm/pull/123' },
			pr: { label: 'PR #123', url: 'https://github.com/neumie/helm/pull/123' },
		})
		assert.deepEqual(
			contract.allowedActions.map(a => a.id),
			['retry'],
		)
	})
})

test('Dashboard Contract exposes persisted Item plan identity', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createLoopItem({
			title: 'Resume planned Item',
			projectSlug: 'helm',
			prdPath: 'docs/plans/afk-rework/prd.md',
		})
		const planned = recordPreparedPlan(commands, item.id, {
			worktreePath: '/tmp/helm-planned-item',
			branchName: 'helm/item/resume-planned',
			planDirName: 'resume-planned-item',
			spawner: 'default',
		})

		const contract = toDashboardItem(planned)

		assert.deepEqual(contract.plan, {
			worktreePath: '/tmp/helm-planned-item',
			branchName: 'helm/item/resume-planned',
			planDirName: 'resume-planned-item',
			readmePath: new PlanWorkspace('/tmp/helm-planned-item', 'resume-planned-item').readmePath,
		})
	})
})

test('Dashboard Contract groups sibling Items together without changing lifecycle actions', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const siblings = commands.createSolveItems({
			title: 'Grouped dashboard Item',
			projectSlug: 'helm',
			prompt: 'Render siblings together.',
			parallelism: 2,
		})
		const standalone = commands.createSolveItem({
			title: 'Standalone dashboard Item',
			projectSlug: 'helm',
			prompt: 'Render outside the group.',
		})
		commands.startItem(siblings[0].id)
		commands.failItem(siblings[0].id, 'attempt failed', 'solve')
		const first = db.items.get(siblings[0].id)
		const second = db.items.get(siblings[1].id)
		assert.ok(first)
		assert.ok(second)

		const contracts = toDashboardItems([first, standalone, second])

		assert.deepEqual(
			contracts.map(item => item.id),
			[first.id, second.id, standalone.id],
		)
		assert.deepEqual(contracts[0].group, {
			id: first.groupId,
			label: 'Group 1/2',
			position: 1,
			size: 2,
			siblingIds: [first.id, second.id],
		})
		assert.deepEqual(contracts[1].group, {
			id: first.groupId,
			label: 'Group 2/2',
			position: 2,
			size: 2,
			siblingIds: [first.id, second.id],
		})
		assert.equal(contracts[2].group, null)
		assert.deepEqual(
			// failed solve Item: retry (re-run) + reopen (manual false-failure override)
			contracts[0].allowedActions.map(action => action.id),
			['retry', 'reopen'],
		)
		assert.deepEqual(
			contracts[1].allowedActions.map(action => action.id),
			['start', 'cancel'],
		)
	})
})

test('runOutcome records the run guess separate from lifecycle status', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)

		const ok = commands.createSolveItem({ title: 'ok run', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(ok.id)
		const completed = commands.completeSolveItem(ok.id, {
			worktreePath: '/tmp/wt',
			branchName: 'helm/item/ok',
			planDirName: '2026-06-26-ok',
			resultSummary: 'done',
		})
		assert.equal(completed.status, 'review')
		assert.equal(completed.runOutcome, 'ok')

		const errored = commands.createSolveItem({ title: 'errored run', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(errored.id)
		const failed = commands.failItem(errored.id, 'agent blew up', 'solve')
		assert.equal(failed.status, 'failed')
		assert.equal(failed.runOutcome, 'errored')

		const noResult = commands.createSolveItem({ title: 'no result run', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(noResult.id)
		const failedNoResult = commands.failItem(noResult.id, 'No solver-result.json at docs/...', 'solve')
		assert.equal(failedNoResult.runOutcome, 'no_result')
	})
})

test('reconcileFailedSolve lands an errored run with shippable work in review, not failed', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'shipped but no result', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(item.id)
		commands.recordExecutionWorkspaceIdentity(item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'helm/item/x',
			planDirName: '2026-06-26-x',
		})

		const reconciled = commands.reconcileFailedSolve(item.id, {
			message: 'No solver-result.json at docs/...',
			phase: 'solve',
			prUrl: 'https://github.com/neumie/helm/pull/9',
		})
		assert.equal(reconciled.status, 'review')
		assert.equal(reconciled.runOutcome, 'no_result')
		assert.equal(reconciled.prUrl, 'https://github.com/neumie/helm/pull/9')
		// error context is kept so the dashboard can flag "run was messy — verify"
		assert.equal(reconciled.errorMessage, 'No solver-result.json at docs/...')

		// only processing solve Items can be reconciled
		assert.throws(() => commands.reconcileFailedSolve(item.id, { message: 'x', phase: 'solve' }))
	})
})

test('reopenItem is the manual false-failure override (failed solve → review)', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'actually fine', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(item.id)
		commands.failItem(item.id, 'looked failed', 'solve')

		const reopened = commands.reopenItem(item.id)
		assert.equal(reopened.status, 'review')
		assert.equal(reopened.errorMessage, null)
		// failed solve Items advertise both retry and reopen; review does not
		assert.deepEqual(
			toDashboardItem(db.items.get(item.id) ?? reopened).allowedActions.map(a => a.id),
			['retry'],
		)

		// reopen is only valid from failed, and only for solve Items
		assert.throws(() => commands.reopenItem(item.id))
		const loop = commands.createLoopItem({ title: 'loop', projectSlug: 'helm', prdPath: 'docs/p.md' })
		commands.startItem(loop.id)
		commands.failItem(loop.id, 'loop failed', 'loop')
		assert.throws(() => commands.reopenItem(loop.id))
		assert.deepEqual(
			toDashboardItem(db.items.get(loop.id) ?? loop).allowedActions.map(a => a.id),
			['retry'],
		)
	})
})

test('parsePrUrl extracts owner/repo from a GitHub PR URL', () => {
	assert.deepEqual(parsePrUrl('https://github.com/neumie/helm/pull/123'), { owner: 'neumie', repo: 'helm' })
	assert.equal(parsePrUrl('https://example.com/not/a/pr'), null)
})

test('httpUrlOrNull rejects non-http(s) deploy URLs (XSS guard)', () => {
	assert.equal(httpUrlOrNull('https://staging.example.com'), 'https://staging.example.com')
	assert.equal(httpUrlOrNull('http://localhost:3000'), 'http://localhost:3000')
	// biome-ignore lint/suspicious/noExplicitAny: testing a hostile URL value
	assert.equal(httpUrlOrNull('javascript:alert(1)' as any), null)
	assert.equal(httpUrlOrNull('data:text/html,<script>x</script>'), null)
	assert.equal(httpUrlOrNull(null), null)
	assert.equal(httpUrlOrNull('not a url'), null)
})

test('listDeployWatchable returns shipped solve Items, excludes unshipped', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const shipped = commands.createSolveItem({ title: 'shipped', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(shipped.id)
		commands.completeSolveItem(shipped.id, {
			worktreePath: '/tmp/a',
			branchName: 'b',
			planDirName: 'p',
			resultSummary: 's',
		})
		commands.recordDispatchPr(shipped.id, { prUrl: 'https://github.com/neumie/helm/pull/1' })
		const queuedNoPr = commands.createSolveItem({ title: 'ready', projectSlug: 'helm', prompt: 'x' })

		const ids = db.items.listDeployWatchable().map(i => i.id)
		assert.ok(ids.includes(shipped.id))
		assert.ok(!ids.includes(queuedNoPr.id))
	})
})

test('recordDeployState persists the ladder and emits transition events exactly once', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'shipped', projectSlug: 'helm', prompt: 'do it' })
		commands.startItem(item.id)
		commands.completeSolveItem(item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'helm/item/x',
			planDirName: '2026-06-26-x',
			resultSummary: 'done',
		})
		commands.recordDispatchPr(item.id, { prUrl: 'https://github.com/neumie/helm/pull/9' })

		// first observation: merged, staging success, production in-progress
		const s1 = commands.recordDeployState(item.id, {
			merged: true,
			mergedAt: '2026-06-26T10:00:00Z',
			mergeSha: 'abc',
			deployments: [
				{ environment: 'staging', state: 'success', url: 'https://staging', updatedAt: null },
				{ environment: 'production', state: 'in_progress', url: null, updatedAt: null },
			],
			checkedAt: '2026-06-26T10:01:00Z',
		})
		assert.equal(s1.deployState?.merged, true)
		assert.equal(db.items.countEvents(item.id, 'deploy_merged'), 1)
		assert.equal(db.items.countEvents(item.id, 'deploy_succeeded'), 1) // staging only

		// production now succeeds → one more deploy_succeeded, merged event NOT re-fired
		commands.recordDeployState(item.id, {
			merged: true,
			mergedAt: '2026-06-26T10:00:00Z',
			mergeSha: 'abc',
			deployments: [
				{ environment: 'staging', state: 'success', url: 'https://staging', updatedAt: null },
				{ environment: 'production', state: 'success', url: 'https://prod', updatedAt: null },
			],
			checkedAt: '2026-06-26T10:05:00Z',
		})
		assert.equal(db.items.countEvents(item.id, 'deploy_merged'), 1)
		assert.equal(db.items.countEvents(item.id, 'deploy_succeeded'), 2)

		const row = db.items.get(item.id)
		assert.ok(row)
		assert.equal(toDashboardItem(row).deployState?.deployments.length, 2)

		// idempotent: identical state again writes nothing new
		const before = db.items.getEvents(item.id).length
		commands.recordDeployState(item.id, {
			merged: true,
			mergedAt: '2026-06-26T10:00:00Z',
			mergeSha: 'abc',
			deployments: [
				{ environment: 'staging', state: 'success', url: 'https://staging', updatedAt: null },
				{ environment: 'production', state: 'success', url: 'https://prod', updatedAt: null },
			],
			checkedAt: '2026-06-26T10:09:00Z',
		})
		assert.equal(db.items.getEvents(item.id).length, before)
	})
})

test('markItemMerged moves a review solve Item to completed and is idempotent', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'shipped', projectSlug: 'helm', prompt: 'p' })
		commands.startItem(item.id)
		commands.completeSolveItem(item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'b',
			planDirName: 'p',
			resultSummary: 's',
		})
		assert.equal(db.items.get(item.id)?.status, 'review')

		const merged = commands.markItemMerged(item.id)
		assert.equal(merged.status, 'done')
		assert.equal(db.items.countEvents(item.id, 'item_merged'), 1)

		// idempotent: not in review anymore → no-op, no duplicate event
		const again = commands.markItemMerged(item.id)
		assert.equal(again.status, 'done')
		assert.equal(db.items.countEvents(item.id, 'item_merged'), 1)
	})
})

test('setItemStatus is a guarded manual override', () => {
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 't', projectSlug: 'helm', prompt: 'p' }) // queued
		assert.equal(item.workMode, null)

		const active = commands.setItemStatus(item.id, 'active')
		assert.equal(active.status, 'active')
		assert.equal(active.workMode, 'manual')
		assert.ok(active.startedAt)
		assert.deepEqual(toDashboardItem(active).allowedActions, [])

		const done = commands.setItemStatus(item.id, 'done')
		assert.equal(done.status, 'done')
		assert.equal(done.workMode, 'manual')
		assert.ok(done.completedAt)

		const inbox = db.items.create({
			kind: 'solve',
			status: 'inbox',
			projectSlug: 'helm',
			title: 'Already completed',
			source: { provider: 'test', externalId: 'done-elsewhere' },
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'No work required.' },
		})
		assert.equal(commands.setItemStatus(inbox.id, 'done').status, 'done')

		const requeued = commands.setItemStatus(item.id, 'ready')
		assert.equal(requeued.status, 'ready')
		assert.equal(requeued.workMode, null)
		assert.equal(requeued.startedAt, null)
		assert.ok(requeued.queuedAt)
		assert.equal(requeued.completedAt, null)
		assert.equal(db.items.countEvents(item.id, 'item_status_set'), 3)

		// cannot fake `processing`
		assert.throws(() => commands.setItemStatus(item.id, 'running'))

		// cannot override a running Item — cancel it first
		const running = commands.startItem(item.id)
		assert.equal(running.workMode, 'agent')
		assert.throws(() => commands.setItemStatus(item.id, 'done'))
	})
})

test('server single Item reads include sibling group dashboard metadata', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const siblings = commands.createSolveItems({
			title: 'Grouped detail Item',
			projectSlug: 'helm',
			prompt: 'Keep group metadata on detail reads.',
			parallelism: 2,
		})
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request(`/items/${siblings[1].id}`)

		assert.equal(res.status, 200)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.deepEqual(body.data.group, {
			id: siblings[0].groupId,
			label: 'Group 2/2',
			position: 2,
			size: 2,
			siblingIds: siblings.map(item => item.id),
		})
	})
})

test('server can find an Item dashboard contract by Source external id', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		db.items.create({
			kind: 'solve',
			status: 'ready',
			projectSlug: 'helm',
			title: 'Source-backed Item',
			source: {
				provider: 'contember',
				externalId: 'task-456',
				url: 'https://example.test/tasks/task-456',
			},
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Render in extension.' },
		})

		const res = await api.request('/items/by-source/task-456')

		assert.equal(res.status, 200)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> | null }
		assert.equal(body.data?.title, 'Source-backed Item')
		assert.deepEqual(body.data?.links.source, {
			label: 'task-456',
			url: 'https://example.test/tasks/task-456',
		})
	})
})

test('poller ingests provider tasks as source-backed Inbox Items', async () => {
	await withTempDb(async db => {
		const sourceConfig = {
			...config,
			provider: {
				...config.provider,
				taskBaseUrl: 'https://example.test/tasks/',
			},
		}
		const sourceProvider = {
			...provider,
			name: 'contember',
			pollNewTasks: async () => [
				{
					externalId: 'task-789',
					title: 'Review source task',
					createdAt: '2026-06-19T12:00:00.000Z',
				},
			],
		}
		const sourcePoller = new Poller(sourceConfig, db, sourceProvider)

		await sourcePoller.pollOnce()

		const item = db.items.findBySourceExternalId('task-789')
		assert.equal(item?.status, 'inbox')
		assert.deepEqual(item?.source, {
			provider: 'contember',
			externalId: 'task-789',
			url: 'https://example.test/tasks/task-789',
		})
		assert.equal(item?.queuedAt, null)
		assert.equal(item?.baseRef, 'main')
		assert.deepEqual(item ? toDashboardItem(item).allowedActions.map(a => a.id) : [], ['approve', 'reject'])
	})
})

test('server creates source-backed Inbox Items from external ids', async () => {
	await withTempDb(async db => {
		const sourceConfig = {
			...config,
			provider: {
				...config.provider,
				taskBaseUrl: 'https://example.test/tasks/',
			},
		}
		const sourceProvider = {
			...provider,
			name: 'contember',
			resolveTaskSummary: async (externalId: string) =>
				externalId === 'task-extension-create'
					? {
							projectSlug: 'helm',
							title: 'Extension-created source Item',
						}
					: null,
		}
		const enqueued: string[] = []
		const sourceEnricher = {
			enqueue(items: Array<{ id: string }>) {
				enqueued.push(...items.map(item => item.id))
			},
		}
		const api = apiRoutes({
			config: sourceConfig,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: sourceProvider,
			spawner: spawner as never,
			enricher: sourceEnricher as never,
		})

		const res = await api.request('/items/source', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ externalId: 'task-extension-create' }),
		})

		assert.equal(res.status, 201)
		const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(body.data.kind, 'solve')
		assert.equal(body.data.status, 'inbox')
		assert.equal(body.data.title, 'Extension-created source Item')
		assert.deepEqual(body.data.source, {
			provider: 'contember',
			externalId: 'task-extension-create',
			url: 'https://example.test/tasks/task-extension-create',
		})
		assert.deepEqual(
			body.data.allowedActions.map(action => action.id),
			['approve', 'reject'],
		)
		assert.equal(db.items.findBySourceExternalId('task-extension-create')?.id, body.data.id)
		assert.deepEqual(enqueued, [body.data.id])

		const duplicate = await api.request('/items/source', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ externalId: 'task-extension-create' }),
		})
		assert.equal(duplicate.status, 200)
		assert.deepEqual(enqueued, [body.data.id])
	})
})

test('server rejects solverAgent on source Item creation', async () => {
	await withTempDb(async db => {
		const sourceProvider = {
			...provider,
			name: 'contember',
			resolveTaskSummary: async (externalId: string) =>
				externalId === 'task-source-agent'
					? {
							projectSlug: 'helm',
							title: 'Source Item with stale agent field',
						}
					: null,
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: sourceProvider,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const res = await api.request('/items/source', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ externalId: 'task-source-agent', solverAgent: 'codex' }),
		})

		assert.equal(res.status, 400)
		const body = (await res.json()) as { error: string }
		assert.match(body.error, /solverAgent is only accepted by planning and Item action routes/)
		assert.equal(db.items.findBySourceExternalId('task-source-agent'), null)
	})
})

test('daemon answers a provider outage on source creation with a definite 502, readable cross-origin', async () => {
	await withTempDb(async db => {
		const enqueued: string[] = []
		const outageProvider = {
			...provider,
			name: 'contember',
			resolveTaskSummary: async () => {
				throw new ProviderUnavailableError('Contember (clientcare)', 'timeout', {
					cause: new TypeError('fetch failed'),
				})
			},
		}
		const app = createApp(
			config,
			'helm.config.json',
			db,
			queue as never,
			poller as never,
			outageProvider,
			spawner as never,
			{ enqueue: (items: Array<{ id: string }>) => enqueued.push(...items.map(item => item.id)) } as never,
		)

		const res = await app.request('/api/items/source', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://abcdefghijklmnop' },
			body: JSON.stringify({ externalId: 'task-provider-outage' }),
		})

		assert.equal(res.status, 502)
		assert.equal(res.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop')
		assert.deepEqual(await res.json(), {
			error: 'Contember (clientcare) did not respond in time (timed out). Nothing was created; try again.',
			code: 'provider_unavailable',
			created: false,
		})
		assert.equal(db.items.findBySourceExternalId('task-provider-outage'), null)
		assert.deepEqual(enqueued, [])
	})
})

test('source lookup failures that are not outages still answer a definite, generic 502', async t => {
	await withTempDb(async db => {
		const logged: unknown[] = []
		t.mock.method(console, 'error', (...args: unknown[]) => logged.push(...args))
		const brokenProvider = {
			...provider,
			name: 'contember',
			resolveTaskSummary: async () => {
				throw new Error('GraphQL request failed (401): token=secret-value at /private/path')
			},
		}
		const app = createApp(
			config,
			'helm.config.json',
			db,
			queue as never,
			poller as never,
			brokenProvider,
			spawner as never,
			fakeEnricher as never,
		)

		const res = await app.request('/api/items/source', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: 'https://clientcare.eu.contember.cloud' },
			body: JSON.stringify({ externalId: 'task-lookup-error' }),
		})

		assert.equal(res.status, 502)
		assert.equal(res.headers.get('access-control-allow-origin'), 'https://clientcare.eu.contember.cloud')
		const text = await res.text()
		assert.doesNotMatch(text, /secret-value|private\/path/)
		assert.deepEqual(JSON.parse(text), {
			error:
				'Could not look up task task-lookup-error in contember; see the daemon log for details. Nothing was created.',
			code: 'provider_error',
			created: false,
		})
		assert.equal(db.items.findBySourceExternalId('task-lookup-error'), null)
	})
})

test('source creation marks every pre-creation rejection as created: false', async () => {
	await withTempDb(async db => {
		const sourceProvider = {
			...provider,
			name: 'contember',
			resolveTaskSummary: async (externalId: string) =>
				externalId === 'task-unconfigured' ? { projectSlug: 'not-configured', title: 'Unconfigured project' } : null,
		}
		const app = createApp(
			config,
			'helm.config.json',
			db,
			queue as never,
			poller as never,
			sourceProvider,
			spawner as never,
			fakeEnricher as never,
		)
		const post = (body: unknown) =>
			app.request('/api/items/source', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})

		const invalid = await post({ externalId: '' })
		assert.equal(invalid.status, 400)
		assert.deepEqual(await invalid.json(), { error: 'Missing or invalid externalId', created: false })

		const missing = await post({ externalId: 'task-missing' })
		assert.equal(missing.status, 404)
		assert.deepEqual(await missing.json(), { error: 'Task task-missing not found in contember', created: false })

		const unconfigured = await post({ externalId: 'task-unconfigured' })
		assert.equal(unconfigured.status, 400)
		assert.deepEqual(await unconfigured.json(), {
			error: "Project 'not-configured' is not configured in helm.config.json",
			created: false,
		})
		assert.equal(db.items.findBySourceExternalId('task-unconfigured'), null)
	})
})

test('daemon turns an unexpected route error into a generic JSON 500 that keeps CORS headers', async t => {
	await withTempDb(async db => {
		const consoleError = t.mock.method(console, 'error', () => undefined)
		const brokenQueue = {
			...queue,
			getStatus: () => {
				throw new Error('queue exploded: token=secret-value at /private/path')
			},
		}
		const app = createApp(
			config,
			'helm.config.json',
			db,
			brokenQueue as never,
			poller as never,
			provider,
			spawner as never,
			fakeEnricher as never,
		)

		const res = await app.request('/api/status', {
			headers: { Origin: 'https://clientcare.eu.contember.cloud' },
		})

		assert.equal(res.status, 500)
		assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
		assert.equal(res.headers.get('access-control-allow-origin'), 'https://clientcare.eu.contember.cloud')
		const text = await res.text()
		assert.doesNotMatch(text, /secret-value|private\/path/)
		// No `created: false`: an unexpected failure is not a definite no-op.
		assert.deepEqual(JSON.parse(text), { error: 'Helm daemon internal error; see the daemon log for details.' })
		assert.ok(consoleError.mock.callCount() > 0, 'the full error is still logged to stderr')

		const tooLarge = await app.request('/api/items/ingest', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Content-Length': String(64 * 1024 * 1024) },
			body: '{}',
		})
		assert.equal(tooLarge.status, 413)
		assert.deepEqual(await tooLarge.json(), { error: 'Payload Too Large' })
	})
})

test('Drainer auto-retries a solve Item whose source context hit a provider outage', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-provider-outage-'))
		const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
		const commands = new ItemCommands(db.items, singleSolveConfig)
		const item = commands.createSolveItem({
			title: 'Source outage solve',
			projectSlug: 'helm',
			prompt: 'Load the source task context.',
			source: { provider: 'fake', externalId: 'task-context-outage' },
		})
		db.items.update(item.id, { status: 'ready', queuedAt: '2026-06-19T12:00:01.000Z', workMode: 'agent' })
		const outageProvider = {
			...provider,
			getTaskContext: async () => {
				throw new ProviderUnavailableError('Contember (clientcare)', 'timeout', {
					cause: new TypeError('fetch failed'),
				})
			},
		}
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(singleSolveConfig, db, outageProvider, solver)

		try {
			drainer.start()
			drainer.resume()
			await waitFor(() => db.items.get(item.id)?.status === 'failed', 'outage solve Item did not fail')

			const failed = db.items.get(item.id)
			assert.equal(failed?.errorPhase, 'poll')
			assert.equal(failed?.errorMessage, 'Contember (clientcare) did not respond in time (timed out).')
			assert.equal(solver.calls.length, 0, 'no agent session starts on a failed context read')
			await waitFor(
				() => (drainer as unknown as { retryTimers: Map<string, unknown> }).retryTimers.has(item.id),
				'provider outage was not scheduled for auto-retry',
			)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer auto-retry starts a transiently failed Item while the queue is paused', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-paused-retry-'))
		const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
		const commands = new ItemCommands(db.items, singleSolveConfig)
		const item = commands.createSolveItem({
			title: 'Paused retry solve',
			projectSlug: 'helm',
			prompt: 'Load the source task context.',
			source: { provider: 'fake', externalId: 'task-context-flaky' },
		})
		let reads = 0
		const flakyProvider = {
			...provider,
			getTaskContext: async () => {
				reads++
				if (reads === 1) {
					throw new ProviderUnavailableError('Contember (clientcare)', 'timeout', {
						cause: new TypeError('fetch failed'),
					})
				}
				return { title: 'Paused retry solve', description: 'Context is back.' }
			},
		}
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(singleSolveConfig, db, flakyProvider, solver)
		;(drainer as unknown as { retryBackoffMs: number }).retryBackoffMs = 20

		try {
			drainer.start()
			assert.equal(drainer.isPaused(), true, 'a fresh database keeps the queue paused')
			assert.equal(drainer.processOneItem(item.id), true, 'Start agent admits the Item')
			await waitFor(() => solver.calls.length === 1, 'the paused auto-retry never started the Item again')
			await waitFor(() => db.items.get(item.id)?.status === 'review', 'the retried run did not finish')
			assert.equal(db.items.countEvents(item.id, 'item_started'), 2)
			assert.equal(db.items.countEvents(item.id, 'item_retried'), 1)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer auto-retry of a queue-pulled run re-queues it and Pause holds it', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-queued-retry-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Queue-pulled retry',
			projectSlug: 'helm',
			prompt: 'Load the source task context.',
			source: { provider: 'fake', externalId: 'task-context-flaky' },
		})
		const flakyProvider = {
			...provider,
			getTaskContext: async () => {
				throw new ProviderUnavailableError('Contember (clientcare)', 'timeout', {
					cause: new TypeError('fetch failed'),
				})
			},
		}
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(config, db, flakyProvider, solver)
		;(drainer as unknown as { retryBackoffMs: number }).retryBackoffMs = 250

		try {
			drainer.start()
			commands.approveItem(item.id) // Source Items start in Inbox; approve queues them.
			db.items.update(item.id, { workMode: 'agent' })
			drainer.resume()
			await waitFor(() => db.items.get(item.id)?.status === 'failed', 'the queue-pulled run did not fail')
			drainer.pause()
			await waitFor(() => db.items.countEvents(item.id, 'item_retried') === 1, 'no retry was scheduled')
			await sleep(300)
			assert.equal(db.items.get(item.id)?.status, 'ready', 'the retry waits in the paused Queue')
			assert.equal(db.items.countEvents(item.id, 'item_started'), 1)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Drainer auto-retry keeps the Item failed until a lane slot is free', async () => {
	await withTempDb(async db => {
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-drainer-full-retry-'))
		const singleSolveConfig = { ...config, solver: { ...config.solver, concurrency: 1 } }
		const commands = new ItemCommands(db.items, singleSolveConfig)
		const item = commands.createSolveItem({ title: 'Full lane retry', projectSlug: 'helm', prompt: 'Retry later.' })
		const solver = new FakeSolveSolver(worktreeRoot)
		const drainer = new Drainer(singleSolveConfig, db, provider, solver)
		;(drainer as unknown as { retryBackoffMs: number }).retryBackoffMs = 20

		try {
			drainer.start()
			commands.startItem(item.id)
			commands.failItem(
				item.id,
				'Project knowledge unavailable: Knowledge provider request timed out',
				'knowledge_retryable',
			)
			assert.equal(drainer.reserveExternalSolve('scheduled-run'), true)
			// As if Start agent had admitted the failed run (the paused queue never pulls it).
			const internals = drainer as unknown as {
				directStarts: Set<string>
				maybeScheduleRetry(id: string, db: DB): void
			}
			internals.directStarts.add(item.id)
			internals.maybeScheduleRetry(item.id, db)
			await sleep(80)
			assert.equal(db.items.get(item.id)?.status, 'failed', 'no slot: the Item stays failed, not queued')
			assert.equal(db.items.countEvents(item.id, 'item_retried'), 0)
			assert.equal(solver.calls.length, 0)
			drainer.releaseExternalSolve('scheduled-run')
			await waitFor(() => db.items.get(item.id)?.status === 'review', 'the retry did not start once a slot freed')
			assert.equal(db.items.countEvents(item.id, 'item_retried'), 1)
			assert.equal(solver.calls.length, 1)
		} finally {
			drainer.stop()
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('ItemCommands approve and reject Inbox Items with lifecycle events', async () => {
	await withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const source = {
			provider: 'contember',
			externalId: 'task-approve',
			url: 'https://example.test/tasks/task-approve',
		}
		const toApprove = commands.createSolveItem({
			title: 'Approve source Item',
			projectSlug: 'helm',
			prompt: 'Approve this source Item.',
			source,
		})
		const toReject = commands.createSolveItem({
			title: 'Reject source Item',
			projectSlug: 'helm',
			prompt: 'Reject this source Item.',
			source: { ...source, externalId: 'task-reject', url: 'https://example.test/tasks/task-reject' },
		})

		const approved = commands.approveItem(toApprove.id)
		const rejected = commands.rejectItem(toReject.id)

		assert.equal(approved.status, 'ready')
		assert.notEqual(approved.queuedAt, null)
		assert.deepEqual(
			toDashboardItem(approved).allowedActions.map(a => a.id),
			['start', 'cancel'],
		)
		assert.deepEqual(
			db.items.getEvents(approved.id).map(event => event.eventType),
			['item_approved'],
		)
		assert.equal(rejected.status, 'cancelled')
		assert.notEqual(rejected.completedAt, null)
		assert.deepEqual(
			toDashboardItem(rejected).allowedActions.map(a => a.id),
			['retry'],
		)
		assert.deepEqual(
			db.items.getEvents(rejected.id).map(event => event.eventType),
			['item_rejected'],
		)
	})
})

test('server approves and rejects Items through dashboard contract routes', async () => {
	await withTempDb(async db => {
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const approveTarget = db.items.create({
			kind: 'solve',
			status: 'inbox',
			projectSlug: 'helm',
			title: 'Approve via API',
			source: {
				provider: 'contember',
				externalId: 'task-api-approve',
				url: 'https://example.test/tasks/task-api-approve',
			},
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Approve via API.' },
		})
		const rejectTarget = db.items.create({
			kind: 'solve',
			status: 'inbox',
			projectSlug: 'helm',
			title: 'Reject via API',
			source: {
				provider: 'contember',
				externalId: 'task-api-reject',
				url: 'https://example.test/tasks/task-api-reject',
			},
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Reject via API.' },
		})

		const approveRes = await api.request(`/items/${approveTarget.id}/approve`, { method: 'POST' })
		const rejectRes = await api.request(`/items/${rejectTarget.id}/reject`, { method: 'POST' })

		assert.equal(approveRes.status, 200)
		assert.equal(rejectRes.status, 200)
		const approved = (await approveRes.json()) as { data: ReturnType<typeof toDashboardItem> }
		const rejected = (await rejectRes.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(approved.data.status, 'ready')
		assert.deepEqual(
			approved.data.allowedActions.map(a => a.id),
			['start', 'cancel'],
		)
		assert.equal(rejected.data.status, 'cancelled')
		assert.deepEqual(
			rejected.data.allowedActions.map(a => a.id),
			['retry'],
		)
	})
})

test('server start and cancel Item action routes return dashboard contract', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const startTarget = commands.createSolveItem({
			title: 'Start via API',
			projectSlug: 'helm',
			prompt: 'Start this Item.',
		})
		const cancelTarget = commands.createSolveItem({
			title: 'Cancel via API',
			projectSlug: 'helm',
			prompt: 'Cancel this Item.',
		})
		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
			cancelItem: (id: string) => {
				commands.cancelQueuedItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		const startRes = await api.request(`/items/${startTarget.id}/start`, { method: 'POST' })
		const cancelRes = await api.request(`/items/${cancelTarget.id}/cancel`, { method: 'POST' })

		assert.equal(startRes.status, 200)
		assert.equal(cancelRes.status, 200)
		const started = (await startRes.json()) as { data: ReturnType<typeof toDashboardItem> }
		const cancelled = (await cancelRes.json()) as { data: ReturnType<typeof toDashboardItem> }
		assert.equal(started.data.id, startTarget.id)
		assert.equal(started.data.status, 'running')
		assert.deepEqual(
			started.data.allowedActions.map(a => a.id),
			['cancel'],
		)
		assert.equal(cancelled.data.id, cancelTarget.id)
		assert.equal(cancelled.data.status, 'cancelled')
		assert.deepEqual(
			cancelled.data.allowedActions.map(a => a.id),
			['retry'],
		)
	})
})

test('server starts a planned solve as a loop using its existing plan artifact', async () => {
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-api-planned-loop-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'Planned loop', projectSlug: 'helm', prompt: 'Implement it.' })
		const planDirName = '2026-07-15-planned-loop'
		const workspace = new PlanWorkspace(worktreePath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Plan', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/planned-loop',
			planDirName,
			spawner: 'default',
		})
		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				const current = commands.getItem(id)
				assert(current?.payload.kind === 'solve')
				assert.equal(current.payload.execution?.mode, 'loop')
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'loop' }),
			})
			assert.equal(res.status, 200)
			const body = (await res.json()) as { data: ReturnType<typeof toDashboardItem> }
			assert.equal(body.data.status, 'running')
			assert.equal(body.data.executionMode, 'loop')
			const payload = solvePayload(db, item.id)
			assert.equal(payload.execution?.mode, 'loop')
			if (payload.execution?.mode !== 'loop') throw new Error('Expected loop execution payload')
			assert.equal(payload.execution.prdPath, `${workspace.rel.dir}/spec.md`)
			assert.equal(payload.execution.options?.mode, 'afk')
			assert.equal(payload.execution.options?.iterations, 10)
			assert.equal(payload.execution.options?.provider, config.solver.agent)
			assert.equal(payload.execution.options?.model, config.solver.model)
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('server starts a planned loop in Main when planning was prepared there', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-api-loop-main-'))
		const mainConfig: HelmConfig = {
			...config,
			projects: [{ ...config.projects[0], repoPath }],
			solver: { ...config.solver, workspace: 'main' },
		}
		const commands = new ItemCommands(db.items, mainConfig)
		const item = commands.createSolveItem({ title: 'Main planned loop', projectSlug: 'helm', prompt: 'Implement it.' })
		const planDirName = '2026-07-15-main-planned-loop'
		const workspace = new PlanWorkspace(repoPath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Main plan', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath: repoPath,
			branchName: null,
			planDirName,
			spawner: 'default',
		})
		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config: mainConfig,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'loop', solverWorkspace: 'main' }),
			})
			assert.equal(res.status, 200)
			const payload = solvePayload(db, item.id)
			assert.equal(payload.solverWorkspace, 'main')
			assert.equal(payload.execution?.mode, 'loop')
			if (payload.execution?.mode !== 'loop') throw new Error('Expected loop execution payload')
			assert.equal(payload.execution.prdPath, `${workspace.rel.dir}/spec.md`)
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
		}
	})
})

test('planned loop requires re-planning before switching a Worktree plan to Main', async () => {
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-api-loop-main-replan-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Switch loop to Main',
			projectSlug: 'helm',
			prompt: 'Implement it.',
		})
		const planDirName = '2026-07-15-loop-main-replan'
		const workspace = new PlanWorkspace(worktreePath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Plan', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/loop-main-replan',
			planDirName,
			spawner: 'default',
		})
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'loop', solverWorkspace: 'main' }),
			})
			assert.equal(res.status, 400)
			assert.match(((await res.json()) as { error: string }).error, /Re-plan with Workspace set to Main/)
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('planned loop uses the detected queue size and per-Item agent/model overrides', async () => {
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-api-planned-afk-loop-'))
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'Planned AFK loop', projectSlug: 'helm', prompt: 'Implement it.' })
		const planDirName = '2026-07-15-planned-afk-loop'
		const workspace = new PlanWorkspace(worktreePath, planDirName)
		workspace.ensureDir()
		writeFileSync(join(workspace.dir, 'spec.md'), '# Plan', 'utf-8')
		recordPreparedPlan(commands, item.id, {
			worktreePath,
			branchName: 'helm/item/planned-afk-loop',
			planDirName,
			spawner: 'default',
		})
		commands.recordPlanStatus(item.id, {
			stage: 'tickets_ready',
			specName: 'spec.md',
			localTickets: { total: 0, open: 0, readyForAgent: 0, readyForHuman: 0 },
			githubTickets: { total: 6, open: 6, readyForAgent: 5, readyForHuman: 1 },
			githubAvailable: true,
			checkedAt: new Date().toISOString(),
		})
		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					executionMode: 'loop',
					solverAgent: 'codex',
					solverModel: 'gpt-5.5',
					solverEffort: 'xhigh',
				}),
			})
			assert.equal(res.status, 200)
			const payload = solvePayload(db, item.id)
			assert.equal(payload.solverEffort, 'xhigh')
			assert.equal(payload.execution?.mode, 'loop')
			if (payload.execution?.mode !== 'loop') throw new Error('Expected loop execution payload')
			assert.deepEqual(payload.execution.options, {
				mode: 'afk',
				iterations: 5,
				provider: 'codex',
				model: 'gpt-5.5',
				effort: 'xhigh',
			})
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('planned Start persists projected solver overrides and clears explicit null overrides', async () => {
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-start-projection-'))
		const commands = new ItemCommands(db.items, config)
		const makePlanned = (title: string, payload?: Partial<Extract<ItemPayload, { kind: 'solve' }>>) => {
			const item = commands.createSolveItem({ title, projectSlug: 'helm', prompt: title })
			for (const [key, value] of Object.entries(payload ?? {})) {
				if (key === 'solverAgent' && value) commands.setSolveItemAgent(item.id, value as 'claude' | 'codex' | 'pi')
				if (key === 'solverModel' && typeof value === 'string') commands.setSolveItemModel(item.id, value)
				if (key === 'solverEffort' && value) commands.setSolveItemEffort(item.id, value as SolverEffort)
				if (key === 'solverWorkspace' && value) commands.setSolveItemWorkspace(item.id, value as 'main' | 'worktree')
			}
			recordPreparedPlan(commands, item.id, {
				worktreePath,
				branchName: 'feat/start-projection',
				planDirName: `start-${item.id}`,
				spawner: 'default',
			})
			return item
		}
		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		try {
			const setItem = makePlanned('set overrides')
			const set = await api.request(`/items/${setItem.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					executionMode: 'agent',
					solverAgent: 'codex',
					solverModel: 'gpt-5.5',
					solverEffort: 'xhigh',
					solverWorkspace: 'worktree',
				}),
			})
			assert.equal(set.status, 200)
			assert.deepEqual(solvePayload(db, setItem.id), {
				kind: 'solve',
				prompt: 'set overrides',
				solverAgent: 'codex',
				solverModel: 'gpt-5.5',
				solverEffort: 'xhigh',
				solverWorkspace: 'worktree',
				execution: { mode: 'solver' },
			})

			const clearItem = makePlanned('clear overrides', {
				solverModel: 'claude-old',
				solverEffort: 'high',
				solverWorkspace: 'main',
			})
			const clear = await api.request(`/items/${clearItem.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'agent', solverModel: null, solverEffort: null, solverWorkspace: null }),
			})
			assert.equal(clear.status, 200)
			assert.deepEqual(solvePayload(db, clearItem.id), {
				kind: 'solve',
				prompt: 'clear overrides',
				execution: { mode: 'solver' },
			})
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('planned Start feasibility and planning conflicts leave selection, lifecycle, and events unchanged', async () => {
	await withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-start-no-mutation-'))
		const commands = new ItemCommands(db.items, config)
		const queueThatMustNotStart = { ...queue, processOneItem: () => true }
		try {
			const feasibility = commands.createSolveItem({ title: 'wrong main', projectSlug: 'helm', prompt: 'wrong main' })
			const workspace = new PlanWorkspace(worktreePath, 'wrong-main')
			workspace.ensureDir()
			writeFileSync(join(workspace.dir, 'spec.md'), '# plan')
			recordPreparedPlan(commands, feasibility.id, {
				worktreePath,
				branchName: 'feat/wrong-main',
				planDirName: 'wrong-main',
				spawner: 'default',
			})
			const api = apiRoutes({
				config,
				configPath: 'helm.config.json',
				db,
				queue: queueThatMustNotStart as never,
				poller: poller as never,
				provider: provider as never,
				spawner: spawner as never,
				enricher: fakeEnricher as never,
			})
			const beforeFeasibility = JSON.stringify(commands.getItem(feasibility.id))
			const beforeFeasibilityEvents = JSON.stringify(db.items.getEvents(feasibility.id))
			const rejected = await api.request(`/items/${feasibility.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'loop', solverWorkspace: 'main', solverModel: 'gpt-5.5' }),
			})
			assert.equal(rejected.status, 400)
			assert.equal(JSON.stringify(commands.getItem(feasibility.id)), beforeFeasibility)
			assert.equal(JSON.stringify(db.items.getEvents(feasibility.id)), beforeFeasibilityEvents)

			const piLoop = await api.request(`/items/${feasibility.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ executionMode: 'loop', solverAgent: 'pi' }),
			})
			assert.equal(piLoop.status, 400)
			assert.match(((await piLoop.json()) as { error: string }).error, /not Almanac loop execution/)
			assert.equal(JSON.stringify(commands.getItem(feasibility.id)), beforeFeasibility)
			assert.equal(JSON.stringify(db.items.getEvents(feasibility.id)), beforeFeasibilityEvents)

			const blocked = commands.createSolveItem({
				title: 'planning claim',
				projectSlug: 'helm',
				prompt: 'planning claim',
			})
			recordPreparedPlan(commands, blocked.id, {
				worktreePath,
				branchName: 'feat/planning-claim',
				planDirName: 'planning-claim',
				spawner: 'default',
			})
			let release: (() => void) | undefined
			const blockingSpawner: Spawner = {
				name: 'default',
				startPlanningSession: params =>
					new Promise(resolve => {
						release = () => {
							params.onWorktreeReady(worktreePath)
							resolve({ worktreePath, branchName: params.branchName, hint: 'ready' })
						}
					}),
			}
			const conflictApi = apiRoutes({
				config,
				configPath: 'helm.config.json',
				db,
				queue: queueThatMustNotStart as never,
				poller: poller as never,
				provider: provider as never,
				spawner: blockingSpawner,
				enricher: fakeEnricher as never,
			})
			const plan = conflictApi.request(`/items/${blocked.id}/plan`, { method: 'POST' })
			await new Promise(resolve => setImmediate(resolve))
			const beforeConflict = JSON.stringify(commands.getItem(blocked.id))
			const beforeConflictEvents = JSON.stringify(db.items.getEvents(blocked.id))
			const conflict = await conflictApi.request(`/items/${blocked.id}/start`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					executionMode: 'agent',
					solverAgent: 'codex',
					solverModel: 'gpt-5.5',
					solverEffort: 'xhigh',
				}),
			})
			assert.equal(conflict.status, 409)
			assert.equal(JSON.stringify(commands.getItem(blocked.id)), beforeConflict)
			assert.equal(JSON.stringify(db.items.getEvents(blocked.id)), beforeConflictEvents)
			release?.()
			assert.equal((await plan).status, 200)
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	})
})

test('server admission preflight rejects unavailable starts and invalid retries without mutating selections', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const stopped = commands.createSolveItem({ title: 'Stopped start', projectSlug: 'helm', prompt: 'stopped' })
		const full = commands.createSolveItem({ title: 'Full lane start', projectSlug: 'helm', prompt: 'full' })
		const invalidRetry = commands.createSolveItem({ title: 'Invalid retry', projectSlug: 'helm', prompt: 'invalid' })
		const startSuccess = commands.createSolveItem({ title: 'Start succeeds', projectSlug: 'helm', prompt: 'start' })
		const retrySuccess = commands.createSolveItem({ title: 'Retry succeeds', projectSlug: 'helm', prompt: 'retry' })
		commands.startItem(retrySuccess.id)
		commands.failItem(retrySuccess.id, 'failed once', 'solve')
		const processed: string[] = []

		const routeQueue = {
			...queue,
			canProcessOneItem: (id: string) => {
				if (id === stopped.id) return { ok: false as const, reason: 'stopped' as const }
				if (id === full.id) return { ok: false as const, reason: 'capacity' as const }
				return { ok: true as const }
			},
			canRetryItem: (id: string) =>
				id === invalidRetry.id ? { ok: false as const, reason: 'not_retryable' as const } : { ok: true as const },
			processOneItem: (id: string) => {
				assert.equal(solvePayload(db, id).solverModel, 'claude-fable-5')
				processed.push(id)
				commands.startItem(id)
				return true
			},
			retryItem: (id: string) => {
				assert.equal(solvePayload(db, id).solverModel, 'claude-fable-5')
				return commands.retryItem(id)
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const postSelection = {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ solverModel: 'claude-fable-5', solverEffort: 'xhigh', solverWorkspace: 'main' }),
		}
		const rejectedPayloads = new Map(
			[stopped, full, invalidRetry].map(item => [item.id, JSON.stringify(solvePayload(db, item.id))]),
		)

		const stoppedRes = await api.request(`/items/${stopped.id}/start`, postSelection)
		const fullRes = await api.request(`/items/${full.id}/start`, postSelection)
		const invalidRetryRes = await api.request(`/items/${invalidRetry.id}/retry`, postSelection)
		assert.equal(stoppedRes.status, 409)
		assert.match(((await stoppedRes.json()) as { error: string }).error, /stopped/)
		assert.equal(fullRes.status, 409)
		assert.match(((await fullRes.json()) as { error: string }).error, /capacity/)
		assert.equal(invalidRetryRes.status, 400)
		assert.match(((await invalidRetryRes.json()) as { error: string }).error, /Only failed, cancelled, done, or review/)
		for (const item of [stopped, full, invalidRetry]) {
			assert.equal(JSON.stringify(solvePayload(db, item.id)), rejectedPayloads.get(item.id))
		}

		const startedRes = await api.request(`/items/${startSuccess.id}/start`, postSelection)
		const retriedRes = await api.request(`/items/${retrySuccess.id}/retry`, postSelection)
		assert.equal(startedRes.status, 200)
		assert.equal(retriedRes.status, 200)
		assert.equal(db.items.get(startSuccess.id)?.status, 'running')
		// A second Start press on the running session must not launch another agent.
		const secondPress = await api.request(`/items/${startSuccess.id}/start`, postSelection)
		assert.equal(secondPress.status, 400)
		assert.match(((await secondPress.json()) as { error: string }).error, /not ready to start/)
		assert.deepEqual(processed, [startSuccess.id])
		assert.equal(db.items.get(retrySuccess.id)?.status, 'ready')
		assert.deepEqual(solvePayload(db, startSuccess.id), {
			kind: 'solve',
			prompt: 'start',
			solverModel: 'claude-fable-5',
			solverEffort: 'xhigh',
			solverWorkspace: 'main',
		})
		assert.deepEqual(solvePayload(db, retrySuccess.id), {
			kind: 'solve',
			prompt: 'retry',
			solverModel: 'claude-fable-5',
			solverEffort: 'xhigh',
			solverWorkspace: 'main',
		})
	})
})

test('server Item work-start routes persist selected solve agent before queue handoff', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const approveTarget = db.items.create({
			kind: 'solve',
			status: 'inbox',
			projectSlug: 'helm',
			title: 'Approve with Codex',
			source: {
				provider: 'contember',
				externalId: 'task-api-approve-agent',
				url: 'https://example.test/tasks/task-api-approve-agent',
			},
			baseRef: 'main',
			payload: { kind: 'solve', prompt: 'Approve with selected agent.' },
		})
		const startTarget = commands.createSolveItem({
			title: 'Start with Codex',
			projectSlug: 'helm',
			prompt: 'Start with selected agent.',
		})
		const retryTarget = commands.createSolveItem({
			title: 'Retry with Codex',
			projectSlug: 'helm',
			prompt: 'Retry with selected agent.',
		})
		commands.startItem(retryTarget.id)
		commands.failItem(retryTarget.id, 'fail once', 'solve')

		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				assert.equal(solvePayload(db, id).solverAgent, 'codex')
				commands.startItem(id)
				return true
			},
			retryItem: (id: string) => {
				assert.equal(solvePayload(db, id).solverAgent, 'codex')
				return commands.retryItem(id)
			},
			wake: () => {
				assert.equal(solvePayload(db, approveTarget.id).solverAgent, 'codex')
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const postCodex = {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ solverAgent: 'codex' }),
		}

		const approveRes = await api.request(`/items/${approveTarget.id}/approve`, postCodex)
		const startRes = await api.request(`/items/${startTarget.id}/start`, postCodex)
		const retryRes = await api.request(`/items/${retryTarget.id}/retry`, postCodex)

		assert.equal(approveRes.status, 200)
		assert.equal(startRes.status, 200)
		assert.equal(retryRes.status, 200)
		assert.equal(solvePayload(db, approveTarget.id).solverAgent, 'codex')
		assert.equal(solvePayload(db, startTarget.id).solverAgent, 'codex')
		assert.equal(solvePayload(db, retryTarget.id).solverAgent, 'codex')
	})
})

test('recordPlanPrepared stamps plannedAt (the "planned" signal) and re-plan preserves the original', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'Plan me', projectSlug: 'helm', prompt: 'do it' })
		assert.equal(item.plannedAt, null) // a fresh item is unplanned

		const planned = recordPreparedPlan(commands, item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'feat/x',
			planDirName: '2026-06-30-x',
			spawner: 'default',
		})
		assert.ok(planned.plannedAt, 'plannedAt stamped on plan')
		assert.equal(toDashboardItem(planned).plannedAt, planned.plannedAt) // contract surfaces it (free in list)

		// Re-planning keeps the first-planned time (don't reset the historical fact).
		const replanned = recordPreparedPlan(commands, item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'feat/x',
			planDirName: '2026-06-30-x',
			spawner: 'default',
		})
		assert.equal(replanned.plannedAt, planned.plannedAt)
	}))

test('PlanWorkspace.listArtifacts returns each .md file with content and skips non-markdown', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-plan-'))
	try {
		const ws = new PlanWorkspace(dir, '2026-06-30-demo')
		ws.ensureDir()
		writeFileSync(join(ws.dir, 'context.md'), 'task context', 'utf-8')
		writeFileSync(join(ws.dir, 'prd.md'), '# PRD\nDecision: do X', 'utf-8')
		writeFileSync(join(ws.dir, '.planning-prompt.txt'), 'not markdown', 'utf-8')

		const arts = ws.listArtifacts()
		assert.deepEqual(arts.map(a => a.name).sort(), ['context.md', 'prd.md'])
		assert.equal(arts.find(a => a.name === 'prd.md')?.content, '# PRD\nDecision: do X')
		assert.ok(!arts.some(a => a.name.endsWith('.txt'))) // non-markdown excluded
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('PlanWorkspace resolves the runnable loop artifact deterministically', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-plan-loop-'))
	try {
		const ws = new PlanWorkspace(dir, '2026-06-30-loop')
		ws.ensureDir()
		writeFileSync(join(ws.dir, 'context.md'), 'context', 'utf-8')
		writeFileSync(join(ws.dir, 'spec.md'), '# Spec', 'utf-8')
		assert.equal(ws.loopArtifactPath(), 'docs/plans/2026-06-30-loop/spec.md')
		writeFileSync(join(ws.dir, 'prd.md'), '# PRD', 'utf-8')
		assert.equal(ws.loopArtifactPath(), 'docs/plans/2026-06-30-loop/prd.md')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('PlanStatusWatcher caches local and GitHub ticket readiness without lifecycle events', () =>
	withTempDb(async db => {
		const worktreePath = mkdtempSync(join(tmpdir(), 'helm-plan-status-'))
		try {
			const commands = new ItemCommands(db.items, config)
			const item = commands.createSolveItem({ title: 'Plan status', projectSlug: 'helm', prompt: 'plan it' })
			const planDirName = '2026-07-15-plan-status'
			const workspace = new PlanWorkspace(worktreePath, planDirName)
			workspace.ensureDir()
			writeFileSync(join(workspace.dir, 'spec.md'), '# Spec', 'utf-8')
			mkdirSync(join(workspace.dir, 'issues'))
			writeFileSync(join(workspace.dir, 'issues', '01-agent.md'), '---\nstatus: ready-for-agent\n---\n# Agent', 'utf-8')
			writeFileSync(join(workspace.dir, 'issues', '02-human.md'), '---\nstatus: ready-for-human\n---\n# Human', 'utf-8')
			writeFileSync(join(workspace.dir, 'issues', '03-done.md'), '---\nstatus: done\n---\n# Done', 'utf-8')
			recordPreparedPlan(commands, item.id, {
				worktreePath,
				branchName: 'feat/plan-status',
				planDirName,
				spawner: 'default',
			})
			const watcher = new PlanStatusWatcher(config, db, {
				fetchGithubQueues: async () =>
					new Map([[planDirName, { total: 2, open: 1, readyForAgent: 1, readyForHuman: 0 }]]),
			})

			await watcher.pollOnce()
			const observed = db.items.get(item.id)
			assert.equal(observed?.status, 'active')
			assert.equal(observed?.planStatus?.stage, 'tickets_ready')
			assert.equal(observed?.planStatus?.specName, 'spec.md')
			assert.deepEqual(observed?.planStatus?.localTickets, {
				total: 3,
				open: 2,
				readyForAgent: 1,
				readyForHuman: 1,
			})
			assert.deepEqual(observed?.planStatus?.githubTickets, {
				total: 2,
				open: 1,
				readyForAgent: 1,
				readyForHuman: 0,
			})
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['planning_started', 'plan_prepared'],
			)
			const updatedAt = observed?.updatedAt
			await watcher.pollOnce()
			assert.equal(db.items.get(item.id)?.updatedAt, updatedAt, 'unchanged observation does not churn the row')
		} finally {
			rmSync(worktreePath, { recursive: true, force: true })
		}
	}))

test('GitHub ticket bodies link concise queue labels to Helm plan directories', () => {
	const queues = parseGithubPlanQueues(
		JSON.stringify([
			{
				state: 'OPEN',
				labels: [{ name: 'ready-for-agent' }, { name: 'ralph(short-queue-name)' }],
				body: '## Spec\n\n`docs/plans/2026-07-15-stable-item-name/spec.md`',
			},
			{
				state: 'OPEN',
				labels: [{ name: 'ready-for-human' }, { name: 'loop(label-only-plan)' }],
				body: 'No spec path in this legacy ticket.',
			},
		]),
	)
	assert.deepEqual(queues.get('2026-07-15-stable-item-name'), {
		total: 1,
		open: 1,
		readyForAgent: 1,
		readyForHuman: 0,
	})
	assert.deepEqual(queues.get('label-only-plan'), {
		total: 1,
		open: 1,
		readyForAgent: 0,
		readyForHuman: 1,
	})
	assert.equal(queues.has('short-queue-name'), false, 'body path is authoritative over the display label')
})

test('PlanWorkspace.listArtifacts truncates a pathologically large plan file for the preview', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-plan-big-'))
	try {
		const ws = new PlanWorkspace(dir, '2026-06-30-big')
		ws.ensureDir()
		writeFileSync(join(ws.dir, 'prd.md'), 'x'.repeat(200_000), 'utf-8')
		const [art] = ws.listArtifacts()
		assert.ok(art.content.length < 200_000, 'content capped')
		assert.match(art.content, /truncated for preview/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// Manual AI passes from the item detail — the route force-runs each pass with an
// injected one-shot (no real model) and returns the updated item. apiRoutes takes
// the injected one-shot as its trailing arg (9th = default planning spawner).
function aiApi(db: DB, oneShot: () => Promise<string | null>) {
	return apiRoutes({
		config,
		configPath: 'helm.config.json',
		db,
		queue: queue as never,
		poller: poller as never,
		provider: provider as never,
		spawner: spawner as never,
		enricher: fakeEnricher as never,
		aiOneShot: oneShot,
	})
}

test('POST /items/:id/ai/display-name force-runs the pass and returns the updated item', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		// displayName is disabled in this config + the item starts unnamed — force
		// must run regardless and persist the result.
		const item = commands.createSolveItem({
			title: 'A long provider title that should compress to a short human label',
			projectSlug: 'helm',
			prompt: 'do the thing',
		})
		const api = aiApi(db, async () => 'Compress invoice recipient logic')
		const res = await api.request(`/items/${item.id}/ai/display-name`, { method: 'POST' })
		assert.equal(res.status, 200)
		const { data } = (await res.json()) as { data: { displayName: string } }
		assert.equal(data.displayName, 'Compress invoice recipient logic')
		assert.equal(db.items.get(item.id)?.displayName, 'Compress invoice recipient logic')
	}))

test('POST /items/:id/ai/assess force-runs triage and stores the assessment', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Bug report',
			projectSlug: 'helm',
			prompt: 'export 500s',
			source: { provider: 'contember', externalId: 'assess-route-1' },
		})
		const assessmentJson = JSON.stringify({
			intent: 'Fix the export 500',
			verdict: 'clear',
			clarifyingQuestions: [],
			securityNote: null,
		})
		const api = aiApi(db, async () => assessmentJson)
		const res = await api.request(`/items/${item.id}/ai/assess`, { method: 'POST' })
		assert.equal(res.status, 200)
		const { data } = (await res.json()) as { data: { assessment: { verdict: string; intent: string } } }
		assert.equal(data.assessment.verdict, 'clear')
		assert.equal(db.items.get(item.id)?.assessment?.intent, 'Fix the export 500')
	}))

test('POST /items/:id/ai/branch-name force-derives a branch for a worktree-less solve Item', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'whatever', projectSlug: 'helm', prompt: 'do it' })
		const api = aiApi(db, async () => 'feat/manual-branch')
		const res = await api.request(`/items/${item.id}/ai/branch-name`, { method: 'POST' })
		assert.equal(res.status, 200)
		const { data } = (await res.json()) as { data: { branchName: string } }
		assert.equal(data.branchName, 'feat/manual-branch')
		assert.equal(db.items.get(item.id)?.branchName, 'feat/manual-branch')
	}))

test('POST /items/:id/ai/:pass guards unknown pass, missing item, and unsafe branch renames', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const solve = commands.createSolveItem({ title: 'whatever', projectSlug: 'helm', prompt: 'do it' })
		const loop = commands.createLoopItem({ title: 'loop', projectSlug: 'helm', prdPath: 'docs/prd/x.md' })
		// A worktree already exists → renaming its branch would orphan it.
		db.items.update(solve.id, { worktreePath: '/tmp/already-a-worktree' })

		let modelCalled = false
		const api = aiApi(db, async () => {
			modelCalled = true
			return 'feat/should-not-run'
		})
		const post = (path: string) => api.request(path, { method: 'POST' })

		assert.equal((await post(`/items/${solve.id}/ai/bogus`)).status, 400) // unknown pass
		assert.equal((await post('/items/nope/ai/display-name')).status, 404) // missing item
		assert.equal((await post(`/items/${loop.id}/ai/branch-name`)).status, 400) // loop kind
		assert.equal((await post(`/items/${solve.id}/ai/branch-name`)).status, 400) // worktree exists
		assert.equal(modelCalled, false) // every guard short-circuits before the model
	}))

test('DeployWatcher backfills a late PR onto an errored review Item and stops once recorded', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'late pr', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(item.id)
		commands.recordExecutionWorkspaceIdentity(item.id, {
			worktreePath: '/tmp/wt',
			branchName: 'fix/late',
			planDirName: 'p',
		})
		// Errored run reconciled to review with no PR yet — the backfill target.
		commands.reconcileFailedSolve(item.id, { message: 'idle timeout', phase: 'solve' })
		assert.deepEqual(
			db.items.listPrBackfillable().map(i => i.id),
			[item.id],
		)

		const discovered: Array<{ repoPath: string; branch: string }> = []
		const watcher = new DeployWatcher(config, db, {
			discoverPrUrl: async (repoPath, branch) => {
				discovered.push({ repoPath, branch })
				return discovered.length === 1 ? null : 'https://github.com/neumie/helm/pull/9'
			},
			fetchDeployState: async () => null,
		})

		// First poll: no PR yet — Item stays on the work-list, nothing written.
		await watcher.pollOnce()
		assert.equal(db.items.get(item.id)?.prUrl, null)
		assert.equal(db.items.listPrBackfillable().length, 1)

		// Second poll: PR appeared — recorded via recordDispatchPr, drops off the list.
		await watcher.pollOnce()
		assert.deepEqual(discovered, [
			{ repoPath: '/repo', branch: 'fix/late' },
			{ repoPath: '/repo', branch: 'fix/late' },
		])
		const updated = db.items.get(item.id)
		assert.equal(updated?.prUrl, 'https://github.com/neumie/helm/pull/9')
		assert.equal(updated?.status, 'review')
		assert.equal(db.items.countEvents(item.id, 'pr_created'), 1)
		assert.equal(db.items.listPrBackfillable().length, 0)
	}))

test('listPrBackfillable excludes ok runs, missing branches, and non-review statuses', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		// Clean completed run (runOutcome ok) — dispatch owns its PR story, not the backfill.
		const ok = commands.createSolveItem({ title: 'ok', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(ok.id)
		commands.completeSolveItem(ok.id, { worktreePath: '/t', branchName: 'b1', planDirName: 'p', resultSummary: 's' })
		// Errored review Item without a branch — nothing to look up.
		const noBranch = commands.createSolveItem({ title: 'nb', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(noBranch.id)
		commands.recordExecutionWorkspaceIdentity(noBranch.id, { worktreePath: '/t2', planDirName: 'p2' })
		// Failed (not review) Item.
		const failed = commands.createSolveItem({ title: 'f', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(failed.id)
		commands.failItem(failed.id, 'boom', 'solve')

		// reconcileFailedSolve needs shippable work context; noBranch lacks branchName so
		// it lands in review via reconcile only when branch exists — emulate by failing it.
		commands.failItem(noBranch.id, 'boom', 'solve')

		assert.equal(db.items.listPrBackfillable().length, 0)
	}))

test('setSolveItemModel stores and clears the per-item model override', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'model pick', projectSlug: 'helm', prompt: 'x' })

		const withModel = commands.setSolveItemModel(item.id, 'claude-fable-5')
		assert.equal(withModel.payload.kind === 'solve' ? withModel.payload.solverModel : null, 'claude-fable-5')

		const cleared = commands.setSolveItemModel(item.id, null)
		assert.equal(cleared.payload.kind === 'solve' ? cleared.payload.solverModel : 'set', undefined)

		const loop = commands.createLoopItem({ title: 'r', projectSlug: 'helm', prdPath: 'docs/prd.md' })
		assert.throws(() => commands.setSolveItemModel(loop.id, 'claude-fable-5'))
	}))

test('Item action routes set, reject, and clear the per-item solver model', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const setTarget = commands.createSolveItem({ title: 'set model', projectSlug: 'helm', prompt: 'x' })
		const clearTarget = commands.createSolveItem({ title: 'clear model', projectSlug: 'helm', prompt: 'x' })
		commands.setSolveItemModel(clearTarget.id, 'claude-opus-4-8')

		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const post = (body: unknown) => ({
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})

		// Invalid model → 400, nothing persisted.
		const bad = await api.request(`/items/${setTarget.id}/start`, post({ solverModel: '' }))
		assert.equal(bad.status, 400)

		// Model set on start.
		const setRes = await api.request(`/items/${setTarget.id}/start`, post({ solverModel: 'claude-fable-5' }))
		assert.equal(setRes.status, 200)
		const setPayload = db.items.get(setTarget.id)?.payload
		assert.equal(setPayload?.kind === 'solve' ? setPayload.solverModel : null, 'claude-fable-5')

		// Explicit null clears a previously stored override (the "Auto" chip).
		const clearRes = await api.request(`/items/${clearTarget.id}/start`, post({ solverModel: null }))
		assert.equal(clearRes.status, 200)
		const clearedPayload = db.items.get(clearTarget.id)?.payload
		assert.equal(clearedPayload?.kind === 'solve' ? clearedPayload.solverModel : 'set', undefined)
	}))

test('late-PR backfill falls back to the worktree branch when the agent renamed it', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'renamed', projectSlug: 'helm', prompt: 'x' })
		commands.startItem(item.id)
		commands.recordExecutionWorkspaceIdentity(item.id, {
			worktreePath: '/tmp/wt-renamed',
			branchName: 'fix/stored-name',
			planDirName: 'p',
		})
		commands.reconcileFailedSolve(item.id, { message: 'idle timeout', phase: 'solve' })

		const lookups: string[] = []
		const watcher = new DeployWatcher(config, db, {
			discoverPrUrl: async (_repoPath, branch) => {
				lookups.push(branch)
				return branch === 'fix/live-name' ? 'https://github.com/neumie/helm/pull/12' : null
			},
			readWorktreeBranch: async () => 'fix/live-name',
			fetchDeployState: async () => null,
		})
		await watcher.pollOnce()

		assert.deepEqual(lookups, ['fix/stored-name', 'fix/live-name'])
		assert.equal(db.items.get(item.id)?.prUrl, 'https://github.com/neumie/helm/pull/12')
	}))

test('buildPrompt injects model-tier guidance for known models only', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-guidance-'))
	try {
		const task = { title: 'Guide me', description: 'x' }
		const ctx = { planDirName: 'guide-plan', worktreePath: dir }
		const fable = buildPrompt(task as never, ctx as never, { model: 'claude-fable-5' })
		assert.ok(fable.includes('## How to spend this model'))
		assert.ok(fable.includes('orchestrator'))
		const unknown = buildPrompt(task as never, ctx as never, { model: 'some-custom-model' })
		assert.ok(!unknown.includes('## How to spend this model'))
		const none = buildPrompt(task as never, ctx as never)
		assert.ok(!none.includes('## How to spend this model'))
		const overridden = buildPrompt(task as never, ctx as never, {
			model: 'claude-fable-5',
			modelGuidance: { 'claude-fable-5': 'Custom marching orders.' },
		})
		assert.ok(overridden.includes('Custom marching orders.'))
		assert.ok(!overridden.includes('orchestrator'))
		const pi = buildPrompt(task as never, ctx as never, {
			agent: 'pi',
			model: 'anthropic/claude-fable-5',
		})
		assert.ok(pi.includes('Pi is running Fable 5'))
		assert.ok(!pi.includes('Task tool'))
		assert.ok(pi.includes('/skill:ship'))
		assert.ok(pi.includes('/skill:commit'))
		assert.ok(!pi.includes('/almanac:task-start'))
		const piPlanning = buildPlanningPrompt('guide-plan', 'pi')
		assert.ok(piPlanning.includes('/skill:grilling'))
		assert.ok(!piPlanning.includes('/almanac:grill-me'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------------------
// Per-item execution workspace ('worktree' | 'main')
// ---------------------------------------------------------------------------

test('setSolveItemWorkspace stores and clears the per-item workspace override', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'workspace pick', projectSlug: 'helm', prompt: 'x' })

		const withWorkspace = commands.setSolveItemWorkspace(item.id, 'main')
		assert.equal(withWorkspace.payload.kind === 'solve' ? withWorkspace.payload.solverWorkspace : null, 'main')

		const cleared = commands.setSolveItemWorkspace(item.id, null)
		assert.equal(cleared.payload.kind === 'solve' ? cleared.payload.solverWorkspace : 'set', undefined)

		const loop = commands.createLoopItem({ title: 'r', projectSlug: 'helm', prdPath: 'docs/prd.md' })
		assert.throws(() => commands.setSolveItemWorkspace(loop.id, 'main'))
	}))

test('Item action routes set, reject, and clear the per-item solver workspace', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const setTarget = commands.createSolveItem({ title: 'set workspace', projectSlug: 'helm', prompt: 'x' })
		const clearTarget = commands.createSolveItem({ title: 'clear workspace', projectSlug: 'helm', prompt: 'x' })
		commands.setSolveItemWorkspace(clearTarget.id, 'main')

		const routeQueue = {
			...queue,
			processOneItem: (id: string) => {
				commands.startItem(id)
				return true
			},
		}
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: routeQueue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const post = (body: unknown) => ({
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})

		// Invalid workspace → 400, nothing persisted.
		const bad = await api.request(`/items/${setTarget.id}/start`, post({ solverWorkspace: 'okena' }))
		assert.equal(bad.status, 400)
		const untouched = db.items.get(setTarget.id)?.payload
		assert.equal(untouched?.kind === 'solve' ? untouched.solverWorkspace : 'set', undefined)

		// Workspace set on start.
		const setRes = await api.request(`/items/${setTarget.id}/start`, post({ solverWorkspace: 'main' }))
		assert.equal(setRes.status, 200)
		const setPayload = db.items.get(setTarget.id)?.payload
		assert.equal(setPayload?.kind === 'solve' ? setPayload.solverWorkspace : null, 'main')

		// Explicit null clears a previously stored override.
		const clearRes = await api.request(`/items/${clearTarget.id}/start`, post({ solverWorkspace: null }))
		assert.equal(clearRes.status, 200)
		const clearedPayload = db.items.get(clearTarget.id)?.payload
		assert.equal(clearedPayload?.kind === 'solve' ? clearedPayload.solverWorkspace : 'set', undefined)
	}))

test('processSolveItem runs a main-workspace Item in the canonical checkout with a null branch', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-main-checkout-'))
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-main-worktrees-'))
		const mainConfig: HelmConfig = {
			...config,
			projects: [{ slug: 'helm', repoPath, baseBranch: 'main' }],
		}
		const commands = new ItemCommands(db.items, mainConfig)
		const item = commands.createSolveItem({
			title: 'Main workspace solve',
			projectSlug: 'helm',
			prompt: 'Run directly in the repo checkout.',
		})
		commands.recordDerivedWorkspaceName(item.id, {
			base: 'fix/prewarmed-before-main',
			suffix: 'test',
			planDirName: '2026-07-21-prewarmed-before-main',
			gitTaken: false,
		})
		commands.setSolveItemWorkspace(item.id, 'main')
		const delegate = new FakeSolveSolver(worktreeRoot)
		const solver: Solver = {
			solve: params => {
				assert.equal(
					commands.getItem(item.id)?.branchName,
					null,
					'Main clears a prewarmed Worktree branch before solve',
				)
				return delegate.solve(params)
			},
		}

		try {
			await processSolveItem(item.id, mainConfig, db, provider, solver)

			// The solver received the mode flag (both as the SolveParams seam and on
			// the effective solver config).
			assert.equal(delegate.calls[0].workspaceMode, 'main')
			assert.equal(delegate.calls[0].solverConfig.workspace, 'main')

			const stored = db.items.get(item.id)
			assert.equal(stored?.status, 'review')
			// Identity: the canonical checkout is the workspace; no pre-created branch —
			// branchName stays NULL until dispatch discovers the agent's branch.
			assert.equal(stored?.worktreePath, repoPath)
			assert.equal(stored?.branchName, null)
			assert.ok(stored?.planDirName)
			assert.deepEqual(
				db.items.getEvents(item.id).map(event => event.eventType),
				['item_started', 'solve_command', 'solve_completed', 'dispatch_skipped', 'action_completed'],
			)
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('main-workspace solve failure reconciles via commits-ahead with a null branch', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-main-reconcile-'))
		const mainConfig: HelmConfig = {
			...config,
			projects: [{ slug: 'helm', repoPath, baseBranch: 'main' }],
		}
		git(repoPath, ['init', '-b', 'main'])
		git(repoPath, ['config', 'user.email', 'test@example.com'])
		git(repoPath, ['config', 'user.name', 'Helm Test'])
		writeFileSync(join(repoPath, 'a.txt'), 'a')
		git(repoPath, ['add', '.'])
		git(repoPath, ['commit', '-m', 'init'])
		// The agent branched itself and committed work before the run errored.
		git(repoPath, ['checkout', '-b', 'feat/agent-made'])
		writeFileSync(join(repoPath, 'b.txt'), 'b')
		git(repoPath, ['add', '.'])
		git(repoPath, ['commit', '-m', 'agent work'])

		const commands = new ItemCommands(db.items, mainConfig)
		const item = commands.createSolveItem({
			title: 'Main workspace reconcile',
			projectSlug: 'helm',
			prompt: 'Fail after committing.',
		})
		commands.setSolveItemWorkspace(item.id, 'main')

		class MainModeFailingSolver implements Solver {
			async solve(params: SolveParams): Promise<SolveResult> {
				params.onWorktreeReady(params.projectConfig.repoPath)
				throw phaseError('solve', 'agent blew up after committing')
			}
		}

		try {
			await processSolveItem(item.id, mainConfig, db, provider, new MainModeFailingSolver())

			const stored = db.items.get(item.id)
			// Commits ahead of base → reconciled to review despite the null branch
			// (the by-branch PR lookup is skipped, commits-ahead still counts).
			assert.equal(stored?.status, 'review')
			assert.equal(stored?.runOutcome, 'errored')
			assert.equal(stored?.branchName, null)
			assert.equal(stored?.prUrl, null)
			// Null branch → deliberately NOT deploy/PR-backfillable.
			assert.equal(db.items.listPrBackfillable().length, 0)
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
		}
	})
})

test('buildPrompt swaps branch rules for main-checkout runs', () => {
	const dir = mkdtempSync(join(tmpdir(), 'helm-main-prompt-'))
	try {
		const task = { title: 'Prompt me', description: 'x' }
		const ctx = { planDirName: 'main-plan', worktreePath: dir }

		const worktreePrompt = buildPrompt(task as never, ctx as never)
		assert.ok(worktreePrompt.includes('Do NOT rename the branch'))
		assert.ok(!worktreePrompt.includes('MAIN checkout'))

		const mainPrompt = buildPrompt(task as never, ctx as never, undefined, {
			mode: 'main',
			currentBranch: 'develop',
		})
		assert.ok(mainPrompt.includes('MAIN checkout'))
		assert.ok(mainPrompt.includes('`develop`'))
		assert.ok(mainPrompt.includes('/almanac:branch-name'))
		assert.ok(mainPrompt.includes('NEVER discard, reset, stash-drop, or commit pre-existing uncommitted changes'))
		assert.ok(!mainPrompt.includes('Do NOT rename the branch'))

		// Unknown current branch degrades to no branch mention, not a crash.
		const detachedPrompt = buildPrompt(task as never, ctx as never, undefined, { mode: 'main', currentBranch: null })
		assert.ok(detachedPrompt.includes('MAIN checkout'))
		assert.ok(!detachedPrompt.includes('currently on branch'))
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('dispatchSolveItem discovers and pushes the agent branch for main-workspace Items', async () => {
	await withTempDb(async db => {
		const prConfig = { ...config, github: { ...config.github, createPrs: true, postComments: false } }
		const commands = new ItemCommands(db.items, prConfig)

		const makeReviewItem = (title: string) => {
			const item = commands.createSolveItem({ title, projectSlug: 'helm', prompt: 'x' })
			commands.setSolveItemWorkspace(item.id, 'main')
			commands.startItem(item.id)
			commands.completeSolveItem(item.id, {
				worktreePath: '/tmp/helm-main-checkout',
				branchName: null,
				planDirName: 'main-plan',
				resultSummary: 'Solved in main checkout',
			})
			return item
		}
		const result = { summary: 'Solved in main checkout', filesChanged: ['src/x.ts'] }

		// Happy path: the current branch of the checkout is discovered and dispatched.
		const shipped = makeReviewItem('Main dispatch ok')
		const pushed: Array<{ worktreePath: string; branchName: string }> = []
		const prs: Array<{ branchName: string; baseBranch: string }> = []
		await dispatchSolveItem({
			itemId: shipped.id,
			result,
			config: prConfig,
			commands,
			provider,
			sideEffects: {
				pushBranch: (worktreePath: string, branchName: string) => {
					pushed.push({ worktreePath, branchName })
				},
				createPr: (opts: { branchName: string; baseBranch: string }) => {
					prs.push({ branchName: opts.branchName, baseBranch: opts.baseBranch })
					return 'https://github.com/neumie/helm/pull/41'
				},
				currentBranch: () => 'feat/agent-made',
			},
		})
		assert.deepEqual(pushed, [{ worktreePath: '/tmp/helm-main-checkout', branchName: 'feat/agent-made' }])
		assert.deepEqual(prs, [{ branchName: 'feat/agent-made', baseBranch: 'main' }])
		assert.equal(db.items.get(shipped.id)?.prUrl, 'https://github.com/neumie/helm/pull/41')

		// Still on the base branch → the agent never branched; refuse to push main.
		const onBase = makeReviewItem('Main dispatch on base')
		await assert.rejects(
			dispatchSolveItem({
				itemId: onBase.id,
				result,
				config: prConfig,
				commands,
				provider,
				sideEffects: {
					pushBranch: () => assert.fail('must not push the base branch'),
					createPr: () => assert.fail('must not open a PR from the base branch'),
					currentBranch: () => 'main',
				},
			}),
			/did not create a task branch/,
		)

		// Detached HEAD (no branch) → refuse with a clear error.
		const detached = makeReviewItem('Main dispatch detached')
		await assert.rejects(
			dispatchSolveItem({
				itemId: detached.id,
				result,
				config: prConfig,
				commands,
				provider,
				sideEffects: {
					pushBranch: () => assert.fail('must not push without a branch'),
					createPr: () => assert.fail('must not open a PR without a branch'),
					currentBranch: () => null,
				},
			}),
			/no current branch to dispatch/,
		)
	})
})

test('planning a main-workspace Item reuses the repo checkout and skips branch naming', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-main-plan-repo-'))
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-main-plan-worktrees-'))
		const namingConfig: HelmConfig = {
			...config,
			projects: [{ slug: 'helm', repoPath, baseBranch: 'main' }],
			solver: { ...config.solver, branchNaming: { enabled: true } },
		}
		const commands = new ItemCommands(db.items, namingConfig)
		const mainItem = commands.createSolveItem({
			title: 'Plan in main checkout',
			projectSlug: 'helm',
			prompt: 'Plan directly in the repo.',
		})
		commands.setSolveItemWorkspace(mainItem.id, 'main')
		const worktreeItem = commands.createSolveItem({
			title: 'Plan in a worktree',
			projectSlug: 'helm',
			prompt: 'Plan in an isolated worktree.',
		})

		const aiCalls: unknown[] = []
		const aiStub = async () => {
			aiCalls.push('called')
			return 'feat/model-named-branch'
		}
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config: namingConfig,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
			aiOneShot: aiStub,
		})

		try {
			// Main-workspace planning: no AI naming, the spawner receives the canonical
			// checkout as its existing workspace, and the Item's branchName stays NULL.
			const mainRes = await api.request(`/items/${mainItem.id}/plan`, { method: 'POST' })
			assert.equal(mainRes.status, 200)
			const main = (await mainRes.json()) as { data: { worktreePath: string; branchName: string | null } }
			assert.equal(aiCalls.length, 0)
			assert.equal(planningSpawner.calls[0].existingWorktreePath, repoPath)
			assert.equal(main.data.worktreePath, repoPath)
			assert.equal(main.data.branchName, null)
			const storedMain = db.items.get(mainItem.id)
			assert.equal(storedMain?.worktreePath, repoPath)
			assert.equal(storedMain?.branchName, null)
			assert.ok(storedMain?.planDirName)
			assert.ok(storedMain?.plannedAt)
			assert.match(
				readFileSync(new PlanWorkspace(repoPath, storedMain?.planDirName ?? '').readmePath, 'utf-8'),
				/main checkout — the agent creates the branch at run time/,
			)

			// Worktree planning on the same routes still runs AI naming (deps wiring).
			const worktreeRes = await api.request(`/items/${worktreeItem.id}/plan`, { method: 'POST' })
			assert.equal(worktreeRes.status, 200)
			assert.equal(aiCalls.length, 1)
			assert.equal(db.items.get(worktreeItem.id)?.branchName, 'feat/model-named-branch')
			assert.notEqual(planningSpawner.calls[1].existingWorktreePath, repoPath)
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('Re-plan in Worktree mode discards a legacy canonical-checkout plan path', async () => {
	await withTempDb(async db => {
		const repoPath = mkdtempSync(join(tmpdir(), 'helm-legacy-main-plan-repo-'))
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-legacy-main-plan-worktrees-'))
		const planningConfig: HelmConfig = {
			...config,
			projects: [{ slug: 'helm', repoPath, baseBranch: 'main' }],
		}
		const commands = new ItemCommands(db.items, planningConfig)
		const item = commands.createSolveItem({
			title: 'Move legacy plan to worktree',
			projectSlug: 'helm',
			prompt: 'Re-plan away from the canonical checkout.',
		})
		commands.beginPlanning(item.id)
		commands.recordPlanPrepared(item.id, {
			worktreePath: repoPath,
			branchName: 'feat/legacy-main-plan',
			planDirName: '2026-07-22-legacy-main-plan',
			spawner: 'fake',
		})
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config: planningConfig,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})

		try {
			const res = await api.request(`/items/${item.id}/plan`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ solverWorkspace: 'worktree' }),
			})

			assert.equal(res.status, 200)
			assert.equal(planningSpawner.calls[0].existingWorktreePath, undefined)
			assert.equal(planningSpawner.calls[0].replaceExistingSession, true)
			assert.notEqual(db.items.get(item.id)?.worktreePath, repoPath)
		} finally {
			rmSync(repoPath, { recursive: true, force: true })
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('manual branch-name AI pass refuses main-workspace Items', () =>
	withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({ title: 'main naming refused', projectSlug: 'helm', prompt: 'x' })
		commands.setSolveItemWorkspace(item.id, 'main')

		let modelCalled = false
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: provider as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			aiOneShot: async () => {
				modelCalled = true
				return 'feat/should-not-happen'
			},
		})

		const res = await api.request(`/items/${item.id}/ai/branch-name`, { method: 'POST' })
		assert.equal(res.status, 400)
		const body = (await res.json()) as { error: string }
		assert.match(body.error, /main-workspace/)
		assert.equal(modelCalled, false)
	}))

test('run context replaces only narrative, survives retry, and uses optimistic revisions', () =>
	withTempDb(db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Editable context',
			projectSlug: 'helm',
			prompt: 'Original manual prompt',
			source: { provider: 'fake', externalId: 'editable-context' },
		})
		const draft = {
			version: 1 as const,
			blocks: [{ id: 'paragraph-1', type: 'paragraph', content: [{ type: 'text', text: 'Corrected truth' }] }],
			markdown: '## Corrected specification\n\nUse the verified behavior.',
		}
		const saved = commands.setRunContext(item.id, draft, 0)
		assert.equal(saved.runContextRevision, 1)
		assert.equal(saved.runContext?.markdown, draft.markdown)

		const source = {
			title: 'Provider title',
			description: 'False source description',
			comments: [{ author: 'Old comment', createdAt: '2026-07-20T10:00:00.000Z', body: 'No longer true' }],
			metadata: { Priority: 'High' },
			attachments: [{ name: 'proof.png', url: 'https://example.test/proof.png' }],
		}
		const execution = buildItemExecutionContext(saved, source)
		assert.equal(execution.description, draft.markdown)
		assert.equal(execution.comments, undefined)
		assert.deepEqual(execution.attachments, source.attachments)
		assert.equal(execution.metadata?.Priority, 'High')
		assert.equal(execution.metadata?.['Item ID'], item.id)

		assert.throws(() => commands.setRunContext(item.id, draft, 0), /changed in another editor/)
		commands.startItem(item.id)
		assert.throws(() => commands.setRunContext(item.id, draft, 1), /cannot change while the Item is running/)
		commands.failItem(item.id, 'Real solve failure', 'solve')
		const retried = commands.retryItem(item.id)
		assert.equal(retried.runContext?.markdown, draft.markdown)
		assert.equal(retried.runContextRevision, 1)
	}))

test('run-context API seeds live source, saves one document, plans with it, and resets to latest source', async () => {
	await withTempDb(async db => {
		let description = 'Original source description'
		let providerFails = false
		const contextProvider = {
			...provider,
			name: 'fake',
			getTaskContext: async () => {
				if (providerFails) throw new Error('Provider unavailable')
				return {
					title: 'Live task',
					description,
					descriptionBlocks: [
						{ type: 'text', text: description },
						{ type: 'image', url: 'https://example.test/source.png', name: 'source.png', contentType: 'image/png' },
					],
					comments: [{ author: 'Reporter', createdAt: '2026-07-20T10:00:00.000Z', body: 'Stale claim' }],
					attachments: [{ name: 'evidence.txt', url: 'https://example.test/evidence.txt' }],
				}
			},
		}
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Live task',
			projectSlug: 'helm',
			prompt: 'Fallback summary',
			source: { provider: 'fake', externalId: 'task-1', url: 'https://example.test/tasks/1' },
		})
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-run-context-plan-'))
		const planningSpawner = new FakePlanningSpawner(worktreeRoot)
		const api = apiRoutes({
			config,
			configPath: 'helm.config.json',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: contextProvider as never,
			spawner: planningSpawner,
			enricher: fakeEnricher as never,
		})
		const loop = commands.createLoopItem({
			title: 'Loop does not accept Run Context revisions',
			projectSlug: 'helm',
			prdPath: 'docs/plans/loop/prd.md',
		})
		const loopRevisionRes = await api.request(`/items/${loop.id}/start`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ expectedRunContextRevision: 0 }),
		})
		assert.equal(loopRevisionRes.status, 400)
		assert.equal(db.items.get(loop.id)?.status, 'ready')

		try {
			providerFails = true
			const unseededOutageRes = await api.request(`/items/${item.id}/run-context`)
			assert.equal(unseededOutageRes.status, 502)
			providerFails = false

			const initialRes = await api.request(`/items/${item.id}/run-context`)
			assert.equal(initialRes.status, 200)
			const initial = (await initialRes.json()) as {
				data: { source: { description?: string }; document: null; revision: number }
			}
			assert.equal(initial.data.source.description, 'Original source description')
			assert.equal(initial.data.document, null)
			assert.equal(initial.data.revision, 0)

			const document = {
				version: 1,
				blocks: [{ id: 'edited', type: 'paragraph', content: [{ type: 'text', text: 'Verified context' }] }],
				markdown: 'Verified context only.',
			}
			const saveRes = await api.request(`/items/${item.id}/run-context`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ revision: 0, document }),
			})
			assert.equal(saveRes.status, 200)
			assert.equal(db.items.get(item.id)?.runContext?.markdown, 'Verified context only.')

			const plainRichRes = await api.request(`/items/${item.id}/run-context/plain`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json', 'X-Helm-Run-Context-Formats': '1,2' },
				body: JSON.stringify({ revision: 1, text: 'Must not flatten rich context' }),
			})
			assert.equal(plainRichRes.status, 409)
			assert.equal(db.items.get(item.id)?.runContext?.version, 1)

			const conflictRes = await api.request(`/items/${item.id}/run-context`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ revision: 0, document }),
			})
			assert.equal(conflictRes.status, 409)

			const planRes = await api.request(`/items/${item.id}/plan`, { method: 'POST' })
			assert.equal(planRes.status, 200)
			assert.equal(planningSpawner.calls[0]?.canonicalContext.description, 'Verified context only.')
			assert.equal(planningSpawner.calls[0]?.canonicalContext.comments, undefined)
			assert.equal(planningSpawner.calls[0]?.canonicalContext.attachments?.[0]?.name, 'evidence.txt')

			providerFails = true
			const outageLoadRes = await api.request(`/items/${item.id}/run-context`)
			assert.equal(outageLoadRes.status, 200)
			const outageLoad = (await outageLoadRes.json()) as {
				data: { source: { title: string; description?: string }; document: { markdown: string }; revision: number }
			}
			assert.deepEqual(outageLoad.data.source, { title: 'Live task' })
			assert.equal(outageLoad.data.document.markdown, 'Verified context only.')
			assert.equal(outageLoad.data.revision, 1)

			const failedReset = await api.request(`/items/${item.id}/run-context/reset`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ revision: 1 }),
			})
			assert.equal(failedReset.status, 502)
			assert.equal(db.items.get(item.id)?.runContext?.markdown, 'Verified context only.')

			providerFails = false
			description = 'Latest source description'
			const resetRes = await api.request(`/items/${item.id}/run-context/reset`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ revision: 1 }),
			})
			assert.equal(resetRes.status, 200)
			const reset = (await resetRes.json()) as {
				data: { source: { description?: string }; document: null; revision: number }
			}
			assert.equal(reset.data.source.description, 'Latest source description')
			assert.equal(reset.data.document, null)
			assert.equal(reset.data.revision, 2)
			assert.equal(db.items.get(item.id)?.runContext, null)
			assert.equal(db.items.get(item.id)?.source?.externalId, 'task-1')

			const v2Save = await api.request(`/items/${item.id}/run-context/plain`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json', 'X-Helm-Run-Context-Formats': '1,2' },
				body: JSON.stringify({ revision: 2, text: 'Plain narrative' }),
			})
			assert.equal(v2Save.status, 200)
			const v2Body = (await v2Save.json()) as {
				data: { document: { version: number; images: unknown[] }; revision: number }
			}
			assert.equal(v2Body.data.document.version, 2)
			assert.equal(v2Body.data.revision, 3)

			providerFails = true
			const legacyV2 = await api.request(`/items/${item.id}/run-context`)
			assert.equal(legacyV2.status, 409)
			const v2Retry = await api.request(`/items/${item.id}/run-context/plain`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json', 'X-Helm-Run-Context-Formats': '1,2' },
				body: JSON.stringify({ revision: 3, text: 'Updated plain narrative' }),
			})
			assert.equal(v2Retry.status, 200)
			const v2RetryBody = (await v2Retry.json()) as {
				data: { document: { version: number; text: string; images: unknown[] } }
			}
			assert.equal(v2RetryBody.data.document.text, 'Updated plain narrative')
			assert.deepEqual(v2RetryBody.data.document.images, v2Body.data.document.images)

			const genericV2 = await api.request(`/items/${item.id}/run-context`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					revision: 4,
					document: { version: 2, text: 'forbidden', images: [], updatedAt: new Date().toISOString() },
				}),
			})
			assert.equal(genericV2.status, 400)
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

test('processSolveItem hands the saved run-context narrative to the solver', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Solve edited context',
			projectSlug: 'helm',
			prompt: 'Original prompt must not reach the solver.',
		})
		commands.setRunContext(
			item.id,
			{
				version: 1,
				blocks: [{ id: 'only', type: 'paragraph', content: [{ type: 'text', text: 'Use corrected context.' }] }],
				markdown: 'Use corrected context.',
			},
			0,
		)
		const worktreeRoot = mkdtempSync(join(tmpdir(), 'helm-run-context-solve-'))
		const solver = new FakeSolveSolver(worktreeRoot)
		try {
			await processSolveItem(item.id, config, db, provider, solver)
			assert.equal(solver.calls[0]?.canonicalContext.description, 'Use corrected context.')
			assert.notEqual(solver.calls[0]?.canonicalContext.description, 'Original prompt must not reach the solver.')
		} finally {
			rmSync(worktreeRoot, { recursive: true, force: true })
		}
	})
})

// Completion regressions use request barriers rather than timing guesses.
function contextBarrier() {
	let resolve!: () => void
	const promise = new Promise<void>(done => {
		resolve = done
	})
	return { promise, resolve }
}
const contextHeaders = { 'Content-Type': 'application/json', 'X-Helm-Run-Context-Formats': '1,2' }
const contextImages = [
	{ type: 'image' as const, url: 'https://example.test/first.png', name: 'First image', contentType: 'image/png' },
	{ type: 'image' as const, url: 'https://example.test/second.jpg', name: 'Second image', contentType: 'image/jpeg' },
]

test('plain context API preserves exact ordered images, negotiates reads/reset, and refuses injection before source IO', async () => {
	await withTempDb(async db => {
		let calls = 0
		let fail = false
		const source = { title: 'Source', descriptionBlocks: contextImages }
		const commands = new ItemCommands(db.items, config)
		const item = commands.createSolveItem({
			title: 'Source',
			projectSlug: 'helm',
			source: { provider: 'fake', externalId: 'context' },
		})
		const api = apiRoutes({
			config,
			configPath: 'unused',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: {
				...provider,
				getTaskContext: async () => {
					calls++
					if (fail) throw new Error('offline')
					return source
				},
			} as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		const write = (path: string, body: unknown, method = 'PUT', headers = contextHeaders) =>
			api.request(`/items/${item.id}/${path}`, { method, headers, body: JSON.stringify(body) })
		const unchanged = () => ({ row: db.items.get(item.id), events: db.items.getEvents(item.id) })
		const initial = unchanged()
		for (const body of [
			{ revision: 0, text: 'x', images: contextImages },
			{ revision: 0, text: 'x'.repeat(200_001) },
		]) {
			assert.equal((await write('run-context/plain', body)).status, 400)
			assert.deepEqual(unchanged(), initial)
		}
		assert.equal(calls, 0)
		const first = await write('run-context/plain', { revision: 0, text: 'First draft' })
		assert.equal(first.status, 200)
		assert.deepEqual((await first.json()).data.document.images, contextImages)
		assert.equal(calls, 1)
		const saved = unchanged()
		for (const headers of [
			{ 'Content-Type': 'application/json' },
			{ ...contextHeaders, 'X-Helm-Run-Context-Formats': '1' },
		]) {
			assert.equal((await api.request(`/items/${item.id}/run-context`, { headers })).status, 409)
			assert.equal(
				(await write('run-context/reset', { revision: 1 }, 'POST', headers as typeof contextHeaders)).status,
				409,
			)
			assert.deepEqual(unchanged(), saved)
		}
		assert.equal(calls, 1, 'legacy refusal must precede provider IO')
		fail = true
		const load = await api.request(`/items/${item.id}/run-context`, { headers: contextHeaders })
		assert.equal(load.status, 200)
		assert.deepEqual((await load.json()).data.document.images, contextImages)
		assert.equal(calls, 2)
		const second = await write('run-context/plain', { revision: 1, text: 'Second draft' })
		assert.equal(second.status, 200)
		assert.deepEqual((await second.json()).data.document.images, contextImages)
		assert.equal(calls, 2, 'later v2 save must not fetch provider')
		const secondSaved = unchanged()
		assert.equal(
			(await write('run-context', { revision: 2, document: { version: 2, text: 'injected', images: [] } })).status,
			400,
		)
		assert.equal((await write('run-context/reset', { revision: 2 }, 'POST')).status, 502)
		assert.deepEqual(unchanged(), secondSaved)
		fail = false
		const reset = await write('run-context/reset', { revision: 2 }, 'POST')
		assert.equal(reset.status, 200)
		assert.deepEqual((await reset.json()).data.source.descriptionBlocks, contextImages)
		assert.equal(db.items.get(item.id)?.runContext, null)
		commands.setRunContext(item.id, { version: 1, blocks: [], markdown: 'Rich' }, 3)
		const rich = unchanged()
		const beforeRichCalls = calls
		assert.equal((await write('run-context/plain', { revision: 4, text: 'flatten' })).status, 409)
		assert.equal(calls, beforeRichCalls)
		assert.deepEqual(unchanged(), rich)
	})
})

for (const race of ['revision', 'running'] as const)
	test(`plain context first-save rechecks ${race} after source await without writes`, async () => {
		await withTempDb(async db => {
			const entered = contextBarrier()
			const release = contextBarrier()
			const commands = new ItemCommands(db.items, config)
			const item = commands.createSolveItem({
				title: 'Race',
				projectSlug: 'helm',
				source: { provider: 'fake', externalId: 'race' },
			})
			const api = apiRoutes({
				config,
				configPath: 'unused',
				db,
				queue: queue as never,
				poller: poller as never,
				provider: {
					...provider,
					getTaskContext: async () => {
						entered.resolve()
						await release.promise
						return { title: 'Race', descriptionBlocks: contextImages }
					},
				} as never,
				spawner: spawner as never,
				enricher: fakeEnricher as never,
			})
			const pending = api.request(`/items/${item.id}/run-context/plain`, {
				method: 'PUT',
				headers: contextHeaders,
				body: JSON.stringify({ revision: 0, text: 'Late' }),
			})
			await entered.promise
			if (race === 'revision') commands.setRunContext(item.id, { version: 1, blocks: [], markdown: 'Winner' }, 0)
			else commands.startItem(item.id)
			const before = { row: db.items.get(item.id), events: db.items.getEvents(item.id) }
			release.resolve()
			assert.equal((await pending).status, race === 'revision' ? 409 : 502)
			assert.deepEqual({ row: db.items.get(item.id), events: db.items.getEvents(item.id) }, before)
		})
	})

for (const admission of ['allowed', 'refused'] as const)
	test(`Start revision mismatch preserves all selections and events after ${admission} preflight`, async () => {
		await withTempDb(async db => {
			const commands = new ItemCommands(db.items, config)
			const item = commands.createSolveItem({ title: 'Guard', projectSlug: 'helm', prompt: 'Original' })
			commands.setRunContext(item.id, { version: 1, blocks: [], markdown: 'Current' }, 0)
			let preflights = 0
			let starts = 0
			const api = apiRoutes({
				config,
				configPath: 'unused',
				db,
				queue: {
					...queue,
					canProcessOneItem: () => {
						preflights++
						return admission === 'allowed' ? { ok: true } : { ok: false, status: 409, error: 'No capacity' }
					},
					processOneItem: () => {
						starts++
						return true
					},
				} as never,
				poller: poller as never,
				provider,
				spawner: spawner as never,
				enricher: fakeEnricher as never,
			})
			const before = { row: db.items.get(item.id), events: db.items.getEvents(item.id) }
			const response = await api.request(`/items/${item.id}/start`, {
				method: 'POST',
				headers: contextHeaders,
				body: JSON.stringify({
					expectedRunContextRevision: 0,
					solverAgent: 'codex',
					solverModel: 'custom-model',
					solverEffort: 'high',
					solverWorkspace: 'main',
				}),
			})
			assert.equal(response.status, 409)
			assert.equal(preflights, 1)
			assert.equal(starts, 0)
			assert.deepEqual({ row: db.items.get(item.id), events: db.items.getEvents(item.id) }, before)
		})
	})

test('plain context request retains captured profile across first-save source await', async () => {
	const root = mkdtempSync(join(tmpdir(), 'hr-ctx-'))
	let activeProfile = 'work'
	const db = new DB(join(root, 'helm.db'), () => activeProfile)
	const entered = contextBarrier()
	const release = contextBarrier()
	try {
		const commands = new ItemCommands(db.forProfile('work').items, config)
		const item = commands.createSolveItem({
			title: 'Owned',
			projectSlug: 'helm',
			source: { provider: 'fake', externalId: 'owned' },
		})
		const other = db.forProfile('profile-aaaaaaaaaaaa')
		const otherItem = new ItemCommands(other.items, config).createSolveItem({
			title: 'Other',
			projectSlug: 'helm',
			prompt: 'Other',
		})
		const beforeOther = { row: other.items.get(otherItem.id), events: other.items.getEvents(otherItem.id) }
		const api = apiRoutes({
			config,
			configPath: 'unused',
			db,
			queue: queue as never,
			poller: poller as never,
			provider: {
				...provider,
				getTaskContext: async () => {
					entered.resolve()
					await release.promise
					return { title: 'Owned', descriptionBlocks: contextImages }
				},
			} as never,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
			profileContext: {
				store: { activeProfile: () => ({ id: activeProfile }) },
			} as never,
		})
		const pending = api.request(`/items/${item.id}/run-context/plain`, {
			method: 'PUT',
			headers: contextHeaders,
			body: JSON.stringify({ revision: 0, text: 'Owner text' }),
		})
		await entered.promise
		activeProfile = 'profile-aaaaaaaaaaaa'
		release.resolve()
		assert.equal((await pending).status, 200)
		assert.equal(db.forProfile('work').items.get(item.id)?.runContextRevision, 1)
		assert.equal(other.items.get(item.id), null)
		assert.deepEqual({ row: other.items.get(otherItem.id), events: other.items.getEvents(otherItem.id) }, beforeOther)
	} finally {
		release.resolve()
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
})

for (const images of [
	[{ type: 'image', url: 42 }],
	Array.from({ length: 2001 }, () => contextImages[0]),
	[{ ...contextImages[0], name: 'x'.repeat(750_000) }],
])
	test(`plain context refuses invalid or oversized source images without dropping them (${JSON.stringify(images).length} bytes)`, async () => {
		await withTempDb(async db => {
			const commands = new ItemCommands(db.items, config)
			const item = commands.createSolveItem({
				title: 'Invalid images',
				projectSlug: 'helm',
				source: { provider: 'fake', externalId: 'invalid' },
			})
			const api = apiRoutes({
				config,
				configPath: 'unused',
				db,
				queue: queue as never,
				poller: poller as never,
				provider: {
					...provider,
					getTaskContext: async () => ({ title: 'Invalid images', descriptionBlocks: images }),
				} as never,
				spawner: spawner as never,
				enricher: fakeEnricher as never,
			})
			const before = { row: db.items.get(item.id), events: db.items.getEvents(item.id) }
			const response = await api.request(`/items/${item.id}/run-context/plain`, {
				method: 'PUT',
				headers: contextHeaders,
				body: JSON.stringify({ revision: 0, text: 'No loss' }),
			})
			assert.equal(response.status, 502)
			assert.deepEqual({ row: db.items.get(item.id), events: db.items.getEvents(item.id) }, before)
		})
	})

for (const mode of ['agent', 'loop'] as const)
	test(`planned ${mode} Start revision mismatch follows feasibility and lane preflight without execution writes`, async () => {
		await withTempDb(async db => {
			const root = mkdtempSync(join(tmpdir(), 'hr-plan-ctx-'))
			try {
				const commands = new ItemCommands(db.items, config)
				const item = commands.createSolveItem({ title: 'Planned', projectSlug: 'helm', prompt: 'Original' })
				recordPreparedPlan(commands, item.id, { worktreePath: root, branchName: 'test/plan', planDirName: 'plan' })
				mkdirSync(join(root, 'docs/plans/plan'), { recursive: true })
				writeFileSync(join(root, 'docs/plans/plan/prd.md'), '# Plan\nImplement it')
				commands.setRunContext(item.id, { version: 1, blocks: [], markdown: 'Current' }, 0)
				const lanes: unknown[] = []
				let starts = 0
				const api = apiRoutes({
					config,
					configPath: 'unused',
					db,
					queue: {
						...queue,
						canProcessOneItem: (_id: string, lane: unknown) => {
							lanes.push(lane)
							return { ok: true }
						},
						processOneItem: () => {
							starts++
							return true
						},
					} as never,
					poller: poller as never,
					provider,
					spawner: spawner as never,
					enricher: fakeEnricher as never,
				})
				const before = { row: db.items.get(item.id), events: db.items.getEvents(item.id) }
				const response = await api.request(`/items/${item.id}/start`, {
					method: 'POST',
					headers: contextHeaders,
					body: JSON.stringify({
						expectedRunContextRevision: 0,
						executionMode: mode,
						solverAgent: 'codex',
						solverModel: 'changed-model',
						solverEffort: 'high',
						solverWorkspace: 'worktree',
					}),
				})
				assert.equal(response.status, 409)
				assert.deepEqual(lanes, [mode === 'agent' ? 'solve' : 'loop'])
				assert.equal(starts, 0)
				assert.deepEqual({ row: db.items.get(item.id), events: db.items.getEvents(item.id) }, before)
			} finally {
				rmSync(root, { recursive: true, force: true })
			}
		})
	})

test('Start rejects non-solve and invalid revision fields without preflight or writes', async () => {
	await withTempDb(async db => {
		const commands = new ItemCommands(db.items, config)
		const solve = commands.createSolveItem({ title: 'Solve', projectSlug: 'helm', prompt: 'Original' })
		const loop = commands.createLoopItem({ title: 'Loop', projectSlug: 'helm', prdPath: 'plan.md' })
		let preflights = 0
		const api = apiRoutes({
			config,
			configPath: 'unused',
			db,
			queue: {
				...queue,
				canProcessOneItem: () => {
					preflights++
					return { ok: true }
				},
			} as never,
			poller: poller as never,
			provider,
			spawner: spawner as never,
			enricher: fakeEnricher as never,
		})
		for (const [item, revisions] of [
			[solve, [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0', null]],
			[loop, [0]],
		] as const) {
			const before = { row: db.items.get(item.id), events: db.items.getEvents(item.id) }
			for (const expectedRunContextRevision of revisions) {
				const response = await api.request(`/items/${item.id}/start`, {
					method: 'POST',
					headers: contextHeaders,
					body: JSON.stringify({
						expectedRunContextRevision,
						solverAgent: 'codex',
						solverModel: 'changed',
						solverWorkspace: 'main',
					}),
				})
				assert.equal(response.status, 400)
				assert.deepEqual({ row: db.items.get(item.id), events: db.items.getEvents(item.id) }, before)
			}
		}
		assert.equal(preflights, 0)
	})
})
