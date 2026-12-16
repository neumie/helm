// How Claude Code in a Helm terminal gets Helm's hooks: entries in the user's Claude settings
// (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`) whose command does nothing
// unless the session runs with a Helm terminal's variables:
//
//   [ -n "$HELM_CLAUDE_REMOTE_TOKEN" ] && [ -f "$HELM_CLAUDE_REMOTE_HOOK" ] &&
//     exec "$HELM_CLAUDE_REMOTE_NODE" "$HELM_CLAUDE_REMOTE_HOOK" event; exit 0
//
// Every other Claude session (Okena, plain terminals, agents) runs a shell test and exits 0: no
// output, no decision, no change. Claude Code reloads its settings while it runs, so a session
// started before Helm added them picks them up on its next hook (verified with 2.1.346 and
// 2.1.350). This replaced a Bun `--preload` through BUN_OPTIONS that appended `--settings`: Claude
// Code ignores BUN_OPTIONS (every installed version, 2.1.346 to 2.1.350), so no Helm terminal had
// hooks. The settings say nothing about WHICH claude reports: the hub attests each process
// (process-attest.ts).
//
// Helm owns only entries whose command names HELM_CLAUDE_REMOTE_HOOK; everything else in the file
// is kept as read (key order included). Written only when something differs, atomically, through
// a symlinked settings file to its target, keeping its mode. A file that is not a JSON object (or
// whose `hooks` is not one) is left alone: Helm then logs why and terminals get no hooks.
import { randomBytes } from 'node:crypto'
import {
	type Stats,
	chmodSync,
	lstatSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** What marks a hook command as Helm's own. */
export const HELM_HOOK_MARKER = '"$HELM_CLAUDE_REMOTE_HOOK"'

export const PERMISSION_HOOK_TIMEOUT_SECS = 86400
export const EVENT_HOOK_TIMEOUT_SECS = 10

/** Hook events that only report to Helm (async); `null` = an event without a matcher. */
const EVENT_HOOKS: ReadonlyArray<readonly [string, string | null]> = [
	['SessionStart', null],
	['UserPromptSubmit', null],
	['PreToolUse', '*'],
	['PostToolUse', '*'],
	['PostToolUseFailure', '*'],
	['Stop', null],
	['StopFailure', null],
	['SessionEnd', null],
	['SubagentStart', null],
	['SubagentStop', null],
]

export function helmHookCommand(kind: 'event' | 'permission'): string {
	return `[ -n "$HELM_CLAUDE_REMOTE_TOKEN" ] && [ -f ${HELM_HOOK_MARKER} ] && exec "$HELM_CLAUDE_REMOTE_NODE" ${HELM_HOOK_MARKER} ${kind}; exit 0`
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

const isHelmHook = (hook: unknown): boolean =>
	isObject(hook) && typeof hook.command === 'string' && hook.command.includes(HELM_HOOK_MARKER)

/** Helm's entries, event by event. */
export function helmHookEntries(): Record<string, Json[]> {
	const entries: Record<string, Json[]> = {
		PermissionRequest: [
			{
				matcher: '*',
				hooks: [{ type: 'command', command: helmHookCommand('permission'), timeout: PERMISSION_HOOK_TIMEOUT_SECS }],
			},
		],
	}
	for (const [event, matcher] of EVENT_HOOKS) {
		const entry: Json = {
			hooks: [{ type: 'command', command: helmHookCommand('event'), async: true, timeout: EVENT_HOOK_TIMEOUT_SECS }],
		}
		entries[event] = [matcher === null ? entry : { matcher, ...entry }]
	}
	return entries
}

export type HooksMerge = { ok: true; settings: Json; changed: boolean } | { ok: false; reason: string }

/**
 * `settings` with exactly Helm's current hook entries: older Helm hook commands are taken out of
 * every event (an entry left without hooks goes), the current ones appended after the user's.
 * Pure; `changed` is false when the result equals the input.
 */
export function withHelmHooks(settings: unknown): HooksMerge {
	if (!isObject(settings)) return { ok: false, reason: 'the settings file is not a JSON object' }
	if (settings.hooks !== undefined && !isObject(settings.hooks))
		return { ok: false, reason: '`hooks` in the settings file is not an object' }
	const hooks: Json = { ...((settings.hooks as Json | undefined) ?? {}) }
	for (const [event, list] of Object.entries(hooks)) {
		if (!Array.isArray(list)) continue
		const kept = list
			.map(entry => {
				if (!isObject(entry) || !Array.isArray(entry.hooks) || !entry.hooks.some(isHelmHook)) return entry
				const rest = entry.hooks.filter(hook => !isHelmHook(hook))
				return rest.length > 0 ? { ...entry, hooks: rest } : null
			})
			.filter(entry => entry !== null)
		if (kept.length > 0) hooks[event] = kept
		else delete hooks[event]
	}
	for (const [event, entries] of Object.entries(helmHookEntries())) {
		const existing = hooks[event]
		if (existing !== undefined && !Array.isArray(existing))
			return { ok: false, reason: `\`hooks.${event}\` in the settings file is not a list` }
		hooks[event] = [...((existing as unknown[] | undefined) ?? []), ...entries]
	}
	const next = { ...settings, hooks }
	return { ok: true, settings: next, changed: JSON.stringify(next) !== JSON.stringify(settings) }
}

/** The user's Claude settings file (the one interactive claude reads first for user hooks). */
export function claudeUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
	const dir = env.CLAUDE_CONFIG_DIR?.trim()
	return join(dir ? dir : join(homedir(), '.claude'), 'settings.json')
}

/**
 * Puts Helm's hooks into the settings file when they are not exactly there. Returns null when they
 * are in place (written now or already), else why not. Never throws.
 */
export function ensureHelmClaudeHooks(path: string): string | null {
	try {
		const link = lstatOrNull(path)
		// A symlinked settings file (dotfiles) is written where it points, never replaced by a file;
		// a dangling one is left alone (its target may come back).
		let target = path
		if (link?.isSymbolicLink()) {
			try {
				target = realpathSync(path)
			} catch {
				return `${path} is a symlink to a missing file`
			}
		}
		const before = link ? statSync(target) : null
		if (before && !before.isFile()) return `${path} is not a regular file`
		// The user made it read-only to keep tools out: respected.
		if (before && (before.mode & 0o200) === 0) return `${path} is read-only`
		const text = before ? readFileSync(target, 'utf8') : null
		// An empty file is most likely another program mid-write (truncate, then write): never taken
		// for an empty settings object, which would replace everything with Helm's hooks.
		if (text !== null && text.trim() === '') return `${path} is empty`
		let parsed: unknown = {}
		if (text !== null) {
			try {
				parsed = JSON.parse(text)
			} catch {
				return `${path} is not valid JSON`
			}
		}
		const merged = withHelmHooks(parsed)
		if (!merged.ok) return `${path}: ${merged.reason}`
		if (!merged.changed) return null
		const mode = before ? before.mode & 0o777 : 0o644
		const temp = join(dirname(target), `.settings.json.helm-${process.pid}-${randomBytes(4).toString('hex')}`)
		writeFileSync(temp, `${JSON.stringify(merged.settings, null, 2)}\n`, { mode, flag: 'wx' })
		try {
			chmodSync(temp, mode)
			// Changed since it was read (another writer, Claude Code itself): not overwritten; the next
			// check (a spawn or the 60 s tick) reads it again.
			if (!sameFile(before, lstatOrNull(target))) return `${path} changed while Helm read it`
			renameSync(temp, target)
		} finally {
			rmSync(temp, { force: true })
		}
		return null
	} catch (error) {
		return `${path}: ${error instanceof Error ? error.message : String(error)}`
	}
}

function lstatOrNull(path: string): Stats | null {
	try {
		return lstatSync(path)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
		throw error
	}
}

/** The same file, unchanged: both missing, or one inode with the same size and modification time. */
function sameFile(a: Stats | null, b: Stats | null): boolean {
	if (a === null || b === null) return a === b
	return a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs
}
