// `helm events`: block on the daemon's live event feed (`GET /api/events`, Server-Sent Events) until
// something an agent waits for happens: Jakub answered a Topic question, someone else wrote a
// decision, Jakub replied to a Signals ask. `wait` exits the moment the first matching event arrives,
// so a background job (the dispatcher) wakes up at once; `tail` prints them as they come. A dropped
// connection reconnects silently from the last event seen; `--cursor-file` keeps that cursor between
// calls so nothing is lost. A thin client of the RUNNING daemon. docs/live-events.md.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { oneLine } from '../agent-dock/text.js'
import {
	LIVE_SSE,
	type LiveEvent,
	type LiveEventFilter,
	type LiveSseReady,
	SseParser,
	commaList,
	liveEventMatches,
	liveEventQuery,
	parseLiveEvent,
	validKindPattern,
} from '../events/contract.js'
import { daemonBaseUrl } from './daemon-http.js'

export const EVENTS_HELP = `Usage: helm events <wait|tail> [options]

Live events from the running Helm daemon, pushed the moment they happen
(Server-Sent Events from GET /api/events): Topic answers, decisions and notes,
Jakub's replies to Signals asks, new Signals that need him.

Commands:
  wait     Block until the first matching event, print it and the new cursor,
           exit 0. Exit 3 on --timeout. Reconnects silently when the daemon
           restarts or the connection drops.
  tail     Print every matching event as it comes (Ctrl-C to stop)
  help     Show this help

Options:
  --since ID          Start after event ID (default: --cursor-file, else now)
  --cursor-file F     Read the cursor from F and write the new one back (after
                      the printed event; on timeout, after the events skipped)
  --kinds K,K         Only these kinds; a family matches all of it (topic,
                      signal.*): ${'topic.created topic.question topic.answer topic.drop topic.decision topic.note topic.next topic.state topic.status topic.link topic.delivery signal.new signal.reply signal.done'}
  --not-by NAME       Skip events NAME wrote (repeatable, comma list; accents
                      and case ignored: dispecer = dispečer)
  --topic SLUG        Only this topic
  --question N        Only this Topic question
  --signal N          Only this Signals thread
  --terminal ID       Only events bound to this Okena terminal
  --timeout SEC       wait: give up after SEC seconds (exit 3)
  --json              One JSON object per event ({"event", "since"})
  --url <baseUrl>     Daemon base URL (default: $HELM_URL or http://localhost:7474)

Examples:
  helm events wait --kinds topic.answer,topic.drop,topic.decision,signal.reply \\
    --not-by dispecer --cursor-file ~/.helm/dispatcher.cursor
  helm events wait --topic udrzba --question 4 --kinds topic.answer,topic.drop
  helm events tail --json
`

export interface EventsCliDeps {
	out(line: string): void | Promise<void>
	err(line: string): void
	env?: NodeJS.ProcessEnv
	fetch?: typeof fetch
	/** Reconnect backoff sleep; tests make it instant. */
	sleep?(ms: number, signal: AbortSignal): Promise<void>
	/** Aborting it ends `tail`/`wait` (Ctrl-C); the process wiring passes SIGINT/SIGTERM. */
	signal?: AbortSignal
	/** No bytes for this long (heartbeats come every 15 s) → the connection is dead: reconnect. */
	silenceMs?: number
}

class UsageError extends Error {}

const VALUE_OPTIONS = new Set([
	'--since',
	'--cursor-file',
	'--kinds',
	'--kind',
	'--not-by',
	'--topic',
	'--question',
	'--signal',
	'--terminal',
	'--timeout',
	'--url',
])
const MULTI_OPTIONS = new Set(['--kinds', '--kind', '--not-by'])
const FLAG_OPTIONS = new Set(['--json', '--help', '-h'])

interface ParsedArgs {
	values: Map<string, string>
	multi: Map<string, string[]>
	flags: Set<string>
	positional: string[]
}

function parseArgs(args: string[]): ParsedArgs {
	const values = new Map<string, string>()
	const multi = new Map<string, string[]>()
	const flags = new Set<string>()
	const positional: string[] = []
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string
		if (FLAG_OPTIONS.has(arg)) flags.add(arg)
		else if (VALUE_OPTIONS.has(arg)) {
			const value = args[++index]
			if (value === undefined || value.startsWith('--')) throw new UsageError(`Expected a value for ${arg}`)
			if (MULTI_OPTIONS.has(arg)) {
				const key = arg === '--kind' ? '--kinds' : arg
				multi.set(key, [...(multi.get(key) ?? []), value])
			} else {
				if (values.has(arg)) throw new UsageError(`${arg} given twice`)
				values.set(arg, value)
			}
		} else if (arg.startsWith('--')) throw new UsageError(`Unknown events option: ${arg}`)
		else positional.push(arg)
	}
	return { values, multi, flags, positional }
}

function idOption(parsed: ParsedArgs, name: string, allowZero = false): number | undefined {
	const raw = parsed.values.get(name)?.replace(/^#/, '')
	if (raw === undefined) return undefined
	if (!/^\d{1,15}$/.test(raw) || (!allowZero && Number(raw) === 0))
		throw new UsageError(`${name}: a ${allowZero ? 'non-negative' : 'positive'} number (got ${oneLine(raw, 40)})`)
	return Number(raw)
}

export function eventFilter(parsed: ParsedArgs): LiveEventFilter {
	const filter: LiveEventFilter = {}
	const kinds = commaList(parsed.multi.get('--kinds') ?? [])
	const bad = kinds.find(kind => !validKindPattern(kind))
	if (bad !== undefined) throw new UsageError(`--kinds: unknown kind ${oneLine(bad, 40)} (see helm events help)`)
	if (kinds.length) filter.kinds = kinds
	const notBy = commaList(parsed.multi.get('--not-by') ?? [])
	if (notBy.length) filter.notBy = notBy
	const topic = parsed.values.get('--topic')?.trim()
	if (topic) filter.topic = topic
	const question = idOption(parsed, '--question')
	if (question !== undefined) filter.question = question
	const signal = idOption(parsed, '--signal')
	if (signal !== undefined) filter.signal = signal
	const terminal = parsed.values.get('--terminal')?.trim()
	if (terminal) filter.terminal = terminal.toLowerCase()
	return filter
}

/** The cursor in a cursor file (a bare id, or `{"since": id}`); undefined when missing/unreadable. */
export async function readCursorFile(path: string): Promise<number | undefined> {
	let text: string
	try {
		text = (await readFile(path, 'utf8')).slice(0, 200).trim()
	} catch {
		return undefined
	}
	let value: unknown = text
	if (text.startsWith('{')) {
		try {
			value = (JSON.parse(text) as { since?: unknown }).since
		} catch {
			return undefined
		}
	}
	const n =
		typeof value === 'number'
			? value
			: typeof value === 'string' && /^\d{1,15}$/.test(value)
				? Number(value)
				: Number.NaN
	return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/** Write the cursor atomically (temp file + rename), creating the folder. */
export async function writeCursorFile(path: string, since: number): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	const tmp = `${path}.${process.pid}.tmp`
	await writeFile(tmp, `${since}\n`, { mode: 0o600 })
	await rename(tmp, path)
}

const BIDI = /[‎‏‪-‮⁦-⁩]/g
const safe = (text: string | null | undefined, max = 200) => oneLine((text ?? '').replace(BIDI, ''), max)

/** One event as text: a head line, then the text indented. */
export function eventLines(event: LiveEvent): string[] {
	const where = [
		event.topic ? `topic ${safe(event.topic, 60)}` : '',
		event.question !== null ? `question #${event.question}` : '',
		event.signal !== null ? `signal #${event.signal}` : '',
		event.terminal ? `terminal ${safe(event.terminal, 40)}` : '',
	]
		.filter(Boolean)
		.join(' · ')
	const head = `#${event.id} ${event.at.slice(0, 16).replace('T', ' ')} ${event.kind}${where ? ` · ${where}` : ''} · by ${safe(event.author, 80)}`
	const body = event.text
		.replace(BIDI, '')
		.split(/\r\n|[\n\r\u2028\u2029]/)
		.slice(0, 60)
		.map(line => `  ${oneLine(line, 400)}`)
	const detail = Object.entries(event.detail)
		.filter(([, value]) => value !== null && value !== '' && value !== false)
		.map(([key, value]) => `${key}=${safe(String(value), 120)}`)
		.join(' ')
	return [head, ...body, ...(detail ? [`  (${detail})`] : [])]
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		if (signal.aborted) return resolve()
		const timer = setTimeout(done, ms)
		function done() {
			clearTimeout(timer)
			signal.removeEventListener('abort', done)
			resolve()
		}
		signal.addEventListener('abort', done, { once: true })
	})
}

const BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const
const DEFAULT_SILENCE_MS = 45_000

type StreamEnd = 'match' | 'stopped' | 'dropped'

export async function runEventsCli(args: string[], deps: EventsCliDeps): Promise<number> {
	let parsed: ParsedArgs
	try {
		parsed = parseArgs(args)
	} catch (error) {
		deps.err(`${(error as Error).message}\nRun helm events help.`)
		return 2
	}
	const command = parsed.positional[0] ?? 'help'
	if (command === 'help' || parsed.flags.has('--help') || parsed.flags.has('-h')) {
		await deps.out(EVENTS_HELP.trimEnd())
		return 0
	}
	if (command !== 'wait' && command !== 'tail') {
		deps.err(`Unknown events command: ${oneLine(command, 40)}\nRun helm events help.`)
		return 2
	}
	if (parsed.positional.length > 1) {
		deps.err(`Unexpected argument: ${oneLine(parsed.positional[1] ?? '', 40)}\nRun helm events help.`)
		return 2
	}

	let filter: LiveEventFilter
	let since: number | undefined
	let timeoutMs: number | undefined
	const cursorFile = parsed.values.get('--cursor-file')
	try {
		filter = eventFilter(parsed)
		since = idOption(parsed, '--since', true)
		const timeout = parsed.values.get('--timeout')
		if (timeout !== undefined) {
			if (command !== 'wait') throw new UsageError('--timeout is for wait')
			const seconds = Number(timeout)
			if (!/^\d+(\.\d+)?$/.test(timeout) || !Number.isFinite(seconds) || seconds <= 0)
				throw new UsageError('--timeout: seconds, more than 0')
			timeoutMs = Math.min(seconds * 1000, 2 ** 31 - 1)
		}
	} catch (error) {
		deps.err(`${(error as Error).message}\nRun helm events help.`)
		return 2
	}
	if (since === undefined && cursorFile !== undefined) since = await readCursorFile(cursorFile)

	const env = deps.env ?? process.env
	const base = daemonBaseUrl(parsed.values.get('--url'), env)
	const doFetch = deps.fetch ?? globalThis.fetch
	const sleep = deps.sleep ?? defaultSleep
	const silenceMs = deps.silenceMs ?? DEFAULT_SILENCE_MS
	const json = parsed.flags.has('--json')

	const stop = new AbortController()
	const onOuter = () => stop.abort()
	deps.signal?.addEventListener('abort', onOuter, { once: true })
	if (deps.signal?.aborted) stop.abort()
	let timedOut = false
	const timer =
		timeoutMs === undefined
			? null
			: setTimeout(() => {
					timedOut = true
					stop.abort()
				}, timeoutMs)

	/** The newest event id the stream has read (matching or not); null until the first connect. */
	let cursor: number | null = since ?? null
	let lastProblem: string | null = null
	let failures = 0

	const saveCursor = async (value: number) => {
		if (cursorFile === undefined) return
		try {
			await writeCursorFile(cursorFile, value)
		} catch (error) {
			deps.err(`Could not write the cursor file: ${oneLine((error as Error).message, 200)}`)
		}
	}

	const emit = async (event: LiveEvent) => {
		if (json) await deps.out(JSON.stringify({ event, since: event.id }))
		else for (const line of eventLines(event)) await deps.out(line)
	}

	/** One connection: reads until a match (wait), a stop, or the connection drops. */
	const connect = async (): Promise<StreamEnd | { fatal: string; code: number }> => {
		const conn = new AbortController()
		const onStop = () => conn.abort()
		stop.signal.addEventListener('abort', onStop, { once: true })
		let watchdog: NodeJS.Timeout | null = null
		const feed = () => {
			if (watchdog) clearTimeout(watchdog)
			watchdog = setTimeout(() => {
				lastProblem = 'no heartbeat from the daemon'
				conn.abort()
			}, silenceMs)
		}
		try {
			feed()
			let res: Response
			try {
				res = await doFetch(`${base}/api/events${liveEventQuery(filter, cursor ?? undefined)}`, {
					headers: { Accept: 'text/event-stream' },
					signal: conn.signal,
				})
			} catch (error) {
				if (stop.signal.aborted) return 'stopped'
				lastProblem = `daemon unreachable at ${base} (${oneLine((error as Error).message, 120)})`
				return 'dropped'
			}
			if (res.status === 400) {
				const text = await res.text().catch(() => '')
				let message = text
				try {
					message = String((JSON.parse(text) as { error?: unknown }).error ?? text)
				} catch {}
				return { fatal: `The daemon refused the filter: ${oneLine(message, 200)}`, code: 2 }
			}
			if (res.status === 404)
				return {
					fatal:
						'This Helm daemon has no live events (GET /api/events): it runs an older build. Restart it on the new build.',
					code: 1,
				}
			if (!res.ok || !res.body) {
				lastProblem = `daemon answered HTTP ${res.status}`
				await res.body?.cancel().catch(() => {})
				return 'dropped'
			}
			const parser = new SseParser()
			const decoder = new TextDecoder()
			const reader = res.body.getReader()
			try {
				for (;;) {
					let chunk: Awaited<ReturnType<typeof reader.read>>
					try {
						chunk = await reader.read()
					} catch {
						if (stop.signal.aborted) return 'stopped'
						lastProblem ??= 'the connection dropped'
						return 'dropped'
					}
					if (chunk.done) {
						lastProblem = 'the daemon closed the stream'
						return stop.signal.aborted ? 'stopped' : 'dropped'
					}
					feed()
					for (const message of parser.push(decoder.decode(chunk.value, { stream: true }))) {
						if (message.event === LIVE_SSE.ready) {
							failures = 0
							lastProblem = null
							try {
								const ready = JSON.parse(message.data) as LiveSseReady
								if (cursor === null && Number.isSafeInteger(ready.since)) cursor = ready.since
							} catch {}
						} else if (message.event === LIVE_SSE.gap) {
							deps.err(
								'Some events were pruned before they were read (the cursor is older than the oldest kept event); continuing.',
							)
						} else if (message.event === LIVE_SSE.ping) {
							try {
								const ping = JSON.parse(message.data) as { cursor?: unknown }
								if (Number.isSafeInteger(ping.cursor) && (ping.cursor as number) > (cursor ?? 0))
									cursor = ping.cursor as number
							} catch {}
						} else if (message.event === LIVE_SSE.event) {
							let event: LiveEvent | null = null
							try {
								event = parseLiveEvent(JSON.parse(message.data))
							} catch {}
							if (!event || (cursor !== null && event.id <= cursor)) continue
							cursor = event.id
							// The daemon filters too; checking again keeps an older daemon's extra events out.
							if (!liveEventMatches(event, filter)) continue
							await emit(event)
							if (command === 'wait') {
								if (!json) await deps.out(`since: ${event.id}`)
								await saveCursor(event.id)
								return 'match'
							}
							await saveCursor(event.id)
						}
					}
				}
			} finally {
				reader.cancel().catch(() => {})
			}
		} finally {
			if (watchdog) clearTimeout(watchdog)
			stop.signal.removeEventListener('abort', onStop)
			conn.abort()
		}
	}

	try {
		for (;;) {
			const end = await connect()
			if (typeof end === 'object') {
				deps.err(end.fatal)
				return end.code
			}
			if (end === 'match') return 0
			if (end === 'stopped' || stop.signal.aborted) break
			const wait = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)] as number
			failures += 1
			await sleep(wait, stop.signal)
			if (stop.signal.aborted) break
		}
		if (timedOut) {
			if (cursor !== null) await saveCursor(cursor)
			const tail = cursor !== null ? `since: ${cursor}` : 'since: unknown'
			if (json) await deps.out(JSON.stringify({ event: null, timeout: true, since: cursor, problem: lastProblem }))
			else await deps.out(`timeout${lastProblem && failures > 0 ? ` (${lastProblem})` : ''}; ${tail}`)
			return 3
		}
		return command === 'tail' ? 0 : 130
	} finally {
		if (timer) clearTimeout(timer)
		deps.signal?.removeEventListener('abort', onOuter)
	}
}

/** Process wiring for src/cli/helm.ts. */
export function runEventsProcess(args: string[]): Promise<number> {
	const controller = new AbortController()
	const onSignal = () => controller.abort()
	process.once('SIGINT', onSignal)
	process.once('SIGTERM', onSignal)
	return runEventsCli(args, {
		out: line =>
			new Promise<void>(resolve => {
				if (process.stdout.write(`${line}\n`)) resolve()
				else process.stdout.once('drain', () => resolve())
			}),
		err: line => process.stderr.write(`${line}\n`),
		signal: controller.signal,
	}).finally(() => {
		process.off('SIGINT', onSignal)
		process.off('SIGTERM', onSignal)
	})
}
