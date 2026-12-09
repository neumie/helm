// What Helm sees around each topic right now: Okena worktrees whose branch matches the topic's
// `branch` links (with their status board column and whether an agent works in them), the pull
// requests those worktrees or `pr` links name (GitHub state via `gh`), and `task` links (the active
// provider, ClientCare). Kept in memory (never stored); changes worth remembering go to the topic's
// history once (dedupe keys). Read-only everywhere: no Okena action, no GitHub write, no provider
// write. Ticks never overlap, gh/provider calls are bounded per tick and cached.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { DB } from '../db/client.js'
import type { TaskProvider } from '../providers/provider.js'
import { log } from '../util/logger.js'
import {
	EMPTY_TOPIC_LIVE,
	type Topic,
	type TopicLink,
	type TopicLive,
	type TopicPullRequest,
	type TopicTask,
	type TopicWorktree,
	branchMatches,
	columnTurn,
	parsePullRequestUrl,
} from './contract.js'

const execFileAsync = promisify(execFile)

/** One Okena worktree (or project) as the observer reads it. */
export interface ObservedWorktree {
	/** Okena profile + project path: stable across ticks. */
	key: string
	name: string
	branch: string
	repo: string
	column: string | null
	working: boolean
	/** Pull requests Okena saw its agents open (claude_pr_links of its terminals). */
	pullRequests: string[]
}

export interface ObservedPullRequest {
	state: 'open' | 'merged' | 'closed' | null
	title: string
	draft: boolean
}

export interface TopicsObserverDeps {
	/** Every Okena worktree/project across Okena profiles; throws when Okena cannot be read at all. */
	worktrees?(): Promise<ObservedWorktree[]>
	pullRequest?(url: string): Promise<ObservedPullRequest | null>
	task?(id: string): Promise<{ title: string; status: string } | null>
	now?(): Date
	intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 60_000
const PR_CALLS_PER_TICK = 12
const TASK_CALLS_PER_TICK = 10
const PR_OPEN_TTL_MS = 5 * 60_000
const TASK_TTL_MS = 10 * 60_000
const PRS_PER_TOPIC = 12

interface Cached<T> {
	value: T | null
	at: number
}

export class TopicsObserver {
	private timer: NodeJS.Timeout | null = null
	private running: Promise<void> | null = null
	private stopped = true
	private soon = false
	private lastObservedAt: string | null = null
	private readonly live = new Map<number, TopicLive>()
	private readonly prs = new Map<string, Cached<ObservedPullRequest>>()
	private readonly tasks = new Map<string, Cached<{ title: string; status: string }>>()
	/** Last column seen per worktree key (process memory): a change is a history line. */
	private readonly columns = new Map<string, string | null>()
	private readonly intervalMs: number
	private readonly now: () => Date

	constructor(
		private readonly db: DB,
		private readonly deps: TopicsObserverDeps = {},
	) {
		this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
		this.now = deps.now ?? (() => new Date())
	}

	start(): void {
		if (!this.stopped) return
		this.stopped = false
		this.schedule(2_000)
	}

	async stop(): Promise<void> {
		this.stopped = true
		if (this.timer) clearTimeout(this.timer)
		this.timer = null
		await this.running?.catch(() => {})
	}

	/** Observe again soon (a link changed); coalesced, never overlaps a running tick. */
	refresh(): void {
		if (this.stopped) return
		if (this.running) {
			this.soon = true
			return
		}
		this.schedule(500)
	}

	observedAt(): string | null {
		return this.lastObservedAt
	}

	/** What the last tick saw for this topic (asks are added by the routes). */
	liveFor(topic: Topic): TopicLive {
		return this.live.get(topic.id) ?? EMPTY_TOPIC_LIVE
	}

	/** One observation pass; exposed for tests (never call it while `start()`ed). */
	async tick(): Promise<void> {
		if (this.running) return this.running
		this.running = this.observe().finally(() => {
			this.running = null
		})
		return this.running
	}

	private schedule(ms: number): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = setTimeout(() => {
			this.timer = null
			void this.tick()
				.catch(err => log.warn('topics', `Observation failed: ${err instanceof Error ? err.message : err}`))
				.finally(() => {
					if (this.stopped) return
					const next = this.soon ? 500 : this.intervalMs
					this.soon = false
					this.schedule(next)
				})
		}, ms)
		this.timer.unref?.()
	}

	private async observe(): Promise<void> {
		const at = this.now()
		const links = this.db.topics.activeLinks()
		const byTopic = new Map<number, TopicLink[]>()
		for (const link of links) byTopic.set(link.topicId, [...(byTopic.get(link.topicId) ?? []), link])
		if (byTopic.size === 0) {
			this.live.clear()
			this.lastObservedAt = at.toISOString()
			return
		}
		const unavailable: string[] = []
		let worktrees: ObservedWorktree[] = []
		const needsOkena = links.some(link => link.kind === 'branch')
		if (needsOkena) {
			try {
				worktrees = await (this.deps.worktrees ?? readOkenaWorktrees)()
			} catch {
				unavailable.push('Okena')
			}
		}
		let prCalls = 0
		let taskCalls = 0
		const nowMs = at.getTime()
		const next = new Map<number, TopicLive>()
		for (const [topicId, topicLinks] of byTopic) {
			const topicUnavailable = [...unavailable]
			const globs = topicLinks.filter(link => link.kind === 'branch').map(link => link.ref)
			const matched = worktrees.filter(worktree => globs.some(glob => branchMatches(glob, worktree.branch)))
			const liveWorktrees: TopicWorktree[] = matched.map(worktree => ({
				name: worktree.name,
				branch: worktree.branch,
				repo: worktree.repo,
				column: worktree.column,
				columnTurn: columnTurn(worktree.column),
				working: worktree.working,
			}))
			for (const worktree of matched) this.observeWorktree(topicId, worktree, at)

			const prUrls = [
				...new Set([
					...topicLinks.filter(link => link.kind === 'pr').map(link => link.ref),
					...matched.flatMap(worktree => worktree.pullRequests),
				]),
			]
				.filter(url => parsePullRequestUrl(url) !== null)
				.slice(0, PRS_PER_TOPIC)
			const pullRequests: TopicPullRequest[] = []
			let prMissing = false
			for (const url of prUrls) {
				const parts = parsePullRequestUrl(url)
				if (!parts) continue
				let cached = this.prs.get(url)
				const fresh =
					cached !== undefined &&
					cached.value !== null &&
					(cached.value.state !== 'open' || nowMs - cached.at < PR_OPEN_TTL_MS)
				if (!fresh && prCalls < PR_CALLS_PER_TICK) {
					prCalls += 1
					const value = await (this.deps.pullRequest ?? readPullRequest)(url).catch(() => null)
					if (value) {
						cached = { value, at: nowMs }
						this.prs.set(url, cached)
					}
				}
				const value = cached?.value ?? null
				if (!value) prMissing = true
				pullRequests.push({
					url,
					repo: `${parts.owner}/${parts.repo}`,
					number: parts.number,
					title: value?.title ?? '',
					state: value?.state ?? null,
					draft: value?.draft ?? false,
				})
				if (value) this.observePullRequest(topicId, url, parts.number, value, at)
			}
			if (prMissing) topicUnavailable.push('GitHub')

			const tasks: TopicTask[] = []
			let taskMissing = false
			for (const link of topicLinks.filter(item => item.kind === 'task')) {
				let cached = this.tasks.get(link.ref)
				if ((!cached || nowMs - cached.at >= TASK_TTL_MS) && taskCalls < TASK_CALLS_PER_TICK && this.deps.task) {
					taskCalls += 1
					const value = await this.deps.task(link.ref).catch(() => null)
					cached = { value: value ?? cached?.value ?? null, at: nowMs }
					this.tasks.set(link.ref, cached)
				}
				const value = cached?.value ?? null
				if (!value) taskMissing = true
				tasks.push({ id: link.ref, title: value?.title ?? link.label, status: value?.status ?? '', url: null })
				if (value?.status)
					this.db.topics.observe(
						topicId,
						{
							kind: 'task',
							text: `Task ${link.label || link.ref}: ${value.status}`,
							source: 'ClientCare',
							at: at.toISOString(),
							dedupeKey: `task:${link.ref}:status:${value.status}`,
						},
						at,
					)
			}
			if (taskMissing && this.deps.task) topicUnavailable.push('ClientCare')

			next.set(topicId, {
				worktrees: liveWorktrees,
				pullRequests,
				tasks,
				asks: 0,
				observedAt: at.toISOString(),
				unavailable: [...new Set(topicUnavailable)],
			})
		}
		this.live.clear()
		for (const [id, value] of next) this.live.set(id, value)
		this.lastObservedAt = at.toISOString()
	}

	private observeWorktree(topicId: number, worktree: ObservedWorktree, at: Date): void {
		this.db.topics.observe(
			topicId,
			{
				kind: 'worktree',
				text: `Worktree ${worktree.name} (${worktree.branch})${worktree.repo ? ` in ${worktree.repo}` : ''}`,
				source: 'Okena',
				at: at.toISOString(),
				dedupeKey: `worktree:${worktree.key}:${worktree.branch}`,
			},
			at,
		)
		const key = `${topicId}:${worktree.key}`
		const before = this.columns.get(key)
		this.columns.set(key, worktree.column)
		if (before !== undefined && before !== worktree.column && worktree.column)
			this.db.topics.observe(
				topicId,
				{
					kind: 'worktree',
					text: `Worktree ${worktree.name} moved to ${worktree.column}`,
					source: 'Okena',
					at: at.toISOString(),
					dedupeKey: `worktree:${worktree.key}:column:${worktree.column}:${at.toISOString()}`,
				},
				at,
			)
	}

	private observePullRequest(topicId: number, url: string, number: number, pr: ObservedPullRequest, at: Date): void {
		const title = pr.title ? ` ${pr.title}` : ''
		this.db.topics.observe(
			topicId,
			{
				kind: 'pr',
				text: `PR #${number}${title}`,
				source: 'GitHub',
				at: at.toISOString(),
				dedupeKey: `pr:${url}:seen`,
			},
			at,
		)
		if (pr.state === 'merged' || pr.state === 'closed')
			this.db.topics.observe(
				topicId,
				{
					kind: 'pr',
					text: `PR #${number} ${pr.state}${title}`,
					source: 'GitHub',
					at: at.toISOString(),
					dedupeKey: `pr:${url}:${pr.state}`,
				},
				at,
			)
	}
}

/** The provider read the observer uses for `task` links: title and status only. */
export function providerTaskReader(
	provider: TaskProvider,
): (id: string) => Promise<{ title: string; status: string } | null> {
	return async id => {
		const context = await provider.getTaskContext(id)
		if (!context) return null
		return { title: context.title, status: context.metadata?.status ?? '' }
	}
}

/** `gh pr view URL`: state, title, draft; null on any failure. */
export async function readPullRequest(url: string): Promise<ObservedPullRequest | null> {
	try {
		const { stdout } = await execFileAsync('gh', ['pr', 'view', url, '--json', 'state,title,isDraft'], {
			timeout: 10_000,
			maxBuffer: 256 * 1024,
			env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
		})
		const data = JSON.parse(String(stdout)) as { state?: unknown; title?: unknown; isDraft?: unknown }
		const state = typeof data.state === 'string' ? data.state.toLowerCase() : ''
		return {
			state: state === 'open' || state === 'merged' || state === 'closed' ? state : null,
			title: typeof data.title === 'string' ? data.title.slice(0, 300) : '',
			draft: data.isDraft === true,
		}
	} catch {
		return null
	}
}

function okenaBaseDir(): string {
	return process.platform === 'darwin'
		? join(homedir(), 'Library', 'Application Support', 'okena')
		: join(homedir(), '.config', 'okena')
}

async function readJsonFile(path: string, maxBytes = 1024 * 1024): Promise<unknown> {
	const text = await readFile(path, 'utf8')
	if (text.length > maxBytes) throw new Error('too large')
	return JSON.parse(text)
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** Terminal ids in an Okena layout tree. */
function layoutTerminals(node: unknown, out: string[] = [], depth = 0): string[] {
	const item = record(node)
	if (!item || depth > 32 || out.length > 64) return out
	if (typeof item.terminal_id === 'string') out.push(item.terminal_id)
	if (Array.isArray(item.children)) for (const child of item.children) layoutTerminals(child, out, depth + 1)
	return out
}

/**
 * Pure: worktrees and projects of one Okena profile's `/v1/state`, with column names from its
 * `settings.json` status board. Odd shapes are skipped, never guessed.
 */
export function okenaWorktreesFromState(
	profile: string,
	state: unknown,
	columnNames: Map<string, string>,
): ObservedWorktree[] {
	const root = record(state)
	const projects = Array.isArray(root?.projects) ? root.projects : []
	const names = new Map<string, string>()
	for (const raw of projects) {
		const project = record(raw)
		if (project && typeof project.id === 'string' && typeof project.name === 'string')
			names.set(project.id, project.name)
	}
	const prLinks = record(root?.claude_pr_links) ?? {}
	const out: ObservedWorktree[] = []
	for (const raw of projects) {
		const project = record(raw)
		if (!project || typeof project.path !== 'string' || typeof project.name !== 'string') continue
		const branch = record(project.git_status)?.branch
		if (typeof branch !== 'string' || branch === '') continue
		const parent = record(project.worktree_info)?.parent_project_id
		const status = typeof project.status === 'string' ? project.status : null
		const agents = record(project.terminal_agent_status) ?? {}
		const working = Object.values(agents).some(entry => record(entry)?.lifecycle === 'working')
		const pullRequests: string[] = []
		for (const terminal of layoutTerminals(project.layout)) {
			const list = prLinks[terminal]
			if (!Array.isArray(list)) continue
			for (const link of list) {
				const url = record(link)?.url
				if (typeof url === 'string' && parsePullRequestUrl(url) && !pullRequests.includes(url)) pullRequests.push(url)
			}
		}
		out.push({
			key: `${profile}:${project.path}`,
			name: project.name,
			branch,
			repo: typeof parent === 'string' ? (names.get(parent) ?? '') : '',
			column: status ? (columnNames.get(status) ?? null) : null,
			working,
			pullRequests: pullRequests.slice(0, 20),
		})
	}
	return out
}

/** Every Okena profile's worktrees (read-only `/v1/state` + settings.json). Throws when none answered. */
export async function readOkenaWorktrees(): Promise<ObservedWorktree[]> {
	const base = okenaBaseDir()
	const profiles = record(await readJsonFile(join(base, 'profiles.json')))
	const ids = (Array.isArray(profiles?.profiles) ? profiles.profiles : [])
		.map(item => record(item)?.id)
		.filter((id): id is string => typeof id === 'string' && /^[^/\\\0.][^/\\\0]{0,99}$/.test(id))
		.slice(0, 16)
	// Dynamic import: core code never hard-imports an extension.
	const { OkenaClient } = await import('../extensions/okena/client.js')
	const out: ObservedWorktree[] = []
	let answered = 0
	for (const id of ids) {
		try {
			const state = await new OkenaClient(base).forProfile(id).getStateJson({ timeoutMs: 4000 })
			answered += 1
			const settings = record(await readJsonFile(join(base, 'profiles', id, 'settings.json')).catch(() => null))
			const columns = new Map<string, string>()
			const board = record(settings?.status_board)
			for (const column of Array.isArray(board?.columns) ? board.columns : []) {
				const item = record(column)
				if (typeof item?.id === 'string' && typeof item.name === 'string') columns.set(item.id, item.name)
			}
			out.push(...okenaWorktreesFromState(id, state, columns))
		} catch {
			// A profile whose Okena is not running is simply not observed.
		}
	}
	if (answered === 0) throw new Error('Okena not reachable')
	return out
}
