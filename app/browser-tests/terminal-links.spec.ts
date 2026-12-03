import { type Page, expect, test } from '@playwright/test'
import type { TerminalWorkspaceFixture } from '../src/renderer/terminal-workspace-fixtures'

declare global {
	interface Window {
		__helmWorkspaceFixture?: TerminalWorkspaceFixture
		__helmExternalOpens?: string[]
	}
}

const story = '/iframe.html?id=views-terminal-workspace--browser-harness&viewMode=story'
// The kind of link Jakub was sent: plain http on a Tailscale MagicDNS host with a port.
const TAILNET = 'http://neubook.tail850d85.ts.net:43239/?path=/story/navrhy-p6-udrzba-1-projit--tok-udrzby'
const GITHUB = 'https://github.com/neumie/helm/pull/1'

/** OSC 8 hyperlink, the way Claude Code prints its links: the URL hides behind its label. */
const osc8 = (url: string, label: string) => `\x1b]8;;${url}\x1b\\${label}\x1b]8;;\x1b\\`

let dialogs: string[]

test.beforeEach(async ({ page }) => {
	dialogs = []
	// xterm's own OSC 8 handler asks confirm("…could potentially be dangerous"). Record and refuse
	// any dialog: none may appear.
	page.on('dialog', dialog => {
		dialogs.push(dialog.message())
		void dialog.dismiss()
	})
	await page.goto(story)
	await expect(page.getByRole('button', { name: 'Background terminals' })).toBeVisible()
	await page.locator('#bg-toggle').click()
	await page.evaluate(() => {
		const fixture = window.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing terminal fixture')
		window.__helmExternalOpens = []
		fixture.helm.external.open = async url => {
			window.__helmExternalOpens?.push(url)
			return true
		}
	})
})

/** Writes `line` on the first row of a cleared screen and returns that row's centre-left point. */
async function showOnFirstRow(page: Page, line: string): Promise<{ x: number; y: number }> {
	await page.evaluate(data => window.__helmWorkspaceFixture?.emitData('shell', data), `\x1b[2J\x1b[H${line}`)
	const rows = page.locator('.term-holder.active .xterm-rows > div')
	await expect(rows.first()).not.toHaveText('')
	const box = await rows.first().boundingBox()
	if (!box) throw new Error('Missing first terminal row')
	return { x: box.x + 24, y: box.y + box.height / 2 }
}

async function hoverLink(page: Page, point: { x: number; y: number }) {
	await page.mouse.move(point.x - 4, point.y)
	await page.mouse.move(point.x, point.y)
	// xterm marks a hovered link with a pointer cursor once its provider answers.
	await expect(page.locator('.term-holder.active .xterm-screen')).toHaveClass(/xterm-cursor-pointer/)
}

const opens = (page: Page) => page.evaluate(() => window.__helmExternalOpens ?? [])

test('an OSC 8 link opens in the browser on Command-click, with no warning dialog', async ({ page }) => {
	const point = await showOnFirstRow(page, osc8(TAILNET, 'Storybook admin'))
	await hoverLink(page, point)

	// A plain click stays inert (terminal clicks select and focus) and never asks anything.
	await page.mouse.click(point.x, point.y)
	await page.waitForTimeout(150)
	expect(await opens(page)).toEqual([])

	await page.keyboard.down('Meta')
	await page.mouse.click(point.x, point.y)
	await page.keyboard.up('Meta')
	await expect.poll(() => opens(page)).toEqual([TAILNET])
	expect(dialogs).toEqual([])
})

test('a plain-text URL still opens on Command-click', async ({ page }) => {
	const point = await showOnFirstRow(page, `${GITHUB} `)
	await hoverLink(page, point)
	await page.keyboard.down('Meta')
	await page.mouse.click(point.x, point.y)
	await page.keyboard.up('Meta')
	await expect.poll(() => opens(page)).toEqual([GITHUB])
	expect(dialogs).toEqual([])
})

test('an OSC 8 link to a non-http scheme is not a link at all', async ({ page }) => {
	const point = await showOnFirstRow(page, osc8('javascript:alert(1)', 'click me please'))
	await page.mouse.move(point.x - 4, point.y)
	await page.mouse.move(point.x, point.y)
	await page.waitForTimeout(150)
	await expect(page.locator('.term-holder.active .xterm-screen')).not.toHaveClass(/xterm-cursor-pointer/)
	await page.keyboard.down('Meta')
	await page.mouse.click(point.x, point.y)
	await page.keyboard.up('Meta')
	await page.waitForTimeout(150)
	expect(await opens(page)).toEqual([])
	expect(dialogs).toEqual([])
})
