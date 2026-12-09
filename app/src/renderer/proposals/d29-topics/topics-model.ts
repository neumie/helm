// D29 proposal only (docs/plans/topics/proposal.md): the shape a Topic would have on the wire, and the topics as
// they stood on 2026-12-09, put together by hand from Jakub's vault notes (projects/jvs/jvs.md,
// udrzba-spec-refined.md sections 0 and 13), the Okena status board, ClientCare (project jvs) and Wispr Flow. Nothing
// here is read live and nothing is imported by production. Dates are fixed so the stories do not drift.

/** Whose move it is in the whole topic, derived (see proposal.md § Kdo je na tahu). */
export type TopicTurn = 'jakub' | 'agent' | 'others' | 'idle'

export type TopicEventKind = 'decision' | 'question' | 'meeting' | 'task' | 'agent' | 'pr' | 'note' | 'signal'

export interface TopicQuestion {
	id: string
	text: string
	/** Who has to answer: Jakub, or someone outside (the client). */
	answers: 'jakub' | 'others'
	/** Who, in words: "JVS", "Petr Studený". */
	who: string
	/** Where it was asked: "spec Q1", "P6 round 5". */
	from: string
	askedAt: string
}

export interface TopicDecision {
	id: string
	text: string
	at: string
	/** Who decided: "Jakub", "call with JVS". */
	by: string
}

export type LiveKind = 'worktree' | 'pr' | 'task' | 'meeting' | 'doc'

export interface TopicLink {
	kind: LiveKind
	label: string
	/** Second line: repo, status words. */
	detail: string
	/** Okena status board column of a worktree, ClientCare status of a task. */
	state?: string
	/** The agent in that worktree is working right now. */
	working?: boolean
	needsJakub?: boolean
	at?: string
}

export interface TopicEvent {
	at: string
	kind: TopicEventKind
	text: string
	/** Who wrote it or where it came from: "dispatcher", "Okena", "ClientCare". */
	source: string
}

export interface Topic {
	slug: string
	title: string
	/** Client / area, the topic's group on the list. */
	area: string
	turn: TopicTurn
	/** Whose move, in words: "You: pick the timeline placement". */
	turnText: string
	/** One or two sentences: where the work stands. */
	state: string
	next: string
	updatedAt: string
	questions: readonly TopicQuestion[]
	decisions: readonly TopicDecision[]
	links: readonly TopicLink[]
	events: readonly TopicEvent[]
	/** The vault note that is the topic's source of truth. */
	note: string
}

/** 2026-12-09 10:00 Prague. */
export const TOPICS_NOW = Date.parse('2026-12-09T09:00:00Z')

const udrzba: Topic = {
	slug: 'udrzba',
	title: 'Údržba & Servis',
	area: 'JVS',
	turn: 'jakub',
	turnText: 'You: 3 questions, 2 worktrees',
	state:
		'Spec v1 a design P6 jsou hotové a odpovídají callům s JVS 27. 11. a 4. 12. Implementace nezačala. Agent rozebírá Petrův náhled servisů.',
	next: 'Promítnout call 4. 12. do P6 a spec §0, pak dát lead agentovi go na fázi P1.',
	updatedAt: '2026-12-09T07:54:00Z',
	note: 'projects/jvs/udrzba.md',
	questions: [
		{
			id: 'q-yellow',
			text: 'Žlutá v semaforu: nová barva jen pro semafor, nebo posunout warning?',
			answers: 'jakub',
			who: 'Jakub',
			from: 'P6 · 26. 11.',
			askedAt: '2026-11-26T15:00:00Z',
		},
		{
			id: 'q-part-swap',
			text: 'Výměna dílu při servisu: vyřeší hlášení záznam v deníku (b), nebo „Vyměněno – ověřit“ (c)?',
			answers: 'jakub',
			who: 'Jakub',
			from: 'P6 round 5',
			askedAt: '2026-11-25T02:44:00Z',
		},
		{
			id: 'q-d33',
			text: 'Slovo pro D33 „Stačí revize“.',
			answers: 'jakub',
			who: 'Jakub',
			from: 'P6 round 5',
			askedAt: '2026-11-25T02:44:00Z',
		},
		{
			id: 'q1',
			text: 'Název 4. stavu: Nevyhovuje, nebo Nefunkční?',
			answers: 'others',
			who: 'JVS',
			from: 'spec Q1',
			askedAt: '2026-11-23T12:00:00Z',
		},
		{
			id: 'q1b',
			text: 'Kritický bod „Částečně“ na středisku: blokuje vyskladnění?',
			answers: 'others',
			who: 'JVS',
			from: 'spec Q1b',
			askedAt: '2026-11-23T12:00:00Z',
		},
		{
			id: 'q2',
			text: 'Seznam kritických bodů, intervaly, proveditelnost na stavbě, originál Excelu se žlutou.',
			answers: 'others',
			who: 'JVS',
			from: 'spec Q2',
			askedAt: '2026-11-23T12:00:00Z',
		},
		{
			id: 'q16',
			text: 'Pevné 4 stavy místo konfigurovatelných typů odpovědí – písemné potvrzení.',
			answers: 'others',
			who: 'JVS',
			from: 'spec Q16',
			askedAt: '2026-11-23T12:00:00Z',
		},
	],
	decisions: [
		{
			id: 'd-assign-servis',
			text: 'Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo.',
			at: '2026-12-08T10:00:00Z',
			by: 'Jakub',
		},
		{
			id: 'd-crew',
			text: 'Pracovníci se přiřazují na celou kontrolu, ne na body. Deník = pohled protokolu s PDF a tiskem.',
			at: '2026-12-04T10:30:00Z',
			by: 'Call s JVS',
		},
		{
			id: 'd-move',
			text: 'Přesun jeřábu bez návratu na středisko založí údržbu při demontáži; přeskočit ji smí jen admin s důvodem.',
			at: '2026-12-04T10:30:00Z',
			by: 'Call s JVS',
		},
		{
			id: 'd-close',
			text: 'Každá aktivita se vědomě ukončí: hotová, nebo nekompletní (založí předvyplněné pokračování).',
			at: '2026-11-27T11:00:00Z',
			by: 'Call s JVS',
		},
		{
			id: 'd-scope',
			text: 'Náhradní díly a stav komponenty nejsou ve v1.',
			at: '2026-11-27T11:00:00Z',
			by: 'Call s JVS',
		},
		{
			id: 'd-notify',
			text: 'Notifikace z v1 pryč (A12, zvonek, nastavení A9).',
			at: '2026-11-25T02:44:00Z',
			by: 'Jakub',
		},
		{
			id: 'd-q5',
			text: 'Tvrdá brána vyskladnění, dokud kritický bod není OK; nikdo ji nepřebije.',
			at: '2026-11-23T14:00:00Z',
			by: 'Jakub',
		},
		{
			id: 'd-q23',
			text: 'Stav nese bod, položka = nejhorší bod, verdikt z kritických bodů.',
			at: '2026-11-23T14:00:00Z',
			by: 'Jakub',
		},
	],
	links: [
		{
			kind: 'worktree',
			label: 'proposal/p6-udrzba-design',
			detail: 'crane-rental · pushnuto, bez PR',
			state: 'Human',
			needsJakub: true,
			at: '2026-12-08T10:00:00Z',
		},
		{
			kind: 'worktree',
			label: 'feat/servis-list-preview',
			detail: 'crane-rental · analýza a plán',
			state: 'Human',
			needsJakub: true,
			at: '2026-12-09T08:20:00Z',
		},
		{
			kind: 'task',
			label: 'Náhled servisů + potvrzení protokolu provozním',
			detail: 'ClientCare 0eaf690e · Petr Studený',
			state: 'In progress',
			at: '2026-12-09T07:54:00Z',
		},
		{
			kind: 'task',
			label: 'Vyhledávání pracovní pozice při založení servisu',
			detail: 'ClientCare c47f45aa · Petr Studený',
			state: 'New',
			at: '2026-12-07T09:00:00Z',
		},
		{
			kind: 'meeting',
			label: 'Maintenance Inventory and Component Status',
			detail: 'Call s JVS · 4. 12. 10:03–11:34',
			at: '2026-12-04T09:03:00Z',
		},
		{
			kind: 'meeting',
			label: 'Crane Cabin Maintenance Planning',
			detail: 'Call s JVS · 27. 11. 10:54–12:18',
			at: '2026-11-27T09:54:00Z',
		},
		{
			kind: 'doc',
			label: 'Údržba & Servis – specifikace',
			detail: 'udrzba-spec-refined.md · 14 sekcí, 26 otevřených otázek',
		},
		{ kind: 'doc', label: 'Odhad v2', detail: 'udrzba-estimate.md · 675–1102 h' },
	],
	events: [
		{
			at: '2026-12-09T08:20:00Z',
			kind: 'agent',
			text: 'Agent na feat/servis-list-preview: analýza a plán pro Petrových 5 obrazovek.',
			source: 'Okena',
		},
		{
			at: '2026-12-09T07:54:00Z',
			kind: 'task',
			text: 'Petr: náhled servisů (Naplánované/Uzavřené, středisko › servis › výjezdy, side panel); chybí potvrzení protokolu provozním.',
			source: 'ClientCare 0eaf690e',
		},
		{
			at: '2026-12-08T10:00:00Z',
			kind: 'decision',
			text: 'Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo.',
			source: 'Jakub',
		},
		{
			at: '2026-12-07T09:00:00Z',
			kind: 'task',
			text: 'Petr: vyhledávání ve volbě pracovní pozice při založení servisu.',
			source: 'ClientCare c47f45aa',
		},
		{
			at: '2026-12-04T12:00:00Z',
			kind: 'note',
			text: 'Čekat na Petrovy podklady k servisu, pak seznam servisů: 3 taby, klik otevře sidebar, nic víc.',
			source: 'dispatcher',
		},
		{
			at: '2026-12-04T09:03:00Z',
			kind: 'meeting',
			text: 'Call s JVS: nahlášení komponenty, kritické body blokují vyskladnění, přesun jeřábu, parta na kontrolu, deník jako protokol.',
			source: 'Wispr Flow',
		},
		{
			at: '2026-11-27T13:00:00Z',
			kind: 'note',
			text: 'Rozhodnutí z callu zapsána jako §0 spec a předána agentovi P6.',
			source: 'dispatcher',
		},
		{
			at: '2026-11-27T09:54:00Z',
			kind: 'meeting',
			text: 'Call s JVS: rozsah jen v1, automatické plánování, kabina jako samostatná komponenta.',
			source: 'Wispr Flow',
		},
		{
			at: '2026-11-26T15:00:00Z',
			kind: 'agent',
			text: 'P6: Admin zpět na náš vzhled s obsahem z designu (ec2a6d371).',
			source: 'P6 agent',
		},
		{
			at: '2026-11-25T02:44:00Z',
			kind: 'agent',
			text: 'P6 kolo 5 pushnuto (03c3a92f4): notifikace pryč, jeden slovník stavů.',
			source: 'P6 agent',
		},
		{
			at: '2026-11-23T14:00:00Z',
			kind: 'decision',
			text: 'Q5 tvrdá brána vyskladnění; Q23 stav nese bod.',
			source: 'Jakub',
		},
	],
}

const timeline: Topic = {
	slug: 'casova-osa',
	title: 'Časová osa projektu',
	area: 'JVS',
	turn: 'jakub',
	turnText: 'You: 2 questions, 1 worktree',
	state: 'W8 vybrána a postavena v PR #1051 (CI zelené). Osa zatím nezapadá na místo.',
	next: 'Vybrat zasazení z 10 variant; agent doporučuje V8, V4, V6.',
	updatedAt: '2026-12-08T13:15:00Z',
	note: 'projects/jvs/casova-osa.md',
	questions: [
		{
			id: 't-placement',
			text: 'Kam s osou: V8 jen projekt, V4 přehled + šuplík, V6 vlastní záložka?',
			answers: 'jakub',
			who: 'Jakub',
			from: 'gallery · 8. 12.',
			askedAt: '2026-12-08T13:15:00Z',
		},
		{
			id: 't-merge',
			text: 'Mergnout PR #1051, až bude zasazení hotové?',
			answers: 'jakub',
			who: 'Jakub',
			from: 'dispatcher · 8. 12.',
			askedAt: '2026-12-08T10:00:00Z',
		},
	],
	decisions: [
		{
			id: 't-w8',
			text: 'W8: etapy jako podbarvení hlavní osy, název v úseku.',
			at: '2026-12-07T16:00:00Z',
			by: 'Jakub',
		},
		{ id: 't-s1', text: 'Sidesheet S1 (bude se upravovat).', at: '2026-12-08T10:00:00Z', by: 'Jakub' },
	],
	links: [
		{
			kind: 'worktree',
			label: 'feat/project-timeline',
			detail: 'crane-rental · PR #1051',
			state: 'Human',
			needsJakub: true,
		},
		{ kind: 'pr', label: '#1051 Project timeline', detail: 'crane-rental · CI zelené · čeká na review', state: 'Open' },
	],
	events: [
		{ at: '2026-12-08T13:15:00Z', kind: 'agent', text: '10 variant zasazení, top 3: V8, V4, V6.', source: 'agent' },
		{ at: '2026-12-08T10:00:00Z', kind: 'decision', text: 'Sidesheet S1; zasazení nechat, jak je.', source: 'Jakub' },
	],
}

const packages: Topic = {
	slug: 'balicky-jvs',
	title: 'Aktualizace balíčků',
	area: 'JVS',
	turn: 'others',
	turnText: 'Waiting: review of PR #1049',
	state: 'Patch/minor v PR #1049, povinné CI zelené; audit 232/12 critical → 16/0.',
	next: 'Review a merge #1049; majory jen popsané.',
	updatedAt: '2026-12-03T15:00:00Z',
	note: 'projects/jvs/balicky.md',
	questions: [],
	decisions: [
		{
			id: 'b-hold',
			text: 'Drženo: mobile React 19.2, Playwright, Contember alpha.29, onnxruntime-web, zxing-wasm.',
			at: '2026-12-03T15:00:00Z',
			by: 'agent',
		},
	],
	links: [
		{
			kind: 'pr',
			label: '#1049 Update packages (patch/minor)',
			detail: 'crane-rental · povinné CI zelené',
			state: 'Open',
		},
		{ kind: 'worktree', label: 'chore/update-packages-2026-12', detail: 'crane-rental', state: 'Human' },
	],
	events: [{ at: '2026-12-03T15:00:00Z', kind: 'pr', text: 'PR #1049 otevřeno, povinné CI zelené.', source: 'GitHub' }],
}

const helmTopics: Topic = {
	slug: 'helm-temata',
	title: 'Témata v Helmu',
	area: 'Helm',
	turn: 'agent',
	turnText: 'Agent working in feat/topics',
	state: 'Design agent studuje Signals a vault; tři varianty ve Storybooku.',
	next: 'Jakub vybere variantu a odpoví na otázky k modelu.',
	updatedAt: '2026-12-09T08:40:00Z',
	note: 'projects/helm/temata.md',
	questions: [],
	decisions: [],
	links: [{ kind: 'worktree', label: 'feat/topics', detail: 'helm · návrh', state: 'Agent', working: true }],
	events: [{ at: '2026-12-09T08:40:00Z', kind: 'agent', text: 'Design agent spuštěn.', source: 'Okena' }],
}

export const TOPICS: readonly Topic[] = [udrzba, timeline, helmTopics, packages]

export const TOPIC_BY_SLUG = new Map(TOPICS.map(topic => [topic.slug, topic]))

export function openQuestionsFor(topic: Topic, answers?: TopicQuestion['answers']): readonly TopicQuestion[] {
	return answers === undefined ? topic.questions : topic.questions.filter(question => question.answers === answers)
}

export function liveCounts(topic: Topic): { worktrees: number; working: number; prs: number; tasks: number } {
	return {
		worktrees: topic.links.filter(link => link.kind === 'worktree').length,
		working: topic.links.filter(link => link.working).length,
		prs: topic.links.filter(link => link.kind === 'pr').length,
		tasks: topic.links.filter(link => link.kind === 'task').length,
	}
}

/** "2h", "3d", "just now" against the fixture clock. */
export function age(iso: string, now = TOPICS_NOW): string {
	const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
	if (minutes < 2) return 'just now'
	if (minutes < 60) return `${minutes}m`
	const hours = Math.round(minutes / 60)
	if (hours < 24) return `${hours}h`
	return `${Math.round(hours / 24)}d`
}

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/Prague' })
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' })

export function dayLabel(iso: string, now = TOPICS_NOW): string {
	const day = DAY.format(Date.parse(iso))
	if (day === DAY.format(now)) return 'Today'
	if (day === DAY.format(now - 86_400_000)) return 'Yesterday'
	return day
}

export function timeLabel(iso: string): string {
	return TIME.format(Date.parse(iso))
}

/** Events grouped by day, newest first. */
export function eventsByDay(events: readonly TopicEvent[]): readonly { day: string; events: readonly TopicEvent[] }[] {
	const groups: { day: string; events: TopicEvent[] }[] = []
	for (const event of [...events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
		const day = dayLabel(event.at)
		const last = groups.at(-1)
		if (last?.day === day) last.events.push(event)
		else groups.push({ day, events: [event] })
	}
	return groups
}

export const TURN_WORD: Record<TopicTurn, string> = {
	jakub: 'You',
	agent: 'Agent',
	others: 'Others',
	idle: 'Quiet',
}

export const EVENT_GLYPH: Record<TopicEventKind, string> = {
	decision: '✓',
	question: '?',
	meeting: '◷',
	task: '□',
	agent: '›',
	pr: '◇',
	note: '·',
	signal: '?',
}

export const EVENT_WORD: Record<TopicEventKind, string> = {
	decision: 'Decision',
	question: 'Question',
	meeting: 'Meeting',
	task: 'Task',
	agent: 'Agent',
	pr: 'Pull request',
	note: 'Note',
	signal: 'Signal',
}

export const LINK_GLYPH: Record<LiveKind, string> = {
	worktree: '⎇',
	pr: '◇',
	task: '□',
	meeting: '◷',
	doc: '≡',
}
