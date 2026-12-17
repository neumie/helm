// Links to a topic and to one of its questions (Jakub 2026-12-17: „když napíšeš Q205, tak to by měl být link, na
// kterej když kliknu tak mi otevře ten topic v helmu“). Two forms, both open the topic page in Helm's Topics
// column with the question marked:
//
//   helm://topic/<ref>             the topic; <ref> is its slug or its readable id (`JVS·16`, `JVS-16`, `jvs16`)
//   helm://topic/<ref>/q/<number>  the same topic at one of its questions (`Q205` → 205)
//
// and, in a Helm terminal, the plain text `Q205` and `JVS·16` (findTopicLinkText). Claude Code prints a Markdown
// link to a non-http scheme as `label (url)` plain text, never as an OSC 8 hyperlink, so the terminal recognizes
// the URL text itself as well as the bare ids. A question's number is unique across every topic, so `Q205` alone
// names it; the topic part of a question link is for people reading the link.
//
// Imports only the import-free topic-id.ts: the CLI (prints links), Electron main (`open-url`) and the renderer
// (terminal links, the Topics column) share it.

import { TOPIC_ID_SEPARATOR, parseQuestionIdLabel, parseTopicIdLabel } from './topic-id.js'

/** Where a topic link goes. `topic` null: a bare question number (its topic is looked up). */
export interface TopicLinkTarget {
	/** The topic's slug or readable id as written in the link (`jvs-dodatky`, `JVS·16`). */
	topic: string | null
	/** The question's number (`Q205` → 205); null for the topic itself. */
	question: number | null
}

/** A ref longer than this is not one (slugs are short; it bounds what a link can carry). */
export const TOPIC_LINK_REF_MAX = 120

/** A whole link longer than this is not one. */
export const TOPIC_LINK_MAX = 256

/** `helm://topic/<slug>` or, with a question, `helm://topic/<slug>/q/<number>`. */
export function topicLink(topic: { slug: string } | string, questionId?: number | null): string {
	const slug = typeof topic === 'string' ? topic : topic.slug
	const base = `helm://topic/${encodeURIComponent(slug)}`
	return questionId ? `${base}/q/${questionId}` : base
}

/** A slug or readable id: letters, digits, `-`, `_`, `.`, the id separator `·`; nothing that could be a path. */
function topicRef(raw: string): string | null {
	let value: string
	try {
		value = decodeURIComponent(raw)
	} catch {
		return null
	}
	value = value.trim()
	if (value === '' || value.length > TOPIC_LINK_REF_MAX) return null
	return /^[\p{L}\p{N}][\p{L}\p{N}\-_.·]*$/u.test(value) ? value : null
}

/**
 * Pure: a `helm://topic/…` link → where it goes; null for anything else (another scheme, another host, a bad
 * ref or question number, extra path parts, a query or a fragment).
 */
export function parseTopicLink(raw: unknown): TopicLinkTarget | null {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > TOPIC_LINK_MAX) return null
	if (/[\p{Cc}\s]/u.test(raw)) return null
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return null
	}
	if (url.protocol !== 'helm:' || url.hostname !== 'topic') return null
	if (url.username || url.password || url.port || url.search || url.hash) return null
	const parts = url.pathname.split('/')
	// `/ref` or `/ref/q/205`; a trailing slash is tolerated, nothing else empty.
	if (parts[0] !== '') return null
	const rest = parts.slice(1)
	if (rest.length > 1 && rest[rest.length - 1] === '') rest.pop()
	const ref = topicRef(rest[0] ?? '')
	if (!ref) return null
	if (rest.length === 1) return { topic: ref, question: null }
	if (rest.length !== 3 || rest[1]?.toLowerCase() !== 'q') return null
	const question = parseQuestionIdLabel(rest[2] ?? '')
	return question === null ? null : { topic: ref, question }
}

/** One link found in a line of terminal text: `[start, end)` in UTF-16 code units of that text. */
export interface TopicLinkTextMatch {
	start: number
	end: number
	target: TopicLinkTarget
}

/** `helm://topic/…` as text, up to whitespace or a closing bracket/quote. */
const LINK_TEXT = /helm:\/\/topic\/[^\s()<>[\]{}"'`]+/g
/** Trailing punctuation a sentence puts after a link: never part of it. */
const LINK_TRAILING = /[.,;:!?]+$/
/** `JVS·16` (any code: the separator is Helm's own), or `JVS-16` for a code Helm knows. */
const ID_TEXT = /(?<![\p{L}\p{N}_/·.-])([A-Z]{1,5})([·-])([1-9]\d{0,8})(?![\p{L}\p{N}_]|[·.-]\p{N})/gu
/**
 * `Q205`: a capital Q and at least two digits (`Q1`…`Q4` are quarters, not questions). After a hyphen only in a
 * range of questions (`Q205-Q207`).
 */
const QUESTION_TEXT = /(?<![\p{L}\p{N}_/·.#])(?<!(?<!Q\d+)-)Q([1-9]\d{1,8})(?![\p{L}\p{N}_]|[·.-]\p{N})/gu
/** Longer than any link: not read at all (bounds the trailing-punctuation trim on a crafted line). */
const LINK_TEXT_MAX = TOPIC_LINK_MAX * 4

/**
 * Pure: the topic links in a line of terminal text, left to right, never overlapping: `helm://topic/…` URLs,
 * `Q205`, and topic ids. A topic id written with `·` always counts (only Helm prints it); written as `JVS-16`
 * it counts only when `knownCode` says the code is a topic area's (else `UTF-8` would be a link) and it has at least
 * two letters.
 */
export function findTopicLinkText(text: string, knownCode?: (code: string) => boolean): TopicLinkTextMatch[] {
	const found: TopicLinkTextMatch[] = []
	const taken = (start: number, end: number) => found.some(match => start < match.end && match.start < end)
	for (const match of text.matchAll(LINK_TEXT)) {
		if (match[0].length > LINK_TEXT_MAX) continue
		const raw = match[0].replace(LINK_TRAILING, '')
		const target = parseTopicLink(raw)
		const start = match.index ?? 0
		if (target) found.push({ start, end: start + raw.length, target })
	}
	for (const match of text.matchAll(QUESTION_TEXT)) {
		const start = match.index ?? 0
		const end = start + match[0].length
		const question = Number(match[1])
		if (!taken(start, end) && Number.isSafeInteger(question))
			found.push({ start, end, target: { topic: null, question } })
	}
	for (const match of text.matchAll(ID_TEXT)) {
		const start = match.index ?? 0
		const end = start + match[0].length
		const [, code = '', separator, seq = ''] = match
		if (code === 'Q' || taken(start, end)) continue
		// `JVS-16` only for a known code of two letters or more (`T` is the code of a topic with no area: `T-800`).
		if (separator !== TOPIC_ID_SEPARATOR && (code.length < 2 || !knownCode?.(code))) continue
		const id = parseTopicIdLabel(`${code}${TOPIC_ID_SEPARATOR}${seq}`)
		if (id) found.push({ start, end, target: { topic: `${id.code}${TOPIC_ID_SEPARATOR}${id.seq}`, question: null } })
	}
	return found.sort((a, b) => a.start - b.start)
}

/** What a link names, as Helm prints it: `Q205`, `JVS·16`, `jvs-dodatky`. */
export function topicLinkLabel(target: TopicLinkTarget): string {
	if (target.question !== null) return `Q${target.question}`
	return target.topic ?? ''
}
