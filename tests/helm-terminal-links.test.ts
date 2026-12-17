import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import externalUrlModule from '../app/src/external-url.ts'

const { parseExternalHttpUrl, shouldOpenTerminalLink } = externalUrlModule
const renderer = readFileSync(new URL('../app/src/renderer/terminal-workspace.ts', import.meta.url), 'utf8')
const preload = readFileSync(new URL('../app/src/preload.ts', import.meta.url), 'utf8')
const main = readFileSync(new URL('../app/src/main.ts', import.meta.url), 'utf8')

const githubUrl = 'https://github.com/neumie/scoped-secrets'

test('terminal web links use the restricted external-open bridge instead of window.open', () => {
	assert.match(
		renderer,
		/const openTerminalLink = \(event: MouseEvent, uri: string\) => \{\s*if \(!shouldOpenTerminalLink\(event\)\) return\s*const kind = terminalLinkKind\(uri\)\s*if \(!kind\) return\s*event\.preventDefault\(\)\s*if \('topic' in kind\) options\.topicLinks\?\.open\(kind\.topic\)\s*else void helm\.external\.open\(kind\.web\)/,
	)
	assert.match(renderer, /term\.loadAddon\(new WebLinksAddon\(openTerminalLink\)\)/)
	assert.doesNotMatch(renderer, /term\.loadAddon\(new WebLinksAddon\(\)\)/)
	assert.match(preload, /open: url =>[\s\S]*?ipcRenderer\.invoke\('external:open', url, sessionProfileToken\)/)
	assert.match(main, /ipcMain\.handle\('external:open'/)
	assert.match(main, /shell\.openExternal\(href\)/)
})

test("OSC 8 hyperlinks use the same handler, never xterm's confirm + window.open default", () => {
	// Without linkHandler, xterm asks confirm("…could potentially be dangerous") and then calls
	// window.open(), which Helm's window-open handler denies: a warning and no browser.
	assert.match(
		renderer,
		/new Terminal\(\{[\s\S]*?linkHandler: \{ activate: openTerminalLink, allowNonHttpProtocols: options\.topicLinks !== undefined \}/,
	)
})

test('terminal web links open only on Command + left click', () => {
	assert.equal(shouldOpenTerminalLink({ button: 0, metaKey: false }), false)
	assert.equal(shouldOpenTerminalLink({ button: 1, metaKey: true }), false)
	assert.equal(shouldOpenTerminalLink({ button: 2, metaKey: true }), false)
	assert.equal(shouldOpenTerminalLink({ button: 0, metaKey: true }), true)
})

test('external-open bridge accepts only bounded HTTP links', () => {
	assert.equal(parseExternalHttpUrl(githubUrl), githubUrl)
	assert.equal(parseExternalHttpUrl('http://localhost:7474/api/status'), 'http://localhost:7474/api/status')
	assert.equal(parseExternalHttpUrl('file:///etc/passwd'), null)
	assert.equal(parseExternalHttpUrl('javascript:alert(1)'), null)
	assert.equal(parseExternalHttpUrl('https://example.com/\u0000bad'), null)
	assert.equal(parseExternalHttpUrl(`https://example.com/${'a'.repeat(4096)}`), null)
	assert.equal(parseExternalHttpUrl({ href: githubUrl }), null)
	const tailnet = 'http://neubook.tail850d85.ts.net:43239/?path=/story/navrhy-p6-udrzba-1-projit--tok-udrzby'
	assert.equal(parseExternalHttpUrl(tailnet), tailnet)
	assert.equal(parseExternalHttpUrl('data:text/html,hi'), null)
	assert.equal(parseExternalHttpUrl('https://github.com@evil.example/'), null)
	assert.equal(parseExternalHttpUrl('https://user:secret@example.com/'), null)
})
