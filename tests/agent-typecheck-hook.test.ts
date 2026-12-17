import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { pathToFileURL } from 'node:url'

// The Stop hook agents run instead of the TypeScript LSP (.claude/hooks/stop-typecheck.mjs). A stub tsc
// stands in for TypeScript: it lists the .ts files under its project, writes a buildinfo naming them, logs
// each run, fails when a file contains BAD and is killed when one contains CRASH.
const STUB_TSC = `
const { readdirSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } = require('node:fs')
const { dirname, join, relative, resolve } = require('node:path')
const args = process.argv.slice(2)
const project = dirname(resolve(args[args.indexOf('-p') + 1]))
const files = []
const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) {
	const p = join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p) } }
walk(project)
if (args.includes('--listFilesOnly')) { console.log(files.join('\\n')); process.exit(0) }
appendFileSync(process.env.STUB_LOG, project + '\\n')
if (files.some((f) => readFileSync(f, 'utf8').includes('CRASH'))) process.kill(process.pid, 'SIGKILL')
const info = args[args.indexOf('--tsBuildInfoFile') + 1]
mkdirSync(dirname(info), { recursive: true })
writeFileSync(info, JSON.stringify({ fileNames: files.map((f) => relative(dirname(info), f)) }))
const bad = files.filter((f) => readFileSync(f, 'utf8').includes('BAD'))
for (const f of bad) console.log(relative(process.cwd(), f) + '(1,1): error TS2322: bad')
process.exit(bad.length ? 1 : 0)
`

type HookResult = { code: number; stderr?: string; note?: string }
type Hook = {
	main(options: { input: object; env: NodeJS.ProcessEnv; configPath: string }): Promise<HookResult>
	programFromBuildInfo(repo: string, buildInfo: string): Set<string> | null
}

let hook: Hook
let root: string
let repo: string
let log: string
let configPath: string
let env: NodeJS.ProcessEnv

const gitIn = (...args: string[]) =>
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, stdio: 'pipe' })
const write = (path: string, text: string) => {
	mkdirSync(join(repo, path, '..'), { recursive: true })
	writeFileSync(join(repo, path), text)
}
const runs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
const run = () => hook.main({ input: {}, env, configPath })
const stateDir = () => join(repo, '.git', 'agent-typecheck')
const ago = (path: string, ms: number) => utimesSync(path, new Date(), new Date(Date.now() - ms))

before(async () => {
	hook = (await import(pathToFileURL(join(process.cwd(), '.claude/hooks/stop-typecheck.mjs')).href)) as Hook
	root = realpathSync(mkdtempSync(join(tmpdir(), 'helm-typecheck-hook-')))
	repo = join(root, 'repo')
	mkdirSync(repo)
	log = join(root, 'runs.log')
	writeFileSync(log, '')
	process.env.STUB_LOG = log
	writeFileSync(join(root, 'tsc.cjs'), STUB_TSC)
	configPath = join(root, 'typecheck.json')
	const project = (name: string, dir: string) => ({
		name,
		tsconfig: `${dir}/tsconfig.json`,
		tsc: join(root, 'tsc.cjs'),
		roots: [`^${dir}/.*\\.ts$`],
	})
	writeFileSync(configPath, JSON.stringify({ projects: [project('a', 'a'), project('b', 'b')] }))
	env = { CLAUDE_PROJECT_DIR: repo, AGENT_TYPECHECK_SLOT_DIR: join(root, 'slots') }
	gitIn('init', '-q', '-b', 'main')
	write('a/tsconfig.json', '{}')
	write('a/index.ts', 'export const a = 1\n')
	write('b/tsconfig.json', '{}')
	write('b/index.ts', 'export const b = 1\n')
	write('README.md', 'x\n')
	gitIn('add', '-A')
	gitIn('commit', '-qm', 'base')
	gitIn('checkout', '-qb', 'feature')
})

after(() => rmSync(root, { recursive: true, force: true }))

test('an unchanged worktree and non-TypeScript edits check nothing', async () => {
	assert.deepEqual(await run(), { code: 0 })
	write('README.md', 'changed\n')
	assert.deepEqual(await run(), { code: 0 })
	assert.deepEqual(runs(), [])
})

test('only the project holding the changed file runs, once per state', async () => {
	write('a/index.ts', 'export const a = 2\n')
	assert.deepEqual(await run(), { code: 0 })
	assert.deepEqual(runs(), [join(repo, 'a')])
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, 1)
})

test('a committed change counts like an uncommitted one', async () => {
	gitIn('add', '-A')
	gitIn('commit', '-qm', 'a2')
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, 1, 'committing changes no file content')
	write('b/index.ts', 'export const b = 2\n')
	gitIn('add', '-A')
	gitIn('commit', '-qm', 'b2')
	await run()
	assert.deepEqual(runs().slice(1), [join(repo, 'b')])
})

test('errors block the Stop once; a fix runs again and passes', async () => {
	write('a/broken.ts', 'BAD\n')
	const failed = await run()
	assert.equal(failed.code, 2)
	assert.match(failed.stderr ?? '', /TypeScript \(a\) FAILED[\s\S]*a\/broken\.ts\(1,1\): error TS2322/)
	assert.deepEqual(await run(), { code: 0 }, 'the same failing state is reported once')
	const count = runs().length
	write('a/broken.ts', 'export {}\n')
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, count + 1)
})

test('running subagents defer the check to a later Stop', async () => {
	write('b/index.ts', 'export const b = 3\n')
	const count = runs().length
	const result = await hook.main({ input: { background_tasks: [{ type: 'subagent' }] }, env, configPath })
	assert.deepEqual(result, { code: 0 })
	assert.equal(runs().length, count)
	await run()
	assert.equal(runs().length, count + 1)
})

test('two Stops at once in one worktree run one check', async () => {
	write('a/index.ts', 'export const a = 3\n')
	const count = runs().length
	const [first, second] = await Promise.all([run(), run()])
	assert.deepEqual([first, second], [{ code: 0 }, { code: 0 }])
	assert.equal(runs().length, count + 1)
})

test('the same errors again are only a note, even after other edits', async () => {
	write('a/broken.ts', 'BAD\n')
	assert.equal((await run()).code, 2)
	write('README.md', 'notes while the errors stay\n')
	write('a/index.ts', 'export const a = 4\n')
	const again = await run()
	assert.equal(again.code, 0)
	assert.match(again.note ?? '', /TypeScript \(a\): the same 1 errors/)
	write('a/broken.ts', 'export {}\n')
	assert.deepEqual(await run(), { code: 0 })
})

test('a tsc that dies without type errors records nothing and runs again', async () => {
	write('b/crash.ts', 'CRASH\n')
	const count = runs().length
	const died = await run()
	assert.equal(died.code, 0)
	assert.match(died.note ?? '', /tsc \(b\) stopped without type errors/)
	await run()
	assert.equal(runs().length, count + 2)
	rmSync(join(repo, 'b/crash.ts'))
	assert.deepEqual(await run(), { code: 0 })
})

test('a lock without its owner, or older than any check, is taken over', async () => {
	mkdirSync(join(stateDir(), 'lock'))
	ago(join(stateDir(), 'lock'), 60_000)
	write('a/index.ts', 'export const a = 5\n')
	const count = runs().length
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, count + 1)
	assert.equal(existsSync(join(stateDir(), 'lock')), false)

	mkdirSync(join(stateDir(), 'lock'))
	writeFileSync(join(stateDir(), 'lock', 'pid'), `${process.ppid}\n`)
	ago(join(stateDir(), 'lock'), 20 * 60_000)
	write('a/index.ts', 'export const a = 6\n')
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, count + 2)
})

test('files a rebase brought in from main are not checked again', async () => {
	gitIn('add', '-A')
	gitIn('commit', '-qm', 'wip')
	await run()
	gitIn('checkout', '-q', 'main')
	write('b/from-main.ts', 'export const fromMain = 1\n')
	gitIn('add', '-A')
	gitIn('commit', '-qm', 'main moves on')
	gitIn('checkout', '-q', 'feature')
	gitIn('rebase', '-q', 'main')
	const count = runs().length
	assert.deepEqual(await run(), { code: 0 })
	assert.equal(runs().length, count)
})

test('a deleted file runs a project whose program is not known yet', async () => {
	rmSync(join(stateDir(), 'b.tsbuildinfo'), { force: true })
	rmSync(join(stateDir(), 'b.files.json'), { force: true })
	rmSync(join(repo, 'a/index.ts'))
	const count = runs().length
	assert.deepEqual(await run(), { code: 0 })
	assert.deepEqual(runs().slice(count).sort(), [join(repo, 'a'), join(repo, 'b')])
})

test('buildinfo paths tsc lower-cased in a worktree with capitals still map to repository files', () => {
	const worktree = join(root, 'WT-Up')
	const info = join(root, 'main', '.git', 'worktrees', 'WT-Up', 'agent-typecheck', 'c.tsbuildinfo')
	mkdirSync(join(info, '..'), { recursive: true })
	writeFileSync(info, JSON.stringify({ fileNames: ['../../../../../wt-up/lib/x.ts'] }))
	assert.deepEqual([...(hook.programFromBuildInfo(worktree, info) ?? [])], ['lib/x.ts'])
})
