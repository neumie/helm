// Live pages on a topic (docs/plans/topics/visuals.md §6): the topic page shows them in an Electron `<webview>`
// (the main window alone has `webviewTag: true`). Main decides everything here; the renderer only asks:
//
// - `will-attach-webview` refuses any webview that is not in the `topic-embed` partition or whose `src` is not a
//   page main itself handed out in a topic detail and still on the embed allowlist; an accepted one gets no
//   preload, no Node, a sandbox, context isolation and no nested webviews, whatever the element asked for.
// - The `topic-embed` session (in memory, never `persist:`) denies every permission, device and display-media
//   request, cancels downloads, and lets through only http(s)/ws(s)/data/blob requests, never one to the Helm
//   daemon's port, no frame (main or sub) from a host off the allowlist, nothing from a page elsewhere into this Mac
//   or its local network, and no WebSocket to this Mac but the page's own host and port.
// - A guest's new windows open in the browser (http(s) only, right after Jakub clicked or typed in it, rate
//   limited), its navigations stay on allowed hosts, and Escape inside it gives the keys back to the topic page.
// - The main window itself never navigates away from its own index.html (a dropped or default link).
//
// Electron is injected (main.ts passes the window's webContents and `session.fromPartition`; only Electron's types
// are imported), so the decisions are plain functions the tests call without Electron.

import type { Session, WebContents, WebFrameMain } from 'electron'
import { isLocalNetworkHost, reachesThisMac } from '../../src/topics/embed-policy'
import { parseExternalHttpUrl } from './external-url'
import { TOPIC_EMBED_PARTITION } from './shared'

/** Schemes a page in the embed session may request. */
const EMBED_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:'])
const FRAME_TYPES = new Set(['mainFrame', 'subFrame'])
/** New windows an embedded page may hand to the browser: at most this many per minute, one per second. */
export const EMBED_OPENS_PER_MINUTE = 10
const EMBED_OPEN_GAP_MS = 1_000
/** A new window opens only this soon after Jakub clicked or typed in the page (a page alone never opens one). */
export const EMBED_OPEN_GESTURE_MS = 1_000

/** `<webview>` attributes as Electron passes them to `will-attach-webview`. */
export interface WebviewParams {
	partition?: unknown
	src?: unknown
	[key: string]: unknown
}

/**
 * Whether a `<webview>` may attach: exactly the `topic-embed` partition (in the params and in the preferences
 * Electron derived from them) and a `src` the caller allows (`TopicsMain.isIssuedEmbed`).
 */
export function shouldAttachWebview(
	params: WebviewParams,
	allowed: (url: string) => boolean,
	preferences: Record<string, unknown> = {},
): boolean {
	if (params.partition !== TOPIC_EMBED_PARTITION) return false
	if ('partition' in preferences && preferences.partition !== TOPIC_EMBED_PARTITION) return false
	if ('session' in preferences && preferences.session !== undefined) return false
	if (typeof params.src !== 'string' || params.src === '') return false
	try {
		return allowed(params.src)
	} catch {
		return false
	}
}

/** Preference keys that could load code into the guest or widen it; always removed. */
const REMOVED_PREFERENCES = [
	'preload',
	'preloadURL',
	'additionalArguments',
	'enableBlinkFeatures',
	'session',
	'nodeIntegrationInWorker',
] as const

/**
 * Hardens a guest's web preferences in place (Electron reads the same object after the event): no preload, no
 * Node, sandboxed, isolated, no nested webviews or plugins, web security on, the topic-embed partition, and
 * popups on (they only ever reach `guardEmbedGuest`'s window-open handler, never a window).
 */
export function sanitizeWebviewPreferences(preferences: Record<string, unknown>): Record<string, unknown> {
	for (const key of REMOVED_PREFERENCES) delete preferences[key]
	Object.assign(preferences, {
		partition: TOPIC_EMBED_PARTITION,
		nodeIntegration: false,
		nodeIntegrationInSubFrames: false,
		nodeIntegrationInWorker: false,
		sandbox: true,
		contextIsolation: true,
		webviewTag: false,
		plugins: false,
		javascript: true,
		webSecurity: true,
		allowRunningInsecureContent: false,
		experimentalFeatures: false,
		navigateOnDragDrop: false,
		safeDialogs: true,
		// Popups reach the guest's window-open handler, which hands http(s) to the browser (rate limited) and
		// denies every window; without this a `target=_blank` link does nothing.
		disablePopups: false,
	})
	return preferences
}

export interface EmbedRequestContext {
	/** The Helm daemon's port: nothing in an embedded page may reach it. */
	daemonPort: number
	/** Whether a frame may load from this host (the current embed allowlist). */
	hostAllowed(host: string): boolean
}

export interface EmbedRequestDetails {
	url: string
	resourceType?: string
	/**
	 * The URL of the page the request comes from (the guest's top page; '' or absent before its first load). A main
	 * frame request carries the page it leaves.
	 */
	pageUrl?: string
	/**
	 * Origins the request may come from besides the page: the requesting frame and every frame above it, or, when
	 * Electron names no frame (a worker), every frame in the page. Each is judged like the page, so a remote frame
	 * in a local page (or an about:blank/srcdoc/blob frame or worker it made) never borrows the page's access.
	 */
	frameOrigins?: readonly string[]
}

export interface EmbedRequestDecision {
	cancel: boolean
	reason?: 'scheme' | 'unreadable' | 'daemon' | 'frame-host' | 'local-network'
}

function effectivePort(url: URL): number {
	if (url.port !== '') return Number(url.port)
	return url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80
}

/**
 * The embed session's request filter. Cancels: an unreadable URL; any scheme but http(s), ws(s), data and blob;
 * any request on the daemon's port (to any host: the daemon may listen beyond loopback, and this Mac's own
 * tailnet name is an allowed host); a main frame or subframe from a host off the allowlist (a `data:` frame has
 * none; a `blob:` frame counts by the origin inside it); a request from a page into this Mac or its local network
 * it does not belong to (`entersLocalNetwork`).
 */
export function embedRequestDecision(details: EmbedRequestDetails, context: EmbedRequestContext): EmbedRequestDecision {
	let url: URL
	try {
		url = new URL(details.url)
	} catch {
		return { cancel: true, reason: 'unreadable' }
	}
	if (!EMBED_SCHEMES.has(url.protocol)) return { cancel: true, reason: 'scheme' }
	let network: URL | null = url
	if (url.protocol === 'data:') network = null
	else if (url.protocol === 'blob:') {
		try {
			network = new URL(url.pathname)
		} catch {
			network = null
		}
		if (network !== null && network.protocol !== 'http:' && network.protocol !== 'https:') network = null
	}
	if (network !== null && url.protocol !== 'blob:' && effectivePort(network) === context.daemonPort)
		return { cancel: true, reason: 'daemon' }
	if (FRAME_TYPES.has(details.resourceType ?? '')) {
		if (network === null || network.hostname === '') return { cancel: true, reason: 'frame-host' }
		let allowed = false
		try {
			allowed = context.hostAllowed(network.hostname)
		} catch {}
		if (!allowed) return { cancel: true, reason: 'frame-host' }
	}
	if (network !== null && url.protocol !== 'blob:') {
		if (entersLocalNetwork(network, details.pageUrl, details.resourceType))
			return { cancel: true, reason: 'local-network' }
		for (const origin of details.frameOrigins ?? []) {
			if (httpPage(origin) !== null && entersLocalNetwork(network, origin, details.resourceType))
				return { cancel: true, reason: 'local-network' }
		}
	}
	return { cancel: false }
}

function httpPage(pageUrl: string | undefined): URL | null {
	if (!pageUrl) return null
	try {
		const page = new URL(pageUrl)
		return page.protocol === 'http:' || page.protocol === 'https:' ? page : null
	} catch {
		return null
	}
}

/**
 * Whether a request would carry a page into this Mac or its local network where it has no business: a page
 * elsewhere (not itself on this Mac) reaching this Mac, a page outside the local network reaching it, or any
 * WebSocket to this Mac but the page's own host and port (dev servers, agents and proxies listen there without
 * CORS on WebSockets). The page's own host always passes. A request whose page is unknown passes only as a frame
 * (the first load; the allowlist decided it); anything else from an unknown page to a local host is refused.
 */
function entersLocalNetwork(target: URL, pageUrl: string | undefined, resourceType: string | undefined): boolean {
	const host = target.hostname.toLowerCase()
	const toMac = reachesThisMac(host)
	if (!toMac && !isLocalNetworkHost(host)) return false
	const page = httpPage(pageUrl)
	if (page === null) return !FRAME_TYPES.has(resourceType ?? '')
	const pageHost = page.hostname.toLowerCase()
	const socket = target.protocol === 'ws:' || target.protocol === 'wss:'
	if (socket && toMac) return !(pageHost === host && effectivePort(page) === effectivePort(target))
	if (pageHost === host) return false
	if (toMac) return !reachesThisMac(pageHost)
	return !isLocalNetworkHost(pageHost)
}

/**
 * Whether an embedded page may navigate a frame to this URL: http(s) on an allowed host, off the daemon port, and
 * (from `pageUrl`, the page it leaves) not from elsewhere into this Mac or its local network.
 */
export function embedNavigationAllowed(url: string, context: EmbedRequestContext, pageUrl = ''): boolean {
	if (!/^https?:/i.test(url)) return false
	return !embedRequestDecision({ url, resourceType: 'mainFrame', pageUrl }, context).cancel
}

/** Whether the main window may navigate to this URL: only its own index.html (no query, no other file). */
export function mainWindowNavigationAllowed(url: string, indexUrl: string | null): boolean {
	if (indexUrl === null) return false
	try {
		const target = new URL(url)
		const index = new URL(indexUrl)
		return target.protocol === 'file:' && target.href.split('#', 1)[0] === index.href.split('#', 1)[0]
	} catch {
		return false
	}
}

export interface EmbedInput {
	type?: string
	key?: string
	shift?: boolean
	control?: boolean
	alt?: boolean
	meta?: boolean
	isAutoRepeat?: boolean
}

/** A plain Escape key press (no modifiers): the page takes the keys back. */
export function isEmbedEscape(input: EmbedInput): boolean {
	return (
		input.type === 'keyDown' &&
		input.key === 'Escape' &&
		!input.shift &&
		!input.control &&
		!input.alt &&
		!input.meta &&
		!input.isAutoRepeat
	)
}

/** Input that counts as Jakub acting in the page (a click, a tap, a key): only then may it open a window. */
const GESTURE_INPUTS = new Set(['mouseDown', 'mouseUp', 'rawKeyDown', 'keyDown', 'char', 'gestureTap', 'pointerDown'])

/** Whether an Electron input event is Jakub acting in the page (`input-event` / `before-input-event`). */
export function isEmbedGesture(input: { type?: string } | null | undefined): boolean {
	return GESTURE_INPUTS.has(input?.type ?? '')
}

export interface EmbedOpenGate {
	/** Whether the page may open a window now (and counts it). */
	(): boolean
	/** Jakub clicked or typed in the page. */
	gesture(): void
}

/**
 * The gate on an embedded page's new windows: only within `EMBED_OPEN_GESTURE_MS` of Jakub clicking or typing in it
 * (a page on its own never opens a tab), one per gesture, one per second, ten per minute (a looping `window.open`).
 */
export function createEmbedOpenGate(now: () => number = Date.now): EmbedOpenGate {
	const opens: number[] = []
	let gestureAt = Number.NEGATIVE_INFINITY
	const gate = (() => {
		const at = now()
		if (at - gestureAt > EMBED_OPEN_GESTURE_MS || at < gestureAt) return false
		while (opens.length > 0 && at - (opens[0] ?? 0) >= 60_000) opens.shift()
		const last = opens[opens.length - 1]
		if (last !== undefined && at - last < EMBED_OPEN_GAP_MS) return false
		if (opens.length >= EMBED_OPENS_PER_MINUTE) return false
		opens.push(at)
		gestureAt = Number.NEGATIVE_INFINITY
		return true
	}) as EmbedOpenGate
	gate.gesture = () => {
		gestureAt = now()
	}
	return gate
}

// ---------- Electron wiring ----------

export interface TopicEmbedGuardOptions {
	/** The main window's webContents (the only renderer with `webviewTag: true`). */
	contents: WebContents
	/** The file URL of the window's own index.html: the one page it may navigate to. */
	indexUrl: string
	fromPartition(partition: string, options: { cache: boolean }): Session
	/** The Helm daemon's port (daemonUrl). */
	daemonPort: number
	/** A page URL a webview may attach to (TopicsMain.isIssuedEmbed). */
	allowed(url: string): boolean
	/** A host a frame may load from (TopicsMain.isEmbedHost). */
	hostAllowed(host: string): boolean
	openExternal(url: string): void | Promise<void>
	/** Escape inside an embedded page: tell the renderer (TOPICS_IPC.embedEscape). */
	sendEscape(): void
	log?(message: string): void
	now?(): number
}

const configured = new WeakSet<object>()

/** Configures the `topic-embed` session once (deny-all permissions, no downloads, the request filter). */
export function configureTopicEmbedSession(session: Session, context: EmbedRequestContext): Session {
	if (configured.has(session)) return session
	configured.add(session)
	session.webRequest.onBeforeRequest((details, callback) => {
		let decision: EmbedRequestDecision
		try {
			decision = embedRequestDecision(
				{ ...details, pageUrl: requestPageUrl(details), frameOrigins: requestFrameOrigins(details) },
				context,
			)
		} catch {
			decision = { cancel: true }
		}
		callback({ cancel: decision.cancel })
	})
	session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
	session.setPermissionCheckHandler(() => false)
	session.setDevicePermissionHandler(() => false)
	session.setDisplayMediaRequestHandler((_request, callback) => callback({}))
	session.on('will-download', (event, item) => {
		event.preventDefault()
		try {
			item.cancel()
		} catch {}
	})
	return session
}

/** The guest's top page a request comes from ('' when none: the first load, or a request with no webContents). */
function requestPageUrl(details: { webContents?: WebContents }): string {
	try {
		const contents = details.webContents
		return contents && !contents.isDestroyed() ? contents.getURL() : ''
	} catch {
		return ''
	}
}

/** Bound on distinct origins kept per request; past it the request is judged as coming from elsewhere. */
const MAX_FRAME_ORIGINS = 64
/** Stands for an origin that cannot be named (opaque, unreadable, or past the bound): a page from elsewhere. */
export const UNKNOWN_FRAME_ORIGIN = 'https://unknown-origin.invalid'

/**
 * Where a request may come from besides the guest's top page: the requesting frame's origin and every ancestor's
 * (an about:blank, srcdoc, data: or blob: frame carries its creator's origin, and its creator sits above it), or,
 * when Electron names no frame (dedicated/shared workers), the origin of every frame in the page. Fails closed:
 * an opaque (`null`) or unreadable origin, or more distinct origins than the bound, counts as a page from
 * elsewhere, so it never reaches this Mac or its local network.
 */
export function requestFrameOrigins(details: { frame?: WebFrameMain | null; webContents?: WebContents }): string[] {
	const origins = new Set<string>()
	const add = (frame: WebFrameMain | null | undefined) => {
		try {
			if (!frame || frame.isDestroyed()) return
			const origin = frame.origin
			if (typeof origin !== 'string' || origin === '' || origin === 'null') origins.add(UNKNOWN_FRAME_ORIGIN)
			else origins.add(origin)
		} catch {
			origins.add(UNKNOWN_FRAME_ORIGIN)
		}
	}
	try {
		if (details.frame) {
			// Chromium bounds frame depth, so the whole ancestor chain is read.
			for (let frame: WebFrameMain | null = details.frame; frame; frame = frame.parent) add(frame)
		} else {
			const contents = details.webContents
			if (contents && !contents.isDestroyed()) for (const frame of contents.mainFrame.framesInSubtree) add(frame)
		}
	} catch {
		origins.add(UNKNOWN_FRAME_ORIGIN)
	}
	if (origins.size > MAX_FRAME_ORIGINS) return [UNKNOWN_FRAME_ORIGIN]
	return [...origins]
}

/** The URL of a navigation event (Electron 25+ puts it on the event; the second argument is deprecated). */
function navigationUrl(event: unknown, url: unknown): string {
	const fromEvent = (event as { url?: unknown } | null)?.url
	if (typeof fromEvent === 'string') return fromEvent
	return typeof url === 'string' ? url : ''
}

/** <webview> attributes that could widen a guest; Electron already folded them into the preferences. */
const REMOVED_PARAMS = [
	'preload',
	'nodeintegration',
	'nodeintegrationinsubframes',
	'disablewebsecurity',
	'webpreferences',
	'blinkfeatures',
] as const

/** Installs every guard on the main window and the embed session. Call once per main window. */
export function installTopicEmbedGuards(options: TopicEmbedGuardOptions): { session: Session } {
	const context: EmbedRequestContext = { daemonPort: options.daemonPort, hostAllowed: options.hostAllowed }
	const session = configureTopicEmbedSession(options.fromPartition(TOPIC_EMBED_PARTITION, { cache: false }), context)
	const { contents, indexUrl } = options
	const log = options.log ?? (() => {})
	contents.on('did-start-loading', () => {
		// A reload (profile switch, crash recovery) starts the embeds over: nothing a page stored survives it.
		void session.clearStorageData().catch(() => {})
	})
	contents.on('will-navigate', (event, url) => {
		if (!mainWindowNavigationAllowed(navigationUrl(event, url), indexUrl)) event.preventDefault()
	})
	contents.on('will-attach-webview', (event, webPreferences, params) => {
		const preferences = webPreferences as unknown as Record<string, unknown>
		if (!shouldAttachWebview(params, options.allowed, preferences)) {
			event.preventDefault()
			log(`[helm] topics: refused a webview (${typeof params.src === 'string' ? params.src.slice(0, 200) : 'no src'})`)
			return
		}
		sanitizeWebviewPreferences(preferences)
		params.partition = TOPIC_EMBED_PARTITION
		for (const key of REMOVED_PARAMS) delete params[key]
	})
	contents.on('did-attach-webview', (_event, guest) => {
		// A guest in any other session never got past will-attach-webview; stop it if one somehow did.
		if (guest.session !== session) {
			log('[helm] topics: a webview attached outside the topic-embed session; stopped')
			try {
				guest.stop()
				guest.close()
			} catch {}
			return
		}
		guardEmbedGuest(guest, {
			context,
			openExternal: options.openExternal,
			onEscape: () => {
				if (!contents.isDestroyed()) contents.focus()
				options.sendEscape()
			},
			now: options.now,
		})
	})
	return { session }
}

/** The guards on one guest: new windows go to the browser, navigations stay on allowed hosts, Escape returns. */
export function guardEmbedGuest(
	guest: WebContents,
	options: {
		context: EmbedRequestContext
		openExternal(url: string): void | Promise<void>
		onEscape(): void
		now?: () => number
	},
): void {
	const mayOpen = createEmbedOpenGate(options.now)
	const page = (): string => {
		try {
			return guest.getURL()
		} catch {
			return ''
		}
	}
	guest.setWindowOpenHandler(({ url }) => {
		const safe = parseExternalHttpUrl(url)
		if (safe !== null && mayOpen()) void Promise.resolve(options.openExternal(safe)).catch(() => {})
		return { action: 'deny' }
	})
	guest.on('will-navigate', (event, url) => {
		if (!embedNavigationAllowed(navigationUrl(event, url), options.context, page())) event.preventDefault()
	})
	guest.on('will-redirect', (event, url) => {
		if (!embedNavigationAllowed(navigationUrl(event, url), options.context, page())) event.preventDefault()
	})
	guest.on('will-frame-navigate', event => {
		// `about:blank`/`about:srcdoc` subframes carry nothing from a host; every other URL must pass.
		if (!event.isMainFrame && /^about:(blank|srcdoc)$/.test(event.url)) return
		if (!embedNavigationAllowed(event.url, options.context, page())) event.preventDefault()
	})
	// A click or tap in the page (keys come through before-input-event below).
	guest.on('input-event', (_event, input) => {
		if (isEmbedGesture(input)) mayOpen.gesture()
	})
	guest.on('before-input-event', (event, input) => {
		if (isEmbedGesture(input)) mayOpen.gesture()
		if (!isEmbedEscape(input)) return
		event.preventDefault()
		options.onEscape()
	})
}
