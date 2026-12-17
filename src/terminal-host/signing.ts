// Helm's own code-signing identity (docs/plans/terminal-host/proposal.md §2.1): a self-signed
// certificate in Helm's OWN keychain (terminalHostPaths().signingKeychain), which is never added to the
// user's keychain search list and stays locked. Its password is never stored or seen by Helm: every
// command that needs it (`security create-keychain`, `unlock-keychain`, `set-key-partition-list`) asks
// for it itself on the terminal. A stable certificate gives the terminal host and Helm.app a stable
// designated requirement, so a Full Disk Access grant survives rebuilds.

import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SIGNING_CERT_NAME, type TerminalHostPaths } from './protocol.js'
import { type CommandRunner, firstLine } from './run.js'

export const SECURITY = '/usr/bin/security'
/** macOS's own LibreSSL: writes a traditional `BEGIN RSA PRIVATE KEY`, which `security import -f openssl` reads. */
export const OPENSSL = '/usr/bin/openssl'
export const CODESIGN = '/usr/bin/codesign'
export const CERT_VALID_DAYS = 3 * 365

export interface SigningDeps {
	paths: TerminalHostPaths
	run: CommandRunner
	out(line: string): void
	err(line: string): void
	/** stdin and stdout are a terminal: the keychain password prompts need one. */
	isTTY: boolean
	/** One line from the terminal (the `yes` confirmation). */
	ask(question: string): Promise<string>
	/** A private (0700) temporary directory, removed by the caller. */
	makeTempDir?(): Promise<string>
	exists?(path: string): boolean
	/**
	 * Install handlers for SIGINT/SIGTERM/SIGHUP that call `onSignal`; returns their remover.
	 * Default: process signal handlers. Tests pass a fake and fire it.
	 */
	trapSignals?(onSignal: (signal: NodeJS.Signals) => void): () => void
	/** Synchronous cleanup command from a signal handler (default spawnSync, output ignored, 5 s bound). */
	runSync?(command: string, args: readonly string[]): void
	/** Exit from a signal handler (default process.exit). */
	exit?(code: number): void
}

export const INTERRUPT_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

function trapProcessSignals(onSignal: (signal: NodeJS.Signals) => void): () => void {
	const handlers = INTERRUPT_SIGNALS.map(signal => {
		const handler = () => onSignal(signal)
		process.on(signal, handler)
		return [signal, handler] as const
	})
	return () => {
		for (const [signal, handler] of handlers) process.off(signal, handler)
	}
}

function runSyncDefault(command: string, args: readonly string[]): void {
	spawnSync(command, [...args], { stdio: 'ignore', timeout: 5_000 })
}

/**
 * Run `work` with temporary SIGINT/SIGTERM/SIGHUP handlers: an interrupted step (a password prompt, Ctrl+C)
 * still runs `cleanup` (synchronously: remove temp files, lock the keychain) and exits 130. The handlers
 * are removed afterwards, whatever happens.
 */
export function trapInterrupt(deps: Pick<SigningDeps, 'trapSignals' | 'exit'>, cleanup: () => void): () => void {
	return (deps.trapSignals ?? trapProcessSignals)(() => {
		try {
			cleanup()
		} finally {
			;(deps.exit ?? (code => process.exit(code)))(130)
		}
	})
}

export async function withInterruptCleanup<T>(
	deps: Pick<SigningDeps, 'trapSignals' | 'exit'>,
	cleanup: () => void,
	work: () => Promise<T>,
): Promise<T> {
	const remove = trapInterrupt(deps, cleanup)
	try {
		return await work()
	} finally {
		remove()
	}
}

function lockKeychainSync(deps: Pick<SigningDeps, 'runSync'>, keychain: string): void {
	try {
		;(deps.runSync ?? runSyncDefault)(SECURITY, ['lock-keychain', keychain])
	} catch {
		// best effort from a signal handler
	}
}

export class SigningError extends Error {}

export interface CertificateInfo {
	/** Uppercase hex SHA-1 of the certificate (the `H"…"` of the designated requirement). */
	sha1: string
	notAfter: Date
	subject: string
}

export type IdentityState = 'valid' | 'untrusted' | 'missing'

export interface SigningStatus {
	keychain: string
	keychainExists: boolean
	certificate: CertificateInfo | null
	identity: IdentityState
	/** Why the identity is missing/odd, for doctor. */
	detail: string | null
}

/** The openssl config for the certificate: leaf (CA:false), signatures only, code signing only. */
export function certificateConfig(commonName: string = SIGNING_CERT_NAME): string {
	return [
		'[req]',
		'distinguished_name = dn',
		'prompt = no',
		'[dn]',
		`CN = ${commonName}`,
		'[ext]',
		'basicConstraints = critical, CA:FALSE',
		'keyUsage = critical, digitalSignature',
		'extendedKeyUsage = critical, codeSigning',
		'subjectKeyIdentifier = hash',
		'',
	].join('\n')
}

/** `security list-keychains -d user` → paths. */
export function parseKeychainList(output: string): string[] {
	const list: string[] = []
	for (const line of output.split('\n')) {
		const match = /^\s*"(.*)"\s*$/.exec(line)
		if (match?.[1]) list.push(match[1])
	}
	return list
}

/** `security find-certificate -c NAME -Z -p KC` → the certificate, checked against the printed SHA-1. */
export function parseCertificateOutput(output: string): CertificateInfo | null {
	const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(output)?.[0]
	if (!pem) return null
	let cert: X509Certificate
	try {
		cert = new X509Certificate(pem)
	} catch {
		return null
	}
	const sha1 = cert.fingerprint.replace(/:/g, '').toUpperCase()
	const printed = /SHA-1 hash:\s*([0-9A-Fa-f]{40})/.exec(output)?.[1]?.toUpperCase()
	if (printed && printed !== sha1) return null
	return { sha1, notAfter: new Date(cert.validTo), subject: cert.subject }
}

export interface ParsedIdentity {
	sha1: string
	name: string
	/** The reason `security` gives for an identity it does not consider valid (e.g. CSSMERR_TP_NOT_TRUSTED). */
	problem: string | null
}

/** `security find-identity [-v] -p codesigning KC` → identities. */
export function parseIdentities(output: string): ParsedIdentity[] {
	const found: ParsedIdentity[] = []
	for (const line of output.split('\n')) {
		const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]*)"(?:\s+\((.+)\))?\s*$/.exec(line)
		if (!match) continue
		found.push({ sha1: (match[1] ?? '').toUpperCase(), name: match[2] ?? '', problem: match[3] ?? null })
	}
	return found
}

/**
 * Whether the keychain holds a usable signing identity for `sha1`. A self-signed certificate outside the
 * system trust settings is reported by `find-identity` as CSSMERR_TP_NOT_TRUSTED, and `-v` may leave it
 * out; codesign signs with it all the same (the designated requirement pins the leaf hash, not a chain).
 */
export function identityState(valid: ParsedIdentity[], all: ParsedIdentity[], sha1: string): IdentityState {
	if (valid.some(identity => identity.sha1 === sha1)) return 'valid'
	const other = all.find(identity => identity.sha1 === sha1)
	if (other && (other.problem === null || /NOT_TRUSTED/.test(other.problem))) return 'untrusted'
	return 'missing'
}

export async function readSigningStatus(deps: Pick<SigningDeps, 'paths' | 'run' | 'exists'>): Promise<SigningStatus> {
	const keychain = deps.paths.signingKeychain
	const exists = deps.exists ?? existsSync
	const status: SigningStatus = {
		keychain,
		keychainExists: exists(keychain),
		certificate: null,
		identity: 'missing',
		detail: null,
	}
	if (!status.keychainExists) {
		status.detail = 'no signing keychain (run: helm signing setup)'
		return status
	}
	const cert = await deps.run(SECURITY, ['find-certificate', '-c', SIGNING_CERT_NAME, '-Z', '-p', keychain])
	status.certificate = cert.code === 0 ? parseCertificateOutput(cert.stdout) : null
	if (!status.certificate) {
		status.detail = `no "${SIGNING_CERT_NAME}" certificate in the keychain`
		return status
	}
	const valid = await deps.run(SECURITY, ['find-identity', '-v', '-p', 'codesigning', keychain])
	const all = await deps.run(SECURITY, ['find-identity', '-p', 'codesigning', keychain])
	status.identity = identityState(parseIdentities(valid.stdout), parseIdentities(all.stdout), status.certificate.sha1)
	if (status.identity === 'missing') status.detail = 'the certificate has no private key in the keychain'
	return status
}

/** Unlock Helm's keychain (security asks for the password itself), run `work`, lock it again whatever happens. */
export async function withUnlockedKeychain<T>(
	deps: Pick<SigningDeps, 'paths' | 'run' | 'out' | 'err' | 'trapSignals' | 'runSync' | 'exit'>,
	work: () => Promise<T>,
): Promise<T> {
	const keychain = deps.paths.signingKeychain
	deps.out(`Unlocking Helm's signing keychain (${keychain}): security asks for its password.`)
	// Ctrl+C (or a closed terminal) mid-signing still locks the keychain before exiting.
	return withInterruptCleanup(
		deps,
		() => lockKeychainSync(deps, keychain),
		async () => {
			try {
				const unlock = await deps.run(SECURITY, ['unlock-keychain', keychain], { stdio: 'inherit' })
				if (unlock.code !== 0) throw new SigningError('The signing keychain was not unlocked (wrong password?).')
				return await work()
			} finally {
				const lock = await deps.run(SECURITY, ['lock-keychain', keychain])
				if (lock.code !== 0) deps.err(`Warning: could not lock ${keychain}: ${firstLine(lock.stderr)}`)
			}
		},
	)
}

async function defaultTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'helm-signing-'))
	await chmod(dir, 0o700)
	return dir
}

async function must(
	deps: Pick<SigningDeps, 'run'>,
	what: string,
	command: string,
	args: string[],
	stdio?: 'inherit' | 'prompt',
) {
	const result = await deps.run(command, args, stdio ? { stdio } : undefined)
	if (result.code !== 0)
		throw new SigningError(
			`${what} failed${result.stderr ? `: ${firstLine(result.stderr)}` : ` (exit ${result.code})`}`,
		)
	return result
}

function sameList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index])
}

export const FORCE_WARNING = `A new certificate changes the designated requirement of everything Helm signs.
macOS then treats the terminal host and Helm.app as new apps: their Full Disk Access
grant stops working, and so does the access of every terminal the host already started,
until you grant it again (helm terminal-host install, then System Settings).`

/** `helm signing setup [--force]`. Returns the exit code. */
export async function signingSetup(deps: SigningDeps, options: { force: boolean }): Promise<number> {
	const keychain = deps.paths.signingKeychain
	const exists = deps.exists ?? existsSync
	if (!deps.isTTY) {
		deps.err(
			'helm signing setup is interactive (security asks for the keychain password): run it in your own terminal.',
		)
		return 1
	}
	if (exists(keychain)) {
		if (!options.force) {
			deps.err(`Helm's signing keychain already exists: ${keychain}`)
			deps.err('Nothing changed. Use --force only to replace the certificate (see helm signing setup --help).')
			return 1
		}
		deps.out(FORCE_WARNING)
		const answer = (await deps.ask('Type yes to create a new certificate: ')).trim()
		if (answer !== 'yes') {
			deps.out('Nothing changed.')
			return 1
		}
	}

	const before = parseKeychainList(
		(await must(deps, 'Reading the keychain search list', SECURITY, ['list-keychains', '-d', 'user'])).stdout,
	)
	if (before.includes(keychain)) {
		deps.err(`${keychain} is in your keychain search list; Helm keeps its keychain out of it. Remove it there first.`)
		return 1
	}
	const tmp = await (deps.makeTempDir ?? defaultTempDir)()
	// Ctrl+C or a closed terminal at any prompt below: the private key's temp dir goes and the keychain is
	// locked before exiting (130). The normal path does the same in `finally`.
	const removeTrap = trapInterrupt(deps, () => {
		rmSync(tmp, { recursive: true, force: true })
		if (exists(keychain)) lockKeychainSync(deps, keychain)
	})
	try {
		if (exists(keychain)) await must(deps, 'Deleting the old signing keychain', SECURITY, ['delete-keychain', keychain])
		deps.out(`Creating Helm's signing keychain ${keychain}.`)
		deps.out('security asks for a NEW password for it. Helm never stores it: you type it again for every install.')
		await must(deps, 'Creating the keychain', SECURITY, ['create-keychain', keychain], 'inherit')
		// create-keychain may add the new keychain to the search list: put the list back exactly as it was.
		const afterCreate = parseKeychainList(
			(await must(deps, 'Reading the keychain search list', SECURITY, ['list-keychains', '-d', 'user'])).stdout,
		)
		if (!sameList(afterCreate, before))
			await must(deps, 'Restoring the keychain search list', SECURITY, [
				'list-keychains',
				'-d',
				'user',
				'-s',
				...before,
			])
		await must(deps, 'Setting the keychain to lock itself', SECURITY, [
			'set-keychain-settings',
			'-l',
			'-u',
			'-t',
			'300',
			keychain,
		])

		const key = join(tmp, 'key.pem')
		const cert = join(tmp, 'cert.pem')
		const config = join(tmp, 'cert.cnf')
		await writeFile(config, certificateConfig(), { mode: 0o600 })
		await must(deps, 'Generating the key', OPENSSL, ['genrsa', '-out', key, '2048'])
		await chmod(key, 0o600)
		await must(deps, 'Creating the certificate', OPENSSL, [
			'req',
			'-new',
			'-x509',
			'-sha256',
			'-key',
			key,
			'-out',
			cert,
			'-days',
			String(CERT_VALID_DAYS),
			'-config',
			config,
			'-extensions',
			'ext',
		])
		await must(deps, 'Importing the key', SECURITY, [
			'import',
			key,
			'-k',
			keychain,
			'-t',
			'priv',
			'-f',
			'openssl',
			'-T',
			CODESIGN,
		])
		// The key now lives only in the keychain: its PEM copy goes before any further step or prompt.
		await rm(key, { force: true })
		await must(deps, 'Importing the certificate', SECURITY, ['import', cert, '-k', keychain])
		deps.out('Allowing codesign to use the key without a dialog: security asks for the keychain password again.')
		await must(
			deps,
			'Setting the key partition list',
			SECURITY,
			['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', keychain],
			'prompt',
		)
	} finally {
		try {
			await rm(tmp, { recursive: true, force: true })
			if (exists(keychain)) {
				const lock = await deps.run(SECURITY, ['lock-keychain', keychain])
				if (lock.code !== 0) deps.err(`Warning: could not lock ${keychain}: ${firstLine(lock.stderr)}`)
			}
		} finally {
			removeTrap()
		}
	}

	const after = parseKeychainList(
		(await must(deps, 'Reading the keychain search list', SECURITY, ['list-keychains', '-d', 'user'])).stdout,
	)
	if (!sameList(after, before)) {
		deps.err('Warning: your keychain search list changed during setup. Before:')
		for (const item of before) deps.err(`  ${item}`)
		deps.err(`Restore it with: security list-keychains -d user -s ${before.map(item => `"${item}"`).join(' ')}`)
		return 1
	}
	const status = await readSigningStatus(deps)
	if (!status.certificate || status.identity === 'missing') {
		deps.err(`The signing identity is not usable: ${status.detail ?? 'unknown reason'}`)
		return 1
	}
	deps.out(
		`Signing identity ready: "${SIGNING_CERT_NAME}" (SHA-1 ${status.certificate.sha1}), valid until ${status.certificate.notAfter.toISOString().slice(0, 10)}.`,
	)
	deps.out('The keychain is locked and not in your search list. Next: helm fda install')
	return 0
}

/** Check that an identity exists before a command asks for the keychain password. */
export async function requireSigningIdentity(
	deps: Pick<SigningDeps, 'paths' | 'run' | 'exists'>,
): Promise<CertificateInfo> {
	const status = await readSigningStatus(deps)
	if (!status.certificate || status.identity === 'missing')
		throw new SigningError(`No signing identity: ${status.detail ?? 'unknown'}. Run: helm signing setup`)
	if (status.certificate.notAfter.getTime() < Date.now())
		throw new SigningError('The signing certificate has expired. Run: helm signing setup --force')
	return status.certificate
}

// ---------- codesign ----------

/** `codesign -d -r- PATH` (stdout and stderr) → the designated requirement text, or null. */
export function parseDesignatedRequirement(output: string): string | null {
	for (const line of output.split('\n')) {
		const match = /^\s*(#\s*)?designated\s*=>\s*(.+?)\s*$/.exec(line)
		// `# designated => cdhash H"…"` is codesign's implicit requirement of an ad-hoc signature.
		if (match?.[2]) return match[1] ? null : match[2]
	}
	return null
}

/** The requirement Helm's certificate gives a bundle with `identifier`. */
export function expectedDesignatedRequirement(identifier: string, sha1: string): string {
	return `identifier "${identifier}" and certificate leaf = H"${sha1.toLowerCase()}"`
}

/** Exactly `identifier "<id>" and certificate leaf = H"<sha1>"` (hash case and spacing aside). */
export function designatedRequirementMatches(actual: string | null, identifier: string, sha1: string): boolean {
	if (!actual) return false
	const normalize = (text: string) =>
		text
			.replace(/\s+/g, ' ')
			.trim()
			.replace(/H"([0-9A-Fa-f]+)"/g, (_, hex: string) => `H"${hex.toLowerCase()}"`)
	return normalize(actual) === normalize(expectedDesignatedRequirement(identifier, sha1))
}

export async function readDesignatedRequirement(run: CommandRunner, path: string): Promise<string | null> {
	const result = await run(CODESIGN, ['-d', '-r-', path])
	if (result.code !== 0) return null
	return parseDesignatedRequirement(`${result.stdout}\n${result.stderr}`)
}

/**
 * Sign `bundle` with Helm's certificate (the keychain must be unlocked). No hardened runtime and no
 * timestamp: a local identity, nothing notarized. Verify afterwards with `verifyBundle`.
 */
export async function signBundle(
	deps: Pick<SigningDeps, 'paths' | 'run'>,
	bundle: string,
	options: { deep: boolean },
): Promise<void> {
	const sign = await deps.run(CODESIGN, [
		'--force',
		...(options.deep ? ['--deep'] : []),
		'--sign',
		SIGNING_CERT_NAME,
		'--keychain',
		deps.paths.signingKeychain,
		'--timestamp=none',
		bundle,
	])
	if (sign.code !== 0) throw new SigningError(`codesign failed: ${firstLine(sign.stderr) || `exit ${sign.code}`}`)
}

/** `codesign --verify --strict` plus the exact designated requirement; returns the requirement. */
export async function verifyBundle(
	deps: Pick<SigningDeps, 'run'>,
	bundle: string,
	identifier: string,
	sha1: string,
	options: { deep: boolean },
): Promise<string> {
	const verify = await deps.run(CODESIGN, ['--verify', ...(options.deep ? ['--deep'] : []), '--strict', bundle])
	if (verify.code !== 0)
		throw new SigningError(`codesign --verify failed: ${firstLine(verify.stderr) || `exit ${verify.code}`}`)
	const requirement = await readDesignatedRequirement(deps.run, bundle)
	if (!designatedRequirementMatches(requirement, identifier, sha1))
		throw new SigningError(
			`Unexpected designated requirement: ${requirement ?? 'none'} (expected ${expectedDesignatedRequirement(identifier, sha1)})`,
		)
	return requirement as string
}
