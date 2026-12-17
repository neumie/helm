// Storybook / browser-test visuals for the desktop Topics fixture (topics-fixtures.ts): what agents attached to
// Údržba & Servis, with stand-in screenshots drawn on a canvas (a login form, a machine table, a phone screen, the
// P6 semafor variants) so the page shows real pictures, and live pages: this Storybook itself (clickable in the
// frame), a dev server nobody runs (localhost:6999: unreachable) and a preview off the embed list. Never imported by
// production renderer code.
import type { TopicVisual, TopicVisualImage } from '../../shared-helm'

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

interface Shot {
	width: number
	height: number
	draw(context: Context, width: number, height: number): void
}

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

function rounded(context: Context, x: number, y: number, width: number, height: number, radius: number): void {
	context.beginPath()
	context.roundRect(x, y, width, height, radius)
	context.fill()
}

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
	['Kubota KX057', 'Zakázka Mělník', 'ok'],
] as const

function sidebar(context: Context, height: number, active: number): void {
	context.fillStyle = '#1f2937'
	context.fillRect(0, 0, 220, height)
	context.fillStyle = '#ffffff'
	context.font = '600 20px system-ui, sans-serif'
	context.fillText('Crane Rental', 24, 44)
	context.font = '15px system-ui, sans-serif'
	for (const [index, item] of ['Přehled', 'Stroje', 'Servis', 'Zakázky', 'Sklad'].entries()) {
		if (index === active) {
			context.fillStyle = '#374151'
			rounded(context, 12, 84 + index * 40, 196, 32, 6)
		}
		context.fillStyle = index === active ? '#ffffff' : '#9ca3af'
		context.fillText(item, 28, 105 + index * 40)
	}
}

/** The machine list with its traffic-light state (`warn` in the given yellow). */
function machineTable(yellow: string, title: string): Shot['draw'] {
	return (context, width, height) => {
		context.fillStyle = '#f6f7f9'
		context.fillRect(0, 0, width, height)
		sidebar(context, height, 1)
		context.fillStyle = '#111827'
		context.font = '600 26px system-ui, sans-serif'
		context.fillText(title, 260, 60)
		context.fillStyle = '#2563eb'
		rounded(context, width - 190, 34, 150, 38, 8)
		context.fillStyle = '#ffffff'
		context.font = '600 15px system-ui, sans-serif'
		context.fillText('Nová kontrola', width - 166, 58)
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

/** The sign-in screen of the crane-rental admin. */
const loginScreen: Shot['draw'] = (context, width, height) => {
	const gradient = context.createLinearGradient(0, 0, width, height)
	gradient.addColorStop(0, '#e0e7ff')
	gradient.addColorStop(1, '#f8fafc')
	context.fillStyle = gradient
	context.fillRect(0, 0, width, height)
	const cardWidth = 420
	const x = (width - cardWidth) / 2
	const y = height / 2 - 220
	context.fillStyle = 'rgba(15, 23, 42, 0.08)'
	rounded(context, x - 2, y + 6, cardWidth + 4, 444, 18)
	context.fillStyle = '#ffffff'
	rounded(context, x, y, cardWidth, 440, 16)
	context.fillStyle = '#111827'
	context.font = '600 26px system-ui, sans-serif'
	context.fillText('Crane Rental', x + 40, y + 70)
	context.fillStyle = '#6b7280'
	context.font = '16px system-ui, sans-serif'
	context.fillText('Přihlaste se do administrace', x + 40, y + 102)
	for (const [index, [label, value]] of [
		['E-mail', 'petr.novak@jvs.cz'],
		['Heslo', '••••••••••'],
	].entries()) {
		const top = y + 140 + index * 92
		context.fillStyle = '#374151'
		context.font = '600 14px system-ui, sans-serif'
		context.fillText(label as string, x + 40, top)
		context.fillStyle = '#f9fafb'
		rounded(context, x + 40, top + 12, cardWidth - 80, 46, 8)
		context.strokeStyle = index === 0 ? '#6366f1' : '#d1d5db'
		context.lineWidth = 2
		context.beginPath()
		context.roundRect(x + 40, top + 12, cardWidth - 80, 46, 8)
		context.stroke()
		context.fillStyle = '#111827'
		context.font = '16px system-ui, sans-serif'
		context.fillText(value as string, x + 56, top + 42)
	}
	context.fillStyle = '#4f46e5'
	rounded(context, x + 40, y + 340, cardWidth - 80, 50, 8)
	context.fillStyle = '#ffffff'
	context.font = '600 17px system-ui, sans-serif'
	context.fillText('Přihlásit', x + cardWidth / 2 - 34, y + 371)
	context.fillStyle = '#6366f1'
	context.font = '14px system-ui, sans-serif'
	context.fillText('Zapomenuté heslo?', x + 40, y + 418)
}

/** The service record on a phone: one machine's checklist. */
const phoneRecord: Shot['draw'] = (context, width, height) => {
	context.fillStyle = '#ffffff'
	context.fillRect(0, 0, width, height)
	context.fillStyle = '#111827'
	context.font = '600 40px system-ui, sans-serif'
	context.fillText('9:41', 48, 70)
	context.font = '600 48px system-ui, sans-serif'
	context.fillText('Kontrola na stavbě', 48, 190)
	context.fillStyle = '#6b7280'
	context.font = '32px system-ui, sans-serif'
	context.fillText('Manitou MT 1840 · Zakázka Kolín', 48, 245)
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
	context.fillText('Uložit kontrolu', width / 2 - 125, height - 103)
}

/** The P6 semafor card: three states of one machine in the proposed yellow. */
function semaforCard(yellow: string, title: string): Shot['draw'] {
	return (context, width, height) => {
		context.fillStyle = '#f1f5f9'
		context.fillRect(0, 0, width, height)
		context.fillStyle = '#0f172a'
		context.font = '600 30px system-ui, sans-serif'
		context.fillText(title, 64, 80)
		const states = [
			['#16a34a', 'V pořádku', 'Revize 2. 12. 2026'],
			[yellow, 'Ověřit', 'Vyměněno – ověřit'],
			['#dc2626', 'Nevyhovuje', 'Blokuje vyskladnění'],
		] as const
		const cardWidth = (width - 64 * 2 - 32 * 2) / 3
		for (const [index, [color, word, detail]] of states.entries()) {
			const x = 64 + index * (cardWidth + 32)
			context.fillStyle = '#ffffff'
			rounded(context, x, 130, cardWidth, height - 200, 18)
			context.fillStyle = color
			context.beginPath()
			context.arc(x + cardWidth / 2, 260, 64, 0, Math.PI * 2)
			context.fill()
			context.fillStyle = '#0f172a'
			context.font = '600 28px system-ui, sans-serif'
			context.fillText(word, x + 40, 400)
			context.fillStyle = '#64748b'
			context.font = '20px system-ui, sans-serif'
			context.fillText(detail, x + 40, 440)
			context.fillStyle = color
			rounded(context, x + 40, 480, cardWidth - 80, 10, 5)
		}
	}
}

interface ImageSeed {
	kind: 'image'
	label: string
	shot: Shot
	/** Index into Údržba's questions (0 = its first open question for Jakub), absent = the whole topic. */
	question?: number
	key?: string
	by: string
	ago: number
	hidden?: { ago: number; replacedBy?: string }
}

interface PageSeed {
	kind: 'page'
	label: string
	/** `storybook:<story id>` = a story of this Storybook itself (a live, clickable page). */
	url: string
	embeddable: boolean
	question?: number
	by: string
	ago: number
	hidden?: { ago: number }
}

const SEEDS: readonly (ImageSeed | PageSeed)[] = [
	{
		kind: 'page',
		label: 'Storybook: Button states',
		url: 'storybook:primitives-button--states',
		embeddable: true,
		by: 'P6 agent',
		ago: 25 * MIN,
	},
	{
		kind: 'image',
		label: 'Varianta B: posunutý warning',
		shot: { width: 1280, height: 760, draw: semaforCard('#f97316', 'P6 semafor · varianta B') },
		question: 0,
		by: 'P6 agent',
		ago: 40 * MIN,
	},
	{
		kind: 'image',
		label: 'Varianta A: nová žlutá jen pro semafor',
		shot: { width: 1280, height: 760, draw: semaforCard('#eab308', 'P6 semafor · varianta A') },
		question: 0,
		by: 'P6 agent',
		ago: 41 * MIN,
	},
	{
		kind: 'page',
		label: 'Storybook: Button tones',
		url: 'storybook:primitives-button--tones',
		embeddable: true,
		question: 0,
		by: 'P6 agent',
		ago: 42 * MIN,
	},
	{
		kind: 'image',
		label: 'Přehled strojů po callu 4. 12.',
		shot: { width: 1440, height: 900, draw: machineTable('#f59e0b', 'Stroje') },
		by: 'lead agent',
		ago: 2 * HOUR,
	},
	{
		kind: 'image',
		label: 'Kontrola na stavbě (telefon)',
		shot: { width: 750, height: 1500, draw: phoneRecord },
		by: 'lead agent',
		ago: 3 * HOUR,
	},
	{
		kind: 'image',
		label: 'Přihlášení po úpravě hesla',
		shot: { width: 1280, height: 800, draw: loginScreen },
		key: 'login',
		by: 'dispatcher',
		ago: 5 * HOUR,
	},
	{
		kind: 'page',
		label: 'Dev server: přehled strojů',
		url: 'http://localhost:6999/',
		embeddable: true,
		by: 'lead agent',
		ago: 6 * HOUR,
	},
	{
		kind: 'page',
		label: 'Vercel náhled P6',
		url: 'https://crane-rental-git-p6.vercel.app/stroje',
		embeddable: false,
		by: 'P6 agent',
		ago: DAY,
	},
	{
		kind: 'image',
		label: 'Přihlášení (první verze)',
		shot: { width: 1280, height: 800, draw: loginScreen },
		key: 'login',
		by: 'dispatcher',
		ago: 2 * DAY,
		hidden: { ago: 5 * HOUR, replacedBy: 'Přihlášení po úpravě hesla' },
	},
	{
		kind: 'image',
		label: 'Starý přehled strojů',
		shot: { width: 1440, height: 900, draw: machineTable('#eab308', 'Stroje (staré)') },
		by: 'lead agent',
		ago: 3 * DAY,
		hidden: { ago: 2 * DAY },
	},
]

/** Údržba's visuals, newest first (the daemon's order); `question` indexes resolve against its question ids. */
export function topicVisualFixtures(topicId: number, questionIds: readonly number[], now: number): TopicVisual[] {
	const iso = (ago: number) => new Date(now - ago).toISOString()
	const id = (at: number) => topicId * 1000 + SEEDS.length - at
	const byLabel = new Map(SEEDS.map((seed, at) => [seed.label, id(at)]))
	const origin = typeof location === 'undefined' ? 'http://localhost:6006' : location.origin
	const pageUrl = (url: string) =>
		url.startsWith('storybook:') ? `${origin}/iframe.html?id=${url.slice('storybook:'.length)}&viewMode=story` : url
	return SEEDS.map((seed, at): TopicVisual => {
		const image: TopicVisualImage | null =
			seed.kind === 'image'
				? {
						type: 'png',
						width: seed.shot.width,
						height: seed.shot.height,
						bytes: 0,
						sha256: (at + 1).toString(16).padStart(2, '0').repeat(32),
					}
				: null
		const questionId = seed.question === undefined ? null : (questionIds[seed.question] ?? null)
		return {
			id: id(at),
			topicId,
			questionId,
			kind: seed.kind,
			label: seed.label,
			url: seed.kind === 'page' ? pageUrl(seed.url) : null,
			image,
			key: seed.kind === 'image' ? (seed.key ?? '') : '',
			hiddenAt: seed.hidden ? iso(seed.hidden.ago) : null,
			replacedBy:
				seed.hidden && 'replacedBy' in seed.hidden && seed.hidden.replacedBy
					? (byLabel.get(seed.hidden.replacedBy) ?? null)
					: null,
			embeddable: seed.kind === 'page' ? seed.embeddable : false,
			by: seed.by,
			createdAt: iso(seed.ago),
		}
	})
}

const drawn = new Map<number, Promise<Uint8Array>>()

/** The PNG bytes of a fixture image (drawn once per visual id). */
export function topicVisualFixtureBytes(visual: TopicVisual): Promise<Uint8Array> {
	const known = drawn.get(visual.id)
	if (known) return known
	const seed = SEEDS.find(item => item.label === visual.label)
	const promise = (async () => {
		if (!seed || seed.kind !== 'image') throw new Error('Not an image')
		const canvas = new OffscreenCanvas(seed.shot.width, seed.shot.height)
		const context = canvas.getContext('2d')
		if (!context) throw new Error('No canvas')
		seed.shot.draw(context, seed.shot.width, seed.shot.height)
		const blob = await canvas.convertToBlob({ type: 'image/png' })
		return new Uint8Array(await blob.arrayBuffer())
	})()
	drawn.set(visual.id, promise)
	promise.catch(() => drawn.delete(visual.id))
	return promise
}
