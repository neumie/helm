/**
 * Environment an agent session hands its own children, not user configuration.
 *
 * An agent (Claude Code, Codex, an Okena pane) that starts Helm, its daemon or Remote passes these
 * variables on, and every process Helm starts afterwards inherits them: a `claude` in a new Helm
 * terminal then reads `CLAUDE_CODE_*` as "I am a child session" (no Remote Control, no `/rc`),
 * talks to the parent session's local `ANTHROPIC_BASE_URL` proxy, and `git commit` opens no
 * editor (`GIT_EDITOR=true`). Jakub hit this on 2026-12-11 after an agent restarted Helm from its
 * terminal. Prefixes, not just names: Claude Code adds new `CLAUDE_CODE_*` variables in most
 * releases (BRIDGE_SESSION_ID, CHILD_NOTES_DIR, …), and a list of names missed them.
 *
 * What stays: user configuration that is not session identity (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 * `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`), and Helm's own `HELM_*`. A shell started in a Helm
 * terminal runs the user's rc files after this, so anything exported there comes back anyway.
 * Pure: no imports, shared by the desktop (main + terminals), the daemon and `scripts/start.mjs`.
 */

/** Exact names set for children by Claude Code, Codex or Okena. */
const AGENT_SESSION_NAMES = new Set([
	// Claude Code session identity and child-process defaults.
	'CLAUDECODE',
	'CLAUDE_PID',
	'CLAUDE_JOB_DIR',
	'CLAUDE_EFFORT',
	'AI_AGENT',
	'COREPACK_ENABLE_AUTO_PIN',
	'NoDefaultCurrentDirectoryInExePath',
	// The parent session's model routing: a local proxy URL with its credential in the path, or its token.
	'ANTHROPIC_BASE_URL',
	'ANTHROPIC_AUTH_TOKEN',
	'ANTHROPIC_CUSTOM_HEADERS',
	// Codex session identity and sandbox markers (`helm edit` reads CODEX_THREAD_ID as a provider marker).
	'CODEX_THREAD_ID',
	'CODEX_SANDBOX',
	'CODEX_SANDBOX_NETWORK_DISABLED',
])

/** Every variable with one of these prefixes belongs to the session that set it. */
const AGENT_SESSION_PREFIXES = ['CLAUDE_CODE_', 'OKENA_'] as const

/** True when `key=value` came from a parent agent session rather than from the user. */
export function isAgentSessionEnv(key: string, value: string | undefined): boolean {
	if (AGENT_SESSION_NAMES.has(key)) return true
	if (AGENT_SESSION_PREFIXES.some(prefix => key.startsWith(prefix))) return true
	// Claude Code's non-interactive editor; a GIT_EDITOR the user chose is kept.
	return key === 'GIT_EDITOR' && value === 'true'
}

/** A copy without the parent session's variables (and without unset entries). */
export function withoutAgentSessionEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const result: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined || isAgentSessionEnv(key, value)) continue
		result[key] = value
	}
	return result
}

/**
 * Removes them from a live environment (a process's own `process.env` at startup, so every child it
 * spawns later starts clean). Returns the removed names, sorted, never their values.
 */
export function scrubAgentSessionEnv(env: Record<string, string | undefined>): string[] {
	const removed: string[] = []
	for (const [key, value] of Object.entries(env)) {
		if (!isAgentSessionEnv(key, value)) continue
		Reflect.deleteProperty(env, key)
		removed.push(key)
	}
	return removed.sort()
}
