// `helm desktop install|status` (docs/plans/terminal-host/proposal.md §5): Helm.app, an APFS clone of the
// checkout's Electron.app with Helm's own bundle id, signed (--deep) with Helm's certificate. A stable
// designated requirement means a Full Disk Access grant survives Electron upgrades and rebuilds, and the
// signature is no longer broken by brand-macos-electron.mjs rewriting the shared Electron.app's Info.plist.
// `bun run start` (scripts/start.mjs) launches it when its marker matches the checkout's Electron.
//
// The grant applies only while Helm.app is its OWN responsible process. A plain child of node/bun (and so of
// the terminal) is the terminal's responsibility and runs under the terminal's access instead. So start.mjs
// runs it through the installed terminal host's `launch` mode (posix_spawn with responsibility disclaimed;
// the wrapper forwards SIGTERM/SIGINT/SIGHUP/SIGQUIT and exits with Helm's code).

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
	InstallError,
	type InstallerDeps,
	type MarkerState,
	type Probe,
	activateTerminalHost,
	cleanupStaleStaging,
	enableTerminalHost,
	ensurePrivateDir,
	grantInstructions,
	readMarker,
	stageTerminalHost,
	swapIntoPlace,
	writeFileAtomic,
} from './installer.js'
import {
	DESKTOP_BUNDLE_ID,
	DESKTOP_BUNDLE_NAME,
	type DesktopInstalled,
	type TerminalHostPaths,
	desktopInstalledSchema,
	terminalHostPaths,
} from './protocol.js'
import { type CommandRunner, firstLine } from './run.js'
import {
	type CertificateInfo,
	readDesignatedRequirement,
	requireSigningIdentity,
	signBundle,
	verifyBundle,
	withUnlockedKeychain,
} from './signing.js'

export const PLIST_BUDDY = '/usr/libexec/PlistBuddy'

export function electronAppSource(repoRoot: string): string {
	return join(repoRoot, 'app', 'node_modules', 'electron', 'dist', 'Electron.app')
}

export function electronVersionFile(repoRoot: string): string {
	return join(repoRoot, 'app', 'node_modules', 'electron', 'dist', 'version')
}

export function readElectronVersion(
	repoRoot: string,
	read: (path: string) => string = path => readFileSync(path, 'utf8'),
): string | null {
	try {
		const version = read(electronVersionFile(repoRoot)).trim()
		return /^[\w.+-]{1,64}$/.test(version) ? version : null
	} catch {
		return null
	}
}

export function desktopExecutable(paths: TerminalHostPaths): string {
	return join(paths.desktopBundle, 'Contents', 'MacOS', 'Electron')
}

export type DesktopChoice =
	| {
			executable: string
			/** The terminal host executable whose `launch` mode starts Helm.app as its own responsible process. */
			launcher: string | null
			reason: null
			/** Why there is no launcher (Helm.app then runs under the terminal's access); null with a launcher. */
			note: string | null
	  }
	| { executable: null; launcher: null; reason: string; note: null }

/** `<host> launch -- /usr/bin/true` exits 0: the installed host has the `launch` mode (older builds print usage). */
export function hostLaunchWorks(launcher: string): boolean {
	const result = spawnSync(launcher, ['launch', '--', '/usr/bin/true'], { stdio: 'ignore', timeout: 5_000 })
	return result.status === 0
}

/**
 * Which Electron `bun run start` launches: the signed Helm.app when its marker is valid, the bundle exists
 * and it was cloned from the checkout's Electron version; else the plain node_modules Electron, with why.
 * Helm.app goes through the terminal host's `launch` mode when the host is installed and has it.
 */
export function chooseDesktopExecutable(options: {
	home: string
	repoRoot: string
	read?: (path: string) => string
	exists?: (path: string) => boolean
	launchWorks?: (launcher: string) => boolean
}): DesktopChoice {
	const read = options.read ?? (path => readFileSync(path, 'utf8'))
	const exists = options.exists ?? existsSync
	const paths = terminalHostPaths(options.home)
	let marker: DesktopInstalled
	try {
		marker = desktopInstalledSchema.parse(JSON.parse(read(paths.desktopInstalled)))
	} catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
		return {
			executable: null,
			launcher: null,
			note: null,
			reason: missing
				? 'Helm.app is not installed (helm desktop install)'
				: 'the Helm.app marker is unreadable (helm desktop install)',
		}
	}
	const executable = desktopExecutable(paths)
	const plain = (reason: string): DesktopChoice => ({ executable: null, launcher: null, note: null, reason })
	if (!exists(executable)) return plain(`${executable} is missing (helm desktop install)`)
	const version = readElectronVersion(options.repoRoot, read)
	if (!version) return plain("the checkout's Electron version is unreadable")
	if (version !== marker.electronVersion)
		return plain(
			`Helm.app was cloned from Electron ${marker.electronVersion}, this checkout has ${version} (helm desktop install)`,
		)
	const launcher = paths.executable
	if (!exists(launcher))
		return {
			executable,
			launcher: null,
			reason: null,
			note: "Helm.app runs under this terminal's Full Disk Access, not its own, until the terminal host is installed (helm fda install)",
		}
	if (!(options.launchWorks ?? hostLaunchWorks)(launcher))
		return {
			executable,
			launcher: null,
			reason: null,
			note: "Helm.app runs under this terminal's Full Disk Access, not its own: the installed terminal host has no launch mode yet (helm terminal-host install)",
		}
	return { executable, launcher, reason: null, note: null }
}

/** The command `bun run start` runs for the desktop (`electronArgs` = the app dir and the user's flags). */
export function desktopLaunchCommand(
	choice: DesktopChoice,
	electronArgs: readonly string[],
	plainElectron: string,
): { command: string; args: string[] } {
	if (choice.executable && choice.launcher)
		return { command: choice.launcher, args: ['launch', '--', choice.executable, ...electronArgs] }
	if (choice.executable) return { command: choice.executable, args: [...electronArgs] }
	return { command: plainElectron, args: [...electronArgs] }
}

export interface StagedDesktop {
	staging: string
	bundle: string
	electronVersion: string
}

async function plistSet(run: CommandRunner, plist: string, key: string, value: string): Promise<void> {
	const set = await run(PLIST_BUDDY, ['-c', `Set :${key} ${value}`, plist])
	if (set.code === 0) return
	const add = await run(PLIST_BUDDY, ['-c', `Add :${key} string ${value}`, plist])
	if (add.code !== 0) throw new InstallError(`PlistBuddy could not set ${key}: ${firstLine(add.stderr || add.stdout)}`)
}

/** Clone the checkout's Electron.app (APFS clone, `cp -c`) into a staging dir and give it Helm's identity. */
export async function stageDesktop(deps: InstallerDeps): Promise<StagedDesktop> {
	const source = electronAppSource(deps.repoRoot)
	if (!existsSync(source))
		throw new InstallError(`${source} is missing: build the app first (cd app && bun run build).`)
	const electronVersion = readElectronVersion(deps.repoRoot)
	if (!electronVersion) throw new InstallError(`Cannot read ${electronVersionFile(deps.repoRoot)}.`)
	await ensurePrivateDir(deps.paths.desktopDir)
	await cleanupStaleStaging(deps.paths.desktopDir)
	const staging = join(deps.paths.desktopDir, `.staging-${deps.random()}`)
	await mkdir(staging, { mode: 0o700 })
	try {
		const bundle = join(staging, DESKTOP_BUNDLE_NAME)
		deps.out(`Cloning Electron ${electronVersion} into Helm.app…`)
		const copy = await deps.run('/bin/cp', ['-c', '-R', source, bundle])
		if (copy.code !== 0) throw new InstallError(`cp -c failed: ${firstLine(copy.stderr) || copy.code}`)
		const plist = join(bundle, 'Contents', 'Info.plist')
		await plistSet(deps.run, plist, 'CFBundleIdentifier', DESKTOP_BUNDLE_ID)
		await plistSet(deps.run, plist, 'CFBundleName', 'Helm')
		await plistSet(deps.run, plist, 'CFBundleDisplayName', 'Helm')
		return { staging, bundle, electronVersion }
	} catch (error) {
		await rm(staging, { recursive: true, force: true })
		throw error
	}
}

export async function activateDesktop(
	deps: InstallerDeps,
	staged: StagedDesktop,
	cert: CertificateInfo,
): Promise<void> {
	const requirement = await verifyBundle(deps, staged.bundle, DESKTOP_BUNDLE_ID, cert.sha1, { deep: true })
	await swapIntoPlace(staged.bundle, deps.paths.desktopBundle, String(deps.now().getTime()))
	await rm(staged.staging, { recursive: true, force: true })
	const marker: DesktopInstalled = {
		version: 1,
		installedAt: deps.now().toISOString(),
		electronVersion: staged.electronVersion,
		designatedRequirement: requirement,
		certificateSha1: cert.sha1,
	}
	await writeFileAtomic(deps.paths.desktopInstalled, `${JSON.stringify(marker, null, 2)}\n`, 0o600)
	deps.out(`Helm.app installed: ${deps.paths.desktopBundle}`)
	deps.out(
		existsSync(deps.paths.executable)
			? 'The next `bun run start` launches Helm.app through the terminal host, so it runs under its own grant.'
			: "The next `bun run start` launches Helm.app; until the terminal host is installed it runs under the terminal's access.",
	)
}

/**
 * Refuse to replace Helm.app while it runs from ~/.helm/desktop/Helm.app: Electron loads frameworks and
 * helpers from its bundle lazily, and swapping the bundle under it can crash it. Returns the exit code to
 * stop with (1), or null when nothing signed runs.
 */
export async function refuseWhileDesktopRuns(
	deps: Pick<InstallerDeps, 'paths' | 'run' | 'err'>,
	command: string,
): Promise<number | null> {
	const table = await deps.run('/bin/ps', ['-A', '-ww', '-o', 'pid=,args='])
	if (table.code !== 0) {
		deps.err(
			`Cannot check whether Helm.app is running (ps: ${firstLine(table.stderr) || table.code}). Nothing changed.`,
		)
		return 1
	}
	const running = findDesktopProcesses(table.stdout, deps.paths.desktopBundle).filter(proc => proc.kind === 'signed')
	if (running.length === 0) return null
	deps.err(
		`Helm.app is running (pid ${running.map(proc => proc.pid).join(', ')}) from ${deps.paths.desktopBundle}: replacing its bundle under it is not safe.`,
	)
	deps.err(`Run ${command} right after quitting Helm, before starting it again. Nothing changed.`)
	deps.err('The running Helm is not touched otherwise.')
	return 1
}

export function desktopGrantItem(paths: TerminalHostPaths): { name: string; path: string } {
	return { name: 'Helm', path: paths.desktopBundle }
}

/** `helm desktop install`. */
export async function installDesktop(deps: InstallerDeps): Promise<number> {
	if (!deps.isTTY) {
		deps.err('helm desktop install asks for the signing keychain password: run it in your own terminal.')
		return 1
	}
	const refused = await refuseWhileDesktopRuns(deps, 'helm desktop install')
	if (refused !== null) return refused
	const cert = await requireSigningIdentity(deps)
	const staged = await stageDesktop(deps)
	try {
		await withUnlockedKeychain(deps, () => signBundle(deps, staged.bundle, { deep: true }))
		await activateDesktop(deps, staged, cert)
	} finally {
		await rm(staged.staging, { recursive: true, force: true })
	}
	for (const line of grantInstructions([desktopGrantItem(deps.paths)])) deps.out(line)
	return 0
}

// ---------- state (status, doctor) ----------

const LAUNCH_WRAPPER = /\/Contents\/MacOS\/helm-terminal-host\s+launch(\s|$)/

export interface DesktopProcess {
	pid: number
	kind: 'signed' | 'plain' | 'other'
	executable: string
}

/**
 * Running Helm desktops (main processes only) from `ps -A -ww -o pid=,args=`: the signed Helm.app,
 * the checkout's plain node_modules Electron, or another Electron app bundle named Helm/Electron.
 */
export function findDesktopProcesses(table: string, desktopBundle: string): DesktopProcess[] {
	const found: DesktopProcess[] = []
	const signed = join(desktopBundle, 'Contents', 'MacOS', 'Electron')
	for (const line of table.split('\n')) {
		const match = /^\s*(\d+)\s+(.+)$/.exec(line)
		if (!match) continue
		const args = match[2] ?? ''
		const executable = /^(.*?\/Contents\/MacOS\/Electron)(?=\s|$)/.exec(args)?.[1]
		// Helpers live under Contents/Frameworks/Electron Helper*.app/Contents/MacOS/Electron Helper*.
		// `<terminal host> launch -- …/Helm.app/Contents/MacOS/Electron …` is the launcher wrapper, not a desktop.
		if (
			!executable ||
			LAUNCH_WRAPPER.test(args) ||
			executable.includes('/Contents/Frameworks/') ||
			args.slice(executable.length).startsWith(' Helper')
		)
			continue
		const kind =
			executable === signed
				? 'signed'
				: /\/node_modules\/electron\/dist\/Electron\.app\//.test(executable)
					? 'plain'
					: 'other'
		found.push({ pid: Number(match[1]), kind, executable })
	}
	return found
}

export interface DesktopState {
	marker: MarkerState<DesktopInstalled>
	bundle: boolean
	requirement: string | null
	checkoutElectron: string | null
	processes: DesktopProcess[]
}

export async function readDesktopState(deps: Pick<InstallerDeps, 'paths' | 'run' | 'repoRoot'>): Promise<DesktopState> {
	const { paths } = deps
	const bundle = existsSync(paths.desktopBundle)
	const table = await deps.run('/bin/ps', ['-A', '-ww', '-o', 'pid=,args='])
	return {
		marker: await readMarker(paths.desktopInstalled, value => desktopInstalledSchema.parse(value)),
		bundle,
		requirement: bundle ? await readDesignatedRequirement(deps.run, paths.desktopBundle) : null,
		checkoutElectron: readElectronVersion(deps.repoRoot),
		processes: table.code === 0 ? findDesktopProcesses(table.stdout, paths.desktopBundle) : [],
	}
}

/**
 * `helm fda install`: the terminal host and Helm.app with ONE keychain unlock (locked again in `finally`),
 * then one block of grant instructions for both.
 */
export async function installFda(deps: InstallerDeps, probe: Probe): Promise<number> {
	if (!deps.isTTY) {
		deps.err('helm fda install asks for the signing keychain password: run it in your own terminal.')
		return 1
	}
	const refused = await refuseWhileDesktopRuns(deps, 'helm fda install')
	if (refused !== null) return refused
	const cert = await requireSigningIdentity(deps)
	const host = await stageTerminalHost(deps)
	let desktop: StagedDesktop | null = null
	try {
		desktop = await stageDesktop(deps)
		const stagedDesktop = desktop
		await withUnlockedKeychain(deps, async () => {
			await signBundle(deps, host.bundle, { deep: false })
			await signBundle(deps, stagedDesktop.bundle, { deep: true })
		})
		const hello = await activateTerminalHost(deps, host, cert)
		await activateDesktop(deps, stagedDesktop, cert)
		deps.out(`Terminal host ${hello.build} is running (pid ${hello.pid}).`)
		const grants = [desktopGrantItem(deps.paths)]
		if (hello.fda !== 'granted') grants.unshift({ name: 'Helm Terminal Host', path: deps.paths.bundle })
		let code = 0
		if (hello.fda === 'granted') code = await enableTerminalHost(deps, probe)
		deps.out('')
		for (const line of grantInstructions(grants)) deps.out(line)
		if (hello.fda !== 'granted') deps.out('Then run: helm terminal-host enable')
		deps.out(
			'Helm.app gets its own access from the next `bun run start` (quit Helm first, as usual): it starts it through the terminal host, so macOS judges Helm.app itself, not the terminal.',
		)
		return code
	} finally {
		await rm(host.staging, { recursive: true, force: true })
		if (desktop) await rm(desktop.staging, { recursive: true, force: true })
	}
}
