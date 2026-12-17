// An in-memory Topics host for stories and browser tests (Storybook only, never production): the
// desktop column's fixture topics (topics/topics-fixtures.ts) as the Remote host would serve them.
// The daemon's own projection is src/topics/remote-projection.ts; this one only feeds the fixture.
import type {
	RemoteTopicDetail,
	RemoteTopicResponse,
	RemoteTopicSummary,
	RemoteTopicVisual,
	RemoteTopicsResponse,
} from '../../../../src/remote/topics-protocol.js'
import type { TopicDecision, TopicDetail, TopicEvent } from '../../shared-helm'
import { snoozeDay, tileCounts } from '../topics/model.js'
import { WAITING_AGENT_MESSAGE, topicDetailFixtures } from '../topics/topics-fixtures.js'
import { RemoteTopicsError, type RemoteTransport } from './transport.js'

export interface TopicsFixtureOptions {
	hostEpoch?: string
	latencyMs?: number
	readOnly?: boolean
	unsupported?: boolean
	empty?: boolean
	/** The next answer is refused as stale (the question was answered elsewhere). */
	stale?: boolean
	/** The next answer applies but its response is lost. */
	unknown?: boolean
	/**
	 * Údržba's Human worktree with its agent waiting (as the desktop fixture): `message` its last message,
	 * `unread` none could be read. Without `okenaUrl` the page has no Open Okena link.
	 */
	agentWaits?: 'message' | 'unread'
	/** The host's `topics.okenaWebUrl`. */
	okenaUrl?: string
	/**
	 * Údržba carries visuals (docs/plans/topics/visuals.md §7): stand-in screenshots drawn on a canvas (real PNG
	 * bytes, served through `topicVisualImage`), one tied to its first question, a Storybook page the phone can
	 * open and a dev-server page that stays on the Mac.
	 */
	visuals?: boolean
	/** With `visuals`: image reads fail (the phone shows its Retry). */
	visualsFail?: boolean
}

export interface TopicsFixtureAnswer {
	slug: string
	questionId: number
	text: string
	hostEpoch: string
}

const EPOCH = '00000000-0000-4000-8000-0000000000aa'
const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/
/** The daemon serves only credential-free http(s) references (remote-projection.ts); fixtures are plain. */
const WEB = /^https?:\/\/[^\s@]+$/

function summary(detail: TopicDetail): RemoteTopicSummary {
	const counts = tileCounts(detail)
	return {
		slug: detail.slug,
		title: detail.title,
		area: detail.area,
		status: detail.status,
		...(detail.status === 'paused' && detail.snoozedUntil ? { snoozedUntil: detail.snoozedUntil } : {}),
		turn: detail.turn.turn,
		turnText: detail.turn.text,
		next: detail.next,
		updatedAt: detail.updatedAt,
		questions: counts.questions,
		worktrees: counts.worktrees,
		working: detail.live.worktrees.filter(worktree => worktree.working).length,
		pullRequests: counts.prs,
		tasks: counts.tasks,
	}
}

// ---------- visuals: stand-in screenshots ----------

interface FixtureShot {
	label: string
	width: number
	height: number
	/** Tied to the topic's first open question for Jakub. */
	question?: boolean
	draw: (context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, width: number, height: number) => void
}

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

const MACHINES = [
	['JCB 531-70', 'Hala B', 'ok'],
	['Manitou MT 1840', 'Středisko Brno', 'warn'],
	['Liebherr LTM 1050', 'Servis', 'bad'],
	['Bobcat T590', 'Hala A', 'ok'],
	['Genie S-65', 'Zakázka Kolín', 'warn'],
	['Haulotte HA16', 'Hala B', 'ok'],
	['Merlo P40.17', 'Středisko Praha', 'ok'],
	['JLG 660SJ', 'Servis', 'bad'],
	['Terex TA6', 'Hala A', 'ok'],
] as const

function rounded(context: Context, x: number, y: number, width: number, height: number, radius: number): void {
	context.beginPath()
	context.roundRect(x, y, width, height, radius)
	context.fill()
}

/** A desktop admin screen: the machine list with its traffic-light state (`warn` in the given yellow). */
function machineList(yellow: string, title: string) {
	return (context: Context, width: number, height: number) => {
		context.fillStyle = '#f6f7f9'
		context.fillRect(0, 0, width, height)
		context.fillStyle = '#1f2937'
		context.fillRect(0, 0, 220, height)
		context.fillStyle = '#ffffff'
		context.font = '600 20px system-ui, sans-serif'
		context.fillText('Crane Rental', 24, 44)
		context.font = '15px system-ui, sans-serif'
		for (const [index, item] of ['Přehled', 'Stroje', 'Servis', 'Zakázky', 'Sklad'].entries()) {
			context.fillStyle = index === 1 ? '#ffffff' : '#9ca3af'
			if (index === 1) {
				context.fillStyle = '#374151'
				rounded(context, 12, 84 + index * 40, 196, 32, 6)
				context.fillStyle = '#ffffff'
			}
			context.fillText(item, 28, 105 + index * 40)
		}
		context.fillStyle = '#111827'
		context.font = '600 26px system-ui, sans-serif'
		context.fillText(title, 260, 60)
		context.fillStyle = '#ffffff'
		rounded(context, 260, 90, width - 300, height - 130, 10)
		context.font = '600 14px system-ui, sans-serif'
		context.fillStyle = '#6b7280'
		for (const [x, text] of [
			[290, 'Stav'],
			[360, 'Stroj'],
			[660, 'Umístění'],
			[920, 'Poslední revize'],
		] as const)
			context.fillText(text, x, 128)
		const colors = { ok: '#16a34a', warn: yellow, bad: '#dc2626' } as const
		context.font = '15px system-ui, sans-serif'
		const rows = Math.min(MACHINES.length, Math.floor((height - 190) / 52))
		for (let index = 0; index < rows; index++) {
			const [name, place, state] = MACHINES[index] as (typeof MACHINES)[number]
			const y = 150 + index * 52
			context.fillStyle = '#e5e7eb'
			context.fillRect(280, y, width - 340, 1)
			context.fillStyle = colors[state]
			context.beginPath()
			context.arc(306, y + 26, 9, 0, Math.PI * 2)
			context.fill()
			context.fillStyle = '#111827'
			context.fillText(name, 360, y + 31)
			context.fillStyle = '#4b5563'
			context.fillText(place, 660, y + 31)
			context.fillText(`${((index * 7) % 28) + 1}. 11. 2026`, 920, y + 31)
		}
	}
}

/** A phone screen: one service record with its checklist. */
function serviceRecord(context: Context, width: number, height: number): void {
	context.fillStyle = '#ffffff'
	context.fillRect(0, 0, width, height)
	context.fillStyle = '#111827'
	context.font = '600 40px system-ui, sans-serif'
	context.fillText('9:41', 48, 70)
	context.font = '600 48px system-ui, sans-serif'
	context.fillText('Servisní záznam', 48, 190)
	context.fillStyle = '#6b7280'
	context.font = '32px system-ui, sans-serif'
	context.fillText('Manitou MT 1840 · Středisko Brno', 48, 245)
	const items = ['Hydraulika', 'Brzdy', 'Pneumatiky', 'Osvětlení', 'Bezpečnostní pás', 'Výložník']
	for (const [index, item] of items.entries()) {
		const y = 310 + index * 130
		context.fillStyle = '#f3f4f6'
		rounded(context, 40, y, width - 80, 110, 20)
		context.fillStyle = '#111827'
		context.font = '34px system-ui, sans-serif'
		context.fillText(item, 80, y + 66)
		context.fillStyle = index === 2 ? '#f59e0b' : '#16a34a'
		rounded(context, width - 250, y + 28, 170, 54, 27)
		context.fillStyle = '#ffffff'
		context.font = '600 28px system-ui, sans-serif'
		context.fillText(index === 2 ? 'Ověřit' : 'V pořádku', width - 232, y + 65)
	}
	context.fillStyle = '#2563eb'
	rounded(context, 40, height - 170, width - 80, 110, 24)
	context.fillStyle = '#ffffff'
	context.font = '600 36px system-ui, sans-serif'
	context.fillText('Uložit záznam', width / 2 - 115, height - 103)
}

const SHOTS: readonly FixtureShot[] = [
	{
		label: 'Varianta A: nová žlutá jen pro semafor',
		width: 1280,
		height: 760,
		question: true,
		draw: machineList('#eab308', 'Stroje (varianta A)'),
	},
	{
		label: 'Varianta B: posunutý warning',
		width: 1280,
		height: 760,
		question: true,
		draw: machineList('#f97316', 'Stroje (varianta B)'),
	},
	{ label: 'P6 přehled strojů po callu 4. 12.', width: 1280, height: 800, draw: machineList('#f59e0b', 'Stroje') },
	{ label: 'Servisní záznam na telefonu', width: 750, height: 1500, draw: serviceRecord },
]

const PAGES: readonly { label: string; url?: string }[] = [
	{
		label: 'Storybook: P6 semafor',
		url: 'https://storybook.crane-rental.example/?path=/story/proposals-p6-semafor--zluta',
	},
	{ label: 'Dev server: přehled strojů' },
]

/** A header-only PNG of the right size, where no canvas exists (Node tests): enough for every check but a decode. */
function headerPng(width: number, height: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(8 + 25 + 12 + 12)
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
	const view = new DataView(bytes.buffer)
	view.setUint32(8, 13)
	bytes.set([0x49, 0x48, 0x44, 0x52], 12)
	view.setUint32(16, width)
	view.setUint32(20, height)
	bytes.set([8, 6, 0, 0, 0], 24)
	bytes.set([0x49, 0x44, 0x41, 0x54], 37)
	bytes.set([0x49, 0x45, 0x4e, 0x44], 49)
	return bytes
}

async function drawShot(shot: FixtureShot): Promise<Uint8Array<ArrayBuffer>> {
	if (typeof OffscreenCanvas === 'function') {
		const canvas = new OffscreenCanvas(shot.width, shot.height)
		const context = canvas.getContext('2d')
		if (context) {
			shot.draw(context, shot.width, shot.height)
			return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
		}
	}
	return headerPng(shot.width, shot.height)
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	if (globalThis.crypto?.subtle) {
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
		return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
	}
	// No hash in a non-secure context: any stable 64-hex value (the phone then compares only the length).
	let hash = 0x811c9dc5
	for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
	return hash.toString(16).padStart(8, '0').repeat(8)
}

interface FixtureVisuals {
	visuals: RemoteTopicVisual[]
	bytes: Map<number, Uint8Array<ArrayBuffer>>
}

async function fixtureVisuals(questionId: number | null): Promise<FixtureVisuals> {
	const bytes = new Map<number, Uint8Array<ArrayBuffer>>()
	const visuals: RemoteTopicVisual[] = []
	let id = 9100
	for (const shot of SHOTS) {
		id++
		const png = await drawShot(shot)
		bytes.set(id, png)
		visuals.push({
			id,
			kind: 'image',
			label: shot.label,
			...(shot.question && questionId !== null ? { question: questionId } : {}),
			width: shot.width,
			height: shot.height,
			bytes: png.length,
			sha256: await sha256(png),
		})
	}
	for (const page of PAGES) {
		id++
		visuals.push({ id, kind: 'page', label: page.label, ...(page.url ? { url: page.url } : {}) })
	}
	// Newest first, as the daemon sends them.
	return { visuals: visuals.reverse(), bytes }
}

function detailOf(detail: TopicDetail, okenaUrl?: string, visuals?: RemoteTopicVisual[]): RemoteTopicDetail {
	const head = summary(detail)
	return {
		slug: head.slug,
		title: head.title,
		area: head.area,
		status: head.status,
		...(head.snoozedUntil ? { snoozedUntil: head.snoozedUntil } : {}),
		turn: head.turn,
		turnText: head.turnText,
		next: head.next,
		updatedAt: head.updatedAt,
		state: detail.state,
		waitingOn: detail.waitingOn,
		counts: {
			questions: head.questions,
			worktrees: head.worktrees,
			working: head.working,
			pullRequests: head.pullRequests,
			tasks: head.tasks,
		},
		questions: detail.questions
			.filter(question => question.state === 'open')
			.map(question => ({
				id: question.id,
				text: question.text,
				for: question.for,
				source: question.source,
				askedBy: question.askedBy,
				askedAt: question.askedAt,
				links: (question.links ?? []).filter(link => WEB.test(link.url)),
			})),
		decisions: detail.decisions.map(decision => ({
			text: decision.text,
			...(decision.question ? { question: decision.question } : {}),
			...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
			by: decision.by,
			at: decision.at,
			source: decision.source,
		})),
		events: [...detail.events].reverse().map(event => ({
			id: event.id,
			at: event.at,
			kind: event.kind,
			text: event.text,
			...(event.context ? { context: event.context } : {}),
			source: event.source,
		})),
		worktrees: detail.live.worktrees.map(worktree => ({
			name: worktree.name,
			branch: worktree.branch,
			repo: worktree.repo,
			column: worktree.column,
			attention: worktree.columnTurn === 'jakub',
			working: worktree.working,
			...(worktree.message !== undefined ? { message: worktree.message } : {}),
		})),
		pullRequests: detail.live.pullRequests
			.filter(pr => PULL_REQUEST.test(pr.url))
			.map(pr => ({
				url: pr.url,
				repo: pr.repo,
				number: pr.number,
				title: pr.title,
				state: pr.state,
				draft: pr.draft,
			})),
		tasks: detail.live.tasks.map(task => ({ title: task.title, status: task.status })),
		unavailable: detail.live.unavailable,
		references: detail.links
			.filter(link => link.kind === 'url' && WEB.test(link.ref))
			.map(link => ({ url: link.ref, label: link.label })),
		...(okenaUrl && detail.live.worktrees.some(worktree => worktree.message !== undefined) ? { okenaUrl } : {}),
		...(visuals && visuals.length > 0 ? { visuals } : {}),
	}
}

/**
 * Gives `transport` the Topics members over an in-memory host. Returns the answers it received and
 * switches for the next answer.
 */
export function enableTopicsFixture(transport: RemoteTransport, options: TopicsFixtureOptions = {}) {
	const hostEpoch = options.hostEpoch ?? EPOCH
	const latency = options.latencyMs ?? 150
	let details = options.empty ? [] : topicDetailFixtures(Date.now())
	const waiting = options.agentWaits
		? details.find(item => item.slug === 'udrzba')?.live.worktrees.find(item => item.column === 'Human')
		: undefined
	if (waiting)
		waiting.message = options.agentWaits === 'message' ? { text: WAITING_AGENT_MESSAGE, clipped: false } : null
	const answers: TopicsFixtureAnswer[] = []
	const statusChanges: {
		slug: string
		status: string
		from: string
		hostEpoch: string
		until?: string | null
		dropOpen?: number[]
	}[] = []
	const writes: { slug: string; text: string; as: 'note' | 'decision'; hostEpoch: string }[] = []
	const next = { stale: options.stale === true, unknown: options.unknown === true }
	const timers = new Set<ReturnType<typeof setTimeout>>()

	if (options.unsupported) {
		for (const member of [
			'topics',
			'topic',
			'answerTopic',
			'setTopicStatus',
			'writeTopic',
			'topicVisualImage',
		] as const)
			Reflect.deleteProperty(transport, member)
		return { answers, statusChanges, writes, next, dispose: () => {} }
	}

	const wait = (signal: AbortSignal) =>
		new Promise<void>((resolve, reject) => {
			if (latency <= 0) return resolve()
			const timer = setTimeout(() => {
				timers.delete(timer)
				resolve()
			}, latency)
			timers.add(timer)
			signal.addEventListener('abort', () => {
				clearTimeout(timer)
				reject(new DOMException('Aborted', 'AbortError'))
			})
		})
	const find = (slug: string) => {
		const detail = details.find(value => value.slug === slug)
		if (!detail) throw new RemoteTopicsError(404, 'not_found')
		return detail
	}
	const canAnswer = options.readOnly !== true
	const firstQuestion =
		details.find(detail => detail.slug === 'udrzba')?.questions.find(q => q.state === 'open' && q.for === 'jakub')
			?.id ?? null
	const shots: Promise<FixtureVisuals> = options.visuals
		? fixtureVisuals(firstQuestion)
		: Promise.resolve({ visuals: [], bytes: new Map() })
	/** The page as the host would send it: Údržba's visuals (only the open question's ones keep `question`). */
	const page = async (slug: string): Promise<RemoteTopicDetail> => {
		const detail = find(slug)
		if (slug !== 'udrzba') return detailOf(detail, options.okenaUrl)
		const open = new Set(detail.questions.filter(q => q.state === 'open').map(q => q.id))
		const visuals = (await shots).visuals.map(visual => {
			if (visual.question === undefined || open.has(visual.question)) return visual
			const { question: _question, ...rest } = visual
			return rest
		})
		return detailOf(detail, options.okenaUrl, visuals)
	}
	transport.topicVisualImage = async (slug, id, signal) => {
		await wait(signal)
		find(slug)
		const { visuals, bytes } = await shots
		const png = slug === 'udrzba' && visuals.some(visual => visual.id === id) ? bytes.get(id) : undefined
		if (!png) throw new RemoteTopicsError(404, 'not_found')
		if (options.visualsFail) throw new RemoteTopicsError(503, 'unavailable')
		return new Blob([png], { type: 'image/png' })
	}

	transport.topics = async signal => {
		await wait(signal)
		const closed = details
			.filter(detail => detail.status === 'done')
			.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		const value: RemoteTopicsResponse = {
			generatedAt: new Date().toISOString(),
			topics: details.filter(detail => detail.status !== 'done').map(summary),
			omitted: 0,
			closed: closed.map(summary),
			closedCount: closed.length,
			observedAt: new Date().toISOString(),
			hostEpoch,
			canAnswer,
		}
		return value
	}
	transport.topic = async (slug, signal) => {
		await wait(signal)
		return { hostEpoch, canAnswer, topic: await page(slug) } satisfies RemoteTopicResponse
	}
	transport.answerTopic = async (slug, questionId, request, signal) => {
		answers.push({ slug, questionId, text: request.text, hostEpoch: request.hostEpoch })
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		const detail = find(slug)
		const question = detail.questions.find(value => value.id === questionId)
		if (!question) throw new RemoteTopicsError(404, 'not_found')
		const at = new Date().toISOString()
		const answer = (state: 'answered') => {
			details = details.map(value =>
				value.slug !== slug
					? value
					: {
							...value,
							updatedAt: at,
							counts: { ...value.counts, questionsForJakub: Math.max(0, value.counts.questionsForJakub - 1) },
							questions: value.questions.map(item =>
								item.id === questionId
									? { ...item, state, answer: request.text, resolvedAt: at, resolvedBy: 'Jakub' }
									: item,
							),
							events: [
								...value.events,
								{
									id: Math.max(0, ...value.events.map(event => event.id)) + 1,
									topicId: value.id,
									kind: 'answer' as const,
									at,
									text: request.text,
									context: question.text,
									source: 'Jakub',
								},
							],
						},
			)
		}
		if (next.stale) {
			next.stale = false
			answer('answered')
			throw new RemoteTopicsError(409, 'stale')
		}
		if (question.state !== 'open' || question.for !== 'jakub') throw new RemoteTopicsError(409, 'stale')
		answer('answered')
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: await page(slug) }
	}
	transport.setTopicStatus = async (slug, request, signal) => {
		statusChanges.push({
			slug,
			status: request.status,
			from: request.from,
			hostEpoch: request.hostEpoch,
			...(request.until === undefined ? {} : { until: request.until }),
			...(request.dropOpen === undefined ? {} : { dropOpen: request.dropOpen }),
		})
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		const detail = find(slug)
		if (detail.status !== request.from) throw new RemoteTopicsError(409, 'stale')
		// The daemon's close guard: every open question goes with the close, or nothing changes (409).
		const closing = request.status === 'done'
		if (
			closing &&
			detail.questions.some(question => question.state === 'open' && !request.dropOpen?.includes(question.id))
		)
			throw new RemoteTopicsError(409, 'stale')
		const at = new Date().toISOString()
		const snoozedUntil = request.status === 'paused' ? (request.until ?? null) : null
		const text =
			request.status === 'done'
				? 'Topic closed'
				: snoozedUntil
					? `Topic snoozed until ${snoozeDay(snoozedUntil)}`
					: request.status === 'paused'
						? 'Topic paused'
						: request.from === 'paused'
							? 'Topic resumed'
							: 'Topic reopened'
		details = details.map(value =>
			value.slug !== slug
				? value
				: {
						...value,
						status: request.status,
						updatedAt: at,
						snoozedUntil,
						questions: closing
							? value.questions.map(question =>
									question.state === 'open'
										? { ...question, state: 'dropped' as const, answer: 'topic closed', resolvedAt: at }
										: question,
								)
							: value.questions,
						turn:
							request.status === 'done'
								? { turn: 'idle' as const, text: 'Closed', manual: false }
								: request.status === 'paused'
									? {
											turn: 'idle' as const,
											text: snoozedUntil ? `Snoozed until ${snoozeDay(snoozedUntil)}` : 'Paused',
											manual: false,
										}
									: value.turn.text === 'Closed' || value.status === 'paused'
										? { turn: 'idle' as const, text: 'Quiet', manual: false }
										: value.turn,
						events: [
							...value.events,
							{
								id: Math.max(0, ...value.events.map(event => event.id)) + 1,
								topicId: value.id,
								kind: 'state' as const,
								at,
								text,
								context: '',
								source: 'Jakub',
							},
						],
					},
		)
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: await page(slug) }
	}
	transport.writeTopic = async (slug, request, signal) => {
		writes.push({ slug, text: request.text, as: request.as, hostEpoch: request.hostEpoch })
		await wait(signal)
		if (request.hostEpoch !== hostEpoch) throw new RemoteTopicsError(409, 'stale_target')
		if (!canAnswer) throw new RemoteTopicsError(403, 'forbidden')
		find(slug)
		const at = new Date().toISOString()
		details = details.map(value => {
			if (value.slug !== slug) return value
			const event: TopicEvent = {
				id: Math.max(0, ...value.events.map(item => item.id)) + 1,
				topicId: value.id,
				kind: request.as,
				at,
				text: request.text,
				context: '',
				source: 'Jakub',
			}
			const decision: TopicDecision = {
				id: Math.max(0, ...value.decisions.map(item => item.id)) + 1,
				topicId: value.id,
				text: request.text,
				question: '',
				questionId: null,
				decidedBy: '',
				by: 'Jakub',
				at,
				source: '',
				createdAt: at,
			}
			return {
				...value,
				updatedAt: at,
				events: [...value.events, event],
				...(request.as === 'decision'
					? {
							decisions: [decision, ...value.decisions],
							counts: { ...value.counts, decisions: value.counts.decisions + 1 },
						}
					: {}),
			}
		})
		if (next.unknown) {
			next.unknown = false
			throw new RemoteTopicsError(504, 'unknown')
		}
		return { hostEpoch, canAnswer, topic: await page(slug) }
	}
	return {
		answers,
		statusChanges,
		writes,
		next,
		dispose: () => {
			for (const timer of timers) clearTimeout(timer)
			timers.clear()
		},
	}
}

export type TopicsFixture = ReturnType<typeof enableTopicsFixture>
