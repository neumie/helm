// Topic live pages, Electron main side (app/src/topic-embed.ts): which <webview> may attach, how its preferences
// are hardened, what the topic-embed session lets through, where a guest and the main window may navigate, and
// that Escape inside a guest returns the keys. Electron is faked: only the decisions and the wiring are tested.
import assert from 'node:assert/strict'
import test from 'node:test'
import topicEmbedModule from '../app/src/topic-embed.ts'

type TopicEmbedModule = typeof import('../app/src/topic-embed.ts')
const {
	shouldAttachWebview,
	sanitizeWebviewPreferences,
	embedRequestDecision,
	requestFrameOrigins,
	UNKNOWN_FRAME_ORIGIN,
	embedNavigationAllowed,
	mainWindowNavigationAllowed,
	isEmbedEscape,
	isEmbedGesture,
	createEmbedOpenGate,
	installTopicEmbedGuards,
	EMBED_OPENS_PER_MINUTE,
} = topicEmbedModule as TopicEmbedModule

const ISSUED = 'http://localhost:6006/?path=/story/topics--tile'
const allowed = (url: string) => url === ISSUED
const context = {
	daemonPort: 7474,
	hostAllowed: (host: string) => host === 'localhost' || host === 'storybook.example.ts.net',
}

test('a webview attaches only in the topic-embed partition, to a page main handed out', () => {
	assert.equal(shouldAttachWebview({ partition: 'topic-embed', src: ISSUED }, allowed), true)
	assert.equal(
		shouldAttachWebview({ partition: 'topic-embed', src: ISSUED }, allowed, { partition: 'topic-embed' }),
		true,
	)
	// Any other partition, persistent or not, or none.
	for (const partition of ['persist:topic-embed', 'topic-embed ', 'TOPIC-EMBED', '', undefined, 'helm-open-x'])
		assert.equal(shouldAttachWebview({ partition, src: ISSUED }, allowed), false, String(partition))
	// The preferences Electron derived must agree, and carry no session of their own.
	assert.equal(
		shouldAttachWebview({ partition: 'topic-embed', src: ISSUED }, allowed, { partition: 'persist:x' }),
		false,
	)
	assert.equal(shouldAttachWebview({ partition: 'topic-embed', src: ISSUED }, allowed, { session: {} }), false)
	// A page main did not hand out, or no src at all.
	assert.equal(shouldAttachWebview({ partition: 'topic-embed', src: 'http://localhost:6006/other' }, allowed), false)
	assert.equal(shouldAttachWebview({ partition: 'topic-embed', src: '' }, allowed), false)
	assert.equal(shouldAttachWebview({ partition: 'topic-embed' }, allowed), false)
	assert.equal(shouldAttachWebview({ partition: 'topic-embed', src: 42 }, allowed), false)
	// A throwing check refuses.
	assert.equal(
		shouldAttachWebview({ partition: 'topic-embed', src: ISSUED }, () => {
			throw new Error('boom')
		}),
		false,
	)
})

test('an attached webview loses preload, Node and nested webviews whatever it asked for', () => {
	const preferences: Record<string, unknown> = {
		preload: '/tmp/evil.js',
		preloadURL: 'file:///tmp/evil.js',
		nodeIntegration: true,
		nodeIntegrationInSubFrames: true,
		nodeIntegrationInWorker: true,
		sandbox: false,
		contextIsolation: false,
		webviewTag: true,
		plugins: true,
		webSecurity: false,
		allowRunningInsecureContent: true,
		experimentalFeatures: true,
		enableBlinkFeatures: 'Foo',
		additionalArguments: ['--x'],
		session: {},
		partition: 'persist:main',
		javascript: false,
	}
	sanitizeWebviewPreferences(preferences)
	for (const key of ['preload', 'preloadURL', 'enableBlinkFeatures', 'additionalArguments', 'session'])
		assert.equal(key in preferences, false, key)
	assert.equal(preferences.nodeIntegration, false)
	assert.equal(preferences.nodeIntegrationInSubFrames, false)
	assert.equal(preferences.nodeIntegrationInWorker, false)
	assert.equal(preferences.sandbox, true)
	assert.equal(preferences.contextIsolation, true)
	assert.equal(preferences.webviewTag, false)
	assert.equal(preferences.plugins, false)
	assert.equal(preferences.javascript, true)
	assert.equal(preferences.webSecurity, true)
	assert.equal(preferences.allowRunningInsecureContent, false)
	assert.equal(preferences.experimentalFeatures, false)
	assert.equal(preferences.partition, 'topic-embed')
	assert.equal(preferences.disablePopups, false)
})

test('the embed session lets through web schemes only, never the daemon port, never a frame off the list', () => {
	const pageUrl = 'http://localhost:6006/'
	const cancel = (url: string, resourceType = 'xhr') =>
		embedRequestDecision({ url, resourceType, pageUrl }, context).cancel
	// Subresources from any host (a page's CDN fonts) and its own frames.
	assert.equal(cancel('https://fonts.example.com/a.woff2', 'font'), false)
	assert.equal(cancel('http://localhost:6006/iframe.html', 'subFrame'), false)
	assert.equal(cancel('http://localhost:6006/', 'mainFrame'), false)
	assert.equal(cancel('ws://localhost:6006/storybook-server-channel', 'webSocket'), false)
	assert.equal(cancel('data:image/png;base64,AAAA', 'image'), false)
	assert.equal(cancel('blob:http://localhost:6006/1d2c', 'xhr'), false)
	// Other schemes.
	for (const url of [
		'file:///etc/passwd',
		'helm-viewer://app/index.html',
		'chrome://gpu',
		'javascript:alert(1)',
		'ftp://x/',
		'devtools://devtools/x',
	])
		assert.equal(cancel(url), true, url)
	assert.equal(embedRequestDecision({ url: 'not a url' }, context).reason, 'unreadable')
	// The daemon's port on any spelling of this Mac, and on any host (the daemon may listen beyond loopback).
	for (const url of [
		'http://localhost:7474/api/topics',
		'http://127.0.0.1:7474/api/items',
		'http://127.1:7474/api/items',
		'http://2130706433:7474/api/items',
		'http://0x7f000001:7474/',
		'http://[::1]:7474/',
		'http://[::ffff:127.0.0.1]:7474/',
		'http://0.0.0.0:7474/',
		'http://LOCALHOST:7474/',
		'ws://localhost:7474/',
		'http://my-mac.example.ts.net:7474/api/items',
	])
		assert.equal(embedRequestDecision({ url, resourceType: 'xhr' }, context).reason, 'daemon', url)
	// Default ports count: a daemon on 80 is reached by a bare http URL.
	assert.equal(
		embedRequestDecision({ url: 'http://localhost/api', resourceType: 'xhr' }, { ...context, daemonPort: 80 }).cancel,
		true,
	)
	assert.equal(
		embedRequestDecision(
			{ url: 'https://localhost/api', resourceType: 'xhr', pageUrl: 'https://localhost/' },
			{ ...context, daemonPort: 80 },
		).cancel,
		false,
	)
	// Frames from hosts off the allowlist, a data: frame, a blob: frame from another origin.
	assert.equal(cancel('https://evil.example.com/', 'mainFrame'), true)
	assert.equal(cancel('https://evil.example.com/', 'subFrame'), true)
	assert.equal(cancel('https://localhost.evil.com/', 'subFrame'), true)
	assert.equal(cancel('http://user:pw@evil.com@localhost:6006/', 'subFrame'), false, 'the parser reads localhost')
	assert.equal(cancel('data:text/html,<script>top.location=1</script>', 'subFrame'), true)
	assert.equal(cancel('blob:https://evil.example.com/1', 'subFrame'), true)
	assert.equal(cancel('blob:http://localhost:6006/1', 'subFrame'), false)
	// A throwing host check refuses the frame.
	assert.equal(
		embedRequestDecision(
			{ url: 'http://localhost:6006/', resourceType: 'mainFrame' },
			{
				daemonPort: 7474,
				hostAllowed: () => {
					throw new Error('x')
				},
			},
		).cancel,
		true,
	)
})

test('a frame inside a page is judged on its own origin too: a remote frame in a local page gets no local access', () => {
	const decide = (url: string, frameOrigin: string, resourceType = 'xhr') =>
		embedRequestDecision(
			{ url, resourceType, pageUrl: 'http://localhost:6006/', frameOrigins: ['about:blank', frameOrigin] },
			context,
		)
	assert.equal(decide('http://127.0.0.1:3456/v1/messages', 'https://storybook.example.com/').reason, 'local-network')
	assert.equal(decide('http://10.0.0.1/', 'https://storybook.example.com/').reason, 'local-network')
	assert.equal(decide('https://cdn.example.com/x.js', 'https://storybook.example.com/').cancel, false)
	// A frame on this Mac keeps the page's access; a frame with no http origin adds nothing.
	assert.equal(decide('http://127.0.0.1:5173/x', 'http://localhost:6006/iframe.html').cancel, false)
	assert.equal(decide('http://127.0.0.1:5173/x', 'about:blank').cancel, false)
	// The page's own rule still applies to a local frame in a remote page.
	assert.equal(
		embedRequestDecision(
			{
				url: 'http://127.0.0.1:5173/x',
				resourceType: 'xhr',
				pageUrl: 'https://storybook.example.com/',
				frameOrigins: ['http://localhost:6006'],
			},
			context,
		).reason,
		'local-network',
	)
})

test('a page never carries requests into this Mac or its local network unless it is there itself', () => {
	const decide = (url: string, pageUrl: string, resourceType = 'xhr') =>
		embedRequestDecision({ url, resourceType, pageUrl }, context)
	const tailnetPage = 'https://storybook.example.ts.net/'
	// From a page on the tailnet: nothing on this Mac (a local proxy, an agent, another dev server).
	for (const url of [
		'http://127.0.0.1:3456/v1/messages',
		'http://localhost:6006/',
		'http://[::]:6006/',
		'http://0.0.0.0:5173/',
		'ws://localhost:6006/storybook-server-channel',
	])
		assert.equal(decide(url, tailnetPage).reason, 'local-network', url)
	// Its own host, other tailnet and LAN hosts, and the internet stay reachable.
	assert.equal(decide('https://storybook.example.ts.net/x.js', tailnetPage).cancel, false)
	assert.equal(decide('http://192.168.1.20/x', tailnetPage).cancel, false)
	assert.equal(decide('https://fonts.example.com/a.woff2', tailnetPage, 'font').cancel, false)
	// From a page on this Mac: other local ports over http, but a WebSocket only to its own host and port.
	const macPage = 'http://localhost:6006/'
	assert.equal(decide('http://127.0.0.1:5173/x', macPage).cancel, false)
	assert.equal(decide('ws://localhost:6006/storybook-server-channel', macPage).cancel, false)
	assert.equal(decide('ws://localhost:5173/', macPage).reason, 'local-network')
	assert.equal(decide('ws://127.0.0.1:6006/', macPage).reason, 'local-network')
	// From a page on the internet (an allowlisted Settings host): no local network at all.
	const webPage = 'https://storybook.example.com/'
	for (const url of ['http://localhost:6006/', 'http://10.0.0.1/', 'http://router.lan/', 'http://x.example.ts.net/'])
		assert.equal(decide(url, webPage).reason, 'local-network', url)
	assert.equal(decide('https://cdn.example.com/x.js', webPage).cancel, false)
	// Unknown page: the first frame load passes (the allowlist decided it), a subresource to a local host does not.
	assert.equal(
		embedRequestDecision({ url: 'http://localhost:6006/', resourceType: 'mainFrame' }, context).cancel,
		false,
	)
	assert.equal(embedRequestDecision({ url: 'http://localhost:3456/', resourceType: 'xhr' }, context).cancel, true)
	assert.equal(embedRequestDecision({ url: 'https://cdn.example.com/', resourceType: 'xhr' }, context).cancel, false)
	// Navigating a frame: from the tailnet page into this Mac is refused, within its own host it is not.
	assert.equal(embedNavigationAllowed('http://localhost:6006/', context, tailnetPage), false)
	assert.equal(embedNavigationAllowed('https://storybook.example.ts.net/y', context, tailnetPage), true)
})

test('a guest navigates only to http(s) on an allowed host, off the daemon port', () => {
	assert.equal(embedNavigationAllowed('http://localhost:6006/?path=/x', context), true)
	assert.equal(embedNavigationAllowed('https://storybook.example.ts.net/', context), true)
	assert.equal(embedNavigationAllowed('https://evil.example.com/', context), false)
	assert.equal(embedNavigationAllowed('http://localhost:7474/api/items', context), false)
	assert.equal(embedNavigationAllowed('file:///Users/x', context), false)
	assert.equal(embedNavigationAllowed('data:text/html,x', context), false)
	assert.equal(embedNavigationAllowed('javascript:alert(1)', context), false)
})

test('the main window navigates only to its own index.html', () => {
	const index = 'file:///Applications/Helm/dist/index.html'
	assert.equal(mainWindowNavigationAllowed(index, index), true)
	assert.equal(mainWindowNavigationAllowed(`${index}#x`, index), true)
	assert.equal(mainWindowNavigationAllowed('file:///Applications/Helm/dist/other.html', index), false)
	assert.equal(mainWindowNavigationAllowed(`${index}?q=1`, index), false)
	assert.equal(mainWindowNavigationAllowed('http://localhost:6006/', index), false)
	assert.equal(mainWindowNavigationAllowed('https://github.com/x', index), false)
	assert.equal(mainWindowNavigationAllowed(index, null), false)
	assert.equal(mainWindowNavigationAllowed('nonsense', index), false)
})

test('only a plain Escape key press returns the keys', () => {
	assert.equal(isEmbedEscape({ type: 'keyDown', key: 'Escape' }), true)
	assert.equal(isEmbedEscape({ type: 'keyUp', key: 'Escape' }), false)
	assert.equal(isEmbedEscape({ type: 'keyDown', key: 'Escape', meta: true }), false)
	assert.equal(isEmbedEscape({ type: 'keyDown', key: 'Escape', shift: true }), false)
	assert.equal(isEmbedEscape({ type: 'keyDown', key: 'Escape', isAutoRepeat: true }), false)
	assert.equal(isEmbedEscape({ type: 'keyDown', key: 'Enter' }), false)
})

test('an embedded page opens a window only right after Jakub clicks or types in it: one per gesture, ten a minute', () => {
	let now = 0
	const gate = createEmbedOpenGate(() => now)
	assert.equal(gate(), false, 'no gesture: a page on its own never opens a tab')
	gate.gesture()
	assert.equal(gate(), true)
	assert.equal(gate(), false, 'one window per gesture')
	gate.gesture()
	assert.equal(gate(), false, 'within a second')
	now += 1_000
	gate.gesture()
	now += 1_001
	assert.equal(gate(), false, 'the gesture is more than a second old')
	let opened = 1
	for (let i = 0; i < 30; i++) {
		now += 1_000
		gate.gesture()
		if (gate()) opened++
	}
	assert.equal(opened, EMBED_OPENS_PER_MINUTE)
	now += 60_000
	gate.gesture()
	assert.equal(gate(), true, 'a minute later')
	for (const type of ['mouseDown', 'mouseUp', 'keyDown', 'rawKeyDown', 'char', 'gestureTap', 'pointerDown'])
		assert.equal(isEmbedGesture({ type }), true, type)
	for (const type of ['mouseMove', 'mouseWheel', 'keyUp', 'mouseEnter', ''])
		assert.equal(isEmbedGesture({ type }), false, type)
	assert.equal(isEmbedGesture(null), false)
})

// ---------- wiring with a fake Electron ----------

type Listener = (...args: unknown[]) => unknown

class FakeEmitter {
	readonly listeners = new Map<string, Listener[]>()
	on(event: string, listener: Listener) {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
		return this
	}
	emit(event: string, ...args: unknown[]) {
		for (const listener of this.listeners.get(event) ?? []) listener(...args)
	}
}

function preventable(extra: Record<string, unknown> = {}) {
	return {
		...extra,
		prevented: false,
		preventDefault() {
			this.prevented = true
		},
	}
}

function fakeSession() {
	const emitter = new FakeEmitter()
	const session = {
		before: null as null | Listener,
		permission: null as null | Listener,
		check: null as null | Listener,
		device: null as null | Listener,
		display: null as null | Listener,
		cleared: 0,
		webRequest: {
			onBeforeRequest(listener: Listener) {
				session.before = listener
			},
		},
		setPermissionRequestHandler(handler: Listener) {
			session.permission = handler
		},
		setPermissionCheckHandler(handler: Listener) {
			session.check = handler
		},
		setDevicePermissionHandler(handler: Listener) {
			session.device = handler
		},
		setDisplayMediaRequestHandler(handler: Listener) {
			session.display = handler
		},
		on: (event: string, listener: Listener) => emitter.on(event, listener),
		emitter,
		clearStorageData: async () => {
			session.cleared++
		},
	}
	return session
}

function harness() {
	const session = fakeSession()
	const partitions: { partition: string; options: unknown }[] = []
	const contents = Object.assign(new FakeEmitter(), {
		focused: 0,
		destroyed: false,
		focus() {
			this.focused++
		},
		isDestroyed() {
			return this.destroyed
		},
	})
	const opened: string[] = []
	let escapes = 0
	let now = 0
	installTopicEmbedGuards({
		contents: contents as never,
		indexUrl: 'file:///app/dist/index.html',
		fromPartition: ((partition: string, options: unknown) => {
			partitions.push({ partition, options })
			return session
		}) as never,
		daemonPort: 7474,
		allowed,
		hostAllowed: context.hostAllowed,
		openExternal: url => {
			opened.push(url)
		},
		sendEscape: () => {
			escapes++
		},
		now: () => now,
	})
	return {
		session,
		partitions,
		contents,
		opened,
		escapes: () => escapes,
		tick: (ms: number) => {
			now += ms
		},
	}
}

test('the guards configure one in-memory topic-embed session that denies everything it can', () => {
	const { session, partitions } = harness()
	assert.deepEqual(partitions, [{ partition: 'topic-embed', options: { cache: false } }])
	const granted: boolean[] = []
	session.permission?.({}, 'media', (ok: boolean) => granted.push(ok))
	session.permission?.({}, 'clipboard-read', (ok: boolean) => granted.push(ok))
	assert.deepEqual(granted, [false, false])
	assert.equal(session.check?.(), false)
	assert.equal(session.device?.(), false)
	const streams: unknown[] = []
	session.display?.({}, (value: unknown) => streams.push(value))
	assert.deepEqual(streams, [{}])
	const download = preventable()
	let cancelled = false
	session.emitter.emit('will-download', download, {
		cancel: () => {
			cancelled = true
		},
	})
	assert.equal(download.prevented, true)
	assert.equal(cancelled, true)
	const answers: unknown[] = []
	session.before?.({ url: 'http://localhost:7474/api/topics', resourceType: 'xhr' }, (r: unknown) => answers.push(r))
	session.before?.({ url: 'http://localhost:6006/', resourceType: 'mainFrame' }, (r: unknown) => answers.push(r))
	// The page a request comes from is its webContents' URL: a tailnet page reaching a local proxy is refused.
	const from = (url: string) => ({
		isDestroyed: () => false,
		getURL: () => url,
		mainFrame: { framesInSubtree: [{ origin: new URL(url).origin, url, parent: null, isDestroyed: () => false }] },
	})
	session.before?.(
		{ url: 'http://127.0.0.1:3456/v1', resourceType: 'xhr', webContents: from('https://storybook.example.ts.net/') },
		(r: unknown) => answers.push(r),
	)
	session.before?.(
		{ url: 'http://127.0.0.1:3456/v1', resourceType: 'xhr', webContents: from('http://localhost:6006/') },
		(r: unknown) => answers.push(r),
	)
	assert.deepEqual(answers, [{ cancel: true }, { cancel: false }, { cancel: true }, { cancel: false }])
})

test('will-attach-webview refuses or hardens; the guest gets its navigation, window and Escape guards', () => {
	const { contents, session, opened, escapes, tick } = harness()
	// Refused: wrong partition, or a page not handed out.
	const refusedPartition = preventable()
	contents.emit('will-attach-webview', refusedPartition, { preload: 'x' }, { partition: 'persist:x', src: ISSUED })
	assert.equal(refusedPartition.prevented, true)
	const refusedSrc = preventable()
	contents.emit('will-attach-webview', refusedSrc, {}, { partition: 'topic-embed', src: 'http://localhost:6006/x' })
	assert.equal(refusedSrc.prevented, true)
	// Accepted: hardened.
	const accepted = preventable()
	const preferences: Record<string, unknown> = { preload: '/evil.js', nodeIntegration: true, sandbox: false }
	const params: Record<string, unknown> = {
		partition: 'topic-embed',
		src: ISSUED,
		preload: 'file:///evil.js',
		nodeintegration: 'on',
		disablewebsecurity: 'on',
		webpreferences: 'nodeIntegration=yes',
	}
	contents.emit('will-attach-webview', accepted, preferences, params)
	assert.equal(accepted.prevented, false)
	assert.equal('preload' in preferences, false)
	assert.equal(preferences.nodeIntegration, false)
	assert.equal(preferences.sandbox, true)
	for (const key of ['preload', 'nodeintegration', 'disablewebsecurity', 'webpreferences'])
		assert.equal(key in params, false, key)

	// A guest outside the topic-embed session is stopped and gets no guards.
	const stray = Object.assign(new FakeEmitter(), {
		session: {},
		stopped: 0,
		closed: 0,
		stop() {
			this.stopped++
		},
		close() {
			this.closed++
		},
		setWindowOpenHandler() {
			throw new Error('no guards for a stray guest')
		},
	})
	contents.emit('did-attach-webview', {}, stray)
	assert.equal(stray.stopped, 1)
	assert.equal(stray.closed, 1)

	let openHandler: ((details: { url: string }) => unknown) | null = null
	let guestUrl = ISSUED
	const guest = Object.assign(new FakeEmitter(), {
		session,
		getURL: () => guestUrl,
		setWindowOpenHandler(handler: (details: { url: string }) => unknown) {
			openHandler = handler
		},
	})
	contents.emit('did-attach-webview', {}, guest)
	assert.ok(openHandler)
	const open = openHandler as (details: { url: string }) => unknown
	assert.deepEqual(open({ url: 'https://github.com/w' }), { action: 'deny' })
	assert.deepEqual(opened, [], 'no click: nothing opens')
	const click = () => guest.emit('input-event', {}, { type: 'mouseDown' })
	click()
	assert.deepEqual(open({ url: 'https://github.com/x' }), { action: 'deny' })
	click()
	assert.deepEqual(open({ url: 'file:///etc/passwd' }), { action: 'deny' })
	click()
	assert.deepEqual(open({ url: 'https://github.com/y' }), { action: 'deny' })
	tick(500)
	guest.emit('before-input-event', preventable(), { type: 'keyDown', key: 'Enter' })
	tick(1_600)
	assert.deepEqual(open({ url: 'https://github.com/late' }), { action: 'deny' })
	click()
	assert.deepEqual(open({ url: 'https://user:pw@github.com/' }), { action: 'deny' })
	assert.deepEqual(
		opened,
		['https://github.com/x'],
		'only after a click, http(s), not twice within a second, never long after the click, never credentials',
	)

	const navigate = (event: string, url: string) => {
		const e = preventable({ url })
		guest.emit(event, e, url)
		return e.prevented
	}
	assert.equal(navigate('will-navigate', 'http://localhost:6006/?path=/y'), false)
	assert.equal(navigate('will-navigate', 'https://evil.example.com/'), true)
	assert.equal(navigate('will-redirect', 'http://localhost:7474/api/items'), true)
	const frame = (url: string, isMainFrame: boolean) => {
		const e = preventable({ url, isMainFrame })
		guest.emit('will-frame-navigate', e)
		return e.prevented
	}
	assert.equal(frame('https://evil.example.com/', false), true)
	assert.equal(frame('about:blank', false), false)
	assert.equal(frame('about:blank', true), true)
	// From the page on this Mac, a frame on the tailnet host is fine; from that tailnet page, back to this Mac not.
	assert.equal(frame('https://storybook.example.ts.net/', true), false)
	guestUrl = 'https://storybook.example.ts.net/'
	assert.equal(frame('http://localhost:6006/', true), true)
	assert.equal(navigate('will-navigate', 'http://localhost:6006/'), true)

	const escapeKey = preventable()
	guest.emit('before-input-event', escapeKey, { type: 'keyDown', key: 'Escape' })
	assert.equal(escapeKey.prevented, true)
	assert.equal(escapes(), 1)
	assert.equal(contents.focused, 1)
	const typing = preventable()
	guest.emit('before-input-event', typing, { type: 'keyDown', key: 'a' })
	assert.equal(typing.prevented, false)
	assert.equal(escapes(), 1)
})

test('the main window never navigates away from its index.html', () => {
	const { contents, session } = harness()
	const go = (url: string) => {
		const e = preventable({ url })
		contents.emit('will-navigate', e, url)
		return e.prevented
	}
	assert.equal(go('https://evil.example.com/'), true)
	assert.equal(go('file:///etc/passwd'), true)
	assert.equal(go('file:///app/dist/index.html'), false)
	const before = session.cleared
	contents.emit('did-start-loading')
	assert.equal(session.cleared, before + 1, 'a reload clears the embed storage')
})

test('request origins: the requesting frame and every frame above it; with no frame, every frame in the page', () => {
	const frame = (origin: string, url: string, parent: unknown = null) => ({
		origin,
		url,
		parent,
		isDestroyed: () => false,
	})
	const top = frame('http://localhost:6006', 'http://localhost:6006/')
	const remote = frame('https://storybook.example.com', 'https://storybook.example.com/', top)
	const blank = frame('https://storybook.example.com', 'about:blank', remote)
	const origins = requestFrameOrigins({ frame: blank as never })
	assert.ok(origins.includes('https://storybook.example.com'))
	assert.ok(origins.includes('http://localhost:6006'))
	// A worker (no frame): every frame of the page counts, so a remote frame's worker gets no local access.
	const contents = { isDestroyed: () => false, mainFrame: { framesInSubtree: [top, remote] } }
	const fromWorker = requestFrameOrigins({ frame: null, webContents: contents as never })
	assert.ok(fromWorker.includes('https://storybook.example.com'))
	assert.equal(
		embedRequestDecision(
			{
				url: 'http://127.0.0.1:3456/',
				resourceType: 'xhr',
				pageUrl: 'http://localhost:6006/',
				frameOrigins: fromWorker,
			},
			context,
		).reason,
		'local-network',
	)
})

test('request origins fail closed: an opaque origin or too many frames count as a page from elsewhere', () => {
	const frame = (origin: string, parent: unknown = null) => ({ origin, url: '', parent, isDestroyed: () => false })
	const top = frame('http://localhost:6006')
	const opaque = requestFrameOrigins({ frame: frame('null', top) as never })
	assert.ok(opaque.includes(UNKNOWN_FRAME_ORIGIN))
	const decide = (frameOrigins: readonly string[]) =>
		embedRequestDecision(
			{ url: 'http://127.0.0.1:5173/x', resourceType: 'xhr', pageUrl: 'http://localhost:6006/', frameOrigins },
			context,
		)
	assert.equal(decide(opaque).reason, 'local-network')
	const many = Array.from({ length: 70 }, (_, i) => frame(`https://f${i}.example.com`, top))
	const contents = { isDestroyed: () => false, mainFrame: { framesInSubtree: [top, ...many] } }
	assert.deepEqual(requestFrameOrigins({ webContents: contents as never }), [UNKNOWN_FRAME_ORIGIN])
	// A page whose frames are all on this Mac keeps its access.
	assert.equal(decide(requestFrameOrigins({ frame: frame('http://localhost:6006', top) as never })).cancel, false)
})
