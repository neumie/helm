// The terminal host wire contract, shared by the Swift host (native/terminal-host), Electron main
// (app/src/terminal-host-main.ts) and the CLI (`helm terminal-host`, `helm doctor`).
//
// Why a host exists (docs/plans/terminal-host/proposal.md): macOS TCC judges file access by the
// process RESPONSIBLE for a terminal's shell. A dtach master forked by Electron's node-pty is Electron's,
// so terminals lose ~/Documents whenever Helm's own identity has no grant. The host is a small LaunchAgent
// signed with Helm's own stable certificate: it starts every dtach master (`dtach -n`), so each shell is the
// host's responsibility and keeps the host's Full Disk Access across Helm/daemon restarts and rebuilds.
//
// Wire: AF_UNIX stream socket `control.sock` (0600 in a 0700 dir). One request per connection: the client
// writes ONE JSON object + "\n", the host answers ONE JSON object + "\n" and closes. Never log a request:
// `create` carries the terminal's whole environment, including Helm's per-terminal Claude hook token.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

/** Bump on any incompatible request/response change. Electron refuses a host with another protocol. */
export const TERMINAL_HOST_PROTOCOL = 1

export const TERMINAL_HOST_LABEL = 'com.helm.terminal-host'
export const TERMINAL_HOST_BUNDLE_ID = 'dev.neumie.helm.terminal-host'
export const TERMINAL_HOST_BUNDLE_NAME = 'HelmTerminalHost.app'
export const TERMINAL_HOST_EXECUTABLE = 'helm-terminal-host'
/** The desktop app's own stable identity (an APFS clone of Electron.app signed with the same certificate). */
export const DESKTOP_BUNDLE_ID = 'dev.neumie.helm'
export const DESKTOP_BUNDLE_NAME = 'Helm.app'
/** Common name of Helm's self-signed code-signing certificate (in its own keychain, never the login one). */
export const SIGNING_CERT_NAME = 'Helm Local Code Signing'

export const TERMINAL_HOST_LIMITS = {
	/** Whole request line, environment included. */
	requestBytes: 512 * 1024,
	responseBytes: 1024 * 1024,
	envEntries: 1024,
	/** Sum of `key=value` byte lengths. */
	envBytes: 256 * 1024,
	args: 256,
	/** Sum of argument byte lengths. */
	argBytes: 64 * 1024,
	/** A path the host accepts (program, cwd, socket). */
	pathBytes: 1024,
	/** AF_UNIX sun_path on macOS minus NUL (same bound as app/src/sessions.ts). */
	socketPathBytes: 103,
	/** The gate starts the program after this long even when no client attached (never exits on its own). */
	gateWaitMs: 10_000,
} as const

export interface TerminalHostPaths {
	/** ~/.helm/terminal-host (0700). */
	dir: string
	control: string
	lock: string
	/** Append-only JSON lines: one per master the host created (doctor's only proof of origin). */
	ledger: string
	/** Written by `helm terminal-host install` once the bundle is signed, verified and loaded. Its presence
	 *  switches Electron from in-process `dtach -A` to the host; until then nothing changes. */
	installed: string
	bundle: string
	executable: string
	plist: string
	log: string
	/** Helm's own keychain holding the signing identity. Not in the user's search list. */
	signingKeychain: string
	desktopDir: string
	desktopBundle: string
	desktopInstalled: string
}

export function terminalHostPaths(home: string = homedir()): TerminalHostPaths {
	const dir = join(home, '.helm', 'terminal-host')
	const bundle = join(dir, TERMINAL_HOST_BUNDLE_NAME)
	const desktopDir = join(home, '.helm', 'desktop')
	return {
		dir,
		control: join(dir, 'control.sock'),
		lock: join(dir, 'host.lock'),
		ledger: join(dir, 'created.jsonl'),
		installed: join(dir, 'installed.json'),
		bundle,
		executable: join(bundle, 'Contents', 'MacOS', TERMINAL_HOST_EXECUTABLE),
		plist: join(home, 'Library', 'LaunchAgents', `${TERMINAL_HOST_LABEL}.plist`),
		log: join(home, 'Library', 'Logs', 'helm', 'terminal-host.log'),
		signingKeychain: join(home, 'Library', 'Keychains', 'helm-signing.keychain-db'),
		desktopDir,
		desktopBundle: join(desktopDir, DESKTOP_BUNDLE_NAME),
		desktopInstalled: join(desktopDir, 'installed.json'),
	}
}

/** The live roots the installed host accepts sockets under (`--root`, repeatable). */
export function terminalHostRoots(uid: number): string[] {
	return [`/tmp/helm-${uid}`, `/tmp/helm-probe-${uid}`]
}

// ---------- requests ----------

export interface HelloRequest {
	v: number
	op: 'hello'
}

export interface CreateRequest {
	v: number
	op: 'create'
	/** Absolute socket path under one of the host's roots: `<root>/<id>.sock` or `<root>/profiles/<profile>/<id>.sock`. */
	socket: string
	/** Absolute program path the gate (or dtach) execs, e.g. the user's login shell. */
	program: string
	/** Arguments after the program (argv[0] is the program path itself, as dtach -A ran it). */
	args: string[]
	/** The program's COMPLETE environment, used verbatim (the client adds TERM/PWD exactly as node-pty did). */
	env: Record<string, string>
	/** Absolute existing directory. */
	cwd: string
	/** true: run under the start gate (waits for the first attached client's window size). false: run the
	 *  program directly (doctor's probe session, which nobody attaches to). */
	gate: boolean
	/** Soft RLIMIT_NOFILE the program starts with (the client's own children would have inherited this). */
	rlimitNofile?: number
}

export interface LookupRequest {
	v: number
	op: 'lookup'
	socket: string
}

export interface ListRequest {
	v: number
	op: 'list'
}

export type TerminalHostRequest = HelloRequest | CreateRequest | LookupRequest | ListRequest

// ---------- responses ----------

export const FDA_STATES = ['granted', 'denied', 'unknown'] as const
export type FdaState = (typeof FDA_STATES)[number]

export const HOST_ERROR_CODES = [
	/** Request `v` is not the host's protocol. */
	'version',
	/** Malformed or out-of-bounds request. Nothing was started. */
	'invalid',
	/** Socket outside the host's roots or with a bad name. Nothing was started. */
	'root',
	/** The socket's state could not be determined (not live, not provably dead). Nothing was started. */
	'unknown-socket',
	/** dtach failed to start the master. Nothing is running for this socket. */
	'spawn',
	/** The master started but the host could not finish (ledger write, pid lookup). A master MAY be running. */
	'uncertain',
	'internal',
] as const
export type HostErrorCode = (typeof HOST_ERROR_CODES)[number]

export const ledgerEntrySchema = z.object({
	socket: z.string(),
	masterPid: z.number().int().positive(),
	/** Master start time (kernel proc start), seconds + microseconds since the epoch. */
	startSec: z.number().int().nonnegative(),
	startUsec: z.number().int().nonnegative(),
	hostPid: z.number().int().positive(),
	/** The host build that created it (build id = hash of the Swift sources). */
	hostBuild: z.string(),
	createdAt: z.string(),
})
export type LedgerEntry = z.infer<typeof ledgerEntrySchema>

export const helloResponseSchema = z.object({
	ok: z.literal(true),
	protocol: z.number().int(),
	pid: z.number().int().positive(),
	build: z.string(),
	executable: z.string(),
	/** The host's own Full Disk Access, probed by reading a file only FDA can read (never one that prompts). */
	fda: z.enum(FDA_STATES),
	fdaDetail: z.string().optional(),
	roots: z.array(z.string()),
})
export type HelloResponse = z.infer<typeof helloResponseSchema>

export const createResponseSchema = z.object({
	ok: z.literal(true),
	result: z.enum(['created', 'existing']),
	/** null only when the socket answered as live but its master could not be identified. */
	masterPid: z.number().int().positive().nullable(),
})
export type CreateResponse = z.infer<typeof createResponseSchema>

export const lookupResponseSchema = z.object({
	ok: z.literal(true),
	state: z.enum(['live', 'dead', 'absent', 'unknown']),
	masterPid: z.number().int().positive().nullable(),
	ledger: ledgerEntrySchema.nullable(),
})
export type LookupResponse = z.infer<typeof lookupResponseSchema>

export const listResponseSchema = z.object({
	ok: z.literal(true),
	/** Ledger entries whose master is still running (same pid AND same start time). */
	entries: z.array(ledgerEntrySchema),
})
export type ListResponse = z.infer<typeof listResponseSchema>

export const errorResponseSchema = z.object({
	ok: z.literal(false),
	code: z.enum(HOST_ERROR_CODES),
	message: z.string(),
})
export type ErrorResponse = z.infer<typeof errorResponseSchema>

/** Written by the installer; read live by Electron (presence = use the host) and by doctor. */
export const installedMarkerSchema = z.object({
	version: z.literal(1),
	installedAt: z.string(),
	build: z.string(),
	/** `codesign -d -r-` designated requirement of the installed bundle. */
	designatedRequirement: z.string(),
	certificateSha1: z.string(),
})
export type InstalledMarker = z.infer<typeof installedMarkerSchema>

export const desktopInstalledSchema = z.object({
	version: z.literal(1),
	installedAt: z.string(),
	/** Electron version the clone was made from (`node_modules/electron/dist/version`). */
	electronVersion: z.string(),
	designatedRequirement: z.string(),
	certificateSha1: z.string(),
})
export type DesktopInstalled = z.infer<typeof desktopInstalledSchema>

/** One ledger line (the host writes compact JSON per line). Invalid lines are skipped, never fatal. */
export function parseLedger(text: string): LedgerEntry[] {
	const entries: LedgerEntry[] = []
	for (const line of text.split('\n')) {
		if (!line.trim()) continue
		try {
			const parsed = ledgerEntrySchema.safeParse(JSON.parse(line))
			if (parsed.success) entries.push(parsed.data)
		} catch {
			// a torn last line from a crash mid-append
		}
	}
	return entries
}
