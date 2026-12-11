// What Helm sees around each topic right now: Okena worktrees whose branch matches the topic's
// `branch` links (with their status board column and whether an agent works in them), the pull
// requests those worktrees or `pr` links name (GitHub state via `gh`), and `task` links (the active
// provider, ClientCare). Kept in memory (never stored); changes worth remembering go to the topic's
// history once (dedupe keys). Read-only everywhere: no Okena action, no GitHub write, no provider
// write. Ticks never overlap, gh/provider calls are bounded per tick and cached.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { DB } from '../db/client.js'
import type { TaskProvider } from '../providers/provider.js'
import { log } from '../util/logger.js'
import { type ClaudeTerminalReader, createClaudeTerminalReader } from './claude-session.js'
import {
	EMPTY_TOPIC_LIVE,
	type Topic,
	type TopicAgentMessage,
	type TopicLink,
	type TopicLive,
	type TopicPullRequest,
	type TopicTask,
	type TopicWorktree,
	agentMessageExcerpt,
	branchLinkMatches,
	columnTurn,
	parseBranchLink,
	parsePullRequestUrl,
} from './contract.js'

const execFileAsync = promisify(execFile)

/** One Okena worktree (or project) as the observer reads it. */
export interface ObservedWorktree {
	/** Okena profile + project path: stable across ticks. */
	key: string
	name: string
	branch: string
	/** Okena's name of the project it is a worktree of ('' for a project that is not a worktree). */
	repo: string
	/** The checkout of its repository: the parent project's path, else its own. */
	repoPath?: string
	/**
	 * What a `repo:` prefix of a `branch` link is compared with: Okena's project name and the checkout's
	 * folder name; the observer adds `owner/repo` and `repo` from its `origin` remote when a link needs them.
	 */
	repoNames?: readonly string[]
	column: string | null
	working: boolean
	/** The name of its working agent's terminal (else of its first named terminal), '' when none. */
	agent: string
	/** The Okena profile it is in (absent: older fixtures; no terminal link then). */
	profile?: string
	/**
	 * Its live terminals where an agent may be, best first: one an agent works in, then those with an
	 * agent lifecycle, then the rest (at most `AGENT_TERMINALS_MAX`). The first is "its terminal".
	 */
	terminals?: readonly string[]
	/** Pull requests Okena saw its agents open (claude_pr_links of its terminals). */
	pullRequests: string[]
}

export interface ObservedPullRequest {
	state: 'open' | 'merged' | 'closed' | null
	title: string
	draft: boolean
}

/**
 * A terminal's last agent message: its text, `null` when it has none (no assistant message yet, or the
 * terminal is not a Claude pane Okena knows). Throws when Okena could not be read.
 */
export type AgentMessageReader = (profile: string, terminalId: string) => Promise<string | null>

export interface TopicsObserverDeps {
	/** Every Okena worktree/project across Okena profiles; throws when Okena cannot be read at all. */
	worktrees?(): Promise<ObservedWorktree[]>
	/** The last agent message in an Okena terminal (default: Okena's Claude Remote transcript). */
	agentMessage?: AgentMessageReader
	pullRequest?(url: string): Promise<ObservedPullRequest | null>
	task?(id: string): Promise<{ title: string; status: string } | null>
	/** The `origin` remote URL of a checkout, null when it has none (default: `git config`). */
	remoteUrl?(repoPath: string): Promise<string | null>
	now?(): Date
	intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 60_000
/**
 * After Okena could not be read, the next ticks come sooner (then back to the interval): a daemon
 * started before Okena, or a machine too busy to answer within the timeout, must not leave every
 * topic without its agents for a whole minute or more.
 */
export const OKENA_RETRY_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000]
const PR_CALLS_PER_TICK = 12
const TASK_CALLS_PER_TICK = 10
const PR_OPEN_TTL_MS = 5 * 60_000
const TASK_TTL_MS = 10 * 60_000
const PRS_PER_TOPIC = 12
/** How long a checkout's `origin` names are reused; a remote rarely changes. */
const REMOTE_TTL_MS = 10 * 60_000
/** At most this many `git config` reads per tick (the rest keep their cached or folder names). */
const REMOTE_CALLS_PER_TICK = 16
/** At most this many transcript reads per tick (the rest keep what the last read said). */
const MESSAGE_CALLS_PER_TICK = 8
/** A worktree's terminals tried for its agent's message, best first. */
export const AGENT_TERMINALS_MAX = 3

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
	/** `owner/repo` and `repo` of each checkout's origin, by checkout path. */
	private readonly remotes = new Map<string, Cached<readonly string[]>>()
	/** Last column seen per worktree key (process memory): a change is a history line. */
	private readonly columns = new Map<string, string | null>()
	/** Each waiting worktree's last read message, by worktree key (dropped once it no longer waits). */
	private readonly messages = new Map<string, TopicAgentMessage | null>()
	private readonly intervalMs: number
	private readonly now: () => Date
	/** Consecutive ticks that could not read Okena (0 = the last one could, or none needed it). */
	private okenaFailures = 0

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
					const retry = this.okenaFailures > 0 ? OKENA_RETRY_MS[this.okenaFailures - 1] : undefined
					const next = this.soon ? 500 : Math.min(this.intervalMs, retry ?? this.intervalMs)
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
				if (this.okenaFailures > 0) log.info('topics', 'Okena readable again: topic agents are observed')
				this.okenaFailures = 0
			} catch (err) {
				unavailable.push('Okena')
				// Logged once per outage (with why), then quietly retried sooner (OKENA_RETRY_MS).
				if (this.okenaFailures === 0)
					log.warn(
						'topics',
						`Okena not readable, topic agents unknown until it is: ${err instanceof Error ? err.message : err}`,
					)
				this.okenaFailures = Math.min(this.okenaFailures + 1, OKENA_RETRY_MS.length + 1)
			}
		} else this.okenaFailures = 0
		// A `repo:` prefix may name the GitHub repository (owner/repo): read origin only when a link has one.
		if (links.some(link => link.kind === 'branch' && parseBranchLink(link.ref).repo !== null))
			worktrees = await this.withRemoteNames(worktrees, at.getTime())
		const messages = await this.agentMessages(worktrees, links)
		let prCalls = 0
		let taskCalls = 0
		const nowMs = at.getTime()
		const next = new Map<number, TopicLive>()
		for (const [topicId, topicLinks] of byTopic) {
			const globs = topicLinks.filter(link => link.kind === 'branch').map(link => link.ref)
			// Okena only matters to a topic that follows branches.
			const topicUnavailable = globs.length > 0 ? [...unavailable] : unavailable.filter(item => item !== 'Okena')
			const matched = worktrees.filter(worktree => globs.some(ref => branchLinkMatches(ref, worktree)))
			const liveWorktrees: TopicWorktree[] = matched.map(worktree => {
				const first = worktree.terminals?.[0]
				return {
					name: worktree.name,
					branch: worktree.branch,
					repo: worktree.repo,
					column: worktree.column,
					columnTurn: columnTurn(worktree.column),
					working: worktree.working,
					agent: worktree.agent,
					terminal: worktree.profile && first ? { profile: worktree.profile, id: first } : null,
					...(waitsForJakub(worktree) ? { message: messages.get(worktree.key) ?? null } : {}),
				}
			})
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

	/**
	 * The last agent message of each worktree some topic follows that waits for Jakub (bounded reads per
	 * tick; the rest keep their last read, a worktree not read yet has none). Never throws.
	 */
	private async agentMessages(
		worktrees: readonly ObservedWorktree[],
		links: readonly TopicLink[],
	): Promise<Map<string, TopicAgentMessage | null>> {
		const globs = links.filter(link => link.kind === 'branch').map(link => link.ref)
		const waiting = worktrees.filter(
			worktree => waitsForJakub(worktree) && globs.some(ref => branchLinkMatches(ref, worktree)),
		)
		const keys = new Set(waiting.map(worktree => worktree.key))
		for (const key of [...this.messages.keys()]) if (!keys.has(key)) this.messages.delete(key)
		const read = this.deps.agentMessage ?? readAgentMessage
		let calls = 0
		// Not read yet first, so a worktree that just moved to Human gets its message this tick.
		const order = [...waiting].sort((a, b) => Number(this.messages.has(a.key)) - Number(this.messages.has(b.key)))
		for (const worktree of order) {
			if (!worktree.profile || !worktree.terminals?.length) {
				this.messages.set(worktree.key, null)
				continue
			}
			let message: TopicAgentMessage | null = null
			let answered = false
			for (const terminal of worktree.terminals.slice(0, AGENT_TERMINALS_MAX)) {
				if (calls >= MESSAGE_CALLS_PER_TICK) break
				calls += 1
				try {
					const text = await read(worktree.profile, terminal)
					answered = true
					message = text === null ? null : agentMessageExcerpt(text)
					if (message) break
				} catch {
					// Unreadable this time: the next terminal, else the last read stays.
				}
			}
			if (answered) this.messages.set(worktree.key, message)
			else if (!this.messages.has(worktree.key) && calls < MESSAGE_CALLS_PER_TICK) this.messages.set(worktree.key, null)
		}
		return this.messages
	}

	/** Each worktree's repository names plus `owner/repo` and `repo` from its checkout's origin (cached, bounded). */
	private async withRemoteNames(worktrees: ObservedWorktree[], nowMs: number): Promise<ObservedWorktree[]> {
		let calls = 0
		const out: ObservedWorktree[] = []
		for (const worktree of worktrees) {
			const path = worktree.repoPath
			if (!path) {
				out.push(worktree)
				continue
			}
			let cached = this.remotes.get(path)
			if ((!cached || nowMs - cached.at >= REMOTE_TTL_MS) && calls < REMOTE_CALLS_PER_TICK) {
				calls += 1
				const url = await (this.deps.remoteUrl ?? readRemoteUrl)(path).catch(() => null)
				cached = { value: remoteRepoNames(url), at: nowMs }
				this.remotes.set(path, cached)
			}
			const extra = cached?.value ?? []
			out.push(
				extra.length === 0
					? worktree
					: { ...worktree, repoNames: [...new Set([...(worktree.repoNames ?? []), ...extra])] },
			)
		}
		return out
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

/** It sits in a column that means Jakub (Human) and no agent works in it: its agent waits for him. */
export function waitsForJakub(worktree: Pick<ObservedWorktree, 'column' | 'working'>): boolean {
	return columnTurn(worktree.column) === 'jakub' && !worktree.working
}

/**
 * Pure: the text of the last assistant entry of an Okena Claude Remote transcript page (the first page
 * is the session's end), null when it has none. Odd shapes are skipped, never guessed.
 */
export function lastAssistantText(page: unknown): string | null {
	const entries = record(page)?.entries
	if (!Array.isArray(entries)) return null
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = record(entries[index])
		if (entry?.kind === 'assistant' && typeof entry.text === 'string' && entry.text.trim() !== '') return entry.text
	}
	return null
}

let claudeTerminals: ClaudeTerminalReader | null = null

/**
 * A terminal's last agent message, read-only: Okena's Claude Remote transcript first (404 = Okena knows no
 * Claude there), else Claude Code's own transcript of the session running in that terminal
 * (`claude-session.ts`: exact pid + `OKENA_TERMINAL_ID` identity; Okena lists only sessions whose hooks
 * reach it). Throws only when neither could be read and Okena failed.
 */
export async function readAgentMessage(profile: string, terminalId: string): Promise<string | null> {
	// Dynamic import: core code never hard-imports an extension.
	const { OkenaClient } = await import('../extensions/okena/client.js')
	let okenaFailure: unknown = null
	try {
		const page = await new OkenaClient(okenaBaseDir())
			.forProfile(profile)
			.getClaudeTranscript(terminalId, {}, { timeoutMs: 4000, maxBytes: 4 * 1024 * 1024 })
		const text = lastAssistantText(page)
		if (text !== null) return text
	} catch (err) {
		if ((err as { status?: unknown }).status !== 404) okenaFailure = err
	}
	claudeTerminals ??= createClaudeTerminalReader()
	const text = await claudeTerminals.lastMessage(terminalId).catch(() => null)
	if (text !== null || okenaFailure === null) return text
	throw okenaFailure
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
	const paths = new Map<string, { name: string; path: string }>()
	for (const raw of projects) {
		const project = record(raw)
		if (project && typeof project.id === 'string' && typeof project.name === 'string') {
			names.set(project.id, project.name)
			if (typeof project.path === 'string') paths.set(project.id, { name: project.name, path: project.path })
		}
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
		const terminals = layoutTerminals(project.layout)
		const terminalNames = record(project.terminal_names) ?? {}
		const nameOf = (id: string) => {
			const name = terminalNames[id]
			if (typeof name !== 'string') return ''
			// C0/C1 control characters become spaces (no regex: biome refuses control ranges in one).
			const plain = Array.from(name, char => {
				const code = char.codePointAt(0) ?? 0
				return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : char
			}).join('')
			return plain.trim().slice(0, 80)
		}
		// The terminal an agent works in now, else one with an agent, else the first named one (live panes only).
		const agentTerminal =
			terminals.find(id => record(agents[id])?.lifecycle === 'working' && nameOf(id)) ??
			terminals.find(id => record(agents[id]) && nameOf(id)) ??
			terminals.find(id => nameOf(id))
		const lifecycle = (id: string) => record(agents[id])?.lifecycle
		const ordered = [
			...terminals.filter(id => lifecycle(id) === 'working'),
			...terminals.filter(id => record(agents[id]) && lifecycle(id) !== 'working'),
			...terminals.filter(id => !record(agents[id])),
		]
		const pullRequests: string[] = []
		for (const terminal of terminals) {
			const list = prLinks[terminal]
			if (!Array.isArray(list)) continue
			for (const link of list) {
				const url = record(link)?.url
				if (typeof url === 'string' && parsePullRequestUrl(url) && !pullRequests.includes(url)) pullRequests.push(url)
			}
		}
		const parentProject = typeof parent === 'string' ? paths.get(parent) : undefined
		const repoPath = parentProject?.path ?? project.path
		const repoNames = [parentProject?.name ?? project.name, basename(repoPath)].filter(Boolean)
		out.push({
			key: `${profile}:${project.path}`,
			name: project.name,
			branch,
			repo: typeof parent === 'string' ? (names.get(parent) ?? '') : '',
			repoPath,
			repoNames: [...new Set(repoNames)],
			column: status ? (columnNames.get(status) ?? null) : null,
			working,
			agent: agentTerminal ? nameOf(agentTerminal) : '',
			profile,
			terminals: [...new Set(ordered)].slice(0, AGENT_TERMINALS_MAX),
			pullRequests: pullRequests.slice(0, 20),
		})
	}
	return out
}

/**
 * Pure: `owner/repo` and `repo` of a remote URL (https, ssh or scp-like `git@host:owner/repo.git`, any host),
 * lowercase, `[]` when it is not one.
 */
export function remoteRepoNames(url: string | null): string[] {
	if (!url) return []
	const match = /[:/]([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(url.trim())
	if (!match?.[1] || !match[2]) return []
	const owner = match[1].toLowerCase()
	const repo = match[2].toLowerCase()
	return [`${owner}/${repo}`, repo]
}

/** A checkout's `origin` URL (read-only `git config`), null when it has none. */
async function readRemoteUrl(repoPath: string): Promise<string | null> {
	const { stdout } = await execFileAsync('git', ['config', '--get', 'remote.origin.url'], {
		cwd: repoPath,
		timeout: 3000,
		maxBuffer: 64 * 1024,
		// No inherited GIT_DIR/GIT_CONFIG_*: they could point the read at another repository.
		env: {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
			GIT_OPTIONAL_LOCKS: '0',
		},
	})
	return stdout.trim() || null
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
	let lastError = ids.length === 0 ? 'no Okena profiles' : ''
	for (const id of ids) {
		try {
			// 8 s: a swapping machine can take seconds to answer; ticks never overlap, so waiting is safe.
			const state = await new OkenaClient(base).forProfile(id).getStateJson({ timeoutMs: 8000 })
			answered += 1
			const settings = record(await readJsonFile(join(base, 'profiles', id, 'settings.json')).catch(() => null))
			const columns = new Map<string, string>()
			const board = record(settings?.status_board)
			for (const column of Array.isArray(board?.columns) ? board.columns : []) {
				const item = record(column)
				if (typeof item?.id === 'string' && typeof item.name === 'string') columns.set(item.id, item.name)
			}
			out.push(...okenaWorktreesFromState(id, state, columns))
		} catch (err) {
			// A profile whose Okena is not running is simply not observed.
			lastError = `${id}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)
		}
	}
	if (answered === 0) throw new Error(`Okena not reachable (${lastError})`)
	return out
}
