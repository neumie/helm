// Storybook/Playwright only: an in-memory Signals host behind the real Remote transport members.
// Never import it from production code. Writes change the fixture's state the way the daemon
// would (an answer goes pending, then Helm on the Mac "types it in" after `deliveryMs`).
import type {
	RemoteSignalHealth,
	RemoteSignalThread,
	RemoteSignalThreadResponse,
	RemoteSignalsResponse,
} from '../../../../src/remote/signals-protocol.js'
import { SIGNAL_MARKDOWN_ASK } from '../signals/signal-markdown-fixture.js'
import { RemoteSignalsError, type RemoteTransport } from './transport.js'

/** The host's list bound for an ask's body (`REMOTE_LIST_ASK_BODY` in src/signals/remote-projection.ts). */
const LIST_ASK_BODY = 1000

export interface SignalsFixtureOptions {
	hostEpoch?: string
	/** Mail needs permission, Slack failed. */
	unhealthy?: boolean
	/** The device may read but not answer (`canAnswer: false`). */
	readOnly?: boolean
	/** No Signals capability at all (an older host): the destination disappears. */
	unsupported?: boolean
	/** The next write answers 409 stale and the ask is renewed with a new question. */
	stale?: boolean
	/** The next write answers 504 unknown although it applied. */
	unknown?: boolean
	/** Nothing waits: only Done today. */
	empty?: boolean
	/** Not-done threads the host left out. */
	omitted?: number
	/**
	 * The IČO ask (103) was answered from a phone 3 minutes ago, Helm on the Mac took it and never
	 * confirmed it landed (`replyState: 'unconfirmed'`).
	 */
	unconfirmed?: boolean
	/**
	 * An extra ask (110 → id 120) whose title and body carry URLs: a PR, a long tailnet Storybook URL
	 * ending a sentence, one in parentheses, one too long for a phone line, and a host with no scheme.
	 */
	textLinks?: boolean
	/** An extra ask (id 121) the agent wrote in Markdown: bold, a table, a list and a labelled link. */
	markdown?: boolean
	/** Delay of every request, so Sending… is visible (default 150 ms). */
	latencyMs?: number
	/** From a phone answer to "typed in" (default 1500 ms). */
	deliveryMs?: number
}

export interface SignalsFixtureWrite {
	action: 'reply' | 'done' | 'seen'
	id: number
	body: unknown
}

const MINUTE = 60_000
const EPOCH = '10000000-0000-4000-8000-000000000000'

function iso(now: number, minutesAgo: number): string {
	return new Date(now - minutesAgo * MINUTE).toISOString()
}

function base(id: number, now: number, minutesAgo: number): RemoteSignalThread {
	const at = iso(now, minutesAgo)
	return {
		id,
		source: 'github',
		kind: 'review',
		ref: '',
		title: '',
		head: '',
		actor: null,
		state: 'new',
		owner: 'jakub',
		snoozedUntil: null,
		lastActivityAt: at,
		updatedAt: at,
		closedReason: null,
		closedBy: null,
		managedBy: null,
		note: null,
		preview: null,
		body: null,
		links: [],
		choices: [],
		reply: null,
		replyAt: null,
		replyState: 'none',
		replyAgent: null,
		url: null,
		canReply: false,
	}
}

const ANSWER_BODY = [
	'Prošel jsem všechny tři varianty na telefonu (390 × 844) i na šířce 320 px.',
	'',
	'A · stránka: nejvíc místa na text otázky i odpověď, odpověď píšeš ve stejné kapsli jako v konverzaci. Zpět vrací na stejný řádek. Stojí jeden krok navíc (otevřít a vrátit se).',
	'',
	'B · v seznamu: nejrychlejší na krátké otázky typu Ano/Ne, nic se nepřekrývá. U dlouhého těla otázky se seznam roztáhne a ostatní řádky odjedou dolů, takže se v něm hůř orientuje.',
	'',
	'C · list a sheet: seznam zůstává vidět pod sheetem, rychlé odpovědi jsou velké 52px řádky. Klávesnice ale sheet zmenší a dlouhé tělo se pak scrolluje ve dvou úrovních.',
	'',
	'Všechny tři používají stejné zápisy: odpověď se uloží na vlákno a Helm na Macu ji napíše do terminálu agenta. Nic se neopakuje samo. Když odpověď nedojde, zůstane text v poli.',
	'',
	'Doporučuju A, protože jediná dává otázce celou obrazovku a na desktopu se z ní stane seznam vlevo a detail vpravo jako u konverzací. B bych zvážil, pokud budou otázky skoro vždycky krátké.',
].join('\n')

/** The fixture's threads, ages relative to `now` so stories and tests read the same. */
export function signalsFixtureThreads(now: number, options: SignalsFixtureOptions = {}): RemoteSignalThread[] {
	const done: RemoteSignalThread[] = [
		{
			...base(201, now, 300),
			kind: 'review',
			ref: 'contember/okena#298',
			title: 'Terminal focus bridge for external actions',
			head: 'Review requested by matej-kral',
			actor: 'matej-kral',
			state: 'done',
			updatedAt: iso(now, 140),
			closedBy: 'jakub',
			url: 'https://github.com/contember/okena/pull/298',
		},
		{
			...base(202, now, 240),
			source: 'mail',
			kind: 'mail',
			ref: 'Petra Nováková',
			title: 'Faktura za říjen',
			head: 'Posílám fakturu za říjen, splatnost 14 dní.',
			actor: 'Petra Nováková',
			state: 'done',
			updatedAt: iso(now, 95),
			closedReason: 'no longer unread in the inbox',
		},
		{
			...base(203, now, 180),
			source: 'agent',
			kind: 'ask',
			ref: 'Psyon dashboard',
			title: 'Mám smazat staré migrace?',
			preview: 'Ve složce migrations je 14 souborů starších než rok.',
			body: 'Ve složce migrations je 14 souborů starších než rok.',
			state: 'done',
			updatedAt: iso(now, 60),
			closedReason: 'answered in the terminal',
			closedBy: 'jakub',
		},
		{
			...base(204, now, 150),
			source: 'slack',
			kind: 'dm',
			ref: 'Tomáš Hruška',
			title: 'Máš chvilku na call?',
			head: 'Máš chvilku na call kvůli nasazení?',
			actor: 'Tomáš Hruška',
			state: 'done',
			updatedAt: iso(now, 30),
			closedReason: 'answered in Slack',
			url: 'https://contember.slack.com/archives/D04ABCDEF/p1732600000000100',
		},
	]
	if (options.empty) return done
	const open: RemoteSignalThread[] = [
		{
			...base(101, now, 4),
			source: 'agent',
			kind: 'ask',
			ref: 'Signals v Remote',
			title: 'Který vzhled Signals v Remote?',
			preview: 'Připravil jsem tři varianty, jak se v Remote otevře vlákno ze Signals.',
			body: 'Připravil jsem tři varianty, jak se v Remote otevře vlákno ze Signals.\nA se otevře jako stránka, B přímo v seznamu, C jako sheet zespodu.\nVšechny jsou ve Storybooku, odkazy níže.',
			links: [
				'https://storybook.helm.local/?path=/story/views-helm-remote-signals--default',
				'https://storybook.helm.local/?path=/story/views-helm-remote-signals--ask',
				'https://storybook.helm.local/?path=/story/views-helm-remote-signals--answer',
			],
			// The last one is close to the 80-unit limit: the page must wrap it, never clip it.
			choices: [
				'A · stránka',
				'B · v seznamu',
				'C · list a sheet',
				'Ani jedna zatím: nech Signals jen na Macu a vrať se k tomu, až bude víc otázek',
			],
			canReply: true,
		},
		{
			...base(102, now, 18),
			source: 'agent',
			kind: 'ask',
			ref: 'fakturoid-digisign',
			title: 'Mám to mergnout do main?',
			preview: 'CI je zelené, PR #57 má jedno schválení.',
			body: 'CI je zelené, PR #57 má jedno schválení.\nPo mergi se to samo nasadí na produkci.',
			links: ['https://github.com/neumie/helm/pull/57'],
			choices: ['Ano', 'Ne'],
			canReply: true,
		},
		{
			...base(103, now, 52),
			source: 'agent',
			kind: 'ask',
			ref: 'clientcare-import',
			title: 'Jak pojmenovat nový sloupec pro IČO?',
			preview: 'V tabulce companies chybí sloupec pro IČO. Navrhuju company_id_number.',
			body: 'V tabulce companies chybí sloupec pro IČO. Navrhuju company_id_number, ale v Contemberu se jinde používá registration_number.',
			state: 'seen',
			canReply: true,
			...(options.unconfirmed
				? { reply: 'registration_number', replyAt: iso(now, 3), replyState: 'unconfirmed' as const }
				: {}),
		},
		{
			...base(104, now, 9),
			source: 'agent',
			kind: 'answer',
			ref: 'dispatcher',
			title: 'Shrnutí variant Signals v Remote',
			preview: 'Prošel jsem všechny tři varianty na telefonu (390 × 844) i na šířce 320 px.',
			body: null,
			links: ['https://storybook.helm.local/?path=/story/proposals-all-decisions--all'],
		},
		{
			...base(105, now, 26),
			kind: 'review',
			ref: 'contember/okena#311',
			title: 'Stream: keep UI-owned daemons alive while a client is connected',
			head: 'Review requested by matej-kral',
			actor: 'matej-kral',
			url: 'https://github.com/contember/okena/pull/311',
		},
		{
			...base(106, now, 41),
			kind: 'ci',
			ref: 'neumie/helm#57',
			title: 'feat(signals): phone answers for agent asks',
			head: 'CI failing: test (node 22), 2 checks',
			url: 'https://github.com/neumie/helm/pull/57',
		},
		{
			...base(107, now, 75),
			kind: 'mention',
			ref: 'contember/admin#1204',
			title: 'DataGrid: sticky header loses its shadow on scroll',
			head: '@neumie můžeš se na to podívat, je to po tvé změně v layoutu?',
			actor: 'vojtech-toman',
			state: 'seen',
			url: 'https://github.com/contember/admin/issues/1204',
		},
		{
			...base(108, now, 33),
			source: 'mail',
			kind: 'mail',
			ref: 'Jana Svobodová',
			title: 'Schůzka k rozpočtu na příští rok',
			head: 'Ahoj Jakube, hodilo by se ti to ve čtvrtek v 10?',
			actor: 'Jana Svobodová',
		},
		{
			...base(109, now, 12),
			source: 'mail',
			kind: 'sentry',
			ref: 'PSYON-API-4F2',
			title: 'TypeError: Cannot read properties of undefined (reading "id")',
			head: 'New issue in psyon-api · production · 38 events',
		},
		{
			...base(110, now, 7),
			source: 'slack',
			kind: 'dm',
			ref: 'Matěj Král',
			title: 'Pushnul jsem opravu, mrkneš?',
			head: 'Pushnul jsem opravu toho focus bridge, mrkneš na to dneska?',
			actor: 'Matěj Král',
			url: 'https://contember.slack.com/archives/D04XYZ1234/p1732612345000200',
		},
		{
			...base(111, now, 64),
			source: 'slack',
			kind: 'thread',
			ref: '#helm-dev',
			title: 'Nasazení Remote na tailnet',
			head: 'Ondřej: Funguje to i přes Tailscale na iPadu.',
			actor: 'Ondřej',
			state: 'seen',
			url: 'https://contember.slack.com/archives/C05HELMDEV/p1732600000000300?thread_ts=1732600000.000300',
		},
		{
			...base(112, now, 120),
			kind: 'ci',
			ref: 'contember/okena#305',
			title: 'chore: bump tokio',
			head: 'CI failing: clippy',
			state: 'seen',
			owner: 'managed',
			managedBy: 'okena ci-fix',
			note: 'Opravuju clippy varování, PR do 20 minut.',
			url: 'https://github.com/contember/okena/pull/305',
		},
		{
			...base(113, now, 200),
			source: 'mail',
			kind: 'mail',
			ref: 'Karel Dvořák',
			title: 'Smlouva k podpisu',
			head: 'V příloze posílám smlouvu, stačí do pátku.',
			actor: 'Karel Dvořák',
			state: 'snoozed',
			snoozedUntil: new Date(now + 3 * 60 * MINUTE).toISOString(),
		},
	]
	if (options.textLinks)
		open.unshift({
			...base(120, now, 2),
			source: 'agent',
			kind: 'ask',
			ref: 'signal-text-links',
			title: 'Mergnout https://github.com/neumie/helm/pull/612?',
			preview: 'Připravil jsem PR https://github.com/neumie/helm/pull/612 (CI je zelené).',
			body: [
				'Připravil jsem PR https://github.com/neumie/helm/pull/612 (CI je zelené).',
				'Varianty ve Storybooku: http://neubook.tail850d85.ts.net:6006/?path=/story/views-helm-remote-signals--text-links.',
				'Úkol v ClientCare: https://clientcare.contember.com/tasks/1234-oprava-ico (týká se adresáře firem).',
				'Dlouhá adresa se zalomí: https://github.com/neumie/helm/blob/feat/signal-text-links/app/src/renderer/remote/RemoteSignalsDetail.tsx#L120-L160',
				'Bez schématu to odkaz není: neubook.tail850d85.ts.net:6006/',
			].join('\n'),
			links: ['https://github.com/neumie/helm/pull/612'],
			choices: ['Ano', 'Ne'],
			canReply: true,
		})
	if (options.markdown)
		open.unshift({
			...base(121, now, 1),
			source: 'agent',
			kind: 'ask',
			ref: 'jvs',
			title: SIGNAL_MARKDOWN_ASK.title,
			// What the host sends: the body's first line after the title (remote-projection.ts).
			preview: SIGNAL_MARKDOWN_ASK.body.split('\n')[0] ?? null,
			body: SIGNAL_MARKDOWN_ASK.body,
			links: [],
			choices: ['a + b + c', 'Jinak'],
			canReply: true,
		})
	return [...open, ...done]
}

function healthFixture(now: number, unhealthy: boolean): RemoteSignalHealth[] {
	const ok = (source: RemoteSignalHealth['source']): RemoteSignalHealth => ({
		source,
		status: 'ok',
		detail: null,
		lastOkAt: new Date(now).toISOString(),
	})
	if (!unhealthy) return [ok('github'), ok('mail'), ok('slack')]
	return [
		ok('github'),
		{
			source: 'mail',
			status: 'needs_permission',
			detail: 'Allow Helm to control Mail in System Settings, Privacy & Security, Automation.',
			lastOkAt: null,
		},
		{ source: 'slack', status: 'error', detail: 'Slack did not answer (rate limited).', lastOkAt: null },
	]
}

/**
 * Gives `transport` the Signals members over an in-memory host. Returns controls for stories and
 * browser tests: the writes it received, the current threads, and switches for the next write.
 */
export function enableSignalsFixture(transport: RemoteTransport, options: SignalsFixtureOptions = {}) {
	const hostEpoch = options.hostEpoch ?? EPOCH
	const start = Date.now()
	let threads = signalsFixtureThreads(start, options)
	const latency = options.latencyMs ?? 150
	const delivery = options.deliveryMs ?? 1500
	const writes: SignalsFixtureWrite[] = []
	const next = { stale: options.stale === true, unknown: options.unknown === true }
	const timers = new Set<ReturnType<typeof setTimeout>>()

	if (options.unsupported) {
		for (const member of ['signals', 'signalThread', 'replySignal', 'closeSignal', 'seenSignal'] as const)
			Reflect.deleteProperty(transport, member)
		return { writes, threads: () => threads, next, dispose: () => {} }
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
	const find = (id: number) => {
		const thread = threads.find(value => value.id === id)
		if (!thread) throw new RemoteSignalsError(404, 'not_found')
		return thread
	}
	const update = (id: number, patch: Partial<RemoteSignalThread>) => {
		threads = threads.map(thread => (thread.id === id ? { ...thread, ...patch } : thread))
		return find(id)
	}
	// As the host lists them (remote-projection.ts): an answer without its body, an ask's body only up
	// to its opening (REMOTE_LIST_ASK_BODY); the single read has the whole body.
	const listed = (thread: RemoteSignalThread): RemoteSignalThread =>
		thread.source === 'agent' && thread.kind === 'answer'
			? { ...thread, body: null }
			: thread.source === 'agent' && thread.body !== null && thread.body.length > LIST_ASK_BODY
				? { ...thread, body: `${thread.body.slice(0, LIST_ASK_BODY - 1)}…` }
				: thread
	const response = (thread: RemoteSignalThread): RemoteSignalThreadResponse => ({ thread, hostEpoch })
	const admit = (id: number, expectedActivityAt: string | undefined, requestEpoch: string) => {
		if (requestEpoch !== hostEpoch) throw new RemoteSignalsError(409, 'stale_target')
		if (options.readOnly) throw new RemoteSignalsError(403, 'forbidden')
		const thread = find(id)
		if (next.stale && expectedActivityAt !== undefined) {
			next.stale = false
			update(id, {
				title: `${thread.title} (upřesněno)`,
				lastActivityAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				state: 'new',
			})
			throw new RemoteSignalsError(409, 'stale')
		}
		if (expectedActivityAt !== undefined && expectedActivityAt !== thread.lastActivityAt)
			throw new RemoteSignalsError(409, 'stale')
		return thread
	}
	const settle = (thread: RemoteSignalThread) => {
		if (!next.unknown) return response(thread)
		next.unknown = false
		throw new RemoteSignalsError(504, 'unknown')
	}

	transport.signals = async signal => {
		await wait(signal)
		const value: RemoteSignalsResponse = {
			generatedAt: new Date().toISOString(),
			threads: threads.map(listed),
			sources: healthFixture(start, options.unhealthy === true),
			omitted: options.omitted ?? 0,
			filteredCount: 3,
			hostEpoch,
			canAnswer: options.readOnly !== true,
			canReply: options.readOnly !== true,
		}
		return value
	}
	transport.signalThread = async (id, signal) => {
		await wait(signal)
		const thread = find(id)
		return response(thread.id === 104 ? { ...thread, body: ANSWER_BODY } : thread)
	}
	transport.replySignal = async (id, request, signal) => {
		writes.push({ action: 'reply', id, body: request })
		await wait(signal)
		const thread = admit(id, request.expectedActivityAt, request.hostEpoch)
		if (!thread.canReply) throw new RemoteSignalsError(404, 'not_found')
		const now = new Date().toISOString()
		const saved = update(id, {
			reply: request.text,
			replyAt: now,
			replyState: 'pending',
			state: 'seen',
			updatedAt: now,
		})
		const timer = setTimeout(() => {
			timers.delete(timer)
			const current = threads.find(value => value.id === id)
			if (!current || current.replyAt !== now) return
			update(id, {
				replyState: 'replied',
				replyAgent: current.ref,
				updatedAt: new Date().toISOString(),
			})
		}, delivery)
		timers.add(timer)
		return settle(saved)
	}
	transport.closeSignal = async (id, request, signal) => {
		writes.push({ action: 'done', id, body: request })
		await wait(signal)
		admit(id, request.expectedActivityAt, request.hostEpoch)
		const now = new Date().toISOString()
		return settle(update(id, { state: 'done', closedBy: 'jakub', updatedAt: now, canReply: false }))
	}
	transport.seenSignal = async (id, request, signal) => {
		writes.push({ action: 'seen', id, body: request })
		await wait(signal)
		admit(id, undefined, request.hostEpoch)
		const thread = find(id)
		return response(thread.state === 'new' ? update(id, { state: 'seen' }) : thread)
	}
	return {
		writes,
		threads: () => threads,
		next,
		dispose: () => {
			for (const timer of timers) clearTimeout(timer)
			timers.clear()
		},
	}
}

export type SignalsFixture = ReturnType<typeof enableSignalsFixture>
