const MAX_EXTERNAL_URL_LENGTH = 2048

export interface TerminalLinkClick {
	button: number
	metaKey: boolean
}

/** Terminal URLs are inert on ordinary clicks; macOS browser handoff is explicit. */
export function shouldOpenTerminalLink(event: TerminalLinkClick): boolean {
	return event.button === 0 && event.metaKey
}

/**
 * Accept only bounded, credential-free HTTP(S) URLs for OS-browser handoff. Renderer content is
 * untrusted input at this boundary; file, javascript, data, and custom schemes
 * must never reach Electron's shell.openExternal.
 */
export function parseExternalHttpUrl(value: unknown): string | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_EXTERNAL_URL_LENGTH) return null
	if (/\p{Cc}/u.test(value)) return null
	try {
		const url = new URL(value)
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
		// A URL carrying credentials can show one host and log in to another; never hand it over.
		if (url.username !== '' || url.password !== '') return null
		return url.href
	} catch {
		return null
	}
}

// app/package.json is CommonJS; plain-Node tests loaded through tsx receive the
// module namespace through the default export.
export default { parseExternalHttpUrl, shouldOpenTerminalLink }
