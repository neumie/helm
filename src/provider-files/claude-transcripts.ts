// Where Claude Code keeps a session's JSONL transcript. Shared by the agent dock
// (`app/src/agent-dock/claude-transcript-tail.ts`), Document Review's activity line and Topics (the last
// message of a worktree's waiting agent, `src/topics/claude-session.ts`). Read-only lookups.

import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'

/** A Claude session id (it names the transcript file). */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/
/** Project folders stat'ed when the cwd-named one does not hold the session. */
const LOCATE_SCAN_MAX = 4096

/** Claude's project folder name for a cwd (every character but [A-Za-z0-9] becomes '-'). */
export const claudeProjectDir = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')

/** Claude config dirs: $CLAUDE_CONFIG_DIR, then ~/.claude. */
export const claudeConfigRoots = (): string[] => {
	const configDir = process.env.CLAUDE_CONFIG_DIR
	return [...(configDir ? [configDir] : []), join(homedir(), '.claude')]
}

/**
 * `<root>/projects/<cwd folder>/<sessionId>.jsonl`, else any project folder holding it (at most 4096 folders).
 * Returns the real path and the real `projects` folder it is under; undefined when not found.
 */
export async function locateClaudeTranscript(
	roots: readonly string[],
	sessionId: string,
	cwd: string | undefined,
): Promise<{ path: string; base: string } | undefined> {
	if (!SESSION_ID.test(sessionId)) return undefined
	const name = `${sessionId}.jsonl`
	for (const root of roots) {
		const base = await realpath(join(root, 'projects')).catch(() => null)
		if (!base) continue
		const folders = cwd ? [claudeProjectDir(cwd)] : []
		for (const folder of folders) {
			const found = await inside(base, join(base, folder, name))
			if (found) return { path: found, base }
		}
		// Long cwds get a shortened folder name (and Claude may run elsewhere than the pane's project).
		const entries = await readdir(base, { withFileTypes: true }).catch(() => [])
		for (const entry of entries.slice(0, LOCATE_SCAN_MAX)) {
			if (!entry.isDirectory() || folders.includes(entry.name)) continue
			const found = await inside(base, join(base, entry.name, name))
			if (found) return { path: found, base }
		}
	}
	return undefined
}

async function inside(base: string, path: string): Promise<string | undefined> {
	// lstat: a symlinked `<session>.jsonl` (to another session's file) is refused, not followed.
	const info = await lstat(path).catch(() => null)
	if (!info?.isFile()) return undefined
	const real = await realpath(path).catch(() => null)
	return real?.startsWith(`${base}${sep}`) ? real : undefined
}
