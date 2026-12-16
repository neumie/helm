import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import {
	TOPIC_MIRROR_MARKER,
	TopicsMirror,
	expandHome,
	renderTopicMirror,
	writeTopicMirror,
} from '../src/topics/mirror.js'

const T0 = new Date('2026-12-09T09:00:00.000Z')

test('renders stable facts with the marker; Helm overwrites only its own files', async () => {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-mirror-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	try {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba & Servis', area: 'JVS' }, T0)
		db.topics.update(
			'udrzba',
			{
				state: 'Spec **hotová**.\n\n- implementace ne\n- `P6` ano\n\n## Další\n1. call\n2. go',
				next: 'Dát **go** na P1',
				waitingOn: 'JVS',
			},
			T0,
		)
		db.topics.ask('udrzba', { text: 'Název 4. stavu?', for: 'others', source: 'spec Q1' }, T0)
		db.topics.ask('udrzba', { text: 'Žlutá?', for: 'jakub' }, T0)
		db.topics.answer(2, 'Jen semafor', 'Jakub', T0)
		db.topics.decide(
			'udrzba',
			{ text: 'Notifikace pryč z MVP:\n- e-mail\n- push', at: '2026-12-04', source: 'call' },
			T0,
		)
		db.topics.link('udrzba', { kind: 'pr', ref: 'https://github.com/contember/crane/pull/12' }, T0)
		const text = renderTopicMirror({
			topic: db.topics.require('udrzba'),
			questions: db.topics.questions(topic.id),
			decisions: db.topics.decisions(topic.id),
			links: db.topics.links(topic.id),
			events: db.topics.events(topic.id, 40),
		})
		assert.ok(text.startsWith(`---\n${TOPIC_MIRROR_MARKER}\nid: "JVS·1"\nslug: udrzba\ntitle: "Údržba & Servis"\n`))
		// The state, Next, questions and decisions stay the Markdown their writer wrote.
		assert.ok(text.includes('\nSpec **hotová**.\n\n- implementace ne\n- `P6` ano\n\n## Další\n1. call\n2. go\n'))
		assert.match(text, /^\*\*Next:\*\* Dát \*\*go\*\* na P1$/m)
		assert.match(text, /^# Údržba &amp; Servis$/m)
		assert.match(text, /\*\*Waiting on:\*\* JVS/)
		assert.match(text, /- \[ \] Q1 for others \(spec Q1\): Název 4\. stavu\?/)
		assert.ok(text.includes('\n- 2026-12-04 (call): Notifikace pryč z MVP:\n  - e-mail\n  - push\n'))
		assert.match(text, /- \[x\] Q2 Žlutá\?\n {2}→ Jen semafor/)
		assert.match(text, /- pr: <https:\/\/github\.com\/contember\/crane\/pull\/12>/)

		const dir = join(root, 'vault', 'Topics')
		mkdirSync(join(root, 'vault'))
		const mirror = new TopicsMirror(db, () => dir)
		await mirror.sync()
		assert.equal(readFileSync(join(dir, 'udrzba.md'), 'utf8').includes('Údržba & Servis'), true)
		assert.equal(await writeTopicMirror(dir, 'udrzba', readFileSync(join(dir, 'udrzba.md'), 'utf8')), 'unchanged')

		// Jakub's own note with the same name, or a link, is never touched.
		writeFileSync(join(dir, 'mine.md'), '# Moje poznámka\n')
		assert.equal(await writeTopicMirror(dir, 'mine', 'x'), 'foreign')
		assert.equal(readFileSync(join(dir, 'mine.md'), 'utf8'), '# Moje poznámka\n')
		symlinkSync(join(dir, 'mine.md'), join(dir, 'link.md'))
		assert.equal(await writeTopicMirror(dir, 'link', 'x'), 'foreign')
		assert.ok(lstatSync(join(dir, 'link.md')).isSymbolicLink())

		// Agent text stays Markdown, but never HTML, an embed, a hidden comment or a plugin code block.
		db.topics.update(
			'udrzba',
			{ state: '```dataviewjs\nalert(1)\n```\n<img src=x onerror=alert(1)>\n%% hidden %% [[Secret]] ![[x]]' },
			T0,
		)
		const hostile = renderTopicMirror({
			topic: db.topics.require('udrzba'),
			questions: [],
			decisions: [],
			links: [],
			events: [],
		})
		assert.doesNotMatch(hostile, /dataviewjs/)
		assert.ok(hostile.includes('\n```\nalert(1)\n```\n&lt;img src=x onerror=alert(1)>\n'))
		assert.ok(hostile.includes('\\%\\% hidden \\%\\% [[Secret]] !\\[[x]]'))

		db.topics.link('udrzba', { kind: 'doc', ref: '$=dv.el("b", 1)' }, T0)
		const links = renderTopicMirror({
			topic: db.topics.require('udrzba'),
			questions: [],
			decisions: [],
			links: db.topics.links(topic.id),
			events: [],
		})
		assert.match(links, /^- doc: \\\$\\=dv\.el\("b", 1\)$/m)
		assert.doesNotMatch(links.split('## Links')[1] ?? '', /`/)

		// Empty or relative folder = no mirror.
		await new TopicsMirror(db, () => '').sync()
		await new TopicsMirror(db, () => 'relative/dir').sync()
	} finally {
		db.close()
		rmSync(root, { recursive: true, force: true })
	}
})

test('a mirror folder typed as ~/… means the home folder', () => {
	assert.equal(expandHome('~/vault/topics'), join(homedir(), 'vault', 'topics'))
	assert.equal(expandHome('~'), homedir())
	assert.equal(expandHome('/abs/topics'), '/abs/topics')
	assert.equal(expandHome('~other/topics'), '~other/topics')
})
