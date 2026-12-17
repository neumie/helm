// Topic links (src/topics/topic-links.ts): helm://topic/<ref>[/q/<n>] built by the CLI, parsed by Electron main and
// the renderer; `Q205`, `JVS·16` and helm://topic/… found in terminal text (app/src/renderer/terminal-topic-links.ts);
// the Topics column resolving a link through the daemon's search (app/src/renderer/topics/topic-link.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import protocolModule from '../app/src/protocol.ts'
import terminalTopicLinksModule from '../app/src/renderer/terminal-topic-links.ts'
import topicLinkModule from '../app/src/renderer/topics/topic-link.ts'
import { findTopicLinkText, parseTopicLink, topicLink, topicLinkLabel } from '../src/topics/topic-links.js'

// The app is CommonJS under tsx: its runtime exports arrive on the default object.
const { parseHelmDestination, parseHelmTopicDestination } = protocolModule
const { cellText, dropForeignOscLink, terminalLinkKind, topicLinkProvider } = terminalTopicLinksModule
const { resolveTopicLink } = topicLinkModule

type FindResult = import('../app/src/shared-helm.ts').TopicFindResult
type FindHit = import('../app/src/shared-helm.ts').TopicFindHit

test('topicLink builds the topic and question links the CLI prints', () => {
	assert.equal(topicLink({ slug: 'jvs-dodatky-flow' }), 'helm://topic/jvs-dodatky-flow')
	assert.equal(topicLink('jvs-dodatky-flow', 205), 'helm://topic/jvs-dodatky-flow/q/205')
	assert.equal(topicLink('udrzba', null), 'helm://topic/udrzba')
	// Every link it builds parses back.
	assert.deepEqual(parseTopicLink(topicLink('jvs-dodatky-flow', 205)), { topic: 'jvs-dodatky-flow', question: 205 })
})

test('parseTopicLink: a slug or a readable id in any spelling, with or without a question', () => {
	assert.deepEqual(parseTopicLink('helm://topic/jvs-dodatky'), { topic: 'jvs-dodatky', question: null })
	assert.deepEqual(parseTopicLink('helm://topic/jvs-dodatky/'), { topic: 'jvs-dodatky', question: null })
	assert.deepEqual(parseTopicLink('helm://topic/jvs-dodatky/q/205'), { topic: 'jvs-dodatky', question: 205 })
	assert.deepEqual(parseTopicLink('helm://topic/jvs-dodatky/q/Q205/'), { topic: 'jvs-dodatky', question: 205 })
	assert.deepEqual(parseTopicLink('helm://topic/jvs-dodatky/Q/205'), { topic: 'jvs-dodatky', question: 205 })
	assert.deepEqual(parseTopicLink('helm://topic/JVS-16'), { topic: 'JVS-16', question: null })
	assert.deepEqual(parseTopicLink('helm://topic/JVS%C2%B716'), { topic: 'JVS·16', question: null })
	assert.deepEqual(parseTopicLink('helm://topic/JVS·16/q/7'), { topic: 'JVS·16', question: 7 })
})

test('parseTopicLink refuses anything that is not exactly a topic link', () => {
	for (const raw of [
		'',
		'helm://topic/',
		'helm://topic',
		'helm://topic/a/b',
		'helm://topic/a/q',
		'helm://topic/a/q/0',
		'helm://topic/a/q/abc',
		'helm://topic/a/q/1/x',
		'helm://topic/a?x=1',
		'helm://topic/a#q1',
		'helm://user@topic/a',
		'helm://topic:1/a',
		'helm://topic/a%2Fb',
		'helm://topic/..',
		'helm://topic/-a',
		'helm://topic/a%20b',
		'helm://topic/%E0%A4%A',
		'helm://item/abc',
		'vigil://topic/a',
		'https://topic/a',
		'helm://topic/a\nb',
		' helm://topic/a',
		`helm://topic/${'a'.repeat(121)}`,
	])
		assert.equal(parseTopicLink(raw), null, raw)
	assert.equal(parseTopicLink(42), null)
	assert.equal(parseTopicLink(null), null)
})

test('protocol: topic links are their own destination, never an Item one', () => {
	assert.deepEqual(parseHelmTopicDestination('helm://topic/udrzba/q/12'), { topic: 'udrzba', question: 12 })
	assert.equal(parseHelmDestination('helm://topic/udrzba/q/12'), null)
	assert.equal(parseHelmTopicDestination('helm://item/abc'), null)
})

const text = (line: string, known?: (code: string) => boolean) =>
	findTopicLinkText(line, known).map(match => [line.slice(match.start, match.end), match.target])

test('terminal text: Claude Code prints a Markdown helm:// link as `label (url)`; both parts are links', () => {
	assert.deepEqual(text('See Q205 (helm://topic/jvs-dodatky/q/205).'), [
		['Q205', { topic: null, question: 205 }],
		['helm://topic/jvs-dodatky/q/205', { topic: 'jvs-dodatky', question: 205 }],
	])
	assert.deepEqual(text('Nový flow dodatků (JVS·16), viz helm://topic/JVS%C2%B716!'), [
		['JVS·16', { topic: 'JVS·16', question: null }],
		['helm://topic/JVS%C2%B716', { topic: 'JVS·16', question: null }],
	])
})

test('terminal text: bare ids that are not topic links stay text', () => {
	// Quarters, one-digit numbers, other words around the id, lowercase.
	assert.deepEqual(text('Q4 2026, Q1, q205, Q205x, xQ205, Q205_1, /Q205, #Q205, Q205.5, Q205-2'), [])
	// `UTF-8` is no topic: a hyphen id counts only for a code Helm knows.
	assert.deepEqual(
		text('UTF-8, SHA-256, HELM-7', code => code === 'HELM'),
		[['HELM-7', { topic: 'HELM·7', question: null }]],
	)
	assert.deepEqual(text('HELM-7'), [])
	// One letter is too little for the hyphen form: `T` (a topic with no area) would make `T-800` a link.
	assert.deepEqual(
		text('T-800, T·3', code => code === 'T'),
		[['T·3', { topic: 'T·3', question: null }]],
	)
	// `·` is Helm's own separator: any code counts; never inside a longer token.
	assert.deepEqual(text('ABC·3 xABC·3 ABC·3·4'), [['ABC·3', { topic: 'ABC·3', question: null }]])
	// A broken URL is not a link (and its parts are not either).
	assert.deepEqual(text('helm://topic/a/b/c'), [])
})

test('terminal text: a range of questions links both ends; a crafted long URL is not read', () => {
	assert.deepEqual(text('Q205-Q207 a Q208–Q209'), [
		['Q205', { topic: null, question: 205 }],
		['Q207', { topic: null, question: 207 }],
		['Q208', { topic: null, question: 208 }],
		['Q209', { topic: null, question: 209 }],
	])
	assert.deepEqual(text('x-Q205'), [])
	const started = performance.now()
	assert.deepEqual(text(`helm://topic/${'.'.repeat(20_000)}x`), [])
	assert.ok(performance.now() - started < 100)
})

test('terminal text: links never overlap and come left to right', () => {
	const found = findTopicLinkText('helm://topic/jvs-16/q/205 Q205 JVS·16')
	assert.deepEqual(
		found.map(match => [match.start, match.end]),
		[
			[0, 25],
			[26, 30],
			[31, 37],
		],
	)
	assert.equal(topicLinkLabel(found[0]?.target ?? { topic: null, question: null }), 'Q205')
	assert.equal(topicLinkLabel({ topic: 'JVS·16', question: null }), 'JVS·16')
})

/** A fake xterm buffer line: one character per cell, `wide` characters take two cells. */
function line(chars: string, { wrapped = false, wide = '' }: { wrapped?: boolean; wide?: string } = {}) {
	const cells: Array<{ chars: string; width: number }> = []
	for (const char of chars) {
		if (wide.includes(char)) cells.push({ chars: char, width: 2 }, { chars: '', width: 0 })
		else cells.push({ chars: char, width: 1 })
	}
	return {
		isWrapped: wrapped,
		length: cells.length,
		getCell: (x: number) => {
			const cell = cells[x]
			return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : undefined
		},
	}
}

function provide(lines: ReturnType<typeof line>[], y: number, known?: (code: string) => boolean) {
	const opened: unknown[] = []
	const term = { buffer: { active: { getLine: (index: number) => lines[index] } } }
	const provider = topicLinkProvider(term as never, { open() {}, knownCode: known }, (_event, target) =>
		opened.push(target),
	)
	let links: Array<{ range: unknown; text: string; activate(event: unknown, text: string): void }> | undefined
	provider.provideLinks(y, result => {
		links = result as typeof links
	})
	return { links, opened }
}

test('terminal provider: link ranges are cells, also after a wide character', () => {
	const { links, opened } = provide([line('界 Q205 ok', { wide: '界' })], 1)
	assert.equal(links?.length, 1)
	assert.equal(links?.[0]?.text, 'Q205')
	// 界 takes cells 1–2, a space cell 3, Q205 cells 4–7.
	assert.deepEqual(links?.[0]?.range, { start: { x: 4, y: 1 }, end: { x: 7, y: 1 } })
	links?.[0]?.activate({}, 'Q205')
	assert.deepEqual(opened, [{ topic: null, question: 205 }])
	assert.equal(cellText([{ y: 1, line: line('a界', { wide: '界' }) as never }]).text, 'a界')
})

test('terminal provider: a link wrapped onto the next row is one link on both rows', () => {
	const rows = [line('see helm://topic/jvs-'), line('16/q/205 done', { wrapped: true })]
	for (const y of [1, 2]) {
		const { links } = provide(rows, y)
		assert.equal(links?.length, 1, `row ${y}`)
		assert.equal(links?.[0]?.text, 'helm://topic/jvs-16/q/205')
		assert.deepEqual(links?.[0]?.range, { start: { x: 5, y: 1 }, end: { x: 8, y: 2 } })
	}
	// A row with nothing gives no links.
	assert.equal(provide([line('nothing here')], 1).links, undefined)
})

test('OSC 8 links: helm://topic/… opens inside Helm, http(s) in the browser, nothing else at all', () => {
	assert.deepEqual(terminalLinkKind('helm://topic/udrzba/q/3'), { topic: { topic: 'udrzba', question: 3 } })
	assert.deepEqual(terminalLinkKind('https://example.com/x'), { web: 'https://example.com/x' })
	for (const uri of ['helm://item/abc', 'file:///etc/passwd', 'javascript:alert(1)', 'vscode://x', 'not a url'])
		assert.equal(terminalLinkKind(uri), null, uri)
	// Those are dropped before xterm makes them links (they would look clickable and hide a link in the same cells).
	assert.equal(dropForeignOscLink(';file:///Users/x/report.md'), true)
	assert.equal(dropForeignOscLink('id=1;vscode://file/x'), true)
	assert.equal(dropForeignOscLink(';helm://topic/udrzba'), false)
	assert.equal(dropForeignOscLink('id=2;https://example.com/'), false)
	// The closing `8;;` and anything malformed go to xterm as before.
	assert.equal(dropForeignOscLink(';'), false)
	assert.equal(dropForeignOscLink(''), false)
})

/** The daemon's search, as the column calls it. */
function finder(hits: Record<string, FindHit[]>, calls: string[] = []) {
	return async (query: string) => {
		calls.push(query)
		return { data: { query, hits: hits[query] ?? [] } satisfies FindResult }
	}
}

const question = (id: number) => ({ id, text: 'Které?', state: 'open' as const, for: 'jakub' as const })

test('a link resolves through the search: a topic by its id or slug exactly, a question by its number', async () => {
	const calls: string[] = []
	const find = finder(
		{
			JVS·16: [{ slug: 'jvs-dodatky', field: 'id', question: null }],
			Q205: [{ slug: 'jvs-dodatky', field: 'question-id', question: question(205) }],
			// Words that merely appear in a topic are no exact match.
			dodatky: [{ slug: 'jvs-dodatky', field: 'title', question: null }],
		},
		calls,
	)
	const listed = () => true
	assert.deepEqual(await resolveTopicLink(find, { topic: 'JVS·16', question: null }), {
		slug: 'jvs-dodatky',
		question: null,
	})
	// The question's number decides its topic (numbers are unique across topics), whatever topic the link names.
	assert.deepEqual(await resolveTopicLink(find, { topic: 'other-topic', question: 205 }), {
		slug: 'jvs-dodatky',
		question: 205,
	})
	assert.deepEqual(await resolveTopicLink(find, { topic: null, question: 205 }), {
		slug: 'jvs-dodatky',
		question: 205,
	})
	assert.deepEqual(await resolveTopicLink(find, { topic: 'dodatky', question: null }), {
		problem: 'Topic “dodatky” not found.',
	})
	assert.deepEqual(calls, ['JVS·16', 'Q205', 'Q205', 'dodatky'])
})

test('a topic link prefers the topic whose slug it names (the search also matches udrzba-2 to udrzba2)', async () => {
	const find = finder({
		'udrzba-2': [
			{ slug: 'udrzba2', field: 'id', question: null },
			{ slug: 'udrzba-2', field: 'id', question: null },
		],
	})
	assert.deepEqual(await resolveTopicLink(find, { topic: 'udrzba-2', question: null }), {
		slug: 'udrzba-2',
		question: null,
	})
})

test('a link that names nothing known says so plainly', async () => {
	const find = finder({ Q9: [{ slug: 'x', field: 'question-id', question: question(9) }] })
	assert.deepEqual(await resolveTopicLink(find, { topic: null, question: 404 }), {
		problem: 'Question Q404 not found.',
	})
	assert.deepEqual(await resolveTopicLink(find, { topic: 'nope', question: null }), {
		problem: 'Topic “nope” not found.',
	})
	// A topic the column has not polled yet still resolves: the page opens when the next poll lists it.
	assert.deepEqual(await resolveTopicLink(find, { topic: null, question: 9 }), { slug: 'x', question: 9 })
	const failing = async () => ({ error: 'Daemon unreachable' })
	assert.deepEqual(await resolveTopicLink(failing, { topic: null, question: 9 }), {
		problem: 'Could not open Q9: Daemon unreachable.',
	})
})
