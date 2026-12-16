// `helm dispatcher`: tell Helm which terminal the dispatcher agent runs in, so a click on a topic in
// Helm's Topics column can ask it for a brief (app/src/topic-brief.ts). A thin client of the RUNNING
// daemon (`/api/dispatcher`, src/dispatcher/target.ts); never opens the DB.

import {
	type DispatcherTarget,
	type DispatcherTargetInput,
	detectDispatcherTarget,
	dispatcherTargetInputSchema,
	dispatcherTargetLabel,
} from '../dispatcher/target.js'
import { daemonBaseUrl, requestDaemon } from './daemon-http.js'

export const DISPATCHER_HELP = `Usage: helm dispatcher <command> [options]

Where the dispatcher agent runs. Helm's Topics column asks it for a brief on a
topic (what is being worked on, what is done, what waits for Jakub, what next)
by typing a request into that terminal, through the agent dock: typed in at
once when the agent is free, held until its turn ends while it works.

Commands:
  here         This terminal is the dispatcher's: run it inside the dispatcher's
               own Okena pane or Helm terminal (read from its environment).
  set          Name the terminal by hand: --okena UUID or --helm PROFILE:TERMINAL
  show         Where Helm thinks the dispatcher runs
  clear        Forget it: Helm's brief action turns off

Options:
  --name NAME  A label shown in Helm (here, set); default: none
  --json       show: print JSON
  --url URL    Daemon URL (default $HELM_URL or http://localhost:7474)
`

export interface DispatcherCliDeps {
	out(line: string): void | Promise<void>
	err(line: string): void
	env?: NodeJS.ProcessEnv
	fetch?: typeof fetch
}

class UsageError extends Error {}

const VALUE_OPTIONS = new Set(['--name', '--okena', '--helm', '--url'])
const FLAG_OPTIONS = new Set(['--json', '--help', '-h'])
const COMMAND_OPTIONS: Record<string, ReadonlySet<string>> = {
	here: new Set(['--name']),
	set: new Set(['--name', '--okena', '--helm']),
	show: new Set(['--json']),
	clear: new Set(),
}

function parseArgs(args: string[]) {
	const values = new Map<string, string>()
	const flags = new Set<string>()
	const positional: string[] = []
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string
		if (FLAG_OPTIONS.has(arg)) flags.add(arg)
		else if (VALUE_OPTIONS.has(arg)) {
			const value = args[++index]
			if (value === undefined || value.startsWith('--')) throw new UsageError(`Expected a value for ${arg}`)
			if (values.has(arg)) throw new UsageError(`${arg} given twice`)
			values.set(arg, value)
		} else if (arg.startsWith('-')) throw new UsageError(`Unknown dispatcher option: ${arg}`)
		else positional.push(arg)
	}
	return { values, flags, positional }
}

/** `--okena` / `--helm` → a target, validated like the daemon does. */
function manualTarget(values: Map<string, string>): DispatcherTargetInput {
	const okena = values.get('--okena')
	const helm = values.get('--helm')
	if ((okena === undefined) === (helm === undefined)) throw new UsageError('set: give exactly one of --okena or --helm')
	const raw =
		okena !== undefined
			? { kind: 'okena', terminal: okena }
			: { kind: 'helm', profile: helm?.split(':')[0], terminal: helm?.split(':').slice(1).join(':') }
	const parsed = dispatcherTargetInputSchema.safeParse(raw)
	if (!parsed.success)
		throw new UsageError(
			okena !== undefined
				? '--okena: an Okena terminal id (a UUID, okena term ls)'
				: '--helm: PROFILE:TERMINAL, e.g. work:904e2aed (helm term ls)',
		)
	return parsed.data
}

export async function runDispatcherCli(args: string[], deps: DispatcherCliDeps): Promise<number> {
	try {
		const parsed = parseArgs(args)
		const command = parsed.positional[0] ?? 'help'
		if (parsed.flags.has('--help') || parsed.flags.has('-h') || command === 'help') {
			await deps.out(DISPATCHER_HELP.trimEnd())
			return 0
		}
		const allowed = COMMAND_OPTIONS[command]
		if (!allowed) throw new UsageError(`Unknown dispatcher command: ${command}`)
		if (parsed.positional.length > 1) throw new UsageError(`helm dispatcher ${command} takes no arguments`)
		for (const name of [...parsed.values.keys(), ...parsed.flags])
			if (name !== '--url' && !allowed.has(name))
				throw new UsageError(`${name} does not apply to helm dispatcher ${command}`)
		const env = deps.env ?? process.env
		const base = daemonBaseUrl(parsed.values.get('--url'), env)
		const call = <T>(method: 'GET' | 'PUT' | 'DELETE', body?: unknown) =>
			requestDaemon<T>(method, base, '/api/dispatcher', { body, fetch: deps.fetch })
		const name = parsed.values.get('--name')

		switch (command) {
			case 'here':
			case 'set': {
				let target: DispatcherTargetInput
				if (command === 'here') {
					const detected = detectDispatcherTarget(env)
					if ('error' in detected) throw new UsageError(detected.error)
					target = detected.target
				} else target = manualTarget(parsed.values)
				const saved = await call<{ target: DispatcherTarget }>('PUT', {
					...target,
					...(name !== undefined ? { name } : {}),
				})
				await deps.out(`Dispatcher: ${dispatcherTargetLabel(saved.target)}`)
				return 0
			}
			case 'show': {
				const read = await call<{ target: DispatcherTarget | null }>('GET')
				if (parsed.flags.has('--json')) await deps.out(JSON.stringify(read, null, 2))
				else
					await deps.out(
						read.target
							? `Dispatcher: ${dispatcherTargetLabel(read.target)} (set ${read.target.setAt})`
							: 'Dispatcher: not set (run helm dispatcher here in its terminal)',
					)
				return 0
			}
			case 'clear': {
				await call('DELETE')
				await deps.out('Dispatcher: cleared')
				return 0
			}
		}
		return 1
	} catch (error) {
		if (error instanceof UsageError) {
			deps.err(`Error: ${error.message}`)
			deps.err('Run helm dispatcher --help for usage.')
			return 2
		}
		deps.err(`Error: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}`)
		return 1
	}
}

export function runDispatcherProcess(args: string[]): Promise<number> {
	return runDispatcherCli(args, {
		out: line => {
			process.stdout.write(`${line}\n`)
		},
		err: line => process.stderr.write(`${line}\n`),
	})
}
