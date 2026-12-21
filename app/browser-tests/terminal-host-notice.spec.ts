// The terminal host notice (design §3.14, §9 ruling 148) on the production terminal workspace: one banner row at
// the top of the pane, a refused new terminal leaves no tab, restored tabs wait dimmed and reconnect by themselves.
import { type Page, expect, test } from '@playwright/test'
import type { TerminalWorkspaceFixture } from '../src/renderer/terminal-workspace-fixtures'
import type { TerminalHostStatus } from '../src/shared'

declare global {
	interface Window {
		__helmWorkspaceFixture?: TerminalWorkspaceFixture
	}
}

const story = (name: string) => `/iframe.html?id=views-terminal-host-notice--${name}&viewMode=story`

const HEALTHY: TerminalHostStatus = {
	routing: 'host',
	health: 'ok',
	legacyReason: null,
	detail: null,
	fda: 'granted',
	build: 'fixture',
	checkedAt: '2026-12-21T09:05:00.000Z',
}

async function open(page: Page, name: string) {
	await page.setViewportSize({ width: 1200, height: 760 })
	await page.goto(story(name))
	await expect(page.locator('#tabs .tab').first()).toBeVisible()
}

const notice = (page: Page) => page.locator('#terminal-host-notice')
const spawns = (page: Page) => page.evaluate(() => structuredClone(window.__helmWorkspaceFixture?.calls.spawns ?? []))
const tabCount = (page: Page) => page.locator('#tabs .tab').count()

test('not running: one warning row above the terminals; + opens nothing; it stays across tabs and leaves with the host', async ({
	page,
}) => {
	await open(page, 'not-running')
	const row = notice(page)
	await expect(row).toBeVisible()
	await expect(row.getByText('Terminal host is not running')).toBeVisible()
	await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible()
	// A row of its own: the terminals start below it, nothing is covered.
	const rowBox = await row.boundingBox()
	const termsBox = await page.locator('#terms').boundingBox()
	if (!rowBox || !termsBox) throw new Error('Missing layout')
	expect(termsBox.y).toBeGreaterThanOrEqual(rowBox.y + rowBox.height)

	const before = await tabCount(page)
	await page.locator('#new-tab').click()
	await expect.poll(async () => (await spawns(page)).filter(spawn => spawn.refused).length).toBe(1)
	expect(await tabCount(page)).toBe(before)
	await expect(page.locator('#no-terms')).toBeHidden()

	// Switching tabs keeps the row.
	await page.locator('#tabs .tab').nth(1).click()
	await expect(row).toBeVisible()

	// Main publishes a healthy host: the row goes away and + opens a terminal again.
	await page.evaluate(status => window.__helmWorkspaceFixture?.setTerminalHostStatus?.(status), HEALTHY)
	await expect(row).toBeHidden()
	await page.locator('#new-tab').click()
	await expect.poll(() => tabCount(page)).toBe(before + 1)
})

test('Retry asks main once and the row leaves when the host answers', async ({ page }) => {
	await open(page, 'not-running')
	await page.evaluate(status => window.__helmWorkspaceFixture?.setTerminalHostRetryAnswer?.(status), HEALTHY)
	const retry = notice(page).getByRole('button', { name: 'Retry' })
	await retry.click()
	await expect(notice(page).getByRole('button', { name: /Retrying/ })).toBeVisible()
	await expect(notice(page)).toBeHidden()
	// Focus left with the row and went back to the terminal, not to the body.
	await expect(page.locator('.term-holder.active .xterm-helper-textarea')).toBeFocused()
})

test('no disk access: the row names the way to grant it', async ({ page }) => {
	await open(page, 'no-disk-access')
	await expect(notice(page).getByText('Terminal host has no Full Disk Access')).toBeVisible()
	await expect(notice(page).getByText(/System Settings → Privacy & Security → Full Disk Access/)).toBeVisible()
	await expect(notice(page).getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('after a reboot: one row for every restored tab, last screens dimmed, each reconnects with its own session', async ({
	page,
}) => {
	await open(page, 'after-reboot')
	const row = notice(page)
	await expect(row.getByText('Waiting for the terminal host')).toBeVisible()
	await expect(row).toHaveCount(1)
	const waiting = page.locator('.term-holder[data-host-waiting]')
	await expect(waiting).toHaveCount(4)
	await expect(page.locator('.term-holder.active .xterm-rows')).toContainText('nothing to commit, working tree clean')
	expect(
		await page.locator('.term-holder.active .term-mount').evaluate(element => getComputedStyle(element).opacity),
	).toBe('0.55')

	await page.evaluate(status => window.__helmWorkspaceFixture?.setTerminalHostStatus?.(status), HEALTHY)
	await expect(waiting).toHaveCount(0)
	await expect(row).toBeHidden()
	const attached = (await spawns(page)).filter(spawn => !spawn.refused).map(spawn => spawn.sessionId)
	expect(attached.sort()).toEqual(['compile', 'logs', 'shell', 'tests'])
	expect(
		await page.locator('.term-holder.active .term-mount').evaluate(element => getComputedStyle(element).opacity),
	).toBe('1')
})

test('not installed: a quiet info row; Dismiss hides it for good', async ({ page }) => {
	await open(page, 'not-installed')
	const row = notice(page)
	await expect(row.getByText('Terminals have no Full Disk Access of their own')).toBeVisible()
	await expect(row.locator('.banner-info')).toBeVisible()
	// Restored tabs attach the old way: nothing waits, nothing is dimmed.
	await expect(page.locator('.term-holder[data-host-waiting]')).toHaveCount(0)
	await row.getByRole('button', { name: 'Dismiss' }).click()
	await expect(row).toBeHidden()
	// Remembered for the next launch (the stored preference the workspace reads at mount).
	expect(await page.evaluate(() => localStorage.getItem('helm.terminalHost.hintDismissed'))).toBe('1')
	await page.evaluate(() => localStorage.removeItem('helm.terminalHost.hintDismissed'))
})
