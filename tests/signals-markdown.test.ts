// An agent ask's or answer's text in Signals (app/src/renderer/signals/signal-markdown.ts; design §3.25):
// the body renders as the same safe Markdown as topic text on the desktop panel and in Helm Remote,
// raw HTML stays literal text, and only URLs main agrees to open (`signalTextLinks`) become links.
// Titles and row previews are plain words.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import signalTextModule from '../app/src/renderer/remote/SignalText.tsx'
import modelModule from '../app/src/renderer/remote/signals-controller.ts'
import signalsModelModule from '../app/src/renderer/signals/model.ts'
import signalMarkdownModule from '../app/src/renderer/signals/signal-markdown.ts'
import { signalTextLinks } from '../src/signals/text-links.js'

type SignalMarkdownModule = typeof import('../app/src/renderer/signals/signal-markdown.ts')
type SignalsModelModule = typeof import('../app/src/renderer/signals/model.ts')
type ControllerModule = typeof import('../app/src/renderer/remote/signals-controller.ts')
type SignalThread = import('../app/src/shared-helm.ts').SignalThread
type RemoteSignalThread = import('../src/remote/signals-protocol.ts').RemoteSignalThread

const { signalMarkdown, signalPlainText, signalPlainParts, signalBodyPreview } =
	signalMarkdownModule as unknown as SignalMarkdownModule
const { signalRowView, signalHeadline } = signalsModelModule as unknown as SignalsModelModule
const { signalPreview, signalTitleLine } = modelModule as unknown as ControllerModule
const { SignalText } = signalTextModule
const appRequire = createRequire(new URL('../app/package.json', import.meta.url))
const { createElement } = appRequire('react') as typeof import('react')
const { renderToStaticMarkup } = appRequire('react-dom/server') as typeof import('react-dom/server')

const html = (node: unknown) => renderToStaticMarkup(createElement('div', null, node as never))

interface Element {
	type: unknown
	props: Record<string, unknown>
}

/** Every anchor element in a rendered tree. */
function anchors(node: unknown): Element[] {
	const found: Element[] = []
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk)
		else if (value && typeof value === 'object' && 'props' in value) {
			const element = value as Element
			if (element.type === 'a') found.push(element)
			walk(element.props.children)
		}
	}
	walk(node)
	return found
}

/** Ask #77 of topic jvs-servisy-pred-2-11 (Signals #587), as the agent wrote it. */
const SERVICE_ASK_BODY = [
	'**Servisy před 2. 11.: jak je uzavřít?**',
	'',
	'16 otevřených servisů. Náhled je hotový, nic se nezapsalo.',
	'',
	'**Návrh:**',
	'',
	'| | Servisy | Co udělat |',
	'|---|---|---|',
	'| a | 7 naplánovaných | **Nerealizováno** |',
	'| b | 5× Neopraveno | doplnit stav **plně provozní** |',
	'',
	'- první krok',
	'- druhý krok',
].join('\n')

test('a signal body renders as Markdown: bold, lists and a table, on both surfaces', () => {
	for (const links of ['anchor', { open: () => {} }] as const) {
		const out = html(signalMarkdown(SERVICE_ASK_BODY, 'topics-md', links))
		assert.ok(out.includes('<strong>Servisy před 2. 11.: jak je uzavřít?</strong>'), out)
		assert.ok(out.includes('<div class="topics-md-table"><table>'), out)
		assert.ok(out.includes('<th>Co udělat</th>'), out)
		assert.ok(out.includes('<td><strong>Nerealizováno</strong></td>'), out)
		assert.ok(out.includes('<ul><li>první krok</li><li>druhý krok</li></ul>'), out)
		assert.doesNotMatch(out, /\*\*|\|---/, 'no raw Markdown syntax left')
	}
	assert.equal(signalMarkdown('  \n ', 'topics-md', 'anchor'), null)
})

test('raw HTML in a signal stays literal text; images, scripts and handlers never render', () => {
	const hostile = [
		'<script>alert(1)</script> <img src=x onerror=alert(1)>',
		'',
		'<a href="javascript:alert(1)">x</a> <iframe src="https://evil.example"></iframe>',
		'',
		'![tracker](https://tracker.example/p.png)',
	].join('\n')
	for (const links of ['anchor', { open: () => {} }] as const) {
		const out = html(signalMarkdown(hostile, 'remote-topic-md', links))
		assert.doesNotMatch(out, /<(script|img|iframe|a )/, out)
		assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), out)
		assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), out)
		assert.ok(out.includes('tracker'), 'an image shows its alt text only')
	}
})

test('only URLs main opens are links, each exactly as written, its address as the tooltip', () => {
	const text = [
		'PR: [#612](https://github.com/neumie/helm/pull/612), Storybook https://neubook.example:6006.',
		'Host bez lomítka https://example.com a <https://a.example/x>.',
		'[js](javascript:alert(1)) [cred](https://user:pw@evil.example) [mail](mailto:a@b.cz) www.example.com',
		'[relative](/api/x) [spoof](https://evil.example\\.github.com/)',
	].join('\n\n')
	const node = signalMarkdown(text, 'topics-md', 'anchor')
	const hrefs = anchors(node).map(anchor => anchor.props.href)
	assert.deepEqual(hrefs, [
		'https://github.com/neumie/helm/pull/612',
		'https://neubook.example:6006',
		'https://example.com',
		'https://a.example/x',
	])
	const openable = new Set(signalTextLinks(text))
	for (const anchor of anchors(node)) {
		assert.ok(openable.has(anchor.props.href as string), `${anchor.props.href} is a link main opens`)
		assert.equal(anchor.props.title, anchor.props.href, 'a label never hides the address')
		assert.equal(anchor.props.target, '_blank')
		assert.equal(anchor.props.rel, 'noopener noreferrer')
	}
	const out = html(node)
	for (const literal of ['js', 'cred', 'mail', 'www.example.com', 'relative', 'spoof'])
		assert.ok(out.includes(literal), literal)
})

test('a link whose label could read as another address stays text; a plain label links', () => {
	const text = [
		'[https://github.com/ok](<https://evil.example/x>) [github.com/ok](https://evil.example/y)',
		'[www.github.com](https://evil.example/z) [github.com](https://evil.example/w) [ok][r]',
		'[https://github.com/ok][r]',
		'[r]: https://evil.example/v',
		'[AGENTS.md](https://a.example/2) [github\u2024com](https://a.example/3) [git\u200Bhub.com](https://a.example/4)',
		'[ｇｉｔｈｕｂ．ｃｏｍ](https://a.example/5) [x@y](https://a.example/6) [PR #640](https://github.com/neumie/helm/pull/640)',
		'[https://a.example/1](<https://a.example/1>)',
	].join('\n\n')
	const hrefs = anchors(signalMarkdown(text, 'topics-md', 'anchor')).map(anchor => anchor.props.href)
	assert.deepEqual(hrefs, ['https://evil.example/v', 'https://github.com/neumie/helm/pull/640', 'https://a.example/1'])
})

test('on the desktop a link is handed to main and never followed, dragged or opened in a window', () => {
	const opened: string[] = []
	const text = 'Viz [PR](https://github.com/neumie/helm/pull/612) a **https://example.com/a_b**.'
	const node = signalMarkdown(text, 'topics-md', { open: url => opened.push(url) })
	const links = anchors(node)
	assert.equal(links.length, 2)
	for (const anchor of links) {
		assert.equal(anchor.props.target, undefined)
		assert.equal(anchor.props.draggable, false)
		let prevented = 0
		;(anchor.props.onClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
		;(anchor.props.onAuxClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
		assert.equal(prevented, 2)
	}
	assert.deepEqual(opened, ['https://github.com/neumie/helm/pull/612', 'https://example.com/a_b'])
	assert.deepEqual(opened, signalTextLinks(text))
})

test('a title and a row preview are plain words, URLs in the title still openable', () => {
	assert.equal(signalPlainText('**Servisy před 2. 11.: jak je uzavřít?**'), 'Servisy před 2. 11.: jak je uzavřít?')
	assert.deepEqual(signalPlainParts('**Hotovo:** viz https://a.example/x_y'), [
		{ text: 'Hotovo: viz ' },
		{ text: 'https://a.example/x_y', url: 'https://a.example/x_y' },
	])
	// A labelled link's URL is not in the plain words: the label stays text.
	assert.deepEqual(signalPlainParts('[PR](https://a.example/1) hotové'), [{ text: 'PR hotové' }])
	assert.equal(
		renderToStaticMarkup(createElement(SignalText, { text: '**Viz** https://a.example/x', plain: true })),
		'Viz <a class="remote-signal-text-link" href="https://a.example/x" target="_blank" rel="noopener noreferrer">https://a.example/x</a>',
	)
	// The preview skips a first line repeating the title, a table's delimiter row, and reads cells.
	assert.equal(
		signalBodyPreview(SERVICE_ASK_BODY, '**Servisy před 2. 11.: jak je uzavřít?**'),
		'16 otevřených servisů. Náhled je hotový, nic se nezapsalo.',
	)
	assert.equal(signalBodyPreview('| a | **b** |\n|---|---|\n| c | d |', 'T'), 'a · b')
	assert.equal(signalBodyPreview('**T**', 'T'), '')
	assert.equal(signalBodyPreview('| a \\| b | c |', 'T'), 'a | b · c')
	// A hostile first line costs a bounded slice, not the whole line.
	const started = performance.now()
	signalBodyPreview(`|${' '.repeat(3998)}x`, 'T')
	assert.ok(performance.now() - started < 50)
})

const NOW = Date.parse('2026-12-11T15:00:00.000Z')

function desktopThread(patch: Partial<SignalThread>): SignalThread {
	return {
		id: 587,
		threadKey: 'agent:ask-587',
		source: 'agent',
		kind: 'ask',
		reasons: ['ask'],
		ref: 'jvs',
		fullRef: 'jvs · Okena terminal',
		title: '**Servisy před 2. 11.: jak je uzavřít?**',
		head: '**Servisy před 2. 11.: jak je uzavřít?**',
		actor: 'jvs',
		url: null,
		repo: null,
		number: null,
		branch: null,
		state: 'new',
		owner: 'jakub',
		managedBy: null,
		note: null,
		noteAt: null,
		snoozedUntil: null,
		routedAgent: null,
		routedHow: null,
		routedAt: null,
		lastActivityAt: new Date(NOW - 60_000).toISOString(),
		activityKey: 'a',
		active: true,
		closedReason: null,
		body: SERVICE_ASK_BODY,
		links: [],
		askTerminal: null,
		reply: null,
		replyAt: null,
		createdAt: new Date(NOW - 60_000).toISOString(),
		updatedAt: new Date(NOW - 60_000).toISOString(),
		...patch,
	} as SignalThread
}

test('the desktop row shows an agent title as plain words and leaves other sources alone', () => {
	const view = signalRowView(desktopThread({}), null, NOW)
	assert.equal(view.what, 'Servisy před 2. 11.: jak je uzavřít?')
	assert.equal(view.detail, '16 otevřených servisů. Náhled je hotový, nic se nezapsalo.')
	const mail = desktopThread({ source: 'mail', kind: 'mail', head: 'Re: *urgent* faktura', body: null })
	assert.equal(signalHeadline(mail), 'Re: *urgent* faktura')
})

test('the Remote row shows an agent title and preview as plain words', () => {
	const remote = {
		source: 'agent',
		title: '**Servisy před 2. 11.: jak je uzavřít?**',
		head: '**Servisy před 2. 11.: jak je uzavřít?**',
		preview: '| a | 7 naplánovaných | **Nerealizováno** |',
		links: [],
	} as unknown as RemoteSignalThread
	assert.equal(signalTitleLine(remote), 'Servisy před 2. 11.: jak je uzavřít?')
	assert.equal(signalPreview(remote), 'a · 7 naplánovaných · Nerealizováno')
	const mail = { ...remote, source: 'mail', title: 'Re: *urgent*', head: 'Re: *urgent*' } as RemoteSignalThread
	assert.equal(signalTitleLine(mail), 'Re: *urgent*')
})
