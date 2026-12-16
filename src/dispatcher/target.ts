// Where the dispatcher agent runs: the one terminal Helm types a request into when Jakub asks for a
// topic brief from the Topics column (app/src/topic-brief.ts). Daemon-global (`app_state`), like the
// queue pause: the dispatcher serves every profile. Set by the dispatcher itself with
// `helm dispatcher here` (its own terminal, read from its environment), or by hand with
// `helm dispatcher set`. Routing only: it authorizes nothing and is never a credential. A wrong
// target can only receive a brief request (a topic slug and title); Helm still types only into a
// terminal whose Claude session the agent dock lists and only through the dock's own checks.

import { z } from 'zod'

/** `app_state` key holding the JSON target. */
export const DISPATCHER_TARGET_KEY = 'dispatcher_target'

/** Helm profile ids (src/profiles/store.ts): `work` or `profile-<12 hex>`. */
const HELM_PROFILE = /^(?:work|profile-[a-f0-9]{12})$/
/** Helm terminal (dtach session) ids, as `isValidSessionId` (app/src/sessions.ts) accepts them. */
const HELM_TERMINAL = /^[a-z0-9-]{1,64}$/i
/** Okena terminal ids are UUIDs. */
const OKENA_TERMINAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAME_MAX = 80

/** Control and bidi characters out, whitespace folded, bounded. */
export function dispatcherName(text: string): string {
	const plain = text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
		.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	return plain.length > NAME_MAX ? `${plain.slice(0, NAME_MAX - 1)}…` : plain
}

const nameSchema = z
	.string()
	.max(400)
	.transform(dispatcherName)
	.optional()
	.transform(value => (value ? value : undefined))

export const dispatcherTargetInputSchema = z.discriminatedUnion('kind', [
	z
		.object({
			kind: z.literal('helm'),
			profile: z.string().regex(HELM_PROFILE),
			terminal: z.string().regex(HELM_TERMINAL),
			name: nameSchema,
		})
		.strict(),
	z
		.object({
			kind: z.literal('okena'),
			terminal: z
				.string()
				.regex(OKENA_TERMINAL)
				.transform(value => value.toLowerCase()),
			name: nameSchema,
		})
		.strict(),
])

export type DispatcherTargetInput = z.infer<typeof dispatcherTargetInputSchema>

/** The stored target: the input plus when it was set. */
export type DispatcherTarget = DispatcherTargetInput & { setAt: string }

const setAtSchema = z.string().max(40)

/** The part of the DB this needs (daemon-global `app_state`). */
export interface DispatcherTargetStore {
	getAppState(key: string): string | null
	setAppState(key: string, value: string): void
}

/** The stored target, or null (never set, cleared, or unreadable). */
export function readDispatcherTarget(db: DispatcherTargetStore): DispatcherTarget | null {
	const raw = db.getAppState(DISPATCHER_TARGET_KEY)
	if (!raw) return null
	try {
		const value: unknown = JSON.parse(raw)
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
		// The input shapes are strict, so `setAt` is checked on its own.
		const { setAt, ...input } = value as Record<string, unknown>
		const at = setAtSchema.safeParse(setAt)
		const parsed = dispatcherTargetInputSchema.safeParse(input)
		return at.success && parsed.success ? ({ ...parsed.data, setAt: at.data } as DispatcherTarget) : null
	} catch {
		return null
	}
}

export function writeDispatcherTarget(
	db: DispatcherTargetStore,
	input: DispatcherTargetInput,
	now: Date,
): DispatcherTarget {
	const target = { ...input, setAt: now.toISOString() } as DispatcherTarget
	db.setAppState(DISPATCHER_TARGET_KEY, JSON.stringify(target))
	return target
}

export function clearDispatcherTarget(db: DispatcherTargetStore): void {
	db.setAppState(DISPATCHER_TARGET_KEY, '')
}

/** One line for people: where the dispatcher runs. */
export function dispatcherTargetLabel(target: DispatcherTargetInput): string {
	const where =
		target.kind === 'helm'
			? `Helm terminal ${target.terminal} (${target.profile})`
			: `Okena terminal ${target.terminal}`
	return target.name ? `${target.name} · ${where}` : where
}

/**
 * The terminal this process runs in, from its environment (`helm dispatcher here`), or why not.
 * An Okena pane (`OKENA_TERMINAL_ID`) wins over Helm variables, as Helm's own Claude hooks decide
 * (app/src/claude-remote/process-attest.ts refuses a claude with OKENA_TERMINAL_ID): Helm scrubs Okena's variables from its own terminals, while
 * an Okena pane started from a Helm shell can carry that shell's Helm variables. A Helm terminal is
 * read from `HELM_CLAUDE_REMOTE_TOKEN` (`v1.<profile>.<terminal>.<mac>`): its profile and terminal
 * only; the token itself never leaves this function.
 */
export function detectDispatcherTarget(
	env: Record<string, string | undefined>,
): { target: DispatcherTargetInput } | { error: string } {
	const okena = env.OKENA_TERMINAL_ID?.trim()
	if (okena) {
		const parsed = dispatcherTargetInputSchema.safeParse({ kind: 'okena', terminal: okena })
		return parsed.success ? { target: parsed.data } : { error: 'OKENA_TERMINAL_ID is not an Okena terminal id' }
	}
	const token = env.HELM_CLAUDE_REMOTE_TOKEN?.trim()
	if (token) {
		const [version, profile, terminal] = token.split('.')
		const parsed = dispatcherTargetInputSchema.safeParse({ kind: 'helm', profile, terminal })
		if (version === 'v1' && parsed.success) return { target: parsed.data }
		return { error: 'HELM_CLAUDE_REMOTE_TOKEN does not name a Helm terminal' }
	}
	if (env.HELM_REMOTE_TERMINAL_ID?.trim())
		return {
			error:
				'This Helm terminal has no Claude hooks (HELM_CLAUDE_REMOTE_TOKEN missing): Helm cannot type into it. Open a new Helm terminal and start the dispatcher there.',
		}
	return { error: 'Not in an Okena or Helm terminal: pass --okena ID or --helm PROFILE:TERMINAL' }
}
