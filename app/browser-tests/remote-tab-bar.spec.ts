// D32 proposal (Proposals / D32 Remote tab bar): the bottom tab bar over the in-memory Signals and Topics
// hosts. Fixture proof of the proposal only: production mounts no tab bar until a variant is picked.
import { expect, test } from '@playwright/test'

const PHONE = { width: 414, height: 896 }
const story = (id: string) => `/iframe.html?id=proposals-d32-remote-tab-bar--${id}&viewMode=story`

for (const variant of ['bar', 'capsule', 'text']) {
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

test('production Remote has no tab bar', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto('/iframe.html?id=views-helm-remote-topics--tiles&viewMode=story')
	await expect(page.getByRole('region', { name: 'Topics' })).toBeVisible()
	await expect(page.locator('.remote-tab-bar')).toHaveCount(0)
})
