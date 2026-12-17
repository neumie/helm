// Which topics keep Decisions unfolded (Jakub 2026-12-17): the bounded list the desktop stores in localStorage
// and Remote keeps in memory (app/src/renderer/topics/fold-memory.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import foldModule from '../app/src/renderer/topics/fold-memory.ts'

type Fold = typeof import('../app/src/renderer/topics/fold-memory.ts')
const {
	DECISIONS_OPEN_KEY,
	DECISIONS_OPEN_MAX,
	parseDecisionsOpen,
	readDecisionsOpen,
	withDecisionsOpen,
	writeDecisionsOpen,
} = foldModule as Fold

test('unfolding moves a topic to the end, folding forgets it, the list stays bounded', () => {
	assert.deepEqual(withDecisionsOpen([], 'udrzba', true), ['udrzba'])
	assert.deepEqual(withDecisionsOpen(['a', 'udrzba', 'b'], 'udrzba', true), ['a', 'b', 'udrzba'])
	assert.deepEqual(withDecisionsOpen(['a', 'udrzba', 'b'], 'udrzba', false), ['a', 'b'])
	assert.deepEqual(withDecisionsOpen(['a'], 'missing', false), ['a'])
	assert.deepEqual(withDecisionsOpen(['a'], '', true), ['a'])
	assert.deepEqual(withDecisionsOpen(['a'], 'x'.repeat(201), true), ['a'])
	const full = Array.from({ length: DECISIONS_OPEN_MAX }, (_, i) => `t${i}`)
	const next = withDecisionsOpen(full, 'new', true)
	assert.equal(next.length, DECISIONS_OPEN_MAX)
	assert.equal(next[0], 't1')
	assert.equal(next.at(-1), 'new')
})

test('a stored list that is not a list of short strings reads as empty or is cleaned', () => {
	assert.deepEqual(parseDecisionsOpen(null), [])
	assert.deepEqual(parseDecisionsOpen('{not json'), [])
	assert.deepEqual(parseDecisionsOpen('{"a":1}'), [])
	assert.deepEqual(parseDecisionsOpen('["a", 3, "", "a", "b", null]'), ['a', 'b'])
	const many = JSON.stringify(Array.from({ length: 300 }, (_, i) => `t${i}`))
	assert.equal(parseDecisionsOpen(many).length, DECISIONS_OPEN_MAX)
})

test('localStorage failures read as folded and never throw', () => {
	const global = globalThis as { window?: unknown }
	const before = global.window
	try {
		const items = new Map<string, string>()
		global.window = {
			localStorage: {
				getItem: (key: string) => items.get(key) ?? null,
				setItem: (key: string, value: string) => void items.set(key, value),
			},
		}
		assert.equal(readDecisionsOpen('udrzba'), false)
		writeDecisionsOpen('udrzba', true)
		assert.equal(items.get(DECISIONS_OPEN_KEY), '["udrzba"]')
		assert.equal(readDecisionsOpen('udrzba'), true)
		writeDecisionsOpen('udrzba', false)
		assert.equal(readDecisionsOpen('udrzba'), false)
		global.window = {
			localStorage: {
				getItem: () => {
					throw new Error('denied')
				},
				setItem: () => {
					throw new Error('quota')
				},
			},
		}
		assert.equal(readDecisionsOpen('udrzba'), false)
		assert.doesNotThrow(() => writeDecisionsOpen('udrzba', true))
	} finally {
		if (before === undefined) Reflect.deleteProperty(global, 'window')
		else global.window = before
	}
})
