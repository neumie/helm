// Snoozed topics come back by themselves: every minute (and once at start) the waker asks the store for the
// ones whose time has come (TopicStore.wakeDue). Each goes back to active with a history line and a
// `topic.status` live event by `helm`, so a dispatcher waiting on topic.status hears it. A question for
// Jakub on a snoozed topic wakes it at once inside its own write (TopicStore.ask), not here.
import { log } from '../util/logger.js'
import type { TopicStore } from './store.js'

export const SNOOZE_CHECK_MS = 60_000

export interface TopicSnoozeWakerOptions {
	/** Called with each woken topic's slug (the vault mirror); must not throw or wait. */
	onWoken?: (slug: string) => void
	intervalMs?: number
	now?: () => Date
}

export class TopicSnoozeWaker {
	private timer: NodeJS.Timeout | null = null

	constructor(
		private readonly store: () => TopicStore,
		private readonly options: TopicSnoozeWakerOptions = {},
	) {}

	start(): void {
		if (this.timer) return
		this.tick()
		this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? SNOOZE_CHECK_MS)
		this.timer.unref()
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer)
		this.timer = null
	}

	/** One check; never throws (a failed check is retried by the next one). */
	tick(): string[] {
		try {
			const woken = this.store().wakeDue(this.options.now?.() ?? new Date())
			for (const slug of woken) {
				log.info('topics', `${slug} is back from snooze`)
				try {
					this.options.onWoken?.(slug)
				} catch {
					// The wake is committed; the mirror never fails it.
				}
			}
			return woken
		} catch (err) {
			log.warn('topics', `Snooze check failed: ${err instanceof Error ? err.message : String(err)}`)
			return []
		}
	}
}
