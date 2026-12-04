// URLs written inside an agent ask's or answer's text (title, body), found so the Signals views can
// make them openable. Pure and dependency-free apart from the one link rule (`signalAskLinkUrl`),
// shared by Helm Remote, the desktop Signals panel and Electron main's opener, so what a view shows
// as a link and what main agrees to open are the same strings.
//
// The text is untrusted: a link is only ever a literal `http://`/`https://` URL as written, accepted
// by `signalAskLinkUrl` (no credentials, the authority shown is the host that opens), and the part
// shown as a link is exactly the URL that opens. Nothing is repaired or guessed (no scheme-less
// `example.com`, no `www.`).
import { signalAskLinkUrl } from './contract.js'

/** One run of text: plain, or a URL that opens exactly as shown (`text === url`). */
export type SignalTextPart = { text: string; url?: undefined } | { text: string; url: string }

/** At most this many links per text; any further URL stays plain text. */
export const SIGNAL_TEXT_LINKS_MAX = 64

/**
 * A URL candidate: a scheme at a word start (Markdown `_…_` emphasis counts as one, `foo_https:`
 * does not), then everything up to a space, `<>"\`` or a
 * typographic quote (`„…“`, `«…»`) or the store's clipping `…`. A control, bidi mark or backslash
 * does NOT end it, so the link rule refuses the whole candidate rather than linking a prefix of
 * what is shown (`https://evil.com\.github.com/`). The `u` flag makes `\p{…}` and the lookbehind
 * work on whole code points.
 */
const CANDIDATE =
	/(?<![\p{L}\p{N}]_*)https?:\/\/[^\s<>"`\u201c\u201d\u201e\u2018\u2019\u201a\u00ab\u00bb\u2039\u203a\u2026]+/giu

/** Punctuation that ends a sentence or wraps a URL, never its last character. */
const TRAILING = new Set(['.', ',', ';', ':', '!', '?', "'", '*', '_', '~'])
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

/**
 * Drops trailing punctuation and closing brackets the URL did not open (`(see https://x/a_(b))`).
 * Linear: brackets are counted once (every trimmed character is a single UTF-16 unit).
 */
function trimTrailing(candidate: string): string {
	const counts = new Map<string, number>()
	for (const c of candidate)
		if (c in CLOSERS || c === '(' || c === '[' || c === '{') counts.set(c, (counts.get(c) ?? 0) + 1)
	let end = candidate.length
	while (end > 0) {
		const last = candidate[end - 1] as string
		if (TRAILING.has(last)) {
			end--
			continue
		}
		const opener = CLOSERS[last]
		if (opener !== undefined && (counts.get(last) ?? 0) > (counts.get(opener) ?? 0)) {
			counts.set(last, (counts.get(last) ?? 0) - 1)
			end--
			continue
		}
		break
	}
	return candidate.slice(0, end)
}

/**
 * Splits `text` into plain runs and links, in order; joining every part's `text` gives `text` back.
 * A candidate the link rule refuses stays plain, as does one cut off by the store's `…` (its tail is
 * missing, so it would open the wrong page).
 */
export function signalTextParts(text: string): SignalTextPart[] {
	const parts: SignalTextPart[] = []
	let plainFrom = 0
	let links = 0
	for (const match of text.matchAll(CANDIDATE)) {
		if (links >= SIGNAL_TEXT_LINKS_MAX) break
		const start = match.index
		// Cut by the store's `…` (checked before trimming, so `…/v1.…` is caught too).
		if (text[start + match[0].length] === '…') continue
		const raw = trimTrailing(match[0])
		const end = start + raw.length
		const url = signalAskLinkUrl(raw)
		if (url === null) continue
		if (start > plainFrom) parts.push({ text: text.slice(plainFrom, start) })
		parts.push({ text: url, url })
		plainFrom = end
		links++
	}
	if (plainFrom < text.length) parts.push({ text: text.slice(plainFrom) })
	return parts
}

/** Every URL `signalTextParts` makes a link in `text` (main opens only one of these). */
export function signalTextLinks(text: string): string[] {
	return signalTextParts(text).flatMap(part => (part.url === undefined ? [] : [part.url]))
}
