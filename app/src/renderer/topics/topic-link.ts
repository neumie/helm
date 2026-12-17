// Where a topic link goes (src/topics/topic-links.ts: `helm://topic/<ref>[/q/<n>]`, `Q205`, `JVS·16` in a terminal):
// the daemon's own search resolves it, the same matcher as the Topics search field and `helm topic find`, so a
// link and a typed id always find the same topic. Pure apart from the injected `find`.

import type { TopicLinkTarget } from '../../../../src/topics/topic-links.js'
import type { HelmResult, TopicFindResult } from '../../shared-helm'

export type TopicLinkResolution = { slug: string; question: number | null } | { problem: string }

/** The question's id as Helm prints it, or the topic ref as the link wrote it. */
function named(target: TopicLinkTarget): string {
	return target.question !== null ? `Q${target.question}` : `“${target.topic ?? ''}”`
}

/**
 * Resolves a link: a question (`Q205`, also with its topic) by its number, which is unique across every topic, so a
 * question link opens the topic that holds the question even when the link names another; a topic by its slug or
 * readable id, exactly: a hit whose slug is the link's own first (the search also matches `udrzba-2` to `udrzba2`).
 * The column may not list the topic yet (a topic made since its last poll): it opens once the next poll has it.
 */
export async function resolveTopicLink(
	find: (query: string) => Promise<HelmResult<TopicFindResult>>,
	target: TopicLinkTarget,
): Promise<TopicLinkResolution> {
	const question = target.question
	const query = question !== null ? `Q${question}` : (target.topic ?? '')
	if (query === '') return { problem: 'This link names no topic.' }
	const result = await find(query)
	if (!result.data) return { problem: `Could not open ${named(target)}: ${result.error ?? 'search failed'}.` }
	const hit =
		question !== null
			? result.data.hits.find(item => item.field === 'question-id' && item.question?.id === question)
			: (result.data.hits.find(item => item.field === 'id' && item.slug === target.topic) ??
				result.data.hits.find(item => item.field === 'id'))
	if (!hit)
		return { problem: question !== null ? `Question Q${question} not found.` : `Topic ${named(target)} not found.` }
	return { slug: hit.slug, question }
}
