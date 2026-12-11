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
	remoteRepoNames,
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
		// The parent's checkout and names: what a `repo:` prefix of a branch link is compared with.
		repoPath: '/code/crane',
		repoNames: ['crane'],
		column: 'Human',
		working: true,
		// The working agent's terminal, control characters dropped; never a pane gone from the layout.
		agent: 'Údržba  agent',
		// Where its agent may be: the working one first; "Show in Okena" goes to the first.
		profile: 'default',
		terminals: ['t2', 't1'],
		pullRequests: ['https://github.com/contember/crane/pull/12'],
	})
	// A project that is no worktree is its own repository.
	const main = worktrees.find(w => w.name === 'crane')
	assert.equal(main?.repo, '')
	assert.equal(main?.repoPath, '/code/crane')
	assert.deepEqual(main?.repoNames, ['crane'])
	assert.deepEqual(okenaWorktreesFromState('default', null, COLUMNS), [])
})

test('remoteRepoNames: owner/repo and repo of https, ssh and scp-like remotes', () => {
	assert.deepEqual(remoteRepoNames('https://github.com/contember-external/crane-rental.git'), [
		'contember-external/crane-rental',
		'crane-rental',
	])
	assert.deepEqual(remoteRepoNames('git@github.com:Neumie/Helm.git'), ['neumie/helm', 'helm'])
	assert.deepEqual(remoteRepoNames('ssh://git@gitlab.example.com/team/foo.js'), ['team/foo.js', 'foo.js'])
	assert.deepEqual(remoteRepoNames('https://github.com/a/b/'), ['a/b', 'b'])
	assert.deepEqual(remoteRepoNames(null), [])
	assert.deepEqual(remoteRepoNames('nonsense'), [])
})

test('a branch link with a repository follows only that repository (folder, Okena name or origin owner/repo)', async () => {
	await withDb(async db => {
		const jvs = db.topics.create({ slug: 'jvs-balicky', title: 'JVS balíčky' }, T0)
		const psyon = db.topics.create({ slug: 'psyon-balicky', title: 'Psyon balíčky' }, T0)
		const both = db.topics.create({ slug: 'balicky', title: 'Balíčky' }, T0)
		db.topics.link('jvs-balicky', { kind: 'branch', ref: 'contember-external/crane-rental:chore/update-*' }, T0)
		db.topics.link('psyon-balicky', { kind: 'branch', ref: 'project-psyon:chore/update-packages-2026-12' }, T0)
		db.topics.link('balicky', { kind: 'branch', ref: 'chore/update-packages-2026-12' }, T0)
		const tree = (name: string, repo: string, path: string, pr: string): ObservedWorktree => ({
			key: `default:${path}-wt`,
			name: 'chore/update-packages-2026-12',
			branch: 'chore/update-packages-2026-12',
			repo,
			repoPath: path,
			repoNames: [repo, name],
			column: 'Human',
			working: false,
			agent: '',
			pullRequests: [pr],
		})
		const remotes: string[] = []
		const observer = new TopicsObserver(db, {
			worktrees: async () => [
				tree(
					'crane-rental',
					'JVS',
					'/code/crane-rental',
					'https://github.com/contember-external/crane-rental/pull/1049',
				),
				tree(
					'project-psyon',
					'Psyon',
					'/code/project-psyon',
					'https://github.com/contember-external/project-psyon/pull/190',
				),
			],
			remoteUrl: async path => {
				remotes.push(path)
				return `https://github.com/contember-external/${path.split('/').at(-1)}.git`
			},
			pullRequest: async () => ({ state: 'open', title: 'Update', draft: false }),
			now: () => T0,
		})
		await observer.tick()
		const repos = (topic: typeof jvs) => observer.liveFor(topic).worktrees.map(w => w.repo)
		const prs = (topic: typeof jvs) => observer.liveFor(topic).pullRequests.map(pr => pr.repo)
		assert.deepEqual(repos(jvs), ['JVS'])
		assert.deepEqual(prs(jvs), ['contember-external/crane-rental'])
		assert.deepEqual(repos(psyon), ['Psyon'])
		assert.deepEqual(prs(psyon), ['contember-external/project-psyon'])
		assert.deepEqual(repos(both), ['JVS', 'Psyon'])
		// Origin is read once per checkout and cached.
		assert.deepEqual(remotes.sort(), ['/code/crane-rental', '/code/project-psyon'])
		await observer.tick()
		assert.equal(remotes.length, 2)
	})
})

test('no branch link with a repository: origin is never read', async () => {
	await withDb(async db => {
		db.topics.create({ slug: 'a', title: 'A' }, T0)
		db.topics.link('a', { kind: 'branch', ref: 'feat/*' }, T0)
		let reads = 0
		const observer = new TopicsObserver(db, {
			worktrees: async () => [],
			remoteUrl: async () => {
				reads += 1
				return null
			},
			now: () => T0,
		})
		await observer.tick()
		assert.equal(reads, 0)
	})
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
