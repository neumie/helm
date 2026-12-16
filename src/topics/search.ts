// Finding a topic fast (Jakub 2026-12-16: „abych je rychle mohl hledat“): by its id (`HELM·7`), the number of one of
// its questions (`Q187`, `#187`), or words of its title, slug, area, state, next step or an open question.
// Pure and import-free: the daemon (`GET /api/topics/find`, `helm topic find`) and the Storybook fixture
// run the same matcher, so the sidebar and the CLI find the same topics in the same order.

/** What a search reads of a topic. */
export interface TopicSearchTopic {
	id: number
	slug: string
	title: string
	area: string
	status: 'active' | 'paused' | 'done'
	state: string
	next: string
	waitingOn: string
	updatedAt: string
	/**
	 * The topic's ids as typed (its readable id, its slug): a query that is exactly one of them, separators
	 * and case aside, finds this topic first.
	 */
	refs: readonly string[]
}

/** What a search reads of a question: every question is found by its number, open ones by their words too. */
export interface TopicSearchQuestion {
	id: number
	topicId: number
	text: string
	state: 'open' | 'answered' | 'dropped'
	for: 'jakub' | 'others'
}

/** Where a hit matched, best first: its id, a question's number, then the field the words were in. */
export type TopicSearchField = 'id' | 'question-id' | 'title' | 'slug' | 'area' | 'next' | 'state' | 'question'

export interface TopicSearchHit {
	topicId: number
	slug: string
	field: TopicSearchField
	/** The question the query named or whose words matched; null when the topic itself matched. */
	question: TopicSearchQuestion | null
	score: number
}

/** At most this many hits (the sidebar and `helm topic find` show them all). */
export const TOPIC_SEARCH_LIMIT = 50

/** A query longer than this is cut (nobody types it; it bounds the work). */
export const TOPIC_QUERY_MAX = 200

/** Lowercase, accents dropped (`Údržba` → `udrzba`), so typing without diacritics finds Czech titles. */
export function foldSearchText(text: string): string {
	return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

/** Letters and digits only: `HELM·7`, `helm-7` and `helm 7` all read `helm7`. */
export function compactRef(text: string): string {
	return foldSearchText(text).replace(/[^a-z0-9]/g, '')
}

export interface TopicQuery {
	/** The whole query, folded and compact (compared with topic refs). */
	compact: string
	/** `Q187`, `q 187`, `#187` or a bare `187`: a question number; null otherwise. */
	questionId: number | null
	/** A bare number (`187`): a question number typed without its `Q`. */
	bare: number | null
	/** The words, folded, each to be found somewhere in the topic. */
	words: string[]
}

const NUMBER = /^[1-9]\d{0,8}$/

/** Pure: what a query asks for. */
export function parseTopicQuery(raw: string): TopicQuery {
	const text = raw.slice(0, TOPIC_QUERY_MAX).trim()
	const folded = foldSearchText(text)
	const compact = compactRef(text)
	const question = /^(?:q\s*|#\s*)([1-9]\d{0,8})$/.exec(folded)
	const bare = NUMBER.test(folded) ? Number(folded) : null
	const words = folded.split(/[^\p{L}\p{N}]+/u).filter(word => word !== '')
	return {
		compact,
		questionId: question?.[1] ? Number(question[1]) : bare,
		bare,
		words,
	}
}

/** How good each field is for a word found in it (title above the state, the state above a question). */
const FIELD_SCORE: Record<'title' | 'slug' | 'area' | 'next' | 'state' | 'question', number> = {
	title: 60,
	slug: 50,
	area: 40,
	next: 30,
	state: 20,
	question: 15,
}

const STATUS_RANK = { active: 0, paused: 1, done: 2 } as const

/** A word's score in one field's text: 0 when absent, more at a word start. */
function wordScore(word: string, text: string, field: keyof typeof FIELD_SCORE): number {
	const at = text.indexOf(word)
	if (at === -1) return 0
	const start = at === 0 || !/[\p{L}\p{N}]/u.test(text.charAt(at - 1))
	return FIELD_SCORE[field] + (start ? 10 : 0)
}

/**
 * Pure: the topics a query finds, best first. Exactly a topic's id (`HELM·7`, `helm7`) or slug → that topic; a question's number
 * (`Q187`, `#187`, a bare `187`) → its topic with that question, answered or not; otherwise every word must
 * appear in the topic's title, slug, area, next step, state or waiting-on, or with the rest in one of its
 * open questions (that question comes with the hit). Ties: active before paused before closed, then the most
 * recently changed. An empty query finds nothing.
 */
export function searchTopics(
	raw: string,
	topics: readonly TopicSearchTopic[],
	questions: readonly TopicSearchQuestion[],
	limit = TOPIC_SEARCH_LIMIT,
): TopicSearchHit[] {
	const query = parseTopicQuery(raw)
	if (query.compact === '' && query.words.length === 0) return []
	const byId = new Map(topics.map(topic => [topic.id, topic]))
	const hits = new Map<number, TopicSearchHit>()
	const offer = (hit: TopicSearchHit) => {
		const known = hits.get(hit.topicId)
		if (!known || known.score < hit.score) hits.set(hit.topicId, hit)
	}

	// Its id or slug, exactly (separators and case aside: `HELM·7`, `helm7`, `helm-7`, `helm 7`).
	if (query.compact !== '')
		for (const topic of topics)
			if (topic.refs.some(ref => compactRef(ref) === query.compact))
				offer({ topicId: topic.id, slug: topic.slug, field: 'id', question: null, score: 1000 })
	// A question's number.
	if (query.questionId !== null) {
		const question = questions.find(item => item.id === query.questionId)
		const topic = question ? byId.get(question.topicId) : undefined
		if (question && topic)
			offer({
				topicId: topic.id,
				slug: topic.slug,
				field: 'question-id',
				question,
				score: query.bare === null ? 950 : 900,
			})
	}

	// Words: all of them in the topic, or the rest in one open question.
	if (query.words.length > 0) {
		const open = new Map<number, TopicSearchQuestion[]>()
		for (const question of questions) {
			if (question.state !== 'open') continue
			const list = open.get(question.topicId) ?? []
			list.push(question)
			open.set(question.topicId, list)
		}
		for (const topic of topics) {
			const fields = {
				title: foldSearchText(topic.title),
				slug: topic.slug.toLowerCase(),
				area: foldSearchText(topic.area),
				next: foldSearchText(topic.next),
				state: foldSearchText(`${topic.state}\n${topic.waitingOn}`),
			}
			let best: { field: TopicSearchField; score: number } | null = null
			let total = 0
			const missing: string[] = []
			for (const word of query.words) {
				let wordBest: { field: TopicSearchField; score: number } | null = null
				for (const field of ['title', 'slug', 'area', 'next', 'state'] as const) {
					const score = wordScore(word, fields[field], field)
					if (score > (wordBest?.score ?? 0)) wordBest = { field, score }
				}
				if (wordBest === null) missing.push(word)
				else {
					total += wordBest.score
					if (best === null || wordBest.score > best.score) best = wordBest
				}
			}
			if (missing.length === 0 && best !== null) {
				offer({ topicId: topic.id, slug: topic.slug, field: best.field, question: null, score: total })
				continue
			}
			// The missing words (and only then) in one open question.
			for (const question of open.get(topic.id) ?? []) {
				const text = foldSearchText(question.text)
				let extra = 0
				for (const word of missing) {
					const score = wordScore(word, text, 'question')
					if (score === 0) {
						extra = -1
						break
					}
					extra += score
				}
				if (extra > 0) offer({ topicId: topic.id, slug: topic.slug, field: 'question', question, score: total + extra })
			}
		}
	}

	return [...hits.values()]
		.sort((a, b) => {
			if (a.score !== b.score) return b.score - a.score
			const ta = byId.get(a.topicId)
			const tb = byId.get(b.topicId)
			const rank = STATUS_RANK[ta?.status ?? 'done'] - STATUS_RANK[tb?.status ?? 'done']
			if (rank !== 0) return rank
			return (tb?.updatedAt ?? '').localeCompare(ta?.updatedAt ?? '') || a.topicId - b.topicId
		})
		.slice(0, Math.max(0, limit))
}
