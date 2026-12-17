#!/usr/bin/env node
// Claude Code Stop hook: type-checks the TypeScript projects whose files changed, once per worktree state.
//
// Agent sessions run with the typescript-lsp plugin off (its tsserver held GBs per session), so this hook is
// where an agent learns about type errors. It must stay cheap and never run twice for the same tree:
//  - The worktree state is a git tree object written from the hook's own index (`git add -A`, so edits made
//    through Bash count and .gitignore'd files do not). Each project remembers the last state it passed on;
//    files changed since then decide whether it runs, except files equal to the merge base with the default
//    branch (assumed green: a pull or rebase never re-checks what it brought in). No remembered state = that
//    merge base.
//  - A project runs when a changed file is in its program (read from its tsbuildinfo, or `tsc --listFilesOnly`
//    before the first run) or is a new file under one of its roots. tsc runs `--incremental` with the
//    buildinfo kept in this worktree's git dir, so a re-check costs a fraction of a cold one.
//  - One check per worktree at a time (a lock in the git dir; a second Stop waits, then finds the state
//    already checked) and at most AGENT_TYPECHECK_SLOTS (default 2) checks on the machine. A Stop waits at
//    most AGENT_TYPECHECK_WAIT_MS (2 min) for either and then skips with a note; tsc is stopped at the
//    budget (9 min, under the 10 min hook timeout).
//  - Errors block once: the same errors again (after any other edit, too) are only a note.
// Projects live in .claude/hooks/typecheck.json next to this file. Exit 2 + stderr = errors for the agent.
// The helm and home repositories carry the same script, each in its own formatting; change both (tests:
// helm tests/agent-typecheck-hook.test.ts).

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOOK_DIR = dirname(fileURLToPath(import.meta.url))
const WAIT_STEP_MS = 1000
/** A lock older than any check is stale even when its pid now belongs to another process. */
const LOCK_STALE_MS = 15 * 60_000

export function git(repo, args, env) {
	return execFileSync('git', args, {
		cwd: repo,
		encoding: 'utf8',
		env: env ? { ...process.env, ...env } : process.env,
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
	}).trim()
}

function hasObject(repo, id) {
	try {
		git(repo, ['cat-file', '-e', id])
		return true
	} catch {
		return false
	}
}

/**
 * The worktree as a git tree: tracked and untracked files, minus .gitignore'd ones. The index lives in the
 * state dir and keeps its stat cache between Stops, so unchanged files (untracked ones too) are not re-hashed.
 */
export function snapshotTree(repo, state) {
	const index = join(state, 'snapshot-index')
	const env = { GIT_INDEX_FILE: index }
	const fromRealIndex = () => {
		rmSync(index, { force: true })
		const real = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
		if (!existsSync(real)) return
		copyFileSync(real, index)
		// Keep the index's own mtime: git re-hashes an entry only when its stat changed or it is "racily
		// clean" (modified within the index's mtime second). A fresh mtime on the copy hides a same-size
		// edit written in the same second as the index (rounded down = more entries re-hashed, never fewer).
		const { atime, mtimeMs } = statSync(real)
		utimesSync(index, atime, new Date(Math.floor(mtimeMs / 1000) * 1000))
	}
	const write = () => {
		git(repo, ['add', '-A', '--', '.'], env)
		return git(repo, ['write-tree'], env)
	}
	if (!existsSync(index)) fromRealIndex()
	try {
		return write()
	} catch {
		// A blob git gc pruned from under the index, or a damaged index: start again from the real one.
		fromRealIndex()
		return write()
	}
}

/** Tree of the merge base with the default branch (the state assumed green), else HEAD's tree. */
export function baselineTree(repo) {
	for (const ref of ['origin/HEAD', 'origin/main', 'main', 'origin/master', 'master', '@{upstream}']) {
		try {
			const base = git(repo, ['merge-base', 'HEAD', ref])
			return git(repo, ['rev-parse', `${base}^{tree}`])
		} catch {}
	}
	try {
		return git(repo, ['rev-parse', 'HEAD^{tree}'])
	} catch {
		return git(repo, ['hash-object', '-t', 'tree', '/dev/null'])
	}
}

/** Changed files a TypeScript program can contain (sources and JSON); docs, styles and assets never are. */
export function changedFiles(repo, from, to) {
	if (from === to) return []
	const fields = git(repo, ['diff', '--name-status', '--no-renames', '-z', from, to]).split('\0')
	const files = []
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const path = fields[index + 1]
		if (/\.(?:[cm]?[jt]sx?|json)$/.test(path)) files.push({ path, deleted: fields[index] === 'D' })
	}
	return files
}

// tsc canonicalizes paths to lower case on case-insensitive disks (also the worktree part of buildinfo
// paths), so program files are compared lower-cased, relative to the lower-cased repository.
const key = path => path.toLowerCase()

export function programFromBuildInfo(repo, buildInfo) {
	try {
		const info = JSON.parse(readFileSync(buildInfo, 'utf8'))
		if (!Array.isArray(info.fileNames)) return null
		const base = dirname(buildInfo)
		return new Set(info.fileNames.map(name => relative(key(repo), key(resolve(base, name)))))
	} catch {
		return null
	}
}

function programFromListing(repo, output) {
	const files = new Set()
	for (const line of output.split('\n')) {
		const path = line.trim()
		if (path && isAbsolute(path)) files.add(relative(key(repo), key(path)))
	}
	return files
}

function matchesAny(path, patterns) {
	return (patterns ?? []).some(pattern => new RegExp(pattern).test(path))
}

/** Whether a project must run for these changed paths. `program` null = not known yet. */
export function projectIsDirty(project, paths, program) {
	for (const path of paths) {
		if (matchesAny(path, project.configs)) return true
		if (matchesAny(path, project.roots)) return true
		if (program?.has(key(path))) return true
	}
	return false
}

function findTsc(repo, tsconfig) {
	let dir = dirname(resolve(repo, tsconfig))
	for (;;) {
		const bin = join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
		if (existsSync(bin)) return bin
		if (dir === repo || dir === dirname(dir)) return null
		dir = dirname(dir)
	}
}

const children = new Set()

/** Runs a child at low priority; it is stopped at `stopAt` (then `timedOut`). */
function run(command, args, cwd, stopAt = Number.POSITIVE_INFINITY) {
	return new Promise(resolveRun => {
		const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
		children.add(child)
		try {
			if (child.pid) process.setPriority?.(child.pid, 10)
		} catch {}
		let timedOut = false
		const timer = Number.isFinite(stopAt)
			? setTimeout(
					() => {
						timedOut = true
						child.kill('SIGTERM')
					},
					Math.max(0, stopAt - Date.now()),
				)
			: null
		let output = ''
		const collect = chunk => {
			if (output.length < 4 * 1024 * 1024) output += chunk
		}
		child.stdout.on('data', collect)
		child.stderr.on('data', collect)
		const done = result => {
			if (timer) clearTimeout(timer)
			children.delete(child)
			resolveRun({ timedOut, output, ...result })
		}
		child.on('error', error => done({ code: 127, output: `${output}${error.message}\n` }))
		child.on('close', (code, signal) => done({ code: code ?? 128, signal }))
	})
}

function alive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error.code === 'EPERM'
	}
}

function lockOwner(dir) {
	try {
		return Number(readFileSync(join(dir, 'pid'), 'utf8').trim()) || 0
	} catch {
		return 0
	}
}

/**
 * Directory lock: built aside with this pid inside, then renamed into place, so a lock never lacks its
 * owner. One whose owner is gone, that has no owner, or that outlived any check is taken over.
 */
function tryLock(dir) {
	const temp = `${dir}.new-${process.pid}-${Math.random().toString(36).slice(2)}`
	mkdirSync(temp, { mode: 0o700 })
	try {
		writeFileSync(join(temp, 'pid'), `${process.pid}\n`)
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				renameSync(temp, dir)
				return true
			} catch {}
			let held
			try {
				held = statSync(dir)
			} catch {
				continue
			}
			const owner = lockOwner(dir)
			const age = Date.now() - held.mtimeMs
			if (owner ? alive(owner) && age < LOCK_STALE_MS : age < 10_000) return false
			const stale = `${dir}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`
			try {
				renameSync(dir, stale)
			} catch {
				continue
			}
			if (statSync(stale).ino !== held.ino) {
				// Took a lock someone made since we looked: give it back.
				try {
					renameSync(stale, dir)
				} catch {}
				return false
			}
			rmSync(stale, { recursive: true, force: true })
		}
		return false
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

const held = new Set()

async function acquire(candidates, until) {
	for (;;) {
		for (const dir of candidates) {
			if (tryLock(dir)) {
				held.add(dir)
				return dir
			}
		}
		if (Date.now() + WAIT_STEP_MS > until) return null
		await new Promise(done => setTimeout(done, WAIT_STEP_MS))
	}
}

function release(dir) {
	if (!dir || !held.delete(dir) || lockOwner(dir) !== process.pid) return
	const gone = `${dir}.done-${process.pid}-${Math.random().toString(36).slice(2)}`
	try {
		renameSync(dir, gone)
	} catch {
		return
	}
	rmSync(gone, { recursive: true, force: true })
}

function readJson(path, fallback) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	} catch {
		return fallback
	}
}

function readConfig(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'))
	} catch (error) {
		if (error.code === 'ENOENT') return null
		throw new Error(`${path} does not parse: ${error.message}`)
	}
}

function readStdin() {
	try {
		return JSON.parse(readFileSync(0, 'utf8') || '{}')
	} catch {
		return {}
	}
}

export async function main({
	input = readStdin(),
	env = process.env,
	configPath = join(HOOK_DIR, 'typecheck.json'),
} = {}) {
	const started = Date.now()
	const deadline = started + (Number(env.AGENT_TYPECHECK_BUDGET_MS) || 540_000)
	const waitMs = Number(env.AGENT_TYPECHECK_WAIT_MS) || 120_000

	// Subagents and workflows still running keep editing; the Stop after they finish checks their edits.
	const busy = (input.background_tasks ?? []).filter(task => ['subagent', 'workflow', 'teammate'].includes(task?.type))
	if (busy.length > 0) return { code: 0 }

	let repo
	try {
		repo = git(env.CLAUDE_PROJECT_DIR || process.cwd(), ['rev-parse', '--show-toplevel'])
	} catch {
		return { code: 0 }
	}
	const config = readConfig(configPath)
	if (!config?.projects?.length) return { code: 0 }

	const state = join(git(repo, ['rev-parse', '--absolute-git-dir']), 'agent-typecheck')
	mkdirSync(state, { recursive: true })
	const lock = await acquire([join(state, 'lock')], Math.min(started + waitMs, deadline - 60_000))
	if (!lock) return { code: 0, note: 'Type check skipped: another check of this worktree is still running.' }

	try {
		const now = snapshotTree(repo, state)
		const statePath = join(state, 'state.json')
		const records = readJson(statePath, {})
		const save = () => writeFileSync(statePath, `${JSON.stringify(records, null, '\t')}\n`)
		let sinceBase
		const due = []
		for (const project of config.projects) {
			const record = records[project.name] ?? {}
			if (record.green === now || record.failed === now) continue
			if (!sinceBase) {
				const baseline = baselineTree(repo)
				sinceBase = { baseline, paths: new Set(changedFiles(repo, baseline, now).map(file => file.path)) }
			}
			const from = record.green && hasObject(repo, record.green) ? record.green : sinceBase.baseline
			const changed = changedFiles(repo, from, now).filter(file => sinceBase.paths.has(file.path))
			const paths = changed.map(file => file.path)
			if (changed.length === 0) {
				records[project.name] = { ...record, green: now }
				continue
			}
			const buildInfo = join(state, `${project.name}.tsbuildinfo`)
			const listing = join(state, `${project.name}.files.json`)
			const cached = readJson(listing, null)
			const program = programFromBuildInfo(repo, buildInfo) ?? (cached ? new Set(cached) : null)
			// Program not known yet: a deleted file may be imported from anywhere, so it runs; otherwise its
			// files are listed (parse only, no checking) to decide.
			if (projectIsDirty(project, paths, program) || (!program && changed.some(file => file.deleted)))
				due.push({ project, buildInfo })
			else if (program) records[project.name] = { ...record, green: now }
			else due.push({ project, paths, buildInfo, listOnly: listing })
		}
		save()

		const failures = []
		const notes = []
		let skipped = false
		if (due.length > 0) {
			const slots = Math.max(1, Number(env.AGENT_TYPECHECK_SLOTS) || 2)
			// In the home directory, not $TMPDIR (sessions may run hooks with different temp dirs; the slots are
			// machine-wide) nor a shared /tmp path another user could plant.
			const slotRoot = env.AGENT_TYPECHECK_SLOT_DIR || join(homedir(), '.cache', 'agent-typecheck-slots')
			mkdirSync(slotRoot, { recursive: true, mode: 0o700 })
			const slot = await acquire(
				Array.from({ length: slots }, (_, index) => join(slotRoot, `slot-${index + 1}`)),
				Math.min(Date.now() + waitMs, deadline - 60_000),
			)
			if (!slot) skipped = true
			else {
				try {
					for (const job of due) {
						if (Date.now() > deadline - 30_000) {
							skipped = true
							break
						}
						const { project } = job
						const tsc = project.tsc ? resolve(repo, project.tsc) : findTsc(repo, project.tsconfig)
						if (!tsc) continue
						for (const step of project.prepare ?? []) {
							if (step.ifMissing && existsSync(resolve(repo, step.ifMissing))) continue
							await run(step.run[0], step.run.slice(1), repo, deadline)
						}
						if (job.listOnly) {
							const listed = await run(
								process.execPath,
								[tsc, '-p', project.tsconfig, '--listFilesOnly'],
								repo,
								deadline,
							)
							if (listed.timedOut) {
								skipped = true
								break
							}
							if (listed.code !== 0) continue
							const program = programFromListing(repo, listed.output)
							writeFileSync(job.listOnly, JSON.stringify([...program]))
							if (!projectIsDirty(project, job.paths, program)) {
								records[project.name] = { ...records[project.name], green: now }
								save()
								continue
							}
						}
						const result = await run(
							process.execPath,
							[
								tsc,
								'-p',
								project.tsconfig,
								'--noEmit',
								'--incremental',
								'--tsBuildInfoFile',
								job.buildInfo,
								'--pretty',
								'false',
							],
							repo,
							deadline,
						)
						const errors = result.output.split('\n').filter(line => /error TS\d+/.test(line))
						if (result.timedOut) {
							skipped = true
							break
						}
						if (result.code === 0) {
							records[project.name] = { green: now }
						} else if (errors.length === 0) {
							// Killed, crashed or out of memory: not a verdict on the code, so nothing is recorded.
							const how = result.signal ?? `code ${result.code}`
							notes.push(`tsc (${project.name}) stopped without type errors (${how}); it runs again next Stop.`)
						} else {
							const previous = records[project.name] ?? {}
							const digest = createHash('sha256').update(errors.join('\n')).digest('hex').slice(0, 16)
							records[project.name] = { ...previous, failed: now, reported: digest }
							if (previous.reported === digest)
								notes.push(`TypeScript (${project.name}): the same ${errors.length} errors as reported before.`)
							else {
								const shown = errors.slice(0, 30)
								if (errors.length > 30) shown.push(`… and ${errors.length - 30} more`)
								failures.push({ name: project.name, lines: shown })
							}
						}
						save()
					}
				} finally {
					release(slot)
				}
			}
		}
		if (skipped) notes.push('Type check skipped: the machine is busy with other checks. It runs at the next Stop.')

		const note = notes.length > 0 ? notes.join(' ') : undefined
		if (failures.length > 0) {
			const text = failures
				.map(failure => `=== TypeScript (${failure.name}) FAILED ===\n${failure.lines.join('\n')}`)
				.join('\n\n')
			return { code: 2, stderr: `${text}\n`, ...(note ? { note } : {}) }
		}
		return note ? { code: 0, note } : { code: 0 }
	} finally {
		release(lock)
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
		process.on(signal, () => {
			for (const child of children) child.kill('SIGTERM')
			for (const dir of [...held]) release(dir)
			process.exit(130)
		})
	}
	// exitCode, not exit(): the process ends once stderr/stdout drained (a pipe takes 64 KiB at a time).
	const finish = (code, stderr, note) => {
		if (stderr) process.stderr.write(stderr)
		if (note) process.stdout.write(`${JSON.stringify({ systemMessage: note })}\n`)
		process.exitCode = code
	}
	main().then(
		result => finish(result.code, result.stderr, result.note),
		// A broken hook must never trap the agent: report it and let the turn end.
		error => finish(0, '', `Type-check hook failed: ${error.message}`),
	)
}
