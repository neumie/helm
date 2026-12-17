// Which live pages a topic may embed (docs/plans/topics/visuals.md §3). Pure and import-free: the daemon (attach
// refusal, `embeddable` on read), Electron main (`will-attach-webview`, the embed session's request filter) and the
// renderer all ask the same rule. Built in: the Mac itself (localhost, 127.0.0.1, [::1]) and the tailnet
// (`*.ts.net`); Settings → Topics → Embed hosts adds more, one per line: `host` or `*.domain` (any subdomain of
// that domain, never the bare domain itself).

/** Hosts every Helm embeds. */
export const BUILTIN_EMBED_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]', '*.ts.net']

/** Entries `parseEmbedHosts` keeps from Settings; more are ignored. */
export const EMBED_HOSTS_MAX = 50

/** The longest page URL a topic embeds (the topic link bound). */
export const EMBED_URL_MAX = 2048

/** Bidi overrides/isolates and marks: they could reorder text where it is shown. */
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: an entry or URL with controls is refused
const CONTROLS_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\\]/
/** A URL's literal start: the scheme and both slashes, as written (the URL parser would repair `http:x`). */
const HTTP_PREFIX = /^https?:\/\//i
/** A domain label as Helm accepts it in an entry: letters, digits and inner dashes. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * One Settings entry as Helm compares it (lowercase), or null when it is not one: a host name (`my-mac`,
 * `dev.example.com`), an IPv4 address, a bracketed IPv6 address (`[::1]`), or `*.` and a domain with at least
 * one dot (`*.example.com`; never `*.com`). No scheme, port, path, trailing dot or credentials.
 */
export function embedHostEntry(raw: string): string | null {
	const entry = raw.trim().toLowerCase()
	if (entry === '' || entry.length > 253 || CONTROLS_OR_SPACE.test(entry) || BIDI.test(entry)) return null
	if (entry.startsWith('*.')) {
		const domain = entry.slice(2)
		if (!domain.includes('.')) return null
		return domain.split('.').every(label => LABEL.test(label)) ? entry : null
	}
	if (entry.startsWith('[')) {
		// An IPv6 address exactly as the URL parser writes it.
		if (!entry.endsWith(']')) return null
		return parsedHost(entry) === entry ? entry : null
	}
	if (entry.endsWith('.') || !entry.split('.').every(label => LABEL.test(label))) return null
	// The URL parser must read the same host (it rewrites `127.1` to `127.0.0.1`, IDNs to punycode).
	return parsedHost(entry) === entry ? entry : null
}

function parsedHost(host: string): string | null {
	try {
		const url = new URL(`http://${host}/`)
		return url.port === '' && url.username === '' && url.password === '' ? url.hostname : null
	} catch {
		return null
	}
}

/**
 * Settings → Topics → Embed hosts as entries: one per line, `#` starts a comment line, anything that is not
 * an entry (`embedHostEntry`) is left out without a word, duplicates once, at most `EMBED_HOSTS_MAX`.
 */
export function parseEmbedHosts(text: string): string[] {
	const hosts: string[] = []
	for (const line of String(text ?? '').split(/\r\n|\r|\n/)) {
		if (hosts.length >= EMBED_HOSTS_MAX) break
		if (line.trim().startsWith('#')) continue
		const entry = embedHostEntry(line)
		if (entry !== null && !hosts.includes(entry)) hosts.push(entry)
	}
	return hosts
}

/** The built-in hosts and the extra ones, each once: what `GET /api/topics/embed-policy` answers. */
export function embedHostList(extra: readonly string[] = []): string[] {
	const hosts = [...BUILTIN_EMBED_HOSTS]
	for (const raw of extra) {
		const entry = embedHostEntry(raw)
		if (entry !== null && !hosts.includes(entry)) hosts.push(entry)
	}
	return hosts
}

/**
 * Whether a page on this host may be embedded: `hostname` as the URL parser gives it (lowercase, IPv6 in
 * brackets). Matches an entry exactly, or `*.domain` when the host is a subdomain of it. A trailing dot
 * (`localhost.`) never matches.
 */
export function embedHostAllowed(hostname: string, extra: readonly string[] = []): boolean {
	const host = String(hostname ?? '').toLowerCase()
	if (host === '' || host.endsWith('.') || CONTROLS_OR_SPACE.test(host) || BIDI.test(host)) return false
	// An empty label (`a..ts.net`) names no host: never a match for `*.domain`.
	if (host.split('.').includes('')) return false
	for (const entry of embedHostList(extra)) {
		if (entry.startsWith('*.')) {
			const suffix = entry.slice(1) // `.ts.net`
			if (host.length > suffix.length && host.endsWith(suffix)) return true
		} else if (host === entry) return true
	}
	return false
}

/**
 * A page a topic may embed, as Helm stores and loads it (the parser's normalized `href`), or null: an absolute
 * http(s) URL as written (literal `http://`/`https://`, no credentials, whitespace, controls, bidi marks or
 * backslash, the written authority is the host the parser reads, at most `EMBED_URL_MAX` units) on an allowed
 * host (`embedHostAllowed`). Mirrors `signalAskLinkUrl` (src/signals/contract.ts) without importing it.
 */
export function embeddablePageUrl(value: unknown, extra: readonly string[] = []): string | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > EMBED_URL_MAX) return null
	if (CONTROLS_OR_SPACE.test(value) || BIDI.test(value)) return null
	const prefix = HTTP_PREFIX.exec(value)
	if (!prefix) return null
	let url: URL
	try {
		url = new URL(value)
	} catch {
		return null
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
	if (url.username !== '' || url.password !== '' || url.hostname === '') return null
	const authority = value.slice(prefix[0].length).split(/[/?#]/, 1)[0] ?? ''
	// The parser drops a default port (`https://x.ts.net:443` has host `x.ts.net`).
	const defaultPort = url.protocol === 'https:' ? ':443' : ':80'
	const written = authority.toLowerCase()
	const host = url.host.toLowerCase()
	if (written !== host && !(url.port === '' && written === `${host}${defaultPort}`)) return null
	if (!embedHostAllowed(url.hostname, extra)) return null
	return url.href.length <= EMBED_URL_MAX ? url.href : null
}

/**
 * Whether a host is this machine: `localhost` (and `*.localhost`), 127.0.0.0/8, `[::1]`. On the phone such a page
 * is the phone itself, so Helm Remote never links it.
 */
export function isLoopbackHost(hostname: string): boolean {
	const host = String(hostname ?? '')
		.toLowerCase()
		.replace(/\.$/, '')
	if (host === 'localhost' || host.endsWith('.localhost')) return true
	if (host === '[::1]' || host === '::1') return true
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}
