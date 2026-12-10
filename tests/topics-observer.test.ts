import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DB } from '../src/db/client.js'
import { toTopicSummary } from '../src/topics/contract.js'
import {
	type ObservedPullRequest,
	type ObservedWorktree,
	TopicsObserver,
	okenaWorktreesFromState,
} from '../src/topics/observer.js'

const T0 = new Date('2026-12-09T09:00:00.000Z')

function withDb(run: (db: DB) => Promise<void>) {
	const root = mkdtempSync(join(tmpdir(), 'helm-topics-observer-'))
	const db = new DB(join(root, 'helm.db'), 'alpha')
	return run(db).finally(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})
}

const COLUMNS = new Map([
	['e762', 'Human'],
	['in-progress', 'Agent'],
])

test('okenaWorktreesFromState: branch, repo, column name, working agent, PRs of its terminals', () => {
	const state = {
		projects: [
			{ id: 'crane', name: 'crane', path: '/code/crane', git_status: { branch: 'main' } },
			{
				id: 'p6',
				name: 'P6 údržba',
				path: '/code/crane-wt/p6',
				status: 'e762',
				git_status: { branch: 'proposal/p6-udrzba' },
				worktree_info: { parent_project_id: 'crane' },
				layout: {
					type: 'split',
					children: [
						{ type: 'terminal', terminal_id: 't1' },
						{ type: 'terminal', terminal_id: 't2' },
					],
				},
				terminal_agent_status: { t2: { lifecycle: 'working' } },
				terminal_names: { t1: 'shell', t2: 'Údržba\u0007 agent', gone: 'closed pane' },
			},
			{ id: 'odd', name: 'odd', path: '/x', git_status: null },
			'garbage',
		],
		claude_pr_links: {
			t1: [{ url: 'https://github.com/contember/crane/pull/12' }, { url: 'https://evil.example/pull/1' }],
		},
	}
	const worktrees = okenaWorktreesFromState('default', state, COLUMNS)
	assert.equal(worktrees.length, 2)
	const p6 = worktrees.find(w => w.name === 'P6 údržba')
	assert.deepEqual(p6, {
		key: 'default:/code/crane-wt/p6',
		name: 'P6 údržba',
		branch: 'proposal/p6-udrzba',
		repo: 'crane',
		column: 'Human',
		working: true,
		// The working agent's terminal, control characters dropped; never a pane gone from the layout.
		agent: 'Údržba  agent',
		pullRequests: ['https://github.com/contember/crane/pull/12'],
	})
	assert.deepEqual(okenaWorktreesFromState('default', null, COLUMNS), [])
})

test('tick: matched worktrees, PR state, tasks, history once, unavailable sources', async () => {
	await withDb(async db => {
		const topic = db.topics.create({ slug: 'udrzba', title: 'Údržba' }, T0)
		db.topics.create({ slug: 'quiet', title: 'Quiet' }, T0)
		db.topics.link('udrzba', { kind: 'branch', ref: '*udrzba*' }, T0)
		db.topics.link('udrzba', { kind: 'task', ref: '0eaf690e', label: 'Údržba spec' }, T0)
		let worktrees: ObservedWorktree[] = [
			{
				key: 'default:/code/p6',
				name: 'P6',
				branch: 'proposal/p6-udrzba',
				repo: 'crane',
				column: 'Human',
				working: false,
				agent: '',
				pullRequests: ['https://github.com/contember/crane/pull/12'],
			},
			{
				key: 'default:/code/x',
				name: 'X',
				branch: 'fix/other',
				repo: 'crane',
				column: 'Agent',
				working: true,
				agent: 'Other agent',
				pullRequests: [],
			},
		]
		let pr: ObservedPullRequest = { state: 'open', title: 'P6 design', draft: false }
		let prCalls = 0
		const observer = new TopicsObserver(db, {
			worktrees: async () => worktrees,
			pullRequest: async () => {
				prCalls += 1
				return pr
			},
			task: async id => (id === '0eaf690e' ? { title: 'Údržba spec', status: 'inProgress' } : null),
			now: () => T0,
		})
		await observer.tick()
		const live = observer.liveFor(topic)
		assert.equal(live.worktrees.length, 1)
		assert.equal(live.worktrees[0]?.columnTurn, 'jakub')
		assert.equal(live.pullRequests[0]?.state, 'open')
		assert.equal(live.pullRequests[0]?.number, 12)
		assert.deepEqual(live.tasks, [{ id: '0eaf690e', title: 'Údržba spec', status: 'inProgress', url: null }])
		assert.deepEqual(live.unavailable, [])
		assert.equal(toTopicSummary(topic, db.topics.counts(topic.id), live).turn.text, 'You: 1 worktree')
		const kinds = () => db.topics.events(topic.id).map(event => `${event.kind}:${event.text}`)
		assert.ok(kinds().includes('worktree:Worktree P6 (proposal/p6-udrzba) in crane'))
		assert.ok(kinds().includes('pr:PR #12 P6 design'))
		assert.ok(kinds().includes('task:Task Údržba spec: inProgress'))

		// Same picture again: nothing new in history; an open PR is cached for 5 minutes.
		const count = kinds().length
		await observer.tick()
		assert.equal(kinds().length, count)
		assert.equal(prCalls, 1)

		// Column change and merged PR are written once each.
		worktrees = [{ ...(worktrees[0] as ObservedWorktree), column: 'Agent' }]
		pr = { state: 'merged', title: 'P6 design', draft: false }
		const later = new TopicsObserver(db, {
			worktrees: async () => worktrees,
			pullRequest: async () => pr,
			now: () => new Date(T0.getTime() + 60_000),
		})
		await later.tick()
		worktrees = [{ ...(worktrees[0] as ObservedWorktree), column: 'Human' }]
		await later.tick()
		assert.ok(kinds().includes('pr:PR #12 merged P6 design'))
		assert.ok(kinds().includes('worktree:Worktree P6 moved to Human'))

		// Okena down: shown as unavailable, never guessed.
		const down = new TopicsObserver(db, {
			worktrees: async () => {
				throw new Error('down')
			},
			pullRequest: async () => null,
			now: () => T0,
		})
		await down.tick()
		assert.deepEqual(down.liveFor(topic).unavailable, ['Okena'])
		assert.equal(down.observedAt(), T0.toISOString())
		// …and the topic that follows a branch says agents are unknown instead of "Quiet".
		assert.equal(
			toTopicSummary(topic, db.topics.counts(topic.id), down.liveFor(topic)).turn.text,
			'Agent state unavailable',
		)
		// A topic with no branch links does not depend on Okena: nothing unavailable, still Quiet.
		const quiet = db.topics.get('quiet')
		assert.ok(quiet)
		db.topics.link('quiet', { kind: 'pr', ref: 'https://github.com/contember/crane/pull/99' }, T0)
		await down.tick()
		assert.ok(!down.liveFor(quiet).unavailable.includes('Okena'))
		assert.equal(toTopicSummary(quiet, db.topics.counts(quiet.id), down.liveFor(quiet)).turn.text, 'Quiet')
	})
})
