// Topic Markdown for the vault mirror (mirror.ts): the text an agent wrote stays the Markdown it wrote
// (paragraphs, line breaks, lists, headings, bold, code, quotes, tables, http(s)/mailto/relative links,
// [[wikilinks]]), and only what would run, load, hide or reach outside the note is defused. Obsidian
// renders it, and plugins add their own syntax, so the rules are conservative: when the scanner is not
// sure what a construct is, it escapes it.
//
// Defused outside code: every `<` (raw HTML, comments, Templater `<% %>`, autolinks other than plain
// http(s)/mailto ones), `![` (image and `![[embed]]` loads), `%%` (comments hide text), `$$` (a math
// block runs to its closing pair), link destinations and reference definitions with a scheme other
// than http(s)/mailto (obsidian://, file:, javascript:, an entity- or escape-hidden scheme).
// In code: a fence keeps its code but loses its info string (```dataviewjs, ```button and other plugin
// blocks run or render), an inline code span starting with `=` or `$=` (Dataview inline queries and
// JavaScript) gets a zero-width space first, and an unclosed fence is closed at the end so it cannot
// swallow the rest of the note.

/** A fence line with any indent (fences inside list items sit deeper than three spaces). */
const FENCE = /^( *)(`{3,}|~{3,})(.*)$/
/** Quote markers and list item markers before a fence inside a quote, callout or list item. */
const CONTAINER_FENCE = /^((?: {0,3}>[ \t]?| *(?:[-+*]|\d{1,9}[.)])[ \t]+)+)(`{3,}|~{3,})(.*)$/
/**
 * Any line that could open a fence once its containers are read (quotes, list markers, any mix of
 * spaces and tabs). The scanner already dropped the info string of every fence it opened; a line
 * still carrying one is one the scanner read as code or text. The last pass makes it inert, so a
 * parser that reads tabs or containers differently never gets a ```dataviewjs (or any plugin) block.
 */
const ANY_FENCE = /^([ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+[ \t>]*)*)(`{3,}|~{3,})(.*)$/

/** Tabs in a line's leading whitespace and container markers as spaces (tab stops of 4). */
function expandLeadingTabs(line: string): string {
	const lead = /^[ \t>*+\-0-9.)]*/.exec(line)?.[0] ?? ''
	if (!lead.includes('\t')) return line
	let column = 0
	let expanded = ''
	for (const char of lead) {
		if (char === '\t') {
			const width = 4 - (column % 4)
			expanded += ' '.repeat(width)
			column += width
		} else {
			expanded += char
			column++
		}
	}
	return expanded + line.slice(lead.length)
}

/**
 * The last pass (see ANY_FENCE): a fence-shaped line with an info string gets a zero-width space
 * before its marker. Dropping the info string instead would turn a line inside code into a closing
 * fence and let the text after it out of the code; with the space it neither opens nor closes.
 */
function inertInfoString(line: string): string {
	const fence = ANY_FENCE.exec(line)
	if (!fence) return line
	const run = fence[2] as string
	const info = fence[3] as string
	// A backtick run followed by text holding a backtick is an inline code span, not a fence.
	if (info.trim() === '' || (run[0] === '`' && info.includes('`'))) return line
	return `${fence[1]}\u200B${run}${info}`
}
const SAFE_DESTINATION = /^(?:https?:\/\/|mailto:)/i
const ZERO_WIDTH_SPACE = '​'

interface Fence {
	indent: number
	marker: string
}

const ENTITIES: Record<string, string> = { colon: ':', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", tab: '\t' }

/** A destination's text as a browser would read its scheme: entities, %XX and backslash escapes undone. */
function decodedDestination(destination: string): string {
	let value = destination.replace(/\\(.)/g, '$1')
	value = value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (raw, entity: string) => {
		if (!entity.startsWith('#')) return ENTITIES[entity.toLowerCase()] ?? raw
		const code =
			entity[1]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
		return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
	})
	try {
		value = decodeURIComponent(value)
	} catch {
		/* Malformed %XX stays as written. */
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop these before reading a scheme
	return value.replace(/[\u0000- \u007f]/g, '')
}

/** http(s) and mailto, or a relative path (no scheme at all, however it is spelled). */
function safeDestination(destination: string): boolean {
	const value = destination.startsWith('<') ? destination.slice(1) : destination
	if (SAFE_DESTINATION.test(value)) return true
	return !decodedDestination(value).includes(':')
}

/** An autolink `<…>` Helm leaves as Markdown: a plain http(s) URL or mailto address. */
const SAFE_AUTOLINK = /^<(?:https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/i

/** One run of text outside code: the escapes above. */
function defuseText(text: string): string {
	let out = ''
	for (let index = 0; index < text.length; index++) {
		const char = text[index] as string
		const rest = text.slice(index)
		if (char === '\\' && index + 1 < text.length) {
			// An escaped character is already literal: keep the pair (an escaped `[` cannot open a link).
			out += char + text[index + 1]
			index++
			continue
		}
		if (char === '<') {
			const autolink = SAFE_AUTOLINK.exec(rest)
			if (autolink) {
				out += autolink[0]
				index += autolink[0].length - 1
			} else out += '&lt;'
			continue
		}
		if (char === '!' && text[index + 1] === '[') {
			out += '!\\['
			index++
			continue
		}
		if ((char === '%' || char === '$') && text[index + 1] === char) {
			out += `\\${char}\\${char}`
			index++
			continue
		}
		if (char === ']' && text[index + 1] === '(') {
			// The destination may sit on the next line, out of this scanner's sight: an empty one here
			// is unsafe (an escaped `](` links nothing).
			const destination = /^\]\(\s*(<[^>\n]*>?|[^\s)]*)/.exec(rest)?.[1] ?? ''
			out += destination !== '' && safeDestination(destination) ? '](' : ']\\('
			index++
			continue
		}
		if (char === ']' && text[index + 1] === ':') {
			// A reference definition (`[x]: dest`, the destination maybe on the next line): an escaped
			// `]` reads the same and defines nothing.
			const destination = /^\]:[ \t]*(\S*)/.exec(rest)?.[1] ?? ''
			out += destination !== '' && safeDestination(destination) ? ']' : '\\]'
			continue
		}
		out += char
	}
	return out
}

/**
 * A line outside fences whose paragraph so far had an unmatched backtick run: Obsidian may pair that
 * run with one on this line, so no span here is trusted as code. Everything is defused (cosmetic in
 * real code: `&lt;` shows as written) and a `=` after any backtick run gets the Dataview guard.
 */
function defuseUntrustedLine(line: string): string {
	return defuseText(line).replace(/(`+)(\s*\$?=)/g, `$1${ZERO_WIDTH_SPACE}$2`)
}

/**
 * A line outside fences: code spans kept (with the Dataview guard), the rest defused. Returns whether
 * the line left a backtick run unmatched (the next lines of its paragraph are then untrusted).
 */
function defuseLine(line: string): { text: string; unmatched: boolean } {
	let unmatched = false
	let out = ''
	let index = 0
	while (index < line.length) {
		const tick = line.indexOf('`', index)
		if (tick === -1) {
			out += defuseText(line.slice(index))
			break
		}
		// A backslash right before the run escapes its first backtick.
		let slashes = 0
		for (let back = tick - 1; back >= index && line[back] === '\\'; back--) slashes++
		const run = /^`+/.exec(line.slice(tick))?.[0] ?? '`'
		if (slashes % 2 === 1) {
			out += defuseText(line.slice(index, tick)) + run
			index = tick + run.length
			continue
		}
		// The closing run: the next run of exactly the same length on this line.
		let close = -1
		const pattern = /`+/g
		pattern.lastIndex = tick + run.length
		for (let match = pattern.exec(line); match; match = pattern.exec(line))
			if (match[0].length === run.length) {
				close = match.index
				break
			}
		if (close === -1) {
			// No code span on this line: literal here, but Obsidian may close it on a later line.
			unmatched = true
			out += defuseText(line.slice(index, tick)) + run
			index = tick + run.length
			continue
		}
		const code = line.slice(tick + run.length, close)
		const guarded = /^\s*\$?=/.test(code) ? `${ZERO_WIDTH_SPACE}${code}` : code
		out += defuseText(line.slice(index, tick)) + run + guarded + run
		index = close + run.length
	}
	return { text: out, unmatched }
}

/**
 * Topic text as Markdown for a mirror note, defused as above. `inline`: the first line follows other
 * text on its line (a list item's lead), so it can never open a fence there.
 */
export function vaultMarkdown(text: string, { inline = false }: { inline?: boolean } = {}): string {
	const out: string[] = []
	let fence: Fence | null = null
	let untrusted = false
	const lines = text.replace(/\r\n?/g, '\n').split('\n').map(expandLeadingTabs)
	lines.forEach((line, row) => {
		const indent = /^ */.exec(line)?.[0].length ?? 0
		if (fence) {
			const closing = FENCE.exec(line)
			if (
				closing &&
				(closing[2] as string)[0] === fence.marker[0] &&
				(closing[2] as string).length >= fence.marker.length &&
				(closing[3] as string).trim() === ''
			) {
				out.push(line)
				fence = null
				return
			}
			// A line indented less than an indented fence ends its container, so it is not code.
			if (line.trim() === '' || indent >= fence.indent) {
				out.push(line)
				return
			}
			out.push(`${' '.repeat(fence.indent)}${fence.marker}`)
			fence = null
		}
		if (line.trim() === '') untrusted = false
		const opening = row === 0 && inline ? null : FENCE.exec(line)
		// A backtick fence's info string may not contain a backtick; otherwise it is an inline span.
		if (opening && !((opening[2] as string)[0] === '`' && (opening[3] as string).includes('`'))) {
			fence = { indent: (opening[1] as string).length, marker: opening[2] as string }
			untrusted = false
			out.push(`${opening[1]}${opening[2]}`)
			return
		}
		// A fence inside a quote, callout or list item: its info string goes too; its lines stay
		// defused (in a quote they carry the marker, so they are not followed here as code).
		const contained = row === 0 && inline ? null : CONTAINER_FENCE.exec(line)
		if (contained && !((contained[2] as string)[0] === '`' && (contained[3] as string).includes('`'))) {
			out.push(`${contained[1]}${contained[2]}`)
			untrusted = true
			return
		}
		if (untrusted) {
			out.push(defuseUntrustedLine(line))
			return
		}
		const defused = defuseLine(line)
		if (defused.unmatched) untrusted = true
		out.push(defused.text)
	})
	if (fence) out.push(`${' '.repeat((fence as Fence).indent)}${(fence as Fence).marker}`)
	return out.map(inertInfoString).join('\n')
}
