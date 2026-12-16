// What Jakub writes on a topic page himself (desktop and phone, §9 ruling 143): a history note or a decision, as
// his. Import-free and zod-free so the desktop renderer, Electron main, the Remote host and the phone share it.
//
// The daemon's store keeps a note to TOPIC_LIMITS.eventText/eventLines and a decision to decision/decisionLines and
// cuts the rest with "…" without refusing (store.ts cleanMultiline). Text written in Helm is refused before that
// instead, with the reason, so nothing Jakub wrote is lost silently. tests/topics-write-rules.test.ts holds these
// numbers equal to TOPIC_LIMITS and the line count equal to the store's.

export const TOPIC_WRITE_KINDS = ['note', 'decision'] as const
export type TopicWriteKind = (typeof TOPIC_WRITE_KINDS)[number]

/** Characters (UTF-16 units) either one keeps. */
export const TOPIC_WRITE_MAX = 1_000
/** Lines each keeps. */
export const TOPIC_WRITE_LINES: Readonly<Record<TopicWriteKind, number>> = { note: 20, decision: 12 }
/** The field shows a count from here on. */
export const TOPIC_WRITE_COUNT_FROM = 800

/** What the field says once the daemon recorded it. */
export const TOPIC_WRITE_RECEIPT: Readonly<Record<TopicWriteKind, string>> = {
	note: 'Sent. It is in History as your note.',
	decision: 'Saved under Decisions as yours.',
}

/**
 * A write whose outcome Helm never learnt (a timeout or a dropped connection after it went out): it may be recorded.
 * Notes and decisions have no guard against a second copy, so the field never sends it again by itself; Jakub checks
 * the history and says so (Checked) first. Electron main returns exactly this text, the renderer keys on it.
 */
export const TOPIC_WRITE_UNCONFIRMED = 'Not confirmed. Check the topic’s history before sending again.'

export const isTopicWriteKind = (value: unknown): value is TopicWriteKind => value === 'note' || value === 'decision'

/** Bidi overrides/isolates and marks: the store drops them before it counts anything. */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * The lines the store keeps of a multi-line text, before any limit: bidi marks and controls dropped, tabs as spaces,
 * every line break one LF, trailing spaces gone, a run of blank lines one, leading and trailing blank lines none.
 * store.ts cleanMultiline calls this too, so the refusal below and what the store keeps cannot drift apart.
 */
export function topicKeptLines(text: string): string[] {
	const kept: string[] = []
	for (const raw of text
		.replace(BIDI, '')
		.replace(/\r\n|[\r\u2028\u2029]/g, '\n')
		.replace(/\t/g, ' ')
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
		.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
		.split('\n')) {
		const line = raw.trimEnd()
		if (line === '' && (kept.length === 0 || kept.at(-1) === '')) continue
		kept.push(line)
	}
	while (kept.at(-1) === '') kept.pop()
	return kept
}

/** The text the store bounds (before its final trim): what Helm measures and what main sends. */
export const topicKeptText = (text: string): string => topicKeptLines(text).join('\n')

/** Characters the store counts against TOPIC_WRITE_MAX: what the field's count shows. */
export const topicWriteLength = (text: string): number => topicKeptText(text).length

/** Lines as the store counts them. */
export const topicWriteLines = (text: string): number => topicKeptLines(text).length

/** Why `as` cannot take this text: '' = nothing written yet, null = it can go. */
export function topicWriteRefusal(text: string, as: TopicWriteKind): string | null {
	const kept = topicKeptLines(text)
	const keptText = kept.join('\n')
	if (keptText.trim() === '') return ''
	if (keptText.length > TOPIC_WRITE_MAX) return `At most ${TOPIC_WRITE_MAX} characters.`
	if (kept.length > TOPIC_WRITE_LINES[as]) return `A ${as} keeps at most ${TOPIC_WRITE_LINES[as]} lines.`
	return null
}
