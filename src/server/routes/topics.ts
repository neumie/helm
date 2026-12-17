// Topics HTTP surface (`/api/topics/*`): the list the desktop and the phone read, one topic's
// detail, and every write `helm topic` and Helm's UI make (state, next step, questions, decisions,
// links, history). Mounted from api.ts. Topics are global: the active profile never changes what
// these routes read or write. A request carrying the local control token is Jakub (Helm's UI);
// any other names its writer with `by` (default `agent`).

import { Hono } from 'hono'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { z } from 'zod'
import type { DB } from '../../db/client.js'
import {
	TOPICS_REQUEST_BYTES,
	daemonTopicAnswerSchema,
	daemonTopicStatusSchema,
	daemonTopicWriteSchema,
} from '../../remote/topics-protocol.js'
import {
	EMPTY_TOPIC_LIVE,
	TOPIC_FIND_QUESTION_TEXT,
	TOPIC_SLUG,
	type Topic,
	type TopicDetail,
	type TopicFindHit,
	type TopicFindResult,
	type TopicLink,
	type TopicLive,
	type TopicOpenQuestionsRefusal,
	type TopicSummary,
	type TopicUpdate,
	type TopicsSnapshot,
	toTopicSummary,
	topicAnswerSchema,
	topicAskSchema,
	topicCreateSchema,
	topicDecideSchema,
	topicDropSchema,
	topicLinkSchema,
	topicLogSchema,
	topicUpdateSchema,
} from '../../topics/contract.js'
import { projectRemoteTopicDetail, projectRemoteTopicList } from '../../topics/remote-projection.js'
import { TOPIC_QUERY_MAX, searchTopics } from '../../topics/search.js'
import { closeQuestionAsk, fileQuestionAsk, refreshQuestionAskLinks } from '../../topics/signals-bridge.js'
import {
	TopicConflictError,
	TopicInvalidError,
	TopicLimitError,
	TopicNotFoundError,
	TopicOpenQuestionsError,
	type TopicStore,
} from '../../topics/store.js'
import { reservedTopicSlug } from '../../topics/topic-id.js'

/** What Helm sees around topics right now (TopicsObserver); the routes add the Signals asks. */
export interface TopicsLiveSource {
	live(topic: Topic, links: readonly TopicLink[]): TopicLive
	/** When the last observation finished; null before the first one. */
	observedAt(): string | null
	/** Ask for a fresh observation soon (after a link changed); never waits. */
	refresh?(): void
}

/** Named dependency carried on `ProfileContext.topics`; the routes serve the store without it. */
export interface TopicRouteDependencies {
	live?: TopicsLiveSource
	/** Called after every committed write with the topic's slug (the vault mirror). Must not throw or wait. */
	onChanged?: (slug: string) => void
	/** Whether the request carries the daemon's local control token (Helm's UI = Jakub). */
	controlAuthorized?: (c: Context) => boolean
	/**
	 * Whether a request carries Helm Remote's capability (`~/.helm/remote-signals-token`, shared with
	 * Remote Signals): the only credential `/remote/*` accepts (never the local control token). Absent =
	 * Remote Topics is not configured (503). docs/remote/topics-v1.md.
	 */
	remoteAuthorized?: (c: Context) => boolean
	/** `topics.okenaWebUrl`: where Helm Remote links an agent that waits for Jakub ('' = no link). Read per request. */
	okenaWebUrl?: () => string
	/** Test seam for the clock used by store writes. */
	now?: () => Date
}

// An 8000-unit question (TOPIC_LIMITS.question) escaped in JSON plus eight references.
const MAX_TOPIC_BODY_BYTES = 96 * 1024

function numericId(raw: string): number | null {
	if (!/^[1-9]\d{0,15}$/.test(raw)) return null
	const id = Number(raw)
	return Number.isSafeInteger(id) ? id : null
}

/**
 * A writer's name as it will read: compatibility forms folded, accents dropped, and only ASCII letters,
 * digits and a few separators kept, so the name shown and the name compared use one alphabet (no
 * lookalike letter of another script or of extended Latin can spell a name it does not have).
 */
export function agentName(by: string): string {
	return by
		.normalize('NFKC')
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.replace(/[^A-Za-z0-9 ._()#/+:@-]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

/** The letters and digits of a name, accents and case dropped (comparison only). */
function nameSkeleton(name: string): string {
	return name.replace(/[^a-z0-9]/gi, '').toLowerCase()
}

export function topicRoutes(db: DB, deps?: TopicRouteDependencies): Hono {
	const routes = new Hono()
	const body = bodyLimit({ maxSize: MAX_TOPIC_BODY_BYTES })
	const now = deps?.now ?? (() => new Date())
	const store = (): TopicStore => db.topics
	const isJakub = (c: Context) => deps?.controlAuthorized?.(c) === true
	/**
	 * Helm's UI writes as Jakub; anyone else as the `by` it gives, which may never claim to be Jakub
	 * (no name containing "jakub", so not "Jakub Neumann" or "Jakub (phone)" either;
	 * an agent relaying his answer writes under its own name).
	 */
	const writer = (c: Context, by: string | undefined) => {
		if (isJakub(c)) return 'Jakub'
		if (by === undefined) return by
		const name = agentName(by)
		if (name === '') return undefined
		if (nameSkeleton(name).includes('jakub'))
			throw new TopicInvalidError('Only Helm writes as Jakub; give your own name with --by')
		return name
	}

	const parseBody = async <T>(c: Context, schema: z.ZodType<T>): Promise<{ data: T } | { error: Response }> => {
		try {
			const parsed = schema.safeParse(await c.req.json())
			return parsed.success
				? { data: parsed.data }
				: { error: c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400) }
		} catch {
			return { error: c.json({ error: 'Invalid JSON body' }, 400) }
		}
	}

	const failure = (c: Context, err: unknown) => {
		if (err instanceof TopicNotFoundError) return c.json({ error: err.message }, 404)
		if (err instanceof TopicInvalidError) return c.json({ error: err.message }, 400)
		if (err instanceof TopicLimitError) return c.json({ error: err.message }, 429)
		if (err instanceof TopicOpenQuestionsError) {
			const refusal: TopicOpenQuestionsRefusal = {
				error: err.message,
				code: 'open_questions',
				openQuestions: err.openQuestions,
			}
			return c.json(refusal, 409)
		}
		if (err instanceof TopicConflictError) return c.json({ error: err.message }, 409)
		throw err
	}

	// A topic update; a close that drops its open questions (`dropOpen`) closes their Signals asks in the same
	// transaction, so a question never stays dropped with its ask still waiting (or the other way round).
	const close = (ref: string | number, input: TopicUpdate, at: Date, closer: 'jakub' | 'agent'): Topic =>
		store().transaction(() => {
			const { topic, dropped } = store().updateTopic(ref, input, at)
			for (const question of dropped) closeQuestionAsk(db, question, at, closer)
			return topic
		})

	const changed = (slug: string) => {
		try {
			deps?.onChanged?.(slug)
		} catch {
			// The write is committed; the mirror never fails it.
		}
	}

	const summaries = (topics: Topic[]): TopicSummary[] => {
		const asks = store().openAskCounts()
		return topics.map(topic => summary(topic, asks.get(topic.slug) ?? 0))
	}

	const summary = (topic: Topic, asks: number): TopicSummary => {
		const links = store().links(topic.id)
		const observed = deps?.live?.live(topic, links) ?? EMPTY_TOPIC_LIVE
		return toTopicSummary(topic, store().counts(topic.id), { ...observed, asks })
	}

	const detail = (topic: Topic): TopicDetail => {
		const asks = store().openAskCounts().get(topic.slug) ?? 0
		return {
			...summary(topic, asks),
			questions: store().questions(topic.id),
			decisions: store().decisions(topic.id),
			links: store().links(topic.id),
			events: store().events(topic.id),
		}
	}

	routes.get('/', c => {
		const all = c.req.query('all') === '1' || c.req.query('all') === 'true'
		const snapshot: TopicsSnapshot = {
			topics: summaries(store().list({ includeDone: all })),
			observedAt: deps?.live?.observedAt() ?? null,
		}
		return c.json({ data: snapshot })
	})

	routes.post('/', body, async c => {
		const parsed = await parseBody(c, topicCreateSchema)
		if ('error' in parsed) return parsed.error
		// `remote` and `find` are routes, `t46`/`q187` read like ids (D45): never a slug.
		if (reservedTopicSlug(parsed.data.slug))
			return c.json({ error: `The slug ${parsed.data.slug} is reserved; choose another` }, 400)
		try {
			const topic = store().create({ ...parsed.data, by: writer(c, parsed.data.by) }, now())
			changed(topic.slug)
			return c.json({ data: detail(topic) }, 201)
		} catch (err) {
			return failure(c, err)
		}
	})

	// ---------- Helm Remote (the phone, through the Remote host): docs/remote/topics-v1.md ----------
	// Only Remote's capability opens these, never the control token or no token at all. Not
	// configured (no capability loaded) answers 503, a missing or wrong capability 401. Mounted before
	// `/:ref` so `remote` never parses as a slug.
	const remoteBody = bodyLimit({ maxSize: TOPICS_REQUEST_BYTES })
	const remoteRefused = (c: Context): Response | null => {
		if (!deps?.remoteAuthorized) return c.json({ error: 'Remote Topics is not configured' }, 503)
		return deps.remoteAuthorized(c) ? null : c.json({ error: 'Unauthorized' }, 401)
	}
	/** A topic by its exact slug only (never a numeric id). */
	const remoteTopic = (slug: string): Topic | null => {
		if (!TOPIC_SLUG.test(slug)) return null
		const topic = store().get(slug)
		return topic && topic.slug === slug ? topic : null
	}
	const remoteDetail = (topic: Topic, at: Date) =>
		projectRemoteTopicDetail(detail(topic), at, { okenaWebUrl: deps?.okenaWebUrl?.() ?? '' })

	routes.get('/remote', c => {
		const refused = remoteRefused(c)
		if (refused) return refused
		const list = projectRemoteTopicList({
			topics: summaries(store().list({ includeDone: true })),
			observedAt: deps?.live?.observedAt() ?? null,
			now: now(),
		})
		return c.json({ data: list })
	})

	routes.get('/remote/:slug', c => {
		const refused = remoteRefused(c)
		if (refused) return refused
		const topic = remoteTopic(c.req.param('slug'))
		const projected = topic ? remoteDetail(topic, now()) : null
		return projected ? c.json({ data: projected }) : c.json({ error: 'Topic not found' }, 404)
	})

	// The phone is Jakub: the answer is recorded as his and closes the question's Signals ask as his.
	routes.post('/remote/:slug/questions/:id/answer', remoteBody, async c => {
		const refused = remoteRefused(c)
		if (refused) return refused
		const parsed = await parseBody(c, daemonTopicAnswerSchema)
		if ('error' in parsed) return parsed.error
		const topic = remoteTopic(c.req.param('slug'))
		if (!topic) return c.json({ error: 'Topic not found' }, 404)
		const id = numericId(c.req.param('id'))
		const question = id === null ? null : store().question(id)
		if (!question || question.topicId !== topic.id) return c.json({ error: 'Question not found' }, 404)
		// Only an open question for Jakub: anything else was answered, dropped or is not his to answer.
		if (question.for !== 'jakub' || question.state !== 'open')
			return c.json({ error: 'The question is no longer open for you' }, 409)
		try {
			const at = now()
			const answered = store().answer(question.id, parsed.data.text, 'Jakub', at)
			closeQuestionAsk(db, answered, at, 'jakub')
			changed(topic.slug)
			const projected = remoteDetail(store().require(topic.id), at)
			return projected ? c.json({ data: { topic: projected } }) : c.json({ error: 'Topic not found' }, 404)
		} catch (err) {
			return failure(c, err)
		}
	})

	// The phone is Jakub: close, pause or reopen the topic as his. `from` is what the phone showed; a
	// topic whose status changed meanwhile answers 409 so a tap never undoes someone else's change.
	routes.post('/remote/:slug/status', remoteBody, async c => {
		const refused = remoteRefused(c)
		if (refused) return refused
		const parsed = await parseBody(c, daemonTopicStatusSchema)
		if ('error' in parsed) return parsed.error
		const topic = remoteTopic(c.req.param('slug'))
		if (!topic) return c.json({ error: 'Topic not found' }, 404)
		try {
			const at = now()
			const updated = close(
				topic.id,
				{
					status: parsed.data.status,
					expectStatus: parsed.data.from,
					...(parsed.data.until === undefined ? {} : { until: parsed.data.until }),
					...(parsed.data.dropOpen === undefined ? {} : { dropOpen: parsed.data.dropOpen }),
					by: 'Jakub',
				},
				at,
				'jakub',
			)
			changed(updated.slug)
			const projected = remoteDetail(updated, at)
			return projected ? c.json({ data: { topic: projected } }) : c.json({ error: 'Topic not found' }, 404)
		} catch (err) {
			return failure(c, err)
		}
	})

	// The phone is Jakub: what he writes on the topic page himself (§9 ruling 143) is recorded as his, a history note
	// (`topic.note`) or a decision (`topic.decision`); the dispatcher wakes on either. Text the store would cut is
	// refused by the schema (400), never cut.
	routes.post('/remote/:slug/write', remoteBody, async c => {
		const refused = remoteRefused(c)
		if (refused) return refused
		const parsed = await parseBody(c, daemonTopicWriteSchema)
		if ('error' in parsed) return parsed.error
		const topic = remoteTopic(c.req.param('slug'))
		if (!topic) return c.json({ error: 'Topic not found' }, 404)
		try {
			const at = now()
			if (parsed.data.as === 'note') store().log(topic.id, { text: parsed.data.text, kind: 'note', by: 'Jakub' }, at)
			else store().decide(topic.id, { text: parsed.data.text, by: 'Jakub' }, at)
			changed(topic.slug)
			const projected = remoteDetail(store().require(topic.id), at)
			return projected ? c.json({ data: { topic: projected } }) : c.json({ error: 'Topic not found' }, 404)
		} catch (err) {
			return failure(c, err)
		}
	})

	// Find a topic by its id, a question's number or words (search.ts): the sidebar's search and `helm topic find`.
	routes.get('/find', c => {
		const query = (c.req.query('q') ?? '').slice(0, TOPIC_QUERY_MAX)
		const { topics, questions } = store().searchSources()
		const hits: TopicFindHit[] = searchTopics(query, topics, questions).map(hit => ({
			slug: hit.slug,
			field: hit.field,
			question: hit.question
				? {
						id: hit.question.id,
						text: hit.question.text.slice(0, TOPIC_FIND_QUESTION_TEXT),
						state: hit.question.state,
						for: hit.question.for,
					}
				: null,
		}))
		const result: TopicFindResult = { query, hits }
		return c.json({ data: result })
	})

	routes.get('/:ref', c => {
		const topic = store().get(c.req.param('ref'))
		return topic ? c.json({ data: detail(topic) }) : c.json({ error: `Topic ${c.req.param('ref')} not found` }, 404)
	})

	routes.post('/:ref', body, async c => {
		const parsed = await parseBody(c, topicUpdateSchema)
		if ('error' in parsed) return parsed.error
		try {
			const topic = close(
				c.req.param('ref'),
				{ ...parsed.data, by: writer(c, parsed.data.by) },
				now(),
				isJakub(c) ? 'jakub' : 'agent',
			)
			changed(topic.slug)
			return c.json({ data: detail(topic) })
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.post('/:ref/questions', body, async c => {
		const parsed = await parseBody(c, topicAskSchema)
		if ('error' in parsed) return parsed.error
		try {
			const at = now()
			const question = store().ask(c.req.param('ref'), { ...parsed.data, by: writer(c, parsed.data.by) }, at)
			const topic = store().require(question.topicId)
			// A question for Jakub also shows in Signals (unless Jakub asked it himself in Helm). Asked again
			// with references, its existing ask gets the merged links and nothing else.
			if (question.for === 'jakub' && !isJakub(c)) {
				if (question.signalId === null) fileQuestionAsk(db, topic, question, at)
				else if ((parsed.data.links?.length ?? 0) > 0) refreshQuestionAskLinks(db, topic, question, at)
			}
			changed(topic.slug)
			return c.json({ data: store().question(question.id) }, 201)
		} catch (err) {
			return failure(c, err)
		}
	})

	const questionOf = (c: Context) => {
		const ref = c.req.param('ref') ?? ''
		const topic = store().get(ref)
		if (!topic) throw new TopicNotFoundError(`Topic ${ref}`)
		const id = numericId(c.req.param('id') ?? '')
		const question = id === null ? null : store().question(id)
		if (!question || question.topicId !== topic.id) throw new TopicNotFoundError(`Question ${c.req.param('id')}`)
		return { topic, question }
	}

	routes.post('/:ref/questions/:id/answer', body, async c => {
		const parsed = await parseBody(c, topicAnswerSchema)
		if ('error' in parsed) return parsed.error
		try {
			const at = now()
			const { topic, question } = questionOf(c)
			const answered = store().answer(question.id, parsed.data.text, writer(c, parsed.data.by), at)
			closeQuestionAsk(db, answered, at, isJakub(c) ? 'jakub' : 'agent')
			changed(topic.slug)
			return c.json({ data: answered })
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.post('/:ref/questions/:id/drop', body, async c => {
		const parsed = await parseBody(c, topicDropSchema)
		if ('error' in parsed) return parsed.error
		try {
			const at = now()
			const { topic, question } = questionOf(c)
			const dropped = store().drop(question.id, parsed.data.reason, writer(c, parsed.data.by), at)
			closeQuestionAsk(db, dropped, at, isJakub(c) ? 'jakub' : 'agent')
			changed(topic.slug)
			return c.json({ data: dropped })
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.post('/:ref/decisions', body, async c => {
		const parsed = await parseBody(c, topicDecideSchema)
		if ('error' in parsed) return parsed.error
		try {
			const at = now()
			const decision = store().decide(c.req.param('ref'), { ...parsed.data, by: writer(c, parsed.data.by) }, at)
			if (parsed.data.question !== undefined) {
				const question = store().question(parsed.data.question)
				if (question) closeQuestionAsk(db, question, at, isJakub(c) ? 'jakub' : 'agent')
			}
			changed(store().require(decision.topicId).slug)
			return c.json({ data: decision }, 201)
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.post('/:ref/links', body, async c => {
		const parsed = await parseBody(c, topicLinkSchema)
		if ('error' in parsed) return parsed.error
		try {
			const link = store().link(c.req.param('ref'), { ...parsed.data, by: writer(c, parsed.data.by) }, now())
			changed(store().require(link.topicId).slug)
			deps?.live?.refresh?.()
			return c.json({ data: link }, 201)
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.delete('/:ref/links/:id', c => {
		const id = numericId(c.req.param('id'))
		if (id === null) return c.json({ error: 'Invalid link id' }, 400)
		try {
			const topic = store().require(c.req.param('ref'))
			store().unlink(topic.id, id, writer(c, c.req.query('by') || undefined), now())
			changed(topic.slug)
			deps?.live?.refresh?.()
			return c.json({ data: { removed: id } })
		} catch (err) {
			return failure(c, err)
		}
	})

	routes.post('/:ref/log', body, async c => {
		const parsed = await parseBody(c, topicLogSchema)
		if ('error' in parsed) return parsed.error
		try {
			const event = store().log(c.req.param('ref'), { ...parsed.data, by: writer(c, parsed.data.by) }, now())
			changed(store().require(event.topicId).slug)
			return c.json({ data: event }, 201)
		} catch (err) {
			return failure(c, err)
		}
	})

	return routes
}
