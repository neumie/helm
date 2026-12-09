// The narrow capability Helm Remote uses to reach the daemon's routes for the phone: Signals
// (`/api/signals/remote/*`) and Topics (`/api/topics/remote/*`), and nothing else.
// docs/remote/signals-v1.md, docs/remote/topics-v1.md. The file keeps its original name.
//
// Same file rules as the local control token (owner-private regular file, single link, no-follow,
// 0600 in a 0700 directory), but a separate random value: Remote never holds the full local
// control token. Same-uid processes can read it too; it narrows what Remote can do, it is not
// isolation from them.

import { resolve } from 'node:path'
import {
	isLocalControlToken,
	loadOrCreateLocalControlToken,
	readLocalControlToken,
	verifyLocalControlToken,
} from './local-control.js'

/** The Remote Signals capability path, overridable (`HELM_REMOTE_SIGNALS_AUTH_FILE`) only for isolated tests. */
export function remoteSignalsCapabilityPath(path = process.env.HELM_REMOTE_SIGNALS_AUTH_FILE): string {
	return resolve(path ?? `${process.env.HOME ?? process.cwd()}/.helm/remote-signals-token`)
}

/** The daemon creates the capability once at startup, or reads the existing one. */
export function loadOrCreateRemoteSignalsCapability(path?: string): Promise<string> {
	return loadOrCreateLocalControlToken(remoteSignalsCapabilityPath(path))
}

/** The Remote host reads it (never creates it): a missing file means Signals and Topics are unavailable. */
export function readRemoteSignalsCapability(path?: string): Promise<string> {
	return readLocalControlToken(remoteSignalsCapabilityPath(path))
}

export function isRemoteSignalsCapability(value: string): boolean {
	return isLocalControlToken(value)
}

/** Constant-time comparison. */
export function verifyRemoteSignalsCapability(capability: string, expected: string): boolean {
	return verifyLocalControlToken(capability, expected)
}

/**
 * Whether an `Authorization` header carries exactly `Bearer <capability>`. Missing, malformed and
 * wrong values are all just false (the route answers one 401 for each).
 */
export function remoteSignalsAuthorized(authorization: string | undefined, expected: string): boolean {
	const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')
	return !!match && verifyRemoteSignalsCapability(match[1], expected)
}
