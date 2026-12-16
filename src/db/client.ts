import { AsyncLocalStorage } from 'node:async_hooks'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { LiveEventStore } from '../events/store.js'
import { OkenaTerminalStore } from '../items/okena-terminals.js'
import { ItemStore } from '../items/store.js'
import { KnowledgeStore } from '../knowledge/store.js'
import { ScheduleStore } from '../scheduled-runs/store.js'
import { SignalStore } from '../signals/store.js'
import { TopicStore } from '../topics/store.js'
import type { PollState } from '../types.js'
import { MIGRATIONS, assignMissingTopicIds } from './schema.js'

/**
 * One-way identity migration retained for pre-profile installations. New
 * profile-aware startup calls this before importing legacy profile databases.
 */
export function migrateLegacyDbFile(helmPath: string): void {
	const legacyPath = join(dirname(helmPath), 'vigil.db')
	if (!existsSync(legacyPath)) return
	if (existsSync(helmPath)) {
		console.warn(
			`[helm] Legacy ${legacyPath} present but ${helmPath} already exists — not migrating; delete or merge the legacy vigil.db manually.`,
		)
		return
	}
	console.warn(`[helm] Renaming legacy DB ${legacyPath} -> ${helmPath}`)
	renameSync(legacyPath, helmPath)
	for (const suffix of ['-wal', '-shm']) {
		if (existsSync(`${legacyPath}${suffix}`)) renameSync(`${legacyPath}${suffix}`, `${helmPath}${suffix}`)
	}
}

function currentVersion(db: Database.Database): number {
	try {
		const row = db.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number } | undefined
		return row?.v ?? 0
	} catch {
		return 0
	}
}

/** SQL changes and their version marker share one commit, including table rebuilds. */
export function migrateConnection(db: Database.Database): void {
	if (db.inTransaction) throw new Error('Schema migrations require an idle SQLite connection')
	const version = currentVersion(db)
	for (const migration of MIGRATIONS) {
		if (migration.version <= version) continue
		const foreignKeys = db.pragma('foreign_keys', { simple: true }) as number
		try {
			if (migration.disableForeignKeys) db.pragma('foreign_keys = OFF')
			db.transaction(() => {
				db.exec(migration.sql)
				migration.run?.(db)
				if (migration.disableForeignKeys && (db.pragma('foreign_key_check') as unknown[]).length > 0) {
					throw new Error(`Migration ${migration.version} foreign-key validation failed`)
				}
				db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(migration.version)
			})()
		} finally {
			if (migration.disableForeignKeys) db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
		}
	}
	// Topics an older daemon inserted into a migrated database have no readable id yet (migration 54).
	if (currentVersion(db) >= 54) db.transaction(() => assignMissingTopicIds(db))()
}

export interface LegacyProfileDatabase {
	profileId: string
	dbPath: string
}

/** Removes only a staged migration target, never one of its source databases. */
function removeTemporaryDatabase(path: string): void {
	for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
}

function removeTemporarySidecars(path: string): void {
	for (const suffix of ['-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
}

/**
 * Copy a closed rollback database and every existing SQLite sidecar before
 * SQLite opens it. ATTACHing an original WAL database can modify its shared
 * memory bookkeeping, so migration code must only ever attach this copy.
 */
function cloneLegacyDatabase(sourcePath: string, scratchDirectory: string, index: number): string {
	const clonePath = join(scratchDirectory, `legacy-${index}.db`)
	for (const suffix of ['', '-wal', '-shm']) {
		const sourceFile = `${sourcePath}${suffix}`
		if (existsSync(sourceFile)) {
			copyFileSync(sourceFile, `${clonePath}${suffix}`)
			chmodSync(`${clonePath}${suffix}`, 0o600)
		}
	}
	return clonePath
}

/**
 * Merge the closed per-profile databases used by protocol 31 into one shared
 * root database. Sources stay untouched as rollback backups. The target is
 * built and validated under a temporary name, then atomically installed.
 */
export function migrateProfileDatabasesToShared(
	sharedPath: string,
	profiles: readonly LegacyProfileDatabase[],
	activeProfileId: string,
): void {
	if (existsSync(sharedPath)) return
	const sources = profiles.filter(profile => existsSync(profile.dbPath))
	if (sources.length === 0) return
	mkdirSync(dirname(sharedPath), { recursive: true })
	const temporaryPath = `${sharedPath}.${process.pid}.profiles-migration`
	const scratchDirectory = `${temporaryPath}.sources`
	let target: Database.Database | undefined
	try {
		removeTemporaryDatabase(temporaryPath)
		rmSync(scratchDirectory, { recursive: true, force: true })
		mkdirSync(scratchDirectory, { recursive: true, mode: 0o700 })
		chmodSync(scratchDirectory, 0o700)
		target = new Database(temporaryPath)
		chmodSync(temporaryPath, 0o600)
		const migrationTarget = target
		migrationTarget.pragma('journal_mode = WAL')
		hardenSqliteFiles(temporaryPath)
		migrationTarget.pragma('foreign_keys = ON')
		migrateConnection(migrationTarget)
		for (const [index, source] of sources.entries()) {
			const alias = `legacy_${index}`
			const clonePath = cloneLegacyDatabase(source.dbPath, scratchDirectory, index)
			migrationTarget.prepare(`ATTACH DATABASE ? AS ${alias}`).run(clonePath)
			try {
				const versionRow = migrationTarget.prepare(`SELECT MAX(version) AS v FROM ${alias}.schema_version`).get() as
					| { v: number }
					| undefined
				if ((versionRow?.v ?? 0) < 25) {
					throw new Error(`Profile ${source.profileId} database is too old to import safely`)
				}
				const importProfile = migrationTarget.transaction(() => {
					const itemColumns = (migrationTarget.prepare(`PRAGMA ${alias}.table_info(items)`).all() as { name: string }[])
						.map(column => column.name)
						// Legacy profile DBs do not import knowledge tables. Never retain a
						// dangling attempt pointer into evidence that remains in the backup.
						.filter(name => name !== 'profile_id' && name !== 'knowledge_snapshot_id')
					const collision = migrationTarget
						.prepare(`SELECT id FROM items WHERE id IN (SELECT id FROM ${alias}.items) LIMIT 1`)
						.get() as { id: string } | undefined
					if (collision) throw new Error(`Item id collision while importing profiles: ${collision.id}`)
					const quotedItems = itemColumns.map(name => `"${name}"`).join(', ')
					migrationTarget
						.prepare(`INSERT INTO items (${quotedItems}, profile_id) SELECT ${quotedItems}, ? FROM ${alias}.items`)
						.run(source.profileId)
					migrationTarget
						.prepare(
							`INSERT INTO item_events (profile_id, item_id, event_type, payload, created_at)
							 SELECT ?, item_id, event_type, payload, created_at FROM ${alias}.item_events ORDER BY id`,
						)
						.run(source.profileId)
					const pollColumns = migrationTarget.prepare(`PRAGMA ${alias}.table_info(poll_state)`).all() as {
						name: string
					}[]
					const hasProfilePollState = pollColumns.some(column => column.name === 'profile_id')
					migrationTarget
						.prepare(
							hasProfilePollState
								? `INSERT OR REPLACE INTO poll_state (profile_id, project_slug, last_poll_at, last_task_seen)
								   SELECT ?, project_slug, last_poll_at, last_task_seen FROM ${alias}.poll_state WHERE profile_id = ?`
								: `INSERT OR REPLACE INTO poll_state (profile_id, project_slug, last_poll_at, last_task_seen)
								   SELECT ?, project_slug, last_poll_at, last_task_seen FROM ${alias}.poll_state`,
						)
						.run(...(hasProfilePollState ? [source.profileId, source.profileId] : [source.profileId]))
					if (source.profileId === activeProfileId) {
						migrationTarget.prepare(`INSERT OR REPLACE INTO app_state SELECT * FROM ${alias}.app_state`).run()
					}
				})
				importProfile()
			} finally {
				migrationTarget.prepare(`DETACH DATABASE ${alias}`).run()
			}
		}
		const integrity = migrationTarget.pragma('integrity_check') as { integrity_check: string }[]
		if (integrity.some(row => row.integrity_check !== 'ok'))
			throw new Error('Shared profile database integrity check failed')
		const foreignKeys = migrationTarget.pragma('foreign_key_check') as unknown[]
		if (foreignKeys.length > 0) throw new Error('Shared profile database foreign-key validation failed')
		migrationTarget.pragma('wal_checkpoint(TRUNCATE)')
		migrationTarget.close()
		removeTemporarySidecars(temporaryPath)
		renameSync(temporaryPath, sharedPath)
	} catch (err) {
		try {
			if (target?.open) target.close()
		} finally {
			removeTemporaryDatabase(temporaryPath)
		}
		throw err
	} finally {
		rmSync(scratchDirectory, { recursive: true, force: true })
	}
}

function assertSafePrivateDatabaseFile(path: string): void {
	if (!existsSync(path)) return
	const stat = lstatSync(path)
	const uid = process.getuid?.()
	if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || uid === undefined || stat.uid !== uid) {
		throw new Error('Helm database must be an owned, single-link regular file')
	}
	chmodSync(path, 0o600)
}

function hardenSqliteFiles(path: string): void {
	for (const suffix of ['', '-wal', '-shm']) {
		const file = `${path}${suffix}`
		if (!existsSync(file)) continue
		const stat = lstatSync(file)
		const uid = process.getuid?.()
		if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || uid === undefined || stat.uid !== uid) {
			throw new Error('Helm SQLite state file is unsafe')
		}
		chmodSync(file, 0o600)
	}
}

type ProfileSelector = string | (() => string)

/** One SQLite connection with cheap profile-bound views over Item/poll state. */
export class DB {
	private readonly db: Database.Database
	private readonly ownsConnection: boolean
	readonly items: ItemStore
	/** Profile-bound immutable context evidence and Hold delivery outbox. */
	readonly knowledge: KnowledgeStore
	/** Profile-bound scheduled-run persistence; never use it as an Item store. */
	readonly schedules: ScheduleStore
	/** Global Signals threads, change log and source health: one inbox across every profile. */
	readonly signals: SignalStore
	/** Global Topics (long-running work: state, questions, decisions, links, history). */
	readonly topics: TopicStore
	/** Global live event feed (`GET /api/events`); Signals and Topics append to it in their writes. */
	readonly events: LiveEventStore
	/** Profile-bound Item → Okena terminal ownership, by terminal id (never by terminal name). */
	readonly okenaTerminals: OkenaTerminalStore

	constructor(
		dbPath?: string,
		private readonly profile: ProfileSelector = 'work',
		connection?: Database.Database,
		private readonly requestProfile = new AsyncLocalStorage<string>(),
	) {
		const path = dbPath ?? resolve(process.cwd(), 'helm.db')
		if (!dbPath && !connection) migrateLegacyDbFile(path)
		if (!connection) assertSafePrivateDatabaseFile(path)
		this.db = connection ?? new Database(path)
		this.ownsConnection = connection === undefined
		if (this.ownsConnection) {
			chmodSync(path, 0o600)
			this.db.pragma('journal_mode = WAL')
			this.db.pragma('foreign_keys = ON')
			migrateConnection(this.db)
			hardenSqliteFiles(path)
		}
		this.items = new ItemStore(this.db, () => this.profileId)
		this.knowledge = new KnowledgeStore(this.db, () => this.profileId)
		this.schedules = new ScheduleStore(this.db, () => this.profileId)
		this.events = new LiveEventStore(this.db)
		this.signals = new SignalStore(this.db, this.events)
		this.topics = new TopicStore(this.db, this.events)
		this.okenaTerminals = new OkenaTerminalStore(this.db, () => this.profileId)
	}

	private get profileId(): string {
		if (typeof this.profile === 'string') return this.profile
		return this.requestProfile.getStore() ?? this.profile()
	}

	/** Profile captured by the current async request/job scope. */
	currentProfileId(): string {
		return this.profileId
	}

	/** Immutable tenant scope for an async job that must survive UI activation. */
	forProfile(profileId: string): DB {
		return new DB(undefined, profileId, this.db, this.requestProfile)
	}

	/** Capture one tenant for the complete async lifetime of an API request. */
	runInProfile<T>(profileId: string, operation: () => T): T {
		return this.requestProfile.run(profileId, operation)
	}

	getPollState(projectSlug: string): PollState | null {
		const row = this.db
			.prepare('SELECT * FROM poll_state WHERE profile_id = ? AND project_slug = ?')
			.get(this.profileId, projectSlug) as Record<string, unknown> | undefined
		if (!row) return null
		return {
			projectSlug: row.project_slug as string,
			lastPollAt: row.last_poll_at as string,
			lastTaskSeen: (row.last_task_seen as string) ?? null,
		}
	}

	updatePollState(projectSlug: string, lastPollAt: string, lastTaskSeen: string | null): void {
		this.db
			.prepare(
				'INSERT OR REPLACE INTO poll_state (profile_id, project_slug, last_poll_at, last_task_seen) VALUES (?, ?, ?, ?)',
			)
			.run(this.profileId, projectSlug, lastPollAt, lastTaskSeen)
	}

	// Daemon-global state (pause/restart safety), deliberately not tenant scoped.
	getAppState(key: string): string | null {
		const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined
		return row?.value ?? null
	}

	setAppState(key: string, value: string): void {
		this.db.prepare('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)').run(key, value)
	}

	close(): void {
		if (this.ownsConnection) this.db.close()
	}
}
