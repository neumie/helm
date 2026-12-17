#!/usr/bin/env node

import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { postToDaemon, resolveBaseUrl } from './daemon-http.js'
import { runDispatcherProcess } from './dispatcher.js'
import { runDockProcess } from './dock.js'
import { runDoctorCli } from './doctor.js'
import { runEditCli } from './edit.js'
import { runEventsProcess } from './events.js'
import { STDERR_LOG, STDOUT_LOG, getPid, isLoaded, load, unload } from './launchd.js'
import { runOpenCli } from './open.js'
import { runReviewCli } from './review.js'
import { runSignalProcess } from './signal.js'
import { runSlackProcess } from './slack.js'
import { runTermCli } from './term.js'
import { runDesktopCli, runFdaCli, runSigningCli, runTerminalHostCli } from './terminal-host.js'
import { runTopicProcess } from './topic.js'

// Re-exported for existing callers/tests; the helpers live in the side-effect-free daemon-http.ts.
export { postToDaemon, resolveBaseUrl }

const HELP = `Usage: helm <command>

Commands:
  start    Start the Helm daemon
  stop     Stop the Helm daemon
  status   Show daemon status
  logs     Tail daemon logs (--err for stderr)
  add      Create queued Item(s)
  ingest   File a self-contained task (email, note, …) into a project
  open     Show files read-only in the Helm desktop (helm open FILE…)
  edit     Iterate on a document with your running agent (helm edit FILE)
  term     Open a terminal in the Helm desktop, running a command (helm term open/ls)
  review   Legacy advanced document-connection commands
  dock     Agent dock: Claude sessions (Okena, Helm terminals) that need you (watch/ls/show)
  signal   Signals: GitHub, Mail and agent asks that want you (ls/show/add/done/set/note/watch/poll)
  topic    Topics: long-running work, its state, questions, decisions, links, screenshots and live pages (ls/show/add/set/ask/decide/link/attach/log)
  dispatcher  Where the dispatcher agent runs, for topic briefs from Helm (here/set/show/clear)
  events   Live events: block until a Topic answer, decision or Signals reply arrives (wait/tail)
  slack    Slack: connect, read, send and react (connect/status/user/read/send/react)
  doctor   Where terminals get file access from: signing, terminal host, Helm.app, TCC (--probe, --json)
  fda      Install the terminal host and Helm.app with their own Full Disk Access (fda install)
  terminal-host  The LaunchAgent that starts terminals with its own Full Disk Access (install/enable/disable/status/uninstall)
  desktop  Helm.app, the signed desktop app bun run start launches (install/status)
  signing  Helm's own code-signing certificate, in its own keychain (setup [--force])
  help     Show this help message`

const INGEST_HELP = `Usage: helm ingest --project <slug> --title <title> [options]

File a self-contained task — an email, a Markdown note, anything tied to a
project — into Helm. Posts to the RUNNING daemon's /api/items/ingest, so it
works from ANY directory (no helm.config.json needed) and any agent can use it.
The task lands in Inbox with a security-aware assessment; you approve it into
Queue, then it solves with its attachments available to the agent.

Required:
  --project <slug>        Helm project slug
  --title <title>         Short task title

Options:
  --body <text>           Task description (inline)
  --body-file <path>      Read the description from a file (markdown/text)
  --attach <path>         Attach a file (repeatable; max 20, 25MB total)
  --meta <key=value>      Add a metadata line (repeatable, e.g. --meta From=a@b.com)
  --source-label <label>  Provenance label shown as the source (default: Manual)
  --external-id <id>      Idempotency key — re-ingesting the same id returns the
                          existing Item instead of a duplicate
  --source-url <url>      http(s) link back to the original
  --url <baseUrl>         Daemon base URL (default: $HELM_URL or http://localhost:7474)`

const ADD_HELP = `Usage: helm add <kind> [options]

Create queued Item(s) by POSTing to the RUNNING daemon's /api/items. Like
\`helm ingest\`, it is a thin HTTP client: it works from ANY directory (no
helm.config.json needed), the daemon owns the DB and wakes its own queue, and
any agent can call it. The daemon must be running (\`helm start\`).

Kinds:
  solve    Requires --project, --title, --prompt
  loop    Requires --project, --title, --prd-path

Common options:
  --project <slug>        Project slug
  --title <title>         Item title
  --base-ref <ref>        Git ref to branch from
  --base-item <id>        Existing Item branch to branch from
  --spawner <name>        Planning Spawner preference
  --parallelism <n>       Number of sibling Items to create
  --url <baseUrl>         Daemon base URL (default: $HELM_URL or http://localhost:7474)

Loop options:
  --prd-path <path>       PRD path
  --mode <once|afk>       Loop mode
  --provider <name>       claude or codex
  --model <model>         Agent model
  --effort <effort>       Agent effort
  --iterations <n>        AFK iterations
  --no-oversee            Disable overseer`

function start(): void {
	try {
		load()
		console.log('Helm daemon started.')
		console.log(`Logs: ${STDOUT_LOG}`)
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : err}`)
		process.exit(1)
	}
}

function stop(): void {
	try {
		unload()
		console.log('Helm daemon stopped.')
	} catch (err) {
		console.error(`Error: ${err instanceof Error ? err.message : err}`)
		process.exit(1)
	}
}

function status(): void {
	if (!isLoaded()) {
		console.log('Helm is not running.')
		process.exit(1)
	}
	const pid = getPid()
	console.log(`Helm is running.${pid ? ` (PID: ${pid})` : ''}`)
}

function logs(): void {
	const useStderr = process.argv.includes('--err')
	const logFile = useStderr ? STDERR_LOG : STDOUT_LOG

	if (!existsSync(logFile)) {
		console.error(`Log file not found: ${logFile}`)
		console.error('Has Helm been started at least once?')
		process.exit(1)
	}

	try {
		execSync(`tail -f "${logFile}"`, { stdio: 'inherit' })
	} catch {
		// User hit Ctrl+C to exit tail — expected
	}
}

function optionValue(args: string[], name: string): string | undefined {
	const idx = args.indexOf(name)
	if (idx === -1) return undefined
	const value = args[idx + 1]
	if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`)
	return value
}

function optionValueAny(args: string[], names: string[]): string | undefined {
	for (const name of names) {
		const value = optionValue(args, name)
		if (value !== undefined) return value
	}
	return undefined
}

/** Collect every value for a repeatable option (e.g. --attach a --attach b). */
function optionValues(args: string[], name: string): string[] {
	const out: string[] = []
	for (let i = 0; i < args.length; i++) {
		if (args[i] !== name) continue
		const value = args[i + 1]
		if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`)
		out.push(value)
		i++
	}
	return out
}

function requiredOption(args: string[], name: string): string {
	const value = optionValue(args, name)
	if (!value) throw new Error(`Missing required option: ${name}`)
	return value
}

function positiveIntegerOption(args: string[], name: string): number | undefined {
	const value = optionValue(args, name)
	if (value === undefined) return undefined
	const parsed = Number(value)
	if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`)
	return parsed
}

function enumOption<T extends string>(args: string[], name: string, allowed: readonly T[]): T | undefined {
	const value = optionValue(args, name)
	if (value === undefined) return undefined
	if (!allowed.includes(value as T)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`)
	return value as T
}

/**
 * Map `helm add <kind> …` args to a POST /api/items payload. Undefined optional
 * fields drop out of the JSON, so the route's strict schema accepts the body; the
 * daemon (not the CLI) validates spawner installs and creates the rows. Kept thin
 * on purpose — the daemon is the single owner of Item creation.
 */
function buildAddPayload(args: string[]): Record<string, unknown> {
	const kind = args[0]
	if (kind !== 'solve' && kind !== 'loop') {
		throw new Error(`Unknown Item kind: ${kind}`)
	}
	const common = {
		title: requiredOption(args, '--title'),
		projectSlug: requiredOption(args, '--project'),
		baseRef: optionValue(args, '--base-ref'),
		baseItemId: optionValue(args, '--base-item'),
		spawner: optionValue(args, '--spawner'),
		parallelism: positiveIntegerOption(args, '--parallelism'),
	}
	if (kind === 'solve') {
		return { kind, ...common, prompt: requiredOption(args, '--prompt') }
	}
	return {
		kind,
		...common,
		prdPath: optionValueAny(args, ['--prd-path', '--prd']) ?? requiredOption(args, '--prd-path'),
		mode: enumOption(args, '--mode', ['once', 'afk'] as const),
		provider: enumOption(args, '--provider', ['claude', 'codex'] as const),
		model: optionValue(args, '--model'),
		effort: optionValue(args, '--effort'),
		iterations: positiveIntegerOption(args, '--iterations'),
		noOversee: args.includes('--no-oversee') ? true : undefined,
	}
}

async function add(): Promise<void> {
	const args = process.argv.slice(3)
	if (args.includes('--help') || args.includes('-h') || args.length === 0) {
		console.log(ADD_HELP)
		process.exit(args.length === 0 ? 1 : 0)
	}

	const payload = buildAddPayload(args)
	const baseUrl = resolveBaseUrl(args)
	const data = await postToDaemon<{ id: string } | Array<{ id: string }>>(baseUrl, '/api/items', payload)
	const items = Array.isArray(data) ? data : [data]
	const noun = items.length === 1 ? 'Item' : 'Items'
	console.log(`Created ${items.length} ${String(payload.kind)} ${noun}: ${items.map(item => item.id).join(', ')}`)
	// The daemon is API-only — there is no dashboard at baseUrl; the Helm app is the UI.
	console.log(items.length === 1 ? 'Track it in Helm.' : 'Track them in Helm.')
}

async function ingest(): Promise<void> {
	const args = process.argv.slice(3)
	if (args.includes('--help') || args.includes('-h') || args.length === 0) {
		console.log(INGEST_HELP)
		process.exit(args.length === 0 ? 1 : 0)
	}

	const project = requiredOption(args, '--project')
	const title = requiredOption(args, '--title')
	const bodyFile = optionValue(args, '--body-file')
	const body = bodyFile ? readFileSync(bodyFile, 'utf-8') : optionValue(args, '--body')

	const attachments = optionValues(args, '--attach').map(path => ({
		name: basename(path),
		dataBase64: readFileSync(path).toString('base64'),
	}))

	const metadata: Record<string, string> = {}
	for (const entry of optionValues(args, '--meta')) {
		const eq = entry.indexOf('=')
		if (eq === -1) throw new Error(`--meta must be key=value: ${entry}`)
		metadata[entry.slice(0, eq)] = entry.slice(eq + 1)
	}

	const source: { label: string; externalId?: string; url?: string } = {
		label: optionValue(args, '--source-label') ?? 'Manual',
	}
	const externalId = optionValue(args, '--external-id')
	if (externalId) source.externalId = externalId
	const sourceUrl = optionValue(args, '--source-url')
	if (sourceUrl) source.url = sourceUrl

	const payload = {
		projectSlug: project,
		title,
		...(body ? { body } : {}),
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
		source,
		...(attachments.length > 0 ? { attachments } : {}),
	}

	const baseUrl = resolveBaseUrl(args)
	const item = await postToDaemon<{ id: string; status: string }>(baseUrl, '/api/items/ingest', payload)
	console.log(`Ingested into ${project}: ${item?.id} (${item?.status})`)
	// The daemon is API-only — deep-link into the Helm app instead of baseUrl.
	console.log(item?.id ? `Review and approve it in Helm (helm://item/${item.id}).` : 'Review and approve it in Helm.')
}

const command = process.argv[2]

switch (command) {
	case 'start':
		start()
		break
	case 'stop':
		stop()
		break
	case 'status':
		status()
		break
	case 'logs':
		logs()
		break
	case 'add':
		add().catch(err => {
			console.error(`Error: ${err instanceof Error ? err.message : err}`)
			process.exit(1)
		})
		break
	case 'ingest':
		ingest().catch(err => {
			console.error(`Error: ${err instanceof Error ? err.message : err}`)
			process.exit(1)
		})
		break
	case 'open':
	case 'edit':
	case 'review':
		;(command === 'open'
			? runOpenCli(process.argv.slice(3)).then(code => {
					process.exitCode = code
				})
			: (command === 'edit' ? runEditCli : runReviewCli)(process.argv.slice(3))
		).catch(error => {
			console.error(
				error instanceof Error && !/ZodError|ENOENT|EACCES/.test(error.message)
					? error.message.slice(0, 400)
					: `Document editing unavailable. Run helm ${command} help; an updated Helm desktop must be running.`,
			)
			process.exitCode = 1
		})
		break
	case 'term':
		runTermCli(process.argv.slice(3)).then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	case 'dock':
	case 'signal':
		;(command === 'dock' ? runDockProcess : runSignalProcess)(process.argv.slice(3)).then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	case 'dispatcher':
		runDispatcherProcess(process.argv.slice(3)).then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	case 'topic':
		runTopicProcess(process.argv.slice(3)).then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	case 'events':
		runEventsProcess(process.argv.slice(3)).then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	case 'slack':
		runSlackProcess(process.argv.slice(3)).catch(error => {
			console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
			process.exitCode = 1
		})
		break
	case 'doctor':
	case 'fda':
	case 'terminal-host':
	case 'desktop':
	case 'signing': {
		const args = process.argv.slice(3)
		const run =
			command === 'doctor'
				? runDoctorCli(args)
				: command === 'fda'
					? runFdaCli(args)
					: command === 'terminal-host'
						? runTerminalHostCli(args)
						: command === 'desktop'
							? runDesktopCli(args)
							: runSigningCli(args)
		run.then(
			code => {
				process.exitCode = code
			},
			error => {
				console.error(`Error: ${error instanceof Error ? error.message.slice(0, 400) : error}`)
				process.exitCode = 1
			},
		)
		break
	}
	case 'help':
	case '--help':
	case '-h':
	case undefined:
		console.log(HELP)
		break
	default:
		console.error(`Unknown command: ${command}`)
		console.log(HELP)
		process.exit(1)
}
