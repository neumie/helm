// `helm terminal-host install|enable|disable|status|uninstall` (docs/plans/terminal-host/proposal.md §2.2).
//
// Install builds the Swift host into a private staging directory, wraps it in HelmTerminalHost.app,
// signs it with Helm's own certificate (the keychain is unlocked only for that and locked again in
// `finally`), checks the exact designated requirement, swaps it into place by rename (a running host
// keeps its inode) and (re)starts the LaunchAgent. The installed marker, whose presence makes Electron
// start every new terminal through the host, is written only once the host reports Full Disk Access
// AND a probe session proves it (`enable`). Everything external goes through injected seams.

import { existsSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { type TerminalHostClient, isTerminalHostError } from './client.js'
import {
	type HelloResponse,
	type InstalledMarker,
	TERMINAL_HOST_BUNDLE_ID,
	TERMINAL_HOST_BUNDLE_NAME,
	TERMINAL_HOST_EXECUTABLE,
	TERMINAL_HOST_LABEL,
	TERMINAL_HOST_PROTOCOL,
	type TerminalHostPaths,
	installedMarkerSchema,
	parseLedger,
} from './protocol.js'
import { type CommandRunner, firstLine } from './run.js'
import {
	type CertificateInfo,
	type SigningDeps,
	readDesignatedRequirement,
	readSigningStatus,
	requireSigningIdentity,
	signBundle,
	verifyBundle,
	withUnlockedKeychain,
} from './signing.js'

export const LAUNCHCTL = '/bin/launchctl'

export type HostClient = Pick<TerminalHostClient, 'hello' | 'create' | 'lookup' | 'list'>

export interface BuiltHost {
	executable: string
	build: string
}

export interface InstallerDeps extends SigningDeps {
	uid: number
	/** The checkout this CLI runs from (scripts/build-terminal-host.mjs lives there). */
	repoRoot: string
	client(control: string): HostClient
	buildTerminalHost(options: { outDir: string }): Promise<BuiltHost>
	sleep(ms: number): Promise<void>
	now(): Date
	/** Hex for staging names. */
	random(): string
}

export class InstallError extends Error {}

function escapeXml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

type PlistValue = string | boolean | string[]

/** A flat XML property list (the only shape these bundles and the LaunchAgent need). */
export function renderPlist(entries: [string, PlistValue][]): string {
	const lines = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		'<dict>',
	]
	for (const [key, value] of entries) {
		lines.push(`\t<key>${escapeXml(key)}</key>`)
		if (typeof value === 'boolean') lines.push(`\t<${value}/>`)
		else if (Array.isArray(value)) {
			lines.push('\t<array>')
			for (const item of value) lines.push(`\t\t<string>${escapeXml(item)}</string>`)
			lines.push('\t</array>')
		} else lines.push(`\t<string>${escapeXml(value)}</string>`)
	}
	lines.push('</dict>', '</plist>', '')
	return lines.join('\n')
}

export function hostInfoPlist(build: string): string {
	return renderPlist([
		['CFBundleIdentifier', TERMINAL_HOST_BUNDLE_ID],
		['CFBundleName', 'Helm Terminal Host'],
		['CFBundleExecutable', TERMINAL_HOST_EXECUTABLE],
		['CFBundlePackageType', 'APPL'],
		['CFBundleVersion', build],
		['CFBundleInfoDictionaryVersion', '6.0'],
		['LSUIElement', true],
		['LSBackgroundOnly', true],
	])
}

/**
 * The LaunchAgent. ProcessType Interactive: launchd would otherwise throttle the job's CPU and I/O, and
 * every shell (builds, agents) inherits that. AbandonProcessGroup: stopping the job must never take the
 * dtach masters with it.
 */
export function hostLaunchAgentPlist(paths: TerminalHostPaths): string {
	return renderPlist([
		['Label', TERMINAL_HOST_LABEL],
		['ProgramArguments', [paths.executable, 'serve']],
		['RunAtLoad', true],
		['KeepAlive', true],
		['ProcessType', 'Interactive'],
		['AbandonProcessGroup', true],
		['StandardOutPath', paths.log],
		['StandardErrorPath', paths.log],
	])
}

export interface LaunchdState {
	loaded: boolean
	state: string | null
	pid: number | null
}

/** `launchctl print gui/<uid>/<label>` → the job's state (first top-level `state =` / `pid =`). */
export function parseLaunchctlPrint(code: number, output: string): LaunchdState {
	if (code !== 0) return { loaded: false, state: null, pid: null }
	const state = /^\s*state = (.+)$/m.exec(output)?.[1]?.trim() ?? null
	const pid = /^\s*pid = (\d+)$/m.exec(output)?.[1]
	return { loaded: true, state, pid: pid ? Number(pid) : null }
}

export function launchdTarget(uid: number): string {
	return `gui/${uid}/${TERMINAL_HOST_LABEL}`
}

export async function readLaunchdState(run: CommandRunner, uid: number): Promise<LaunchdState> {
	const result = await run(LAUNCHCTL, ['print', launchdTarget(uid)])
	return parseLaunchctlPrint(result.code, result.stdout)
}

/** The FDA grant steps, in Czech as Jakub reads System Settings (macOS names it „Nastavení systému“). */
export function grantInstructions(items: { name: string; path: string }[]): string[] {
	const lines = [
		'Udělte plný přístup k disku (jednou):',
		'  1. Nastavení systému → Soukromí a zabezpečení → Plný přístup k disku → + (potvrďte Touch ID nebo heslem)',
	]
	items.forEach((item, index) => {
		const step = index === 0 ? '  2.' : '    '
		lines.push(`${step} ⌘⇧G → ${item.path} → Otevřít → zkontrolujte, že je „${item.name}“ zapnutý`)
	})
	return lines
}

/** Write `content` atomically (tmp + rename) with `mode`. */
export async function writeFileAtomic(path: string, content: string, mode: number): Promise<void> {
	const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${Date.now()}`)
	await writeFile(tmp, content, { mode, flag: 'wx' })
	try {
		await chmod(tmp, mode)
		await rename(tmp, path)
	} catch (error) {
		await rm(tmp, { force: true })
		throw error
	}
}

/** A private (0700) directory of ours: created when missing, refused when it is a symlink or not a directory. */
export async function ensurePrivateDir(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 })
	const stat = await lstat(path)
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new InstallError(`${path} is not a directory.`)
	if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
		throw new InstallError(`${path} belongs to another user.`)
	if ((stat.mode & 0o777) !== 0o700) await chmod(path, 0o700)
}

/**
 * Move `staged` to `target`: the old bundle is renamed aside first (a running process keeps its inode),
 * the staged one renamed into place, the old one deleted afterwards. On failure the old one goes back.
 */
export async function swapIntoPlace(staged: string, target: string, stamp: string): Promise<void> {
	const old = join(dirname(target), `.old-${stamp}-${basename(target)}`)
	const hadOld = existsSync(target)
	if (hadOld) await rename(target, old)
	try {
		await rename(staged, target)
	} catch (error) {
		if (hadOld) await rename(old, target).catch(() => undefined)
		throw error
	}
	if (hadOld) await rm(old, { recursive: true, force: true })
}

export interface StagedHost {
	staging: string
	bundle: string
	build: string
}

/** Build the host and wrap it in an unsigned bundle under `<dir>/.staging-<rand>`. */
export async function stageTerminalHost(deps: InstallerDeps): Promise<StagedHost> {
	await ensurePrivateDir(deps.paths.dir)
	await cleanupStaleStaging(deps.paths.dir)
	const staging = join(deps.paths.dir, `.staging-${deps.random()}`)
	await mkdir(staging, { mode: 0o700 })
	try {
		deps.out('Building the terminal host…')
		const built = await deps.buildTerminalHost({ outDir: join(staging, 'build') })
		if (!/^[\w.-]{1,128}$/.test(built.build))
			throw new InstallError(`The host build reported an odd build id: ${built.build}`)
		const bundle = join(staging, TERMINAL_HOST_BUNDLE_NAME)
		const macos = join(bundle, 'Contents', 'MacOS')
		await mkdir(macos, { recursive: true, mode: 0o755 })
		const executable = join(macos, TERMINAL_HOST_EXECUTABLE)
		await copyFile(built.executable, executable)
		await chmod(executable, 0o755)
		await writeFile(join(bundle, 'Contents', 'Info.plist'), hostInfoPlist(built.build), { mode: 0o644 })
		await rm(join(staging, 'build'), { recursive: true, force: true })
		return { staging, bundle, build: built.build }
	} catch (error) {
		await rm(staging, { recursive: true, force: true })
		throw error
	}
}

/** Write the LaunchAgent plist and load it, or restart the loaded job (`kickstart -k`). */
export async function loadLaunchAgent(deps: InstallerDeps): Promise<'bootstrapped' | 'restarted'> {
	const { paths, run, uid } = deps
	const text = hostLaunchAgentPlist(paths)
	const previous = existsSync(paths.plist) ? await readFile(paths.plist, 'utf8').catch(() => null) : null
	await mkdir(dirname(paths.plist), { recursive: true })
	await mkdir(dirname(paths.log), { recursive: true })
	if (previous !== text) await writeFileAtomic(paths.plist, text, 0o644)
	const loaded = (await readLaunchdState(run, uid)).loaded
	if (loaded && previous === text) {
		const kick = await run(LAUNCHCTL, ['kickstart', '-k', launchdTarget(uid)])
		if (kick.code !== 0) throw new InstallError(`launchctl kickstart failed: ${firstLine(kick.stderr) || kick.code}`)
		return 'restarted'
	}
	if (loaded) {
		// The job definition changed: reload it. AbandonProcessGroup keeps every master alive.
		await run(LAUNCHCTL, ['bootout', launchdTarget(uid)])
	}
	let last = ''
	for (let attempt = 0; attempt < 10; attempt++) {
		const boot = await run(LAUNCHCTL, ['bootstrap', `gui/${uid}`, paths.plist])
		if (boot.code === 0) return loaded ? 'restarted' : 'bootstrapped'
		last = firstLine(boot.stderr) || String(boot.code)
		// Right after a bootout launchd may still be tearing the old job down.
		await deps.sleep(500)
	}
	throw new InstallError(`launchctl bootstrap failed: ${last}`)
}

/**
 * Ask the host for hello until it answers with `build` (≤ timeoutMs). With `previousPid` (a host was running
 * before a restart) only a host with ANOTHER pid counts: the old one may still answer while launchd stops it,
 * and its Full Disk Access reading is the stale one.
 */
export async function waitForHost(
	deps: InstallerDeps,
	/** null: any build (a restart of whatever is installed). */
	build: string | null,
	options: { timeoutMs?: number; previousPid?: number | null } = {},
): Promise<HelloResponse> {
	const client = deps.client(deps.paths.control)
	const deadline = deps.now().getTime() + (options.timeoutMs ?? 10_000)
	const previousPid = options.previousPid ?? null
	let last = 'no answer'
	for (;;) {
		try {
			const hello = await client.hello()
			if ((build !== null && hello.build !== build) || hello.protocol !== TERMINAL_HOST_PROTOCOL)
				last = `the host answered with build ${hello.build}, protocol ${hello.protocol}`
			else if (previousPid !== null && hello.pid === previousPid)
				last = `the previous host (pid ${previousPid}) still answers`
			else return hello
		} catch (error) {
			last = isTerminalHostError(error) ? error.message : String(error)
		}
		if (deps.now().getTime() >= deadline)
			throw new InstallError(`The new terminal host did not come up in time (${last}).`)
		await deps.sleep(250)
	}
}

export interface HostStage {
	staged: StagedHost
}

/** After signing: verify, swap into place, (re)start, wait for hello. */
export async function activateTerminalHost(
	deps: InstallerDeps,
	staged: StagedHost,
	cert: CertificateInfo,
): Promise<HelloResponse> {
	await verifyBundle(deps, staged.bundle, TERMINAL_HOST_BUNDLE_ID, cert.sha1, { deep: false })
	const previousPid = await runningHostPid(deps)
	await swapIntoPlace(staged.bundle, deps.paths.bundle, String(deps.now().getTime()))
	await rm(staged.staging, { recursive: true, force: true })
	const how = await loadLaunchAgent(deps)
	deps.out(
		how === 'bootstrapped' ? 'LaunchAgent loaded.' : 'Terminal host restarted (running terminals are not touched).',
	)
	return waitForHost(deps, staged.build, { previousPid })
}

/** The pid of the host answering right now (else the job's pid per launchd), or null when none runs. */
export async function runningHostPid(deps: InstallerDeps): Promise<number | null> {
	try {
		return (await deps.client(deps.paths.control).hello()).pid
	} catch {
		return (await readLaunchdState(deps.run, deps.uid)).pid
	}
}

export type Probe = () => Promise<{ ok: boolean; lines: string[] }>

function hostGrantLines(paths: TerminalHostPaths): string[] {
	return grantInstructions([{ name: 'Helm Terminal Host', path: paths.bundle }])
}

/** After the host is up: enable it when it already has Full Disk Access, else tell how to grant it. */
export async function finishHostInstall(deps: InstallerDeps, hello: HelloResponse, probe: Probe): Promise<number> {
	deps.out(`Terminal host ${hello.build} is running (pid ${hello.pid}).`)
	if (hello.fda === 'granted') return enableTerminalHost(deps, probe)
	if (existsSync(deps.paths.installed))
		deps.out(
			'Note: Helm is still set to start new terminals through the host; until the grant, it shows a notice instead.',
		)
	for (const line of hostGrantLines(deps.paths)) deps.out(line)
	deps.out('Then run: helm terminal-host enable')
	return 0
}

/** Remove `.staging-<hex>` leftovers of an install that crashed (only that name pattern, nothing else). */
export async function cleanupStaleStaging(dir: string): Promise<void> {
	const names = await readdir(dir).catch(() => [] as string[])
	for (const name of names)
		if (/^\.staging-[0-9a-f]+$/.test(name)) await rm(join(dir, name), { recursive: true, force: true })
}

/** `helm terminal-host install`. */
export async function installTerminalHost(deps: InstallerDeps, probe: Probe): Promise<number> {
	if (!deps.isTTY) {
		deps.err('helm terminal-host install asks for the signing keychain password: run it in your own terminal.')
		return 1
	}
	const cert = await requireSigningIdentity(deps)
	const staged = await stageTerminalHost(deps)
	try {
		await withUnlockedKeychain(deps, () => signBundle(deps, staged.bundle, { deep: false }))
		const hello = await activateTerminalHost(deps, staged, cert)
		return await finishHostInstall(deps, hello, probe)
	} finally {
		await rm(staged.staging, { recursive: true, force: true })
	}
}

/** `helm terminal-host enable`: the marker, only with FDA, the expected requirement and a passing probe. */
export async function enableTerminalHost(deps: InstallerDeps, probe: Probe): Promise<number> {
	const { paths } = deps
	let hello: HelloResponse
	try {
		hello = await deps.client(paths.control).hello()
	} catch (error) {
		deps.err(`The terminal host does not answer: ${error instanceof Error ? error.message : error}`)
		deps.err('Install it first: helm terminal-host install')
		return 1
	}
	if (hello.protocol !== TERMINAL_HOST_PROTOCOL) {
		deps.err(
			`The running host speaks protocol ${hello.protocol}, this Helm ${TERMINAL_HOST_PROTOCOL}. Reinstall: helm terminal-host install`,
		)
		return 1
	}
	if (hello.fda !== 'granted' && (await readLaunchdState(deps.run, deps.uid)).loaded) {
		// The host checks its access when it starts: a grant made since then shows only after a restart.
		deps.out('The terminal host reports no Full Disk Access: restarting it once to check the grant again.')
		deps.out(
			'This is safe for running terminals: their dtach masters run in their own sessions, outside the job (AbandonProcessGroup).',
		)
		const kick = await deps.run(LAUNCHCTL, ['kickstart', '-k', launchdTarget(deps.uid)])
		if (kick.code !== 0) {
			deps.err(`launchctl kickstart failed: ${firstLine(kick.stderr) || kick.code}`)
			return 1
		}
		try {
			hello = await waitForHost(deps, null, { previousPid: hello.pid })
		} catch (error) {
			deps.err(error instanceof Error ? error.message : String(error))
			return 1
		}
	}
	if (hello.fda !== 'granted') {
		deps.err(
			`The terminal host has no Full Disk Access yet (${hello.fda}${hello.fdaDetail ? `: ${hello.fdaDetail}` : ''}).`,
		)
		for (const line of hostGrantLines(paths)) deps.err(line)
		return 1
	}
	const signing = await readSigningStatus(deps)
	if (!signing.certificate) {
		deps.err(`No signing certificate: ${signing.detail ?? 'unknown'}`)
		return 1
	}
	let requirement: string
	try {
		requirement = await verifyBundle(deps, paths.bundle, TERMINAL_HOST_BUNDLE_ID, signing.certificate.sha1, {
			deep: false,
		})
	} catch (error) {
		deps.err(`The installed host bundle does not check out: ${error instanceof Error ? error.message : error}`)
		return 1
	}
	deps.out('Probing a terminal started by the host…')
	const result = await probe()
	for (const line of result.lines) deps.out(line)
	if (!result.ok) {
		deps.err('The probe failed: Helm keeps starting terminals itself. Nothing changed.')
		return 1
	}
	const marker: InstalledMarker = {
		version: 1,
		installedAt: deps.now().toISOString(),
		build: hello.build,
		designatedRequirement: requirement,
		certificateSha1: signing.certificate.sha1,
	}
	await writeFileAtomic(paths.installed, `${JSON.stringify(marker, null, 2)}\n`, 0o600)
	deps.out('Enabled: Helm now starts every new terminal through the terminal host (no Helm restart needed).')
	deps.out('Terminals that already run keep the access they had.')
	return 0
}

/** `helm terminal-host disable`: only the marker goes. */
export async function disableTerminalHost(deps: Pick<InstallerDeps, 'paths' | 'out'>): Promise<number> {
	const existed = existsSync(deps.paths.installed)
	await rm(deps.paths.installed, { force: true })
	deps.out(existed ? 'Disabled.' : 'Already disabled.')
	deps.out('Helm creates new terminals itself again: they have no Full Disk Access of their own.')
	deps.out('The host keeps running; terminals it started keep running and keep their access.')
	return 0
}

/** `helm terminal-host uninstall`: marker, job, plist, bundle. The ledger stays for doctor. */
export async function uninstallTerminalHost(deps: InstallerDeps): Promise<number> {
	const { paths, run, uid } = deps
	if (!deps.isTTY) {
		deps.err('helm terminal-host uninstall changes your login items: run it in your own terminal.')
		return 1
	}
	await rm(paths.installed, { force: true })
	if ((await readLaunchdState(run, uid)).loaded) {
		const out = await run(LAUNCHCTL, ['bootout', launchdTarget(uid)])
		if (out.code !== 0) deps.err(`Warning: launchctl bootout: ${firstLine(out.stderr) || out.code}`)
	}
	await rm(paths.plist, { force: true })
	await rm(paths.bundle, { recursive: true, force: true })
	deps.out('Uninstalled the terminal host. Running terminals stay alive (the host never owned their process group).')
	deps.out(`Kept ${paths.ledger} (doctor uses it to tell where a terminal came from).`)
	deps.out('Helm creates new terminals itself again: they have no Full Disk Access of their own.')
	return 0
}

// ---------- state (status, doctor) ----------

export type MarkerState<T> = { state: 'absent' } | { state: 'invalid'; detail: string } | { state: 'valid'; value: T }

export async function readMarker<T>(path: string, parse: (value: unknown) => T): Promise<MarkerState<T>> {
	let text: string
	try {
		text = await readFile(path, 'utf8')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
		return { state: 'invalid', detail: (error as Error).message }
	}
	try {
		return { state: 'valid', value: parse(JSON.parse(text)) }
	} catch {
		return { state: 'invalid', detail: 'not a valid marker' }
	}
}

export type HelloState = { ok: true; value: HelloResponse } | { ok: false; kind: string; message: string }

export interface HostState {
	marker: MarkerState<InstalledMarker>
	bundle: boolean
	plist: boolean
	launchd: LaunchdState
	hello: HelloState
	/** Designated requirement of the installed bundle (null: none/unreadable). */
	requirement: string | null
	ledger: { entries: number; bytes: number }
}

export async function readHostState(deps: Pick<InstallerDeps, 'paths' | 'run' | 'uid' | 'client'>): Promise<HostState> {
	const { paths } = deps
	const bundle = existsSync(paths.bundle)
	let hello: HelloState
	try {
		hello = { ok: true, value: await deps.client(paths.control).hello() }
	} catch (error) {
		hello = isTerminalHostError(error)
			? { ok: false, kind: error.kind, message: error.message }
			: { ok: false, kind: 'error', message: String(error) }
	}
	let ledgerText = ''
	try {
		ledgerText = await readFile(paths.ledger, 'utf8')
	} catch {
		// no ledger yet
	}
	return {
		marker: await readMarker(paths.installed, value => installedMarkerSchema.parse(value)),
		bundle,
		plist: existsSync(paths.plist),
		launchd: await readLaunchdState(deps.run, deps.uid),
		hello,
		requirement: bundle ? await readDesignatedRequirement(deps.run, paths.bundle) : null,
		ledger: { entries: parseLedger(ledgerText).length, bytes: Buffer.byteLength(ledgerText) },
	}
}
