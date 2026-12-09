// Storybook / browser-test fixtures for the Topics column: the topics as they stood on 2026-12-09
// (Jakub's vault notes, Okena, ClientCare, Wispr Flow), times relative to load so ages never drift,
// and an in-memory TopicsService that records what the column asked for. Never imported by
// production renderer code.
import type { TopicsBridgeState } from '../../shared'
import type {
	HelmResult,
	TopicDecision,
	TopicDetail,
	TopicEvent,
	TopicEventKind,
	TopicLink,
	TopicLive,
	TopicQuestion,
	TopicSummary,
	TopicTurn,
} from '../../shared-helm'
import type { TopicsService } from './services'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

interface Seed {
	slug: string
	title: string
	area: string
	state: string
	next: string
	waitingOn?: string
	turn: TopicTurn
	turnText: string
	updated: number
	questions: { text: string; for: 'jakub' | 'others'; source: string; ago: number; askedBy?: string }[]
	decisions: { text: string; by: string; ago: number; source?: string }[]
	links: { kind: TopicLink['kind']; ref: string; label?: string }[]
	live: Partial<TopicLive>
	events: { kind: TopicEventKind; text: string; source: string; ago: number }[]
}

const SEEDS: readonly Seed[] = [
	{
		slug: 'udrzba',
		title: 'Údržba & Servis',
		area: 'JVS',
		state:
			'Spec v1 a design P6 jsou hotové a odpovídají callům s JVS 27. 11. a 4. 12. Implementace nezačala. Agent rozebírá Petrův náhled servisů.',
		next: 'Promítnout call 4. 12. do P6 a spec §0, pak dát lead agentovi go na fázi P1.',
		turn: 'jakub',
		turnText: 'You: 3 questions, 2 worktrees in Human',
		updated: 66 * MIN,
		questions: [
			{
				text: 'Žlutá v semaforu: nová barva jen pro semafor, nebo posunout warning?',
				for: 'jakub',
				source: 'P6',
				ago: 13 * DAY,
				askedBy: 'P6 agent',
			},
			{
				text: 'Výměna dílu při servisu: vyřeší hlášení záznam v deníku (b), nebo „Vyměněno – ověřit“ (c)?',
				for: 'jakub',
				source: 'P6 round 5',
				ago: 14 * DAY,
				askedBy: 'P6 agent',
			},
			{ text: 'Slovo pro D33 „Stačí revize“.', for: 'jakub', source: 'P6 round 5', ago: 14 * DAY, askedBy: 'P6 agent' },
			{ text: 'Název 4. stavu: Nevyhovuje, nebo Nefunkční?', for: 'others', source: 'spec Q1', ago: 16 * DAY },
			{
				text: 'Kritický bod „Částečně“ na středisku: blokuje vyskladnění?',
				for: 'others',
				source: 'spec Q1b',
				ago: 16 * DAY,
			},
			{
				text: 'Seznam kritických bodů, intervaly, proveditelnost na stavbě, originál Excelu se žlutou.',
				for: 'others',
				source: 'spec Q2',
				ago: 16 * DAY,
			},
		],
		decisions: [
			{ text: 'Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo.', by: 'Jakub', ago: DAY },
			{
				text: 'Pracovníci se přiřazují na celou kontrolu, ne na body. Deník = pohled protokolu s PDF a tiskem.',
				by: 'Jakub',
				ago: 5 * DAY,
				source: 'call 4. 12.',
			},
			{
				text: 'Přesun jeřábu bez návratu na středisko založí údržbu při demontáži; přeskočit ji smí jen admin s důvodem.',
				by: 'Jakub',
				ago: 5 * DAY,
				source: 'call 4. 12.',
			},
			{ text: 'Náhradní díly a stav komponenty nejsou ve v1.', by: 'Jakub', ago: 12 * DAY, source: 'call 27. 11.' },
			{ text: 'Tvrdá brána vyskladnění, dokud kritický bod není OK; nikdo ji nepřebije.', by: 'Jakub', ago: 16 * DAY },
		],
		links: [
			{ kind: 'branch', ref: 'proposal/p6-udrzba-*' },
			{ kind: 'branch', ref: 'feat/servis-*' },
			{ kind: 'task', ref: '0eaf690e' },
			{ kind: 'meeting', ref: 'Maintenance Inventory and Component Status', label: 'Call s JVS 4. 12.' },
			{ kind: 'doc', ref: 'projects/jvs/udrzba-spec-refined.md', label: 'Údržba & Servis – specifikace' },
		],
		live: {
			worktrees: [
				{
					name: 'p6-udrzba-design',
					branch: 'proposal/p6-udrzba-design',
					repo: 'crane-rental',
					column: 'Human',
					columnTurn: 'jakub',
					working: false,
				},
				{
					name: 'servis-list-preview',
					branch: 'feat/servis-list-preview',
					repo: 'crane-rental',
					column: 'Agent',
					columnTurn: 'agent',
					working: true,
				},
			],
			tasks: [
				{
					id: '0eaf690e',
					title: 'Náhled servisů + potvrzení protokolu provozním',
					status: 'In progress',
					url: null,
				},
			],
		},
		events: [
			{
				kind: 'agent',
				text: 'Agent na feat/servis-list-preview: analýza a plán pro Petrových 5 obrazovek.',
				source: 'Okena',
				ago: 40 * MIN,
			},
			{
				kind: 'task',
				text: 'Petr: náhled servisů (Naplánované/Uzavřené, středisko › servis › výjezdy, side panel).',
				source: 'ClientCare',
				ago: 66 * MIN,
			},
			{ kind: 'decision', text: 'Přiřadit servis taky jen lidi.', source: 'Jakub', ago: DAY },
			{
				kind: 'meeting',
				text: 'Call s JVS: nahlášení komponenty, kritické body blokují vyskladnění, přesun jeřábu, parta na kontrolu.',
				source: 'dispatcher',
				ago: 5 * DAY,
			},
			{
				kind: 'next',
				text: 'Čekat na Petrovy podklady k servisu, pak seznam servisů.',
				source: 'dispatcher',
				ago: 5 * DAY,
			},
			{
				kind: 'pr',
				text: 'P6 kolo 5 pushnuto: notifikace pryč, jeden slovník stavů.',
				source: 'P6 agent',
				ago: 14 * DAY,
			},
			{ kind: 'question', text: 'Žlutá v semaforu: nová barva jen pro semafor?', source: 'P6 agent', ago: 13 * DAY },
		],
	},
	{
		slug: 'casova-osa',
		title: 'Časová osa projektu',
		area: 'JVS',
		state: 'W8 vybrána a postavena v PR #1051 (CI zelené). Osa zatím nezapadá na místo.',
		next: 'Vybrat zasazení z 10 variant; agent doporučuje V8, V4, V6.',
		turn: 'jakub',
		turnText: 'You: 1 question, 1 worktree in Human',
		updated: 20 * HOUR,
		questions: [
			{
				text: 'Kam s osou: V8 jen projekt, V4 přehled + šuplík, V6 vlastní záložka?',
				for: 'jakub',
				source: 'gallery',
				ago: 20 * HOUR,
				askedBy: 'timeline agent',
			},
		],
		decisions: [{ text: 'W8: etapy jako podbarvení hlavní osy, název v úseku.', by: 'Jakub', ago: 2 * DAY }],
		links: [
			{ kind: 'branch', ref: 'feat/project-timeline' },
			{ kind: 'pr', ref: 'https://github.com/contember/crane-rental/pull/1051' },
		],
		live: {
			worktrees: [
				{
					name: 'project-timeline',
					branch: 'feat/project-timeline',
					repo: 'crane-rental',
					column: 'Human',
					columnTurn: 'jakub',
					working: false,
				},
			],
			pullRequests: [
				{
					url: 'https://github.com/contember/crane-rental/pull/1051',
					repo: 'contember/crane-rental',
					number: 1051,
					title: 'Project timeline',
					state: 'open',
					draft: false,
				},
			],
		},
		events: [
			{ kind: 'agent', text: '10 variant zasazení, top 3: V8, V4, V6.', source: 'timeline agent', ago: 20 * HOUR },
			{ kind: 'decision', text: 'Sidesheet S1; zasazení nechat, jak je.', source: 'Jakub', ago: 23 * HOUR },
		],
	},
	{
		slug: 'helm-temata',
		title: 'Témata v Helmu',
		area: 'Helm',
		state: 'Úložiště, příkazy, sledování worktrees a zrcadlo do vaultu hotové; sloupec Topics se staví.',
		next: 'Sloupec Topics a telefon.',
		turn: 'agent',
		turnText: 'Agent: 1 worktree working',
		updated: 12 * MIN,
		questions: [],
		decisions: [
			{ text: 'Data v databázi Helmu, do vaultu jen generovaná kopie.', by: 'Jakub', ago: 6 * HOUR },
			{ text: 'Desktop B: vlastní záložka s dlaždicemi.', by: 'Jakub', ago: 8 * HOUR },
		],
		links: [{ kind: 'branch', ref: 'feat/topics' }],
		live: {
			worktrees: [
				{
					name: 'feat-topics',
					branch: 'feat/topics',
					repo: 'helm',
					column: 'Agent',
					columnTurn: 'agent',
					working: true,
				},
			],
		},
		events: [{ kind: 'agent', text: 'Zrcadlo do vaultu hotové.', source: 'Helm Témata', ago: 12 * MIN }],
	},
	{
		slug: 'balicky-jvs',
		title: 'Aktualizace balíčků',
		area: 'JVS',
		state: 'Patch/minor v PR #1049, povinné CI zelené; audit 232/12 critical → 16/0.',
		next: 'Review a merge #1049; majory jen popsané.',
		waitingOn: 'review',
		turn: 'others',
		turnText: 'Others: review',
		updated: 6 * DAY,
		questions: [],
		decisions: [
			{
				text: 'Drženo: mobile React 19.2, Playwright, Contember alpha.29, onnxruntime-web, zxing-wasm.',
				by: 'packages agent',
				ago: 6 * DAY,
			},
		],
		links: [{ kind: 'pr', ref: 'https://github.com/contember/crane-rental/pull/1049' }],
		live: {
			pullRequests: [
				{
					url: 'https://github.com/contember/crane-rental/pull/1049',
					repo: 'contember/crane-rental',
					number: 1049,
					title: 'Update packages (patch/minor)',
					state: 'open',
					draft: false,
				},
			],
		},
		events: [{ kind: 'pr', text: 'PR #1049 otevřeno, povinné CI zelené.', source: 'GitHub', ago: 6 * DAY }],
	},
]

function build(seed: Seed, index: number, now: number): TopicDetail {
	const iso = (ago: number) => new Date(now - ago).toISOString()
	const topicId = index + 1
	const questions: TopicQuestion[] = seed.questions.map((question, at) => ({
		id: topicId * 100 + at + 1,
		topicId,
		text: question.text,
		for: question.for,
		source: question.source,
		state: 'open',
		answer: null,
		signalId: question.for === 'jakub' ? 900 + topicId * 10 + at : null,
		askedBy: question.askedBy ?? 'dispatcher',
		askedAt: iso(question.ago),
		resolvedAt: null,
		resolvedBy: null,
		terminal: null,
		delivery: null,
	}))
	const decisions: TopicDecision[] = seed.decisions.map((decision, at) => ({
		id: topicId * 100 + at + 1,
		topicId,
		text: decision.text,
		by: decision.by,
		at: iso(decision.ago),
		source: decision.source ?? '',
		createdAt: iso(decision.ago),
	}))
	const links: TopicLink[] = seed.links.map((link, at) => ({
		id: topicId * 100 + at + 1,
		topicId,
		kind: link.kind,
		ref: link.ref,
		label: link.label ?? '',
		createdAt: iso(10 * DAY),
	}))
	const events: TopicEvent[] = seed.events.map((event, at) => ({
		id: topicId * 100 + at + 1,
		topicId,
		at: iso(event.ago),
		kind: event.kind,
		text: event.text,
		source: event.source,
	}))
	const live: TopicLive = {
		worktrees: [],
		pullRequests: [],
		tasks: [],
		asks: 0,
		observedAt: iso(20_000),
		unavailable: [],
		...seed.live,
	}
	return {
		id: topicId,
		slug: seed.slug,
		title: seed.title,
		area: seed.area,
		status: 'active',
		state: seed.state,
		next: seed.next,
		turnOverride: null,
		waitingOn: seed.waitingOn ?? '',
		createdAt: iso(30 * DAY),
		updatedAt: iso(seed.updated),
		counts: {
			questionsForJakub: questions.filter(question => question.for === 'jakub').length,
			questionsForOthers: questions.filter(question => question.for === 'others').length,
			decisions: decisions.length,
			links: links.length,
		},
		live,
		turn: { turn: seed.turn, text: seed.turnText, manual: false },
		questions,
		decisions,
		links,
		events,
	}
}

export function topicDetailFixtures(now = Date.now()): TopicDetail[] {
	return SEEDS.map((seed, index) => build(seed, index, now))
}

export function summaryOf(detail: TopicDetail): TopicSummary {
	const { questions: _q, decisions: _d, links: _l, events: _e, ...summary } = detail
	return summary
}

export interface TopicsFixture {
	service: TopicsService
	/** What the column asked main for: answers sent, links opened, visibility. */
	answers: { slug: string; questionId: number; text: string }[]
	opened: string[]
	visible: boolean[]
}

export interface TopicsFixtureOptions {
	/** `empty`: no topics yet; `error`: the daemon unreachable; `reading`: the first read never lands. */
	scenario?: 'topics' | 'empty' | 'error' | 'reading'
	/** Answers take this long (the sending state shows meanwhile). */
	answerDelay?: number
}

export function createTopicsFixture({
	scenario = 'topics',
	answerDelay = 0,
}: TopicsFixtureOptions = {}): TopicsFixture {
	const now = Date.now()
	const details = scenario === 'topics' ? topicDetailFixtures(now) : []
	const listeners = new Set<() => void>()
	const snapshot = () => ({ topics: details.map(summaryOf), observedAt: new Date(now - 20_000).toISOString() })
	let state: TopicsBridgeState =
		scenario === 'error'
			? { snapshot: null, error: 'Helm daemon is not reachable', at: null }
			: scenario === 'reading'
				? { snapshot: null, error: null, at: null }
				: { snapshot: snapshot(), error: null, at: now }
	const publish = () => {
		state = { snapshot: snapshot(), error: null, at: Date.now() }
		for (const listener of listeners) listener()
	}
	const fixture: TopicsFixture = {
		answers: [],
		opened: [],
		visible: [],
		service: {
			getState: () => state,
			subscribe(listener) {
				listeners.add(listener)
				return () => listeners.delete(listener)
			},
			setVisible: visible => fixture.visible.push(visible),
			detail: async slug => {
				const detail = details.find(item => item.slug === slug)
				return detail ? { data: structuredClone(detail) } : { error: `Topic ${slug} not found`, status: 404 }
			},
			answer: async (slug, questionId, text): Promise<HelmResult<TopicQuestion>> => {
				if (answerDelay > 0) await new Promise(done => window.setTimeout(done, answerDelay))
				fixture.answers.push({ slug, questionId, text })
				const detail = details.find(item => item.slug === slug)
				const question = detail?.questions.find(item => item.id === questionId)
				if (!detail || !question || question.state !== 'open') return { error: 'Not an open question.', status: 409 }
				const at = new Date().toISOString()
				Object.assign(question, { state: 'answered', answer: text, resolvedAt: at, resolvedBy: 'Jakub' })
				detail.events.unshift({ id: Date.now(), topicId: detail.id, at, kind: 'answer', text, source: 'Jakub' })
				detail.counts.questionsForJakub -= 1
				detail.updatedAt = at
				publish()
				return { data: question }
			},
			open: async url => {
				fixture.opened.push(url)
				return { data: true }
			},
		},
	}
	return fixture
}
