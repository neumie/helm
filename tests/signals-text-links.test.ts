// URLs written in an agent ask's or answer's text (`src/signals/text-links.ts`): which parts become
// links, that what is shown as a link is exactly what opens, and how Helm Remote renders them.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import signalTextModule from '../app/src/renderer/remote/SignalText.tsx'
import {
	SIGNAL_TEXT_LINKS_MAX,
	type SignalTextPart,
	signalTextLinks,
	signalTextParts,
} from '../src/signals/text-links.js'

const { SignalText } = signalTextModule
const appRequire = createRequire(new URL('../app/package.json', import.meta.url))
const { createElement } = appRequire('react') as typeof import('react')
const { renderToStaticMarkup } = appRequire('react-dom/server') as typeof import('react-dom/server')

const link = (url: string): SignalTextPart => ({ text: url, url })
const plain = (text: string): SignalTextPart => ({ text })

test('a URL in prose becomes one link; the text around it stays plain and joins back to the input', () => {
	const text = 'PR je tady https://github.com/neumie/helm/pull/612, CI zelené.'
	const parts = signalTextParts(text)
	assert.deepEqual(parts, [
		plain('PR je tady '),
		link('https://github.com/neumie/helm/pull/612'),
		plain(', CI zelené.'),
	])
	assert.equal(parts.map(part => part.text).join(''), text)
})

test('trailing sentence punctuation and quotes are not part of the URL', () => {
	for (const tail of ['.', ',', ';', ':', '!', '?', "'", '...', '?!', '.)', '**', '_', '~']) {
		const url = 'http://neubook.tail850d85.ts.net:6006/?path=/story/views-helm-remote-signals--default'
		assert.deepEqual(signalTextParts(`Viz ${url}${tail}`), [plain('Viz '), link(url), plain(tail)], tail)
	}
	// Inner punctuation stays: queries, fragments, ports, dots in paths.
	const inner = 'https://a.com:8443/x.y/z?q=1&r=a.b#frag:2'
	assert.deepEqual(signalTextParts(inner), [link(inner)])
})

test('Markdown emphasis around a URL is not part of it; an underscore after a word still blocks it', () => {
	assert.deepEqual(signalTextParts('Viz _https://a.com/x_ a __https://b.com/y__'), [
		plain('Viz _'),
		link('https://a.com/x'),
		plain('_ a __'),
		link('https://b.com/y'),
		plain('__'),
	])
	assert.deepEqual(signalTextLinks('foo_https://a.com/x 1_https://a.com/y'), [])
})

test('trimming stays linear on a long run of closing brackets', () => {
	const text = `https://a.com/${')'.repeat(3986)}`
	const started = performance.now()
	assert.deepEqual(signalTextLinks(text), ['https://a.com/'])
	assert.ok(performance.now() - started < 50, 'took too long')
})

test('closing brackets the URL did not open are trimmed, balanced ones kept', () => {
	assert.deepEqual(signalTextParts('(viz https://clientcare.contember.com/tasks/1234)'), [
		plain('(viz '),
		link('https://clientcare.contember.com/tasks/1234'),
		plain(')'),
	])
	assert.deepEqual(signalTextParts('https://en.wikipedia.org/wiki/Foo_(bar) a'), [
		link('https://en.wikipedia.org/wiki/Foo_(bar)'),
		plain(' a'),
	])
	assert.deepEqual(signalTextParts('(https://en.wikipedia.org/wiki/Foo_(bar)).'), [
		plain('('),
		link('https://en.wikipedia.org/wiki/Foo_(bar)'),
		plain(').'),
	])
	assert.deepEqual(signalTextParts('[PR](https://github.com/neumie/helm/pull/1) a [x]'), [
		plain('[PR]('),
		link('https://github.com/neumie/helm/pull/1'),
		plain(') a [x]'),
	])
	assert.deepEqual(signalTextParts('{https://a.com/x}'), [plain('{'), link('https://a.com/x'), plain('}')])
})

test('angle brackets, backticks and typographic quotes end a URL', () => {
	assert.deepEqual(signalTextParts('<https://a.com/x>'), [plain('<'), link('https://a.com/x'), plain('>')])
	assert.deepEqual(signalTextParts('`https://a.com/x`'), [plain('`'), link('https://a.com/x'), plain('`')])
	assert.deepEqual(signalTextParts('„https://a.cz/cesta“'), [plain('„'), link('https://a.cz/cesta'), plain('“')])
	assert.deepEqual(signalTextParts('«https://a.fr/x»'), [plain('«'), link('https://a.fr/x'), plain('»')])
	assert.deepEqual(signalTextParts('"https://a.com/x"'), [plain('"'), link('https://a.com/x'), plain('"')])
})

test('several URLs, across lines, each become a link; repeats too', () => {
	const text = 'A https://a.com/1\nB http://b.com:3000/2\n\nA again https://a.com/1'
	assert.deepEqual(signalTextLinks(text), ['https://a.com/1', 'http://b.com:3000/2', 'https://a.com/1'])
	assert.equal(
		signalTextParts(text)
			.map(part => part.text)
			.join(''),
		text,
	)
})

test('only literal http(s) URLs at a word start are links; nothing is guessed or repaired', () => {
	for (const text of [
		'neubook.tail850d85.ts.net:6006/path',
		'www.example.com',
		'example.com/x',
		'ftp://example.com/x',
		'javascript:alert(1)',
		'mailto:a@b.cz',
		'message://%3Cabc%40x%3E',
		'file:///etc/passwd',
		'xhttps://a.com/x',
		'ahttp://a.com/x',
		'https://',
		'https:// a.com',
		'http:/a.com',
		'http:a.com',
	])
		assert.deepEqual(signalTextLinks(text), [], text)
	assert.deepEqual(signalTextLinks('HTTPS://A.COM/x'), ['HTTPS://A.COM/x'])
})

test('URLs the link rule refuses stay text as a whole, never a prefix of what is shown', () => {
	for (const bad of [
		'https://user:pass@example.com/',
		'https://user@example.com/',
		'https://evil.com\\.github.com/',
		'https://example.com/\u202eexe',
		'https://example.com/a\u200fb',
		'https://exa\u0007mple.com/',
		`https://example.com/${'a'.repeat(2048)}`,
	]) {
		const text = `Open ${bad} now`
		assert.deepEqual(signalTextParts(text), [plain(text)], JSON.stringify(bad))
	}
})

test('a URL the store clipped (ending in …) is not a link: its tail is missing', () => {
	assert.deepEqual(signalTextLinks('dlouhé https://github.com/neumie/helm/blob/main/src/sig…'), [])
	// Cut right after punctuation inside the URL: still clipped, never linked short.
	for (const text of ['https://a.com/docs/v1.…', 'https://a.com/a,…', 'https://en.wikipedia.org/wiki/Foo_(bar)_…'])
		assert.deepEqual(signalTextLinks(text), [], text)
	// The ellipsis after a whole URL with a space is just prose.
	assert.deepEqual(signalTextLinks('viz https://a.com/x …'), ['https://a.com/x'])
})

test('links stop at SIGNAL_TEXT_LINKS_MAX; the rest stays plain', () => {
	const urls = Array.from({ length: SIGNAL_TEXT_LINKS_MAX + 5 }, (_, i) => `https://a.com/${i}`)
	const text = urls.join(' ')
	assert.equal(signalTextLinks(text).length, SIGNAL_TEXT_LINKS_MAX)
	assert.equal(
		signalTextParts(text)
			.map(part => part.text)
			.join(''),
		text,
	)
})

test('empty and link-free text', () => {
	assert.deepEqual(signalTextParts(''), [])
	assert.deepEqual(signalTextParts('Ano, mergni to.'), [plain('Ano, mergni to.')])
})

test('Remote renders each link as a new-tab anchor whose text is its href, and escapes everything else', () => {
	const html = renderToStaticMarkup(
		createElement(SignalText, {
			text: 'PR <b>https://github.com/neumie/helm/pull/612</b>. Viz "https://a.com/x?a=1&b=2" a javascript:alert(1)',
		}),
	)
	assert.equal(
		html,
		'PR &lt;b&gt;' +
			'<a class="remote-signal-text-link" href="https://github.com/neumie/helm/pull/612" target="_blank" rel="noopener noreferrer">https://github.com/neumie/helm/pull/612</a>' +
			'&lt;/b&gt;. Viz &quot;' +
			'<a class="remote-signal-text-link" href="https://a.com/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://a.com/x?a=1&amp;b=2</a>' +
			'&quot; a javascript:alert(1)',
	)
	assert.equal(renderToStaticMarkup(createElement(SignalText, { text: 'nic' })), 'nic')
})
