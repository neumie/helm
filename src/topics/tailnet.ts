// Jakub's own tailnet for the topic embed allowlist (docs/plans/topics/visuals.md §3): `*.<tailnet>.ts.net`, the
// MagicDNS suffix `tailscale status --json` reports. Never every `*.ts.net`: anyone can publish a page under
// `<machine>.<their tailnet>.ts.net` with Tailscale Funnel. Read asynchronously (never on a route), at start and then
// every few minutes; a failed read keeps the last suffix (Tailscale restarting does not drop the tailnet) and no
// Tailscale means no tailnet entry (Settings → Topics → Embed hosts can still name one).

import { execFile } from 'node:child_process'
import { tailnetSuffix } from './embed-policy.js'

/** Where the Tailscale CLI lives on a Mac (Homebrew, the App Store app), then whatever PATH finds. */
export const TAILSCALE_CANDIDATES: readonly string[] = [
	'/opt/homebrew/bin/tailscale',
	'/usr/local/bin/tailscale',
	'/Applications/Tailscale.app/Contents/MacOS/Tailscale',
	'tailscale',
]

const READ_TIMEOUT_MS = 5_000
const READ_EVERY_MS = 10 * 60_000
/** `status --json` with peers can be large on a big tailnet; the suffix sits near the top either way. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type RunCommand = (file: string, args: readonly string[]) => Promise<string>

const runCommand: RunCommand = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			[...args],
			{ timeout: READ_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		)
	})

/** The MagicDNS suffix in `tailscale status --json` output, or null. */
export function tailnetSuffixFromStatus(text: string): string | null {
	try {
		const status = JSON.parse(text) as { MagicDNSSuffix?: unknown; CurrentTailnet?: { MagicDNSSuffix?: unknown } }
		return tailnetSuffix(status.CurrentTailnet?.MagicDNSSuffix) ?? tailnetSuffix(status.MagicDNSSuffix)
	} catch {
		return null
	}
}

/** Asks each Tailscale CLI in turn; the first suffix wins. Null when none answers with one. */
export async function readTailnetSuffix(run: RunCommand = runCommand): Promise<string | null> {
	for (const file of TAILSCALE_CANDIDATES) {
		try {
			const suffix = tailnetSuffixFromStatus(await run(file, ['status', '--json', '--peers=false']))
			if (suffix !== null) return suffix
		} catch {
			// Not installed here, not running, or an older CLI: try the next one.
		}
	}
	return null
}

/** The tailnet embed entry, kept fresh in the background. */
export class TailnetEmbedHosts {
	private suffix: string | null = null
	private timer: ReturnType<typeof setInterval> | null = null
	private reading: Promise<void> | null = null

	constructor(
		private readonly read: () => Promise<string | null> = () => readTailnetSuffix(),
		private readonly every = READ_EVERY_MS,
	) {}

	/** `['*.<tailnet>.ts.net']` once Tailscale answered, else `[]`. */
	hosts(): string[] {
		return this.suffix === null ? [] : [`*.${this.suffix}`]
	}

	/** Reads now and then every few minutes (unref'd). */
	start(): Promise<void> {
		if (this.timer === null) {
			this.timer = setInterval(() => void this.refresh(), this.every)
			this.timer.unref?.()
		}
		return this.refresh()
	}

	stop(): void {
		if (this.timer !== null) clearInterval(this.timer)
		this.timer = null
	}

	refresh(): Promise<void> {
		if (this.reading) return this.reading
		this.reading = this.read()
			.then(
				suffix => {
					if (suffix !== null) this.suffix = suffix
				},
				() => {},
			)
			.finally(() => {
				this.reading = null
			})
		return this.reading
	}
}
