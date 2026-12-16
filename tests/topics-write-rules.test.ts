// Jakub's own note / decision on a topic page (src/topics/write-rules.ts, §9 ruling 143): Helm refuses before the
// daemon would cut. These numbers must stay the store's TOPIC_LIMITS, and the line count the store's: for any text
// the field lets through, the stored text is never cut with "…"; for any it refuses on lines, the store would cut.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import { TOPIC_LIMITS } from '../src/topics/contract.js'
import {
	TOPIC_WRITE_LINES,
	TOPIC_WRITE_MAX,
	isTopicWriteKind,
	topicWriteLength,
	topicWriteLines,
	topicWriteRefusal,
} from '../src/topics/write-rules.js'

const T0 = new Date('2026-12-16T09:00:00.000Z')

test('the limits are the store limits', () => {
	assert.equal(TOPIC_WRITE_MAX, TOPIC_LIMITS.eventText)
	assert.equal(TOPIC_WRITE_MAX, TOPIC_LIMITS.decision)
	assert.equal(TOPIC_WRITE_LINES.note, TOPIC_LIMITS.eventLines)
	assert.equal(TOPIC_WRITE_LINES.decision, TOPIC_LIMITS.decisionLines)
})

test('lines: blank runs count once, leading and trailing blank lines not at all, CRLF and LS are breaks', () => {
	assert.equal(topicWriteLines(''), 0)
	assert.equal(topicWriteLines('a'), 1)
	assert.equal(topicWriteLines('\n\na\n\n\n\nb\n\n'), 3)
	assert.equal(topicWriteLines('a\r\nb\rc d e'), 5)
	assert.equal(topicWriteLines('a  \n   \nb'), 3)
	// The store drops bidi marks and controls before it counts: such a line is blank there.
	assert.equal(topicWriteLines('a\n\u200e\u2067\n\n\u0085\nb'), 3)
	assert.equal(topicWriteLines('a\n\t\nb'), 3)
})

test('refusal: nothing, characters, lines per kind', () => {
	assert.equal(topicWriteRefusal('', 'note'), '')
	assert.equal(topicWriteRefusal('\u200e\u0007', 'note'), '')
	// What the store bounds: spaces behind a leading mark count, trailing spaces and blank runs do not.
	assert.equal(topicWriteRefusal(`\u200e  ${'a'.repeat(999)}`, 'note'), 'At most 1000 characters.')
	assert.equal(topicWriteRefusal(`${'a'.repeat(500)}   \n\n\n\n${'b'.repeat(498)}`, 'note'), null)
	assert.equal(topicWriteLength('a  \r\n\r\n\r\nb\u200e'), 4)
	assert.equal(topicWriteRefusal('x'.repeat(1000), 'decision'), null)
	assert.equal(topicWriteRefusal('x'.repeat(1001), 'note'), 'At most 1000 characters.')
	const thirteen = Array.from({ length: 13 }, (_, i) => `- ${i}`).join('\n')
	assert.equal(topicWriteRefusal(thirteen, 'note'), null)
	assert.equal(topicWriteRefusal(thirteen, 'decision'), 'A decision keeps at most 12 lines.')
	assert.ok(isTopicWriteKind('note') && isTopicWriteKind('decision'))
	assert.ok(!isTopicWriteKind('answer') && !isTopicWriteKind(undefined))
})

/** Deterministic texts: blank runs, CRLF/CR/LS breaks, trailing spaces, tabs, controls, bidi-only lines, long lines. */
function* texts(): Generator<string> {
	let seed = 7
	const next = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31
		return seed % n
	}
	for (let i = 0; i < 400; i += 1) {
		const parts: string[] = []
		const count = 1 + next(30)
		for (let j = 0; j < count; j += 1) {
			const shape = next(11)
			parts.push(
				[
					'',
					'   ',
					`řádek ${j}  `,
					`řádek ${j}`,
					'\u200e\u2067',
					'\u0085',
					'\t\t',
					`\tod\u0007sazené ${j}`,
					'x'.repeat(180 + next(120)),
					'\u202e ',
					`řádek ${j}\u200f`,
				][shape] ?? '',
			)
		}
		// A leading mark keeps the spaces after it past trim(); the store still counts them.
		const lead = next(5) === 0 ? `\u200e${' '.repeat(1 + next(3))}` : ''
		const text = (lead + parts.join(['\r\n', '\n', '\u2028', '\r'][next(4)] ?? '\n')).trim()
		if (text !== '') yield text
	}
}

test('what the field lets through the store keeps whole; what it refuses on lines the store would cut', () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-topic-write-rules-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	try {
		db.topics.create({ slug: 'pravidla', title: 'Pravidla', by: 'dispatcher' }, T0)
		let checked = 0
		for (const text of texts()) {
			for (const as of ['note', 'decision'] as const) {
				const refused = topicWriteRefusal(text, as)
				if (refused === '') {
					// Nothing the store keeps (bidi marks, controls only): the store refuses it as empty too.
					assert.throws(() => db.topics.log('pravidla', { text, kind: 'note', by: 'Jakub' }, T0), /empty/)
					continue
				}
				const stored =
					as === 'note'
						? db.topics.log('pravidla', { text, kind: 'note', by: 'Jakub' }, T0).text
						: db.topics.decide('pravidla', { text, by: 'Jakub' }, T0).text
				const cut = stored.endsWith('…')
				assert.equal(cut, refused !== null, `${as} ${JSON.stringify(text)} → ${JSON.stringify(stored)}`)
				checked += 1
			}
		}
		assert.ok(checked > 400)
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
})
