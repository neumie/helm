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

export const isTopicWriteKind = (value: unknown): value is TopicWriteKind => value === 'note' || value === 'decision'

/** Lines as the store counts them: a run of blank lines is one, leading and trailing blank lines none. */
export function topicWriteLines(text: string): number {
	const lines: string[] = []
	for (const raw of text.replace(/\r\n|[\r\u2028\u2029]/g, '\n').split('\n')) {
		const line = raw.trimEnd()
		if (line === '' && (lines.length === 0 || lines.at(-1) === '')) continue
		lines.push(line)
	}
	while (lines.at(-1) === '') lines.pop()
	return lines.length
}

/** Why `as` cannot take this (already trimmed) text: '' = nothing written yet, null = it can go. */
export function topicWriteRefusal(trimmed: string, as: TopicWriteKind): string | null {
	if (trimmed === '') return ''
	if (trimmed.length > TOPIC_WRITE_MAX) return `At most ${TOPIC_WRITE_MAX} characters.`
	if (topicWriteLines(trimmed) > TOPIC_WRITE_LINES[as]) return `A ${as} keeps at most ${TOPIC_WRITE_LINES[as]} lines.`
	return null
}
