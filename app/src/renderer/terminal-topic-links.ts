// Topic links in a Helm terminal (src/topics/topic-links.ts): `Q205`, `JVS·16` and `helm://topic/…` written as text,
// plus OSC 8 hyperlinks to helm://topic/…. Claude Code prints a Markdown link to a non-http scheme as `label (url)`
// plain text (checked with Claude Code 2.1.351 in a TERM_PROGRAM=Helm pty: only http(s) links become OSC 8), so the
// text matcher is what makes the dispatcher's `[Q205](helm://topic/…/q/205)` clickable: both the label and the URL.
// Like web links, a topic link opens only on ⌘-click, and it opens inside Helm (the Topics column), never through
// the OS: it works in an unpackaged dev run, where macOS may not route helm:// to this Helm.

import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { type TopicLinkTarget, findTopicLinkText, parseTopicLink } from '../../../src/topics/topic-links.js'

export interface TerminalTopicLinks {
	/** Opens the topic (the Topics column at the question). */
	open(target: TopicLinkTarget): void
	/** Whether `JVS-16` (a hyphen, not Helm's `·`) names a topic: the code is one of Helm's area codes. */
	knownCode?(code: string): boolean
}

/** How far a wrapped line is followed up or down (a link is short; it bounds the work per hover). */
const WRAPPED_LINES_MAX = 4

/** A logical line's text and, per UTF-16 unit, the cell it is drawn in (wide characters take two cells). */
export interface CellText {
	text: string
	/** For each code unit of `text`: its cell, 1-based like xterm's link ranges. */
	cells: Array<{ x: number; y: number }>
}

/** The cells of the lines `first`…`last` (1-based buffer rows), as one string with its cell map. */
export function cellText(lines: ReadonlyArray<{ y: number; line: IBufferLine }>): CellText {
	let text = ''
	const cells: CellText['cells'] = []
	for (const { y, line } of lines) {
		for (let x = 0; x < line.length; x++) {
			const cell = line.getCell(x)
			if (!cell || cell.getWidth() === 0) continue
			const chars = cell.getChars() || ' '
			text += chars
			for (let unit = 0; unit < chars.length; unit++) cells.push({ x: x + 1, y })
		}
	}
	return { text, cells }
}

/** The topic links of the line under the pointer (a wrapped line is read with its neighbours). */
export function topicLinkProvider(
	term: Pick<Terminal, 'buffer'>,
	links: TerminalTopicLinks,
	activate: (event: MouseEvent, target: TopicLinkTarget) => void,
): ILinkProvider {
	return {
		provideLinks(y, callback) {
			const buffer = term.buffer.active
			let first = y
			while (first > 1 && y - first < WRAPPED_LINES_MAX && buffer.getLine(first - 1)?.isWrapped) first--
			let last = y
			while (last - y < WRAPPED_LINES_MAX && buffer.getLine(last)?.isWrapped) last++
			const rows: Array<{ y: number; line: IBufferLine }> = []
			for (let row = first; row <= last; row++) {
				const line = buffer.getLine(row - 1)
				if (line) rows.push({ y: row, line })
			}
			const { text, cells } = cellText(rows)
			const found: ILink[] = []
			for (const match of findTopicLinkText(text, links.knownCode)) {
				const start = cells[match.start]
				const end = cells[match.end - 1]
				if (!start || !end || start.y > y || end.y < y) continue
				const target = match.target
				found.push({
					range: { start, end },
					text: text.slice(match.start, match.end),
					activate: event => activate(event, target),
				})
			}
			callback(found.length > 0 ? found : undefined)
		},
	}
}

/**
 * An OSC 8 sequence's data (`params;uri`) that Helm drops before xterm sees it: a hyperlink Helm would not open.
 * Topic links need xterm's `allowNonHttpProtocols`, which also makes `file:`, `vscode:`, `ssh:`… (eza, rg and delta
 * print them) look clickable while ⌘-click does nothing, and their range would hide a web or topic link written in
 * the same cells. Dropped, the label stays plain text, exactly as before topic links. The closing `8;;` passes.
 */
export function dropForeignOscLink(data: string): boolean {
	const at = data.indexOf(';')
	if (at < 0) return false
	const uri = data.slice(at + 1)
	return uri !== '' && terminalLinkKind(uri) === null
}

/** An OSC 8 hyperlink's target: a topic link, a web link (`http:`/`https:`), or nothing Helm opens. */
export function terminalLinkKind(uri: string): { topic: TopicLinkTarget } | { web: string } | null {
	const topic = parseTopicLink(uri)
	if (topic) return { topic }
	try {
		const url = new URL(uri)
		return url.protocol === 'http:' || url.protocol === 'https:' ? { web: uri } : null
	} catch {
		return null
	}
}
