// `helm signing`, `helm terminal-host`, `helm desktop`, `helm fda`: Helm's own code-signing identity, the
// terminal host LaunchAgent and the signed Helm.app (docs/plans/terminal-host/proposal.md). They run in
// Jakub's own terminal: the steps that need the signing keychain's password let `security` ask for it.

import { randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TerminalHostClient } from '../terminal-host/client.js'
import { installDesktop, installFda, readDesktopState } from '../terminal-host/desktop-app.js'
import {
	type DoctorDeps,
	desktopSection,
	formatSection,
	hostSection,
	probeLines,
	readDesktopResponsible,
	runProbe,
} from '../terminal-host/doctor.js'
import {
	type BuiltHost,
	type InstallerDeps,
	type Probe,
	disableTerminalHost,
	enableTerminalHost,
	installTerminalHost,
	readHostState,
	uninstallTerminalHost,
} from '../terminal-host/installer.js'
import { terminalHostPaths } from '../terminal-host/protocol.js'
import { runCommand } from '../terminal-host/run.js'
import { readSigningStatus, signingSetup } from '../terminal-host/signing.js'

export const SIGNING_HELP = `Usage: helm signing setup [--force]

Create Helm's own code-signing identity: a self-signed certificate ("Helm Local
Code Signing", 3 years) in Helm's own keychain
~/Library/Keychains/helm-signing.keychain-db. The keychain stays locked and is
never added to your keychain search list. security asks for its password
itself; Helm never stores it, so you type it for every install.

Signing the terminal host and Helm.app with it keeps their Full Disk Access
grant across rebuilds.

  --force   Replace an existing certificate. Every grant made for the old one
            stops working (the host, Helm.app, terminals the host started)
            until you grant it again. Asks you to type yes.
`

export const TERMINAL_HOST_HELP = `Usage: helm terminal-host <command>

The terminal host is a small LaunchAgent (com.helm.terminal-host) with its own
Full Disk Access. Helm starts new terminals through it, so they keep access to
~/Documents whatever happens to Helm's own grant.

Commands:
  install     Build, sign (asks for the keychain password) and (re)start it.
              Enables it at once when it already has Full Disk Access, else
              prints how to grant it.
  enable      After the grant: probe a session, then make Helm start every new
              terminal through the host. No Helm restart needed. Restarts the
              host once when it still reports no access (safe for running
              terminals).
  disable     Helm creates new terminals itself again (no access of their own).
  status      Is it installed, running, granted and enabled?
  uninstall   Remove it. Running terminals stay alive.

See also: helm fda install (host + Helm.app at once), helm doctor
`

export const DESKTOP_HELP = `Usage: helm desktop <command>

Helm.app is a signed clone of this checkout's Electron (~/.helm/desktop/Helm.app,
bundle id dev.neumie.helm). With it, bun run start runs Helm under its own
stable identity, so its Full Disk Access grant survives rebuilds.

bun run start launches it through the terminal host (helm-terminal-host launch),
which makes Helm.app its own responsible process. Without the terminal host it
is a child of your terminal and runs under the terminal's access instead.

Commands:
  install   Clone, sign (asks for the keychain password) and install it.
            Refused while Helm.app runs: quit Helm, run it, then start Helm.
            The next bun run start uses it.
  status    Installed? Matches this checkout's Electron? Which Helm runs,
            and is it its own responsible process?
`

export const FDA_HELP = `Usage: helm fda install

Install the terminal host and Helm.app with one keychain unlock, then print
the Full Disk Access steps for both. Needs: helm signing setup (once).
Refused while Helm.app runs: quit Helm, run it, then start Helm.
`

class UsageError extends Error {}

function repoRoot(): string {
	// src/cli/terminal-host.ts or dist/cli/terminal-host.js → the checkout (two levels up).
	return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

async function loadBuilder(root: string): Promise<(options: { outDir: string }) => Promise<BuiltHost>> {
	const url = pathToFileURL(join(root, 'scripts', 'build-terminal-host.mjs')).href
	const module = (await import(url)) as { buildTerminalHost?: (options: { outDir: string }) => Promise<BuiltHost> }
	if (typeof module.buildTerminalHost !== 'function')
		throw new Error('scripts/build-terminal-host.mjs exports no buildTerminalHost')
	return module.buildTerminalHost
}

export interface CliIo {
	out(line: string): void
	err(line: string): void
}

export function defaultInstallerDeps(
	io: CliIo = { out: line => console.log(line), err: line => console.error(line) },
): InstallerDeps {
	const root = repoRoot()
	const uid = typeof process.getuid === 'function' ? process.getuid() : -1
	return {
		paths: terminalHostPaths(),
		run: runCommand,
		out: io.out,
		err: io.err,
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		ask: async question => {
			const rl = createInterface({ input: process.stdin, output: process.stdout })
			try {
				return await rl.question(question)
			} finally {
				rl.close()
			}
		},
		uid,
		repoRoot: root,
		client: control => new TerminalHostClient({ control }),
		buildTerminalHost: async options => (await loadBuilder(root))(options),
		sleep: ms => new Promise(done => setTimeout(done, ms)),
		now: () => new Date(),
		random: () => randomBytes(8).toString('hex'),
	}
}

export function doctorDepsFrom(deps: InstallerDeps, home: string): DoctorDeps {
	return {
		paths: deps.paths,
		uid: deps.uid,
		home,
		run: deps.run,
		repoRoot: deps.repoRoot,
		client: deps.client,
		sleep: deps.sleep,
		now: deps.now,
	}
}

/** The probe `enable` runs (the same as `helm doctor --probe`; `enable` has already checked the grant). */
export function probeFor(deps: InstallerDeps, home: string): Probe {
	return async () => {
		const result = await runProbe(doctorDepsFrom(deps, home), 'granted')
		return { ok: result.ok, lines: probeLines(result) }
	}
}

function homeOf(deps: InstallerDeps): string {
	// paths.dir = <home>/.helm/terminal-host
	return resolve(deps.paths.dir, '..', '..')
}

function only(args: string[], allowed: string[]): void {
	for (const arg of args) if (!allowed.includes(arg)) throw new UsageError(`Unknown option: ${arg}`)
}

async function guarded(deps: InstallerDeps, work: () => Promise<number>): Promise<number> {
	try {
		return await work()
	} catch (error) {
		if (error instanceof UsageError) throw error
		deps.err(`Error: ${error instanceof Error ? error.message : error}`)
		return 1
	}
}

function usage(deps: InstallerDeps, help: string, error: UsageError): number {
	deps.err(error.message)
	deps.err(help)
	return 2
}

export async function runSigningCli(args: string[], deps: InstallerDeps = defaultInstallerDeps()): Promise<number> {
	const [command, ...rest] = args
	if (!command || command === 'help' || command === '--help' || command === '-h') {
		deps.out(SIGNING_HELP)
		return command ? 0 : 2
	}
	try {
		if (command !== 'setup') throw new UsageError(`Unknown signing command: ${command}`)
		if (rest.includes('--help')) {
			deps.out(SIGNING_HELP)
			return 0
		}
		only(rest, ['--force'])
		return await guarded(deps, () => signingSetup(deps, { force: rest.includes('--force') }))
	} catch (error) {
		if (error instanceof UsageError) return usage(deps, SIGNING_HELP, error)
		throw error
	}
}

export async function runTerminalHostCli(
	args: string[],
	deps: InstallerDeps = defaultInstallerDeps(),
): Promise<number> {
	const [command, ...rest] = args
	if (!command || command === 'help' || command === '--help' || command === '-h') {
		deps.out(TERMINAL_HOST_HELP)
		return command ? 0 : 2
	}
	try {
		only(rest, [])
		const probe = probeFor(deps, homeOf(deps))
		switch (command) {
			case 'install':
				return await guarded(deps, () => installTerminalHost(deps, probe))
			case 'enable':
				return await guarded(deps, () => enableTerminalHost(deps, probe))
			case 'disable':
				return await guarded(deps, () => disableTerminalHost(deps))
			case 'uninstall':
				return await guarded(deps, () => uninstallTerminalHost(deps))
			case 'status':
				return await guarded(deps, async () => {
					const signing = await readSigningStatus(deps)
					const section = hostSection(await readHostState(deps), signing)
					for (const line of formatSection(section)) deps.out(line)
					return section.checks.some(check => check.status === 'fail') ? 1 : 0
				})
			default:
				throw new UsageError(`Unknown terminal-host command: ${command}`)
		}
	} catch (error) {
		if (error instanceof UsageError) return usage(deps, TERMINAL_HOST_HELP, error)
		throw error
	}
}

export async function runDesktopCli(args: string[], deps: InstallerDeps = defaultInstallerDeps()): Promise<number> {
	const [command, ...rest] = args
	if (!command || command === 'help' || command === '--help' || command === '-h') {
		deps.out(DESKTOP_HELP)
		return command ? 0 : 2
	}
	try {
		only(rest, [])
		switch (command) {
			case 'install':
				return await guarded(deps, () => installDesktop(deps))
			case 'status':
				return await guarded(deps, async () => {
					const signing = await readSigningStatus(deps)
					const state = await readDesktopState(deps)
					const section = desktopSection(state, signing, await readDesktopResponsible(deps, state.processes))
					for (const line of formatSection(section)) deps.out(line)
					return section.checks.some(check => check.status === 'fail') ? 1 : 0
				})
			default:
				throw new UsageError(`Unknown desktop command: ${command}`)
		}
	} catch (error) {
		if (error instanceof UsageError) return usage(deps, DESKTOP_HELP, error)
		throw error
	}
}

export async function runFdaCli(args: string[], deps: InstallerDeps = defaultInstallerDeps()): Promise<number> {
	const [command, ...rest] = args
	if (!command || command === 'help' || command === '--help' || command === '-h') {
		deps.out(FDA_HELP)
		return command ? 0 : 2
	}
	try {
		if (command !== 'install') throw new UsageError(`Unknown fda command: ${command}`)
		only(rest, [])
		return await guarded(deps, () => installFda(deps, probeFor(deps, homeOf(deps))))
	} catch (error) {
		if (error instanceof UsageError) return usage(deps, FDA_HELP, error)
		throw error
	}
}
