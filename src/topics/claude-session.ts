// The last message of the Claude Code agent in an Okena terminal, from Claude Code's own files: the second
// source of a waiting worktree's message on a topic page (the first is Okena's Claude Remote transcript,
// which knows only sessions whose hooks reach Okena).
//
// Identity is exact, never a cwd or name guess: Claude Code registers each running interactive session in
// `<config>/sessions/<pid>.json` (pid, sessionId, cwd, startedAt); the process with that pid must have been
// started within START_SLACK_MS of `startedAt` (a reused pid is not that session) and carry the terminal's
// `OKENA_TERMINAL_ID` in its environment (Okena gives it to every shell, and claude inherits it). Then its
// transcript `<config>/projects/…/<sessionId>.jsonl` is read through the shared bounded, no-follow reader.
// Read-only: nothing is written, nothing is sent to the agent. Any odd shape means no message, never a guess.

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readAppendedJsonl } from '../provider-files/bounded-jsonl.js'
import { SESSION_ID, claudeConfigRoots, locateClaudeTranscript } from '../provider-files/claude-transcripts.js'

const execFileAsync = promisify(execFile)

/** A registered session's process must have started this close to its `startedAt`. */
export const START_SLACK_MS = 60_000
/** Registered sessions looked at per read. */
const SESSIONS_MAX = 128
const SESSION_FILE_BYTES = 16 * 1024
/** The transcript's end read for the last message. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024
/** One map of terminals to sessions serves every read within this long. */
const MAP_TTL_MS = 15_000
const TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/

export interface ClaudeSessionFile {
	pid: number
	sessionId: string
	cwd: string
	startedAt: number
	/** Its last update (ms), to prefer the live one when one terminal has several. */
	updatedAt: number
}

/** Pure: a `sessions/<pid>.json` document, or null when it is not an interactive session's. */
export function parseClaudeSessionFile(text: string): ClaudeSessionFile | null {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		return null
	}
	if (!value || typeof value !== 'object') return null
	const doc = value as Record<string, unknown>
	const { pid, sessionId, cwd, startedAt, kind } = doc
	if (kind !== undefined && kind !== 'interactive') return null
	if (!Number.isSafeInteger(pid) || (pid as number) <= 1) return null
	if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null
	if (typeof cwd !== 'string' || !cwd.startsWith('/')) return null
	if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null
	const updatedAt = typeof doc.updatedAt === 'number' && Number.isFinite(doc.updatedAt) ? doc.updatedAt : startedAt
	return { pid: pid as number, sessionId, cwd, startedAt, updatedAt }
}

export interface ProcessFacts {
	/** When it started (ms), from `ps -o lstart` in the C locale. */
	startedAt: number
	/** Its `OKENA_TERMINAL_ID`, null when it has none. */
	terminal: string | null
}

/**
 * Pure: `LC_ALL=C ps eww -o pid=,lstart=,command= -p …` output by pid. The environment follows the arguments,
 * so the last `OKENA_TERMINAL_ID=` on a line is the environment's.
 */
export function parseProcessTable(output: string): Map<number, ProcessFacts> {
	const facts = new Map<number, ProcessFacts>()
	for (const line of output.split('\n')) {
		const tokens = line.trim().split(/\s+/)
		if (tokens.length < 7) continue
		const pid = Number(tokens[0])
		const startedAt = Date.parse(tokens.slice(1, 6).join(' '))
		if (!Number.isSafeInteger(pid) || !Number.isFinite(startedAt)) continue
		const rest = tokens.slice(6)
		let terminal: string | null = null
		for (const token of rest) {
			if (!token.startsWith('OKENA_TERMINAL_ID=')) continue
			const id = token.slice('OKENA_TERMINAL_ID='.length)
			terminal = TERMINAL_ID.test(id) ? id : null
		}
		facts.set(pid, { startedAt, terminal })
	}
	return facts
}

/** Pure: each terminal's session (the one updated last when several claim it). */
export function sessionsByTerminal(
	sessions: readonly ClaudeSessionFile[],
	processes: ReadonlyMap<number, ProcessFacts>,
): Map<string, ClaudeSessionFile> {
	const out = new Map<string, ClaudeSessionFile>()
	for (const session of sessions) {
		const process = processes.get(session.pid)
		if (!process?.terminal) continue
		if (Math.abs(process.startedAt - session.startedAt) > START_SLACK_MS) continue
		const known = out.get(process.terminal)
		if (!known || session.updatedAt > known.updatedAt) out.set(process.terminal, session)
	}
	return out
}

/**
 * Pure: the text of the last main-thread assistant entry of Claude Code transcript lines (text blocks
 * joined), null when there is none. Sidechains (subagents) and meta entries are skipped.
 */
export function lastClaudeAssistantText(lines: readonly string[]): string | null {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index]
		if (!line?.includes('"assistant"')) continue
		let entry: unknown
		try {
			entry = JSON.parse(line)
		} catch {
			continue
		}
		if (!entry || typeof entry !== 'object') continue
		const record = entry as Record<string, unknown>
		if (record.type !== 'assistant' || record.isSidechain === true || record.isMeta === true) continue
		const message = record.message as Record<string, unknown> | undefined
		const content = message?.content
		const text =
			typeof content === 'string'
				? content
				: Array.isArray(content)
					? content
							.map(block =>
								block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string'
									? block.text
									: '',
							)
							.filter(part => part.trim() !== '')
							.join('\n\n')
					: ''
		if (text.trim() !== '') return text
	}
	return null
}

async function readSmallFile(path: string): Promise<string | null> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
	if (!handle) return null
	try {
		const info = await handle.stat()
		const uid = typeof process.getuid === 'function' ? process.getuid() : null
		if (!info.isFile() || info.size > SESSION_FILE_BYTES || (uid !== null && info.uid !== uid)) return null
		const buffer = Buffer.alloc(info.size)
		const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
		return buffer.subarray(0, bytesRead).toString('utf8')
	} finally {
		await handle.close().catch(() => {})
	}
}

/** Every registered interactive session under the Claude config dirs (bounded). */
async function readSessionFiles(roots: readonly string[]): Promise<ClaudeSessionFile[]> {
	const out: ClaudeSessionFile[] = []
	for (const root of roots) {
		const dir = join(root, 'sessions')
		const names = await readdir(dir).catch(() => [] as string[])
		for (const name of names) {
			if (out.length >= SESSIONS_MAX) return out
			if (!/^\d+\.json$/.test(name)) continue
			const text = await readSmallFile(join(dir, name))
			const session = text === null ? null : parseClaudeSessionFile(text)
			if (session && `${session.pid}.json` === name) out.push(session)
		}
	}
	return out
}

async function readProcesses(pids: readonly number[]): Promise<Map<number, ProcessFacts>> {
	if (pids.length === 0) return new Map()
	const { stdout } = await execFileAsync('ps', ['eww', '-o', 'pid=,lstart=,command=', '-p', pids.join(',')], {
		env: { ...process.env, LC_ALL: 'C' },
		timeout: 5000,
		maxBuffer: 8 * 1024 * 1024,
	}).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }))
	return parseProcessTable(stdout)
}

export interface ClaudeTerminalReader {
	/** The last message of the Claude agent running in this Okena terminal; null when none can be read. */
	lastMessage(terminalId: string): Promise<string | null>
	/** The interactive Claude session running in this Okena terminal now (id compared case-insensitively). */
	session(terminalId: string): Promise<ClaudeSessionFile | null>
	/**
	 * The Okena terminal running this Claude session now (an agent moved with `claude --resume <id>` keeps its
	 * session id), the one updated last when several claim it; null when no terminal Helm can see runs it.
	 */
	terminalOf(sessionId: string): Promise<string | null>
	/** The Claude config dirs it reads. */
	readonly roots: readonly string[]
}

/** Reads Claude Code's own session registry and transcripts (default config dirs unless `roots`). */
export function createClaudeTerminalReader(
	options: {
		roots?: readonly string[]
		now?: () => number
		/** Test seam: the `ps` read of these pids. */
		processes?: (pids: readonly number[]) => Promise<Map<number, ProcessFacts>>
	} = {},
): ClaudeTerminalReader {
	const roots = options.roots ?? claudeConfigRoots()
	const now = options.now ?? Date.now
	const processes = options.processes ?? readProcesses
	let cached: { at: number; map: Promise<Map<string, ClaudeSessionFile>> } | null = null
	const map = () => {
		if (cached && now() - cached.at < MAP_TTL_MS) return cached.map
		const built = (async () => {
			const sessions = await readSessionFiles(roots)
			return sessionsByTerminal(sessions, await processes(sessions.map(session => session.pid)))
		})().catch(() => new Map<string, ClaudeSessionFile>())
		cached = { at: now(), map: built }
		return built
	}
	const sessionOf = async (terminalId: string): Promise<ClaudeSessionFile | null> => {
		const sessions = await map()
		const exact = sessions.get(terminalId)
		if (exact) return exact
		const wanted = terminalId.toLowerCase()
		for (const [terminal, session] of sessions) if (terminal.toLowerCase() === wanted) return session
		return null
	}
	const terminalOf = async (sessionId: string): Promise<string | null> => {
		let best: { terminal: string; updatedAt: number } | null = null
		for (const [terminal, session] of await map()) {
			if (session.sessionId !== sessionId) continue
			if (!best || session.updatedAt > best.updatedAt) best = { terminal, updatedAt: session.updatedAt }
		}
		return best?.terminal ?? null
	}
	return {
		roots,
		session: sessionOf,
		terminalOf,
		async lastMessage(terminalId) {
			const session = (await map()).get(terminalId)
			if (!session) return null
			const found = await locateClaudeTranscript(roots, session.sessionId, session.cwd)
			if (!found) return null
			const read = await readAppendedJsonl(found.path, null, {
				firstReadBytes: TRANSCRIPT_TAIL_BYTES,
				maxReadBytes: TRANSCRIPT_TAIL_BYTES,
				strict: { root: found.base },
			}).catch(() => null)
			return read ? lastClaudeAssistantText(read.lines) : null
		},
	}
}
