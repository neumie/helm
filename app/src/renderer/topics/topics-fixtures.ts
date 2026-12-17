import { searchTopics } from '../../../../src/topics/search.js'
import { areaCode, topicRefs } from '../../../../src/topics/topic-id.js'
import { TOPIC_WRITE_UNCONFIRMED } from '../../../../src/topics/write-rules.js'
// Storybook / browser-test fixtures for the Topics column: the topics as they stood on 2026-12-09
// (Jakub's vault notes, Okena, ClientCare, Wispr Flow), times relative to load so ages never drift,
// and an in-memory TopicsService that records what the column asked for. Never imported by
// production renderer code.
import type { TopicBriefResult, TopicWriteAs, TopicWriteResult, TopicsBridgeState } from '../../shared'
import type {
	HelmResult,
	TopicDecision,
	TopicDetail,
	TopicEvent,
	TopicEventKind,
	TopicLink,
	TopicLive,
	TopicQuestion,
	TopicStatus,
	TopicSummary,
	TopicTurn,
	TopicVisual,
	TopicWorktreeTerminal,
} from '../../shared-helm'
import { snoozeAfter, snoozeDay } from './model'
import type { TopicsService } from './services'
import { topicVisualFixtureBytes, topicVisualFixtures } from './topic-visuals-fixture'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

interface Seed {
	slug: string
	title: string
	area: string
	/** Absent = active. */
	status?: TopicStatus
	/** A paused topic snoozed until this many days from now, 8:00 local. */
	snoozeDays?: number
	state: string
	next: string
	waitingOn?: string
	turn: TopicTurn
	turnText: string
	updated: number
	questions: {
		text: string
		for: 'jakub' | 'others'
		source: string
		ago: number
		askedBy?: string
		links?: { url: string; label?: string }[]
	}[]
	/** `question`: what was being decided; `decidedBy`: who decided when not the writer (`by`). */
	decisions: { text: string; by: string; ago: number; source?: string; question?: string; decidedBy?: string }[]
	links: { kind: TopicLink['kind']; ref: string; label?: string }[]
	live: Partial<TopicLive>
	/** `context`: the question an answer or a decision replies to. */
	events: { kind: TopicEventKind; text: string; source: string; ago: number; context?: string }[]
}

/** `helm topic show topics-vznik` on 2026-12-09: Markdown-ish lines an agent wrote with --state-file. */
export const TOPICS_VZNIK_STATE = `Návrh dispečera (9. 12.):

CO JE TÉMA: práce na víc dní, s rozhodnutími nebo otázkami na Jakuba, často víc agentů/PR/úkolů, nebo se čeká na někoho dalšího. NENÍ téma: jednorázová oprava, datová oprava, Sentry alert, jeden PR, drobný ClientCare úkol → Signals ask / ClientCare.

JAK VZNIKÁ: automaticky NEzakládat, automaticky NAVRHOVAT. Helm/dispečer vytvoří návrh tématu (koncept) a Jakub ho jedním klepnutím potvrdí nebo zahodí. Automaticky jen PŘIPOJOVAT nové věci k existujícím tématům (větev podle globu, ClientCare úkol, mailové vlákno, schůzka).

ZDROJE:
- ClientCare úkoly – návrh, když složitost vysoká / odhad ≥ 8 h / Tally deliverable / víc navazujících úkolů (Údržba). E-mail z ClientCare sám téma nezakládá: připojí se k tématu s tím úkolem, jinak Signal.
- Mail (vlákna s klienty, např. Tomáš/Abra) – návrh, když vlákno čeká na odpověď druhé strany déle než den nebo obsahuje rozhodnutí.
- Schůzky (Wispr Flow, kalendář) – rozhodnutí a úkoly ze schůzky do log/decide existujícího tématu; nová iniciativa ze schůzky → návrh.
- Okena worktrees / větve – nová větev se připojí k tématu podle globu; druhý worktree ke stejné věci → návrh tématu.
- GitHub PR/issue – jen odkazy do témat, ne nová témata.
- Slack (#project-jvs-ops, DM) – alerty ne; opakující se incident nebo diskuse s rozhodnutím → návrh.
- Vault (projects/* huby a feature poznámky) – každé aktivní téma má odkaz do vaultu; nová feature poznámka → návrh.
- Tally deliverables – dohodnuté hodiny = téma (sledovat čerpání).
- Osobní (YC cofounder, bydlení, nákupy) – témata v oblasti Osobní, zakládá jen dispečer na pokyn.

KDO ZAKLÁDÁ: Jakub a dispečer. Agenti jen zapisují do existujících témat (log, ask --deliver).

KONEC: status done, když jsou PR mergnuté, nejsou otevřené otázky a Jakub nic nečeká (audit to hlídá); lokální větve smazat, ať Helm neukazuje mrtvé worktrees.`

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
				links: [
					{
						url: 'https://storybook.crane-rental.example/?path=/story/proposals-p6-semafor--zluta',
						label: 'Storybook: P6 semafor, varianty žluté',
					},
					{ url: 'https://github.com/contember/crane-rental/pull/1043', label: 'PR #1043 (náhled P6)' },
				],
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
			{
				text: 'Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo.',
				question: 'Kdo se přiřazuje k servisu: jen lidi, nebo i party?',
				by: 'dispecer',
				decidedBy: 'Jakub',
				ago: DAY,
			},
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
			{
				kind: 'url',
				ref: 'https://storybook.crane-rental.example/?path=/story/proposals-all-decisions--all-decisions',
				label: 'Storybook: všechny návrhy P6',
			},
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
					agent: 'Helm Témata',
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
				text: 'Kam s osou: V8 jen projekt, V4 přehled + šuplík, V6 vlastní záložka? Galerie: https://storybook.crane-rental.example/?path=/story/proposals-timeline--gallery',
				for: 'jakub',
				source: 'gallery',
				ago: 20 * HOUR,
				askedBy: 'timeline agent',
				links: [
					{
						url: 'https://storybook.crane-rental.example/?path=/story/proposals-timeline--v8',
						label: 'V8 jen projekt',
					},
					{
						url: 'https://storybook.crane-rental.example/?path=/story/proposals-timeline--v4',
						label: 'V4 přehled + šuplík',
					},
					{
						url: 'https://storybook.crane-rental.example/?path=/story/proposals-timeline--v6',
						label: 'V6 vlastní záložka',
					},
				],
			},
		],
		decisions: [
			{
				text: 'Ponechat všechno, jak je.',
				question:
					'Záložky R188: vadí, že Obchodní na 1280 px padá do „Více“, dvojí „Přehled“ a účetní bez vnitřní lišty?',
				by: 'dispecer',
				decidedBy: 'Jakub',
				ago: 2 * HOUR,
			},
			{
				text: 'Časovou osu vidí všechny role, ne jen admini.',
				question: 'Komu ukázat časovou osu?',
				by: 'dispecer',
				decidedBy: 'Jakub',
				ago: 3 * HOUR,
			},
			{
				text: 'Taby projektu sjednotit: „Obchodní“ (Fakturace, Přijaté faktury, Ekonomika) + nový tab „Přehled“ se stejnou osou.',
				question: 'Další krok po ose?',
				by: 'dispecer',
				decidedBy: 'Jakub',
				ago: 4 * HOUR,
				source: 'call s JVS',
			},
			{
				text: 'Výchozí zoom osy = úplně oddálená.',
				question: 'Jaký výchozí zoom osy?',
				by: 'Jakub',
				ago: 5 * HOUR,
			},
			// Recorded before decisions had a question: one line, the source as the agent wrote it.
			{ text: 'Sidesheet S1; zasazení nechat, jak je.', by: 'dispecer', ago: DAY, source: 'Jakub → agent' },
			{ text: 'W8: etapy jako podbarvení hlavní osy, název v úseku.', by: 'Jakub', ago: 2 * DAY },
		],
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
			{
				kind: 'decision',
				text: 'Ponechat všechno, jak je.',
				context:
					'Záložky R188: vadí, že Obchodní na 1280 px padá do „Více“, dvojí „Přehled“ a účetní bez vnitřní lišty?',
				source: 'Jakub',
				ago: 2 * HOUR,
			},
			{
				kind: 'answer',
				text: 'Všem rolím.',
				context: 'Komu ukázat časovou osu?',
				source: 'Jakub',
				ago: 3 * HOUR,
			},
			{ kind: 'agent', text: '10 variant zasazení, top 3: V8, V4, V6.', source: 'timeline agent', ago: 20 * HOUR },
			{ kind: 'decision', text: 'Sidesheet S1; zasazení nechat, jak je.', source: 'Jakub', ago: 23 * HOUR },
			// Answered before history kept the question apart: one line "question → answer".
			{ kind: 'answer', text: 'Etapy jako podbarvení? → Ano, W8.', source: 'Jakub', ago: 2 * DAY },
		],
	},
	{
		slug: 'helm-temata',
		title: 'Témata v Helmu',
		area: 'Helm',
		state: 'Úložiště, příkazy, sledování worktrees a zrcadlo do vaultu hotové; sloupec Topics se staví.',
		next: 'Sloupec Topics a telefon.',
		turn: 'agent',
		turnText: 'Agent working · Helm Témata',
		updated: 12 * MIN,
		questions: [],
		decisions: [
			{ text: 'Data v **databázi Helmu**, do vaultu jen generovaná kopie.', by: 'Jakub', ago: 6 * HOUR },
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
		events: [
			{ kind: 'agent', text: 'Zrcadlo do vaultu hotové.', source: 'Helm Témata', ago: 12 * MIN },
			{
				kind: 'note',
				text: 'Hotovo v `feat/topics`:\n- úložiště a `helm topic`\n- sledování worktrees\n- zrcadlo do vaultu (**jen generovaná kopie**)\n\nZbývá telefon, viz https://github.com/neumie/helm/pull/61.',
				source: 'Helm Témata',
				ago: 40 * MIN,
			},
		],
	},
	{
		slug: 'balicky-jvs',
		title: 'Aktualizace balíčků',
		area: 'JVS',
		state: 'Patch/minor v PR #1049, povinné CI zelené; audit 232/12 critical → 16/0.',
		next: 'Review a merge #1049; majory jen popsané.',
		waitingOn: 'review',
		turn: 'others',
		turnText: 'Waiting on review',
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
	{
		// Verbatim from `helm topic show topics-vznik` (9. 12. 15:14): the long state that read as one
		// block before the Markdown renderer (design §3.31, D30).
		slug: 'topics-vznik',
		title: 'Jak vznikají témata (Topics)',
		area: 'Helm',
		state: TOPICS_VZNIK_STATE,
		next: 'Jakub rozhodne 4 otázky; pak agent v Helmu postaví návrhy témat',
		turn: 'jakub',
		turnText: 'You: 4 questions',
		updated: 25 * MIN,
		questions: [
			{
				text: 'Zakládat automaticky, nebo jen navrhovat k potvrzení? (doporučuji navrhovat, potvrdit jedním klepnutím)',
				for: 'jakub',
				source: '',
				ago: 25 * MIN,
				askedBy: 'dispecer',
			},
			{
				text: 'ClientCare: kdy úkol = téma? (doporučuji složitost vysoká / odhad ≥ 8 h / Tally deliverable / víc navazujících úkolů)',
				for: 'jakub',
				source: '',
				ago: 25 * MIN,
				askedBy: 'dispecer',
			},
			{
				text: 'Smí témata zakládat i agenti? (doporučuji ne – agenti jen zapisují do existujících)',
				for: 'jakub',
				source: '',
				ago: 25 * MIN,
				askedBy: 'dispecer',
			},
			{
				text: 'Osobní věci (cofounder, bydlení, nákupy) taky jako témata v Helmu? (doporučuji ano, oblast Osobní)',
				for: 'jakub',
				source: '',
				ago: 25 * MIN,
				askedBy: 'dispecer',
			},
		],
		decisions: [],
		links: [{ kind: 'doc', ref: 'projects/helm/helm.md' }],
		live: {},
		events: [
			{ kind: 'link', text: 'Document: projects/helm/helm.md', source: 'dispecer', ago: 25 * MIN },
			{
				kind: 'next',
				text: 'Next: Jakub rozhodne 4 otázky; pak agent v Helmu postaví návrhy témat',
				source: 'dispecer',
				ago: 25 * MIN,
			},
			{
				kind: 'state',
				text: 'State: Návrh dispečera (9. 12.): CO JE TÉMA: práce na víc dní, s rozhodnutími nebo otázkami na Jakuba, často víc agentů/PR/úkolů, nebo se čeká na někoho dalšíh…',
				source: 'dispecer',
				ago: 25 * MIN,
			},
			{ kind: 'created', text: 'Topic created: Jak vznikají témata (Topics)', source: 'dispecer', ago: 25 * MIN },
		],
	},
	{
		// Okena could not be read: the topic follows a branch, so it says agents are unknown, never "Quiet".
		slug: 'akce-temat',
		title: 'Akce na tématu',
		area: 'Helm',
		state: 'Close, Pause a Reopen na stránce tématu, desktop i telefon.',
		next: 'Ověřit po restartu Helmu.',
		turn: 'idle',
		turnText: 'Agent state unavailable',
		updated: 3 * MIN,
		questions: [],
		decisions: [],
		links: [{ kind: 'branch', ref: 'feat/topic-actions' }],
		live: { unavailable: ['Okena'] },
		events: [{ kind: 'created', text: 'Topic created: Akce na tématu', source: 'dispecer', ago: 3 * MIN }],
	},
	{
		// Snoozed: folded under "2 paused" with the plain paused topic below; back by itself in 3 days.
		slug: 'web-jvs',
		title: 'Nový web JVS',
		area: 'JVS',
		status: 'paused',
		snoozeDays: 3,
		state: 'Čeká se na texty od JVS; grafika schválená.',
		next: 'Po textech nasadit obsahové stránky.',
		waitingOn: 'JVS',
		turn: 'idle',
		turnText: 'Snoozed',
		updated: 1 * DAY,
		questions: [],
		decisions: [],
		links: [],
		live: {},
		events: [
			{ kind: 'state', text: 'Topic snoozed', source: 'Jakub', ago: 1 * DAY },
			{ kind: 'created', text: 'Topic created: Nový web JVS', source: 'dispecer', ago: 12 * DAY },
		],
	},
	{
		// Paused with no date, and a question for Jakub: the fold's toggle shows "? 1".
		slug: 'tally-faktury',
		title: 'Fakturace z Tally',
		area: 'Osobní',
		status: 'paused',
		state: 'Export funguje, šablona faktury rozpracovaná.',
		next: '',
		turn: 'idle',
		turnText: 'Paused',
		updated: 4 * DAY,
		questions: [{ text: 'Fakturovat dál přes Fakturoid?', for: 'jakub', source: 'dispecer', ago: 4 * DAY }],
		decisions: [],
		links: [],
		live: {},
		events: [
			{ kind: 'state', text: 'Topic paused', source: 'Jakub', ago: 4 * DAY },
			{ kind: 'created', text: 'Topic created: Fakturace z Tally', source: 'dispecer', ago: 20 * DAY },
		],
	},
	{
		// Closed topics: folded under "2 closed" at the end of the list (§9 ruling 135).
		slug: 'remote-signals',
		title: 'Signals v Helm Remote',
		area: 'Helm',
		status: 'done',
		state: 'Hotovo: telefon čte a odpovídá na Signals přes Remote host (§9 ruling 126).',
		next: '',
		turn: 'idle',
		turnText: 'Closed',
		updated: 2 * DAY,
		questions: [],
		decisions: [{ text: 'Vlákno jako stránka s Back (D28 A).', by: 'Jakub', ago: 13 * DAY }],
		links: [],
		live: {},
		events: [
			{ kind: 'state', text: 'Topic closed', source: 'Jakub', ago: 2 * DAY },
			{ kind: 'pr', text: 'PR #61 mergnuto.', source: 'GitHub', ago: 2 * DAY + HOUR },
			{ kind: 'created', text: 'Topic created: Signals v Helm Remote', source: 'dispecer', ago: 14 * DAY },
		],
	},
	{
		slug: 'jvs-migrace-faktur',
		title: 'Migrace faktur do nové Abry',
		area: 'JVS',
		status: 'done',
		state: 'Faktury za 2025 přenesené, kontrolní součty sedí.',
		next: '',
		turn: 'idle',
		turnText: 'Closed',
		updated: 9 * DAY,
		questions: [],
		decisions: [],
		links: [],
		live: {},
		events: [
			{ kind: 'state', text: 'Topic closed', source: 'dispecer', ago: 9 * DAY },
			{ kind: 'created', text: 'Topic created: Migrace faktur do nové Abry', source: 'dispecer', ago: 30 * DAY },
		],
	},
	{
		// A question for someone else (D43): the topic waits on Okena upstream, nothing for Jakub to do.
		slug: 'okena-native-claude',
		title: 'Okena pozná nativní Claude Code',
		area: 'Helm',
		state: 'Odpověď z docku do nativního Claude Code padá na 409: Okena porovnává jméno procesu s `claude`.',
		next: 'Až upstream odpoví, přepnout dock zpět na Okena prompt.',
		turn: 'others',
		turnText: 'Waiting on Okena upstream: 1 question',
		updated: 2 * DAY,
		questions: [
			{
				text: 'Porovnávat i verzi binárky (`2.1.314`), nebo číst `argv[0]`?',
				for: 'others',
				source: 'issue v Okeně',
				ago: 2 * DAY,
			},
		],
		decisions: [],
		links: [],
		live: {},
		events: [],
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
		links: (question.links ?? []).map(link => ({ url: link.url, label: link.label ?? '' })),
	}))
	const decisions: TopicDecision[] = seed.decisions.map((decision, at) => ({
		id: topicId * 100 + at + 1,
		topicId,
		text: decision.text,
		question: decision.question ?? '',
		questionId: null,
		decidedBy: decision.decidedBy ?? '',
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
		context: event.context ?? '',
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
	// Its readable id as the daemon gives it: the area's code and the next number under it, in seed order.
	const code = areaCode(seed.area)
	const seq = SEEDS.slice(0, index + 1).filter(other => areaCode(other.area) === code).length
	return {
		id: topicId,
		slug: seed.slug,
		code,
		seq,
		title: seed.title,
		area: seed.area,
		status: seed.status ?? 'active',
		state: seed.state,
		next: seed.next,
		turnOverride: null,
		waitingOn: seed.waitingOn ?? '',
		snoozedUntil: seed.snoozeDays === undefined ? null : snoozeAfter(seed.snoozeDays, now),
		createdAt: iso(30 * DAY),
		updatedAt: iso(seed.updated),
		counts: {
			questionsForJakub: questions.filter(question => question.for === 'jakub').length,
			questionsForOthers: questions.filter(question => question.for === 'others').length,
			decisions: decisions.length,
			links: links.length,
		},
		live,
		turn: {
			turn: seed.turn,
			text:
				seed.snoozeDays === undefined ? seed.turnText : `Snoozed until ${snoozeDay(snoozeAfter(seed.snoozeDays, now))}`,
			manual: false,
		},
		questions,
		decisions,
		links,
		events,
		visuals: [],
	}
}

export function topicDetailFixtures(now = Date.now()): TopicDetail[] {
	return SEEDS.map((seed, index) => build(seed, index, now))
}

export function summaryOf(detail: TopicDetail): TopicSummary {
	const { questions: _q, decisions: _d, links: _l, events: _e, visuals: _v, ...summary } = detail
	return summary
}

/**
 * What the P6 design agent said last in its terminal before it moved its worktree to Human (its real
 * shape: a short summary, a table and the ask at the end).
 */
export const WAITING_AGENT_MESSAGE = `Návrhy P6 jsou ve Storybooku (Proposals / P6 semafor), tři varianty žluté:

| Varianta | Barva | Kontrast na kartě |
| --- | --- | --- |
| A | nová \`--semafor-yellow\` | 7,1 : 1 |
| B | posunutý \`--warn\` | 5,4 : 1 |
| C | žlutá jen jako tečka | 8,3 : 1 |

**Doporučuji B**: jedna barva méně a warning se v aplikaci jinde nepoužívá. Napiš A, B nebo C, pak pokračuji fází P1.`

export interface TopicsFixture {
	service: TopicsService
	/** Terminals Show in Okena asked to focus. */
	reveals: TopicWorktreeTerminal[]
	/** What the column asked main for: answers sent, status changes, links opened, visibility. */
	answers: { slug: string; questionId: number; text: string }[]
	statusChanges: { slug: string; status: TopicStatus; from: TopicStatus; dropOpen?: number[] }[]
	snoozes: { slug: string; until: string | null; from: TopicStatus }[]
	/** Notes and decisions Jakub wrote from the topic page. */
	writes: { slug: string; text: string; as: TopicWriteAs }[]
	opened: string[]
	visible: boolean[]
	/** Browser tests only: the daemon now derives this turn for a topic (e.g. the others answered: Jakub's move). */
	setTurn(slug: string, turn: TopicTurn, text: string): void
	/** Browser tests only: the next writes wait until `releaseWrites()`. */
	holdWrites: boolean
	releaseWrites(): void
	/** Browser tests only: the next write is recorded but no answer comes back (main's "not confirmed"). */
	unconfirmNextWrite: boolean
	/** Topics "Brief me" asked the dispatcher about, in order (every call, held or not). */
	briefs: string[]
	/** Browser tests only: the next brief requests wait until `releaseBriefs()`. */
	holdBriefs: boolean
	releaseBriefs(): void
	/** Visuals Jakub hid or showed again, in order. */
	hiddenChanges: { slug: string; visualId: number; hidden: boolean }[]
	/** Images the page read (visual ids, every read). */
	imageReads: number[]
	/** Browser tests only: image reads fail while true (starts as `visualsFail`). */
	imagesFail: boolean
}

export interface TopicsFixtureOptions {
	/** `empty`: no topics yet; `error`: the daemon unreachable; `reading`: the first read never lands. */
	scenario?: 'topics' | 'empty' | 'error' | 'reading'
	/** Answers and status changes take this long (the sending state shows meanwhile). */
	answerDelay?: number
	/**
	 * Údržba's Human worktree with its agent waiting: `message` = its last message read from the terminal,
	 * `unread` = Okena could not give it (the page still says the agent waits), `no-terminal` = nothing to
	 * focus either. Absent = as an older daemon (no message field).
	 */
	agentWaits?: 'message' | 'long' | 'unread' | 'no-terminal'
	/** Show in Okena fails with this (e.g. the terminal closed meanwhile). */
	revealFails?: string
	/**
	 * "Brief me"'s dispatcher: `idle` (default) types the request in, `working` queues it, `dialog` refuses
	 * (an open dialog), `unset` = no dispatcher terminal set, `absent` = set but no Claude session there.
	 */
	dispatcher?: 'idle' | 'working' | 'dialog' | 'unset' | 'absent'
	/** Asking for a brief takes this long (the sending state shows meanwhile). */
	briefDelay?: number
	/**
	 * Údržba carries visuals (topic-visuals-fixture.ts): canvas-drawn screenshots and live pages (this Storybook,
	 * an unreachable dev server, a preview off the embed list), some tied to its first question.
	 */
	visuals?: boolean
	/** With `visuals`: image reads fail (the page shows Image not loaded and Retry). */
	visualsFail?: boolean
	/** With `visuals`: hiding or showing a visual fails with this. */
	hideFails?: string
}

const DISPATCHER_NAME = 'dispatcher'

/** The column's dispatcher view for a fixture state (main's dispatcherView words). */
export function fixtureDispatcherView(
	state: NonNullable<TopicsFixtureOptions['dispatcher']>,
): NonNullable<TopicsBridgeState['dispatcher']> {
	switch (state) {
		case 'unset':
			return {
				ready: false,
				name: null,
				why: 'No dispatcher terminal is set: run helm dispatcher here in the dispatcher’s terminal.',
			}
		case 'absent':
			return {
				ready: false,
				name: null,
				why: 'No Claude session is running in the dispatcher’s terminal (Helm terminal 904e2aed (work)).',
			}
		case 'working':
			return {
				ready: true,
				name: DISPATCHER_NAME,
				why: 'The dispatcher is working: the request waits until its turn ends.',
			}
		default:
			return { ready: true, name: DISPATCHER_NAME, why: null }
	}
}

const STATUS_HISTORY: Record<TopicStatus, string> = {
	done: 'Topic closed',
	paused: 'Topic paused',
	active: 'Topic reopened',
}

const LONG_PREAMBLE = Array.from(
	{ length: 30 },
	(_, index) => `Krok ${index + 1}: prošel jsem obrazovku servisů a porovnal ji s náhledem P6, bez rozdílů.`,
).join('\n')

export function createTopicsFixture({
	scenario = 'topics',
	answerDelay = 0,
	agentWaits,
	revealFails,
	dispatcher = 'idle',
	briefDelay = 0,
	visuals = false,
	visualsFail = false,
	hideFails,
}: TopicsFixtureOptions = {}): TopicsFixture {
	const now = Date.now()
	const details = scenario === 'topics' ? topicDetailFixtures(now) : []
	const udrzba = visuals ? details.find(item => item.slug === 'udrzba') : undefined
	if (udrzba)
		udrzba.visuals = topicVisualFixtures(
			udrzba.id,
			udrzba.questions.filter(question => question.for === 'jakub').map(question => question.id),
			now,
		)
	const findVisual = (slug: string, visualId: number): { detail: TopicDetail; visual: TopicVisual } | null => {
		const detail = details.find(item => item.slug === slug)
		const visual = detail?.visuals.find(item => item.id === visualId)
		return detail && visual ? { detail, visual } : null
	}
	const waiting = agentWaits
		? details.find(item => item.slug === 'udrzba')?.live.worktrees.find(item => item.column === 'Human')
		: undefined
	if (waiting) {
		waiting.terminal = agentWaits === 'no-terminal' ? null : { profile: 'default', id: 'term-p6-design' }
		waiting.message =
			agentWaits === 'message'
				? { text: WAITING_AGENT_MESSAGE, clipped: false }
				: agentWaits === 'long'
					? { text: `${LONG_PREAMBLE.split('\n').slice(-4).join('\n')}\n\n${WAITING_AGENT_MESSAGE}`, clipped: true }
					: null
	}
	const listeners = new Set<() => void>()
	const snapshot = () => ({ topics: details.map(summaryOf), observedAt: new Date(now - 20_000).toISOString() })
	let state: TopicsBridgeState =
		scenario === 'error'
			? { snapshot: null, error: 'Helm daemon is not reachable', at: null }
			: scenario === 'reading'
				? { snapshot: null, error: null, at: null }
				: { snapshot: snapshot(), error: null, at: now, dispatcher: fixtureDispatcherView(dispatcher) }
	const publish = () => {
		state = { snapshot: snapshot(), error: null, at: Date.now(), dispatcher: fixtureDispatcherView(dispatcher) }
		for (const listener of listeners) listener()
	}
	const held: (() => void)[] = []
	const heldBriefs: (() => void)[] = []
	const fixture: TopicsFixture = {
		reveals: [],
		answers: [],
		statusChanges: [],
		snoozes: [],
		writes: [],
		opened: [],
		visible: [],
		setTurn(slug, turn, text) {
			const detail = details.find(item => item.slug === slug)
			if (!detail) return
			detail.turn = { turn, text, manual: false }
			publish()
		},
		holdWrites: false,
		releaseWrites() {
			fixture.holdWrites = false
			for (const release of held.splice(0)) release()
		},
		unconfirmNextWrite: false,
		briefs: [],
		hiddenChanges: [],
		imageReads: [],
		imagesFail: visualsFail,
		holdBriefs: false,
		releaseBriefs() {
			fixture.holdBriefs = false
			for (const release of heldBriefs.splice(0)) release()
		},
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
				detail.events.unshift({
					id: Date.now(),
					topicId: detail.id,
					at,
					kind: 'answer',
					text,
					context: question.text,
					source: 'Jakub',
				})
				detail.counts.questionsForJakub -= 1
				detail.updatedAt = at
				publish()
				return { data: question }
			},
			write: async (slug, text, as): Promise<HelmResult<TopicWriteResult>> => {
				if (answerDelay > 0) await new Promise(done => window.setTimeout(done, answerDelay))
				if (fixture.holdWrites) await new Promise<void>(done => held.push(done))
				fixture.writes.push({ slug, text, as })
				const unconfirmed = fixture.unconfirmNextWrite
				fixture.unconfirmNextWrite = false
				const detail = details.find(item => item.slug === slug)
				if (!detail) return { error: `Topic ${slug} not found`, status: 404 }
				const at = new Date().toISOString()
				const id = Date.now()
				const event = { id, topicId: detail.id, at, kind: as, text, context: '', source: 'Jakub' } as const
				detail.events.unshift(event)
				detail.updatedAt = at
				if (as === 'decision') {
					const decision = {
						id,
						topicId: detail.id,
						text,
						question: '',
						questionId: null,
						decidedBy: '',
						by: 'Jakub',
						at,
						source: '',
						createdAt: at,
					}
					detail.decisions.unshift(decision)
					detail.counts.decisions += 1
					publish()
					return unconfirmed ? { error: TOPIC_WRITE_UNCONFIRMED } : { data: { as, decision } }
				}
				publish()
				return unconfirmed ? { error: TOPIC_WRITE_UNCONFIRMED } : { data: { as, event } }
			},
			open: async url => {
				fixture.opened.push(url)
				return { data: true }
			},
			brief: async (slug): Promise<TopicBriefResult> => {
				fixture.briefs.push(slug)
				if (fixture.holdBriefs) await new Promise<void>(done => heldBriefs.push(done))
				if (briefDelay > 0) await new Promise(done => window.setTimeout(done, briefDelay))
				const view = fixtureDispatcherView(dispatcher)
				if (!view.ready) return { ok: false, error: view.why ?? 'Off.' }
				if (dispatcher === 'dialog')
					return { ok: false, error: `${DISPATCHER_NAME} has a dialog or a reply open: answer it first.` }
				return { ok: true, delivery: dispatcher === 'working' ? 'queued' : 'typed', agent: DISPATCHER_NAME }
			},
			// The daemon's own matcher (src/topics/search.ts) over the fixture topics.
			find: async query => {
				const topics = details.map(item => ({
					id: item.id,
					slug: item.slug,
					title: item.title,
					area: item.area,
					status: item.status,
					state: item.state,
					next: item.next,
					waitingOn: item.waitingOn,
					updatedAt: item.updatedAt,
					refs: topicRefs(item),
				}))
				const questions = details.flatMap(item =>
					item.questions.map(question => ({
						id: question.id,
						topicId: item.id,
						text: question.text,
						state: question.state,
						for: question.for,
					})),
				)
				const hits = searchTopics(query, topics, questions).map(hit => ({
					slug: hit.slug,
					field: hit.field,
					question: hit.question
						? { id: hit.question.id, text: hit.question.text, state: hit.question.state, for: hit.question.for }
						: null,
				}))
				return { data: { query: query.trim(), hits } }
			},
			visualImage: async (slug, visualId) => {
				fixture.imageReads.push(visualId)
				const found = findVisual(slug, visualId)
				if (!found || found.visual.kind !== 'image') return { error: 'Not an image of this topic.', status: 404 }
				if (fixture.imagesFail) return { error: 'Helm daemon is not reachable' }
				try {
					return { data: { type: 'png', bytes: await topicVisualFixtureBytes(found.visual) } }
				} catch (error) {
					return { error: error instanceof Error ? error.message : 'Image not loaded' }
				}
			},
			setVisualHidden: async (slug, visualId, hidden): Promise<HelmResult<TopicVisual>> => {
				if (answerDelay > 0) await new Promise(done => window.setTimeout(done, answerDelay))
				fixture.hiddenChanges.push({ slug, visualId, hidden })
				if (hideFails) return { error: hideFails }
				const found = findVisual(slug, visualId)
				if (!found) return { error: 'Not a visual of this topic.', status: 404 }
				const at = new Date().toISOString()
				found.visual.hiddenAt = hidden ? at : null
				if (!hidden) found.visual.replacedBy = null
				found.detail.updatedAt = at
				publish()
				return { data: structuredClone(found.visual) }
			},
			embedFrame: 'iframe',
			onEmbedEscape: () => () => undefined,
			reveal: async terminal => {
				fixture.reveals.push(terminal)
				return revealFails ? { ok: false, detail: revealFails } : { ok: true }
			},
			setStatus: async (slug, status, from, dropOpen): Promise<HelmResult<TopicDetail>> => {
				if (answerDelay > 0) await new Promise(done => window.setTimeout(done, answerDelay))
				fixture.statusChanges.push({ slug, status, from, ...(dropOpen ? { dropOpen } : {}) })
				const detail = details.find(item => item.slug === slug)
				if (!detail) return { error: `Topic ${slug} not found`, status: 404 }
				if (detail.status !== from) return { error: 'The topic changed meanwhile', status: 409 }
				const at = new Date().toISOString()
				// The daemon's close guard: every open question goes with the close, or nothing changes.
				if (status === 'done') {
					const open = detail.questions.filter(question => question.state === 'open')
					if (open.some(question => !dropOpen?.includes(question.id)))
						return { error: `Topic ${slug} has ${open.length} open questions`, status: 409 }
					for (const question of open)
						Object.assign(question, { state: 'dropped', answer: 'topic closed', resolvedAt: at, resolvedBy: 'Jakub' })
				}
				const text = from === 'paused' && status === 'active' ? 'Topic resumed' : STATUS_HISTORY[status]
				detail.status = status
				detail.turn =
					status === 'done'
						? { turn: 'idle', text: 'Closed', manual: false }
						: { ...detail.turn, text: detail.turn.text === 'Closed' ? 'Quiet' : detail.turn.text }
				detail.events.unshift({
					id: Date.now(),
					topicId: detail.id,
					at,
					kind: 'state',
					text,
					context: '',
					source: 'Jakub',
				})
				detail.updatedAt = at
				detail.snoozedUntil = null
				publish()
				return { data: structuredClone(detail) }
			},
			snooze: async (slug, until, from): Promise<HelmResult<TopicDetail>> => {
				if (answerDelay > 0) await new Promise(done => window.setTimeout(done, answerDelay))
				fixture.snoozes.push({ slug, until, from })
				const detail = details.find(item => item.slug === slug)
				if (!detail) return { error: `Topic ${slug} not found`, status: 404 }
				if (detail.status !== from) return { error: 'The topic changed meanwhile', status: 409 }
				const at = new Date().toISOString()
				detail.status = 'paused'
				detail.snoozedUntil = until
				detail.turn = { turn: 'idle', text: until ? `Snoozed until ${snoozeDay(until)}` : 'Paused', manual: false }
				const text = until ? `Topic snoozed until ${snoozeDay(until)}` : 'Topic paused'
				detail.events.unshift({
					id: Date.now(),
					topicId: detail.id,
					at,
					kind: 'state',
					text,
					context: '',
					source: 'Jakub',
				})
				detail.updatedAt = at
				publish()
				return { data: structuredClone(detail) }
			},
		},
	}
	return fixture
}
