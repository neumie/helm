import { expect, test } from '@playwright/test'
import type { TerminalWorkspaceFixture } from '../src/renderer/terminal-workspace-fixtures'

declare global {
	interface Window {
		__helmWorkspaceFixture?: TerminalWorkspaceFixture
		__helmFlushHeldFrames?: () => void
		__helmTabDragSettles?: Array<{
			duration: number
			from: string
			to: string
			targetConnected: boolean
			targetLeft: number
			targetTop: number
			targetWidth: number
			targetHeight: number
		}>
	}
}

const story = '/iframe.html?id=views-terminal-workspace--browser-harness&viewMode=story'

function piStatusFrame(report: {
	seq: number
	state: 'idle' | 'working' | 'blocked'
	phase?: { kind: 'thinking' } | { kind: 'tool'; name: string; count: number } | { kind: 'waiting'; reason: 'question' }
}): string {
	const payload = Buffer.from(
		JSON.stringify({ v: 1, agent: 'pi', instance: 'browser_01', ...report }),
		'utf8',
	).toString('base64url')
	return `\u001b]777;helm-agent-state;${payload}\u0007`
}

test.beforeEach(async ({ page }) => {
	await page.goto(story)
	await expect(page.getByRole('button', { name: 'Background terminals' })).toBeVisible()
	await expect(page.getByRole('dialog', { name: 'Background terminals' })).toBeVisible()
})

test('legacy mouse wheel input reaches the PTY without guessing a missing SGR mode', async ({ page }) => {
	await page.setViewportSize({ width: 1800, height: 800 })
	await page.locator('#bg-toggle').click()
	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing terminal fixture')
		fixture.helm.pty.write = (id, data, binary?: boolean) => {
			fixture.calls.writes.push(Object.assign({ id, data }, { binary }))
		}
		// Old snapshots retained tracking but omitted SGR encoding and alt mode.
		fixture.emitData('shell', '\x1b[?1003hlegacy mouse ready')
	})
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('legacy mouse ready')
	const screen = await page.locator('.term-holder.active .xterm-screen').boundingBox()
	if (!screen) throw new Error('Missing terminal screen')
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.mouse.move(screen.x + screen.width - 30, screen.y + 30)
	await page.mouse.wheel(0, -160)
	const wheels = (button: number) =>
		page.evaluate(
			button =>
				window.__helmWorkspaceFixture?.calls.writes.filter(
					write => write.data.startsWith('\x1b[M') && write.data.charCodeAt(3) === button,
				),
			button,
		)
	await expect.poll(() => wheels(96)).not.toEqual([])
	const up = (await wheels(96))?.[0]
	expect(up?.data).toHaveLength(6)
	expect(up?.data.charCodeAt(4)).toBeGreaterThan(127)
	expect(Reflect.get(up ?? {}, 'binary')).toBe(true)
	await page.mouse.wheel(0, 160)
	await expect.poll(() => wheels(97)).not.toEqual([])
	expect(Reflect.get((await wheels(97))?.[0] ?? {}, 'binary')).toBe(true)
	await page.locator('.term-holder.active .xterm-helper-textarea').focus()
	await page.keyboard.press('PageUp')
	const keyboard = await page.evaluate(() =>
		window.__helmWorkspaceFixture?.calls.writes.find(write => write.data === '\x1b[5~'),
	)
	expect(keyboard).toBeDefined()
	expect(Reflect.get(keyboard ?? {}, 'binary')).not.toBe(true)
})

test('reattaching fullscreen preserves tool rows and SGR input without requiring a full redraw', async ({ page }) => {
	await page.locator('#bg-toggle').click()
	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing terminal fixture')
		Reflect.set(window, '__fullscreenSnapshot', null)
		fixture.helm.buffers.save = (id, snapshot) => {
			if (id === 'shell') Reflect.set(window, '__fullscreenSnapshot', snapshot)
		}
		fixture.helm.pty.write = (id, data) => fixture.calls.writes.push({ id, data })
		fixture.emitData('shell', 'normal shell history\r\n')
		// Real fullscreen startup. Deliberately split the encoding marker.
		fixture.emitData('shell', '\x1b[?1049h\x1b[?7l\x1b[?1003h\x1b[?10')
		fixture.emitData(
			'shell',
			'06h\x1b[2J\x1b[H\x1b[48;2;32;55;40mread /fixture/retained-header.ts\x1b[0m\x1b[2;1Hsecond unchanged tool row',
		)
	})
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('read /fixture/retained-header.ts')
	const toolBackground = await page
		.locator('.term-holder.active .xterm-rows > div')
		.first()
		.locator('span')
		.first()
		.evaluate(element => getComputedStyle(element).backgroundColor)
	expect(toolBackground).toBe('rgb(32, 55, 40)')
	await page.locator('#tabs .tab').first().click({ button: 'right' })
	await page.getByRole('menuitem', { name: /Move to background/ }).click()
	await expect.poll(() => page.evaluate(() => Reflect.get(window, '__fullscreenSnapshot'))).not.toBeNull()
	const snapshot = await page.evaluate(() => String(Reflect.get(window, '__fullscreenSnapshot')))
	expect(snapshot).toContain('retained-header.ts')
	expect(snapshot).toContain('\x1b[?1049h')
	expect(snapshot).toContain('\x1b[?1006h')
	// Reuse only the production shell and bridge; no private xterm state or live PTY.
	await page.evaluate(
		async ({ snapshot, fixturePath, workspacePath }) => {
			const old = window.__helmWorkspaceFixture
			const root = document.querySelector('#topbar')?.parentElement
			if (!old || !root) throw new Error('Missing terminal mount')
			old.dispose()
			root.querySelector('#tabs')?.replaceChildren()
			root.querySelector('#terms')?.replaceChildren()
			const { createTerminalWorkspaceFixture } = await import(fixturePath)
			const { mountTerminalWorkspace } = await import(workspacePath)
			const fixture: TerminalWorkspaceFixture = createTerminalWorkspaceFixture({
				sessions: [
					{
						sessionId: 'shell',
						title: 'zsh',
						customName: null,
						parked: false,
						groupId: null,
						agentRunning: false,
						agentAttention: false,
						placementEligible: true,
					},
				],
				groups: [],
			})
			fixture.helm.buffers.read = async () => snapshot
			fixture.helm.pty.write = (id, data) => fixture.calls.writes.push({ id, data })
			const workspace = mountTerminalWorkspace({ root, helm: fixture.helm })
			fixture.dispose = () => workspace.dispose()
			window.__helmWorkspaceFixture = fixture
			await workspace.ready
			// A same-size WINCH can produce NO Pi output. Only dtach's attach clear.
			fixture.emitData('shell', '\x1b[H\x1b[J')
		},
		{
			snapshot,
			fixturePath: '/src/renderer/terminal-workspace-fixtures.tsx',
			workspacePath: '/src/renderer/terminal-workspace.ts',
		},
	)
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('read /fixture/retained-header.ts')
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('second unchanged tool row')
	expect(
		await page
			.locator('.term-holder.active .xterm-rows > div')
			.first()
			.locator('span')
			.first()
			.evaluate(element => getComputedStyle(element).backgroundColor),
	).toBe(toolBackground)
	// Differential app output replaces only one row; the other remains intact.
	await page.evaluate(() =>
		window.__helmWorkspaceFixture?.emitData('shell', '\x1b[?2026h\x1b[2;1H\x1b[2Kchanged tool row\x1b[?2026l'),
	)
	const currentRows = page.locator('.term-holder.active .xterm-screen:not(.term-frame-freeze) .xterm-rows')
	await expect(currentRows).toContainText('changed tool row')
	await expect(currentRows).toContainText('read /fixture/retained-header.ts')
	await expect(page.locator('.term-holder.active .term-frame-freeze')).toHaveCount(0)
	await expect(page.locator('.term-holder.active .term-scrollbar')).toBeHidden()
	const screen = await page.locator('.term-holder.active .xterm-screen').boundingBox()
	if (!screen) throw new Error('Missing terminal screen')
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.mouse.move(screen.x + 30, screen.y + 30)
	await page.mouse.wheel(0, -160)
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.__helmWorkspaceFixture?.calls.writes
					.map(write => write.data)
					.filter(data => data.startsWith('\x1b['))
					.map(data => data.slice(1))
					.join(''),
			),
		)
		.toMatch(/\[<64;\d+;\d+M/)
	await page.mouse.wheel(0, 160)
	await expect
		.poll(() =>
			page.evaluate(() =>
				window.__helmWorkspaceFixture?.calls.writes
					.map(write => write.data)
					.filter(data => data.startsWith('\x1b['))
					.map(data => data.slice(1))
					.join(''),
			),
		)
		.toMatch(/\[<65;\d+;\d+M/)
	await page.locator('.term-holder.active .xterm-helper-textarea').focus()
	await page.keyboard.press('PageUp')
	await page.keyboard.press('PageDown')
	const writes = await page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data))
	expect(writes).toContain('\x1b[5~')
	expect(writes).toContain('\x1b[6~')
	await page.evaluate(() =>
		window.__helmWorkspaceFixture?.emitData('shell', '\x1b[?1003l\x1b[?1006l\x1b[?7h\x1b[?1049l'),
	)
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('normal shell history')
	await expect(page.locator('.term-holder.active .xterm-rows')).not.toContainText('retained-header.ts')
})

// Jakub 2026-12-10: after a Mac reboot the restored snapshot turned mouse tracking back on over a brand-new shell,
// and xterm typed every mouse move into the next program started there (terminal-input-modes.ts).
const reportWrites = () =>
	window.__helmWorkspaceFixture?.calls.writes
		.map(write => write.data)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: reports are escape sequences
		.filter(data => /^\x1b\[(?:<\d+;\d+;\d+[Mm]|M|I$|O$)/.test(data)) ?? []

test('a snapshot restored over a shell dtach created again sends no mouse or focus reports', async ({ page }) => {
	await page.locator('#bg-toggle').click()
	await page.evaluate(
		async ({ fixturePath, workspacePath }) => {
			const old = window.__helmWorkspaceFixture
			const root = document.querySelector('#topbar')?.parentElement
			if (!old || !root) throw new Error('Missing terminal mount')
			old.dispose()
			root.querySelector('#tabs')?.replaceChildren()
			root.querySelector('#terms')?.replaceChildren()
			const { createTerminalWorkspaceFixture } = await import(fixturePath)
			const { mountTerminalWorkspace } = await import(workspacePath)
			const fixture: TerminalWorkspaceFixture = createTerminalWorkspaceFixture({
				sessions: [
					{
						sessionId: 'shell',
						title: 'claude',
						customName: null,
						parked: false,
						groupId: null,
						agentRunning: false,
						agentAttention: false,
						placementEligible: true,
					},
				],
				groups: [],
			})
			// What SerializeAddon + TerminalSnapshotModesAddon saved from a Claude Code session before the reboot.
			fixture.helm.buffers.read = async () =>
				'claude session before reboot\r\n\x1b[?1000h\x1b[?1003h\x1b[?1004h\x1b[?2004h\x1b[?1006h'
			const spawn = fixture.helm.pty.spawn
			fixture.helm.pty.spawn = async (cols, rows, sessionId) => ({
				...(await spawn(cols, rows, sessionId)),
				attached: 'created' as const,
			})
			fixture.helm.pty.write = (id, data) => fixture.calls.writes.push({ id, data })
			const workspace = mountTerminalWorkspace({ root, helm: fixture.helm })
			fixture.dispose = () => workspace.dispose()
			window.__helmWorkspaceFixture = fixture
			await workspace.ready
			fixture.emitData('shell', '\x1b[H\x1b[J% ')
		},
		{
			fixturePath: '/src/renderer/terminal-workspace-fixtures.tsx',
			workspacePath: '/src/renderer/terminal-workspace.ts',
		},
	)
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('claude session before reboot')
	const screen = await page.locator('.term-holder.active .xterm-screen').boundingBox()
	if (!screen) throw new Error('Missing terminal screen')
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.mouse.move(screen.x + 40, screen.y + 20)
	await page.mouse.move(screen.x + 90, screen.y + 50)
	await page.mouse.wheel(0, -160)
	await page.locator('.term-holder.active .xterm-helper-textarea').focus()
	await page.locator('#tabs .tab').first().focus()
	await page.locator('.term-holder.active .xterm-helper-textarea').focus()
	await page.keyboard.type('ls')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data).join('')))
		.toContain('ls')
	expect(await page.evaluate(reportWrites)).toEqual([])
	// The keyboard keeps working: plain keys, not reports.
	await page.keyboard.press('PageUp')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toContain('\x1b[5~')
	// The new shell can still turn mouse tracking on for a program of its own.
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitData('shell', '\x1b[?1003h\x1b[?1006hnew tui'))
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('new tui')
	await page.mouse.move(screen.x + 60, screen.y + 30)
	await expect.poll(() => page.evaluate(reportWrites)).not.toEqual([])
})

test('a program that turned mouse tracking on and exited leaves no reports behind', async ({ page }) => {
	await page.locator('#bg-toggle').click()
	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing terminal fixture')
		Reflect.set(window, '__foreground', { shell: false, pgid: 200 })
		fixture.helm.pty.foreground = async () => Reflect.get(window, '__foreground')
		fixture.helm.pty.write = (id, data) => fixture.calls.writes.push({ id, data })
		fixture.emitData('shell', '\x1b[?1003h\x1b[?1006hmouse tui running')
	})
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('mouse tui running')
	const screen = await page.locator('.term-holder.active .xterm-screen').boundingBox()
	if (!screen) throw new Error('Missing terminal screen')
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.mouse.move(screen.x + 40, screen.y + 20)
	await expect.poll(() => page.evaluate(reportWrites)).not.toEqual([])
	// It died without turning tracking off (dtach kept no output for it); the shell is back in front.
	await page.evaluate(() => {
		Reflect.set(window, '__foreground', { shell: true, pgid: 100 })
		window.__helmWorkspaceFixture?.clearWrites()
	})
	// Past the guard's one-second answer.
	await page.waitForTimeout(1200)
	await page.mouse.move(screen.x + 90, screen.y + 50)
	await page.mouse.move(screen.x + 120, screen.y + 70)
	await page.waitForTimeout(200)
	await page.mouse.move(screen.x + 140, screen.y + 80)
	await page.mouse.wheel(0, -160)
	await page.waitForTimeout(200)
	expect(await page.evaluate(reportWrites)).toEqual([])
})

for (const { name, modes, encoding } of [
	{ name: 'SGR pixels wins ordered DECSET', modes: '\x1b[?1003;1006;1016h', encoding: 1016 },
	{ name: 'DECRST clears encoding', modes: '\x1b[?1003;1006h\x1b[?1006l', encoding: null },
	{ name: 'RIS clears encoding', modes: '\x1b[?1003;1006h\x1bc', encoding: null },
]) {
	test(`snapshot observes real xterm mode parsing: ${name}`, async ({ page }) => {
		await page.locator('#bg-toggle').click()
		await page.evaluate(modes => {
			const fixture = window.__helmWorkspaceFixture
			if (!fixture) throw new Error('Missing terminal fixture')
			Reflect.set(window, '__encodingSnapshot', null)
			fixture.helm.buffers.save = (id, snapshot) => {
				if (id === 'shell') Reflect.set(window, '__encodingSnapshot', snapshot)
			}
			fixture.emitData('shell', `${modes}encoding parsed`)
		}, modes)
		await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('encoding parsed')
		await page.locator('#tabs .tab').first().click({ button: 'right' })
		await page.getByRole('menuitem', { name: /Move to background/ }).click()
		await expect.poll(() => page.evaluate(() => Reflect.get(window, '__encodingSnapshot'))).not.toBeNull()
		const snapshot = await page.evaluate(() => String(Reflect.get(window, '__encodingSnapshot')))
		expect(snapshot.includes('\x1b[?1006h')).toBe(encoding === 1006)
		expect(snapshot.includes('\x1b[?1016h')).toBe(encoding === 1016)
		expect(snapshot).not.toContain('\x1b[?1049h')
	})
}

test('task sidebar hides and restores mounted state and saved width without terminal effects', async ({ page }) => {
	await page.evaluate(() => {
		localStorage.setItem('helm.leftWidth', '380')
		localStorage.removeItem('helm.sidebarHidden')
	})
	await page.goto('/iframe.html?id=views-terminal-workspace--sidebar-visibility&viewMode=story')
	await expect(page.locator('.term-holder.active .xterm-screen')).toBeVisible()
	const tasks = page.getByRole('complementary', { name: 'Tasks', exact: true })
	const note = page.getByRole('textbox', { name: 'Task sidebar note', exact: true })
	await expect(tasks).toBeVisible()
	await note.fill('Keep task view mounted')
	await note.evaluate(element => Reflect.set(window, '__sidebarOriginalNote', element))
	const initial = await page.evaluate(async () => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing sidebar fixture')
		return {
			sessions: await fixture.helm.sessions.list(),
			spawns: fixture.calls.spawns.length,
			calls: structuredClone(fixture.calls),
		}
	})
	const hide = page.getByRole('button', { name: 'Hide task sidebar', exact: true })
	await expect(hide).toBeVisible()
	await expect(hide).toHaveAttribute('aria-expanded', 'true')
	expect((await tasks.boundingBox())?.width).toBe(380)
	await hide.focus()
	await page.keyboard.press('Enter')
	const show = page.getByRole('button', { name: 'Show task sidebar', exact: true })
	await expect(show).toBeVisible()
	await expect(show).toBeFocused()
	await expect(show).toHaveAttribute('aria-expanded', 'false')
	await expect(page.locator('#left')).toBeHidden()
	await expect(page.locator('#divider')).toBeHidden()
	expect(
		await page.locator('#left input').evaluate(element => Reflect.get(window, '__sidebarOriginalNote') === element),
	).toBe(true)
	expect(await page.locator('#left input').inputValue()).toBe('Keep task view mounted')
	await expect.poll(async () => (await page.locator('#right').boundingBox())?.width).toBe(page.viewportSize()?.width)
	await show.focus()
	await page.keyboard.press('Space')
	await expect(hide).toBeVisible()
	await expect(note).toHaveValue('Keep task view mounted')
	expect((await tasks.boundingBox())?.width).toBe(380)
	const after = await page.evaluate(async () => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing sidebar fixture')
		return {
			sessions: await fixture.helm.sessions.list(),
			spawns: fixture.calls.spawns.length,
			calls: structuredClone(fixture.calls),
		}
	})
	expect(after).toEqual(initial)
	await hide.click()
	await page.reload()
	await expect(show).toBeVisible()
	await expect(page.locator('#left')).toBeHidden()
	await show.click()
	await expect(tasks).toBeVisible()
	expect((await tasks.boundingBox())?.width).toBe(380)
	await page.evaluate(() => localStorage.removeItem('helm.sidebarHidden'))
})

test('task sidebar keeps preferred width through compact fits and isolates control focus and native drag', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1197, height: 807 })
	await page.evaluate(() => {
		localStorage.removeItem('helm.leftWidth')
		localStorage.removeItem('helm.sidebarHidden')
	})
	await page.goto('/iframe.html?id=views-terminal-workspace--sidebar-visibility&viewMode=story')
	await expect(page.locator('.term-holder.active .xterm-screen')).toBeVisible()
	const left = page.locator('#left')
	expect((await left.boundingBox())?.width).toBe(340)
	const hide = page.getByRole('button', { name: 'Hide task sidebar', exact: true })
	const chrome = await hide.evaluate(element => ({
		left: element.getBoundingClientRect().left,
		control: getComputedStyle(element).getPropertyValue('-webkit-app-region'),
		parent: getComputedStyle(element.parentElement as HTMLElement).getPropertyValue('-webkit-app-region'),
		whitespace: getComputedStyle(document.querySelector('.topbar-left-drag-space') as HTMLElement).getPropertyValue(
			'-webkit-app-region',
		),
		ancestorHidden: element.closest('[aria-hidden="true"]') !== null,
	}))
	expect(chrome).toEqual({ left: 84, control: 'no-drag', parent: 'no-drag', whitespace: 'drag', ancestorHidden: false })
	const divider = await page.locator('#divider').boundingBox()
	if (!divider) throw new Error('Missing visible task divider')
	// Existing 9px grab area extends 4px left of the 1px hairline.
	const grab = { x: divider.x - 2, y: divider.y + 40 }
	expect(await page.evaluate(point => document.elementFromPoint(point.x, point.y)?.id, grab)).toBe('divider')
	await page.mouse.move(grab.x, grab.y)
	await page.mouse.down()
	await page.mouse.move(410, divider.y + 40)
	await page.mouse.up()
	await expect.poll(async () => (await left.boundingBox())?.width).toBe(410)
	expect(await page.evaluate(() => localStorage.getItem('helm.leftWidth'))).toBe('410')
	await expect(page.locator('body')).not.toHaveClass(/dragging/)
	const initial = await page.evaluate(() => structuredClone(window.__helmWorkspaceFixture?.calls))
	await page.setViewportSize({ width: 640, height: 520 })
	await expect.poll(async () => (await left.boundingBox())?.width).toBe(384)
	const input = page.locator('.term-holder.active .xterm-helper-textarea')
	await input.focus()
	// Public button activation without pointer focus must not steal newer terminal focus.
	await hide.evaluate(element => (element as HTMLButtonElement).click())
	await expect(input).toBeFocused()
	await expect(left).toBeHidden()
	const show = page.getByRole('button', { name: 'Show task sidebar', exact: true })
	await expect(show).toBeVisible()
	await expect.poll(async () => (await page.locator('#right').boundingBox())?.width).toBe(640)
	await expect
		.poll(async () => {
			const screen = await page.locator('.term-holder.active .xterm-screen').boundingBox()
			const right = await page.locator('#right').boundingBox()
			return !!screen && !!right && screen.width > 500 && screen.x + screen.width <= right.x + right.width
		})
		.toBe(true)
	await show.focus()
	await page.keyboard.press('Enter')
	await expect.poll(async () => (await left.boundingBox())?.width).toBe(384)
	await page.setViewportSize({ width: 1197, height: 807 })
	await expect.poll(async () => (await left.boundingBox())?.width).toBe(410)
	await page.getByRole('textbox', { name: 'Task sidebar note' }).focus()
	await hide.evaluate(element => (element as HTMLButtonElement).click())
	await expect(show).toBeFocused()
	expect(await page.locator('#left').evaluate(element => (element as HTMLElement).inert)).toBe(true)
	expect(await page.evaluate(() => structuredClone(window.__helmWorkspaceFixture?.calls))).toEqual(initial)
	await page.evaluate(() => {
		localStorage.removeItem('helm.leftWidth')
		localStorage.removeItem('helm.sidebarHidden')
	})
})

test('task sidebar works when layout preference reads and writes are unavailable', async ({ page }) => {
	await page.addInitScript(() => {
		const read = Storage.prototype.getItem
		const write = Storage.prototype.setItem
		Storage.prototype.getItem = function (key: string) {
			if (key === 'helm.leftWidth' || key === 'helm.sidebarHidden')
				throw new DOMException('Storage unavailable', 'SecurityError')
			return read.call(this, key)
		}
		Storage.prototype.setItem = function (key: string, value: string) {
			if (key === 'helm.leftWidth' || key === 'helm.sidebarHidden')
				throw new DOMException('Storage unavailable', 'SecurityError')
			return write.call(this, key, value)
		}
	})
	await page.goto('/iframe.html?id=views-terminal-workspace--sidebar-visibility&viewMode=story')
	await expect(page.locator('.term-holder.active .xterm-screen')).toBeVisible()
	const hide = page.getByRole('button', { name: 'Hide task sidebar', exact: true })
	await expect(hide).toBeVisible()
	expect((await page.locator('#left').boundingBox())?.width).toBe(340)
	const initial = await page.evaluate(() => structuredClone(window.__helmWorkspaceFixture?.calls))
	await hide.click()
	await expect(page.locator('#left')).toBeHidden()
	await page.getByRole('button', { name: 'Show task sidebar', exact: true }).click()
	await expect(page.getByRole('textbox', { name: 'Task sidebar note' })).toHaveValue('Retained task draft')
	expect((await page.locator('#left').boundingBox())?.width).toBe(340)
	expect(await page.evaluate(() => structuredClone(window.__helmWorkspaceFixture?.calls))).toEqual(initial)
})

test('terminal shortcut remaps update live and disabled aliases stop writing', async ({ page }) => {
	const input = page.locator('.term-holder.active .xterm-helper-textarea')
	// Native xterm CSS deliberately hides its helper; focus, never click it.
	await input.focus()
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Control+z')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toEqual(['\u001a'])

	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Meta+Backspace')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toEqual(['\u0015'])

	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Meta+Period')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toEqual(['\u0003'])

	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('fixture unavailable')
		const snapshot = structuredClone(fixture.preferenceSnapshot())
		snapshot.revision += 1
		snapshot.shortcuts.deleteLineStart = [{ code: 'KeyK' }]
		snapshot.shortcuts.sendInterrupt = [{ code: 'KeyJ' }]
		fixture.emitPreferences(snapshot)
		fixture.clearWrites()
	})
	await page.evaluate(() => {
		const input = document.querySelector('.term-holder.active .xterm-helper-textarea')
		if (!(input instanceof HTMLElement)) throw new Error('terminal input unavailable')
		input.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, isComposing: true, bubbles: true }),
		)
		input.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, repeat: true, bubbles: true }),
		)
	})
	await page.waitForTimeout(50)
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes)).toEqual([])
	await page.keyboard.press('Meta+k')
	await page.keyboard.press('Meta+j')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toEqual(['\u0015', '\u0003'])

	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('fixture unavailable')
		const snapshot = structuredClone(fixture.preferenceSnapshot())
		snapshot.revision += 1
		snapshot.shortcuts.deleteLineStart = []
		snapshot.shortcuts.sendInterrupt = []
		fixture.emitPreferences(snapshot)
		fixture.clearWrites()
	})
	await page.keyboard.press('Meta+k')
	await page.keyboard.press('Meta+j')
	await page.waitForTimeout(50)
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes)).toEqual([])

	// An older bootstrap/read result cannot restore bindings already disabled by
	// a newer push.
	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('fixture unavailable')
		const stale = structuredClone(fixture.preferenceSnapshot())
		stale.revision -= 1
		stale.shortcuts.deleteLineStart = [{ code: 'Backspace' }]
		fixture.emitPreferences(stale)
		fixture.clearWrites()
	})
	await page.keyboard.press('Meta+Backspace')
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data)))
		.toEqual(['\u007f'])
})

test('Shift+Enter writes LF once while Enter and Option+Enter keep xterm encoding', async ({ page }) => {
	const input = page.locator('.term-holder.active .xterm-helper-textarea')
	await input.focus()
	const writes = () => page.evaluate(() => window.__helmWorkspaceFixture?.calls.writes.map(write => write.data))
	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Shift+Enter')
	await expect.poll(writes).toEqual(['\n'])
	await page.waitForTimeout(50)
	expect(await writes()).toEqual(['\n'])

	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Enter')
	await expect.poll(writes).toEqual(['\r'])

	await page.evaluate(() => window.__helmWorkspaceFixture?.clearWrites())
	await page.keyboard.press('Alt+Enter')
	await expect.poll(writes).toEqual(['\u001b\r'])

	// Enter that commits an IME composition stays with the composition.
	await page.evaluate(() => {
		window.__helmWorkspaceFixture?.clearWrites()
		const input = document.querySelector('.term-holder.active .xterm-helper-textarea')
		if (!(input instanceof HTMLElement)) throw new Error('terminal input unavailable')
		input.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', shiftKey: true, isComposing: true, bubbles: true }),
		)
	})
	await page.waitForTimeout(50)
	expect(await writes()).not.toContain('\n')
})

test('switching terminals never leaves focus inside the holder being hidden', async ({ page }) => {
	const tabs = page.getByRole('tab')
	await expect(tabs).toHaveCount(2)
	await page.locator('.term-holder.active .xterm-helper-textarea').focus()
	await page.evaluate(() => {
		const state = window as typeof window & { __helmHiddenTerminalFocusViolations?: string[] }
		state.__helmHiddenTerminalFocusViolations = []
		const terms = document.querySelector('#terms')
		if (!terms) throw new Error('terminal holders unavailable')
		new MutationObserver(() => {
			const active = document.activeElement
			if (!(active instanceof HTMLElement)) return
			const holder = active.closest('.term-holder')
			if (holder && !holder.classList.contains('active')) {
				state.__helmHiddenTerminalFocusViolations?.push(active.className)
			}
		}).observe(terms, { attributes: true, attributeFilter: ['class'], subtree: true })
	})

	await page.keyboard.press('Meta+2')
	await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					(window as typeof window & { __helmHiddenTerminalFocusViolations?: string[] })
						.__helmHiddenTerminalFocusViolations ?? [],
			),
		)
		.toEqual([])
})

test('closing the open terminal shows an empty action instead of opening another', async ({ page }) => {
	const tabs = page.getByRole('tab')
	await expect(tabs).toHaveCount(2)
	await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
	await tabs.first().locator('.tab-close').click()

	await expect(tabs).toHaveCount(1)
	await expect(tabs).toHaveAttribute('aria-selected', 'false')
	const empty = page.locator('#no-terms')
	await expect(empty).toBeVisible()
	await expect(empty).toContainText('No terminal open')
	await expect(empty).toContainText('Choose a tab')
	const action = empty.getByRole('button', { name: 'New terminal' })
	await expect(action).toBeVisible()
	await expect(action).toBeFocused()

	await action.click()
	await expect(tabs).toHaveCount(2)
	await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
	await expect(empty).toBeHidden()
})

test('a refused durable close keeps the terminal mounted', async ({ page }) => {
	const tabs = page.getByRole('tab')
	await expect(tabs).toHaveCount(2)
	await page.evaluate(() => window.__helmWorkspaceFixture?.refuseNextClose())
	await page.locator('.tab').first().locator('.tab-close').click()

	await expect(page.getByText('Terminal stayed open', { exact: true })).toBeVisible()
	await expect(tabs).toHaveCount(2)
})

test('Command-number terminal selection follows live configurable bindings', async ({ page }) => {
	const tabs = page.getByRole('tab')
	await expect(tabs).toHaveCount(2)
	await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
	await page.evaluate(() => {
		const input = document.querySelector('.term-holder.active .xterm-helper-textarea')
		if (!(input instanceof HTMLElement)) throw new Error('terminal input unavailable')
		input.dispatchEvent(
			new KeyboardEvent('keydown', {
				key: '2',
				code: 'Digit2',
				metaKey: true,
				isComposing: true,
				bubbles: true,
			}),
		)
	})
	await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
	await page.keyboard.press('Meta+2')
	await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
	await page.keyboard.press('Meta+1')
	await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')

	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('fixture unavailable')
		const snapshot = structuredClone(fixture.preferenceSnapshot())
		snapshot.revision += 1
		snapshot.shortcuts.selectTerminal2 = [{ code: 'KeyJ' }]
		fixture.emitPreferences(snapshot)
	})
	await page.keyboard.press('Meta+j')
	await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
	await page.keyboard.press('Meta+1')
	await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
	await page.keyboard.press('Meta+2')
	await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true')
})

test('a synchronized redraw stays covered until xterm paints it through a resize', async ({ page }) => {
	const liveRows = page.locator('.term-holder.active .xterm-screen:not(.term-frame-freeze) .xterm-rows')
	await expect(liveRows).toBeVisible()
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitData('shell', 'stable frame'))
	await expect(liveRows).toContainText('stable frame')

	await page.evaluate(() => {
		const originalRequest = window.requestAnimationFrame.bind(window)
		const originalCancel = window.cancelAnimationFrame.bind(window)
		const held = new Map<number, FrameRequestCallback>()
		let nextId = 1
		window.requestAnimationFrame = callback => {
			const id = nextId++
			held.set(id, callback)
			return id
		}
		window.cancelAnimationFrame = id => {
			held.delete(id)
		}
		window.__helmFlushHeldFrames = () => {
			window.requestAnimationFrame = originalRequest
			window.cancelAnimationFrame = originalCancel
			window.__helmFlushHeldFrames = undefined
			for (const callback of held.values()) originalRequest(callback)
			held.clear()
		}
		window.__helmWorkspaceFixture?.emitData('shell', '\u001b[?2026h\u001b[2J\u001b[Hreplacement frame\u001b[?2026l')
	})

	// Parsing completes on xterm's write queue while its DOM paint remains held.
	// Helm must keep the last complete frame over the live screen until that paint.
	await page.waitForTimeout(100)
	await expect(page.locator('.term-holder.active .term-frame-freeze')).toHaveCount(1)
	await expect(liveRows).toContainText('stable frame')

	// A physical resize before paint must leave xterm's logical grid untouched;
	// the latest fit applies only after the old-grid replacement becomes visible.
	const viewport = page.viewportSize()
	if (!viewport) throw new Error('browser test requires a fixed viewport')
	await page.setViewportSize({ width: viewport.width, height: viewport.height - 120 })
	await page.waitForTimeout(100)
	await page.evaluate(() => window.__helmFlushHeldFrames?.())
	await expect(page.locator('.term-holder.active .term-frame-freeze')).toHaveCount(0)
	await expect(liveRows).toContainText('replacement frame')
})

test('a resize during a synchronized Pi frame does not leave stale status rows', async ({ page }) => {
	const start = '\u001b[?2026h'
	const end = '\u001b[?2026l'
	const columns = 160
	const row = (text: string) => text.padEnd(columns)
	const initial = [
		...Array.from({ length: 28 }, (_, index) => row(`history-${index}`)),
		row('status'),
		row(''),
		row('cwd'),
		row('footer'),
	].join('\r\n')
	const update = (text: string) => `${start}\u001b[3A\r\u001b[2K${row(text)}${end}`
	const updates = `${update('Working...')}${update('Working...')}${update('Ready')}`

	// This viewport fits the exact 32x160 grid used to construct the Pi frames.
	await page.setViewportSize({ width: 1627, height: 627 })
	await page.locator('#bg-toggle').click()
	const liveRows = page.locator('.term-holder.active .xterm-screen:not(.term-frame-freeze) .xterm-rows')
	await expect(liveRows).toBeVisible()
	await expect(liveRows.locator(':scope > div')).toHaveCount(32)
	const initialScreenWidth = await liveRows.evaluate(rows => rows.parentElement?.getBoundingClientRect().width ?? 0)
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), initial)

	const frameFreeze = page.locator('.term-holder.active .term-frame-freeze')
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), start)
	await expect(frameFreeze).toHaveCount(1)
	// Narrow the pane while the old-grid frame is still open. Resizing xterm here
	// wraps each 160-column status row and makes Pi's cursor-up target stale rows.
	await page.setViewportSize({ width: 1580, height: 646 })
	await page.waitForTimeout(100)
	await expect(liveRows.locator(':scope > div')).toHaveCount(32)
	expect(await liveRows.evaluate(rows => rows.parentElement?.getBoundingClientRect().width ?? 0)).toBe(
		initialScreenWidth,
	)
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), updates.slice(start.length))
	await expect(frameFreeze).toHaveCount(0)
	await expect(liveRows.locator(':scope > div')).toHaveCount(33)
	await expect
		.poll(() => liveRows.evaluate(rows => rows.parentElement?.getBoundingClientRect().width ?? 0))
		.toBeLessThan(initialScreenWidth)

	const rows = (await liveRows.locator(':scope > div').allTextContents()).map(value => value.trimEnd())
	expect(rows.some(value => value.includes('Ready'))).toBe(true)
	expect(rows.filter(value => value.includes('Working...'))).toEqual([])
})

test('a Pi full-history redraw preserves a user-scrolled viewport', async ({ page }) => {
	await page.locator('#bg-toggle').click()
	const liveRows = page.locator('.term-holder.active .xterm-screen:not(.term-frame-freeze) .xterm-rows')
	const scrollbar = page.locator('.term-holder.active .term-scrollbar')
	const history = Array.from({ length: 200 }, (_, index) => `history-${String(index).padStart(3, '0')}`)
	const visibleRows = async () =>
		(await liveRows.locator(':scope > div').allTextContents()).map(value => value.trimEnd())

	await page.evaluate(lines => window.__helmWorkspaceFixture?.emitData('shell', lines.join('\r\n')), history)
	await expect(liveRows).toContainText('history-199')
	await expect(scrollbar).toBeVisible()
	const scrollbarBox = await scrollbar.boundingBox()
	if (!scrollbarBox) throw new Error('terminal scrollbar must be measurable')
	await scrollbar.click({ position: { x: 6, y: Math.floor(scrollbarBox.height * 0.45) } })
	await expect
		.poll(async () => {
			const rows = await visibleRows()
			return rows[0] ?? ''
		})
		.not.toBe('')
	const rowsBefore = await visibleRows()
	expect(rowsBefore[0]).toMatch(/^history-\d{3}$/)
	expect(rowsBefore.at(-1)).toMatch(/^history-\d{3}$/)

	await page.evaluate(() => window.__helmWorkspaceFixture?.emitData('shell', '\r\nhistory-200'))
	await expect.poll(visibleRows).toEqual(rowsBefore)

	const redraw = `\u001b[?2026h\u001b[2J\u001b[H\u001b[3J${[...history, 'history-200', 'history-201'].join('\r\n')}\u001b[?2026l`
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), redraw)
	await expect(page.locator('.term-holder.active .term-frame-freeze')).toHaveCount(0)
	await expect.poll(visibleRows).toEqual(rowsBefore)

	await scrollbar.click({ position: { x: 6, y: Math.max(0, scrollbarBox.height - 2) } })
	await expect.poll(async () => (await visibleRows()).at(-1)?.trimEnd()).toBe('history-201')
	const tailRedraw = `\u001b[?2026h\u001b[2J\u001b[H\u001b[3J${[...history, 'history-200', 'history-201', 'history-202'].join('\r\n')}\u001b[?2026l`
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), tailRedraw)
	await expect(page.locator('.term-holder.active .term-frame-freeze')).toHaveCount(0)
	await expect.poll(async () => (await visibleRows()).at(-1)?.trimEnd()).toBe('history-202')
})

test('Open keeps a Background terminal parked while Restore moves it into the strip', async ({ page }) => {
	const open = page.getByRole('button', { name: /Open tests and keep in background/i })
	await open.click()
	await expect(page.locator('.term-holder.active')).toBeVisible()
	await expect
		.poll(() => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false))
		.toBe(true)
	// Opening focuses the live holder and closes the transient dialog; reopening proves ownership stayed Background.
	await page.locator('#bg-toggle').click()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('tests')).toBeVisible()
	await expect(page.locator('#bg-toggle')).toContainText('2')
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.length ?? -1)).toBe(0)

	await page.getByRole('button', { name: /Move tests to tabs and open/i }).click()
	await expect(page.getByRole('tab', { name: /tests/i })).toBeVisible()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('tests')).toHaveCount(0)
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.at(-1)?.type)).toBe('move')
})

test('collapse and restore-all use production group controls without duplicate ids', async ({ page }) => {
	await page.getByRole('button', { name: 'Review 2' }).click()
	await expect(page.locator('.bg-group-members[hidden] .bg-row')).toHaveCount(2)
	await page.getByRole('button', { name: 'Review 2' }).click()
	await page.getByRole('button', { name: 'Restore Review group to tabs' }).click()
	await expect(page.getByRole('tab', { name: /tests/i })).toBeVisible()
	await expect(page.getByRole('tab', { name: /release logs/i })).toBeVisible()
	const duplicateIds = await page.locator('[id]').evaluateAll(nodes => {
		const ids = nodes.map(node => node.id)
		return ids.filter((id, index) => ids.indexOf(id) !== index)
	})
	expect(duplicateIds).toEqual([])
})

test('a terminal drag projects into trailing strip whitespace then Escape cancels without persistence', async ({
	page,
}) => {
	const source = page.getByRole('button', { name: /Open release logs and keep in background/i })
	const target = page.locator('#tab-strip-region')
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + 8, sourceBox.y + 8)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width - 4, targetBox.y + 18, { steps: 4 })
	await expect(target).toHaveClass(/background-restore-ready/)
	await expect(target).toHaveClass(/background-restore-over/)
	await expect(page.locator('body')).toHaveClass(/tab-dragging/)
	await expect(page.locator('.background-tab-drag-preview')).toHaveCount(1)
	await page.keyboard.press('Escape')
	await expect(target).not.toHaveClass(/background-restore-ready/)
	await expect(target).not.toHaveClass(/background-restore-over/)
	await expect(page.locator('body')).not.toHaveClass(/tab-dragging/)
	await expect(page.locator('.background-tab-drag-preview')).toHaveCount(0)
	await expect(page.locator('#topbar-drag-space')).not.toHaveClass(/popover-catcher/)
	await page.locator('#bg-toggle').click()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('release logs')).toBeVisible()
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.length ?? -1)).toBe(0)
})

test('a whole Background group drag reaches trailing strip whitespace and Escape removes production drag chrome', async ({
	page,
}) => {
	const header = page.getByRole('button', { name: 'Review 2' })
	const target = page.locator('#tab-strip-region')
	const sourceBox = await header.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + 8, sourceBox.y + 8)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width - 4, targetBox.y + 18, { steps: 4 })
	await expect(target).toHaveClass(/background-restore-ready/)
	await expect(target).toHaveClass(/background-restore-over/)
	await expect(page.locator('body')).toHaveClass(/group-dragging/)
	await expect(page.locator('.tab-group-drag-preview')).toHaveCount(1)
	await page.keyboard.press('Escape')
	await expect(target).not.toHaveClass(/background-restore-ready/)
	await expect(target).not.toHaveClass(/background-restore-over/)
	await expect(page.locator('body')).not.toHaveClass(/group-dragging/)
	await expect(page.locator('.tab-group-drag-preview')).toHaveCount(0)
	await expect(page.locator('#topbar-drag-space')).not.toHaveClass(/popover-catcher/)
	await page.locator('#bg-toggle').click()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('release logs')).toBeVisible()
})

test('a rejected drag retains concurrently created runtime inventory', async ({ page }) => {
	await page.evaluate(() => window.__helmWorkspaceFixture?.deferNextPlacement())
	const source = page.getByRole('button', { name: /Open release logs and keep in background/i })
	const target = page.locator('#tab-strip-region')
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + 8, sourceBox.y + 8)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width - 4, targetBox.y + 18, { steps: 4 })
	await page.mouse.up()
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.length ?? 0))
		.toBeGreaterThan(0)
	await page.getByRole('button', { name: 'New terminal' }).click()
	await page.evaluate(() => window.__helmWorkspaceFixture?.rejectDeferredPlacement())
	await expect(page.getByRole('tab', { name: 'zsh' })).toBeVisible()
	await page.locator('#bg-toggle').click()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('release logs')).toBeVisible()
})

test('a parked exit remains a visible exited row and foreground focus remains usable', async ({ page }) => {
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitExit('logs', 0))
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('Exited (0)')).toBeVisible()
	await page.getByRole('button', { name: /Open release logs and keep in background/i }).click()
	await expect(page.locator('.term-holder.active')).toBeVisible()
	await expect
		.poll(() => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false))
		.toBe(true)
	await expect(page.locator('#tab-strip-region.background-restore-ready')).toHaveCount(0)
})

test('strip drag keeps predicting after leaving and re-entering the strip', async ({ page }) => {
	const source = page.getByRole('tab', { name: /active shell/i })
	const target = page.getByRole('tab', { name: /compile/i })
	const terminal = page.locator('#right')
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	const terminalBox = await terminal.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	expect(terminalBox).not.toBeNull()
	if (!sourceBox || !targetBox || !terminalBox) return
	await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
	await page.mouse.down()
	await page.mouse.move(terminalBox.x + terminalBox.width / 2, terminalBox.y + 80, { steps: 3 })
	await expect(page.locator('body')).toHaveClass(/tab-dragging/)
	await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 3 })
	await expect(page.locator('.tab-group-section[data-group-id="group-000000a1"] [role="tab"]')).toHaveCount(2)
	await page.keyboard.press('Escape')
})

test('an accepted collapsed-group drop settles into its visible committed group header', async ({ page }) => {
	await page.evaluate(() => {
		const animate = HTMLElement.prototype.animate
		window.__helmTabDragSettles = []
		HTMLElement.prototype.animate = function (keyframes, options) {
			const duration = typeof options === 'number' ? options : Number(options?.duration ?? 0)
			const frames = Array.isArray(keyframes) ? keyframes : []
			if (this.classList.contains('tab-drag-preview') && duration === 180) {
				const target = document.querySelector<HTMLElement>(
					'.tab-group-header[data-group-id="group-000000a1"][data-surface="strip"]',
				)
				const rect = target?.getBoundingClientRect()
				window.__helmTabDragSettles?.push({
					duration,
					from: String(frames[0]?.transform ?? ''),
					to: String(frames.at(-1)?.transform ?? ''),
					targetConnected: target?.isConnected === true,
					targetLeft: rect?.left ?? 0,
					targetTop: rect?.top ?? 0,
					targetWidth: rect?.width ?? 0,
					targetHeight: rect?.height ?? 0,
				})
			}
			return animate.call(this, keyframes, options)
		}
	})
	const target = page.locator('.tab-group-header[data-group-id="group-000000a1"]')
	await target.click()
	await expect(page.locator('.tab-group-section[data-group-id="group-000000a1"]')).toHaveClass(/collapsed/)
	await page.evaluate(() => window.__helmWorkspaceFixture?.deferNextPlacement())
	const source = page.getByRole('tab', { name: /active shell/i })
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 4 })
	await page.mouse.up()
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.at(-1)?.type))
		.toBe('set-membership')
	await expect(page.locator('.tab-drag-preview')).toHaveCount(1)
	await expect(page.locator('.drag-placeholder')).toHaveCount(1)
	await page.evaluate(() => window.__helmWorkspaceFixture?.resolveDeferredPlacement())
	await expect
		.poll(() =>
			page.evaluate(() => {
				const settle = window.__helmTabDragSettles?.find(candidate => candidate.duration === 180)
				if (!settle) return false
				const destination = /translate3d\(([-\d.]+)px, ([-\d.]+)px, 0\)/.exec(settle.to)
				return (
					settle.targetConnected &&
					settle.targetWidth > 0 &&
					settle.targetHeight > 0 &&
					settle.from !== settle.to &&
					destination !== null &&
					Math.abs(Number(destination[1]) - settle.targetLeft) < 1 &&
					Math.abs(Number(destination[2]) - settle.targetTop) < 1
				)
			}),
		)
		.toBe(true)
	await expect(page.locator('.tab-drag-preview, .drag-placeholder')).toHaveCount(0)
	await expect(page.locator('.tab-group-section[data-group-id="group-000000a1"] [role="tab"]')).toHaveCount(2)
})

test('a rejected group drop holds the clone through authorization then settles back without membership', async ({
	page,
}) => {
	await page.evaluate(() => {
		const animate = HTMLElement.prototype.animate
		window.__helmTabDragSettles = []
		HTMLElement.prototype.animate = function (keyframes, options) {
			const duration = typeof options === 'number' ? options : Number(options?.duration ?? 0)
			const frames = Array.isArray(keyframes) ? keyframes : []
			if (this.classList.contains('tab-drag-preview') && duration === 180) {
				const target = document.querySelector<HTMLElement>('[role="tab"][aria-label="active shell"]')
				const rect = target?.getBoundingClientRect()
				window.__helmTabDragSettles?.push({
					duration,
					from: String(frames[0]?.transform ?? ''),
					to: String(frames.at(-1)?.transform ?? ''),
					targetConnected: target?.isConnected === true,
					targetLeft: rect?.left ?? 0,
					targetTop: rect?.top ?? 0,
					targetWidth: rect?.width ?? 0,
					targetHeight: rect?.height ?? 0,
				})
			}
			return animate.call(this, keyframes, options)
		}
	})
	await page.evaluate(() => window.__helmWorkspaceFixture?.deferNextPlacement())
	const source = page.getByRole('tab', { name: /active shell/i })
	const target = page.getByRole('tab', { name: /compile/i })
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 4 })
	await page.mouse.up()
	await expect(page.locator('.tab-drag-preview')).toHaveCount(1)
	await expect(page.locator('.drag-placeholder')).toHaveCount(1)
	await page.evaluate(() => window.__helmWorkspaceFixture?.rejectDeferredPlacement())
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					window.__helmTabDragSettles?.some(
						settle => settle.duration === 180 && settle.targetConnected && settle.from !== settle.to,
					) ?? false,
			),
		)
		.toBe(true)
	await expect(page.locator('.tab-drag-preview, .drag-placeholder')).toHaveCount(0)
	await expect(page.locator('.tab-group-section[data-group-id="group-000000a1"] [role="tab"]')).toHaveCount(1)
})

test('strip drag joins a group through one atomic membership commit', async ({ page }) => {
	const source = page.getByRole('tab', { name: /active shell/i })
	const target = page.getByRole('tab', { name: /compile/i })
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 4 })
	await page.mouse.up()
	await expect
		.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.at(-1)?.type))
		.toBe('set-membership')
	await expect(page.locator('.tab-group-section[data-group-id="group-000000a1"] [role="tab"]')).toHaveCount(2)
})

test('structured Pi state drives precise tab and Background tooltips without visible status text', async ({ page }) => {
	const compile = page.getByRole('tab', { name: /compile/i })
	await page.evaluate(
		frame => window.__helmWorkspaceFixture?.emitData('compile', frame),
		piStatusFrame({ seq: 1, state: 'working', phase: { kind: 'tool', name: 'bash', count: 1 } }),
	)
	await expect(compile).toHaveAttribute('aria-label', 'compile — Pi is using bash')
	await expect(compile.locator('.tab-running')).toHaveAttribute('title', 'Pi is using bash')
	await expect(compile.locator('.tab-running')).toHaveAttribute('data-variant', 'progress')

	await page.evaluate(
		frame => window.__helmWorkspaceFixture?.emitData('compile', frame),
		piStatusFrame({ seq: 2, state: 'blocked', phase: { kind: 'waiting', reason: 'question' } }),
	)
	await expect(compile).toHaveAttribute('aria-label', 'compile — Pi is waiting for an answer')
	await expect(compile.locator('.tab-running')).toHaveAttribute('data-variant', 'waiting')
	await page.locator('.tab-group-toggle[title="Collapse Build"]').click()
	const collapsedBuild = page.getByRole('button', { name: 'Expand Build — Pi is waiting for an answer' })
	await expect(collapsedBuild.locator('.tab-group-activity')).toHaveAttribute('title', 'Pi is waiting for an answer')
	await expect(collapsedBuild.locator('.tab-group-activity')).toHaveAttribute('data-variant', 'waiting')
	await collapsedBuild.click()
	await page.locator('#bg-toggle').click()

	await page.evaluate(
		frame => window.__helmWorkspaceFixture?.emitData('tests', frame),
		piStatusFrame({ seq: 3, state: 'working', phase: { kind: 'thinking' } }),
	)
	const background = page.getByRole('button', { name: /Open tests and keep in background.*Pi is thinking/i })
	await expect(background.locator('.bg-activity')).toHaveAttribute('title', 'Pi is thinking')
	await page.locator('.bg-group-header-row .tab-group-toggle[title="Collapse Review"]').click()
	const collapsedReview = page.getByRole('button', { name: 'Expand Review — Pi is thinking' })
	await expect(collapsedReview.locator('.tab-group-activity')).toHaveAttribute('data-variant', 'progress')

	await page.evaluate(
		frame => window.__helmWorkspaceFixture?.emitData('compile', frame),
		piStatusFrame({ seq: 4, state: 'idle' }),
	)
	await expect(compile).toHaveAttribute('aria-label', 'compile — Pi is idle')
	await expect(compile.locator('.tab-running')).toHaveAttribute('title', 'Run finished — open tab to clear')
	await expect(compile.locator('.tab-running')).toHaveAttribute('data-variant', 'attention')
	await compile.click()
	await expect(compile.locator('.tab-running')).toBeHidden()
})

test('Shell-menu terminal cycling wraps foreground tabs and excludes Background terminals', async ({ page }) => {
	await expect(page.getByRole('tab', { name: /active shell/i })).toHaveAttribute('aria-selected', 'true')
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitTabPrevious())
	await expect(page.getByRole('tab', { name: /compile/i })).toHaveAttribute('aria-selected', 'true')
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitTabNext())
	await expect(page.getByRole('tab', { name: /active shell/i })).toHaveAttribute('aria-selected', 'true')
	await page.evaluate(() => window.__helmWorkspaceFixture?.emitTabNext())
	await expect(page.getByRole('tab', { name: /compile/i })).toHaveAttribute('aria-selected', 'true')
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('tests')).toBeVisible()
})

test('context-menu Escape restores focus to its production tab trigger', async ({ page }) => {
	const trigger = page.getByRole('tab', { name: /active shell/i })
	await trigger.click({ button: 'right' })
	await expect(page.getByRole('menu')).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(trigger).toBeFocused()
})

test('strip group drag to Background persists ownership and leaves no native drag chrome', async ({ page }) => {
	const source = page.getByRole('button', { name: 'Build' })
	const target = page.locator('#bg-toggle')
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 4 })
	await expect(target).toHaveClass(/drag-over/)
	await page.mouse.up()
	await expect.poll(() => page.evaluate(() => window.__helmWorkspaceFixture?.calls.placement.at(-1)?.type)).toBe('move')
	await expect(page.locator('body')).not.toHaveClass(/tab-dragging/)
	await expect(page.locator('.tab-drag-preview')).toHaveCount(0)
	await expect(page.locator('#topbar-drag-space')).not.toHaveClass(/popover-catcher/)
	await page.locator('#bg-toggle').click()
	await expect(page.getByRole('dialog', { name: 'Background terminals' }).getByText('compile')).toBeVisible()
})

test('disposing during a live drag synchronously removes previews and leaves queued frames inert', async ({ page }) => {
	const pageErrors: string[] = []
	page.on('pageerror', error => pageErrors.push(error.message))
	const source = page.getByRole('button', { name: /Open release logs and keep in background/i })
	const target = page.locator('#tab-strip-region')
	const sourceBox = await source.boundingBox()
	const targetBox = await target.boundingBox()
	expect(sourceBox).not.toBeNull()
	expect(targetBox).not.toBeNull()
	if (!sourceBox || !targetBox) return
	await page.mouse.move(sourceBox.x + 8, sourceBox.y + 8)
	await page.mouse.down()
	await page.mouse.move(targetBox.x + targetBox.width - 4, targetBox.y + 18, { steps: 4 })
	await expect(page.locator('.background-tab-drag-preview')).toHaveCount(1)
	await page.evaluate(() => window.__helmWorkspaceFixture?.dispose())
	await expect(page.locator('.background-tab-drag-preview, .tab-drag-preview, .tab-group-drag-preview')).toHaveCount(0)
	await expect(page.locator('body')).not.toHaveClass(/tab-dragging|group-dragging/)
	await expect(page.locator('#topbar-drag-space')).not.toHaveClass(/popover-catcher/)
	await page.waitForTimeout(250)
	expect(pageErrors).toEqual([])
})
