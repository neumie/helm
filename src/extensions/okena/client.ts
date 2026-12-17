import { existsSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { taskCancelled } from '../../util/errors.js'

interface CliConfig {
	token: string
	token_id: string
}

interface RemoteConfig {
	port: number
	pid: number
	/** The daemon's lifetime belongs to the Okena desktop app (it quits with it, idle-exits without clients). */
	ui_owned?: boolean
	local_endpoint?: {
		kind?: string
		path?: string
	}
}

interface ProfilesConfig {
	last_used?: string
	default_profile?: string
	profiles?: Array<{ id: string }>
}

export type OkenaEndpoint = { kind: 'unixSocket'; socketPath: string } | { kind: 'http'; baseUrl: string }

interface OkenaCredentials {
	token: string
	endpoint: OkenaEndpoint
	/** remote.json `pid` (0 when absent). */
	pid: number
	uiOwned: boolean
}

/** Where `/v1/stream` is for this client's profile (stream.ts), as remote.json/cli.json say right now. */
export interface OkenaStreamTarget {
	endpoint: OkenaEndpoint
	/** Only sent on TCP (a unix-socket peer is trusted without one). */
	token: string
	/** The daemon's pid (remote.json; 0 when absent): a restarted daemon is a new target. */
	pid: number
	/** remote.json `ui_owned`: a connected stream keeps such a daemon alive (see agent-dock okena-stream.ts). */
	uiOwned: boolean
}

/** How long a `kill(pid, 0)` liveness answer for remote.json's pid is reused. */
export const OKENA_PID_CHECK_MS = 3_000

/**
 * Okena's small JSON config files (profiles.json, cli.json, remote.json, workspace.json),
 * parsed once per file version: every request (the agent dock polls several per second)
 * re-reads them only when their mtime, size or inode moved (an atomic replace changes the
 * inode). A missing file or invalid JSON throws exactly like `JSON.parse(readFileSync(…))`.
 * Shared by every OkenaClient (forProfile() makes one per poll).
 */
export class OkenaConfigCache {
	private readonly files = new Map<string, { version: string; value: unknown; error?: unknown }>()
	private readonly pids = new Map<number, { alive: boolean; at: number }>()

	constructor(
		private readonly now: () => number = Date.now,
		private readonly alive: (pid: number) => boolean = pidAlive,
	) {}

	/** Parsed JSON of `path` (callers must not mutate it). Throws when missing or invalid. */
	readJson<T>(path: string): T {
		const info = statSync(path)
		const version = `${info.mtimeMs}:${info.size}:${info.ino}`
		const cached = this.files.get(path)
		if (cached?.version === version) {
			if (cached.error !== undefined) throw cached.error
			return cached.value as T
		}
		try {
			const value = JSON.parse(readFileSync(path, 'utf-8')) as unknown
			this.files.set(path, { version, value })
			return value as T
		} catch (error) {
			this.files.set(path, { version, value: undefined, error })
			throw error
		}
	}

	/** `kill(pid, 0)`, answered from cache for OKENA_PID_CHECK_MS. */
	isProcessAlive(pid: number): boolean {
		const now = this.now()
		const cached = this.pids.get(pid)
		if (cached && now - cached.at < OKENA_PID_CHECK_MS) return cached.alive
		const alive = this.alive(pid)
		if (this.pids.size > 64) this.pids.clear()
		this.pids.set(pid, { alive, at: now })
		return alive
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

const sharedConfigCache = new OkenaConfigCache()

const EXPIRED_TOKEN_HINT =
	'Okena CLI token expired or invalid. Re-register with the Okena binary’s `state` command, then retry this action; Helm reloads the token automatically.'

export class OkenaClient {
	private baseDir: string

	constructor(
		baseDir?: string,
		private readonly profileId?: string,
		private readonly config: OkenaConfigCache = sharedConfigCache,
	) {
		this.baseDir =
			baseDir ??
			(process.platform === 'darwin'
				? join(homedir(), 'Library', 'Application Support', 'okena')
				: join(homedir(), '.config', 'okena'))
	}

	/**
	 * Pin subsequent requests to the profile whose workspace owns `repoPath`.
	 * Multiple Okena profile windows can remain live at once; `last_used` only
	 * describes the most recently launched one and can disagree with the window
	 * the operator is using.
	 */
	forProject(repoPath: string): OkenaClient {
		const profilesPath = join(this.baseDir, 'profiles.json')
		try {
			const profiles = this.config.readJson<ProfilesConfig>(profilesPath)
			const ids = [
				this.profileId,
				profiles.last_used,
				profiles.default_profile,
				...(profiles.profiles ?? []).map(p => p.id),
			]
			for (const id of new Set(ids.filter((value): value is string => Boolean(value)))) {
				const workspacePath = join(this.baseDir, 'profiles', id, 'workspace.json')
				if (!existsSync(workspacePath)) continue
				const workspace = this.config.readJson<{ projects?: Array<{ path?: string }> }>(workspacePath)
				if (workspace.projects?.some(project => project.path === repoPath)) {
					return new OkenaClient(this.baseDir, id, this.config)
				}
			}
		} catch {
			// Preserve the existing active-profile behavior when registry inspection
			// is unavailable or malformed.
		}
		return this
	}

	/** Pin subsequent requests to one Okena profile id (e.g. a value from activeProfileId()). */
	forProfile(profileId: string): OkenaClient {
		return new OkenaClient(this.baseDir, profileId, this.config)
	}

	/**
	 * Every Okena profile id, the one requests go to now first (then `last_used`, the default and the
	 * rest). Empty when Okena keeps no profile registry. Several profile daemons can run at once.
	 */
	profileIds(): string[] {
		const profilesPath = join(this.baseDir, 'profiles.json')
		if (!existsSync(profilesPath)) return []
		try {
			const profiles = this.config.readJson<ProfilesConfig>(profilesPath)
			const ids = [
				this.profileId,
				profiles.last_used,
				profiles.default_profile,
				...(profiles.profiles ?? []).map(p => p.id),
			]
			return [...new Set(ids.filter((value): value is string => typeof value === 'string' && value !== ''))]
		} catch {
			return this.profileId ? [this.profileId] : []
		}
	}

	/**
	 * The Okena profile id requests currently go to: the pinned one, else
	 * profiles.json `last_used` → `default_profile`. Null when unresolvable.
	 */
	activeProfileId(): string | null {
		if (this.profileId) return this.profileId
		const profilesPath = join(this.baseDir, 'profiles.json')
		if (!existsSync(profilesPath)) return null
		try {
			const profiles = this.config.readJson<ProfilesConfig>(profilesPath)
			return profiles.last_used ?? profiles.default_profile ?? null
		} catch {
			return null
		}
	}

	/**
	 * Resolve the directory holding cli.json / remote.json.
	 *
	 * Okena keeps credentials under `profiles/<id>/`. The active profile comes
	 * from profiles.json (`last_used` → `default_profile`). Resolved per call —
	 * the active profile can change at runtime.
	 */
	private resolveConfigDir(): string | null {
		if (!existsSync(join(this.baseDir, 'profiles.json'))) return null
		const id = this.activeProfileId()
		// Mirror Okena's validate_profile_id (ids may hold Unicode letters, e.g. "práce"),
		// then make sure the joined path still lives directly under profiles/.
		if (!id || id.includes('..') || /[/\\\0]/.test(id)) return null
		const profilesDir = resolve(this.baseDir, 'profiles')
		const dir = resolve(profilesDir, id)
		if (!dir.startsWith(`${profilesDir}${sep}`)) return null
		return existsSync(dir) ? dir : null
	}

	private loadCredentials(): OkenaCredentials | null {
		const configDir = this.resolveConfigDir()
		if (!configDir) return null
		const cliPath = join(configDir, 'cli.json')
		if (!existsSync(cliPath)) return null

		let token: string
		try {
			const cli = this.config.readJson<CliConfig>(cliPath)
			token = cli.token
		} catch {
			return null
		}

		const remotePath = join(configDir, 'remote.json')
		if (!existsSync(remotePath)) return null

		try {
			const remote = this.config.readJson<RemoteConfig>(remotePath)
			if (remote.pid && !this.config.isProcessAlive(remote.pid)) return null
			const localEndpoint = remote.local_endpoint
			const endpoint: OkenaEndpoint =
				localEndpoint?.kind === 'unix_socket' && localEndpoint.path
					? { kind: 'unixSocket', socketPath: localEndpoint.path }
					: { kind: 'http', baseUrl: `http://127.0.0.1:${remote.port}` }
			return {
				token,
				endpoint,
				pid: Number.isSafeInteger(remote.pid) ? remote.pid : 0,
				uiOwned: remote.ui_owned === true,
			}
		} catch {
			return null
		}
	}

	/** The live daemon's stream endpoint for this profile, or null when Okena is not configured or not running. */
	streamTarget(): OkenaStreamTarget | null {
		const creds = this.loadCredentials()
		return creds ? { endpoint: creds.endpoint, token: creds.token, pid: creds.pid, uiOwned: creds.uiOwned } : null
	}

	async isAvailable(): Promise<boolean> {
		const creds = this.loadCredentials()
		if (!creds) return false
		try {
			const res = await requestEndpoint(creds.endpoint, '/health', { signal: AbortSignal.timeout(2000) })
			return res.ok
		} catch {
			return false
		}
	}

	private async authorizedFetch(path: string, init: RequestInit = {}, maxBytes?: number): Promise<Response> {
		const creds = this.loadCredentials()
		if (!creds) throw Object.assign(new Error('Okena not configured'), { code: OKENA_NOT_CONFIGURED })

		const send = (c: OkenaCredentials) => {
			const headers = new Headers(init.headers)
			headers.set('Authorization', `Bearer ${c.token}`)
			return requestEndpoint(c.endpoint, path, { ...init, headers }, maxBytes)
		}

		const res = await send(creds)
		if (res.status !== 401) return res

		// Token may have been refreshed externally between read and send — re-read and retry once.
		const fresh = this.loadCredentials()
		if (!fresh || fresh.token === creds.token) return res
		return send(fresh)
	}

	async action<T = unknown>(payload: Record<string, unknown>, opts: { signal?: AbortSignal } = {}): Promise<T> {
		const res = await this.authorizedFetch('/v1/actions', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			...(opts.signal ? { signal: opts.signal } : {}),
		})

		if (!res.ok) {
			if (res.status === 401) throw new Error(`Okena action failed (401): ${EXPIRED_TOKEN_HINT}`)
			const body = await res.text()
			throw new Error(`Okena action failed (${res.status}): ${body}`)
		}

		return res.json() as Promise<T>
	}

	/**
	 * Run a command in a terminal, defended against a freshly-created/auto terminal
	 * that is still initializing or carrying leftover text on its prompt line —
	 * which otherwise merges into our command (e.g. `<dir> in kcd '...'` →
	 * `command not found: in`). When `freshTerminal`, wait for the shell to settle
	 * and clear the input line with ctrl_c before running. Never pass
	 * `freshTerminal` for a REUSED terminal that may have a running agent — ctrl_c
	 * would abort it.
	 */
	async runCommand(
		terminalId: string,
		command: string,
		opts?: { freshTerminal?: boolean; signal?: AbortSignal },
	): Promise<void> {
		const signal = opts?.signal
		if (signal?.aborted) throw taskCancelled()
		if (opts?.freshTerminal) {
			// A just-spawned shell may still be sourcing its rc files (seconds under
			// load, e.g. while Okena's on_worktree_create hook runs). ctrl_c then
			// aborts the rc mid-way — PATH entries such as ~/.local/bin go missing and
			// the agent command is "not found". Wait for the first prompt to draw.
			await waitForShellOutput(this, terminalId, { signal })
			await delay(FRESH_TERMINAL_SETTLE_MS, undefined, { signal })
			if (signal?.aborted) throw taskCancelled()
			try {
				await this.action({ action: 'send_special_key', terminal_id: terminalId, key: 'ctrl_c' })
				await delay(200, undefined, { signal })
			} catch {
				// best-effort line clear
			}
		}
		if (signal?.aborted) throw taskCancelled()
		await this.action({ action: 'run_command', terminal_id: terminalId, command })
	}

	/**
	 * Read-only bounded GET of an Okena JSON route. Throws a short verbatim error
	 * on transport failure, timeout, non-2xx status, oversized body or invalid
	 * JSON; the caller validates the shape.
	 */
	getJson(path: string, opts: OkenaReadOptions = {}): Promise<unknown> {
		return this.requestJson('GET', path, undefined, opts)
	}

	/**
	 * Bounded JSON POST to an Okena route (agent-dock answers). Throws OkenaHttpError
	 * with the status and Okena's verbatim plain-text reason on non-2xx; a timeout
	 * surfaces as a `TimeoutError`/`AbortError` (the request may have landed). An
	 * empty 2xx body is null.
	 */
	postJson(path: string, body: unknown, opts: OkenaReadOptions = {}): Promise<unknown> {
		return this.requestJson('POST', path, body, opts)
	}

	private async requestJson(
		method: 'GET' | 'POST',
		path: string,
		body: unknown,
		opts: OkenaReadOptions,
	): Promise<unknown> {
		const maxBytes = opts.maxBytes ?? OKENA_READ_MAX_BYTES
		const timeout = AbortSignal.timeout(opts.timeoutMs ?? OKENA_READ_TIMEOUT_MS)
		const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
		const route = path.split('?')[0]
		const init: RequestInit =
			method === 'POST'
				? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }
				: { method, signal }
		const res = await this.authorizedFetch(path, init, maxBytes)
		const text = await readBoundedText(res, maxBytes)
		if (!res.ok) {
			if (res.status === 401)
				throw new OkenaHttpError(`Okena ${method} ${route} failed (401): ${EXPIRED_TOKEN_HINT}`, 401)
			const reason = text.slice(0, 200)
			throw new OkenaHttpError(`Okena ${method} ${route} failed (${res.status}): ${reason}`, res.status, reason)
		}
		if (method === 'POST' && !text.trim()) return null
		try {
			return JSON.parse(text) as unknown
		} catch {
			throw new Error(`Okena ${method} ${route} returned invalid JSON`)
		}
	}

	/**
	 * Answer an open Claude Remote dialog: `POST /v1/claude/terminals/{id}/dialogs/{dialog_id}`
	 * with an `ApiClaudeDecision` body, exactly as `okena claude answer` sends it. 404 = the dialog closed.
	 */
	async postClaudeDialogDecision(
		terminalId: string,
		dialogId: string,
		decision: unknown,
		opts?: OkenaReadOptions,
	): Promise<void> {
		await this.postJson(
			`/v1/claude/terminals/${encodeURIComponent(terminalId)}/dialogs/${encodeURIComponent(dialogId)}`,
			decision,
			opts,
		)
	}

	/** Prompt a Claude pane: `POST /v1/claude/terminals/{id}/prompt` `{text}` → `{delivery}` (as `okena claude prompt`). */
	async postClaudePrompt(terminalId: string, text: string, opts?: OkenaReadOptions): Promise<unknown> {
		return this.postJson(`/v1/claude/terminals/${encodeURIComponent(terminalId)}/prompt`, { text }, opts)
	}

	/** `GET /v1/state` as unvalidated JSON (bounded). */
	getStateJson(opts?: OkenaReadOptions): Promise<unknown> {
		return this.getJson('/v1/state', opts)
	}

	/**
	 * The pane running a Claude session: `GET /v1/claude/sessions/{session_id}` (as `okena claude find`) →
	 * the session detail with its `terminal_id`. 404 = no pane runs it (or Okena's hooks never saw it).
	 */
	findClaudeSession(sessionId: string, opts?: OkenaReadOptions): Promise<unknown> {
		return this.getJson(`/v1/claude/sessions/${encodeURIComponent(sessionId)}`, opts)
	}

	/** Claude Remote session detail: `GET /v1/claude/terminals/{id}` (404 = unknown terminal). */
	getClaudeSession(terminalId: string, opts?: OkenaReadOptions): Promise<unknown> {
		return this.getJson(`/v1/claude/terminals/${encodeURIComponent(terminalId)}`, opts)
	}

	/**
	 * Claude Remote transcript page. A cursor is honoured only together with the
	 * session id it came from; otherwise Okena answers a first page with reset=true.
	 */
	getClaudeTranscript(
		terminalId: string,
		query: { cursor?: number; sessionId?: string } = {},
		opts?: OkenaReadOptions,
	): Promise<unknown> {
		const params = new URLSearchParams()
		if (query.cursor !== undefined && query.sessionId) {
			params.set('cursor', String(query.cursor))
			params.set('session_id', query.sessionId)
		}
		const search = params.size > 0 ? `?${params.toString()}` : ''
		return this.getJson(`/v1/claude/terminals/${encodeURIComponent(terminalId)}/transcript${search}`, opts)
	}

	async getState(): Promise<OkenaState> {
		const res = await this.authorizedFetch('/v1/state')
		if (!res.ok) {
			if (res.status === 401) throw new Error(`Okena state failed (401): ${EXPIRED_TOKEN_HINT}`)
			throw new Error(`Okena state failed (${res.status})`)
		}
		return res.json() as Promise<OkenaState>
	}
}

/** `code` of the error a request throws when no Okena profile/credentials resolve (nothing was sent). */
export const OKENA_NOT_CONFIGURED = 'OKENA_NOT_CONFIGURED'

/** A non-2xx Okena answer; `message` keeps Okena's verbatim reason, `reason` the reason alone (its first 200 chars). */
export class OkenaHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly reason?: string,
	) {
		super(message)
		this.name = 'OkenaHttpError'
	}
}

export interface OkenaReadOptions {
	/** Response body cap; larger bodies fail the read. */
	maxBytes?: number
	timeoutMs?: number
	signal?: AbortSignal
}

const OKENA_READ_MAX_BYTES = 1024 * 1024
const OKENA_READ_TIMEOUT_MS = 5000

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
	const declared = Number(res.headers.get('content-length') ?? Number.NaN)
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel().catch(() => {})
		throw new Error(`Okena response exceeds ${maxBytes} bytes`)
	}
	if (!res.body) return ''
	const reader = res.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > maxBytes) {
			await reader.cancel().catch(() => {})
			throw new Error(`Okena response exceeds ${maxBytes} bytes`)
		}
		chunks.push(value)
	}
	return Buffer.concat(chunks).toString('utf8')
}

/** Compatibility wrapper for injected test/client doubles created before profile routing. */
export function okenaClientForProject(client: OkenaClient, repoPath: string): OkenaClient {
	const select = (client as { forProject?: (path: string) => OkenaClient }).forProject
	return typeof select === 'function' ? select.call(client, repoPath) : client
}

export type OkenaLayoutNode =
	| { type: 'terminal'; terminal_id: string | null; detached?: boolean }
	| { type: 'split'; children: OkenaLayoutNode[] }
	| { type: 'tabs'; children: OkenaLayoutNode[]; active_tab: number }

export interface OkenaState {
	projects: Array<{
		id: string
		name: string
		path: string
		layout?: OkenaLayoutNode | null
		terminal_names?: Record<string, string>
		git_status?: { branch?: string | null } | null
		worktree_info?: { parent_project_id: string } | null
		/** Optimistic `create_worktree` still checking out; no PTY is spawned yet. */
		is_creating?: boolean
	}>
}

function requestEndpoint(
	endpoint: OkenaEndpoint,
	path: string,
	init: RequestInit = {},
	maxBytes = Number.POSITIVE_INFINITY,
): Promise<Response> {
	if (endpoint.kind === 'http') return fetch(`${endpoint.baseUrl}${path}`, init)
	if (init.body !== null && init.body !== undefined && typeof init.body !== 'string') {
		return Promise.reject(new Error('Okena Unix-socket requests require a string body'))
	}

	return new Promise((resolve, reject) => {
		let settled = false
		const fail = (error: Error) => {
			if (settled) return
			settled = true
			reject(error)
		}
		const headers = Object.fromEntries(new Headers(init.headers).entries())
		const req = request(
			{
				socketPath: endpoint.socketPath,
				path,
				method: init.method ?? 'GET',
				headers,
				signal: init.signal ?? undefined,
			},
			res => {
				const chunks: Buffer[] = []
				let size = 0
				res.on('data', chunk => {
					const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
					size += bytes.length
					if (size > maxBytes) {
						fail(new Error(`Okena response exceeds ${maxBytes} bytes`))
						req.destroy()
						return
					}
					chunks.push(bytes)
				})
				res.once('aborted', () => fail(new Error('Okena Unix-socket response aborted')))
				res.once('error', fail)
				res.on('end', () => {
					if (settled) return
					settled = true
					const body = Buffer.concat(chunks)
					resolve(
						new Response(body.length > 0 ? body : null, {
							status: res.statusCode ?? 500,
							statusText: res.statusMessage,
						}),
					)
				})
			},
		)
		req.once('error', fail)
		if (init.body) req.write(init.body)
		req.end()
	})
}

const SHELL_OUTPUT_TIMEOUT_MS = 20_000
const SHELL_OUTPUT_POLL_MS = 250

/**
 * Best-effort readiness for a fresh Okena terminal: poll `read_content` until the
 * screen shows anything (the shell drew its prompt, so rc sourcing finished).
 * Okena has no shell-readiness API and a blank screen reads as "". Bounded: on
 * timeout (or a terminal Okena cannot read) the caller proceeds as before.
 * Returns whether output was seen.
 */
export async function waitForShellOutput(
	client: Pick<OkenaClient, 'action'>,
	terminalId: string,
	opts: {
		signal?: AbortSignal
		timeoutMs?: number
		pollMs?: number
		sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>
		now?: () => number
	} = {},
): Promise<boolean> {
	const now = opts.now ?? Date.now
	const sleep = opts.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }))
	const deadline = now() + (opts.timeoutMs ?? SHELL_OUTPUT_TIMEOUT_MS)
	for (;;) {
		if (opts.signal?.aborted) throw taskCancelled()
		try {
			const res = await client.action<{ content?: string }>({ action: 'read_content', terminal_id: terminalId })
			if ((res?.content ?? '').trim() !== '') return true
		} catch {
			// Not registered yet, or unreadable: keep polling until the bound.
		}
		if (now() >= deadline) return false
		await sleep(opts.pollMs ?? SHELL_OUTPUT_POLL_MS, opts.signal)
	}
}

// How long to let a freshly-created/auto okena terminal settle before typing the
// command. okena has no readiness API, so this is a fixed best-effort guard
// (paired with the ctrl_c line-clear); not worth a config knob.
const FRESH_TERMINAL_SETTLE_MS = 1500

/**
 * After an unreachable Okena at daemon startup: checks again every `everyMs` (unref'd, so it never
 * keeps the process alive) until Okena answers, then logs that it is back, once. The client already
 * re-reads its token and endpoint per call, so nothing else needs to change; this only stops the
 * startup warning from being the last word in the log. Returns a stop function.
 */
export function watchOkenaReturn(
	client: Pick<OkenaClient, 'isAvailable'>,
	onBack: () => void,
	everyMs = 30_000,
	maxChecks = 2_880,
): () => void {
	let stopped = false
	let checks = 0
	let timer: ReturnType<typeof setTimeout> | null = null
	const arm = () => {
		if (stopped || checks >= maxChecks) return
		timer = setTimeout(async () => {
			checks += 1
			const back = await client.isAvailable().catch(() => false)
			if (stopped) return
			if (back) onBack()
			else arm()
		}, everyMs)
		timer.unref?.()
	}
	arm()
	return () => {
		stopped = true
		if (timer) clearTimeout(timer)
	}
}
