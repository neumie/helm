// Which prompts in a Claude Code transcript are Jakub answering the agent himself (pure; TopicTerminalAnswers).
//
// Claude Code records every prompt the same way whoever typed it: Jakub at the keyboard, a Wispr Flow
// dictation (a paste), the dispatcher's `okena send`, an Okena prompt-API delivery (the agent dock's Reply, a
// Helm answer delivery). Provenance fields cannot tell them apart (all are `origin: human`,
// `promptSource: typed|queued`), so a prompt counts as Jakub's unless it is recognisably someone else's:
//
// - not a prompt at all: sidechain (subagent), meta, compact summary, task notification, SDK or system
//   prompts (their own `origin`/`promptSource`), tool results;
// - automatic: Claude's own tags (`<command-name>`, `<local-command-…>`, `<task-notification>`,
//   `<system-reminder>`, `<bash-input>` …), slash commands, interrupt markers, "This session is being
//   continued…", stop-hook feedback;
// - Helm's own: anything with an `<external>` fence (Topic answer delivery, Signals reply and hand-off
//   prompts all fence third-party text), and the delivery/reply headers themselves;
// - the dispatcher's relays: texts starting with its fixed openings ("Přečti si a proveď brief", "Jakub
//   rozhodl", "Doplnění od Jakuba", "Dispatcher…", "(dispečer)", "MANAGED…", "Reportuješ mně"…), or whose first
//   line names the dispatcher or Jakub in the third person ("Jakubova laťka"; never "jakubneumann" in a path).
//
// A paste with nothing typed around it DOES count (unlike Signals asks, signals-ask-resolver.ts): Jakub's
// dictated answers arrive as pastes. A dock Reply counts too: it is Jakub's own words, typed by Okena.

/** One prompt from a transcript line. */
export interface TerminalPrompt {
	uuid: string
	/** When Claude recorded it (ms). */
	at: number
	text: string
}

/** One of Jakub's prompts, with what the agent said just before it (`scanTranscript`). */
export interface JakubPrompt extends TerminalPrompt {
	/** Questions in the agent's last message before it (`questionLines`); null when none was read. */
	agentQuestions: number | null
	/** When the agent got its previous prompt (anyone's, ms); null when none was read before this one. */
	previousPromptAt: number | null
}

/** What a scan carries from one read of a transcript to the next. */
export interface TranscriptCarry {
	agentQuestions: number | null
	previousPromptAt: number | null
}

export const EMPTY_CARRY: TranscriptCarry = { agentQuestions: null, previousPromptAt: null }

export type NotJakubReason = 'empty' | 'command' | 'automatic' | 'interrupt' | 'helm' | 'dispatcher'

const PASTED_OPEN = /<pasted_content\b[^>]*>/g
const PASTED_CLOSE = /<\/pasted_content\b[^>]*>/g
const INTERRUPTED = /^\[Request interrupted by user/
const AUTOMATIC_OPENINGS = /^(This session is being continued|Stop hook feedback|Caveat: )/
const HELM_OPENINGS =
	/^(Jakub (answered|dropped) your (question|Signals ask) #\d|Someone other than Jakub (answered|dropped) )/
/** Folded (lowercase, no accents) openings of the dispatcher's relays. */
const DISPATCHER_OPENINGS = [
	'precti si a proved',
	'precti brief',
	'read and follow',
	'read and carry out',
	'quality gate kolo',
	'gate kolo',
	'jakub rozhodl',
	'jakub upresnuje',
	'doplneni od jakuba',
	'dalsi kolo od jakuba',
	'dalsi pozadavek od jakuba',
	'reportujes mne',
	'reportujes mi',
	'jsi agent',
	'dispatcher',
	'dispecer',
	'(dispatcher',
	'(dispecer',
	"i'm the dispatcher",
	'i am the dispatcher',
	'managed worktree',
	'managed by the dispatcher',
]
const DISPATCHER_WORD = /\b(dispecer|dispecera|dispecerovi|dispecerem|dispatcher)\b/
/** Jakub named in the third person (relays say "Jakub rozhodl", "Jakubova laťka"); he never writes so himself. */
const JAKUB_THIRD_PERSON = /\bjakub(a|ovi|em|ova|ovy|ovo|uv|ovu|ove|ovych|ovym|'s)?\b(?![@.\w])/
/** "Jakub" followed by a capitalised surname: another person of that name. */
const OTHER_JAKUB = /\bJakub(a|ovi|em|e)?\s+\p{Lu}\p{Ll}+/gu
/** The dispatcher's own job folder: its briefs and relays point there, Jakub's prompts do not. */
const DISPATCHER_JOB_PATH = /\/\.claude\/jobs\//
/** A slash command: `/name` alone or followed by arguments (a pasted file path is not one). */
const SLASH_COMMAND = /^\/[A-Za-z][\w:-]*(\s|$)/
/** Prompt text kept per transcript line (the answer is clipped further when stored). */
export const PROMPT_TEXT_MAX = 8000

/** Lowercase, accents dropped (comparison only). */
function fold(text: string): string {
	return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

/** The prompt with Claude Code's paste markers removed (the pasted text stays), trimmed. */
export function promptText(text: string): string {
	return text.replace(PASTED_OPEN, '').replace(PASTED_CLOSE, '').trim()
}

/** Okena's MCP channel wraps a prompt it delivers in `<channel …>…</channel>`. */
function unwrapChannel(text: string): string {
	const trimmed = text.trim()
	if (!trimmed.startsWith('<channel')) return text
	const end = trimmed.indexOf('>')
	if (end === -1) return text
	const inner = trimmed.slice(end + 1)
	return inner.trimEnd().replace(/<\/channel>$/, '')
}

/** Why a prompt is not Jakub answering the agent, or null when it is (see the file comment). */
export function promptNotByJakub(raw: string): NotJakubReason | null {
	const trimmed = raw.trim()
	if (trimmed.startsWith('<') && !trimmed.startsWith('<pasted_content')) return 'automatic'
	const text = promptText(raw)
	if (text === '') return 'empty'
	if (SLASH_COMMAND.test(text)) return 'command'
	if (INTERRUPTED.test(text)) return 'interrupt'
	if (AUTOMATIC_OPENINGS.test(text)) return 'automatic'
	if (/<external\b/i.test(text) || HELM_OPENINGS.test(text)) return 'helm'
	const folded = fold(text)
	if (DISPATCHER_OPENINGS.some(opening => folded.startsWith(opening))) return 'dispatcher'
	if (DISPATCHER_JOB_PATH.test(text)) return 'dispatcher'
	// Another Jakub by surname ("Jakub Kříž", a JVS contact) is not Jakub named in the third person.
	const firstLine = fold((text.split('\n', 1)[0] ?? '').replace(OTHER_JAKUB, ''))
	const opening = firstLine.slice(0, 240)
	if (DISPATCHER_WORD.test(opening) || JAKUB_THIRD_PERSON.test(opening)) return 'dispatcher'
	return null
}

function textOfContent(content: unknown): string | null {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return null
	const texts: string[] = []
	let images = 0
	for (const block of content) {
		if (!block || typeof block !== 'object') continue
		const { type, text } = block as { type?: unknown; text?: unknown }
		if (type === 'text' && typeof text === 'string') texts.push(text)
		else if (type === 'image') images += 1
	}
	if (texts.length > 0) return texts.join('\n')
	// A screenshot sent with no words: still Jakub answering.
	return images > 0 ? '[Image]' : null
}

/** A prompt's origin as Claude Code records it: only a person's prompt (or an Okena channel delivery) is one. */
function humanOrigin(record: { origin?: unknown; promptSource?: unknown }): boolean {
	const source = record.promptSource
	if (source !== undefined && source !== 'typed' && source !== 'queued') return false
	const origin = record.origin
	// Older Claude Code versions write typed prompts without an origin.
	if (origin === undefined || origin === null) return true
	const kind = (origin as { kind?: unknown }).kind
	return kind === 'human' || kind === 'channel'
}

/**
 * Pure: the prompt one Claude Code transcript line carries (a main-thread user record, or a prompt queued
 * while the agent worked), or null. Says nothing about who wrote it (`promptNotByJakub`).
 */
export function terminalPromptOfLine(line: string): TerminalPrompt | null {
	let value: unknown
	try {
		value = JSON.parse(line)
	} catch {
		return null
	}
	if (!value || typeof value !== 'object') return null
	const record = value as Record<string, unknown>
	if (record.isSidechain === true || record.isMeta === true) return null
	if (record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true) return null
	let at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
	if (!Number.isFinite(at) || typeof record.uuid !== 'string') return null
	// A prompt queued while the agent worked is written when the turn ends; `sentAtMs` is when it was sent.
	const sent = record.sentAtMs
	if (typeof sent === 'number' && Number.isFinite(sent) && sent > 0 && sent < at) at = sent
	let text: string | null = null
	if (record.type === 'user') {
		if (!humanOrigin(record)) return null
		const message = record.message as { role?: unknown; content?: unknown } | undefined
		text = textOfContent(message?.content)
	} else if (record.type === 'attachment') {
		const attachment = record.attachment as Record<string, unknown> | undefined
		if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'prompt') return null
		if (!humanOrigin(attachment)) return null
		text = textOfContent(attachment.prompt)
	}
	if (text === null) return null
	text = unwrapChannel(text)
	if (text.trim() === '') return null
	return { uuid: record.uuid, at, text: ownCopy(clip(text, PROMPT_TEXT_MAX)) }
}

/** At most `max` UTF-16 units, never ending in half a surrogate pair. */
function clip(text: string, max: number): string {
	if (text.length <= max) return text
	const code = text.charCodeAt(max - 1)
	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

/** A string that does not keep the parsed transcript line alive (V8 slices share their parent). */
function ownCopy(text: string): string {
	return Buffer.from(text, 'utf8').toString('utf8')
}

/** Pure: the text of a main-thread assistant message line, or null. */
export function agentTextOfLine(line: string): string | null {
	let value: unknown
	try {
		value = JSON.parse(line)
	} catch {
		return null
	}
	if (!value || typeof value !== 'object') return null
	const record = value as { type?: unknown; isSidechain?: unknown; message?: { content?: unknown } }
	if (record.type !== 'assistant' || record.isSidechain === true) return null
	const content = record.message?.content
	if (!Array.isArray(content)) return null
	const texts: string[] = []
	for (const block of content) {
		if (!block || typeof block !== 'object') continue
		const { type, text } = block as { type?: unknown; text?: unknown }
		if (type === 'text' && typeof text === 'string') texts.push(text)
	}
	return texts.length > 0 ? texts.join('\n') : null
}

/** Closing marks after a question's "?" (Markdown emphasis, brackets, quotes). */
const QUESTION_TAIL = /[\s*_)\]"'“”„»«`]+$/

/** Pure: how many lines of an agent's message ask something (end in "?"); fenced code does not count. */
export function questionLines(text: string): number {
	let count = 0
	let fenced = false
	for (const line of text.split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) {
			fenced = !fenced
			continue
		}
		if (!fenced && line.replace(QUESTION_TAIL, '').endsWith('?')) count += 1
	}
	return count
}

/** Jakub asking back instead of answering ("nechápu", "jak to myslíš", any question mark). */
const ASKS_BACK = /\b(nechapu|nerozumim|jak to myslis|co tim myslis|jak myslis)\b/

/** Pure: Jakub's prompt asks the agent something back rather than (only) answering it. */
export function asksBack(text: string): boolean {
	return text.includes('?') || ASKS_BACK.test(fold(text))
}

/**
 * Pure: Jakub's prompts among transcript lines in transcript order, each with what the agent said just before
 * it. `carry` continues an earlier read of the same transcript (EMPTY_CARRY for a fresh window).
 */
export function scanTranscript(
	lines: readonly string[],
	carry: TranscriptCarry = EMPTY_CARRY,
): { prompts: JakubPrompt[]; carry: TranscriptCarry } {
	const out: JakubPrompt[] = []
	let { agentQuestions, previousPromptAt } = carry
	for (const line of lines) {
		// Most lines are tool calls and results: skip them before parsing.
		if (line.includes('"type":"assistant"')) {
			if (!line.includes('"text"')) continue
			const text = agentTextOfLine(line)
			if (text !== null) agentQuestions = questionLines(text)
			continue
		}
		if (!line.includes('"type":"user"') && !line.includes('"queued_command"')) continue
		const prompt = terminalPromptOfLine(line)
		if (!prompt) continue
		if (promptNotByJakub(prompt.text) === null)
			// His words without Claude Code's paste markers: that is what the answer shows.
			out.push({ ...prompt, text: ownCopy(promptText(prompt.text)), agentQuestions, previousPromptAt })
		previousPromptAt = prompt.at
	}
	return { prompts: out, carry: { agentQuestions, previousPromptAt } }
}

/** Pure: Jakub's prompts among transcript lines, in transcript order. */
export function jakubPromptsOfLines(lines: readonly string[]): JakubPrompt[] {
	return scanTranscript(lines).prompts
}

/**
 * Pure: whether a prompt certainly answers this question, so Helm may close it. Only the plain case: the
 * question was asked in the agent's latest exchange (no other prompt since), it is the terminal's only open
 * question asked before the prompt, the agent's last message asked exactly one thing, and Jakub does not ask
 * back. Anything else may be about something else ("3 nechápu…" after two questions, a reply to a design pick
 * while a second question waits): the question stays open and is only marked.
 */
export function answersCertainly(prompt: JakubPrompt, askedAt: number, openBefore: number): boolean {
	if (openBefore !== 1) return false
	if (prompt.agentQuestions !== 1) return false
	if (prompt.previousPromptAt !== null && prompt.previousPromptAt >= askedAt) return false
	return !asksBack(prompt.text)
}

/** Conversation records read to decide where a window that starts mid-file begins. */
const COVERAGE_RECORDS = 8

/**
 * Pure: a time from which on these lines hold every prompt and the session existed, or null. Read from the
 * file's beginning (`fromStart`) that is its first conversation record; for a window that starts mid-file, only the
 * top-level `timestamp` of conversation records counts (snapshots carry older nested times, queued prompts
 * their sending time), and the latest of the first few, so it errs late: a question asked just before the
 * window is left open rather than answered by a prompt that might not be the first after it.
 */
export function coverageStart(lines: readonly string[], fromStart = false): number | null {
	let latest: number | null = null
	let seen = 0
	// From the file's beginning, the first record is when the session began: it existed from then on.
	const records = fromStart ? 1 : COVERAGE_RECORDS
	for (const line of lines) {
		if (seen >= records) break
		if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
		let record: { type?: unknown; timestamp?: unknown }
		try {
			record = JSON.parse(line) as { type?: unknown; timestamp?: unknown }
		} catch {
			continue
		}
		if (record.type !== 'user' && record.type !== 'assistant') continue
		const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
		if (!Number.isFinite(at)) continue
		seen += 1
		latest = latest === null ? at : Math.max(latest, at)
	}
	return latest
}

/**
 * Pure: which open questions a prompt answered. Each question takes the first of Jakub's prompts written after
 * it was asked (he usually answers several at once: "1. ne 2. ano 3. B" closes every question asked before it).
 */
export function answeringPrompts<Q extends { id: number; askedAt: string }, P extends TerminalPrompt>(
	questions: readonly Q[],
	prompts: readonly P[],
): { question: Q; prompt: P }[] {
	const sorted = [...prompts].sort((a, b) => a.at - b.at)
	const out: { question: Q; prompt: P }[] = []
	for (const question of questions) {
		const asked = Date.parse(question.askedAt)
		if (!Number.isFinite(asked)) continue
		const prompt = sorted.find(candidate => candidate.at > asked)
		if (prompt) out.push({ question, prompt })
	}
	return out
}
