// Signals in Helm Remote over the in-memory fixture host (signals-fixture.ts): the production
// RemoteWorkspace, its transport-facing controller and the pushed page with its desktop split (§9
// ruling 126). Fixture proof, not a daemon, an agent terminal or a physical phone.
import { type Locator, type Page, expect, test } from '@playwright/test'
import { openRemoteDestination } from './remote-navigation.js'

const PHONE = { width: 390, height: 844 }
const NARROW = { width: 320, height: 640 }
const DESKTOP = { width: 1280, height: 844 }
/** Needs you in the fixture: every open thread owned by Jakub except the agent answer. */
const NEEDS_YOU = 10
/** The design ask's last quick answer, near the 80-unit limit. */
const LONG_CHOICE = 'Ani jedna zatím: nech Signals jen na Macu a vrať se k tomu, až bude víc otázek'

const story = (id: string) => `/iframe.html?id=views-helm-remote-signals--${id}&viewMode=story`

async function writes(page: Page) {
	return page.evaluate(() => window.__remoteSignalsFixture?.writes.map(write => ({ ...write })) ?? [])
}

/** Entrances scale and move: measure once they have finished. */
async function settled(locator: Locator) {
	await locator.evaluate(node =>
		Promise.all(
			[node, ...node.querySelectorAll('*'), node.closest('.remote-signals')]
				.flatMap(element => element?.getAnimations() ?? [])
				.map(animation => animation.finished),
		),
	)
}

/** Rewrites `env(safe-area-inset-*)` in every same-origin rule, as the measured iPhone reports it. */
async function safeArea(page: Page, top: number, bottom: number) {
	await page.evaluate(
		({ top, bottom }) => {
			const rewrite = (rules: CSSRuleList) => {
				for (const rule of rules) {
					if (rule instanceof CSSStyleRule)
						rule.style.cssText = rule.style.cssText
							.replace(/env\(safe-area-inset-top(?:,\s*0px)?\)/g, `${top}px`)
							.replace(/env\(safe-area-inset-bottom(?:,\s*0px)?\)/g, `${bottom}px`)
					if (rule instanceof CSSGroupingRule) rewrite(rule.cssRules)
				}
			}
			for (const sheet of document.styleSheets) {
				try {
					rewrite(sheet.cssRules)
				} catch (error) {
					if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error
				}
			}
		},
		{ top, bottom },
	)
}

async function noHorizontalScroll(page: Page) {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
	expect(overflow).toBeLessThanOrEqual(0)
}

test('the drawer lists Signals, Sessions and Usage with the waiting count on both controls', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('sessions-with-count'))
	const trigger = page.getByRole('button', { name: `Open navigation, ${NEEDS_YOU} signals need you` })
	await expect(trigger).toBeVisible()
	await expect(trigger.locator('.remote-navigation-count')).toHaveText(String(NEEDS_YOU))
	await trigger.click()
	const items = page.getByRole('dialog', { name: 'Navigation' }).getByRole('navigation', { name: 'Remote sections' })
	await expect(items.getByRole('button')).toHaveText([`Signals${NEEDS_YOU}`, 'Sessions', 'Usage'])
	await items.getByRole('button', { name: `Signals, ${NEEDS_YOU} signals need you` }).click()
	const signals = page.getByRole('region', { name: 'Signals' })
	await expect(signals).toBeVisible()
	await expect(page.getByPlaceholder('Search live conversations')).toBeHidden()
	for (const section of ['Needs you', 'Managed', 'Snoozed'])
		await expect(signals.getByRole('region', { name: section })).toBeVisible()
	await expect(signals.getByRole('region', { name: 'Needs you' }).locator('.remote-signal-section-count')).toHaveText(
		String(NEEDS_YOU),
	)
	await expect(signals.getByRole('button', { name: 'Done today 4' })).toBeVisible()
	await openRemoteDestination(page, 'Sessions')
	await expect(page.getByPlaceholder('Search live conversations')).toBeVisible()
})

test('an older host without Signals has no Signals item', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('unsupported'))
	await page.getByRole('button', { name: 'Open navigation', exact: true }).click()
	const items = page.getByRole('dialog', { name: 'Navigation' }).getByRole('navigation', { name: 'Remote sections' })
	await expect(items.getByRole('button')).toHaveText(['Sessions', 'Usage'])
})

test('rows show the kind glyph, ref, title, preview and age; an answer is marked and not counted', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('default'))
	const review = page.locator('[data-signal-row="105"]')
	await expect(review.locator('.remote-signal-glyph')).toHaveText('◇')
	await expect(review.locator('.remote-signal-glyph')).toHaveAttribute('data-tone', 'warn')
	await expect(review.locator('.remote-signal-row-ref')).toHaveText('contember/okena#311')
	await expect(review.locator('.remote-signal-row-age')).toHaveText('26m')
	const title = await review.locator('.remote-signal-row-title').evaluate(node => getComputedStyle(node))
	expect(title.fontSize).toBe('16px')
	expect(title.fontWeight).toBe('500')
	// Seen: no colour on the glyph.
	await expect(page.locator('[data-signal-row="107"] .remote-signal-glyph')).not.toHaveAttribute('data-tone')
	await expect(page.locator('[data-signal-row="104"] .remote-signal-glyph')).toHaveText('↳')
	await expect(page.locator('[data-signal-row="109"] .remote-signal-glyph')).toHaveAttribute('data-tone', 'danger')
	await noHorizontalScroll(page)
})

test('Done today opens in place of the list and Back returns', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('default'))
	await page.getByRole('button', { name: 'Done today 4' }).click()
	await expect(page.getByRole('heading', { name: 'Done today', level: 2 })).toBeFocused()
	await expect(page.locator('[data-signal-row="202"] .remote-signal-row-reason')).toHaveText(' · read in Mail')
	await expect(page.locator('[data-signal-row="203"] .remote-signal-row-reason')).toHaveText(' · answered')
	await page.getByRole('button', { name: 'Back to signals' }).click()
	await expect(page.getByRole('region', { name: 'Needs you' })).toBeVisible()
})

test('health lines and the resting words', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('unhealthy'))
	const mail = page.locator('.remote-signal-health > li', { hasText: 'Mail needs permission on the Mac' })
	await expect(mail).toBeVisible()
	await expect(page.locator('.remote-signal-health > li', { hasText: 'Slack could not be read' })).toBeVisible()
	// §3.25: the line is dim text; only its small glyph takes the warn tone.
	const tones = await mail.evaluate(node => {
		const glyph = node.querySelector('.remote-signal-health-glyph')
		const warn = document.createElement('span')
		warn.style.color = 'var(--warn)'
		node.append(warn)
		const result = {
			line: getComputedStyle(node).color,
			glyph: glyph ? getComputedStyle(glyph).color : null,
			warn: getComputedStyle(warn).color,
		}
		warn.remove()
		return result
	})
	expect(tones.glyph).toBe(tones.warn)
	expect(tones.line).not.toBe(tones.warn)
	await page.goto(story('empty'))
	await expect(page.getByText('Listening to GitHub, Mail and Slack')).toBeVisible()
	await expect(page.getByRole('button', { name: 'Done today 4' })).toBeVisible()
	await page.goto(story('omitted'))
	await expect(page.getByText('12 not shown. The rest are on your Mac.')).toBeVisible()
	// Counted over the served rows only: "at least", never an invented total.
	await expect(page.getByRole('region', { name: 'Needs you' }).locator('.remote-signal-section-count')).toHaveText(
		`${NEEDS_YOU}+`,
	)
	const trigger = page.getByRole('button', { name: `Open navigation, at least ${NEEDS_YOU} signals need you` })
	await expect(trigger.locator('.remote-navigation-count')).toHaveText(`${NEEDS_YOU}+`)
})

test.describe('page', () => {
	test('a quick answer sends at once and the receipt follows the delivery', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('default'))
		const row = page.locator('[data-signal-row="102"]')
		await row.click()
		const detail = page.locator('[data-signal-detail="102"]')
		await expect(detail.getByRole('heading', { name: 'fakturoid-digisign', level: 2 })).toBeFocused()
		await expect(page.locator('.remote-signals-list')).toBeHidden()
		await detail.getByRole('button', { name: 'Ano', exact: true }).click()
		await expect(detail.getByText('Saved. Helm on your Mac types it into fakturoid-digisign.')).toBeVisible()
		await expect(detail.getByText('You answered “Ano”', { exact: false })).toBeVisible()
		await expect(detail.getByText('✓ Sent to fakturoid-digisign')).toBeVisible({ timeout: 8000 })
		const sent = (await writes(page)).filter(write => write.action === 'reply')
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({ id: 102, body: { text: 'Ano', hostEpoch: '10000000-0000-4000-8000-000000000000' } })
		// The ask is answered: it no longer counts as waiting.
		await page.getByRole('button', { name: 'Back to signals' }).click()
		await expect(row).toBeFocused()
		await expect(page.getByRole('region', { name: 'Needs you' }).locator('.remote-signal-section-count')).toHaveText(
			String(NEEDS_YOU - 1),
		)
	})

	test('browser Back and Escape close the page and restore the row', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('default'))
		const row = page.locator('[data-signal-row="105"]')
		await row.click()
		await expect(page.getByRole('button', { name: 'Open on GitHub' })).toBeVisible()
		await page.goBack()
		await expect(row).toBeFocused()
		await row.click()
		await expect(page.locator('[data-signal-detail="105"]')).toBeVisible()
		await page.keyboard.press('Escape')
		await expect(row).toBeFocused()
	})

	test('opening a new agent thread marks it seen once; free text keeps its draft and sends', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('default'))
		await page.locator('[data-signal-row="101"]').click()
		const detail = page.locator('[data-signal-detail="101"]')
		const field = detail.getByRole('textbox', { name: 'Your answer' })
		await expect(field).toHaveAttribute('maxlength', '2000')
		expect(await field.evaluate(node => getComputedStyle(node).fontSize)).toBe('16px')
		await field.fill('Beru A, jen bez stínu u hlavičky.')
		await page.getByRole('button', { name: 'Back to signals' }).click()
		await page.locator('[data-signal-row="101"]').click()
		await expect(detail.getByRole('textbox', { name: 'Your answer' })).toHaveValue('Beru A, jen bez stínu u hlavičky.')
		await detail.getByRole('button', { name: 'Send answer' }).click()
		await expect(
			detail.getByText(/^(Saved\. Helm on your Mac types it into Signals v Remote\.|✓ Sent to Signals v Remote)$/),
		).toBeVisible()
		await expect(detail.getByRole('textbox', { name: 'Your answer' })).toHaveValue('')
		const log = await writes(page)
		expect(log.filter(write => write.action === 'seen' && write.id === 101)).toHaveLength(1)
		expect(log.filter(write => write.action === 'reply')).toHaveLength(1)
	})

	test('links open only through a new tab with no opener', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('design-ask'))
		await page.evaluate(() => {
			const opened: unknown[][] = []
			;(window as unknown as { __opened: unknown[][] }).__opened = opened
			window.open = (...args: unknown[]) => {
				opened.push(args)
				return null
			}
		})
		const detail = page.locator('[data-signal-detail="101"]')
		await expect(detail.locator('a')).toHaveCount(0)
		await detail.locator('.remote-signal-link').first().click()
		const opened = await page.evaluate(() => (window as unknown as { __opened: unknown[][] }).__opened)
		expect(opened).toEqual([
			['https://storybook.helm.local/?path=/story/views-helm-remote-signals--default', '_blank', 'noopener,noreferrer'],
		])
	})

	test('URLs in an ask’s title and body are new-tab anchors showing exactly their href', async ({ page }, testInfo) => {
		await page.setViewportSize(PHONE)
		// Nothing leaves the machine: a popup's request is answered here.
		await page
			.context()
			.route(/^https?:\/\/(github\.com|neubook|clientcare)/, route =>
				route.fulfill({ status: 200, contentType: 'text/html', body: '<title>link</title>' }),
			)
		await page.goto(story('text-links'))
		const detail = page.locator('[data-signal-detail="120"]')
		await expect(detail).toBeVisible()
		await settled(detail)
		const title = detail.locator('.remote-signal-title a')
		await expect(title).toHaveCount(1)
		// The question mark ending the sentence stays text.
		await expect(title).toHaveAttribute('href', 'https://github.com/neumie/helm/pull/612')
		const body = detail.locator('.remote-signal-body')
		const anchors = body.locator('a')
		const expected = [
			'https://github.com/neumie/helm/pull/612',
			'http://neubook.tail850d85.ts.net:6006/?path=/story/views-helm-remote-signals--text-links',
			'https://clientcare.contember.com/tasks/1234-oprava-ico',
			'https://github.com/neumie/helm/blob/feat/signal-text-links/app/src/renderer/remote/RemoteSignalsDetail.tsx#L120-L160',
		]
		await expect(anchors).toHaveCount(expected.length)
		for (const [index, url] of expected.entries()) {
			const anchor = anchors.nth(index)
			await expect(anchor).toHaveAttribute('href', url)
			await expect(anchor).toHaveText(url)
			await expect(anchor).toHaveAttribute('target', '_blank')
			await expect(anchor).toHaveAttribute('rel', 'noopener noreferrer')
		}
		// Punctuation and brackets around a URL, and a host with no scheme, stay plain text.
		await expect(body).toContainText('--text-links.\n')
		await expect(body).toContainText('1234-oprava-ico (týká')
		await expect(body).toContainText('není: neubook.tail850d85.ts.net:6006/')
		// The links keep the `links` buttons' accent.
		const colors = await page.evaluate(() => {
			const color = (selector: string) => {
				const node = document.querySelector(selector)
				return node ? getComputedStyle(node).color : null
			}
			return { text: color('.remote-signal-text-link'), link: color('.remote-signal-link') }
		})
		expect(colors.text).toBe(colors.link)
		await page.screenshot({ path: testInfo.outputPath('text-links-phone.png'), fullPage: true })

		// A tap opens a new tab with no opener; the page stays where it was.
		const before = page.url()
		const popup = page.waitForEvent('popup')
		await anchors.first().click()
		const tab = await popup
		expect(await tab.evaluate(() => window.opener)).toBeNull()
		await tab.close()
		expect(page.url()).toBe(before)
	})

	test('an ask written in Markdown reads as Markdown on the phone; its row is plain words', async ({
		page,
	}, testInfo) => {
		await page.setViewportSize(NARROW)
		await page.goto(story('markdown'))
		const detail = page.locator('[data-signal-detail="121"]')
		await expect(detail).toBeVisible()
		await settled(detail)
		await expect(detail.locator('.remote-signal-title')).toHaveText('Servisy před 2. 11.: jak je uzavřít?')
		const body = detail.locator('.remote-signal-body .remote-topic-md')
		await expect(body.locator('table th')).toHaveText(['', 'Servisy', 'Co udělat'])
		// The list carries only the body's opening; the page shows the single read's whole body.
		await expect(body.locator('table tbody tr')).toHaveCount(6)
		await expect(body.locator('table tbody tr').last()).toContainText('33 údržeb před 2. 11.')
		await expect(body).toContainText('Doporučení: vše dle návrhu.')
		await expect(body.locator('td strong').first()).toHaveText('Nerealizováno')
		await expect(body.locator('li code').first()).toHaveText('<b>')
		await expect(body.locator('b, img, script')).toHaveCount(0)
		await expect(body).not.toContainText('**')
		const link = body.locator('a')
		await expect(link).toHaveCount(1)
		await expect(link).toHaveAttribute('href', 'https://github.com/neumie/helm/pull/640')
		await expect(link).toHaveAttribute('title', 'https://github.com/neumie/helm/pull/640')
		await expect(link).toHaveAttribute('target', '_blank')
		await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
		// A table wider than the phone scrolls inside its own box; the page never scrolls sideways.
		await noHorizontalScroll(page)
		await page.screenshot({ path: testInfo.outputPath('markdown-phone.png'), fullPage: true })
		await page.getByRole('button', { name: 'Back to signals' }).click()
		const row = page.locator('[data-signal-row="121"]')
		await expect(row.locator('.remote-signal-row-title')).toHaveText('Servisy před 2. 11.: jak je uzavřít?')
		await expect(row.locator('.remote-signal-row-preview')).toHaveText(/^16 otevřených servisů\./)
	})

	test('a long URL in the text wraps inside 320px', async ({ page }, testInfo) => {
		await page.setViewportSize(NARROW)
		await page.goto(story('text-links'))
		const detail = page.locator('[data-signal-detail="120"]')
		await expect(detail).toBeVisible()
		await settled(detail)
		await noHorizontalScroll(page)
		const long = detail.locator('.remote-signal-body a').last()
		const lines = await long.evaluate(node => node.getClientRects().length)
		expect(lines).toBeGreaterThan(1)
		for (const rect of await long.evaluate(node =>
			[...node.getClientRects()].map(rect => ({ left: rect.left, right: rect.right })),
		)) {
			expect(rect.left).toBeGreaterThanOrEqual(0)
			expect(rect.right).toBeLessThanOrEqual(NARROW.width + 0.5)
		}
		await page.screenshot({ path: testInfo.outputPath('text-links-320.png'), fullPage: true })
		await page.setViewportSize(DESKTOP)
		await settled(detail)
		await page.screenshot({ path: testInfo.outputPath('text-links-desktop.png') })
	})

	test('an answer reads its full body and Done marks it read', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('answer'))
		const detail = page.locator('[data-signal-detail="104"]')
		await expect(detail.getByText(/Doporučuju A, protože/)).toBeVisible()
		await expect(detail.getByRole('textbox')).toHaveCount(0)
		await detail.getByRole('button', { name: 'Mark the answer as read' }).click()
		await expect(page.locator('.remote-signals-list')).toBeVisible()
		expect((await writes(page)).filter(write => write.action === 'done')).toMatchObject([{ id: 104 }])
	})

	test('stale and unknown keep the text and never retry', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('stale'))
		let detail = page.locator('[data-signal-detail="102"]')
		await detail.getByRole('textbox', { name: 'Your answer' }).fill('Ano, ale až po deployi')
		await detail.getByRole('button', { name: 'Send answer' }).click()
		await expect(detail.getByText('The ask changed. Read it again.')).toBeVisible()
		await expect(detail.getByRole('textbox', { name: 'Your answer' })).toHaveValue('Ano, ale až po deployi')
		await expect(detail.getByRole('heading', { name: /Mám to mergnout do main\? \(upřesněno\)/ })).toBeVisible()

		await page.goto(story('unknown'))
		detail = page.locator('[data-signal-detail="102"]')
		await detail.getByRole('button', { name: 'Ano', exact: true }).click()
		await expect(detail.getByText('Not confirmed — check before answering again')).toBeVisible()
		await expect(detail.getByRole('button', { name: 'Ne', exact: true })).toBeDisabled()
		expect((await writes(page)).filter(write => write.action === 'reply')).toHaveLength(1)
		await detail.getByRole('button', { name: 'Check again' }).click()
		await expect(
			detail.getByText(/^(Saved\. Helm on your Mac types it into fakturoid-digisign\.|✓ Sent to fakturoid-digisign)$/),
		).toBeVisible()
		await expect(detail.getByText('Not confirmed — check before answering again')).toBeHidden()
	})

	test('an unconfirmed answer says so and the field is open again; a new answer replaces it', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('unconfirmed'))
		const detail = page.locator('[data-signal-detail="103"]')
		await expect(
			detail.getByText("Not confirmed. Check clientcare-import's terminal before answering again."),
		).toBeVisible()
		await expect(detail.getByText('You answered “registration_number”', { exact: false })).toBeVisible()
		await expect(detail.getByText(/typing it/)).toHaveCount(0)
		const field = detail.getByRole('textbox', { name: 'Your answer' })
		await expect(field).toBeEnabled()
		await expect(field).toHaveAttribute('placeholder', 'Write an answer')
		await field.fill('company_id_number')
		await detail.getByRole('button', { name: 'Send answer' }).click()
		await expect(
			detail.getByText(/^(Saved\. Helm on your Mac types it into clientcare-import\.|✓ Sent to clientcare-import)$/),
		).toBeVisible()
		await expect(detail.getByText(/^Not confirmed\./)).toHaveCount(0)
		expect((await writes(page)).filter(write => write.action === 'reply')).toMatchObject([
			{ id: 103, body: { text: 'company_id_number' } },
		])
	})

	test('a pending answer keeps the field and quick answers locked until it is typed in', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('ask'))
		const detail = page.locator('[data-signal-detail="102"]')
		await detail.getByRole('button', { name: 'Ano', exact: true }).click()
		await expect(detail.getByText('Saved. Helm on your Mac types it into fakturoid-digisign.')).toBeVisible()
		await expect(detail.getByRole('button', { name: 'Ne', exact: true })).toBeDisabled()
		await expect(detail.getByRole('textbox', { name: 'Your answer' })).toHaveAttribute(
			'placeholder',
			'Wait until it is typed in',
		)
		await expect(detail.getByText('✓ Sent to fakturoid-digisign')).toBeVisible({ timeout: 8000 })
		await expect(detail.getByRole('button', { name: 'Ne', exact: true })).toBeEnabled()
	})

	test('Back after Forward still closes the page', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('default'))
		await page.locator('[data-signal-row="105"]').click()
		await expect(page.locator('[data-signal-detail="105"]')).toBeVisible()
		await page.goBack()
		await expect(page.locator('[data-signal-row="105"]')).toBeFocused()
		// Forward returns our old entry; the page stays closed and that entry is no longer ours.
		await page.goForward()
		await expect(page.locator('[data-signal-detail]')).toHaveCount(0)
		await page.locator('[data-signal-row="107"]').click()
		await expect(page.locator('[data-signal-detail="107"]')).toBeVisible()
		await page.goBack()
		await expect(page.locator('[data-signal-detail]')).toHaveCount(0)
		await expect(page.locator('[data-signal-row="107"]')).toBeFocused()
		// The in-app Back closes in one press too.
		await page.locator('[data-signal-row="105"]').click()
		await page.getByRole('button', { name: 'Back to signals' }).click()
		await expect(page.locator('[data-signal-detail]')).toHaveCount(0)
	})

	test('Escape with the drawer open closes only the drawer', async ({ page }) => {
		await page.setViewportSize(DESKTOP)
		await page.goto(story('design-ask'))
		const detail = page.locator('[data-signal-detail="101"]')
		await expect(detail).toBeVisible()
		await page.locator('.remote-navigation-trigger:visible').click()
		const drawer = page.getByRole('dialog', { name: 'Navigation' })
		await expect(drawer).toBeVisible()
		await page.keyboard.press('Escape')
		await expect(drawer).toBeHidden()
		await expect(detail).toBeVisible()
		await expect(page.locator('[data-signal-row="101"]')).toHaveAttribute('aria-current', 'true')
	})

	test('leaving Signals through the drawer consumes its page entry', async ({ page }) => {
		await page.setViewportSize(DESKTOP)
		await page.goto(story('sessions-with-count'))
		const session = page.locator('[data-session-key]').first()
		await session.click()
		await expect(session).toHaveAttribute('aria-current', 'page')
		await openRemoteDestination(page, 'Signals')
		await page.locator('[data-signal-row="105"]').click()
		await expect(page.locator('[data-signal-detail="105"]')).toBeVisible()
		await openRemoteDestination(page, 'Sessions')
		// The list, not the conversation again: one traversal past both entries.
		await expect(page.getByRole('heading', { name: 'Choose a session' })).toBeVisible()
		await expect(page.locator('[data-session-key][aria-current="page"]')).toHaveCount(0)
		await expect
			.poll(() => page.evaluate(() => JSON.stringify(history.state ?? {})))
			.not.toMatch(/__helmRemote(Signal|Conversation)/)

		// With nothing selected, Usage consumes it too, so Back is never a dead press.
		await openRemoteDestination(page, 'Signals')
		await page.locator('[data-signal-row="105"]').click()
		await expect.poll(() => page.evaluate(() => JSON.stringify(history.state ?? {}))).toMatch(/__helmRemoteSignal/)
		await openRemoteDestination(page, 'Usage')
		await expect.poll(() => page.evaluate(() => JSON.stringify(history.state ?? {}))).not.toMatch(/__helmRemoteSignal/)
	})

	test('a page with no composer clears the home indicator', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('answer'))
		await expect(page.locator('[data-signal-detail="104"]')).toBeVisible()
		await safeArea(page, 47, 34)
		await expect(page.locator('[data-signal-detail="104"] .remote-signal-measure')).toHaveCSS('padding-bottom', '34px')
		await page.goto(story('ask'))
		await expect(page.locator('[data-signal-detail="102"] .remote-signal-page-composer')).toBeVisible()
		await safeArea(page, 47, 34)
		// The composer below owns that inset; the body keeps its own 24px.
		await expect(page.locator('[data-signal-detail="102"] .remote-signal-measure')).toHaveCSS('padding-bottom', '24px')
	})

	test('a read-only device has no answer controls', async ({ page }) => {
		await page.setViewportSize(PHONE)
		await page.goto(story('read-only'))
		const detail = page.locator('[data-signal-detail="102"]')
		await expect(detail.getByText('This device can read Signals but not answer them.')).toBeVisible()
		await expect(detail.getByRole('textbox')).toHaveCount(0)
		await expect(detail.getByRole('button', { name: 'Ano', exact: true })).toHaveCount(0)
		await expect(detail.getByRole('button', { name: /^Done with/ })).toHaveCount(0)
	})

	test('the desktop splits into a list column and the thread', async ({ page }) => {
		await page.setViewportSize(DESKTOP)
		await page.goto(story('design-ask'))
		const list = await page.locator('.remote-signals-list').boundingBox()
		const detail = await page.locator('[data-signal-detail="101"]').boundingBox()
		expect(list?.width ?? 0).toBeCloseTo(320, 0)
		expect(detail?.x ?? 0).toBeGreaterThanOrEqual(320)
		await expect(page.locator('[data-signal-row="101"]')).toHaveAttribute('aria-current', 'true')
	})

	test('fits 320px with 44px targets', async ({ page }) => {
		await page.setViewportSize(NARROW)
		await page.goto(story('design-ask'))
		const detail = page.locator('[data-signal-detail="101"]')
		await expect(detail).toBeVisible()
		await settled(detail)
		await noHorizontalScroll(page)
		for (const button of await detail.getByRole('button').all()) {
			if (!(await button.isVisible())) continue
			const box = await button.boundingBox()
			expect(box?.height ?? 0, await button.innerText()).toBeGreaterThanOrEqual(44)
			expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(NARROW.width + 0.5)
		}
		// The 78-unit quick answer wraps whole: no clipped text in the button or its label.
		const long = detail.getByRole('button', { name: LONG_CHOICE, exact: true })
		await expect(long).toBeVisible()
		const fit = await long.evaluate(node =>
			[node, ...node.querySelectorAll('*')].every(element => element.scrollWidth <= element.clientWidth + 1),
		)
		expect(fit).toBe(true)
		expect((await long.boundingBox())?.height ?? 0).toBeGreaterThan(44)
	})
})
