import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import { findConflictingHelmDesktopPids } from '../app/scripts/profile-switch-attestation-safety.mjs'
import { runSigningCli, runTerminalHostCli } from '../src/cli/terminal-host.js'
import {
	chooseDesktopExecutable,
	desktopLaunchCommand,
	findDesktopProcesses,
	installDesktop,
	installFda,
} from '../src/terminal-host/desktop-app.js'
import {
	type InstallerDeps,
	disableTerminalHost,
	enableTerminalHost,
	grantInstructions,
	hostInfoPlist,
	hostLaunchAgentPlist,
	installTerminalHost,
	parseLaunchctlPrint,
	swapIntoPlace,
	uninstallTerminalHost,
	waitForHost,
} from '../src/terminal-host/installer.js'
import type { HelloResponse } from '../src/terminal-host/protocol.js'
import {
	DESKTOP_BUNDLE_ID,
	TERMINAL_HOST_BUNDLE_ID,
	TERMINAL_HOST_LABEL,
	installedMarkerSchema,
	terminalHostPaths,
} from '../src/terminal-host/protocol.js'
import type { RunOptions, RunResult } from '../src/terminal-host/run.js'
import {
	certificateConfig,
	designatedRequirementMatches,
	expectedDesignatedRequirement,
	identityState,
	parseCertificateOutput,
	parseDesignatedRequirement,
	parseIdentities,
	parseKeychainList,
	signingSetup,
	withUnlockedKeychain,
} from '../src/terminal-host/signing.js'

const execFileAsync = promisify(execFile)

// ---------- fixtures ----------

let fixtureDir = ''
let certPem = ''
let certSha1 = ''

before(() => {
	fixtureDir = mkdtempSync(join(tmpdir(), 'hr-th-cert-'))
	writeFileSync(join(fixtureDir, 'cert.cnf'), certificateConfig())
	execFileSync('/usr/bin/openssl', ['genrsa', '-out', join(fixtureDir, 'key.pem'), '2048'], { stdio: 'ignore' })
	execFileSync(
		'/usr/bin/openssl',
		[
			'req',
			'-new',
			'-x509',
			'-sha256',
			'-key',
			join(fixtureDir, 'key.pem'),
			'-out',
			join(fixtureDir, 'cert.pem'),
			'-days',
			'1095',
			'-config',
			join(fixtureDir, 'cert.cnf'),
			'-extensions',
			'ext',
		],
		{ stdio: 'ignore' },
	)
	certPem = readFileSync(join(fixtureDir, 'cert.pem'), 'utf8')
	certSha1 = new X509Certificate(certPem).fingerprint.replace(/:/g, '')
})

after(() => {
	if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
})

interface Call {
	command: string
	args: string[]
	options?: RunOptions
}

type Handler = (call: Call) => Partial<RunResult> | undefined

function fakeRunner(handler: Handler) {
	const calls: Call[] = []
	const run = async (command: string, args: readonly string[], options?: RunOptions): Promise<RunResult> => {
		const call = { command, args: [...args], options }
		calls.push(call)
		const result = handler(call) ?? {}
		return { code: result.code ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
	}
	return { run, calls }
}

function certOutput(): string {
	return `SHA-256 hash: ${'A'.repeat(64)}\nSHA-1 hash: ${certSha1}\nkeychain: "x"\n${certPem}`
}

function hello(overrides: Partial<HelloResponse> = {}): HelloResponse {
	return {
		ok: true,
		protocol: 1,
		pid: 4242,
		build: 'b1',
		executable: '/x/helm-terminal-host',
		fda: 'granted',
		roots: ['/tmp/helm-501'],
		...overrides,
	}
}

function tempHome(): string {
	const home = mkdtempSync(join(tmpdir(), 'hr-th-home-'))
	return home
}

/** A world of fake macOS tools: keychain present with the fixture cert, codesign signing with it. */
function world(options: {
	home: string
	loaded?: boolean
	hello?: HelloResponse | (() => HelloResponse)
	signFails?: boolean
	requirementId?: string
	keychain?: boolean
	/** `ps -A -ww -o pid=,args=` output (running desktops). */
	ps?: string
}) {
	const paths = terminalHostPaths(options.home)
	// A virtual clock (sleep advances it), so a wait loop can never spin forever in a test.
	let clock = new Date('2026-12-17T12:00:00Z').getTime()
	// The running host's pid: a new one on every bootstrap / kickstart.
	let hostPid = 4242
	if (options.keychain !== false) {
		mkdirSync(dirname(paths.signingKeychain), { recursive: true })
		writeFileSync(paths.signingKeychain, 'fake keychain')
	}
	let loaded = options.loaded ?? false
	const fake = fakeRunner(call => {
		const [first] = call.args
		if (call.command === '/usr/bin/security' && first === 'find-certificate') return { stdout: certOutput() }
		if (call.command === '/usr/bin/security' && first === 'find-identity')
			return {
				stdout: call.args.includes('-v')
					? '     0 valid identities found\n'
					: `  1) ${certSha1} "Helm Local Code Signing" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found\n`,
			}
		if (call.command === '/usr/bin/codesign' && first === '--force')
			return options.signFails ? { code: 1, stderr: 'boom' } : {}
		if (call.command === '/usr/bin/codesign' && first === '-d') {
			const id =
				options.requirementId ?? (call.args.at(-1)?.endsWith('Helm.app') ? DESKTOP_BUNDLE_ID : TERMINAL_HOST_BUNDLE_ID)
			return {
				stderr: `Executable=${call.args.at(-1)}\n`,
				stdout: `designated => ${expectedDesignatedRequirement(id, certSha1)}\n`,
			}
		}
		if (call.command === '/bin/launchctl' && first === 'print')
			return loaded ? { stdout: '\tstate = running\n\tpid = 4242\n' } : { code: 113 }
		if (call.command === '/bin/launchctl' && first === 'bootstrap') {
			loaded = true
			hostPid++
		}
		if (call.command === '/bin/launchctl' && first === 'kickstart') hostPid++
		if (call.command === '/bin/launchctl' && first === 'bootout') loaded = false
		if (call.command === '/bin/cp') {
			const target = call.args.at(-1) as string
			mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true })
			writeFileSync(join(target, 'Contents', 'Info.plist'), '<plist/>')
			writeFileSync(join(target, 'Contents', 'MacOS', 'Electron'), '')
		}
		if (call.command === '/bin/ps') return { stdout: options.ps ?? '' }
		return undefined
	})
	const out: string[] = []
	const err: string[] = []
	const created: unknown[] = []
	const deps: InstallerDeps = {
		paths,
		run: fake.run,
		out: line => out.push(line),
		err: line => err.push(line),
		isTTY: true,
		ask: async () => '',
		uid: 501,
		repoRoot: options.home,
		client: () => ({
			hello: async () => ({
				...(typeof options.hello === 'function' ? options.hello() : (options.hello ?? hello())),
				pid: hostPid,
			}),
			create: async request => {
				created.push(request)
				return { ok: true, result: 'created', masterPid: 1 }
			},
			lookup: async () => ({ ok: true, state: 'absent', masterPid: null, ledger: null }),
			list: async () => ({ ok: true, entries: [] }),
		}),
		buildTerminalHost: async ({ outDir }) => {
			mkdirSync(outDir, { recursive: true })
			writeFileSync(join(outDir, 'helm-terminal-host'), '#!/bin/sh\n')
			return { executable: join(outDir, 'helm-terminal-host'), build: 'b1' }
		},
		sleep: async ms => {
			clock += ms
		},
		now: () => new Date(clock),
		random: () => 'abcdef01',
		// Never install real signal handlers in a test.
		trapSignals: () => () => undefined,
	}
	return { deps, paths, calls: fake.calls, out, err, created, isLoaded: () => loaded, hostPid: () => hostPid }
}

const okProbe = async () => ({ ok: true, lines: ['  ✓ ls ~/Documents: ok'] })
const badProbe = async () => ({ ok: false, lines: ['  ✗ ls ~/Documents: Operation not permitted'] })

function securityArgs(calls: Call[]): string[][] {
	return calls.filter(call => call.command === '/usr/bin/security').map(call => call.args)
}

// ---------- signing parsers ----------

test('parses the keychain search list', () => {
	assert.deepEqual(
		parseKeychainList('    "/Users/j/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"\n'),
		['/Users/j/Library/Keychains/login.keychain-db', '/Library/Keychains/System.keychain'],
	)
})

test('reads the certificate and cross-checks the printed SHA-1', () => {
	const cert = parseCertificateOutput(certOutput())
	assert.equal(cert?.sha1, certSha1)
	assert.match(cert?.subject ?? '', /Helm Local Code Signing/)
	assert.ok((cert?.notAfter.getTime() ?? 0) > Date.now() + 1000 * 86_400_000)
	assert.equal(parseCertificateOutput(`SHA-1 hash: ${'0'.repeat(40)}\n${certPem}`), null)
	assert.equal(parseCertificateOutput('nothing'), null)
})

test('the generated certificate is a code-signing leaf', () => {
	const cert = new X509Certificate(certPem)
	assert.equal(cert.ca, false)
	const text = execFileSync('/usr/bin/openssl', ['x509', '-noout', '-text', '-in', join(fixtureDir, 'cert.pem')], {
		encoding: 'utf8',
	})
	assert.match(text, /Basic Constraints: critical\s+CA:FALSE/)
	assert.match(text, /Key Usage: critical\s+Digital Signature/)
	assert.match(text, /Extended Key Usage: critical\s+Code Signing/)
})

test('identity: valid, untrusted self-signed, or missing', () => {
	const all = parseIdentities(
		`  1) ${certSha1} "Helm Local Code Signing" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found`,
	)
	assert.deepEqual(all, [{ sha1: certSha1, name: 'Helm Local Code Signing', problem: 'CSSMERR_TP_NOT_TRUSTED' }])
	assert.equal(identityState([], all, certSha1), 'untrusted')
	assert.equal(identityState(all, all, certSha1), 'valid')
	assert.equal(identityState([], all, '0'.repeat(40)), 'missing')
	const revoked = parseIdentities(`  1) ${certSha1} "Helm Local Code Signing" (CSSMERR_TP_CERT_REVOKED)`)
	assert.equal(identityState([], revoked, certSha1), 'missing')
})

test('designated requirement parsing and exact matching', () => {
	const sha = 'AB'.repeat(20)
	const output = `Executable=/x\ndesignated => identifier "${TERMINAL_HOST_BUNDLE_ID}" and certificate leaf = H"${sha.toLowerCase()}"\n`
	const parsed = parseDesignatedRequirement(output)
	assert.equal(designatedRequirementMatches(parsed, TERMINAL_HOST_BUNDLE_ID, sha), true)
	assert.equal(designatedRequirementMatches(parsed, DESKTOP_BUNDLE_ID, sha), false)
	assert.equal(designatedRequirementMatches(parsed, TERMINAL_HOST_BUNDLE_ID, 'CD'.repeat(20)), false)
	// An ad-hoc signature only has an implicit cdhash requirement.
	assert.equal(parseDesignatedRequirement('# designated => cdhash H"740d77bf6cc5f14e969a87b79b579f7a0859c619"'), null)
	// Anything more than identifier + leaf is not ours.
	assert.equal(
		designatedRequirementMatches(
			`${expectedDesignatedRequirement(TERMINAL_HOST_BUNDLE_ID, sha)} or anchor apple`,
			TERMINAL_HOST_BUNDLE_ID,
			sha,
		),
		false,
	)
})

test('reads a real designated requirement from codesign', async t => {
	if (process.platform !== 'darwin') return t.skip('macOS only')
	const { stdout, stderr } = await execFileAsync('/usr/bin/codesign', [
		'-d',
		'-r-',
		'/System/Applications/Utilities/Terminal.app',
	])
	assert.equal(parseDesignatedRequirement(`${stdout}\n${stderr}`), 'identifier "com.apple.Terminal" and anchor apple')
})

// ---------- signing setup ----------

test('signing setup refuses without a terminal', async () => {
	const home = tempHome()
	try {
		const w = world({ home, keychain: false })
		w.deps.isTTY = false
		assert.equal(await signingSetup(w.deps, { force: false }), 1)
		assert.equal(w.calls.length, 0)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('signing setup refuses an existing keychain without --force and asks for yes with it', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		assert.equal(await signingSetup(w.deps, { force: false }), 1)
		assert.equal(w.calls.length, 0)
		w.deps.ask = async () => 'y'
		assert.equal(await signingSetup(w.deps, { force: true }), 1)
		assert.equal(w.calls.length, 0)
		assert.ok(w.out.some(line => /Full Disk Access/.test(line)))
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('signing setup: own keychain, security prompts itself, search list restored, locked at the end', async () => {
	const home = tempHome()
	try {
		const w = world({ home, keychain: false })
		mkdirSync(dirname(w.paths.signingKeychain), { recursive: true })
		const list = '    "/Users/j/Library/Keychains/login.keychain-db"\n'
		let listed = list
		const keychain = w.paths.signingKeychain
		const tmpDirs: string[] = []
		w.deps.makeTempDir = async () => {
			const dir = mkdtempSync(join(tmpdir(), 'hr-th-sign-'))
			tmpDirs.push(dir)
			return dir
		}
		const inner = w.deps.run
		w.deps.run = async (command, args, options) => {
			if (command === '/usr/bin/security' && args[0] === 'list-keychains') {
				const result = await inner(command, args, options)
				if (args.includes('-s')) listed = list
				return { ...result, stdout: listed }
			}
			if (command === '/usr/bin/security' && args[0] === 'create-keychain') {
				writeFileSync(keychain, 'kc')
				listed = `${list}    "${keychain}"\n` // create-keychain added it to the search list
			}
			if (command === '/usr/bin/openssl') {
				const outIndex = args.indexOf('-out')
				writeFileSync(args[outIndex + 1] as string, 'pem')
			}
			return inner(command, args, options)
		}
		assert.equal(await signingSetup(w.deps, { force: false }), 0)
		const security = securityArgs(w.calls)
		const ops = security.map(args => args[0])
		assert.deepEqual(ops.slice(0, 4), ['list-keychains', 'create-keychain', 'list-keychains', 'list-keychains'])
		// create-keychain gets no password: security prompts on the terminal (stdio inherit).
		const create = w.calls.find(call => call.args[0] === 'create-keychain')
		assert.deepEqual(create?.args, ['create-keychain', keychain])
		assert.equal(create?.options?.stdio, 'inherit')
		// The search list is put back exactly.
		assert.deepEqual(security[3], [
			'list-keychains',
			'-d',
			'user',
			'-s',
			'/Users/j/Library/Keychains/login.keychain-db',
		])
		assert.ok(security.some(args => args.join(' ') === `set-keychain-settings -l -u -t 300 ${keychain}`))
		const importKey = security.find(args => args[0] === 'import' && args.includes('priv'))
		assert.deepEqual(importKey?.slice(2), ['-k', keychain, '-t', 'priv', '-f', 'openssl', '-T', '/usr/bin/codesign'])
		const partition = w.calls.find(call => call.args[0] === 'set-key-partition-list')
		assert.deepEqual(partition?.args, ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', keychain])
		assert.notEqual(partition?.options?.stdio, undefined)
		assert.ok(ops.indexOf('lock-keychain') > ops.indexOf('set-key-partition-list'))
		// No password-like flag anywhere.
		for (const call of w.calls) {
			if (['create-keychain', 'unlock-keychain', 'delete-keychain'].includes(call.args[0] as string))
				assert.ok(!call.args.includes('-p'), call.args.join(' '))
			if (call.args[0] === 'set-key-partition-list') assert.ok(!call.args.includes('-k'), call.args.join(' '))
			assert.equal(call.options?.env, undefined)
		}
		// The private temp dir is gone.
		for (const dir of tmpDirs) assert.equal(existsSync(dir), false)
		const req = w.calls.find(call => call.command === '/usr/bin/openssl' && call.args[0] === 'req')
		assert.deepEqual(req?.args.slice(req.args.indexOf('-days'), req.args.indexOf('-days') + 2), ['-days', '1095'])
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

// ---------- plists ----------

test('Info.plist and LaunchAgent plist are valid and carry the required keys', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'hr-th-plist-'))
	try {
		const paths = terminalHostPaths('/Users/x')
		const info = hostInfoPlist('build-1')
		const agent = hostLaunchAgentPlist(paths)
		for (const key of [
			'CFBundleIdentifier',
			'CFBundleExecutable',
			'CFBundlePackageType',
			'LSUIElement',
			'LSBackgroundOnly',
		])
			assert.match(info, new RegExp(`<key>${key}</key>`))
		assert.match(info, /<string>dev\.neumie\.helm\.terminal-host<\/string>/)
		assert.match(info, /<key>CFBundleVersion<\/key>\n\t<string>build-1<\/string>/)
		assert.match(agent, new RegExp(`<string>${TERMINAL_HOST_LABEL}</string>`))
		assert.match(agent, /<key>ProcessType<\/key>\n\t<string>Interactive<\/string>/)
		assert.match(agent, /<key>AbandonProcessGroup<\/key>\n\t<true\/>/)
		assert.match(agent, /<key>KeepAlive<\/key>\n\t<true\/>/)
		assert.match(
			agent,
			/<string>\/Users\/x\/\.helm\/terminal-host\/HelmTerminalHost\.app\/Contents\/MacOS\/helm-terminal-host<\/string>\n\t\t<string>serve<\/string>/,
		)
		if (process.platform !== 'darwin') return t.skip('plutil is macOS only')
		writeFileSync(join(dir, 'info.plist'), info)
		writeFileSync(join(dir, 'agent.plist'), agent)
		await execFileAsync('/usr/bin/plutil', ['-lint', join(dir, 'info.plist'), join(dir, 'agent.plist')])
		const { stdout } = await execFileAsync('/usr/bin/plutil', [
			'-extract',
			'ProgramArguments',
			'json',
			'-o',
			'-',
			join(dir, 'agent.plist'),
		])
		assert.deepEqual(JSON.parse(stdout), [paths.executable, 'serve'])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('launchctl print parsing', () => {
	assert.deepEqual(parseLaunchctlPrint(113, ''), { loaded: false, state: null, pid: null })
	assert.deepEqual(
		parseLaunchctlPrint(0, 'gui/501/x = {\n\tstate = running\n\tpid = 77\n\tendpoints = {\n\t\tstate = idle\n'),
		{
			loaded: true,
			state: 'running',
			pid: 77,
		},
	)
	assert.deepEqual(parseLaunchctlPrint(0, '\tstate = not running\n'), { loaded: true, state: 'not running', pid: null })
})

test('grant instructions are Czech and name the bundle path', () => {
	const lines = grantInstructions([
		{ name: 'Helm Terminal Host', path: '/Users/x/.helm/terminal-host/HelmTerminalHost.app' },
	])
	assert.match(
		lines.join('\n'),
		/ {2}1\. Nastavení systému → Soukromí a zabezpečení → Plný přístup k disku → \+ \(potvrďte Touch ID nebo heslem\)/,
	)
	assert.match(
		lines.join('\n'),
		/ {2}2\. ⌘⇧G → \/Users\/x\/\.helm\/terminal-host\/HelmTerminalHost\.app → Otevřít → zkontrolujte, že je „Helm Terminal Host“ zapnutý/,
	)
	assert.doesNotMatch(lines.join('\n'), /Systémové/)
})

test('swapIntoPlace keeps a running inode and removes the old bundle', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'hr-th-swap-'))
	try {
		const target = join(dir, 'Host.app')
		const staged = join(dir, '.staging', 'Host.app')
		mkdirSync(join(target, 'bin'), { recursive: true })
		writeFileSync(join(target, 'bin', 'x'), 'old')
		const oldIno = statSync(join(target, 'bin', 'x')).ino
		mkdirSync(join(staged, 'bin'), { recursive: true })
		writeFileSync(join(staged, 'bin', 'x'), 'new')
		await swapIntoPlace(staged, target, '1')
		assert.equal(readFileSync(join(target, 'bin', 'x'), 'utf8'), 'new')
		assert.notEqual(statSync(join(target, 'bin', 'x')).ino, oldIno)
		assert.deepEqual(
			execFileSync('/bin/ls', ['-a', dir], { encoding: 'utf8' })
				.split('\n')
				.filter(name => name.startsWith('.old')),
			[],
		)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------- install / enable / disable / uninstall ----------

test('install without a grant: signed, verified, bootstrapped, NO marker, grant steps printed', async () => {
	const home = tempHome()
	try {
		const w = world({ home, hello: hello({ fda: 'denied' }) })
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		const exe = w.paths.executable
		assert.equal(readFileSync(exe, 'utf8'), '#!/bin/sh\n')
		assert.equal(statSync(exe).mode & 0o777, 0o755)
		assert.match(
			readFileSync(join(w.paths.bundle, 'Contents', 'Info.plist'), 'utf8'),
			/dev\.neumie\.helm\.terminal-host/,
		)
		const ops = w.calls.map(call => `${call.command.split('/').pop()} ${call.args[0]}`)
		const unlock = ops.indexOf('security unlock-keychain')
		const sign = ops.indexOf('codesign --force')
		const lock = ops.indexOf('security lock-keychain')
		const verify = ops.indexOf('codesign --verify')
		assert.ok(unlock >= 0 && unlock < sign && sign < lock && lock < verify, ops.join('\n'))
		const signCall = w.calls[sign] as Call
		assert.deepEqual(signCall.args.slice(0, 6), [
			'--force',
			'--sign',
			'Helm Local Code Signing',
			'--keychain',
			w.paths.signingKeychain,
			'--timestamp=none',
		])
		assert.ok(!signCall.args.includes('--options'))
		assert.equal(w.calls[unlock]?.options?.stdio, 'inherit')
		assert.ok(ops.includes('launchctl bootstrap'))
		assert.equal(existsSync(w.paths.plist), true)
		assert.equal(existsSync(w.paths.installed), false)
		assert.match(w.out.join('\n'), /Plný přístup k disku/)
		assert.match(w.out.join('\n'), /helm terminal-host enable/)
		// Staging is gone.
		assert.deepEqual(
			execFileSync('/bin/ls', ['-a', w.paths.dir], { encoding: 'utf8' })
				.split('\n')
				.filter(name => name.startsWith('.staging')),
			[],
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('install with a grant enables after the probe; an unchanged loaded job is kickstarted', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		const marker = installedMarkerSchema.parse(JSON.parse(readFileSync(w.paths.installed, 'utf8')))
		assert.equal(marker.build, 'b1')
		assert.equal(marker.certificateSha1, certSha1)
		assert.equal(marker.designatedRequirement, expectedDesignatedRequirement(TERMINAL_HOST_BUNDLE_ID, certSha1))
		assert.equal(statSync(w.paths.installed).mode & 0o777, 0o600)
		// Second install: job loaded, same plist → kickstart -k, no bootstrap.
		const before = w.calls.length
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		const later = w.calls
			.slice(before)
			.filter(call => call.command === '/bin/launchctl')
			.map(call => call.args.join(' '))
		assert.ok(later.includes(`kickstart -k gui/501/${TERMINAL_HOST_LABEL}`), later.join('\n'))
		assert.ok(!later.some(line => line.startsWith('bootstrap')))
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('install locks the keychain even when signing fails and leaves nothing installed', async () => {
	const home = tempHome()
	try {
		const w = world({ home, signFails: true })
		await assert.rejects(installTerminalHost(w.deps, okProbe), /codesign failed/)
		const ops = w.calls.map(call => call.args[0])
		assert.ok(ops.lastIndexOf('lock-keychain') > ops.indexOf('--force'))
		assert.equal(existsSync(w.paths.bundle), false)
		assert.equal(existsSync(w.paths.plist), false)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('install refuses a bundle whose requirement is not exactly ours', async () => {
	const home = tempHome()
	try {
		const w = world({ home, requirementId: 'com.example.other' })
		await assert.rejects(installTerminalHost(w.deps, okProbe), /Unexpected designated requirement/)
		assert.equal(existsSync(w.paths.bundle), false)
		assert.equal(
			w.calls.some(call => call.command === '/bin/launchctl'),
			false,
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('install waits for the new build and refuses without a terminal or identity', async () => {
	const home = tempHome()
	try {
		let n = 0
		const w = world({ home, hello: () => hello({ build: ++n < 3 ? 'old' : 'b1', fda: 'denied' }) })
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		assert.ok(n >= 3)
		w.deps.isTTY = false
		assert.equal(await installTerminalHost(w.deps, okProbe), 1)
		const noKey = world({ home: tempHome(), keychain: false })
		await assert.rejects(installTerminalHost(noKey.deps, okProbe), /helm signing setup/)
		rmSync(dirname(dirname(noKey.paths.dir)), { recursive: true, force: true })
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('enable refuses without FDA or with a failing probe; disable and uninstall keep the ledger', async () => {
	const home = tempHome()
	try {
		const w = world({ home, hello: hello({ fda: 'denied' }) })
		await installTerminalHost(w.deps, okProbe)
		assert.equal(await enableTerminalHost(w.deps, okProbe), 1)
		assert.match(w.err.join('\n'), /Plný přístup k disku/)
		const granted = world({ home })
		assert.equal(await enableTerminalHost(granted.deps, badProbe), 1)
		assert.equal(existsSync(granted.paths.installed), false)
		assert.equal(await enableTerminalHost(granted.deps, okProbe), 0)
		assert.equal(existsSync(granted.paths.installed), true)
		assert.equal(await disableTerminalHost(granted.deps), 0)
		assert.equal(existsSync(granted.paths.installed), false)
		assert.equal(existsSync(granted.paths.bundle), true)
		writeFileSync(granted.paths.ledger, '{}\n')
		granted.deps.run = w.deps.run // loaded job
		assert.equal(await uninstallTerminalHost(granted.deps), 0)
		assert.equal(existsSync(granted.paths.bundle), false)
		assert.equal(existsSync(granted.paths.plist), false)
		assert.equal(existsSync(granted.paths.ledger), true)
		assert.ok(w.calls.some(call => call.args.join(' ') === `bootout gui/501/${TERMINAL_HOST_LABEL}`))
		assert.match(granted.out.join('\n'), /Running terminals stay alive/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

// ---------- desktop ----------

test('desktop install clones with cp -c, sets the identity, signs --deep, writes its marker', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		const dist = join(home, 'app', 'node_modules', 'electron', 'dist')
		mkdirSync(join(dist, 'Electron.app'), { recursive: true })
		writeFileSync(join(dist, 'version'), '43.0.0')
		assert.equal(await installDesktop(w.deps), 0)
		const cp = w.calls.find(call => call.command === '/bin/cp')
		assert.deepEqual(cp?.args.slice(0, 3), ['-c', '-R', join(dist, 'Electron.app')])
		const buddy = w.calls.filter(call => call.command === '/usr/libexec/PlistBuddy').map(call => call.args[1])
		assert.deepEqual(buddy, [
			'Set :CFBundleIdentifier dev.neumie.helm',
			'Set :CFBundleName Helm',
			'Set :CFBundleDisplayName Helm',
		])
		const sign = w.calls.find(call => call.command === '/usr/bin/codesign' && call.args[0] === '--force')
		assert.deepEqual(sign?.args.slice(0, 2), ['--force', '--deep'])
		const verify = w.calls.find(call => call.command === '/usr/bin/codesign' && call.args[0] === '--verify')
		assert.deepEqual(verify?.args.slice(0, 3), ['--verify', '--deep', '--strict'])
		const marker = JSON.parse(readFileSync(w.paths.desktopInstalled, 'utf8'))
		assert.equal(marker.electronVersion, '43.0.0')
		assert.equal(marker.designatedRequirement, expectedDesignatedRequirement(DESKTOP_BUNDLE_ID, certSha1))
		assert.equal(existsSync(join(w.paths.desktopBundle, 'Contents', 'Info.plist')), true)
		assert.match(w.out.join('\n'), /„Helm“/)
		assert.equal(
			chooseDesktopExecutable({ home, repoRoot: home }).executable,
			join(w.paths.desktopBundle, 'Contents', 'MacOS', 'Electron'),
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('bun run start picks Helm.app only with a valid marker, the bundle and the same Electron', () => {
	const home = '/Users/x'
	const paths = terminalHostPaths(home)
	const exe = join(paths.desktopBundle, 'Contents', 'MacOS', 'Electron')
	const marker = JSON.stringify({
		version: 1,
		installedAt: 'now',
		electronVersion: '43.0.0',
		designatedRequirement: 'r',
		certificateSha1: 's',
	})
	const files = (version: string, markerText: string | null) => (path: string) => {
		if (path === paths.desktopInstalled) {
			if (markerText === null) throw Object.assign(new Error('nope'), { code: 'ENOENT' })
			return markerText
		}
		if (path.endsWith('/electron/dist/version')) return `${version}\n`
		throw Object.assign(new Error('nope'), { code: 'ENOENT' })
	}
	const yes = () => true
	assert.equal(
		chooseDesktopExecutable({ home, repoRoot: '/r', read: files('43.0.0', marker), exists: yes }).executable,
		exe,
	)
	assert.match(
		chooseDesktopExecutable({ home, repoRoot: '/r', read: files('44.0.0', marker), exists: yes }).reason ?? '',
		/cloned from Electron 43\.0\.0, this checkout has 44\.0\.0/,
	)
	assert.match(
		chooseDesktopExecutable({ home, repoRoot: '/r', read: files('43.0.0', null), exists: yes }).reason ?? '',
		/not installed/,
	)
	assert.match(
		chooseDesktopExecutable({ home, repoRoot: '/r', read: files('43.0.0', '{"version":2}'), exists: yes }).reason ?? '',
		/unreadable/,
	)
	assert.match(
		chooseDesktopExecutable({ home, repoRoot: '/r', read: files('43.0.0', marker), exists: () => false }).reason ?? '',
		/missing/,
	)
})

test('running desktops: signed Helm.app vs plain node_modules Electron', () => {
	const bundle = '/Users/x/.helm/desktop/Helm.app'
	const table = [
		'  101 /Users/x/.helm/desktop/Helm.app/Contents/MacOS/Electron /Users/x/code/helm/app',
		'  102 /Users/x/code/helm/app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /Users/x/code/helm/app/',
		'  103 /Users/x/code/helm/app/node_modules/.helm-dockdev/Helm Dock Dev.app/Contents/MacOS/Electron .',
		'  104 /Users/x/.helm/desktop/Helm.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu',
		'  105 /bin/zsh -l',
	].join('\n')
	assert.deepEqual(
		findDesktopProcesses(table, bundle).map(proc => [proc.pid, proc.kind]),
		[
			[101, 'signed'],
			[102, 'plain'],
			[103, 'other'],
		],
	)
})

test('the attestation canary treats the signed Helm.app as a running Helm desktop', () => {
	const pids = findConflictingHelmDesktopPids(
		['  200 /Users/x/.helm/desktop/Helm.app/Contents/MacOS/Electron /Users/x/code/helm/app', '  201 /bin/zsh -l'].join(
			'\n',
		),
		{ electronLauncher: '/nope/electron', electronExecutable: '/nope/Electron', appRoot: '/nope/app', currentPid: 1 },
	)
	assert.deepEqual(pids, [200])
})

// ---------- CLI ----------

test('CLI: usage errors and refusals', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		assert.equal(await runTerminalHostCli(['frobnicate'], w.deps), 2)
		assert.equal(await runTerminalHostCli(['install', '--yes'], w.deps), 2)
		assert.equal(await runTerminalHostCli(['--help'], w.deps), 0)
		assert.equal(await runSigningCli(['setup', '--bogus'], w.deps), 2)
		w.deps.isTTY = false
		assert.equal(await runSigningCli(['setup'], w.deps), 1)
		assert.equal(await runTerminalHostCli(['install'], w.deps), 1)
		assert.equal(w.calls.length, 0)
		w.deps.isTTY = true
		assert.equal(await runTerminalHostCli(['disable'], w.deps), 0)
		assert.equal(await runTerminalHostCli(['status'], w.deps), 1)
		assert.match(w.out.join('\n'), /Terminal host/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

// ---------- review fixes ----------

test('signing setup deletes key.pem right after its import, before the certificate import and any prompt', async () => {
	const home = tempHome()
	try {
		const w = world({ home, keychain: false })
		mkdirSync(dirname(w.paths.signingKeychain), { recursive: true })
		const keychain = w.paths.signingKeychain
		let tmp = ''
		w.deps.makeTempDir = async () => {
			tmp = mkdtempSync(join(tmpdir(), 'hr-th-sign-'))
			return tmp
		}
		const keyExistedAt: Record<string, boolean> = {}
		const inner = w.deps.run
		w.deps.run = async (command, args, options) => {
			if (command === '/usr/bin/security' && args[0] === 'list-keychains') return { code: 0, stdout: '', stderr: '' }
			if (command === '/usr/bin/security' && args[0] === 'create-keychain') writeFileSync(keychain, 'kc')
			if (command === '/usr/bin/openssl') writeFileSync(args[args.indexOf('-out') + 1] as string, 'pem')
			if (command === '/usr/bin/security' && args[0] === 'import') {
				const what = args.includes('priv') ? 'import key' : 'import cert'
				keyExistedAt[what] = existsSync(join(tmp, 'key.pem'))
			}
			if (command === '/usr/bin/security' && args[0] === 'set-key-partition-list')
				keyExistedAt.partition = existsSync(join(tmp, 'key.pem'))
			return inner(command, args, options)
		}
		assert.equal(await signingSetup(w.deps, { force: false }), 0)
		assert.deepEqual(keyExistedAt, { 'import key': true, 'import cert': false, partition: false })
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('signing setup interrupted at a prompt: temp dir removed, keychain locked, exit 130; handlers removed after', async () => {
	const home = tempHome()
	try {
		const w = world({ home, keychain: false })
		mkdirSync(dirname(w.paths.signingKeychain), { recursive: true })
		const keychain = w.paths.signingKeychain
		let tmp = ''
		w.deps.makeTempDir = async () => {
			tmp = mkdtempSync(join(tmpdir(), 'hr-th-sign-'))
			return tmp
		}
		let fire: ((signal: NodeJS.Signals) => void) | null = null
		let installed = 0
		let removed = 0
		w.deps.trapSignals = handler => {
			installed++
			fire = handler
			return () => {
				removed++
				fire = null
			}
		}
		const sync: string[][] = []
		w.deps.runSync = (command, args) => {
			sync.push([command, ...args])
		}
		const exits: number[] = []
		w.deps.exit = code => {
			exits.push(code)
		}
		let snapshot: { tmpExisted: boolean; keyExisted: boolean } | null = null
		const inner = w.deps.run
		w.deps.run = async (command, args, options) => {
			if (command === '/usr/bin/security' && args[0] === 'list-keychains') return { code: 0, stdout: '', stderr: '' }
			if (command === '/usr/bin/security' && args[0] === 'create-keychain') writeFileSync(keychain, 'kc')
			if (command === '/usr/bin/openssl') writeFileSync(args[args.indexOf('-out') + 1] as string, 'pem')
			if (command === '/usr/bin/security' && args[0] === 'set-key-partition-list') {
				// Ctrl+C while security asks for the password.
				assert.ok(fire, 'a handler is installed during the prompt')
				;(fire as (signal: NodeJS.Signals) => void)('SIGINT')
				snapshot = { tmpExisted: existsSync(tmp), keyExisted: existsSync(join(tmp, 'key.pem')) }
				return { code: 130, stdout: '', stderr: '' }
			}
			return inner(command, args, options)
		}
		await signingSetup(w.deps, { force: false }).catch(() => undefined)
		assert.deepEqual(snapshot, { tmpExisted: false, keyExisted: false })
		assert.deepEqual(sync, [['/usr/bin/security', 'lock-keychain', keychain]])
		assert.deepEqual(exits, [130])
		assert.equal(installed, 1)
		assert.equal(removed, 1)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('withUnlockedKeychain: a signal mid-signing locks the keychain and exits 130; handlers removed after', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		let fire: ((signal: NodeJS.Signals) => void) | null = null
		let removed = 0
		w.deps.trapSignals = handler => {
			fire = handler
			return () => {
				removed++
				fire = null
			}
		}
		const sync: string[][] = []
		w.deps.runSync = (command, args) => {
			sync.push([command, ...args])
		}
		const exits: number[] = []
		w.deps.exit = code => {
			exits.push(code)
		}
		await withUnlockedKeychain(w.deps, async () => {
			assert.ok(fire)
			;(fire as (signal: NodeJS.Signals) => void)('SIGTERM')
		})
		assert.deepEqual(sync, [['/usr/bin/security', 'lock-keychain', w.paths.signingKeychain]])
		assert.deepEqual(exits, [130])
		assert.equal(removed, 1)
		assert.equal(fire, null)
		// Without a signal nothing synchronous runs, and the handlers still go.
		await withUnlockedKeychain(w.deps, async () => undefined)
		assert.equal(sync.length, 1)
		assert.equal(removed, 2)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('enable restarts a loaded host once when it reports no access, waits for a new pid, then enables', async () => {
	const home = tempHome()
	try {
		let kicked = false
		const w = world({ home, loaded: true, hello: () => hello({ fda: kicked ? 'granted' : 'denied' }) })
		const inner = w.deps.run
		w.deps.run = async (command, args, options) => {
			if (command === '/bin/launchctl' && args[0] === 'kickstart') kicked = true
			return inner(command, args, options)
		}
		mkdirSync(w.paths.bundle, { recursive: true })
		const before = w.hostPid()
		assert.equal(await enableTerminalHost(w.deps, okProbe), 0)
		const kicks = w.calls.filter(call => call.command === '/bin/launchctl' && call.args[0] === 'kickstart')
		assert.deepEqual(
			kicks.map(call => call.args),
			[['kickstart', '-k', `gui/501/${TERMINAL_HOST_LABEL}`]],
		)
		assert.notEqual(w.hostPid(), before)
		assert.match(w.out.join('\n'), /safe for running terminals/)
		assert.equal(existsSync(w.paths.installed), true)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('enable without access: a job that is not loaded is not kickstarted', async () => {
	const home = tempHome()
	try {
		const w = world({ home, loaded: false, hello: hello({ fda: 'denied' }) })
		assert.equal(await enableTerminalHost(w.deps, okProbe), 1)
		assert.equal(
			w.calls.some(call => call.args[0] === 'kickstart'),
			false,
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('waitForHost after a restart ignores the old host still answering with the same build', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		let answers = 0
		w.deps.client = () => ({
			hello: async () => hello({ pid: ++answers < 4 ? 100 : 200 }),
			create: async () => {
				throw new Error('no')
			},
			lookup: async () => {
				throw new Error('no')
			},
			list: async () => {
				throw new Error('no')
			},
		})
		assert.equal((await waitForHost(w.deps, 'b1', { previousPid: 100 })).pid, 200)
		assert.equal(answers, 4)
		answers = 0
		assert.equal((await waitForHost(w.deps, 'b1')).pid, 100)
		w.deps.client = () => ({
			hello: async () => hello({ pid: 100 }),
			create: async () => {
				throw new Error('no')
			},
			lookup: async () => {
				throw new Error('no')
			},
			list: async () => {
				throw new Error('no')
			},
		})
		await assert.rejects(waitForHost(w.deps, 'b1', { previousPid: 100 }), /previous host \(pid 100\) still answers/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('install over a running host of the same build waits for the restarted one (a new pid)', async () => {
	const home = tempHome()
	try {
		const w = world({ home })
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		const pids: number[] = []
		const inner = w.deps.client
		w.deps.client = control => {
			const client = inner(control)
			return {
				...client,
				hello: async () => {
					const answer = await client.hello()
					pids.push(answer.pid)
					return answer
				},
			}
		}
		const before = w.hostPid()
		assert.equal(await installTerminalHost(w.deps, okProbe), 0)
		assert.equal(pids[0], before)
		assert.ok(pids.includes(before + 1))
		assert.match(w.out.join('\n'), /Terminal host b1 is running \(pid 4244\)/)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

const SIGNED_RUNNING = [
	'  700 /Users/x/.helm/terminal-host/HelmTerminalHost.app/Contents/MacOS/helm-terminal-host launch -- HOMEDIR/.helm/desktop/Helm.app/Contents/MacOS/Electron /Users/x/code/helm/app',
	'  701 HOMEDIR/.helm/desktop/Helm.app/Contents/MacOS/Electron /Users/x/code/helm/app',
].join('\n')

test('desktop install and fda install refuse while the signed Helm.app runs; nothing else happens', async () => {
	for (const install of [
		(deps: InstallerDeps) => installDesktop(deps),
		(deps: InstallerDeps) => installFda(deps, okProbe),
	]) {
		const home = tempHome()
		try {
			const w = world({ home, ps: SIGNED_RUNNING.replaceAll('HOMEDIR', home) })
			assert.equal(await install(w.deps), 1)
			assert.deepEqual(
				w.calls.map(call => call.command),
				['/bin/ps'],
			)
			const err = w.err.join('\n')
			assert.match(err, /Helm\.app is running \(pid 701\)/)
			assert.match(err, /right after quitting Helm/)
			assert.match(err, /The running Helm is not touched otherwise\./)
			assert.equal(existsSync(w.paths.desktopDir), false)
		} finally {
			rmSync(home, { recursive: true, force: true })
		}
	}
	// A plain node_modules Electron does not block it.
	const home = tempHome()
	try {
		const w = world({
			home,
			ps: '  9 /Users/x/code/helm/app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /x/app',
		})
		const dist = join(home, 'app', 'node_modules', 'electron', 'dist')
		mkdirSync(join(dist, 'Electron.app'), { recursive: true })
		writeFileSync(join(dist, 'version'), '43.0.0')
		assert.equal(await installDesktop(w.deps), 0)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('the launch wrapper is not counted as a desktop', () => {
	const found = findDesktopProcesses(
		SIGNED_RUNNING.replaceAll('HOMEDIR', '/Users/x'),
		'/Users/x/.helm/desktop/Helm.app',
	)
	assert.deepEqual(
		found.map(proc => [proc.pid, proc.kind]),
		[[701, 'signed']],
	)
})

test('bun run start: Helm.app through the host launch mode; without the host, directly with a note', () => {
	const home = '/Users/x'
	const paths = terminalHostPaths(home)
	const exe = join(paths.desktopBundle, 'Contents', 'MacOS', 'Electron')
	const marker = JSON.stringify({
		version: 1,
		installedAt: 'now',
		electronVersion: '43.0.0',
		designatedRequirement: 'r',
		certificateSha1: 's',
	})
	const read = (path: string) => {
		if (path === paths.desktopInstalled) return marker
		if (path.endsWith('/electron/dist/version')) return '43.0.0\n'
		throw Object.assign(new Error('nope'), { code: 'ENOENT' })
	}
	const all = () => true
	const noHost = (path: string) => path !== paths.executable
	const withHost = chooseDesktopExecutable({ home, repoRoot: '/r', read, exists: all, launchWorks: () => true })
	assert.deepEqual(withHost, { executable: exe, launcher: paths.executable, reason: null, note: null })
	assert.deepEqual(desktopLaunchCommand(withHost, ['/r/app', '--flag'], '/plain/Electron'), {
		command: paths.executable,
		args: ['launch', '--', exe, '/r/app', '--flag'],
	})
	const withoutHost = chooseDesktopExecutable({
		home,
		repoRoot: '/r',
		read,
		exists: noHost,
		launchWorks: () => {
			throw new Error('not probed without the host')
		},
	})
	assert.equal(withoutHost.executable, exe)
	assert.equal(withoutHost.launcher, null)
	assert.match(
		withoutHost.note ?? '',
		/runs under this terminal's Full Disk Access, not its own, until the terminal host is installed/,
	)
	assert.deepEqual(desktopLaunchCommand(withoutHost, ['/r/app'], '/plain/Electron'), { command: exe, args: ['/r/app'] })
	const oldHost = chooseDesktopExecutable({ home, repoRoot: '/r', read, exists: all, launchWorks: () => false })
	assert.equal(oldHost.launcher, null)
	assert.match(oldHost.note ?? '', /no launch mode yet/)
	const plain = chooseDesktopExecutable({ home, repoRoot: '/r', read: () => '{}', exists: all })
	assert.deepEqual(desktopLaunchCommand(plain, ['/r/app'], '/plain/Electron'), {
		command: '/plain/Electron',
		args: ['/r/app'],
	})
})
