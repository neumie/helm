/**
 * Environment an agent session hands its own children.
 *
 * An agent (Claude Code, Codex, Pi, an Okena or Helm terminal) that starts Helm, its daemon or Remote
 * passes these variables on, and every process Helm starts afterwards inherits them: a `claude` in a
 * new Helm terminal then reads `CLAUDE_CODE_*` as "I am a child session" (no Remote Control, no
 * `/rc`), talks to the parent session's local `ANTHROPIC_BASE_URL` proxy, and `git commit` opens no
 * editor (`GIT_EDITOR=true`). Jakub hit this on 2026-12-11 after an agent restarted Helm from its
 * terminal. Prefixes, not just names: Claude Code adds `CLAUDE_CODE_*` variables in most releases
 * (BRIDGE_SESSION_ID, CHILD_NOTES_DIR, …), and a name list missed them.
 *
 * Two tiers, because some of these names are also user configuration:
 * - Identity is dropped always: no user sets `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, an `OKENA_*` pane
 *   id or a Helm terminal's hub token on purpose. Only an agent's own markers (not a terminal's: every
 *   one of Jakub's shells runs in an Okena or Helm terminal) prove that an agent launched this process.
 * - A session's settings for its children (the rest of `CLAUDE_CODE_*`, `ANTHROPIC_BASE_URL`/`_AUTH_TOKEN`,
 *   `GIT_EDITOR=true`, Codex's proxy, …) go only with that proof. A Helm opened from the Dock, or a
 *   daemon started from Jakub's own shell, keeps `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_OAUTH_TOKEN` or
 *   a gateway `ANTHROPIC_BASE_URL` set through `launchctl setenv` or an rc file.
 * Pure: no imports, shared by the desktop (main + terminals), the daemon and `scripts/start.mjs`.
 */

/** An agent's own markers: never user configuration, and their presence proves an agent launch. */
const AGENT_MARKER_NAMES = new Set([
	'CLAUDECODE',
	'CLAUDE_PID',
	'CLAUDE_JOB_DIR',
	'CLAUDE_CODE_ENTRYPOINT',
	'CLAUDE_CODE_EXECPATH',
	'CLAUDE_CODE_SESSION_ID',
	'CLAUDE_CODE_CHILD_SESSION',
	'CLAUDE_CODE_SESSION_ATTENDED',
	'CLAUDE_CODE_MESSAGING_SOCKET',
	'CLAUDE_CODE_MESSAGING_TOKEN',
	'CLAUDE_CODE_SSE_PORT',
	'CLAUDE_CODE_BRIDGE_SESSION_ID',
	'CLAUDE_CODE_CHILD_NOTES_DIR',
	'AI_AGENT',
	// Codex: `helm edit` reads CODEX_THREAD_ID as a provider marker.
	'CODEX_THREAD_ID',
	// Pi: the agent marker its CLI sets, the session its bash tool exports, and the subagent flag that makes
	// the Remote bridge refuse to enroll (packages/helm-remote-bridge).
	'PI_CODING_AGENT',
	'PI_SESSION_ID',
	'PI_SESSION_FILE',
	'PI_SUBAGENT_CHILD',
])

/** A terminal's identity: always dropped (Electron gives each Helm terminal its own again), but no proof of an agent. */
const TERMINAL_IDENTITY_NAMES = new Set([
	'HELM_REMOTE_TERMINAL_ID',
	'HELM_REMOTE_TERMINAL_REGISTRY',
	'HELM_TERMINAL_AGENT_STATUS',
])
const TERMINAL_IDENTITY_PREFIXES = ['OKENA_', 'HELM_CLAUDE_REMOTE_'] as const

/** Names a session sets for its children that users may also set themselves: dropped only after an agent launch. */
const SESSION_CHILD_NAMES = new Set([
	'CLAUDE_EFFORT',
	'COREPACK_ENABLE_AUTO_PIN',
	'NoDefaultCurrentDirectoryInExePath',
	// The parent's model routing: a local proxy URL with its credential in the path, or its token.
	'ANTHROPIC_BASE_URL',
	'ANTHROPIC_AUTH_TOKEN',
	'ANTHROPIC_CUSTOM_HEADERS',
	'PI_PROVIDER',
	'PI_MODEL',
	'PI_REASONING_LEVEL',
	'CODEX_SANDBOX',
	'CODEX_SANDBOX_NETWORK_DISABLED',
	'CODEX_ESCALATE_SOCKET',
	'EXEC_WRAPPER',
])

const SESSION_CHILD_PREFIXES = ['CLAUDE_CODE_', 'CODEX_NETWORK_PROXY_'] as const

function isAgentMarker(key: string): boolean {
	return AGENT_MARKER_NAMES.has(key)
}

function isIdentity(key: string, value: string): boolean {
	if (isAgentMarker(key) || TERMINAL_IDENTITY_NAMES.has(key)) return true
	if (TERMINAL_IDENTITY_PREFIXES.some(prefix => key.startsWith(prefix))) return true
	// An agent pane's Claude hooks preload (Okena's or Helm's), never user configuration. Bun fails every
	// program with `preload not found` once that temp file is gone.
	return key === 'BUN_OPTIONS' && value.includes('claude-remote')
}

function isSessionChildSetting(key: string, value: string): boolean {
	if (SESSION_CHILD_NAMES.has(key) || SESSION_CHILD_PREFIXES.some(prefix => key.startsWith(prefix))) return true
	// Claude Code's non-interactive editor; a GIT_EDITOR the user chose is kept.
	return key === 'GIT_EDITOR' && value === 'true'
}

/** True when an agent session launched this process (its environment carries an agent's own marker). */
export function launchedFromAgentSession(env: Readonly<Record<string, string | undefined>>): boolean {
	return Object.entries(env).some(([key, value]) => value !== undefined && isAgentMarker(key))
}

/**
 * A predicate over one environment: drops identity always, and a session's settings for its children
 * only when `env` itself shows an agent launched this process.
 */
export function agentSessionEnvFilter(
	env: Readonly<Record<string, string | undefined>>,
): (key: string, value: string) => boolean {
	const fromAgent = launchedFromAgentSession(env)
	return (key, value) => isIdentity(key, value) || (fromAgent && isSessionChildSetting(key, value))
}

/** A copy without the parent session's variables (and without unset entries). */
export function withoutAgentSessionEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const drop = agentSessionEnvFilter(env)
	const result: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined || drop(key, value)) continue
		result[key] = value
	}
	return result
}

/**
 * Removes them from a live environment (a process's own `process.env` at startup, so every child it
 * spawns later starts clean). Returns the removed names, sorted, never their values.
 */
export function scrubAgentSessionEnv(env: Record<string, string | undefined>): string[] {
	const drop = agentSessionEnvFilter(env)
	const removed: string[] = []
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined || !drop(key, value)) continue
		Reflect.deleteProperty(env, key)
		removed.push(key)
	}
	return removed.sort()
}
