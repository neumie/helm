// An agent ask's or answer's text as bounded Markdown (design §3.25), on the desktop Signals panel and
// in Helm Remote's Signals page alike: the body through the same safe renderer as topic text
// (safe-markdown.ts), its title and list previews as plain words (syntax dropped). The text is written
// by an agent, so untrusted: explicit React elements only, no HTML (raw HTML stays literal text), no
// images (their alt text), GFM tables and a single line break as a break. A link is only a URL that
// `signalTextLinks` finds written in the text (`[label](url)`, `<url>` or bare): exactly the strings
// desktop main agrees to open (`openTextLink` re-reads the thread and checks the URL against them),
// with the URL as the tooltip so a label never hides where it goes. Anything else stays its text.
// Written with `createElement` so a node test renders exactly what ships.
import type { ReactNode } from 'react'
import { type SignalTextPart, signalTextLinks, signalTextParts } from '../../../../src/signals/text-links.js'
import { markdownPlainText, renderSafeMarkdown } from '../safe-markdown.js'

/** Where a signal's links go: a new tab with no opener or referrer (Remote), or handed to main (desktop). */
export type SignalLinks = 'anchor' | { open(url: string): void }

/** The text as Markdown elements in a `div` of `className`; null when it is empty. */
export function signalMarkdown(text: string, className: string, links: SignalLinks): ReactNode {
	if (text.trim() === '') return null
	const openable = new Set(signalTextLinks(text))
	return renderSafeMarkdown(text, {
		className,
		plainClassName: `${className} ${className}-plain`,
		links,
		imageNoteClassName: null,
		tableClassName: `${className}-table`,
		breaks: true,
		href: (destination, label) =>
			openable.has(destination) && !misleads(label, destination) ? destination : undefined,
		linkTitles: true,
	})
}

/**
 * A label that could read as an address other than the one the link opens:
 * `[https://github.com/ok](https://evil.example)` would show one place and open another. Fail closed:
 * after NFKC, any invisible format character, slash, colon, `@`, `www` or dot-like mark between letters
 * or digits (`github.com`, `AGENTS.md`, `github․com` with a one-dot leader) keeps the link its label as
 * text. Only a plain label (`PR #640`, `návrh`) or the address itself links.
 */
function misleads(label: string, destination: string): boolean {
	const shown = label.normalize('NFKC').trim()
	if (shown === destination) return false
	return (
		/[\p{Cf}\p{Cc}/\\:@]|www/iu.test(shown) ||
		/[\p{L}\p{N}][.\u00B7\u2024\u2027\u2219\u22C5\u3002\u30FB\uFE52\uFF0E\uFF61][\p{L}\p{N}]/u.test(shown)
	)
}

/** An agent's title or a line of its body as plain words: `**Servisy:** jak?` → `Servisy: jak?`. */
export function signalPlainText(text: string): string {
	return markdownPlainText(text)
}

/**
 * An agent's title as plain words with the URLs still in it openable: the parts of its plain text,
 * where a URL is a link only when it is also a link of the text as written (what main opens).
 */
export function signalPlainParts(text: string): SignalTextPart[] {
	const openable = new Set(signalTextLinks(text))
	return signalTextParts(signalPlainText(text)).map(part =>
		part.url === undefined || openable.has(part.url) ? part : { text: part.text },
	)
}

/**
 * A one-line preview of an agent's body for a list row: the first line with words that are not just
 * the title again (agents often open the body with it, as a bold line), its Markdown syntax dropped.
 * Empty when there is none.
 */
export function signalBodyPreview(body: string, title: string): string {
	const heading = signalPlainText(title)
	// A preview needs only the opening lines; each bounded, so no line costs more than a few hundred units.
	for (const raw of body.split(/\r\n|[\n\r\u2028\u2029]/, 24)) {
		const line = raw.slice(0, 600).trim()
		// A table's delimiter row (`|---|:--:|`) carries no words.
		if (line.includes('-') && /^[|:\-\s]+$/.test(line)) continue
		const plain = signalPlainText(line.startsWith('|') ? tableRow(line) : line)
		if (plain !== '' && plain !== heading) return plain
	}
	return ''
}

/** A table row as its cells: `| a | b \\| c |` → `a · b | c` (an escaped pipe is a character). */
function tableRow(line: string): string {
	const inner = line.slice(1, line.endsWith('|') && !line.endsWith('\\|') ? -1 : undefined)
	return inner
		.split(/(?<!\\)\|/)
		.map(cell => cell.replaceAll('\\|', '|').trim())
		.filter(Boolean)
		.join(' · ')
}
