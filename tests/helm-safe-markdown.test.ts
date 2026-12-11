// Bounded Markdown → explicit React elements (app/src/renderer/safe-markdown.ts), shared by Helm Remote
// and the agent dock's turn message (agent-dock/turn-markdown.ts; design §3.24 Turn). The element
// tree is walked directly: every node must be an allowlisted tag or plain text, never parser HTML.
import assert from 'node:assert/strict'
import test from 'node:test'
import fixturesModule from '../app/src/renderer/agent-dock/agent-dock-fixtures.ts'
import turnModule from '../app/src/renderer/agent-dock/turn-markdown.ts'
import safeModule from '../app/src/renderer/safe-markdown.ts'
import topicModule from '../app/src/renderer/topics/topic-markdown.ts'

type SafeModule = typeof import('../app/src/renderer/safe-markdown.ts')
type TopicModule = typeof import('../app/src/renderer/topics/topic-markdown.ts')
type TurnModule = typeof import('../app/src/renderer/agent-dock/turn-markdown.ts')
type FixturesModule = typeof import('../app/src/renderer/agent-dock/agent-dock-fixtures.ts')
const { MARKDOWN_TEXT_MAX, renderSafeMarkdown } = safeModule as unknown as SafeModule
const { turnMessage } = turnModule as unknown as TurnModule
const { TURN_MARKDOWN_TEXT } = fixturesModule as unknown as FixturesModule
const { topicMarkdown, topicPlainText, topicReferenceHref, topicReferenceLink } = topicModule as unknown as TopicModule

const ALLOWED = new Set([
	'div',
	'p',
	'h3',
	'h4',
	'h5',
	'h6',
	'strong',
	'em',
	'del',
	'br',
	'hr',
	'code',
	'pre',
	'blockquote',
	'ul',
	'ol',
	'li',
	'span',
	'a',
	'table',
	'thead',
	'tbody',
	'tr',
	'th',
	'td',
])
const FRAGMENT = Symbol.for('react.fragment')

interface Element {
	type: unknown
	props: Record<string, unknown>
}

/** Serializes the element tree as tag soup, failing on anything that is not an allowlisted element or text. */
function html(node: unknown): string {
	if (node === null || node === undefined || typeof node === 'boolean') return ''
	if (typeof node === 'string' || typeof node === 'number')
		return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
	if (Array.isArray(node)) return node.map(html).join('')
	const element = node as Element
	assert.equal(typeof element, 'object')
	if (element.type === FRAGMENT) return html(element.props.children)
	assert.equal(typeof element.type, 'string', 'only host elements, no components')
	const tag = element.type as string
	assert.ok(ALLOWED.has(tag), `unexpected <${tag}>`)
	assert.ok(!('dangerouslySetInnerHTML' in element.props), 'no raw HTML')
	const attributes = Object.entries(element.props)
		.filter(([name]) => name !== 'children')
		.map(([name, value]) => (typeof value === 'function' ? ` ${name}={fn}` : ` ${name}="${String(value)}"`))
		.join('')
	return `<${tag}${attributes}>${html(element.props.children)}</${tag}>`
}

/** The text a reader sees (all tags dropped). */
const textOf = (node: unknown) =>
	html(node)
		.replace(/<[^>]*>/g, '')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')

test('turn message: paragraphs, bold, inline code, nested lists map to explicit elements', () => {
	const out = html(
		turnMessage('**Lead:** one `x`\n\n**1. Step**\n- item a:\n  - sub `@`\n  - sub2\n- item b\n\n1. first'),
	)
	assert.equal(
		out,
		'<div className="agent-dock-md">' +
			'<p><strong>Lead:</strong> one <code>x</code></p>' +
			'<p><strong>1. Step</strong></p>' +
			'<ul><li>item a:<ul><li>sub <code>@</code></li><li>sub2</li></ul></li><li>item b</li></ul>' +
			'<ol start="1"><li>first</li></ol>' +
			'</div>',
	)
})

test('the real turn: bold leads, two-level lists, every code span in <code>, cut text kept', () => {
	const out = html(turnMessage(TURN_MARKDOWN_TEXT))
	assert.ok(out.startsWith('<div className="agent-dock-md"><p><strong>Původní problém:</strong> jeden klient'))
	assert.equal(out.match(/<ul>/g)?.length, 4, 'two top-level lists, two nested')
	assert.match(out, /<li>Nová fce <code>isValidEmailAddress<\/code> v <code>lib\/src\/utils\/email\.ts<\/code>/)
	assert.match(out, /<ul><li>adresa má jen jedno <code>@<\/code><\/li>/)
	assert.match(out, /<code>, ; : &lt; &gt; \( \) \[ \] \\ "<\/code>/)
	assert.ok(textOf(turnMessage(TURN_MARKDOWN_TEXT)).endsWith('Kampaň mohla odejít, admin'))
	assert.doesNotMatch(textOf(turnMessage(TURN_MARKDOWN_TEXT)), /\*\*|`/)
})

test('no HTML passes through: tags stay literal text, never elements', () => {
	const source =
		'<script>alert(1)</script>\n\nHi <b>there</b> <img src=x onerror=alert(1)>\n\n<div onclick="x">block</div>'
	for (const node of [turnMessage(source), renderSafeMarkdown(source, remoteProfile)]) {
		const out = html(node)
		assert.doesNotMatch(out, /<(script|b|img|div onclick)[\s>]/, 'literal tags are text, escaped here')
		const text = textOf(node)
		for (const literal of ['<script>alert(1)</script>', '<b>there</b>', '<img src=x onerror=alert(1)>']) {
			assert.ok(text.includes(literal), literal)
		}
	}
})

const remoteProfile = {
	className: 'remote-markdown',
	plainClassName: 'remote-markdown remote-plain',
	links: 'anchor',
	imageNoteClassName: 'remote-image-note',
	tableClassName: 'remote-table',
} as const

test('dock: images are their alt text, tables their source; Remote keeps anchors, notes and tables', () => {
	const source = '![shot](https://x/y.png)\n\n| a | b |\n|---|---|\n| 1 | 2 |'
	const dock = html(turnMessage(source))
	assert.doesNotMatch(dock, /<img|<table/)
	assert.match(dock, /<p>shot<\/p><pre>\| a \| b \|\n\|---\|---\|\n\| 1 \| 2 \|<\/pre>/)
	const remote = html(renderSafeMarkdown(source, remoteProfile))
	assert.match(remote, /<span className="remote-image-note">Image: shot<\/span>/)
	assert.match(remote, /<div className="remote-table"><table>/)
})

const LINKS =
	'Hotovo, na stejném odkazu: https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy. [docs](https://example.com/a) <http://example.org/b>\n\n' +
	'[js](javascript:alert(1)) [file](file:///etc/passwd) <mailto:a@b.cz> [data](data:text/html,x) [creds](https://u:p@example.com/)'

test('dock: http(s) links (bare, Markdown, autolink) are anchors that open through the bridge, never navigate', () => {
	const opened: string[] = []
	const node = turnMessage(LINKS, href => opened.push(href))
	assert.equal(
		html(node),
		'<div className="agent-dock-md">' +
			'<p>Hotovo, na stejném odkazu: ' +
			'<a href="https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy" draggable="false" onClick={fn} onAuxClick={fn}>https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy</a>. ' +
			'<a href="https://example.com/a" draggable="false" onClick={fn} onAuxClick={fn}>docs</a> ' +
			'<a href="http://example.org/b" draggable="false" onClick={fn} onAuxClick={fn}>http://example.org/b</a></p>' +
			'<p>js file mailto:a@b.cz data creds</p>' +
			'</div>',
	)
	// Activation (a click, or Enter on the focused anchor, which clicks it) prevents the navigation.
	const anchors: Element[] = []
	const collect = (value: unknown): void => {
		if (Array.isArray(value)) for (const child of value) collect(child)
		else if (value && typeof value === 'object' && 'props' in value) {
			const element = value as Element
			if (element.type === 'a') anchors.push(element)
			collect(element.props.children)
		}
	}
	collect(node)
	let prevented = 0
	const event = { preventDefault: () => prevented++ }
	for (const anchor of anchors) {
		;(anchor.props.onClick as (event: unknown) => void)(event)
		;(anchor.props.onAuxClick as (event: unknown) => void)(event)
	}
	assert.deepEqual(opened, [
		'https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy',
		'https://example.com/a',
		'http://example.org/b',
	])
	assert.equal(prevented, 6)
})

test('Remote: links stay new-tab anchors with the same scheme allowlist, no click handler', () => {
	assert.equal(
		html(renderSafeMarkdown(LINKS, remoteProfile)),
		'<div className="remote-markdown">' +
			'<p>Hotovo, na stejném odkazu: ' +
			'<a href="https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy" target="_blank" rel="noopener noreferrer">https://claude.ai/artifact/MC5AvBgNCPmVLe7UrHeQmy</a>. ' +
			'<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">docs</a> ' +
			'<a href="http://example.org/b" target="_blank" rel="noopener noreferrer">http://example.org/b</a></p>' +
			'<p>js file mailto:a@b.cz data creds</p>' +
			'</div>',
	)
})

test('bounds: the dock keeps plainAgentText’s 2 KiB cut and control/bidi strip; the renderer its 8 KiB', () => {
	const long = `- ${'word '.repeat(1_000)}`
	const dock = textOf(turnMessage(long))
	assert.equal(dock.length, 2_048 - 2, 'the cut (2047 units + …) minus the list marker "- "')
	assert.ok(dock.endsWith('…'))
	assert.equal(textOf(turnMessage('safe\u202etext\u0007')), 'safetext')
	assert.equal(textOf(renderSafeMarkdown('a'.repeat(MARKDOWN_TEXT_MAX + 500), remoteProfile)).length, MARKDOWN_TEXT_MAX)
	assert.equal(turnMessage('   \n '), null)
	assert.equal(turnMessage(42), null)
})

// Topic text (design §3.31): the desktop topic page and Helm Remote render it through topicMarkdown.
const TOPIC_STATE = [
	'Návrh dispečera (9. 12.):',
	'',
	'**CO JE TÉMA:** práce na víc dní',
	'jinak Signals ask.',
	'',
	'ZDROJE:',
	'- ClientCare úkoly – návrh, když odhad ≥ 8 h',
	'- Mail (Tomáš/Abra) – tomas@abra.cz',
	'',
	'| Zdroj | Kdy |',
	'| --- | --- |',
	'| Slack | incident |',
	'',
	'Viz https://github.com/neumie/helm/pull/59 a `helm topic set`.',
].join('\n')

test('topic text: paragraphs, line breaks, lists, bold, code, tables and links as explicit elements', () => {
	const out = html(topicMarkdown(TOPIC_STATE, 'topics-md', 'anchor'))
	assert.ok(out.startsWith('<div className="topics-md"><p>Návrh dispečera (9. 12.):</p>'))
	// A single line break is a break (agents write lines, not paragraphs).
	assert.match(out, /<p><strong>CO JE TÉMA:<\/strong> práce na víc dní<br><\/br>jinak Signals ask\.<\/p>/)
	assert.match(out, /<ul><li>ClientCare úkoly – návrh, když odhad ≥ 8 h<\/li><li>Mail/)
	assert.match(out, /<a href="mailto:tomas@abra\.cz" target="_blank" rel="noopener noreferrer">tomas@abra\.cz<\/a>/)
	assert.match(out, /<div className="topics-md-table"><table><thead><tr><th>Zdroj<\/th><th>Kdy<\/th><\/tr><\/thead>/)
	assert.match(
		out,
		/<a href="https:\/\/github\.com\/neumie\/helm\/pull\/59" target="_blank" rel="noopener noreferrer">/,
	)
	assert.match(out, /<code>helm topic set<\/code>/)
	assert.equal(topicMarkdown('  \n ', 'topics-md', 'anchor'), null)
})

test('topic text: no HTML, no images, links only credential-free http(s) and plain mailto', () => {
	const hostile = [
		'<script>alert(1)</script> <img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a>',
		'',
		'[js](javascript:alert(1)) [data](data:text/html,x) [file](file:///etc/passwd) [obs](obsidian://open)',
		'[cred](https://user:pw@evil.example) [mail](mailto:a@b.cz?subject=x&body=y) [two](mailto:a@b.cz,c@d.cz)',
		'![tracker](https://tracker.example/p.png) <javascript:alert(1)> [ok](https://ok.example)',
	].join('\n')
	for (const links of ['anchor', { open: () => {} }] as const) {
		const node = topicMarkdown(hostile, 'remote-topic-md', links)
		const out = html(node)
		assert.doesNotMatch(out, /<(script|img|a href="(?!https:\/\/ok\.example\/))/, 'only the https link is an anchor')
		assert.equal(out.match(/<a /g)?.length, 1)
		const text = textOf(node)
		for (const literal of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'tracker', 'js', 'mail'])
			assert.ok(text.includes(literal), literal)
	}
	// Tiles show words only.
	assert.equal(topicPlainText('**Next:** dát `go` na [P1](https://x.cz)'), 'Next: dát go na P1')
	assert.equal(topicPlainText('<img src=x onerror=alert(1)> a'), '<img src=x onerror=alert(1)> a')
})

test('topic text on the desktop: activating a link hands it to main, the renderer never navigates', () => {
	const opened: string[] = []
	const node = topicMarkdown('see https://example.com/a and [mail](mailto:a@b.cz)', 'topics-md', {
		open: href => opened.push(href),
	})
	const anchors: Element[] = []
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk)
		else if (value && typeof value === 'object' && 'props' in value) {
			const element = value as Element
			if (element.type === 'a') anchors.push(element)
			walk(element.props.children)
		}
	}
	walk(node)
	assert.deepEqual(
		anchors.map(anchor => anchor.props.href),
		['https://example.com/a', 'mailto:a@b.cz'],
	)
	for (const anchor of anchors) {
		assert.equal(anchor.props.target, undefined)
		let prevented = 0
		;(anchor.props.onClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
		;(anchor.props.onAuxClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
		assert.equal(prevented, 2)
	}
	assert.deepEqual(opened, ['https://example.com/a', 'mailto:a@b.cz'])
})

// D33: a Storybook link pasted bare into a question is a link without any Markdown, trailing period left out.
test('topic text: a bare Storybook URL in a question is a link on both surfaces', () => {
	const url = 'https://neubook.tail850d85.ts.net:6131/?path=/story/proposals-d33-topic-references-desktop--section'
	const text = `Kde mají být podklady? Varianty: ${url}.`
	const remote = html(topicMarkdown(text, 'remote-topic-md', 'anchor'))
	assert.ok(remote.includes(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>.`), remote)
	const opened: string[] = []
	const desktop = topicMarkdown(text, 'topics-md', { open: href => opened.push(href) })
	const anchors: Element[] = []
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk)
		else if (value && typeof value === 'object' && 'props' in value) {
			const element = value as Element
			if (element.type === 'a') anchors.push(element)
			walk(element.props.children)
		}
	}
	walk(desktop)
	assert.equal(anchors.length, 1)
	;(anchors[0]?.props.onClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => {} })
	assert.deepEqual(opened, [url])
})

test('references: only credential-free absolute http(s) becomes a link, the rest stays text', () => {
	assert.equal(
		topicReferenceHref('https://storybook.example/?path=/story/a'),
		'https://storybook.example/?path=/story/a',
	)
	for (const bad of [
		'javascript:alert(1)',
		'data:text/html,x',
		'file:///etc/passwd',
		'https://user:pw@evil.example/',
		'/relative/path',
		'projects/jvs/spec.md',
		'mailto:a@b.cz',
	])
		assert.equal(topicReferenceHref(bad), null, bad)
	const remote = html(
		topicReferenceLink('https://example.com/a', 'anchor', 'Docs', { className: 'x', title: 'https://example.com/a' }),
	)
	assert.equal(
		remote,
		'<a className="x" title="https://example.com/a" href="https://example.com/a" target="_blank" rel="noopener noreferrer">Docs</a>',
	)
	assert.equal(
		html(topicReferenceLink('javascript:alert(1)', 'anchor', 'Docs', { className: 'x' })),
		'<span className="x">Docs</span>',
	)
	assert.equal(html(topicReferenceLink('https://example.com/a', 'text', 'Docs')), '<span>Docs</span>')
	const opened: string[] = []
	const desktop = topicReferenceLink('https://example.com/a', { open: href => opened.push(href) }, 'Docs') as Element
	assert.equal(desktop.type, 'a')
	assert.equal(desktop.props.target, undefined)
	assert.equal(desktop.props.draggable, false)
	let prevented = 0
	;(desktop.props.onClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
	;(desktop.props.onAuxClick as (event: { preventDefault(): void }) => void)({ preventDefault: () => prevented++ })
	assert.equal(prevented, 2)
	assert.deepEqual(opened, ['https://example.com/a'])
})
