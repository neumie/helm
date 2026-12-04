// Marking a dismissed mail thread read in Apple Mail, so Jakub does not read it twice.
//
// The only write Helm makes to Mail. It changes nothing but `read status`, and only on a message
// whose Message-ID equals the one the thread recorded: no moves, no deletes, no flags, nothing
// sent. It never launches Mail (checks `running()` first). Messages are found the fast way the
// reader reads them: `messages.byId(<Mail id>)` in each account inbox (or in the configured
// mailbox it was read from), never a `whose` filter (3-5 s per inbox on real Mail, 2026-12).
//
// Fire and forget: a dismiss never waits for Mail. Jobs run one at a time; a failure is logged
// and the thread stays done.

import { oneLine } from '../agent-dock/text.js'
import type { HelmConfig } from '../config.js'
import { log } from '../util/logger.js'
import {
	SIGNAL_LIMITS,
	SIGNAL_MAIL_MESSAGES_MAX,
	type SignalCloser,
	type SignalMailMessageRef,
	type SignalThread,
} from './contract.js'
import { type SignalCommandRunner, defaultSignalCommandRunner } from './github-source.js'
import { classifyOsascriptFailure } from './mail-source.js'

/** Script arguments (one JSON argv element). */
export interface MailMarkReadArgs {
	messages: SignalMailMessageRef[]
	/** After this many ms no new message is looked up (`skipped`). 0 = none. */
	budgetMs: number
}

/** What the script answers. */
export type MailMarkReadOutput =
	| { running: false }
	| {
			running: true
			/** Unread before, read now. */
			marked: number
			/** Found, already read. */
			already: number
			/** Not where it was read (moved, deleted), no Mail id, or its Message-ID differs. */
			missing: number
			/** Not looked up: the budget ran out. */
			skipped: number
	  }

export const MAIL_MARK_READ_BUDGET_MS = 20_000
/** Hard stop: the budget plus room for the Apple event in flight when it runs out. */
export const MAIL_MARK_READ_TIMEOUT_MS = 45_000
/** Dismissed threads waiting for Mail; more are dropped (logged), the threads stay done. */
export const MAIL_MARK_READ_QUEUE_MAX = 50
/**
 * A message Helm first stored this recently may not be on Jakub's screen yet (the desktop polls
 * the daemon every 3 s), so dismissing the thread leaves it unread in Mail.
 */
export const MAIL_MARK_READ_FRESH_MS = 15_000

export const MAIL_MARK_READ_SCRIPT = `
function run(argv) {
	var args = JSON.parse(argv[argv.length - 1]);
	var Mail = Application('Mail');
	if (!Mail.running()) return JSON.stringify({ running: false });
	var started = Date.now();
	function late() { return args.budgetMs > 0 && Date.now() - started > args.budgetMs; }
	function idKey(value) {
		return String(value === null || value === undefined ? '' : value).trim().replace(/^<|>$/g, '').toLowerCase();
	}
	// Whitespace runs as one space: the store keeps mailbox names on one line that way.
	function nameKey(value) {
		return String(value === null || value === undefined ? '' : value).slice(0, 80).replace(/\\s+/g, ' ').trim().toLowerCase();
	}
	var inboxes = null;
	function inboxList() {
		if (inboxes === null) {
			inboxes = Mail.inbox.mailboxes();
			if (inboxes.length === 0) inboxes = [Mail.inbox];
		}
		return inboxes;
	}
	// Every mailbox with this name (On My Mac and each account), as the reader matched it.
	var named = {};
	function namedList(name) {
		var key = nameKey(name);
		if (named[key]) return named[key];
		var found = [];
		var add = function (container) {
			var names = container.mailboxes.name();
			for (var n = 0; n < names.length; n++) {
				if (nameKey(names[n]) === key) found.push(container.mailboxes[n]);
			}
		};
		try { add(Mail); } catch (error) {}
		var accounts = [];
		try { accounts = Mail.accounts(); } catch (error) {}
		for (var a = 0; a < accounts.length; a++) {
			try { add(accounts[a]); } catch (error) {}
		}
		named[key] = found;
		return found;
	}
	var marked = 0, already = 0, missing = 0, skipped = 0;
	for (var i = 0; i < args.messages.length; i++) {
		var ref = args.messages[i];
		// Never relaunch Mail: an Apple event to a Mail that quit meanwhile would start it again.
		if (late() || !Mail.running()) { skipped++; continue; }
		if (typeof ref.mailId !== 'number') { missing++; continue; }
		var want = idKey(ref.messageId);
		var boxes = ref.mailbox ? namedList(ref.mailbox) : inboxList();
		var done = false;
		for (var b = 0; b < boxes.length && !done; b++) {
			var message;
			try {
				message = boxes[b].messages.byId(ref.mailId);
				// Never touch a different message: Mail ids are not Message-IDs.
				if (want === '' || idKey(message.messageId()) !== want) continue;
			} catch (error) {
				continue;
			}
			// Gone between the two events (a rule, another device): count it missing, go on.
			try {
				if (message.readStatus()) {
					already++;
				} else {
					message.readStatus = true;
					marked++;
				}
				done = true;
			} catch (error) {
				break;
			}
		}
		if (!done) missing++;
	}
	return JSON.stringify({ running: true, marked: marked, already: already, missing: missing, skipped: skipped });
}
`

/** `osascript` argv: JavaScript language, the script inline, then its one JSON argument. */
export function mailMarkReadOsascriptArgs(args: MailMarkReadArgs): string[] {
	return ['-l', 'JavaScript', '-e', MAIL_MARK_READ_SCRIPT, '--', JSON.stringify(args)]
}

export type MailMarkReadResult = { ok: true; output: MailMarkReadOutput } | { ok: false; detail: string }

function parseOutput(stdout: string): MailMarkReadOutput | null {
	try {
		const value = JSON.parse(stdout) as Record<string, unknown>
		if (value?.running === false) return { running: false }
		if (value?.running !== true) return null
		const count = (key: string) => {
			const n = value[key]
			return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
		}
		const marked = count('marked')
		const already = count('already')
		const missing = count('missing')
		const skipped = count('skipped')
		if (marked === null || already === null || missing === null || skipped === null) return null
		return { running: true, marked, already, missing, skipped }
	} catch {
		return null
	}
}

/** Runs the mark-read script once for the given messages. Never throws. */
export async function markMailMessagesRead(
	messages: SignalMailMessageRef[],
	run: SignalCommandRunner = defaultSignalCommandRunner,
): Promise<MailMarkReadResult> {
	const refs = messages
		.slice(0, SIGNAL_MAIL_MESSAGES_MAX)
		.map(({ messageId, mailId, mailbox }) => ({ messageId, mailId, mailbox }))
	let stdout: string
	try {
		const answer = await run(
			'osascript',
			mailMarkReadOsascriptArgs({ messages: refs, budgetMs: MAIL_MARK_READ_BUDGET_MS }),
			{
				timeout: MAIL_MARK_READ_TIMEOUT_MS,
				maxBuffer: 64 * 1024,
				env: process.env,
				// osascript waiting on an Apple event may not stop at SIGTERM.
				killSignal: 'SIGKILL',
			},
		)
		stdout = answer.stdout
	} catch (error) {
		const health = classifyOsascriptFailure(error)
		return { ok: false, detail: oneLine(health.detail ?? 'Mail did not answer', SIGNAL_LIMITS.detail) }
	}
	const output = parseOutput(stdout)
	return output ? { ok: true, output } : { ok: false, detail: 'Mail returned an unreadable answer' }
}

/**
 * Whether closing this thread marks its mail read: a mail thread (incl. Sentry alert mail) Jakub
 * closed himself (the desktop `d`, the phone), or one he handed to the dispatcher (`managed`) that
 * an agent closed. An agent closing one of Jakub's own threads leaves Mail alone: he may not have
 * seen it yet.
 */
export function closeMarksMailRead(thread: SignalThread, by: SignalCloser, before?: SignalThread | null): boolean {
	if (thread.source !== 'mail' || thread.state !== 'done') return false
	if (by === 'jakub') return true
	// Handed over before this request: an agent cannot claim and close Jakub's thread in one go.
	return thread.owner === 'managed' && (before ?? thread).owner === 'managed'
}

export interface MailReadOnCloseDeps {
	/** Where the closed thread's messages are (the store's `mailMessages`). */
	messagesOf: (threadId: number) => SignalMailMessageRef[]
	/** Whether the thread is still done when its job starts (Jakub may reopen it with `t` meanwhile). */
	stillClosed: (threadId: number) => boolean
	run?: SignalCommandRunner
	now?: () => Date
	/** Test seam: called after each job settles (null result = nothing sent to Mail). */
	onSettled?: (threadId: number, result: MailMarkReadResult | null) => void
}

/**
 * The route hook: queues a closed mail thread's messages to be marked read, one Mail job at a
 * time. `closed` returns at once and never throws.
 */
export class MailReadOnClose {
	private chain: Promise<void> = Promise.resolve()
	private pending = 0

	constructor(
		private readonly config: Pick<HelmConfig, 'signals'>,
		private readonly deps: MailReadOnCloseDeps,
	) {}

	/** The thread just moved to done; `by` is who closed it, `before` the thread as it was. */
	closed(thread: SignalThread, by: SignalCloser, before?: SignalThread | null): void {
		try {
			const settings = this.config.signals.mail
			if (!settings.enabled || !settings.markReadOnDone) return
			if (!closeMarksMailRead(thread, by, before)) return
			const fresh = (this.deps.now?.() ?? new Date()).getTime() - MAIL_MARK_READ_FRESH_MS
			const all = this.deps.messagesOf(thread.id)
			const messages = all.filter(ref => !ref.seenAt || Date.parse(ref.seenAt) <= fresh)
			if (messages.length < all.length) {
				log.info('signals', `Mail: signal #${thread.id} has mail that just arrived; left unread`)
			}
			if (messages.length === 0) return
			if (this.pending >= MAIL_MARK_READ_QUEUE_MAX) {
				log.warn('signals', `Mail: not marking signal #${thread.id} read, too many waiting`)
				return
			}
			this.pending++
			this.chain = this.chain.then(() => this.mark(thread.id, messages))
		} catch (error) {
			log.warn('signals', `Mail: could not queue signal #${thread.id} to be marked read`, error)
		}
	}

	/** Resolves once every queued job has settled (tests, shutdown). */
	idle(): Promise<void> {
		return this.chain
	}

	private async mark(threadId: number, messages: SignalMailMessageRef[]): Promise<void> {
		let result: MailMarkReadResult | null = null
		try {
			if (!this.deps.stillClosed(threadId)) {
				log.info('signals', `Mail: signal #${threadId} was reopened; not marking it read`)
				return
			}
			result = await markMailMessagesRead(messages, this.deps.run)
			if (!result.ok) {
				log.warn('signals', `Mail: marking signal #${threadId} read failed: ${result.detail}`)
			} else if (!result.output.running) {
				log.warn('signals', `Mail: signal #${threadId} not marked read, Mail is not running`)
			} else {
				const { marked, already, missing, skipped } = result.output
				const rest = missing + skipped
				const line = `Mail: signal #${threadId} marked read (${marked} marked, ${already} already read${rest > 0 ? `, ${rest} not found` : ''})`
				if (marked === 0 && already === 0) log.warn('signals', line)
				else log.info('signals', line)
			}
		} catch (error) {
			log.warn('signals', `Mail: marking signal #${threadId} read failed`, error)
		} finally {
			this.pending--
			this.deps.onSettled?.(threadId, result)
		}
	}
}
