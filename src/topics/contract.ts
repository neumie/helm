// Topics (Témata): long-running work such as Údržba with its state, next step, whose move it is,
// open questions, decisions, links and history. Global like Signals (one list across every Helm
// profile), stored in Helm's DB; the vault gets a generated copy (mirror.ts). docs/plans/topics/proposal.md.
// Import-light: the CLI, the daemon and (type-only) the renderer share it.
import { z } from 'zod'
import { SIGNAL_TERMINAL_ID, SIGNAL_TOPIC_SLUG, signalAskLinkUrl } from '../signals/contract.js'

export const TOPIC_STATUSES = ['active', 'paused', 'done'] as const
export type TopicStatus = (typeof TOPIC_STATUSES)[number]

/** A topic's status in the UI's words: a done topic reads "Closed". */
export const TOPIC_STATUS_WORD: Record<TopicStatus, string> = { active: 'Active', paused: 'Paused', done: 'Closed' }

/**
 * The history line (and `topic.status` live event text) of a status change: "Topic closed",
 * "Topic reopened", "Topic paused", "Topic resumed". Who did it is the entry's source.
 */
export function topicStatusChange(from: TopicStatus, to: TopicStatus): string {
	if (to === 'done') return 'Topic closed'
	if (from === 'done') return to === 'paused' ? 'Topic reopened, paused' : 'Topic reopened'
	return to === 'paused' ? 'Topic paused' : 'Topic resumed'
}

/** The longest snooze: a topic snoozed for longer than this should be paused (it has no date) instead. */
export const TOPIC_SNOOZE_MAX_DAYS = 366

const snoozeDayFormat = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })

/** When a snoozed topic comes back, in words: "Fri 12 Dec" (the daemon's local day). */
export function snoozeDay(iso: string): string {
	const at = Date.parse(iso)
	return Number.isFinite(at) ? snoozeDayFormat.format(new Date(at)) : iso
}

/**
 * Whether `until` is a time a topic may be snoozed to: a valid ISO time after `now`, at most
 * TOPIC_SNOOZE_MAX_DAYS ahead. Returns the reason it is not, else null.
 */
export function snoozeRefusal(until: string, now: Date): string | null {
	const at = Date.parse(until)
	if (!Number.isFinite(at)) return 'Snooze until: not a time'
	if (at <= now.getTime()) return 'Snooze until: that time has passed'
	if (at - now.getTime() > TOPIC_SNOOZE_MAX_DAYS * 24 * 60 * 60 * 1000)
		return `Snooze until: at most ${TOPIC_SNOOZE_MAX_DAYS} days ahead; pause the topic instead`
	return null
}

/** Whose move it is in the whole topic. */
export const TOPIC_TURNS = ['jakub', 'agent', 'others', 'idle'] as const
export type TopicTurn = (typeof TOPIC_TURNS)[number]

/** Who a question waits on: Jakub, or someone outside (the client, a colleague). */
export const TOPIC_QUESTION_FOR = ['jakub', 'others'] as const
export type TopicQuestionFor = (typeof TOPIC_QUESTION_FOR)[number]

export const TOPIC_QUESTION_STATES = ['open', 'answered', 'dropped'] as const
export type TopicQuestionState = (typeof TOPIC_QUESTION_STATES)[number]

/**
 * A link from a topic to work Helm can follow: `branch` = a branch glob matched against Okena worktrees
 * (`repo:glob` or `owner/repo:glob` limits it to one repository),
 * `pr` = a GitHub pull request URL, `task` = a ClientCare (provider) task id, `meeting` = a meeting a
 * dispatcher recorded (title + optional URL), `doc` = a file path (vault note, spec), `url` = any web link.
 */
export const TOPIC_LINK_KINDS = ['branch', 'pr', 'task', 'meeting', 'doc', 'url'] as const
export type TopicLinkKind = (typeof TOPIC_LINK_KINDS)[number]

/** Kinds of history entries; the timeline filter groups them (decisions, meetings, agents, tasks). */
export const TOPIC_EVENT_KINDS = [
	'created',
	'note',
	'state',
	'next',
	'question',
	'answer',
	'decision',
	'link',
	'meeting',
	'agent',
	'worktree',
	'pr',
	'task',
] as const
export type TopicEventKind = (typeof TOPIC_EVENT_KINDS)[number]

/** Kinds a caller may log by hand (`helm topic log --kind`). The rest come from the matching command. */
export const TOPIC_LOG_KINDS = ['note', 'meeting', 'agent'] as const
export type TopicLogKind = (typeof TOPIC_LOG_KINDS)[number]

/** A topic's slug: lowercase kebab-case, 1–48 characters. Also the mirror's file name. */
export const TOPIC_SLUG = SIGNAL_TOPIC_SLUG

export const TOPIC_LIMITS = {
	title: 120,
	area: 60,
	state: 2000,
	stateLines: 20,
	next: 500,
	waitingOn: 60,
	/** A question is read whole on the topic page and in its Signals ask (a table + recommendation fits). */
	question: 8000,
	questionLines: 200,
	/**
	 * A question repeated as context (a decision's question, the question in a history row): its
	 * opening only, so a long question is not copied into every answer and decision.
	 */
	questionContext: 1000,
	questionContextLines: 12,
	answer: 2000,
	answerLines: 40,
	source: 120,
	by: 80,
	decision: 1000,
	decisionLines: 12,
	linkRef: 2048,
	linkLabel: 200,
	/** References (`helm topic ask --link`) one question carries; also the Signals ask's link cap. */
	questionLinks: 8,
	eventText: 1000,
	eventLines: 20,
	/** Not-done topics; a new one beyond it is refused (a looping agent must not flood the list). */
	openTopics: 200,
	/** Open questions per topic. */
	openQuestions: 100,
	links: 100,
	/** History rows kept per topic (oldest pruned). */
	events: 2000,
	/** History rows a detail read returns. */
	eventsShown: 300,
	/** Decisions a detail read returns (newest first). */
	decisionsShown: 200,
	/** Answered/dropped questions a detail read returns besides every open one. */
	resolvedQuestionsShown: 50,
	/** A visual's one-line label (docs/plans/topics/visuals.md). */
	visualLabel: 200,
	/** A visual's key (`TOPIC_VISUAL_KEY`): a later visual with the same key replaces the older one. */
	visualKey: 64,
	/** Shown (not hidden) visuals per topic; one more is refused: hide or replace one. */
	visuals: 40,
	/** Visual rows kept per topic: the oldest hidden ones beyond it are deleted with their files. */
	visualsKept: 120,
	/** Hidden visuals a detail read returns besides every shown one (newest first). */
	hiddenVisualsShown: 30,
	/** Shown visuals per question. */
	questionVisuals: 8,
	/** An image's size (bytes) and pixels (width × height). */
	imageBytes: 10 * 1024 * 1024,
	imagePixels: 40_000_000,
} as const

export interface Topic {
	id: number
	slug: string
	/**
	 * Its readable id `HELM·7` (topic-id.ts, D46): the area's code when it was created and its number under
	 * that code. Never changes, not even when the topic moves to another area.
	 */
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
	 * question for Jakub arrives; null = not snoozed (a plain pause stays until resumed).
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
	/** The Okena terminal of the agent waiting on it (`helm topic ask --terminal`): the answer is typed there. */
	terminal: string | null
	/** How the answer reached that terminal; null when nothing is (or was) delivered. */
	delivery: TopicQuestionDelivery | null
	/**
	 * What to look at before answering (`helm topic ask --link URL --link-label T`): Storybook stories,
	 * a spec, a pull request. Credential-free http(s) URLs only (`signalAskLinkUrl`), shown under the
	 * question and carried to its Signals ask; [] when none.
	 */
	links: TopicQuestionLink[]
}

/** One reference of a question: an http(s) URL and its one-line label ('' = show the URL). */
export interface TopicQuestionLink {
	url: string
	label: string
}

/**
 * Typing an answer into the asking agent's terminal: `pending` (waiting, or retrying after Okena
 * refused), `sending`, then `delivered` (typed in), `queued` (Okena holds it until the agent's turn
 * ends), `failed` (never reached it: `detail` says why) or `unconfirmed` (may or may not have).
 */
export const TOPIC_DELIVERY_STATES = ['pending', 'sending', 'delivered', 'queued', 'failed', 'unconfirmed'] as const
export type TopicDeliveryState = (typeof TOPIC_DELIVERY_STATES)[number]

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
	/**
	 * What was being decided, the question it answers ('' = not said: every decision recorded before
	 * migration 53). Taken from the topic question when `questionId` is set and nothing else was given.
	 */
	question: string
	/** The topic question this decision settles, null when none. */
	questionId: number | null
	/** Who decided ("Jakub"); '' = whoever recorded it (`by`). */
	decidedBy: string
	/** Who recorded it (an agent's name, or Jakub when written in Helm). */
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

/**
 * Visuals agents attach to a topic or one of its questions (docs/plans/topics/visuals.md): an `image` (a PNG,
 * JPEG or WebP screenshot whose bytes Helm keeps) or a `page` (a live web page the desktop embeds, on the embed
 * allowlist, src/topics/embed-policy.ts).
 */
export const TOPIC_VISUAL_KINDS = ['image', 'page'] as const
export type TopicVisualKind = (typeof TOPIC_VISUAL_KINDS)[number]
export const TOPIC_IMAGE_TYPES = ['png', 'jpeg', 'webp'] as const
export type TopicImageType = (typeof TOPIC_IMAGE_TYPES)[number]

/** A visual's key as given (stored lowercase): a later visual with the same key replaces the older one. */
export const TOPIC_VISUAL_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/i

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

export interface TopicEvent {
	id: number
	topicId: number
	at: string
	kind: TopicEventKind
	text: string
	/**
	 * What an answer or a decision replies to: the question ('' when none, and for every entry before
	 * migration 53, whose answer text reads "question → answer"). Shown dim above the text.
	 */
	context: string
	/** Who or what: an agent's name, Jakub, Okena, GitHub, ClientCare. */
	source: string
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
	/**
	 * The Okena terminal its agent runs in, where "Show in Okena" goes (Okena profile + terminal id),
	 * null when it has none. Older daemons omit it.
	 */
	terminal?: TopicWorktreeTerminal | null
	/**
	 * While it sits in a column that means Jakub and no agent works in it: the agent's last message in
	 * its terminal (Okena Claude Remote transcript), so the page says what the agent waits for. Null when
	 * it could not be read (not a Claude pane, Okena unreachable, nothing said yet): the page still says
	 * the agent waits and links the terminal. Absent otherwise and from older daemons.
	 */
	message?: TopicAgentMessage | null
}

export interface TopicWorktreeTerminal {
	/** Okena profile id. */
	profile: string
	/** Okena terminal id. */
	id: string
}

/** An agent's last message, as Markdown (untrusted agent text), its end kept within `AGENT_MESSAGE_LIMITS`. */
export interface TopicAgentMessage {
	text: string
	/** An earlier part was left out (it is in the terminal). */
	clipped: boolean
}

/**
 * How much of an agent's last message a topic page shows: its end (where an agent says what it needs),
 * whole paragraphs where they fit.
 */
export const AGENT_MESSAGE_LIMITS = { chars: 1500, lines: 24 } as const

/**
 * Pure: the end of an agent's message within `AGENT_MESSAGE_LIMITS`, null when it says nothing. Controls
 * (but tab and newline) are dropped; whole lines are kept, starting at a paragraph where one fits (so a
 * table or list is never cut in its middle unless it alone is too long); a start inside a fenced code
 * block reopens the fence.
 */
export function agentMessageExcerpt(raw: string): TopicAgentMessage | null {
	const plain = Array.from(raw.replace(/\r\n?/g, '\n'), char => {
		const code = char.codePointAt(0) ?? 0
		if (char === '\n' || char === '\t') return char
		return code < 0x20 || (code >= 0x7f && code <= 0x9f) || /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(char)
			? ''
			: char
	}).join('')
	const text = plain.replace(/\n{3,}/g, '\n\n').trim()
	if (text === '') return null
	const { chars, lines: maxLines } = AGENT_MESSAGE_LIMITS
	const lines = text.split('\n')
	if (text.length <= chars && lines.length <= maxLines) return { text, clipped: false }
	// The first line from which the rest fits.
	let start = lines.length
	let size = 0
	while (start > 0) {
		const next = size + (lines[start - 1] ?? '').length + 1
		if (next > chars || lines.length - (start - 1) > maxLines) break
		size = next
		start -= 1
	}
	if (start === lines.length) {
		// One last line longer than the whole bound: its end, from a word.
		const last = lines.at(-1) ?? ''
		const tail = last.slice(last.length - chars + 1)
		const space = tail.indexOf(' ')
		return { text: space > 0 && space < 80 ? tail.slice(space + 1) : tail, clipped: true }
	}
	// Start at a paragraph when one begins within what fits, and never with blank lines.
	if ((lines[start - 1] ?? '').trim() !== '') {
		const blank = lines.findIndex((line, index) => index >= start && index < lines.length - 1 && line.trim() === '')
		if (blank !== -1) start = blank + 1
	}
	while (start < lines.length - 1 && (lines[start] ?? '').trim() === '') start += 1
	const kept = lines.slice(start)
	// Inside a fenced code block: its opening line goes first again.
	let fence: { mark: string; size: number; line: string } | null = null
	for (const line of lines.slice(0, start)) {
		const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
		const run = match?.[1]
		if (!run) continue
		if (fence === null) fence = { mark: run.charAt(0), size: run.length, line: line.trim() }
		else if (run.charAt(0) === fence.mark && run.length >= fence.size && (match[2] ?? '').trim() === '') fence = null
	}
	return { text: (fence ? [fence.line, ...kept] : kept).join('\n'), clipped: true }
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
	/** Newest first: every shown visual and the newest `TOPIC_LIMITS.hiddenVisualsShown` hidden ones. */
	visuals: TopicVisual[]
}

export interface TopicsSnapshot {
	topics: TopicSummary[]
	observedAt: string | null
}

/** One topic `GET /api/topics/find` found (search.ts), best first. */
export interface TopicFindHit {
	slug: string
	/** Where it matched: its id, a question's number, or the field its words were in. */
	field: 'id' | 'question-id' | 'title' | 'slug' | 'area' | 'next' | 'state' | 'question'
	/** The question the query named or matched (its text at most `TOPIC_FIND_QUESTION_TEXT`); null otherwise. */
	question: Pick<TopicQuestion, 'id' | 'text' | 'state' | 'for'> | null
}

export interface TopicFindResult {
	query: string
	hits: TopicFindHit[]
}

/** How much of a found question's text a find result carries (the list shows its first line). */
export const TOPIC_FIND_QUESTION_TEXT = 400

export const EMPTY_TOPIC_LIVE: TopicLive = {
	worktrees: [],
	pullRequests: [],
	tasks: [],
	asks: 0,
	observedAt: null,
	unavailable: [],
}

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`
}

/**
 * Whose move it is. Unless set by hand, the first rule that holds: Jakub (an open question for him,
 * an open Signals ask of the topic, a worktree in a column that means him), an agent (a worktree in an
 * agent column, an agent working in one), others (an open question for others, `waitingOn`), else idle.
 */
export function deriveTurn(input: {
	override: TopicTurn | null
	status: TopicStatus
	/** A paused topic's snooze end, if any: it reads "Snoozed until Fri 12 Dec" instead of "Paused". */
	snoozedUntil?: string | null
	questionsForJakub: number
	questionsForOthers: number
	waitingOn: string
	asks: number
	worktrees: readonly (Pick<TopicWorktree, 'columnTurn' | 'working'> & Partial<Pick<TopicWorktree, 'agent' | 'name'>>)[]
	/** The topic follows branches but Okena could not be read: never claim nobody works on it. */
	agentsUnknown?: boolean
}): TopicTurnView {
	const mine = input.worktrees.filter(worktree => worktree.columnTurn === 'jakub').length
	const agentTrees = input.worktrees.filter(worktree => worktree.working || worktree.columnTurn === 'agent')
	const agents = agentTrees.length
	const working = agentTrees.filter(worktree => worktree.working).length
	// A closed topic is nobody's move, whatever was set by hand while it was open.
	if (input.status === 'done') return { turn: 'idle', text: 'Closed', manual: false }
	if (input.override) {
		const text =
			input.override === 'jakub'
				? 'You'
				: input.override === 'agent'
					? 'Agent'
					: input.override === 'others'
						? input.waitingOn
							? `Waiting on ${input.waitingOn}`
							: 'Waiting on others'
						: 'Quiet'
		return { turn: input.override, text, manual: true }
	}
	const you: string[] = []
	if (input.questionsForJakub > 0) you.push(plural(input.questionsForJakub, 'question', 'questions'))
	if (input.asks > 0) you.push(plural(input.asks, 'ask', 'asks'))
	if (mine > 0) you.push(plural(mine, 'worktree', 'worktrees'))
	if (you.length > 0) return { turn: 'jakub', text: `You: ${you.join(', ')}`, manual: false }
	if (agents > 0) {
		// Who: the terminal the agent works in (Okena's name, e.g. "Helm akce témat"), else the worktree.
		const only = agentTrees[0]
		const who = agents === 1 && only ? (only.agent || only.name || '').trim() : ''
		const text =
			agents > 1
				? working > 0
					? `${plural(working, 'agent', 'agents')} working`
					: `Agents in ${agents} worktrees`
				: working > 0
					? 'Agent working'
					: "Agent's move"
		return { turn: 'agent', text: who ? `${text} · ${who}` : text, manual: false }
	}
	if (input.questionsForOthers > 0 || input.waitingOn) {
		const on = input.waitingOn ? `Waiting on ${input.waitingOn}` : 'Waiting'
		const what = input.questionsForOthers > 0 ? `: ${plural(input.questionsForOthers, 'question', 'questions')}` : ''
		return { turn: 'others', text: `${on}${what}`, manual: false }
	}
	if (input.agentsUnknown) return { turn: 'idle', text: 'Agent state unavailable', manual: false }
	if (input.status === 'paused')
		return {
			turn: 'idle',
			text: input.snoozedUntil ? `Snoozed until ${snoozeDay(input.snoozedUntil)}` : 'Paused',
			manual: false,
		}
	return { turn: 'idle', text: 'Quiet', manual: false }
}

/**
 * What an Okena status board column means for a topic, by its name: Human → Jakub; Agent and
 * Deploying → an agent; On hold → others; Done or any other name → nothing.
 */
export function columnTurn(column: string | null | undefined): TopicTurn | null {
	const name = (column ?? '').trim().toLowerCase()
	if (name === 'human') return 'jakub'
	if (name === 'agent' || name === 'deploying') return 'agent'
	if (name === 'on hold') return 'others'
	return null
}

/**
 * A `branch` link's parts: an optional repository and the branch glob. `crane-rental:chore/x` and
 * `contember-external/crane-rental:*udrzba*` follow only that repository's worktrees; a ref with no `:`
 * (git refuses `:` in branch names) follows the glob in every repository, as before.
 */
export function parseBranchLink(ref: string): { repo: string | null; glob: string } {
	const colon = ref.indexOf(':')
	return colon === -1 ? { repo: null, glob: ref } : { repo: ref.slice(0, colon), glob: ref.slice(colon + 1) }
}

/** A repository prefix of a `branch` link: a name or owner/name, `*`/`?` allowed. */
const BRANCH_LINK_REPO = /^[A-Za-z0-9._*?-]{1,100}(\/[A-Za-z0-9._*?-]{1,100})?$/

/**
 * Whether a `branch` link follows a worktree: the glob matches its branch and, when the link names a
 * repository, one of the worktree's repository names matches it (case-insensitive; a name with `/` is
 * compared with `owner/repo` names only, one without with the plain names).
 */
export function branchLinkMatches(ref: string, worktree: { branch: string; repoNames?: readonly string[] }): boolean {
	const { repo, glob } = parseBranchLink(ref)
	if (!branchMatches(glob, worktree.branch)) return false
	if (repo === null) return true
	const want = repo.toLowerCase()
	const owned = want.includes('/')
	return (worktree.repoNames ?? []).some(
		name => name.includes('/') === owned && branchMatches(want, name.toLowerCase()),
	)
}

/** Match a branch glob (`*` = any run, `?` = one character; case-sensitive) against a branch. */
export function branchMatches(glob: string, branch: string): boolean {
	if (glob === '' || branch === '' || glob.length > 255 || branch.length > 255) return false
	// Greedy matcher that backtracks only to the last `*`: O(glob × branch), never exponential
	// (a regex with several `.*` can backtrack exponentially on a long branch name).
	const g = [...glob]
	const b = [...branch]
	let gi = 0
	let bi = 0
	let star = -1
	let mark = 0
	while (bi < b.length) {
		if (gi < g.length && (g[gi] === '?' || (g[gi] !== '*' && g[gi] === b[bi]))) {
			gi += 1
			bi += 1
		} else if (gi < g.length && g[gi] === '*') {
			star = gi
			mark = bi
			gi += 1
		} else if (star !== -1) {
			gi = star + 1
			mark += 1
			bi = mark
		} else return false
	}
	while (gi < g.length && g[gi] === '*') gi += 1
	return gi === g.length
}

const GITHUB_PR = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,9})\/?$/

/** A GitHub pull request URL's parts, or null. */
export function parsePullRequestUrl(url: string): { owner: string; repo: string; number: number } | null {
	const match = GITHUB_PR.exec(url)
	if (!match?.[1] || !match[2] || !match[3]) return null
	return { owner: match[1], repo: match[2], number: Number(match[3]) }
}

/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/

/**
 * A link's ref as stored, or null when it is not one: `branch` a glob of branch characters plus `*`/`?`,
 * optionally after `repo:` or `owner/repo:` (parseBranchLink);
 * `pr` a github.com pull request URL; `task` a provider task id; `url` an absolute http(s) link without
 * credentials; `doc` and `meeting` one line of text (a path, a meeting title or link).
 */
export function cleanTopicLinkRef(kind: TopicLinkKind, ref: string): string | null {
	const value = ref.trim()
	if (value === '' || value.length > TOPIC_LIMITS.linkRef || BIDI.test(value)) return null
	// biome-ignore lint/suspicious/noControlCharactersInRegex: a ref with controls is refused
	if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null
	switch (kind) {
		case 'branch': {
			// `[repo:]glob`: an optional repository name or owner/name before one `:` (see parseBranchLink).
			const { repo, glob } = parseBranchLink(value)
			if (repo !== null && !BRANCH_LINK_REPO.test(repo)) return null
			return /^[A-Za-z0-9._/#+*?@-]{1,255}$/.test(glob) && !value.includes('..') ? value : null
		}
		case 'pr':
			return parsePullRequestUrl(value) ? value.replace(/\/$/, '') : null
		case 'task':
			return /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : null
		case 'url':
			return signalAskLinkUrl(value)
		case 'doc':
		case 'meeting':
			return value.length <= 1024 ? value : null
	}
}

/** One topic with its counts and what Helm sees right now, ready to serve. */
export function toTopicSummary(topic: Topic, counts: TopicCounts, live: TopicLive): TopicSummary {
	return {
		...topic,
		counts,
		live,
		turn: deriveTurn({
			override: topic.turnOverride,
			status: topic.status,
			snoozedUntil: topic.snoozedUntil,
			questionsForJakub: counts.questionsForJakub,
			questionsForOthers: counts.questionsForOthers,
			waitingOn: topic.waitingOn,
			asks: live.asks,
			worktrees: live.worktrees,
			agentsUnknown: live.unavailable.includes('Okena'),
		}),
	}
}

// ---------- request bodies (strict) ----------

const line = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.refine(value => !/[\r\n]/.test(value), 'One line')

const by = z.string().trim().min(1).max(TOPIC_LIMITS.by).optional()

/** An ISO date or date-time (a decision decided earlier than recorded). */
const when = z
	.string()
	.trim()
	.refine(value => Number.isFinite(Date.parse(value)), 'A date (YYYY-MM-DD or ISO time)')
	.optional()

/** `dropOpen` of a close: every open question (`true`) or exactly these question ids. */
export const topicDropOpenSchema = z.union([
	z.literal(true),
	z.array(z.number().int().positive()).min(1).max(TOPIC_LIMITS.openQuestions),
])

/** The reason a question dropped by closing its topic gets when none is given. */
export const TOPIC_CLOSED_DROP_REASON = 'topic closed'

/**
 * Body of the 409 refusing to close a topic with open questions: `error` names them (Q12, Q15), and
 * `openQuestions` gives their ids so a client can offer to drop exactly those.
 */
export interface TopicOpenQuestionsRefusal {
	error: string
	code: 'open_questions'
	openQuestions: number[]
}

export const topicCreateSchema = z
	.object({
		slug: z.string().regex(TOPIC_SLUG, 'Slug: lowercase letters, digits and dashes (at most 48)'),
		title: line(TOPIC_LIMITS.title).pipe(z.string().min(1)),
		area: line(TOPIC_LIMITS.area).optional(),
		state: z.string().max(TOPIC_LIMITS.state).optional(),
		next: line(TOPIC_LIMITS.next).optional(),
		waitingOn: line(TOPIC_LIMITS.waitingOn).optional(),
		by,
	})
	.strict()
export type TopicCreate = z.infer<typeof topicCreateSchema>

export const topicUpdateSchema = z
	.object({
		title: line(TOPIC_LIMITS.title).pipe(z.string().min(1)).optional(),
		area: line(TOPIC_LIMITS.area).optional(),
		status: z.enum(TOPIC_STATUSES).optional(),
		state: z.string().max(TOPIC_LIMITS.state).optional(),
		next: line(TOPIC_LIMITS.next).optional(),
		waitingOn: line(TOPIC_LIMITS.waitingOn).optional(),
		/** `auto` clears a hand-set turn. */
		turn: z.enum([...TOPIC_TURNS, 'auto']).optional(),
		/**
		 * Change nothing (409) unless the topic is in this status now: Helm's Close/Pause/Reopen send the
		 * status they showed, so a click never undoes a change made elsewhere meanwhile.
		 */
		expectStatus: z.enum(TOPIC_STATUSES).optional(),
		/**
		 * Snooze: the topic is (or becomes) paused and comes back by itself at this time; null keeps it
		 * paused without a date. Only with a paused result; `status: active` or `done` clears it.
		 */
		until: z.string().max(40).nullable().optional(),
		/**
		 * Closing (`status: done`) with open questions is refused (409, `openQuestions` lists them) unless they go
		 * too: `true` drops every open question, a list drops exactly those (what the page showed; another open
		 * question still refuses). Each is dropped like `helm topic drop`, its Signals ask closed with it.
		 */
		dropOpen: topicDropOpenSchema.optional(),
		/** Why the dropped questions went (default `TOPIC_CLOSED_DROP_REASON`). Only with `dropOpen`. */
		dropReason: line(TOPIC_LIMITS.source).optional(),
		by,
	})
	.strict()
export type TopicUpdate = z.infer<typeof topicUpdateSchema>

export const topicAskSchema = z
	.object({
		text: z.string().trim().min(1).max(TOPIC_LIMITS.question),
		for: z.enum(TOPIC_QUESTION_FOR),
		source: line(TOPIC_LIMITS.source).optional(),
		/** The asking agent's Okena terminal (a UUID): Helm types the answer there. */
		terminal: z.string().regex(SIGNAL_TERMINAL_ID, 'An Okena terminal id (a UUID)').optional(),
		/** References shown under the question (and on its Signals ask); a repeat merges them. */
		links: z
			.array(
				z
					.object({
						url: z.string().trim().min(1).max(TOPIC_LIMITS.linkRef),
						label: line(TOPIC_LIMITS.linkLabel).optional(),
					})
					.strict(),
			)
			.max(TOPIC_LIMITS.questionLinks)
			.optional(),
		/**
		 * The asking agent's Claude session (`--deliver`: `$CLAUDE_CODE_SESSION_ID`). The answer is typed only
		 * while that session still runs in the terminal, never into another agent that took the pane over.
		 */
		session: z
			.string()
			.regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/, 'A Claude session id')
			.optional(),
		by,
	})
	.strict()
export type TopicAsk = z.infer<typeof topicAskSchema>

export const topicAnswerSchema = z.object({ text: z.string().trim().min(1).max(TOPIC_LIMITS.answer), by }).strict()
export type TopicAnswer = z.infer<typeof topicAnswerSchema>

export const topicDropSchema = z.object({ reason: line(TOPIC_LIMITS.source).optional(), by }).strict()
export type TopicDrop = z.infer<typeof topicDropSchema>

export const topicDecideSchema = z
	.object({
		text: z.string().trim().min(1).max(TOPIC_LIMITS.decision),
		at: when,
		source: line(TOPIC_LIMITS.source).optional(),
		/**
		 * A topic question this decision settles: answered with the decision's text while open, and its
		 * text becomes the decision's question unless `questionText` is given.
		 */
		question: z.number().int().positive().optional(),
		/** What was being decided, in words (the question); shown dim above the decision. */
		questionText: z.string().trim().min(1).max(TOPIC_LIMITS.question).optional(),
		/** Who decided when not the writer ("Jakub", when an agent records his decision). */
		decidedBy: z.string().trim().min(1).max(TOPIC_LIMITS.by).optional(),
		by,
	})
	.strict()
export type TopicDecide = z.infer<typeof topicDecideSchema>

export const topicLinkSchema = z
	.object({
		kind: z.enum(TOPIC_LINK_KINDS),
		ref: z.string().trim().min(1).max(TOPIC_LIMITS.linkRef),
		label: line(TOPIC_LIMITS.linkLabel).optional(),
		by,
	})
	.strict()
export type TopicLinkInput = z.infer<typeof topicLinkSchema>

/** Base64 characters an image of `TOPIC_LIMITS.imageBytes` takes. */
export const TOPIC_IMAGE_BASE64_MAX = Math.ceil(TOPIC_LIMITS.imageBytes / 3) * 4

const visualCommon = {
	label: line(TOPIC_LIMITS.visualLabel).optional(),
	/** The topic question it belongs to (its id; `Q197` is 197). */
	question: z.number().int().positive().optional(),
	key: z
		.string()
		.trim()
		.regex(TOPIC_VISUAL_KEY, 'Key: letters, digits, dots, dashes and underscores (at most 64)')
		.optional(),
	by,
}

/**
 * `POST /api/topics/:ref/visuals`: an image (its bytes as base64; the type comes from the bytes) or a live page
 * (a URL on the embed allowlist). The daemon never reads a path a caller names: the CLI uploads the bytes.
 */
export const topicVisualSchema = z.discriminatedUnion('kind', [
	z
		.object({
			kind: z.literal('image'),
			dataBase64: z.string().min(1).max(TOPIC_IMAGE_BASE64_MAX),
			/** The file's name, for the history line only (never a path, never the type). */
			name: line(255).optional(),
			...visualCommon,
		})
		.strict(),
	z
		.object({
			kind: z.literal('page'),
			url: z.string().trim().min(1).max(TOPIC_LIMITS.linkRef),
			...visualCommon,
		})
		.strict(),
])
export type TopicVisualInput = z.infer<typeof topicVisualSchema>

/** `POST /api/topics/:ref/visuals/:id/hidden`: hide a visual, or show it again. */
export const topicVisualHiddenSchema = z.object({ hidden: z.boolean(), by }).strict()
export type TopicVisualHidden = z.infer<typeof topicVisualHiddenSchema>

export const topicLogSchema = z
	.object({
		text: z.string().trim().min(1).max(TOPIC_LIMITS.eventText),
		kind: z.enum(TOPIC_LOG_KINDS).optional(),
		at: when,
		by,
	})
	.strict()
export type TopicLog = z.infer<typeof topicLogSchema>
