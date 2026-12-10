// Helm Remote's bottom tab bar (D32 B, §9 ruling 131) over the in-memory Signals and Topics hosts.
import { expect, test } from '@playwright/test'

const PHONE = { width: 414, height: 896 }
const story = (id: string) => `/iframe.html?id=views-helm-remote-tab-bar--${id}&viewMode=story`

for (const variant of ['topics', 'high-contrast']) {
	test(`${variant}: switches destinations, badges Signals and Topics, hides in a conversation`, async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story(variant))
		const bar = page.getByRole('navigation', { name: 'Remote sections' })
		await expect(bar.getByRole('button')).toHaveText([/^Topics/, /^Signals/, /^Sessions/, /^Usage/])
		// Topics is first and where Remote opens (Jakub 2026-12-09); Signals carries its own badge.
		await expect(bar.getByRole('button', { name: /^Topics, \d+ topics? (is|are) your move/ })).toHaveAttribute(
			'aria-current',
			'page',
		)
		await expect(bar.getByRole('button', { name: /^Signals, \d+ signals? needs? you/ })).toBeVisible()
		for (const tab of await bar.getByRole('button').all()) {
			const box = await tab.boundingBox()
			expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
		}
		await page.screenshot({ path: test.info().outputPath(`${variant}-topics.png`) })
		await bar.getByRole('button', { name: /^Topics/ }).click()
		await expect(page.getByRole('region', { name: 'Topics' }).getByRole('heading', { name: 'Topics' })).toBeVisible()
		await bar.getByRole('button', { name: 'Sessions' }).click()
		await expect(bar.getByRole('button', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page')
		await page.screenshot({ path: test.info().outputPath(`${variant}-sessions.png`) })
		await page.locator('[data-session-key]').first().click()
		await expect(bar).toBeHidden()
	})
}

test('wide: the bar sits under the session list and hides once a conversation opens', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 844 })
	await page.goto(story('sessions'))
	const bar = page.getByRole('navigation', { name: 'Remote sections' })
	await expect(bar).toBeVisible()
	await page.locator('[data-session-key]').first().click()
	await expect(bar).toBeHidden()
})

test('the bar is a floating capsule in its own row that never covers content', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto('/iframe.html?id=views-helm-remote-topics--tiles&viewMode=story')
	await expect(page.getByRole('region', { name: 'Topics' })).toBeVisible()
	const bar = page.getByRole('navigation', { name: 'Remote sections' })
	await expect(bar).toBeVisible()
	const capsule = await bar.locator('.remote-tab-bar-items').boundingBox()
	const barBox = await bar.boundingBox()
	const topics = await page.getByRole('region', { name: 'Topics' }).boundingBox()
	// Its own grid row: the Topics view ends where the bar begins, and the capsule is inset from the edges.
	expect(barBox && topics && topics.y + topics.height <= barBox.y + 1).toBe(true)
	expect(capsule && barBox && capsule.x > barBox.x && capsule.x + capsule.width < barBox.x + barBox.width).toBe(true)
	expect(capsule && barBox && capsule.y + capsule.height <= barBox.y + barBox.height).toBe(true)
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})
