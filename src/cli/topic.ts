// `helm topic`: read and write Topics (long-running work such as Údržba) through the RUNNING daemon
// (`/api/topics`), which owns the DB. Never opens the DB. Agents (the dispatcher above all) keep a
// topic's state, next step, questions, decisions, links and history here; Jakub sees it in Helm.
// Printed text is agent-written data: control/bidi stripped and bounded.

import { readFile } from 'node:fs/promises'
import { oneLine } from '../agent-dock/text.js'
import { SIGNAL_TERMINAL_ID } from '../signals/contract.js'
import {
	TOPIC_LINK_KINDS,
	TOPIC_LOG_KINDS,
	TOPIC_QUESTION_FOR,
	TOPIC_STATUSES,
	TOPIC_TURNS,
	type TopicDecision,
	type TopicDetail,
	type TopicEvent,
	type TopicFindResult,
	type TopicLink,
	type TopicOpenQuestionsRefusal,
	type TopicQuestion,
	type TopicSummary,
	type TopicsSnapshot,
	snoozeDay,
} from '../topics/contract.js'
import { parseQuestionIdLabel, questionIdLabel, topicIdLabel } from '../topics/topic-id.js'
import { parseTopicLink, topicLink } from '../topics/topic-links.js'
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
                           shown under the question and on its Signals ask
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
  log SLUG "TEXT"          History entry: --kind note|meeting|agent (or
                           --meeting), --at TIME
  help                     Show this help

SLUG is a topic's slug or its id (HELM·7; also helm7, helm-7); helm topic find
looks either up. Ids never change, not even when a topic moves to another area.

Options:
  --by NAME          Who writes (default: this Okena terminal's name when
                     $OKENA_TERMINAL_ID is set, else "agent")
  --json             Machine-readable output
  --all              ls: include done topics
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
])
const FLAG_OPTIONS = new Set(['--json', '--all', '--meeting', '--deliver', '--decide', '--drop-open', '--help', '-h'])
/** Repeatable: `--link URL` opens a reference, `--link-label T` names the one before it. */
const LINK_OPTIONS = new Set(['--link', '--link-label'])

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
	ask: new Set(['--json', '--by', '--for', '--source', '--terminal', '--deliver', '--link', '--link-label']),
	answer: new Set(['--json', '--by', '--decide', '--decided-by']),
	drop: new Set(['--json', '--by', '--reason']),
	decide: new Set(['--json', '--by', '--at', '--source', '--question', '--decided-by']),
	link: new Set(['--json', '--by', '--label']),
	unlink: new Set(['--json', '--by']),
	log: new Set(['--json', '--by', '--kind', '--meeting', '--at']),
}

interface ParsedArgs {
	values: Map<string, string>
	flags: Set<string>
	positional: string[]
	/** `--link URL [--link-label T]` pairs in the order given. */
	links: { url: string; label?: string }[]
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
	const links: { url: string; label?: string }[] = []
	const seen = new Set<string>()
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string
		if (arg === '--') {
			positional.push(...args.slice(index + 1))
			break
		}
		if (arg.startsWith('--')) seen.add(arg)
		if (LINK_OPTIONS.has(arg)) {
			const value = args[++index]
			if (value === undefined || (value.startsWith('--') && value !== '--'))
				throw new UsageError(`Expected a value for ${arg}`)
			if (arg === '--link') links.push({ url: value })
			else {
				const last = links.at(-1)
				if (!last) throw new UsageError('--link-label names the --link before it')
				if (last.label !== undefined) throw new UsageError('--link-label given twice for one --link')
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
	return { values, flags, positional, links, seen }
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

/** `slug`: the topic's, for an open question's clickable link (helm://topic/<slug>/q/<n>). */
function questionLines(q: TopicQuestion, slug?: string): string[] {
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
	const open = slug && q.state === 'open' ? [`      link: ${topicLink(slug, q.id)}`] : []
	return [line, ...open, ...links]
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
	if (open.length) lines.push('', 'OPEN QUESTIONS', ...open.flatMap(q => questionLines(q, topic.slug)))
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
	if (resolved.length) lines.push('', 'RESOLVED QUESTIONS', ...resolved.slice(0, 10).flatMap(q => questionLines(q)))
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
		for (const name of [...parsed.values.keys(), ...parsed.flags, ...[...parsed.seen].filter(n => LINK_OPTIONS.has(n))])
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
				const question = await call<TopicQuestion>(
					'POST',
					`${path(slug)}/questions`,
					compact({
						text: textArg(parsed, 2, 'question text'),
						for: oneOfOption('--for', parsed.values.get('--for'), TOPIC_QUESTION_FOR) ?? 'jakub',
						source: parsed.values.get('--source'),
						links: parsed.links.length > 0 ? parsed.links : undefined,
						...(await deliveryTerminal(parsed, deps)),
						by: await byValue(parsed, deps),
					}),
				)
				// The topic as live events name it (its slug), also when it was asked by id (HELM·7).
				const topicSlug = await questionTopic(questionIdLabel(question)).catch(() => slug)
				// Left out when the lookup failed and the topic was given as `#12`: no link Helm can open.
				const link = topicLink(topicSlug, question.id)
				await print(question, [
					`Question ${questionIdLabel(question)} open in ${topicSlug}${question.signalId ? ` (Signals #${question.signalId})` : ''}${linkCount(question.links?.length ?? 0)}.`,
					...(parseTopicLink(link) ? [`Link: ${link}`] : []),
					question.terminal
						? `The answer will be typed into Okena terminal ${question.terminal}.`
						: `Wait for the answer: helm events wait --kinds topic.answer,topic.drop --topic ${topicSlug} --question ${question.id}`,
				])
				return 0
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
