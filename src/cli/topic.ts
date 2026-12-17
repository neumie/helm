// `helm topic`: read and write Topics (long-running work such as Údržba) through the RUNNING daemon
// (`/api/topics`), which owns the DB. Never opens the DB. Agents (the dispatcher above all) keep a
// topic's state, next step, questions, decisions, links and history here; Jakub sees it in Helm.
// Printed text is agent-written data: control/bidi stripped and bounded.

import { constants } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { oneLine } from '../agent-dock/text.js'
import { SIGNAL_TERMINAL_ID } from '../signals/contract.js'
import {
	TOPIC_LIMITS,
	TOPIC_LINK_KINDS,
	TOPIC_LOG_KINDS,
	TOPIC_QUESTION_FOR,
	TOPIC_STATUSES,
	TOPIC_TURNS,
	TOPIC_VISUAL_KEY,
	type TopicDecision,
	type TopicDetail,
	type TopicEvent,
	type TopicFindResult,
	type TopicLink,
	type TopicOpenQuestionsRefusal,
	type TopicQuestion,
	type TopicSummary,
	type TopicVisual,
	type TopicsSnapshot,
	snoozeDay,
} from '../topics/contract.js'
import { embeddablePageUrl } from '../topics/embed-policy.js'
import { parseQuestionIdLabel, questionIdLabel, topicIdLabel } from '../topics/topic-id.js'
import { parseTopicLink, topicLink } from '../topics/topic-links.js'
import { TopicVisualImageError, admitTopicImage } from '../topics/visual-files.js'
import { DaemonHttpError, type DaemonMethod, daemonBaseUrl, requestDaemon } from './daemon-http.js'
import { okenaTerminalListFromCli, okenaTerminalLookup, okenaTerminalNameFromCli } from './signal.js'

export const TOPIC_HELP = `Usage: helm topic <command> [options]

Topics: long-running work (Údržba, a client migration) with its state, next
step, whose move it is, open questions, decisions, links and history. A thin
client of the RUNNING Helm daemon; works from any directory. Jakub reads them
in Helm (desktop and phone); agents keep them current with these commands.

Commands:
  ls                       Every open topic: id, whose move, next step, counts
  find QUERY               Find topics: by id (HELM·7), a question's number
                           (Q187 or #187: its topic, answered or not) or words
                           of the title, slug, area, state, next step or an
                           open question (accents optional). Best first.
  show SLUG                One topic: state, next step, open questions,
                           decisions, links, live worktrees/PRs/tasks, history.
                           Prints the topic's link (helm://topic/SLUG) and each
                           open question's (helm://topic/SLUG/q/187): a click
                           opens it in Helm. In a Helm terminal Q187 and
                           HELM·7 written as text open it too (⌘-click)
  add SLUG --title T       New topic (SLUG: lowercase letters, digits, dashes)
  set SLUG                 Change fields: --title --area --status --state
                           (--state-file F|-) --next --waiting-on --turn.
                           --status done is refused while the topic has
                           open questions (it lists them); --drop-open
                           drops them with it and closes their Signals
                           asks (--reason "…", default "topic closed")
  next SLUG "TEXT"         Set the next step
  snooze SLUG WHEN         Pause the topic until WHEN: tomorrow, 3d, 1w, a
                           date (2026-12-20; 8:00 that day) or an ISO time.
                           It comes back by itself then, or earlier on a new
                           question for Jakub. --status active resumes it.
  ask SLUG "QUESTION"      Open a question (--for jakub|others, default
                           jakub; --source "P6"). A question for Jakub also
                           shows in Signals; his reply there answers it.
                           --deliver: Helm types the answer into this Okena
                           terminal ($OKENA_TERMINAL_ID); --terminal ID: into
                           that one. Or wait with helm events wait.
                           --link URL [--link-label T] (repeatable, up to 8):
                           what to look at first (a Storybook story, a spec),
                           shown under the question and on its Signals ask.
                           --image FILE [--image-label T], --embed URL
                           [--embed-label T] (repeatable, up to 4 each): a
                           screenshot or live page Jakub sees with the
                           question (as attach --question)
  answer SLUG QID "TEXT"   Answer an open question (closes its Signals ask);
                           --decide also records the answer as a decision.
                           QID: Q187, #187 or 187. SLUG may be left out
                           when QID is written Q187: answer Q187 "TEXT"
  drop SLUG QID            Drop a question no longer relevant (--reason);
                           also drop Q187
  decide SLUG "TEXT"       Record a decision: TEXT is what holds now, short.
                           --question "…" what was being decided (shown dim
                           above it); --question QID settles that topic
                           question (answers it while open) and takes its
                           text. --decided-by NAME when someone else decided
                           (e.g. Jakub; you stay the writer). --at 2026-12-04,
                           --source "call s JVS"
  link SLUG KIND REF       Link work: branch (glob, e.g. "*udrzba*"; limit it
                           to one repository with REPO:GLOB, REPO = the repo
                           folder, Okena project or GitHub owner/repo, e.g.
                           "crane-rental:chore/x" or
                           "contember-external/crane-rental:*udrzba*"), pr (a
                           GitHub PR URL), task (ClientCare task id), meeting,
                           doc (a vault path), url; --label "P6"
  unlink SLUG LINK_ID      Remove a link (ids in helm topic show)
  attach SLUG FILE|URL     Show Jakub something to SEE on the topic page: a
                           screenshot (PNG, JPEG or WebP, up to 10 MB; Helm
                           keeps its own copy) or a live page the desktop
                           embeds, clickable (http(s) on localhost, 127.0.0.1,
                           this Mac's tailnet *.<tailnet>.ts.net or Settings →
                           Topics → Embed hosts; for a Storybook story its
                           iframe.html?id=…&viewMode=story). Running it again
                           with the same file or URL attaches nothing new.
                           --label T; --question Q197: shown with that
                           question; --key K: replaces the older visual with
                           key K (hidden, not lost)
  visuals SLUG             The topic's visuals (--all: hidden ones too)
  hide SLUG ID             Hide a visual (--show: show it again)
  detach SLUG ID           Remove a visual (its image goes with it)
  log SLUG "TEXT"          History entry: --kind note|meeting|agent (or
                           --meeting), --at TIME
  help                     Show this help

SLUG is a topic's slug or its id (HELM·7; also helm7, helm-7); helm topic find
looks either up. Ids never change, not even when a topic moves to another area.

Options:
  --by NAME          Who writes (default: this Okena terminal's name when
                     $OKENA_TERMINAL_ID is set, else "agent")
  --json             Machine-readable output
  --all              ls: include done topics; visuals: hidden ones too
  --turn T           set: jakub, agent, others or idle by hand; auto derives
                     it again (open questions, Okena columns, working agents)
  --until WHEN       set: snooze (pauses the topic); none keeps it paused
                     without a date
  --url <baseUrl>    Daemon base URL (default: $HELM_URL or http://localhost:7474)

Examples:
  helm topic add udrzba --title "Údržba & Servis" --area JVS
  helm topic link udrzba branch "*udrzba*"
  helm topic link jvs-balicky branch "crane-rental:chore/update-packages-2026-12"
  helm topic ask udrzba "Žlutá v semaforu: nová barva, nebo jen pro semafor?" --source P6
  helm topic ask udrzba "Která varianta semaforu?" \
    --link "https://neubook.example.ts.net:6131/?path=/story/x" --link-label "Storybook: semafor"
  helm topic attach udrzba ./semafor.png --label "Semafor: varianta B"
  helm topic attach udrzba "http://localhost:6006/iframe.html?id=semafor--b&viewMode=story" \
    --label "Storybook: semafor" --key semafor
  helm topic ask udrzba "Která varianta?" --image ./a.png --image-label A --image ./b.png --image-label B
  helm topic snooze udrzba 1w
  helm topic decide udrzba "Notifikace pryč z MVP" --at 2026-12-04 --source "call s JVS"
  helm topic decide jvs-casova-osa "Osa pro všechny role" \
    --question "Komu ukázat časovou osu?" --decided-by Jakub
  helm topic decide udrzba "Žlutá jen pro semafor" --question 12
  helm topic log udrzba "Call s JVS: Maintenance Inventory" --meeting --at 2026-12-04T09:00
`

export interface TopicCliDeps {
	out(line: string): void | Promise<void>
	err(line: string): void
	env?: NodeJS.ProcessEnv
	fetch?: typeof fetch
	/** The Okena name of terminal `id` (the default --by); defaults to `okena term ls --json`. */
	okenaTerminalName?(terminalId: string): Promise<string | null>
	/** `okena term ls --json` output (checks `--terminal`); null when Okena cannot be asked. */
	okenaTerminalList?(): Promise<string | null>
	readStdin?(): Promise<string>
	/** Local image files for attach / ask --image; tests inject them. `read` runs only after `stat` allowed it. */
	files?: TopicImageFiles
}

/** How the CLI reads an image it uploads (the daemon never reads a path a caller names). */
export interface TopicImageFiles {
	/** Follows a symlink (the agent's own file); `regular`: a plain file, not a folder, FIFO or device. */
	stat(path: string): Promise<{ regular: boolean; size: number }>
	/** At most `max + 1` bytes (one more tells a file that grew since `stat`). */
	read(path: string, max: number): Promise<Uint8Array>
}

class UsageError extends Error {}

/** The hour a snooze by day ends (local time): the start of the working day. */
const SNOOZE_HOUR = 8

/**
 * When a snooze ends, from what was typed: `tomorrow`, `3d` / `1w` (days or weeks from today), a date
 * `2026-12-20` (each at 8:00 local), or a full ISO time as is; `none` / `off` = no date (null).
 */
export function snoozeUntil(text: string, now: Date): string | null {
	const value = text.trim().toLowerCase()
	if (value === 'none' || value === 'off') return null
	const atHour = (date: Date) => {
		date.setHours(SNOOZE_HOUR, 0, 0, 0)
		return date.toISOString()
	}
	if (value === 'tomorrow') {
		const date = new Date(now)
		date.setDate(date.getDate() + 1)
		return atHour(date)
	}
	const span = /^(\d{1,3})\s*([dw])$/.exec(value)
	if (span) {
		const date = new Date(now)
		date.setDate(date.getDate() + Number(span[1]) * (span[2] === 'w' ? 7 : 1))
		return atHour(date)
	}
	const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	if (day) {
		const date = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
		if (date.getMonth() !== Number(day[2]) - 1) throw new UsageError(`Not a date: ${text}`)
		return atHour(date)
	}
	if (/^\d{4}-\d{2}-\d{2}t/.test(value) && Number.isFinite(Date.parse(text.trim())))
		return new Date(Date.parse(text.trim())).toISOString()
	throw new UsageError(`When to come back: tomorrow, 3d, 1w, 2026-12-20 or an ISO time, not "${text}"`)
}

const VALUE_OPTIONS = new Set([
	'--by',
	'--url',
	'--title',
	'--area',
	'--status',
	'--state',
	'--state-file',
	'--next',
	'--waiting-on',
	'--turn',
	'--for',
	'--source',
	'--reason',
	'--at',
	'--question',
	'--decided-by',
	'--label',
	'--kind',
	'--terminal',
	'--until',
	'--key',
])
const FLAG_OPTIONS = new Set([
	'--json',
	'--all',
	'--meeting',
	'--deliver',
	'--decide',
	'--drop-open',
	'--show',
	'--help',
	'-h',
])
/**
 * Repeatable pairs: `--link URL` opens a reference, `--image FILE` / `--embed URL` attach a visual; the label
 * option (`--link-label T`, …) names the one of its kind before it.
 */
const PAIRS = { '--link': '--link-label', '--image': '--image-label', '--embed': '--embed-label' } as const
type PairHead = keyof typeof PAIRS
const PAIR_HEAD_OF = new Map<string, PairHead>(
	(Object.entries(PAIRS) as [PairHead, string][]).map(([head, label]) => [label, head]),
)
const PAIR_OPTIONS = new Set<string>([...Object.keys(PAIRS), ...Object.values(PAIRS)])
/** `ask --image` / `--embed`: at most this many of each per question. */
const ASK_VISUALS_MAX = 4

const COMMAND_OPTIONS: Record<string, ReadonlySet<string>> = {
	ls: new Set(['--json', '--all']),
	find: new Set(['--json']),
	show: new Set(['--json']),
	add: new Set(['--json', '--by', '--title', '--area', '--state', '--state-file', '--next', '--waiting-on']),
	set: new Set([
		'--json',
		'--by',
		'--title',
		'--area',
		'--status',
		'--state',
		'--state-file',
		'--next',
		'--waiting-on',
		'--turn',
		'--until',
		'--drop-open',
		'--reason',
	]),
	next: new Set(['--json', '--by']),
	snooze: new Set(['--json', '--by']),
	ask: new Set([
		'--json',
		'--by',
		'--for',
		'--source',
		'--terminal',
		'--deliver',
		'--link',
		'--link-label',
		'--image',
		'--image-label',
		'--embed',
		'--embed-label',
	]),
	answer: new Set(['--json', '--by', '--decide', '--decided-by']),
	drop: new Set(['--json', '--by', '--reason']),
	decide: new Set(['--json', '--by', '--at', '--source', '--question', '--decided-by']),
	link: new Set(['--json', '--by', '--label']),
	unlink: new Set(['--json', '--by']),
	attach: new Set(['--json', '--by', '--label', '--question', '--key']),
	visuals: new Set(['--json', '--all']),
	hide: new Set(['--json', '--by', '--show']),
	detach: new Set(['--json', '--by']),
	log: new Set(['--json', '--by', '--kind', '--meeting', '--at']),
}

interface ParsedArgs {
	values: Map<string, string>
	flags: Set<string>
	positional: string[]
	/** `--link URL [--link-label T]` (and `--image`, `--embed`) pairs in the order given. */
	pairs: Record<PairHead, { value: string; label?: string }[]>
	/** Options seen, for the per-command check (repeatable ones are not in `values`). */
	seen: Set<string>
}

/** ` with 2 links`, or nothing. An older daemon sends no `links`: the caller passes 0. */
function linkCount(n: number): string {
	return n === 0 ? '' : ` with ${n === 1 ? '1 link' : `${n} links`}`
}

function parseArgs(args: string[]): ParsedArgs {
	const values = new Map<string, string>()
	const flags = new Set<string>()
	const positional: string[] = []
	const pairs: ParsedArgs['pairs'] = { '--link': [], '--image': [], '--embed': [] }
	const seen = new Set<string>()
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string
		if (arg === '--') {
			positional.push(...args.slice(index + 1))
			break
		}
		if (arg.startsWith('--')) seen.add(arg)
		if (PAIR_OPTIONS.has(arg)) {
			const value = args[++index]
			if (value === undefined || (value.startsWith('--') && value !== '--'))
				throw new UsageError(`Expected a value for ${arg}`)
			const head = PAIR_HEAD_OF.get(arg)
			if (head === undefined) pairs[arg as PairHead].push({ value })
			else {
				const last = pairs[head].at(-1)
				if (!last) throw new UsageError(`${arg} names the ${head} before it`)
				if (last.label !== undefined) throw new UsageError(`${arg} given twice for one ${head}`)
				last.label = value
			}
		} else if (FLAG_OPTIONS.has(arg)) flags.add(arg)
		else if (VALUE_OPTIONS.has(arg)) {
			const value = args[++index]
			if (value === undefined || (value.startsWith('--') && value !== '--'))
				throw new UsageError(`Expected a value for ${arg}`)
			if (values.has(arg)) throw new UsageError(`${arg} given twice`)
			values.set(arg, value)
		} else if (arg.startsWith('--')) throw new UsageError(`Unknown topic option: ${arg}`)
		else positional.push(arg)
	}
	return { values, flags, positional, pairs, seen }
}

function oneOfOption<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T | undefined {
	if (value === undefined) return undefined
	if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`${name}: one of ${allowed.join(', ')}`)
	return value as T
}

const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const safe = (text: string | null | undefined, max = 200) => oneLine((text ?? '').replace(BIDI, ''), max)
function block(text: string, indent: string, maxLines = 30): string[] {
	const lines = text.split(/\r\n|[\n\r\u2028\u2029]/).map(line => `${indent}${safe(line, 300)}`)
	return lines.length <= maxLines
		? lines
		: [...lines.slice(0, maxLines), `${indent}… ${lines.length - maxLines} more lines`]
}

function day(iso: string | null): string {
	return iso ? iso.slice(0, 10) : ''
}

const TURN_WORD: Record<string, string> = { jakub: 'JAKUB', agent: 'AGENT', others: 'OTHERS', idle: 'IDLE' }

function lsLines(snapshot: TopicsSnapshot): string[] {
	if (snapshot.topics.length === 0) return ['No topics. Add one with helm topic add SLUG --title "…".']
	const idWidth = Math.max(...snapshot.topics.map(t => topicIdLabel(t).length))
	const slugWidth = Math.min(24, Math.max(...snapshot.topics.map(t => t.slug.length))) + idWidth + 2
	const lines: string[] = []
	for (const topic of snapshot.topics) {
		const counts = [
			topic.counts.questionsForJakub ? `${topic.counts.questionsForJakub}? jakub` : '',
			topic.counts.questionsForOthers ? `${topic.counts.questionsForOthers}? others` : '',
			topic.live.worktrees.length ? `${topic.live.worktrees.length} wt` : '',
			topic.live.pullRequests.filter(pr => pr.state === 'open').length
				? `${topic.live.pullRequests.filter(pr => pr.state === 'open').length} PR`
				: '',
		]
			.filter(Boolean)
			.join(', ')
		lines.push(
			`${`${topicIdLabel(topic).padEnd(idWidth)}  ${topic.slug}`.padEnd(slugWidth)}  ${(TURN_WORD[topic.turn.turn] ?? '').padEnd(6)}  ${safe(topic.title, 60)}${topic.status !== 'active' ? ` [${topic.status}]` : ''}`,
		)
		lines.push(
			`${' '.repeat(slugWidth)}  ${' '.repeat(6)}  ${safe(topic.turn.text, 80)}${counts ? ` · ${counts}` : ''}`,
		)
		if (topic.next) lines.push(`${' '.repeat(slugWidth)}  ${' '.repeat(6)}  next: ${safe(topic.next, 120)}`)
	}
	if (snapshot.observedAt === null) lines.push('', 'Live worktrees/PRs/tasks: not observed yet.')
	return lines
}

/** `245 KB`, `1.4 MB`. */
function sizeText(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
}

function urlHost(url: string): string {
	try {
		return new URL(url).host
	} catch {
		return url
	}
}

/** What the UI calls a visual: its label, else a page's host, else `Image`. */
function visualName(v: TopicVisual): string {
	return v.label || (v.kind === 'page' ? urlHost(v.url ?? '') : 'Image')
}

/** `  #12 image  Semafor B (Q197)  1280×800 · 245 KB · key semafor`; `url`: a page's whole URL, else its host. */
function visualLine(v: TopicVisual, url: boolean): string {
	const facts =
		v.kind === 'image' && v.image
			? `${v.image.width}×${v.image.height} · ${sizeText(v.image.bytes)}`
			: `${safe(url ? v.url : urlHost(v.url ?? ''), url ? 300 : 80)}${v.embeddable ? '' : ' · not embeddable now (link only)'}`
	const hidden = v.hiddenAt === null ? '' : v.replacedBy !== null ? ` · replaced by #${v.replacedBy}` : ' · hidden'
	const name = [v.label ? safe(v.label, 80) : '', v.questionId !== null ? `(${questionIdLabel(v.questionId)})` : '']
		.filter(Boolean)
		.join(' ')
	return `  #${v.id} ${v.kind.padEnd(5)}  ${name ? `${name}  ` : ''}${facts}${v.key ? ` · key ${safe(v.key, 64)}` : ''}${hidden}`
}

/** `  3 hidden: helm topic visuals SLUG --all`, or nothing. */
function hiddenVisualsLine(visuals: readonly TopicVisual[], slug: string, more: boolean): string[] {
	const hidden = visuals.filter(v => v.hiddenAt !== null).length
	if (hidden === 0) return []
	return [`  ${hidden}${more ? '+' : ''} hidden: helm topic visuals ${slug} --all`]
}

/** Shell-safe argument for a printed command line. */
function shellArg(value: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

/** `slug`: the topic's, for an open question's clickable link (helm://topic/<slug>/q/<n>). */
function questionLines(q: TopicQuestion, visuals: readonly TopicVisual[] = [], slug?: string): string[] {
	const tail = q.state === 'open' ? '' : q.state === 'answered' ? ` → ${safe(q.answer, 160)}` : ' (dropped)'
	const delivery = q.delivery
		? ` · to terminal: ${q.delivery.state}${q.delivery.detail ? ` (${safe(q.delivery.detail, 120)})` : ''}`
		: q.terminal && q.state === 'open'
			? ' · answer goes to its terminal'
			: ''
	const line = `  ${questionIdLabel(q)} [${q.for}]${q.source ? ` ${safe(q.source, 40)}:` : ''} ${safe(q.text, 200)}${tail}${delivery}`
	// Older daemons send no links.
	const links = (q.links ?? []).map(
		link => `      ↗ ${safe(link.url, 300)}${link.label ? ` (${safe(link.label, 80)})` : ''}`,
	)
	const shown = visuals
		.filter(v => v.questionId === q.id && v.hiddenAt === null)
		.map(v => `      ▣ ${safe(visualName(v), 120)} (#${v.id})`)
	const open = slug && q.state === 'open' ? [`      link: ${topicLink(slug, q.id)}`] : []
	return [line, ...open, ...links, ...shown]
}

/** `  2026-12-10  what holds (source) · Jakub via dispecer`, the question under it. Older daemons send no question. */
function decisionLines(d: TopicDecision): string[] {
	const who = d.decidedBy ? ` · ${safe(d.decidedBy, 40)} via ${safe(d.by, 40)}` : ''
	const line = `  ${day(d.at)}  ${safe(d.text, 200)}${d.source ? ` (${safe(d.source, 40)})` : ''}${who}`
	return d.question
		? [
				line,
				`              on: ${safe(d.question, 200)}${d.questionId ? ` (question ${questionIdLabel(d.questionId)})` : ''}`,
			]
		: [line]
}

function showLines(topic: TopicDetail): string[] {
	const lines = [
		`${topicIdLabel(topic) ? `${topicIdLabel(topic)}  ` : ''}${safe(topic.title, 120)}  (${topic.slug})`,
		`status: ${topic.status}${topic.area ? ` · area: ${safe(topic.area, 60)}` : ''} · updated ${day(topic.updatedAt)}`,
		`whose move: ${TURN_WORD[topic.turn.turn]} · ${safe(topic.turn.text, 120)}${topic.turn.manual ? ' (set by hand)' : ''}`,
		`link: ${topicLink(topic)}`,
	]
	if (topic.waitingOn) lines.push(`waiting on: ${safe(topic.waitingOn, 60)}`)
	if (topic.next) lines.push(`next: ${safe(topic.next, 300)}`)
	if (topic.state) lines.push('', 'STATE', ...block(topic.state, '  '))
	const open = topic.questions.filter(q => q.state === 'open')
	const resolved = topic.questions.filter(q => q.state !== 'open')
	// Older daemons send no visuals.
	const visuals = topic.visuals ?? []
	const forQuestions = (q: TopicQuestion) => questionLines(q, visuals, topic.slug)
	if (open.length) lines.push('', 'OPEN QUESTIONS', ...open.flatMap(forQuestions))
	if (topic.decisions.length) lines.push('', 'DECISIONS', ...topic.decisions.slice(0, 20).flatMap(decisionLines))
	if (topic.links.length)
		lines.push(
			'',
			'LINKS',
			...topic.links.map(
				(l: TopicLink) =>
					`  #${l.id} ${l.kind.padEnd(7)} ${safe(l.ref, 160)}${l.label ? ` (${safe(l.label, 60)})` : ''}`,
			),
		)
	const shownVisuals = visuals.filter(v => v.hiddenAt === null)
	const hiddenVisuals = hiddenVisualsLine(
		visuals,
		topic.slug,
		visuals.length - shownVisuals.length >= TOPIC_LIMITS.hiddenVisualsShown,
	)
	if (shownVisuals.length || hiddenVisuals.length)
		lines.push('', 'VISUALS', ...shownVisuals.map(v => visualLine(v, false)), ...hiddenVisuals)
	const live = topic.live
	if (live.worktrees.length || live.pullRequests.length || live.tasks.length || live.unavailable.length) {
		lines.push('', 'LIVE')
		for (const w of live.worktrees)
			lines.push(
				`  worktree ${safe(w.name, 60)} (${safe(w.branch, 80)})${w.column ? ` · ${safe(w.column, 20)}` : ''}${w.working ? ' · agent working' : ''}`,
			)
		for (const pr of live.pullRequests)
			lines.push(
				`  PR ${safe(pr.repo, 60)}#${pr.number} ${pr.state ?? '?'}${pr.draft ? ' draft' : ''} ${safe(pr.title, 100)}`,
			)
		for (const task of live.tasks)
			lines.push(`  task ${safe(task.id, 20)} ${safe(task.status, 30)} ${safe(task.title, 100)}`)
		if (live.unavailable.length) lines.push(`  unavailable: ${live.unavailable.map(s => safe(s, 40)).join(', ')}`)
	}
	if (resolved.length) lines.push('', 'RESOLVED QUESTIONS', ...resolved.slice(0, 10).flatMap(forQuestions))
	if (topic.events.length)
		lines.push(
			'',
			'HISTORY (newest first)',
			...topic.events
				.slice(0, 15)
				.map(
					(e: TopicEvent) =>
						`  ${e.at.slice(0, 16).replace('T', ' ')}  ${e.kind.padEnd(8)} ${safe(e.text, 160)}${e.source ? ` · ${safe(e.source, 40)}` : ''}`,
				),
		)
	return lines
}

function slugArg(parsed: ParsedArgs, command: string): string {
	const slug = parsed.positional[1]
	if (!slug) throw new UsageError(`${command} needs a topic SLUG`)
	return slug
}

function textArg(parsed: ParsedArgs, index: number, what: string): string {
	const text = parsed.positional[index]
	if (text === undefined || text.trim() === '') throw new UsageError(`Missing ${what}`)
	return text
}

/** A question's number: `Q187`, `#187` or `187`. */
function questionArg(parsed: ParsedArgs, index: number, what: string): number {
	const id = parseQuestionIdLabel(parsed.positional[index] ?? '')
	if (id === null) throw new UsageError(`Missing or bad ${what} (Q187, #187 or 187; helm topic show lists them)`)
	return id
}

/** `answer Q187 "TEXT"`: a question written with its Q needs no SLUG (its topic is looked up). */
function questionFirst(parsed: ParsedArgs): boolean {
	return /^q\s*[1-9]\d{0,15}$/i.test((parsed.positional[1] ?? '').trim())
}

/** `find` results: one topic per line, a found question under it. */
function findLines(result: TopicFindResult, topics: ReadonlyMap<string, TopicSummary>): string[] {
	if (result.hits.length === 0) return [`Nothing matches "${safe(result.query, 80)}".`]
	const lines: string[] = []
	for (const hit of result.hits) {
		const topic = topics.get(hit.slug)
		const id = topic ? topicIdLabel(topic) : ''
		lines.push(
			`${id.padEnd(8)} ${topic ? safe(topic.title, 70) : hit.slug}${topic && topic.status !== 'active' ? ` [${topic.status}]` : ''}  (${hit.slug})`,
			`         ${topicLink(hit.slug)}`,
		)
		if (hit.question)
			lines.push(
				`      ${questionIdLabel(hit.question)} ${hit.question.state}${hit.question.state === 'open' ? ` (for ${hit.question.for})` : ''}: ${safe(hit.question.text.split('\n', 1)[0], 120)}`,
				`         ${topicLink(hit.slug, hit.question.id)}`,
			)
	}
	return lines
}

function idArg(parsed: ParsedArgs, index: number, what: string): number {
	const raw = (parsed.positional[index] ?? '').replace(/^#/, '')
	if (!/^[1-9]\d{0,15}$/.test(raw)) throw new UsageError(`Missing or bad ${what} (a number from helm topic show)`)
	return Number(raw)
}

async function stateValue(parsed: ParsedArgs, deps: TopicCliDeps): Promise<string | undefined> {
	const file = parsed.values.get('--state-file')
	if (file !== undefined && parsed.values.has('--state')) throw new UsageError('Use --state or --state-file, not both')
	if (file === undefined) return parsed.values.get('--state')
	if (file === '-') return (await (deps.readStdin ?? readStdin)()).slice(0, 64 * 1024)
	return (await readFile(file, 'utf8')).slice(0, 64 * 1024)
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of process.stdin) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		chunks.push(buffer)
		size += buffer.length
		if (size > 64 * 1024) break
	}
	return Buffer.concat(chunks).toString('utf8')
}

/** `--by`, else this Okena terminal's name, else nothing (the daemon writes `agent`). */
async function byValue(parsed: ParsedArgs, deps: TopicCliDeps): Promise<string | undefined> {
	const given = parsed.values.get('--by')?.trim()
	if (given) return given
	const env = deps.env ?? process.env
	const terminal = env.OKENA_TERMINAL_ID?.trim()
	if (!terminal || !SIGNAL_TERMINAL_ID.test(terminal)) return undefined
	const lookup = deps.okenaTerminalName ?? (id => okenaTerminalNameFromCli(id, env))
	const name = await lookup(terminal.toLowerCase()).catch(() => null)
	return name ? safe(name, 80) : undefined
}

/** `--terminal ID` (must be open in Okena now) or `--deliver` (this terminal): where the answer is typed. */
async function deliveryTerminal(
	parsed: ParsedArgs,
	deps: TopicCliDeps,
): Promise<{ terminal?: string; session?: string }> {
	const env = deps.env ?? process.env
	const given = parsed.values.get('--terminal')?.trim()
	if (given !== undefined && parsed.flags.has('--deliver'))
		throw new UsageError('Use --deliver (this terminal) or --terminal ID, not both')
	if (parsed.flags.has('--deliver')) {
		const own = env.OKENA_TERMINAL_ID?.trim()
		if (!own || !SIGNAL_TERMINAL_ID.test(own))
			throw new UsageError('--deliver needs an Okena terminal ($OKENA_TERMINAL_ID is not set); pass --terminal ID')
		// This agent's own Claude session: the answer is typed only while it still runs there.
		const session = env.CLAUDE_CODE_SESSION_ID?.trim()
		return {
			terminal: own.toLowerCase(),
			...(session && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(session) ? { session } : {}),
		}
	}
	if (given === undefined) return {}
	if (!SIGNAL_TERMINAL_ID.test(given))
		throw new UsageError(`--terminal must be an Okena terminal id (a UUID; got ${safe(given, 60)})`)
	const terminal = given.toLowerCase()
	const stdout = await (deps.okenaTerminalList ?? (() => okenaTerminalListFromCli(env)))().catch(() => null)
	const found = stdout === null ? null : okenaTerminalLookup(stdout, terminal)
	if (found === null)
		throw new UsageError('--terminal: could not list Okena terminals (okena term ls --json); is Okena running?')
	if (!found.listed)
		throw new UsageError(
			`--terminal: Okena has no open terminal ${terminal}: it was closed, or its worktree removed. Pass a terminal that is open now (okena term ls), or leave --terminal out`,
		)
	return { terminal }
}

/** A daemon refusal to close a topic with open questions (409, `code: open_questions`), or null. */
function openQuestionsRefusal(error: unknown): TopicOpenQuestionsRefusal | null {
	if (!(error instanceof DaemonHttpError) || error.status !== 409) return null
	const body = error.body as Partial<TopicOpenQuestionsRefusal> | null | undefined
	if (body?.code !== 'open_questions' || typeof body.error !== 'string' || !Array.isArray(body.openQuestions))
		return null
	return { error: body.error, code: 'open_questions', openQuestions: body.openQuestions.filter(Number.isSafeInteger) }
}

/** ` Dropped Q12, Q15.`: the questions this close dropped (their state is in the detail it returns). */
function dropOpenNote(topic: TopicDetail): string {
	const at = topic.updatedAt
	const dropped = topic.questions
		.filter(question => question.state === 'dropped' && question.resolvedAt !== null && question.resolvedAt === at)
		.sort((a, b) => a.id - b.id)
	return dropped.length > 0 ? ` Dropped ${dropped.map(question => questionIdLabel(question)).join(', ')}.` : ''
}

function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/** A local file read for upload: refused (stat) before any byte is read when it is too big or not a file. */
class ImageFileError extends Error {}

/** Node's files: `stat` follows a symlink; `read` opens without blocking (a FIFO swapped in), at most `max + 1` bytes. */
const NODE_IMAGE_FILES: TopicImageFiles = {
	async stat(path) {
		const info = await stat(path)
		return { regular: info.isFile(), size: info.size }
	},
	async read(path, max) {
		const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
		try {
			const info = await handle.stat()
			if (!info.isFile()) throw new ImageFileError(`${path} is not a regular file`)
			const buffer = Buffer.alloc(Math.min(info.size, max) + 1)
			let offset = 0
			while (offset < buffer.length) {
				const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
				if (bytesRead === 0) break
				offset += bytesRead
			}
			return buffer.subarray(0, offset)
		} finally {
			await handle.close()
		}
	},
}

interface LocalImage {
	/** As typed (messages). */
	given: string
	/** Absolute (the retry command). */
	path: string
	bytes: Uint8Array
}

/** Reads a screenshot to upload: a regular file of 1 B to `TOPIC_LIMITS.imageBytes`, checked before reading. */
async function readImage(given: string, deps: TopicCliDeps): Promise<LocalImage> {
	const files = deps.files ?? NODE_IMAGE_FILES
	const path = resolve(given)
	const max = TOPIC_LIMITS.imageBytes
	let info: { regular: boolean; size: number }
	try {
		info = await files.stat(path)
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		throw new ImageFileError(
			code === 'ENOENT' ? `No such file: ${safe(given, 300)}` : `Cannot read ${safe(given, 300)}: ${code ?? error}`,
		)
	}
	if (!info.regular) throw new ImageFileError(`${safe(given, 300)} is not a regular file`)
	if (info.size === 0) throw new ImageFileError(`${safe(given, 300)} is empty`)
	const tooBig = (size: number) =>
		new ImageFileError(
			`${safe(given, 300)} is ${sizeText(size)} (${size} bytes); topics keep images up to ${sizeText(max)}. Crop it, or save it as JPEG or WebP.`,
		)
	if (info.size > max) throw tooBig(info.size)
	const bytes = await files.read(path, max)
	if (bytes.length > max) throw tooBig(bytes.length)
	if (bytes.length === 0) throw new ImageFileError(`${safe(given, 300)} is empty`)
	// The daemon's own check of the bytes (type, header, pixels), here before anything is written: a file Helm would
	// refuse never leaves a question without its image.
	try {
		admitTopicImage(bytes)
	} catch (error) {
		if (error instanceof TopicVisualImageError) throw new ImageFileError(`${safe(given, 300)}: ${error.message}`)
		throw error
	}
	return { given, path, bytes }
}

/** The JSON body of an image visual. */
function imageBody(image: LocalImage, extra: { label?: string; question?: number; key?: string; by?: string }) {
	return compact({
		kind: 'image' as const,
		dataBase64: Buffer.from(image.bytes).toString('base64'),
		// The file's name for the history line only: one line, never the path.
		name:
			basename(image.path)
				.replace(/[\r\n]+/g, ' ')
				.slice(0, 255) || undefined,
		...extra,
	})
}

/** A visual's label (one line) as the daemon takes it; the daemon would only answer "Validation failed". */
function visualLabel(option: string, value: string | undefined): string | undefined {
	if (value === undefined) return undefined
	if (/[\r\n]/.test(value)) throw new UsageError(`${option}: one line`)
	if (value.trim().length > TOPIC_LIMITS.visualLabel)
		throw new UsageError(`${option}: at most ${TOPIC_LIMITS.visualLabel} characters`)
	return value
}

/** `http://` or `https://`: a live page; anything else is a local file. */
const isPageUrl = (value: string) => /^https?:\/\//i.test(value.trim())

export async function runTopicCli(args: string[], deps: TopicCliDeps): Promise<number> {
	try {
		const parsed = parseArgs(args)
		const command = parsed.positional[0] ?? 'help'
		if (parsed.flags.has('--help') || parsed.flags.has('-h') || command === 'help') {
			await deps.out(TOPIC_HELP.trimEnd())
			return 0
		}
		const allowed = COMMAND_OPTIONS[command]
		if (!allowed) throw new UsageError(`Unknown topic command: ${command}`)
		for (const name of [...parsed.values.keys(), ...parsed.flags, ...[...parsed.seen].filter(n => PAIR_OPTIONS.has(n))])
			if (name !== '--url' && !allowed.has(name))
				throw new UsageError(`${name} does not apply to helm topic ${command}`)
		const base = daemonBaseUrl(parsed.values.get('--url'), deps.env ?? process.env)
		const call = <T>(method: DaemonMethod, path: string, body?: unknown) =>
			requestDaemon<T>(method, base, `/api/topics${path}`, { body, fetch: deps.fetch })
		const json = parsed.flags.has('--json')
		const print = async (value: unknown, lines: string[]) => {
			if (json) await deps.out(JSON.stringify(value, null, 2))
			else for (const line of lines) await deps.out(line)
		}
		const path = (slug: string) => `/${encodeURIComponent(slug)}`
		/** The slug of the topic holding question `Q187` (find by its number). */
		const questionTopic = async (label: string): Promise<string> => {
			const id = parseQuestionIdLabel(label)
			const result = await call<TopicFindResult>('GET', `/find?q=${encodeURIComponent(`Q${id}`)}`)
			const hit = result.hits.find(item => item.question?.id === id)
			if (!hit) throw new UsageError(`No question ${safe(label, 20)}`)
			return hit.slug
		}

		switch (command) {
			case 'ls': {
				const snapshot = await call<TopicsSnapshot>('GET', parsed.flags.has('--all') ? '?all=1' : '')
				await print(snapshot, lsLines(snapshot))
				return 0
			}
			case 'find': {
				const query = parsed.positional.slice(1).join(' ').trim()
				if (query === '') throw new UsageError('find needs a QUERY (HELM·7, Q187 or words)')
				const result = await call<TopicFindResult>('GET', `/find?q=${encodeURIComponent(query)}`)
				if (json) {
					await print(result, [])
					return 0
				}
				const snapshot = await call<TopicsSnapshot>('GET', '?all=1')
				await print(result, findLines(result, new Map(snapshot.topics.map(topic => [topic.slug, topic]))))
				return 0
			}
			case 'show': {
				const topic = await call<TopicDetail>('GET', path(slugArg(parsed, 'show')))
				await print(topic, showLines(topic))
				return 0
			}
			case 'add': {
				const slug = slugArg(parsed, 'add')
				const title = parsed.values.get('--title')
				if (!title) throw new UsageError('add needs --title "…"')
				const topic = await call<TopicDetail>(
					'POST',
					'',
					compact({
						slug,
						title,
						area: parsed.values.get('--area'),
						state: await stateValue(parsed, deps),
						next: parsed.values.get('--next'),
						waitingOn: parsed.values.get('--waiting-on'),
						by: await byValue(parsed, deps),
					}),
				)
				await print(topic, [`Added topic ${topic.slug}${topicIdLabel(topic) ? ` (${topicIdLabel(topic)})` : ''}.`])
				return 0
			}
			case 'set':
			case 'next': {
				const slug = slugArg(parsed, command)
				const body =
					command === 'next'
						? { next: textArg(parsed, 2, 'next step text') }
						: compact({
								title: parsed.values.get('--title'),
								area: parsed.values.get('--area'),
								status: oneOfOption('--status', parsed.values.get('--status'), TOPIC_STATUSES),
								state: await stateValue(parsed, deps),
								next: parsed.values.get('--next'),
								waitingOn: parsed.values.get('--waiting-on'),
								turn: oneOfOption('--turn', parsed.values.get('--turn'), [...TOPIC_TURNS, 'auto'] as const),
							})
				const until = command === 'set' ? parsed.values.get('--until') : undefined
				if (until !== undefined) {
					const when = snoozeUntil(until, new Date())
					Object.assign(body, { until: when }, 'status' in body ? {} : { status: 'paused' })
				}
				const dropOpen = command === 'set' && parsed.flags.has('--drop-open')
				const reason = command === 'set' ? parsed.values.get('--reason') : undefined
				if (dropOpen && (body as { status?: string }).status !== 'done')
					throw new UsageError('--drop-open goes with --status done')
				if (reason !== undefined && !dropOpen) throw new UsageError('--reason goes with --drop-open')
				if (Object.keys(body).length === 0) throw new UsageError('set: nothing to change')
				let topic: TopicDetail
				try {
					topic = await call<TopicDetail>('POST', path(slug), {
						...body,
						...(dropOpen ? { dropOpen: true } : {}),
						...compact({ dropReason: reason, by: await byValue(parsed, deps) }),
					})
				} catch (error) {
					const refusal = openQuestionsRefusal(error)
					if (refusal === null) throw error
					deps.err(
						`Error: ${safe(refusal.error, 400)}\nAnswer them (helm topic answer), drop them one by one (helm topic drop), or close and drop them all: helm topic set ${safe(slug, 60)} --status done --drop-open [--reason "…"]`,
					)
					return 1
				}
				const closedWith = topic.status === 'done' && dropOpen ? dropOpenNote(topic) : ''
				await print(topic, [`Updated ${topic.slug}. Whose move: ${safe(topic.turn.text, 120)}.${closedWith}`])
				return 0
			}
			case 'snooze': {
				const slug = slugArg(parsed, command)
				const until = snoozeUntil(textArg(parsed, 2, 'when (tomorrow, 3d, 1w, 2026-12-20)'), new Date())
				if (until === null) throw new UsageError('snooze: when? (tomorrow, 3d, 1w, 2026-12-20)')
				const topic = await call<TopicDetail>('POST', path(slug), {
					status: 'paused',
					until,
					...compact({ by: await byValue(parsed, deps) }),
				})
				await print(topic, [`Snoozed ${topic.slug} until ${snoozeDay(until)}.`])
				return 0
			}
			case 'ask': {
				const slug = slugArg(parsed, 'ask')
				const text = textArg(parsed, 2, 'question text')
				const imageArgs = parsed.pairs['--image']
				const embedArgs = parsed.pairs['--embed']
				for (const [option, list] of [
					['--image', imageArgs],
					['--embed', embedArgs],
				] as const)
					if (list.length > ASK_VISUALS_MAX)
						throw new UsageError(
							`At most ${ASK_VISUALS_MAX} ${option} per question (got ${list.length}); attach more with helm topic attach ${slug} … --question QID`,
						)
				for (const item of [...imageArgs, ...embedArgs]) visualLabel('--image-label / --embed-label', item.label)
				for (const embed of embedArgs)
					if (!isPageUrl(embed.value))
						throw new UsageError(`--embed takes a page URL (http:// or https://), not ${safe(embed.value, 120)}`)
				// Every file is read and checked before the question exists: a bad path or a file Helm would refuse never
				// leaves a question without its image.
				const images: { image: LocalImage; label?: string }[] = []
				for (const item of imageArgs) images.push({ image: await readImage(item.value, deps), label: item.label })
				// So is every page against the embed allowlist (an older daemon without the route checks at attach).
				if (embedArgs.length > 0) {
					const policy = await call<{ hosts?: unknown }>('GET', '/embed-policy').catch(error => {
						if (error instanceof DaemonHttpError && error.status === 404) return null
						throw error
					})
					const hosts = Array.isArray(policy?.hosts)
						? policy.hosts.filter((host): host is string => typeof host === 'string')
						: null
					if (hosts !== null)
						for (const embed of embedArgs)
							if (embeddablePageUrl(embed.value.trim(), hosts) === null)
								throw new UsageError(
									`--embed ${safe(embed.value, 200)}: not an embeddable page. Topics embed pages on ${hosts.join(', ')} only (Settings → Topics → Embed hosts adds more); give any other page with --link instead.`,
								)
				}
				const by = await byValue(parsed, deps)
				const question = await call<TopicQuestion>(
					'POST',
					`${path(slug)}/questions`,
					compact({
						text,
						for: oneOfOption('--for', parsed.values.get('--for'), TOPIC_QUESTION_FOR) ?? 'jakub',
						source: parsed.values.get('--source'),
						links:
							parsed.pairs['--link'].length > 0
								? parsed.pairs['--link'].map(link => compact({ url: link.value, label: link.label }))
								: undefined,
						...(await deliveryTerminal(parsed, deps)),
						by,
					}),
				)
				// The topic as live events name it (its slug), also when it was asked by id (HELM·7).
				const topicSlug = await questionTopic(questionIdLabel(question)).catch(() => slug)
				// The question stands; each visual goes to it on its own, a failed one is reported with its retry.
				const attached: TopicVisual[] = []
				const failures: string[] = []
				const qid = questionIdLabel(question)
				const failure = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300)
				// A refusal (400: the daemon will say the same again) gets no Retry line; anything else may pass next time.
				const retryable = (error: unknown) => !(error instanceof DaemonHttpError && error.status === 400)
				for (const { image, label } of images) {
					try {
						attached.push(
							await call<TopicVisual>(
								'POST',
								`${path(slug)}/visuals`,
								imageBody(image, { label, question: question.id, by }),
							),
						)
					} catch (error) {
						failures.push(
							`Image ${safe(image.given, 300)} not attached: ${failure(error)}.${retryable(error) ? ` Retry: helm topic attach ${shellArg(topicSlug)} ${shellArg(image.path)} --question ${qid}${label ? ` --label ${shellArg(label)}` : ''}` : ''}`,
						)
					}
				}
				for (const { value, label } of embedArgs) {
					try {
						attached.push(
							await call<TopicVisual>(
								'POST',
								`${path(slug)}/visuals`,
								compact({ kind: 'page', url: value.trim(), label, question: question.id, by }),
							),
						)
					} catch (error) {
						failures.push(
							`Live page ${safe(value, 300)} not attached: ${failure(error)}.${retryable(error) ? ` Retry: helm topic attach ${shellArg(topicSlug)} ${shellArg(value.trim())} --question ${qid}${label ? ` --label ${shellArg(label)}` : ''}` : ''}`,
						)
					}
				}
				const imageCount = attached.filter(v => v.kind === 'image').length
				const pageCount = attached.length - imageCount
				const visualCount = [
					imageCount ? (imageCount === 1 ? '1 image' : `${imageCount} images`) : '',
					pageCount ? (pageCount === 1 ? '1 live page' : `${pageCount} live pages`) : '',
				]
					.filter(Boolean)
					.join(', ')
				// Left out when the lookup failed and the topic was given as `#12`: no link Helm can open.
				const link = topicLink(topicSlug, question.id)
				await print(images.length || embedArgs.length ? { ...question, visuals: attached } : question, [
					`Question ${qid} open in ${topicSlug}${question.signalId ? ` (Signals #${question.signalId})` : ''}${linkCount(question.links?.length ?? 0)}${visualCount ? `${linkCount(question.links?.length ?? 0) ? ',' : ' with'} ${visualCount}` : ''}.`,
					...(parseTopicLink(link) ? [`Link: ${link}`] : []),
					question.terminal
						? `The answer will be typed into Okena terminal ${question.terminal}.`
						: `Wait for the answer: helm events wait --kinds topic.answer,topic.drop --topic ${topicSlug} --question ${question.id}`,
				])
				for (const line of failures) deps.err(line)
				return failures.length ? 1 : 0
			}
			case 'answer': {
				if (questionFirst(parsed)) parsed.positional.splice(1, 0, await questionTopic(parsed.positional[1] as string))
				const slug = slugArg(parsed, 'answer')
				const id = questionArg(parsed, 2, 'question id')
				if (parsed.values.has('--decided-by') && !parsed.flags.has('--decide'))
					throw new UsageError('--decided-by goes with --decide')
				if (parsed.flags.has('--decide')) {
					// One write: the decision answers the open question with its text and takes the question.
					const decision = await call<TopicDecision>(
						'POST',
						`${path(slug)}/decisions`,
						compact({
							text: textArg(parsed, 3, 'answer text'),
							question: id,
							decidedBy: parsed.values.get('--decided-by'),
							by: await byValue(parsed, deps),
						}),
					)
					await print(decision, [
						`Question ${questionIdLabel(id)} answered; decision #${decision.id} recorded in ${slug}.`,
					])
					return 0
				}
				const question = await call<TopicQuestion>(
					'POST',
					`${path(slug)}/questions/${id}/answer`,
					compact({ text: textArg(parsed, 3, 'answer text'), by: await byValue(parsed, deps) }),
				)
				await print(question, [`Question ${questionIdLabel(question)} answered.`])
				return 0
			}
			case 'drop': {
				if (questionFirst(parsed)) parsed.positional.splice(1, 0, await questionTopic(parsed.positional[1] as string))
				const slug = slugArg(parsed, 'drop')
				const id = questionArg(parsed, 2, 'question id')
				const question = await call<TopicQuestion>(
					'POST',
					`${path(slug)}/questions/${id}/drop`,
					compact({ reason: parsed.values.get('--reason'), by: await byValue(parsed, deps) }),
				)
				await print(question, [`Question ${questionIdLabel(question)} dropped.`])
				return 0
			}
			case 'decide': {
				const slug = slugArg(parsed, 'decide')
				// --question: a topic question's id (Q12, #12 or 12), else the question in words.
				const questionRaw = parsed.values.get('--question')?.trim()
				const questionId = questionRaw !== undefined && parseQuestionIdLabel(questionRaw) !== null
				if (questionRaw === '') throw new UsageError('--question: a question id or the question in words')
				const decision = await call<TopicDecision>(
					'POST',
					`${path(slug)}/decisions`,
					compact({
						text: textArg(parsed, 2, 'decision text'),
						at: parsed.values.get('--at'),
						source: parsed.values.get('--source'),
						question: questionId
							? questionArg({ ...parsed, positional: ['', '', questionRaw as string] }, 2, '--question')
							: undefined,
						questionText: questionId ? undefined : questionRaw,
						decidedBy: parsed.values.get('--decided-by'),
						by: await byValue(parsed, deps),
					}),
				)
				await print(decision, [`Decision #${decision.id} recorded in ${slug}.`])
				return 0
			}
			case 'link': {
				const slug = slugArg(parsed, 'link')
				const kind = oneOfOption('KIND', parsed.positional[2], TOPIC_LINK_KINDS)
				if (!kind) throw new UsageError(`link needs KIND (${TOPIC_LINK_KINDS.join(', ')}) and REF`)
				const link = await call<TopicLink>(
					'POST',
					`${path(slug)}/links`,
					compact({
						kind,
						ref: textArg(parsed, 3, 'link REF'),
						label: parsed.values.get('--label'),
						by: await byValue(parsed, deps),
					}),
				)
				await print(link, [`Linked ${link.kind} #${link.id} to ${slug}.`])
				return 0
			}
			case 'unlink': {
				const slug = slugArg(parsed, 'unlink')
				const id = idArg(parsed, 2, 'link id')
				const by = await byValue(parsed, deps)
				const result = await call<{ removed: number }>(
					'DELETE',
					`${path(slug)}/links/${id}${by ? `?by=${encodeURIComponent(by)}` : ''}`,
				)
				await print(result, [`Removed link #${id} from ${slug}.`])
				return 0
			}
			case 'attach': {
				const slug = slugArg(parsed, 'attach')
				const target = textArg(parsed, 2, 'FILE or URL to attach')
				if (parsed.positional.length > 3)
					throw new UsageError('attach takes one FILE or URL (run it again for the next one)')
				const questionRaw = parsed.values.get('--question')
				const question = questionRaw === undefined ? undefined : parseQuestionIdLabel(questionRaw)
				if (question === null)
					throw new UsageError('--question: a question id (Q197, #197 or 197; helm topic show lists them)')
				const key = parsed.values.get('--key')
				if (key !== undefined && !TOPIC_VISUAL_KEY.test(key.trim()))
					throw new UsageError(
						`--key: letters, digits, dots, dashes and underscores, at most ${TOPIC_LIMITS.visualKey} (not ${safe(key, 80)})`,
					)
				const extra = {
					label: visualLabel('--label', parsed.values.get('--label')),
					question,
					key,
					by: await byValue(parsed, deps),
				}
				const page = isPageUrl(target)
				const body = page
					? compact({ kind: 'page' as const, url: target.trim(), ...extra })
					: imageBody(await readImage(target, deps), extra)
				const visual = await call<TopicVisual>('POST', `${path(slug)}/visuals`, body)
				const where = `${slug}${visual.questionId !== null ? ` (${questionIdLabel(visual.questionId)})` : ''}`
				const what =
					visual.kind === 'image' && visual.image
						? `image #${visual.id} to ${where}: ${visual.image.width}×${visual.image.height}, ${sizeText(visual.image.bytes)}`
						: `live page #${visual.id} to ${where}: ${safe(visual.url, 300)}`
				await print(visual, [
					`Attached ${what}${visual.key ? ` (key ${safe(visual.key, 64)}: replaces an older one with that key)` : ''}.`,
				])
				return 0
			}
			case 'visuals': {
				const slug = slugArg(parsed, 'visuals')
				const all = parsed.flags.has('--all')
				// Older daemons have no visuals route (404).
				const visuals = await call<TopicVisual[]>('GET', `${path(slug)}/visuals`)
				const listed = all ? visuals : visuals.filter(v => v.hiddenAt === null)
				const lines = listed.length
					? listed.map(v => visualLine(v, true))
					: [`No ${all ? '' : 'shown '}visuals in ${slug}. Attach one with helm topic attach ${slug} FILE|URL.`]
				if (!all) lines.push(...hiddenVisualsLine(visuals, slug, false))
				await print(listed, lines)
				return 0
			}
			case 'hide': {
				const slug = slugArg(parsed, 'hide')
				const id = idArg(parsed, 2, 'visual id')
				const show = parsed.flags.has('--show')
				const visual = await call<TopicVisual>(
					'POST',
					`${path(slug)}/visuals/${id}/hidden`,
					compact({ hidden: !show, by: await byValue(parsed, deps) }),
				)
				await print(visual, [show ? `Visual #${id} shown again in ${slug}.` : `Visual #${id} hidden in ${slug}.`])
				return 0
			}
			case 'detach': {
				const slug = slugArg(parsed, 'detach')
				const id = idArg(parsed, 2, 'visual id')
				const by = await byValue(parsed, deps)
				const result = await call<{ removed: number }>(
					'DELETE',
					`${path(slug)}/visuals/${id}${by ? `?by=${encodeURIComponent(by)}` : ''}`,
				)
				await print(result, [`Removed visual #${id} from ${slug}.`])
				return 0
			}
			default: {
				const slug = slugArg(parsed, 'log')
				if (parsed.flags.has('--meeting') && parsed.values.has('--kind'))
					throw new UsageError('Use --meeting or --kind, not both')
				const kind = parsed.flags.has('--meeting')
					? 'meeting'
					: oneOfOption('--kind', parsed.values.get('--kind'), TOPIC_LOG_KINDS)
				const event = await call<TopicEvent>(
					'POST',
					`${path(slug)}/log`,
					compact({
						text: textArg(parsed, 2, 'entry text'),
						kind,
						at: parsed.values.get('--at'),
						by: await byValue(parsed, deps),
					}),
				)
				await print(event, [`Logged ${event.kind} in ${slug}.`])
				return 0
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message.slice(0, 400) : String(error)
		deps.err(error instanceof UsageError ? `${message}\nRun helm topic help.` : `Error: ${message}`)
		return 1
	}
}

/** Process wiring for src/cli/helm.ts. */
export function runTopicProcess(args: string[]): Promise<number> {
	return runTopicCli(args, {
		out: line => {
			process.stdout.write(`${line}\n`)
		},
		err: line => process.stderr.write(`${line}\n`),
	})
}

export type { TopicSummary }
