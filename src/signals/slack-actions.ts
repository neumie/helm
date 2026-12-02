// Slack write actions the Signals routes and the CLI share: post a reply (chat.postMessage) to a
// thread's DM or thread, add/remove an emoji reaction on a message, and resolve a send target. The session comes from Helm's Keychain; the
// token/cookie never leave this layer. Reply text is escaped for Slack and bounded.

import { type SlackSession, SlackSessionStore } from '../slack/session.js'
import { SlackApiError, SlackClient } from '../slack/web-api.js'
import type { SlackChatPostMessage, SlackConversationOpen, SlackUser } from '../slack/web-types.js'
import { SIGNAL_LIMITS, type SignalThread } from './contract.js'

export interface SlackActionsDeps {
	store?: SlackSessionStore
	clientFor?: (session: SlackSession) => SlackClient
}

export interface SlackReplyResult {
	ok: boolean
	/** Machine code when it failed (never a secret). */
	error?: string
}

/** The channel and optional thread ts a Slack thread row points at. */
export function parseSlackThreadTarget(thread: Pick<SignalThread, 'threadKey'>): {
	teamId: string
	channel: string
	threadTs?: string
} | null {
	const parts = thread.threadKey.split(':')
	if (parts[0] !== 'slack' || !parts[1] || !parts[2]) return null
	return { teamId: parts[1], channel: parts[2], threadTs: parts[3] }
}

/** Escape user text for Slack mrkdwn (only &, <, > per Slack's rules). */
export function escapeSlackText(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * A Slack emoji name for reactions.add/remove: surrounding colons dropped (`:eyes:` → `eyes`),
 * lowercased, optionally with one skin tone (`+1::skin-tone-3`). Anything else → null.
 */
export function normalizeEmojiName(raw: string): string | null {
	const name = raw.trim().toLowerCase().replace(/^:/, '').replace(/:$/, '')
	return /^[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/.test(name) ? name : null
}

/** A Slack message ts (`1712345678.123456`). */
export function isSlackTs(raw: string): boolean {
	return /^\d{1,12}\.\d{1,9}$/.test(raw)
}

export interface SlackReactResult {
	ok: boolean
	/** false when Slack already had it that way (already_reacted / no_reaction). */
	changed?: boolean
	channel?: string
	/** Machine code when it failed (never a secret). */
	error?: string
}

export class SlackActions {
	private readonly store: SlackSessionStore
	private readonly clientFor: (session: SlackSession) => SlackClient

	constructor(deps: SlackActionsDeps = {}) {
		this.store = deps.store ?? new SlackSessionStore()
		this.clientFor = deps.clientFor ?? (session => new SlackClient({ token: session.token, cookie: session.cookie }))
	}

	private async sessionFor(teamId: string): Promise<SlackSession | null> {
		const direct = await this.store.get(teamId)
		if (direct) return direct
		// Fall back to a domain match (CLI --team may pass a domain).
		for (const id of await this.store.list()) {
			const session = await this.store.get(id)
			if (session && (session.teamId === teamId || session.domain === teamId)) return session
		}
		return null
	}

	/** Post Jakub's reply to the thread's DM/thread. */
	async reply(thread: Pick<SignalThread, 'threadKey'>, text: string): Promise<SlackReplyResult> {
		const target = parseSlackThreadTarget(thread)
		if (!target) return { ok: false, error: 'not_a_slack_thread' }
		const trimmed = text.trim()
		if (!trimmed) return { ok: false, error: 'empty_text' }
		const session = await this.sessionFor(target.teamId)
		if (!session) return { ok: false, error: 'not_connected' }
		try {
			await this.clientFor(session).call<SlackChatPostMessage>('chat.postMessage', {
				channel: target.channel,
				text: escapeSlackText(trimmed).slice(0, SIGNAL_LIMITS.slackReply),
				...(target.threadTs ? { thread_ts: target.threadTs } : {}),
			})
			return { ok: true }
		} catch (error) {
			return { ok: false, error: error instanceof SlackApiError ? error.code : 'post_failed' }
		}
	}

	/** Post a message to an explicit target (CLI send): a channel/DM id, or open a DM with a user. */
	async send(
		teamId: string | undefined,
		target: { channel?: string; user?: string },
		text: string,
		threadTs?: string,
	): Promise<{ ok: boolean; channel?: string; error?: string }> {
		const session = teamId ? await this.sessionFor(teamId) : await this.onlySession()
		if (!session) return { ok: false, error: 'not_connected' }
		const client = this.clientFor(session)
		const opened = await this.channelFor(client, target)
		if (!opened.ok) return { ok: false, error: opened.error }
		const channel = opened.id
		try {
			const res = await client.call<SlackChatPostMessage>('chat.postMessage', {
				channel,
				text: escapeSlackText(text).slice(0, SIGNAL_LIMITS.slackReply),
				...(threadTs ? { thread_ts: threadTs } : {}),
			})
			return { ok: true, channel: res.channel ?? channel }
		} catch (error) {
			return { ok: false, error: error instanceof SlackApiError ? error.code : 'post_failed' }
		}
	}

	/**
	 * Add (or with `remove`, take back) Jakub's emoji reaction on one message (CLI react). Slack's
	 * `already_reacted` / `no_reaction` mean the reaction already is the way asked: success,
	 * `changed: false`, so a repeated call is harmless.
	 */
	async react(
		teamId: string | undefined,
		target: { channel?: string; user?: string },
		ts: string,
		emoji: string,
		remove = false,
	): Promise<SlackReactResult> {
		const name = normalizeEmojiName(emoji)
		if (!name) return { ok: false, error: 'invalid_name' }
		if (!isSlackTs(ts)) return { ok: false, error: 'invalid_ts' }
		const session = teamId ? await this.sessionFor(teamId) : await this.onlySession()
		if (!session) return { ok: false, error: 'not_connected' }
		const client = this.clientFor(session)
		const channel = await this.channelFor(client, target)
		if (!channel.ok) return { ok: false, error: channel.error }
		const method = remove ? 'reactions.remove' : 'reactions.add'
		try {
			await client.call<{ ok?: boolean }>(method, { channel: channel.id, timestamp: ts, name })
			return { ok: true, changed: true, channel: channel.id }
		} catch (error) {
			const code = error instanceof SlackApiError ? error.code : 'react_failed'
			if (code === (remove ? 'no_reaction' : 'already_reacted'))
				return { ok: true, changed: false, channel: channel.id }
			return { ok: false, error: code, channel: channel.id }
		}
	}

	/** The channel/DM id of a target, opening the DM for a user. */
	private async channelFor(
		client: SlackClient,
		target: { channel?: string; user?: string },
	): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
		if (target.channel) return { ok: true, id: target.channel }
		if (!target.user) return { ok: false, error: 'no_target' }
		try {
			const open = await client.call<SlackConversationOpen>('conversations.open', { users: target.user })
			return open.channel?.id ? { ok: true, id: open.channel.id } : { ok: false, error: 'no_target' }
		} catch (error) {
			return { ok: false, error: error instanceof SlackApiError ? error.code : 'open_failed' }
		}
	}

	/** Resolve a user handle/id/email to a Slack user (for the CLI). */
	async resolveUser(teamId: string | undefined, query: string): Promise<SlackUser | null> {
		const session = teamId ? await this.sessionFor(teamId) : await this.onlySession()
		if (!session) return null
		const client = this.clientFor(session)
		const q = query.trim()
		if (/^U[A-Z0-9]+$/i.test(q)) {
			const info = await client.call<{ user?: SlackUser }>('users.info', { user: q })
			return info.user ?? null
		}
		if (q.includes('@') && q.includes('.')) {
			const info = await client.call<{ user?: SlackUser }>('users.lookupByEmail', { email: q })
			return info.user ?? null
		}
		return null
	}

	private async onlySession(): Promise<SlackSession | null> {
		const ids = await this.store.list()
		if (ids.length !== 1) return null
		return this.store.get(ids[0])
	}
}
