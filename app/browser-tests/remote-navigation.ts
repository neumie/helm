import type { Page } from '@playwright/test'

export async function openRemoteDestination(
	page: Page,
	destination: 'Sessions' | 'Signals' | 'Topics' | 'Usage',
): Promise<void> {
	await page.locator('.remote-navigation-trigger:visible').click()
	const navigation = page.getByRole('dialog', { name: 'Navigation' })
	// Signals carries its waiting count in its name (`Signals, 3 signals need you`).
	await navigation
		.getByRole('navigation', { name: 'Remote sections' })
		.getByRole('button', { name: new RegExp(`^${destination}(,|$)`) })
		.click()
}
