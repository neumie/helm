// Jakub's prompts in the Claude Code session running in an Okena terminal (TopicTerminalAnswers).
//
// The session comes from Claude Code's own registry, matched to the terminal by pid, process start and
// `OKENA_TERMINAL_ID` (claude-session.ts: never a cwd or name guess, and it works for panes Okena's Claude
// Remote does not list). Its transcript is read through the shared bounded, no-follow reader: the last
// FIRST_READ_BYTES once, then only what was appended. `coveredFrom` says from when on every prompt was read,
// so a caller never mistakes the first prompt it happens to see for the first one after a moment. Read-only:
// nothing is written, nothing is sent to the agent. What is kept is bounded (PROMPTS_KEPT prompts per
// transcript, TRANSCRIPTS_KEPT transcripts) and in memory only.

import { type JsonlCursor, readAppendedJsonl } from '../provider-files/bounded-jsonl.js'
import { locateClaudeTranscript } from '../provider-files/claude-transcripts.js'
import { type ClaudeTerminalReader, createClaudeTerminalReader } from './claude-session.js'
import {
	EMPTY_CARRY,
	type JakubPrompt,
	type TranscriptCarry,
	coverageStart,
	scanTranscript,
} from './terminal-prompts.js'

/** The transcript's end read the first time: a question asked within it finds the first answer after it. */
export const FIRST_READ_BYTES = 16 * 1024 * 1024
const PROMPTS_KEPT = 200
const TRANSCRIPTS_KEPT = 64

/** What the session in a terminal shows. */
export interface TerminalTranscript {
	sessionId: string
	/**
	 * Every one of Jakub's prompts written after this time (ms) is in `prompts`, and the session existed then:
	 * its first record when the transcript was read from its beginning, else where a window that started
	 * mid-file begins (`coverageStart`), later the latest prompt dropped to stay bounded. Null: not known yet.
	 */
	coveredFrom: number | null
	/** Jakub's prompts read from it (terminal-prompts.ts), oldest first, at most PROMPTS_KEPT. */
	prompts: readonly JakubPrompt[]
}

export interface TerminalPromptReader {
	/** The session running in this Okena terminal now, or null (no Claude there, or nothing readable). */
	read(terminalId: string): Promise<TerminalTranscript | null>
}

interface Held {
	cursor: JsonlCursor | null
	coveredFrom: number | null
	prompts: JakubPrompt[]
	carry: TranscriptCarry
}

export function createTerminalPromptReader(
	options: { terminals?: ClaudeTerminalReader; firstReadBytes?: number } = {},
): TerminalPromptReader {
	const terminals = options.terminals ?? createClaudeTerminalReader()
	const firstReadBytes = options.firstReadBytes ?? FIRST_READ_BYTES
	const held = new Map<string, Held>()

	const readInto = async (path: string, root: string, state: Held): Promise<void> => {
		const read = await readAppendedJsonl(path, state.cursor, {
			firstReadBytes,
			maxReadBytes: firstReadBytes,
			strict: { root },
		})
		if (read.fresh) {
			state.prompts = []
			state.coveredFrom = null
			state.carry = EMPTY_CARRY
		}
		state.cursor = read.cursor
		if (state.coveredFrom === null) state.coveredFrom = coverageStart(read.lines, read.fresh && read.fromStart === true)
		const scan = scanTranscript(read.lines, state.carry)
		state.carry = scan.carry
		const prompts = scan.prompts
		if (prompts.length === 0) return
		const all = [...state.prompts, ...prompts]
		const dropped = all.length - PROMPTS_KEPT
		if (dropped > 0) {
			// Prompts after the latest dropped one are all still here (transcript order is not time order).
			let latestDropped = state.coveredFrom ?? 0
			for (const prompt of all.slice(0, dropped)) latestDropped = Math.max(latestDropped, prompt.at)
			state.coveredFrom = latestDropped
			state.prompts = all.slice(dropped)
		} else state.prompts = all
	}

	return {
		async read(terminalId) {
			const session = await terminals.session(terminalId)
			if (!session) return null
			const found = await locateClaudeTranscript(terminals.roots, session.sessionId, session.cwd)
			if (!found) return null
			const state = held.get(found.path) ?? { cursor: null, coveredFrom: null, prompts: [], carry: EMPTY_CARRY }
			held.delete(found.path)
			held.set(found.path, state)
			while (held.size > TRANSCRIPTS_KEPT) held.delete(held.keys().next().value as string)
			try {
				await readInto(found.path, found.base, state)
			} catch {
				// Replaced, shrunk or grown past the bound since the last read: start over from a fresh window.
				state.cursor = null
				try {
					await readInto(found.path, found.base, state)
				} catch {
					held.delete(found.path)
					return null
				}
			}
			return { sessionId: session.sessionId, coveredFrom: state.coveredFrom, prompts: state.prompts }
		},
	}
}
