import { type Page, expect, test } from '@playwright/test'
import type { TopicsFixture } from '../src/renderer/topics/topics-fixtures'

declare global {
	interface Window {
		__topicsFixture?: TopicsFixture
	}
}

// Topics (design §3.31, D29 B): the column header switches Signals | Topics; tiles grouped by area; a tile
// opens the topic page over the terminals; Jakub answers a question there; Esc closes the page.

const story = (id: string) => `/iframe.html?id=${id}&viewMode=story`

async function open(page: Page, id: string, width = 1400) {
	await page.setViewportSize({ width, height: 820 })
	await page.goto(story(id))
	await expect(page.locator('.term-holder.active .xterm-screen')).toBeVisible()
	await expect.poll(() => page.evaluate(() => Boolean(window.__topicsFixture))).toBe(true)
	return {
		topics: page.locator('section.topics'),
		signals: page.locator('section.signals:not(.topics)'),
		page: page.locator('.topics-page'),
	}
}

test('the switch moves between Signals and Topics, keeping Settings', async ({ page }) => {
	const view = await open(page, 'views-topics--signals-with-switch')
	await expect(view.signals).toBeVisible()
	await expect(view.topics).toBeHidden()
	const switchTabs = view.signals.locator('.column-switch-tab')
	await expect(switchTabs).toHaveText(['Topics', 'Signals'])
	await expect(view.signals.getByRole('button', { name: 'Settings' })).toBeVisible()
	await switchTabs.first().click()
	await expect(view.topics).toBeVisible()
	await expect(view.signals).toBeHidden()
	await expect(view.topics.locator('.column-switch-tab[aria-selected="true"]')).toHaveText('Topics')
	await expect(view.topics.getByRole('button', { name: 'Settings' })).toBeVisible()
	await view.topics.locator('.column-switch-tab').nth(1).click()
	await expect(view.signals).toBeVisible()
})

test('tiles are grouped by area with whose move it is and the live counts', async ({ page }) => {
	const view = await open(page, 'views-topics--tiles')
	await expect(view.topics.locator('.topics-area-label')).toHaveText(['JVS', 'Helm'])
	const udrzba = view.topics.locator('.topics-tile[data-slug="udrzba"]')
	await expect(udrzba.locator('.topics-tile-title')).toHaveText('Údržba & Servis')
	await expect(udrzba.locator('.topics-tile-turn')).toHaveAttribute('data-turn', 'jakub')
	await expect(udrzba.locator('.topics-tile-turn')).toContainText('You')
	// Only what waits on Jakub, in words (§9 ruling 140): no worktree, PR or task counts on the tile.
	await expect(udrzba.locator('[data-attention="true"]')).toHaveText('3 questions for you')
	await expect(udrzba.locator('.topics-tile-meta [data-meta]')).toHaveCount(1)
	await expect(view.topics.locator('.topics-tile[data-slug="helm-temata"] .topics-tile-meta [data-meta]')).toHaveCount(
		0,
	)
	// The column keeps its width: tiles never overflow it.
	const column = await view.topics.boundingBox()
	const tile = await udrzba.boundingBox()
	expect(tile && column && tile.x + tile.width <= column.x + column.width + 0.5).toBe(true)
	// No page until a tile is opened; the switch publishes nothing about Signals.
	await expect(view.page).toHaveCount(0)
})

test('a tile opens the topic page over the terminals; Esc closes it and focus returns to the tile', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	const column = await view.topics.boundingBox()
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(view.page).toBeVisible()
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')
	// Past its entering slide, the page starts right of the column (over the terminals).
	await expect
		.poll(async () => ((await view.page.boundingBox())?.x ?? 0) - ((column?.x ?? 0) + (column?.width ?? 0)))
		.toBeGreaterThanOrEqual(0)
	await page.screenshot({ path: test.info().outputPath('topic-page.png') })
	// What waits on Jakub and what is live is the page, in this order, then History (§9 ruling 136); no References
	// section (Jakub 2026-12-17).
	await expect
		.poll(() =>
			view.page
				.locator('.topics-page-body > .topics-section')
				.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label'))),
		)
		.toEqual(['For you', 'Waiting on others', 'Live', 'Decisions'])
	await expect(view.page.locator('.topics-section').last()).toHaveAttribute('aria-label', 'History')
	await expect(view.page.locator('.topics-question[data-for="jakub"]')).toHaveCount(3)
	await expect(view.page.locator('.topics-question[data-for="others"]')).toHaveCount(3)
	await expect(view.page.locator('.topics-link[data-kind="worktree"]')).toHaveCount(2)
	// Decisions start folded: the heading with its count, the rows on a click.
	await expect(view.page.locator('.topics-decision')).toHaveCount(0)
	await view.page.getByRole('button', { name: 'Decisions 5' }).click()
	await expect(view.page.locator('.topics-decision')).toHaveCount(5)
	// A worktree in Okena's Human column reads You, like the tile; Okena's column is its tooltip.
	const human = view.page.locator('.topics-link[data-kind="worktree"] .topics-link-state').first()
	await expect(human).toHaveText(/You$/)
	await expect(human).toHaveAttribute('title', 'Okena: Human')
	// History is hidden on load (§9 ruling 141): only a quiet "› History 7" row; it unfolds with the filters.
	const history = view.page.getByRole('region', { name: 'History' })
	await expect(history.locator('.topics-event')).toHaveCount(0)
	await expect(history.getByRole('tab')).toHaveCount(0)
	const entry = history.getByRole('button', { name: 'History 7' })
	await expect(entry).toHaveAttribute('aria-expanded', 'false')
	// The heading controls its body, mounted (empty, hidden) while folded.
	const body = history.locator(`[id="${await entry.getAttribute('aria-controls')}"]`)
	await expect(body).toHaveCount(1)
	await expect(body).toBeHidden()
	await entry.click()
	await expect(entry).toHaveAttribute('aria-expanded', 'true')
	await expect(body).toBeVisible()
	await expect(history.locator('.topics-event')).toHaveCount(7)
	await history.getByRole('tab', { name: 'Decisions' }).click()
	await expect(history.locator('.topics-event')).toHaveCount(1)
	await expect(history.locator('.topics-event')).toHaveAttribute('data-kind', 'decision')
	await entry.click()
	await expect(history.locator('.topics-event')).toHaveCount(0)
	await view.page.focus()
	await page.keyboard.press('Escape')
	await expect(view.page).toHaveCount(0)
	await expect(view.topics.locator('.topics-tile[data-slug="udrzba"]')).toBeFocused()
})

test('Jakub answers a question; it leaves For you and lands in history', async ({ page }) => {
	const view = await open(page, 'views-topics--topic')
	await expect(view.page).toBeVisible()
	const first = view.page.locator('.topics-question[data-for="jakub"]').first()
	await first.getByRole('button', { name: 'Answer' }).click()
	const field = first.locator('textarea')
	await expect(field).toBeFocused()
	// Arrow keys move the caret in the answer; they never jump to the tiles.
	await field.fill('první\ndruhý')
	await page.keyboard.press('ArrowUp')
	await expect(field).toBeFocused()
	await field.fill('Nová barva jen pro semafor.')
	await page.keyboard.press('Meta+Enter')
	await expect(view.page.locator('.topics-question[data-for="jakub"]')).toHaveCount(2)
	await view.page.getByRole('button', { name: /^History \d+$/ }).click()
	await expect(view.page.locator('.topics-event').first()).toContainText('Nová barva jen pro semafor.')
	const answers = await page.evaluate(() => window.__topicsFixture?.answers)
	expect(answers).toEqual([{ slug: 'udrzba', questionId: 101, text: 'Nová barva jen pro semafor.' }])
	await expect(view.topics.locator('.topics-tile[data-slug="udrzba"] [data-attention="true"]')).toHaveText(
		'2 questions for you',
	)
})

test('Jakub writes what should happen under the state and Next: a note, a decision, refusals, focus kept (§9 ruling 143)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--topic')
	await expect(view.page).toBeVisible()
	const composer = view.page.getByRole('region', { name: 'What should happen' })
	// In the header, after the Next grid; its actions only while it holds focus or text.
	await expect(view.page.locator('.topics-page-head > .topics-facts + .topics-composer')).toHaveCount(1)
	const field = composer.getByRole('textbox', { name: 'What should happen' })
	await expect(field).toBeVisible()
	await expect(composer.getByRole('button', { name: 'Send' })).toBeHidden()
	await field.click()
	await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled()
	await field.fill('Nejdřív P1, pak teprve časová osa.')
	await page.keyboard.press('Meta+Enter')
	await expect(composer.locator('output')).toHaveText('Sent. It is in History as your note.')
	await expect(field).toHaveValue('')
	await expect(field).toBeFocused()
	// Thirteen lines: a note takes them, a decision says why not.
	await field.fill(Array.from({ length: 13 }, (_, i) => `- ${i + 1}`).join('\n'))
	await expect(composer.getByText('A decision keeps at most 12 lines.')).toBeVisible()
	await expect(composer.getByRole('button', { name: 'Save as decision' })).toBeDisabled()
	await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled()
	await field.fill('Semafor bez nové barvy.')
	await composer.getByRole('button', { name: 'Save as decision' }).click()
	await expect(composer.locator('output')).toHaveText('Saved under Decisions as yours.')
	await view.page.getByRole('button', { name: /^Decisions \d+$/ }).click()
	await expect(view.page.getByRole('region', { name: 'Decisions' })).toContainText('Semafor bez nové barvy.')
	const writes = await page.evaluate(() => window.__topicsFixture?.writes.map(write => ({ ...write })))
	expect(writes).toEqual([
		{ slug: 'udrzba', text: 'Nejdřív P1, pak teprve časová osa.', as: 'note' },
		{ slug: 'udrzba', text: 'Semafor bez nové barvy.', as: 'decision' },
	])
	// A draft survives closing the page; Esc first leaves the field.
	await field.fill('rozepsáno')
	await page.keyboard.press('Escape')
	await expect(view.page).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(view.page).toBeHidden()
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(view.page.getByRole('textbox', { name: 'What should happen' })).toHaveValue('rozepsáno')
	// An open Answer holds the page's one primary action.
	await view.page.locator('.topics-question[data-for="jakub"]').first().getByRole('button', { name: 'Answer' }).click()
	await expect(view.page.locator('.topics-composer .btn-primary')).toHaveCount(0)
})

test('a send belongs to the topic: reopened while it runs it shows it running, gets its receipt and never sends twice', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--topic')
	const field = () => view.page.getByRole('textbox', { name: 'What should happen' })
	await page.evaluate(() => {
		if (window.__topicsFixture) window.__topicsFixture.holdWrites = true
	})
	await field().fill('Jen jednou.')
	await page.keyboard.press('Meta+Enter')
	await expect(field()).toHaveAttribute('aria-busy', 'true')
	// Close the page while it runs, open it again: still running, nothing to send twice.
	await page.keyboard.press('Escape')
	await page.keyboard.press('Escape')
	await expect(view.page).toBeHidden()
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(field()).toHaveValue('Jen jednou.')
	await expect(field()).toHaveAttribute('aria-busy', 'true')
	await expect(view.page.getByRole('button', { name: 'Send' })).toBeDisabled()
	await page.evaluate(() => window.__topicsFixture?.releaseWrites())
	await expect(view.page.locator('.topics-composer output')).toHaveText('Sent. It is in History as your note.')
	await expect(field()).toHaveValue('')
	expect(await page.evaluate(() => window.__topicsFixture?.writes.length)).toBe(1)
	// Focus Jakub put elsewhere while a send ran stays there.
	await page.evaluate(() => {
		if (window.__topicsFixture) window.__topicsFixture.holdWrites = true
	})
	await field().fill('Druhá.')
	await page.keyboard.press('Meta+Enter')
	await view.page.locator('.topics-question[data-for="jakub"]').first().getByRole('button', { name: 'Answer' }).click()
	const answer = view.page.locator('.topics-question[data-for="jakub"]').first().getByRole('textbox')
	await expect(answer).toBeFocused()
	await page.evaluate(() => window.__topicsFixture?.releaseWrites())
	await expect(view.page.locator('.topics-composer output')).toHaveText('Sent. It is in History as your note.')
	await expect(answer).toBeFocused()
})

test('a write with no answer is never sent again until Jakub has checked the history', async ({ page }) => {
	const view = await open(page, 'views-topics--topic')
	const composer = view.page.getByRole('region', { name: 'What should happen' })
	const field = composer.getByRole('textbox', { name: 'What should happen' })
	await page.evaluate(() => {
		if (window.__topicsFixture) window.__topicsFixture.unconfirmNextWrite = true
	})
	await field.fill('Možná zapsáno.')
	await page.keyboard.press('Meta+Enter')
	await expect(composer.locator('output')).toHaveText('Not confirmed. Check the topic’s history before sending again.')
	await expect(field).toHaveValue('Možná zapsáno.')
	await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled()
	await expect(composer.getByRole('button', { name: 'Save as decision' })).toBeDisabled()
	await page.keyboard.press('Meta+Enter')
	// It stays fenced across closing and opening the page.
	await page.keyboard.press('Escape')
	await page.keyboard.press('Escape')
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(composer.getByRole('button', { name: 'Send' })).toBeDisabled()
	await composer.getByRole('button', { name: 'Checked' }).click()
	await expect(composer.locator('output')).toHaveText('')
	await expect(field).toBeFocused()
	await expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled()
	expect(await page.evaluate(() => window.__topicsFixture?.writes.length)).toBe(1)
})

test('an empty or unreachable list says so', async ({ page }) => {
	let view = await open(page, 'views-topics--empty')
	await expect(view.topics.locator('.topics-problem')).toContainText('No topics')
	view = await open(page, 'views-topics--unreachable')
	await expect(view.topics.locator('.topics-problem')).toHaveText('Helm daemon is not reachable')
})

test('topic text is Markdown; a long state folds to Show all; links go to main, never navigate', async ({ page }) => {
	const view = await open(page, 'views-topics--long-state')
	const state = view.page.locator('.topics-md-state')
	await expect(state.locator('ul li')).toHaveCount(9)
	await expect(state).toHaveAttribute('data-folded', 'true')
	await expect(state).toHaveAttribute('data-overflows', 'true')
	const toggle = state.getByRole('button', { name: 'Show all' })
	await expect(toggle).toHaveAttribute('aria-expanded', 'false')
	const folded = await state.locator('.topics-md-state-body').evaluate(element => element.clientHeight)
	expect(folded).toBeLessThanOrEqual(8 * 20 + 1)
	await page.screenshot({ path: test.info().outputPath('long-state-folded.png') })
	await toggle.click()
	await expect(state.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
	await expect(state.locator('ul li').last()).toBeVisible()
	await expect(state).not.toHaveAttribute('data-folded', 'true')
	// History and decisions render Markdown too; a link opens through main and the page stays.
	await page.goto(story('views-topics--markdown-history'))
	await page
		.locator('.topics-page')
		.getByRole('button', { name: /^History \d+$/ })
		.click()
	const history = page.locator('.topics-page .topics-event-text')
	await expect(history.locator('code').first()).toHaveText('feat/topics')
	await page
		.locator('.topics-page')
		.getByRole('button', { name: /^Decisions \d+$/ })
		.click()
	await expect(page.locator('.topics-decision .topic-qa-answer-text strong')).toHaveText('databázi Helmu')
	const before = page.url()
	await history.getByRole('link', { name: 'https://github.com/neumie/helm/pull/61' }).click()
	await expect
		.poll(() => page.evaluate(() => window.__topicsFixture?.opened ?? []))
		.toEqual(['https://github.com/neumie/helm/pull/61'])
	expect(page.url()).toBe(before)
})

test('references: a question shows its links under it; the topic has no References section and its own links are not on the page (Jakub 2026-12-17)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--topic')
	await expect(view.page).toBeVisible()
	await expect(view.page.getByRole('region', { name: 'For you' })).toBeVisible()
	// The topic's own links (a Storybook URL, a vault document, a meeting) are shown nowhere on the page.
	await expect(view.page.getByRole('region', { name: 'References' })).toHaveCount(0)
	await expect(view.page.getByRole('list', { name: 'References' })).toHaveCount(0)
	await expect(view.page.getByRole('link', { name: 'Storybook: všechny návrhy P6' })).toHaveCount(0)
	await expect(view.page).not.toContainText('Údržba & Servis – specifikace')
	await expect(view.page).not.toContainText('Call s JVS 4. 12.')
	await expect(view.page.locator('.topics-link[data-kind="doc"], .topics-link[data-kind="url"]')).toHaveCount(0)
	// Live still shows the branches' worktrees.
	await expect(view.page.locator('.topics-link[data-kind="worktree"]')).toHaveCount(2)
	// A question's references sit right under it in For you; a click goes to main and the page stays.
	const question = view.page.locator('.topics-question', { hasText: 'Žlutá v semaforu' })
	const links = question.getByRole('list', { name: 'Links for this question' })
	await expect(links.getByRole('link')).toHaveText(['Storybook: P6 semafor, varianty žluté', 'PR #1043 (náhled P6)'])
	const before = page.url()
	await links.getByRole('link').first().click()
	await expect
		.poll(() => page.evaluate(() => window.__topicsFixture?.opened ?? []))
		.toEqual(['https://storybook.crane-rental.example/?path=/story/proposals-p6-semafor--zluta'])
	expect(page.url()).toBe(before)
	await page.screenshot({ path: test.info().outputPath('references.png') })
})

test('Decisions start folded; a click unfolds them; an unfolded topic stays so per topic, across reopening and reload', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	const decisions = view.page.getByRole('region', { name: 'Decisions' })
	const entry = decisions.getByRole('button', { name: 'Decisions 5' })
	await expect(entry).toHaveAttribute('aria-expanded', 'false')
	await expect(decisions.locator('.topics-decision')).toHaveCount(0)
	// The button controls the (empty, hidden) body region.
	const controls = await entry.getAttribute('aria-controls')
	expect(controls).toBeTruthy()
	await expect(page.locator(`[id="${controls}"]`)).toBeHidden()
	await page.screenshot({ path: test.info().outputPath('decisions-folded.png') })
	await entry.click()
	await expect(entry).toHaveAttribute('aria-expanded', 'true')
	await expect(decisions.locator('.topics-decision')).toHaveCount(5)
	await expect(page.locator(`[id="${controls}"]`)).toBeVisible()
	await decisions.locator('.topics-decision').last().scrollIntoViewIfNeeded()
	await page.screenshot({ path: test.info().outputPath('decisions-open.png') })
	expect(await page.evaluate(() => window.localStorage.getItem('helm.topics.decisionsOpen'))).toBe('["udrzba"]')
	// Another topic still starts folded.
	await view.topics.locator('.topics-tile[data-slug="casova-osa"]').click()
	await expect(view.page.locator('h2')).toHaveText(/Časová osa/)
	const other = view.page.getByRole('region', { name: 'Decisions' }).getByRole('button', { name: /^Decisions \d+$/ })
	await expect(other).toHaveAttribute('aria-expanded', 'false')
	await expect(view.page.locator('.topics-decision')).toHaveCount(0)
	// Back to the first: still unfolded, after closing and reopening its page too.
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(view.page.getByRole('button', { name: 'Decisions 5' })).toHaveAttribute('aria-expanded', 'true')
	await view.page.focus()
	await page.keyboard.press('Escape')
	await expect(view.page).toHaveCount(0)
	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(view.page.getByRole('button', { name: 'Decisions 5' })).toHaveAttribute('aria-expanded', 'true')
	await expect(view.page.locator('.topics-decision')).toHaveCount(5)
	// And after a reload (localStorage).
	await page.reload()
	await expect.poll(() => page.evaluate(() => Boolean(window.__topicsFixture))).toBe(true)
	await page.locator('section.topics .topics-tile[data-slug="udrzba"]').click()
	const reloaded = page.locator('.topics-page').getByRole('button', { name: 'Decisions 5' })
	await expect(reloaded).toHaveAttribute('aria-expanded', 'true')
	await expect(page.locator('.topics-page .topics-decision')).toHaveCount(5)
	// Folding it again forgets it.
	await reloaded.click()
	await expect(page.locator('.topics-page .topics-decision')).toHaveCount(0)
	expect(await page.evaluate(() => window.localStorage.getItem('helm.topics.decisionsOpen'))).toBe('[]')
})

test('a broken Decisions memory never blocks the fold', async ({ page }) => {
	await page.addInitScript(() => {
		window.localStorage.setItem('helm.topics.decisionsOpen', '{not json')
	})
	const view = await open(page, 'views-topics--topic')
	const entry = view.page.getByRole('button', { name: /^Decisions \d+$/ })
	await expect(entry).toHaveAttribute('aria-expanded', 'false')
	await entry.click()
	await expect(entry).toHaveAttribute('aria-expanded', 'true')
	expect(await page.evaluate(() => window.localStorage.getItem('helm.topics.decisionsOpen'))).toBe('["udrzba"]')
})

test('a tile says whose move in one short word in its title row; the page header names the agent', async ({ page }) => {
	const view = await open(page, 'views-topics--tiles')
	const helm = view.topics.locator('.topics-tile[data-slug="helm-temata"] .topics-tile-head .topics-tile-turn')
	await expect(helm).toHaveText('Agent')
	await expect(helm).toHaveAttribute('data-agent', 'working')
	await expect(helm).toHaveAttribute('title', 'Agent working · Helm Témata')
	await expect(helm.locator('.activity-indicator')).toBeVisible()
	// The same place as every other tile's word: never a line of its own under the title.
	const udrzba = view.topics.locator('.topics-tile[data-slug="udrzba"] .topics-tile-head .topics-tile-turn')
	const [a, b] = await Promise.all([helm.boundingBox(), udrzba.boundingBox()])
	expect(Math.abs((a?.x ?? 0) + (a?.width ?? 0) - ((b?.x ?? 0) + (b?.width ?? 0)))).toBeLessThan(2)
	const unknown = view.topics.locator('.topics-tile[data-slug="akce-temat"] .topics-tile-turn')
	await expect(unknown).toHaveText(/Unknown/)
	await expect(unknown).toHaveAttribute('data-agent', 'unknown')
	await view.topics.locator('.topics-tile[data-slug="helm-temata"]').click()
	await expect(view.page.locator('.topics-page-turn')).toHaveText('Agent working · Helm Témata')
})

test('closed topics fold under "N closed"; Close and Reopen on the topic page', async ({ page }) => {
	const view = await open(page, 'views-topics--tiles')
	const toggle = view.topics.locator('section[aria-label="Closed topics"] .topics-closed-toggle')
	await expect(toggle).toHaveText(/2 closed/)
	await expect(toggle).toHaveAttribute('aria-expanded', 'false')
	await expect(view.topics.locator('.topics-tile[data-slug="remote-signals"]')).toHaveCount(0)
	await toggle.click()
	await expect(toggle).toHaveAttribute('aria-expanded', 'true')
	await expect(view.topics.locator('.topics-tile[data-slug="remote-signals"]')).toBeVisible()
	await toggle.click()

	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await expect(view.page.getByRole('button', { name: 'Pause' })).toBeVisible()
	// Údržba has open questions: Close asks first, Cancel changes nothing (§9 ruling 146).
	const close = view.page.getByRole('button', { name: 'Close topic' })
	await close.focus()
	await page.keyboard.press('Enter')
	const confirm = view.page.getByRole('button', { name: /^Close and drop \d+ open questions?$/ })
	await expect(confirm).toBeVisible()
	// Keyboard users keep their place: the confirmation takes focus, Cancel gives it back to Close.
	await expect(confirm).toBeFocused()
	await expect(close).toHaveAttribute('aria-expanded', 'true')
	await view.page.getByRole('button', { name: 'Cancel' }).click()
	await expect(confirm).toHaveCount(0)
	await expect(close).toBeFocused()
	await expect(close).toHaveAttribute('aria-expanded', 'false')
	await close.click()
	await confirm.click()
	await expect(view.page.getByRole('button', { name: 'Reopen' })).toBeVisible()
	await expect(toggle).toHaveText(/3 closed/)
	const changes = await page.evaluate(() => window.__topicsFixture?.statusChanges.map(change => ({ ...change })))
	expect(changes).toHaveLength(1)
	expect(changes?.[0]).toMatchObject({ slug: 'udrzba', status: 'done', from: 'active' })
	expect(changes?.[0]?.dropOpen?.length).toBeGreaterThan(0)
	// Every open question went with the close; none is left open on the closed page.
	await expect(view.page.getByRole('button', { name: 'Answer' })).toHaveCount(0)
	await view.page.getByRole('button', { name: 'Reopen' }).click()
	await expect(view.page.getByRole('button', { name: 'Close topic' })).toBeVisible()
	await expect(toggle).toHaveText(/2 closed/)
})

test('paused and snoozed topics fold under "N paused"; Pause opens the snooze menu; a snooze leaves the areas', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	const paused = view.topics.locator('section[aria-label="Paused topics"]')
	const toggle = paused.locator('.topics-closed-toggle')
	await expect(toggle).toHaveText(/2 paused/)
	// A question for Jakub waits on a paused topic: the fold says so.
	await expect(toggle.locator('.topics-fold-attention')).toHaveText('1 question for you')
	await expect(view.topics.locator('.topics-tile[data-slug="web-jvs"]')).toHaveCount(0)
	await toggle.click()
	await expect(paused.locator('.topics-tile[data-slug="web-jvs"] .topics-tile-turn')).toHaveText(
		/^Until \w{3} \d{1,2} \w{3}$/,
	)
	await expect(paused.locator('.topics-tile[data-slug="tally-faktury"] .topics-tile-turn')).toHaveText('Paused')

	await view.topics.locator('.topics-tile[data-slug="udrzba"]').click()
	await view.page.getByRole('button', { name: 'Pause' }).click()
	const menu = page.getByRole('menu')
	await expect(menu.getByRole('menuitem')).toHaveText([
		'Until I resume it',
		/^Tomorrow\s*\w{3} \d{1,2} \w{3}$/,
		/^In 3 days/,
		/^In a week/,
		'Pick a date…',
	])
	await menu.getByRole('menuitem', { name: /^Tomorrow/ }).click()
	await expect(view.page.locator('.topics-page-turn')).toHaveText(/Snoozed until \w{3} \d{1,2} \w{3}$/)
	await expect(view.page.getByRole('button', { name: 'Resume' })).toBeVisible()
	await expect(view.page.getByRole('button', { name: 'Change date' })).toBeVisible()
	await expect(toggle).toHaveText(/3 paused/)
	const snoozes = await page.evaluate(() => window.__topicsFixture?.snoozes.map(change => ({ ...change })))
	expect(snoozes?.map(change => [change.slug, change.from])).toEqual([['udrzba', 'active']])
	const until = new Date(snoozes?.[0]?.until ?? '')
	expect([until.getHours(), until.getMinutes()]).toEqual([8, 0])

	// Pick a date… : a native date field; Resume brings it back to the areas.
	await view.page.getByRole('button', { name: 'Change date' }).click()
	await page.getByRole('menuitem', { name: 'Pick a date…' }).click()
	const field = view.page.getByLabel('Snooze until')
	await expect(view.page.getByRole('button', { name: 'Snooze', exact: true })).toBeDisabled()
	const day = new Date(Date.now() + 10 * 24 * 3600_000)
	const pad = (value: number) => String(value).padStart(2, '0')
	await field.fill(`${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`)
	await view.page.getByRole('button', { name: 'Snooze', exact: true }).click()
	await expect(field).toHaveCount(0)
	await expect.poll(() => page.evaluate(() => window.__topicsFixture?.snoozes.length)).toBe(2)
	await view.page.getByRole('button', { name: 'Resume' }).click()
	await expect(toggle).toHaveText(/2 paused/)
})

test('a decision with its question reads as labelled Question / Decision rows, who decided under them (§9 ruling 139)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	await view.topics.locator('.topics-tile[data-slug="casova-osa"]').click()
	await view.page.getByRole('button', { name: /^Decisions \d+$/ }).click()
	const decisions = view.page.locator('.topics-decision')
	const first = decisions.first()
	await expect(first.locator('.topic-qa-label')).toHaveText(['Question', 'Decision'])
	await expect(first.locator('.topic-qa-question-text')).toHaveText(/Záložky R188/)
	await expect(first.locator('.topic-qa-answer-text')).toHaveText('Ponechat všechno, jak je.')
	await expect(first.locator('.topic-qa-footer')).toHaveText('Jakub · Today · via dispecer')
	await expect(first.locator('.topic-qa-mark')).toHaveCount(0)
	// The Question row sits above the Decision row; both texts start after the label column.
	// One read of every box: the page may still be sliding in, so separate reads could disagree on x.
	const box = await first.evaluate(row => {
		const rect = (selector: string) => (row.querySelector(selector) as Element).getBoundingClientRect()
		const [question, answer, footer] = ['.topic-qa-question-text', '.topic-qa-answer-text', '.topic-qa-footer'].map(
			rect,
		)
		return { question, answer, footer }
	})
	expect(box.question.bottom).toBeLessThanOrEqual(box.answer.top + 0.5)
	expect(Math.abs(box.question.left - box.answer.left)).toBeLessThan(0.5)
	expect(Math.abs(box.footer.left - box.answer.left)).toBeLessThan(0.5)
	const colors = await first.evaluate(row => ({
		question: getComputedStyle(row.querySelector('.topic-qa-question') as Element).color,
		answer: getComputedStyle(row.querySelector('.topic-qa-answer-text') as Element).color,
	}))
	expect(colors.question).not.toBe(colors.answer)
	// An older decision with no question is just its line.
	const legacy = decisions.filter({ hasText: 'Sidesheet S1' })
	await expect(legacy.locator('.topic-qa-question')).toHaveCount(0)
	await expect(legacy.locator('.topic-qa-mark')).toHaveText('✓')
	await expect(legacy.locator('.topic-qa-footer')).toHaveText(/^dispecer · .* · Jakub → agent$/)
	// History: a decision or an answer carries its question in the same rows.
	await view.page.getByRole('button', { name: /^History \d+$/ }).click()
	const event = view.page.locator('.topics-event').first()
	await expect(event.locator('.topic-qa-label')).toHaveText(['Question', 'Decision'])
	await expect(event.locator('.topic-qa-question-text')).toHaveText(/Záložky R188/)
	await page.screenshot({ path: test.info().outputPath('topic-decisions.png') })
})

test('the working-agent indicator keeps a gap before "Agent"', async ({ page }) => {
	const view = await open(page, 'views-topics--tiles')
	const turn = view.topics.locator('.topics-tile[data-slug="helm-temata"] .topics-tile-turn')
	const dots = await turn.locator('.topic-agent-indicator').boundingBox()
	const word = await turn.locator('.topic-agent-text').boundingBox()
	expect(dots && word && word.x - (dots.x + dots.width) >= 2).toBe(true)
})

test('topics waiting on others close their own area under a dim label, say on whom, and move back up when the turn changes (§9 ruling 142)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	// No fold or section of their own: the list's folds are only paused and closed.
	await expect(view.topics.locator('section[aria-label="Topics waiting on others"]')).toHaveCount(0)
	const order = await view.topics
		.locator('section.topics-closed')
		.evaluateAll(sections => sections.map(section => section.getAttribute('aria-label')))
	expect(order).toEqual(['Paused topics', 'Closed topics'])
	// In its area, after the area's other tiles, under "Waiting on others".
	const helm = view.topics.locator('section[aria-label="Helm"]')
	const helmWaiting = helm.locator('section[aria-label="Helm: waiting on others"]')
	await expect(helmWaiting.locator('.topics-waiting-label')).toHaveText('Waiting on others')
	const okena = helmWaiting.locator('.topics-tile[data-slug="okena-native-claude"]')
	await expect(okena.locator('[data-meta="waiting"]')).toHaveText('Waiting on Okena upstream · 1 question')
	await expect(okena.locator('.topics-tile-turn')).toHaveAttribute('data-turn', 'others')
	const helmOrder = await helm
		.locator('.topics-tile')
		.evaluateAll(tiles => tiles.map(tile => tile.getAttribute('data-slug')))
	expect(helmOrder.at(-1)).toBe('okena-native-claude')
	const jvsWaiting = view.topics.locator('section[aria-label="JVS: waiting on others"]')
	await expect(jvsWaiting.locator('.topics-tile[data-slug="balicky-jvs"] [data-meta="waiting"]')).toHaveText(
		'Waiting on review',
	)
	// The others answered and it is Jakub's move again: back up among its area's tiles, the label gone.
	await page.evaluate(() => window.__topicsFixture?.setTurn('okena-native-claude', 'jakub', 'You: 1 question'))
	await expect(helmWaiting).toHaveCount(0)
	await expect(helm.locator('.topics-tile[data-slug="okena-native-claude"] [data-meta="waiting"]')).toHaveCount(0)
	await page.evaluate(() => window.__topicsFixture?.setTurn('balicky-jvs', 'agent', "Agent's move"))
	await expect(jvsWaiting).toHaveCount(0)
	await expect(view.topics.locator('section[aria-label="JVS"] .topics-tile[data-slug="balicky-jvs"]')).toBeVisible()
})

test('a worktree in Human says why: its agent’s last message as Markdown and Show in Okena (Jakub 2026-12-11)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--agent-waiting')
	await expect(view.page).toBeVisible()
	const live = view.page.getByRole('region', { name: 'Live' })
	const waiting = live.locator('.topics-link[data-kind="worktree"][data-waits="true"]')
	await expect(waiting).toHaveCount(1)
	await expect(waiting).toContainText('p6-udrzba-design')
	// Markdown: the table and the bold recommendation, not literal pipes or asterisks.
	await expect(waiting.locator('table tr')).toHaveCount(4)
	await expect(waiting.locator('strong')).toHaveText('Doporučuji B')
	await expect(waiting).not.toContainText('**')
	// The working worktree carries nothing.
	await expect(live.locator('.topics-link[data-kind="worktree"]:not([data-waits]) .topics-link-agent')).toHaveCount(0)
	await waiting.getByRole('button', { name: 'Show in Okena' }).click()
	await expect
		.poll(() => page.evaluate(() => window.__topicsFixture?.reveals ?? []))
		.toEqual([{ profile: 'default', id: 'term-p6-design' }])
	await page.screenshot({ path: test.info().outputPath('agent-waiting.png') })
})

test('a long last message shows its end; an unread one still says the agent waits, never an empty You', async ({
	page,
}) => {
	let view = await open(page, 'views-topics--agent-waiting-long')
	let waiting = view.page.locator('.topics-link[data-waits="true"]')
	await expect(waiting).toContainText('… earlier part in the terminal')
	await expect(waiting).toContainText('Napiš A, B nebo C')
	await expect(waiting).not.toContainText('Krok 1:')
	view = await open(page, 'views-topics--agent-waiting-unread')
	waiting = view.page.locator('.topics-link[data-waits="true"]')
	await expect(waiting.locator('.topics-link-message')).toHaveText('The agent is waiting for you: open its terminal.')
	await expect(waiting.getByRole('button', { name: 'Show in Okena' })).toBeVisible()
	await page.screenshot({ path: test.info().outputPath('agent-waiting-unread.png') })
})

test('Brief me sits on the tile: hover shows it over the age, a click asks once and says so under the tile (§9 ruling 144)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--brief-me')
	const slot = view.topics
		.locator('.topics-tile-slot')
		.filter({ has: page.locator('.topics-tile[data-slug="udrzba"]') })
	const icon = slot.locator('.topics-tile-brief button')
	const age = slot.locator('.topics-tile-age')
	await expect(slot.locator('.topics-tile-brief')).toHaveCSS('opacity', '0')
	await slot.locator('.topics-tile').hover()
	await expect(slot.locator('.topics-tile-brief')).toHaveCSS('opacity', '1')
	await expect(age).toHaveCSS('visibility', 'hidden')
	await expect(icon).toHaveAccessibleName(/^Brief me on Údržba & Servis\. Ask the dispatcher/)
	// The request is held until the test releases it: a second click while it flies sends nothing more.
	await page.evaluate(() => {
		if (window.__topicsFixture) window.__topicsFixture.holdBriefs = true
	})
	await icon.click()
	await expect(slot.locator('.topics-tile-brief-receipt')).toHaveText('Asking the dispatcher…')
	await icon.click()
	await expect(icon).toBeFocused()
	await page.evaluate(() => window.__topicsFixture?.releaseBriefs())
	await expect(slot.locator('.topics-tile-brief-receipt')).toHaveText(
		'Sent to dispatcher: the brief comes in its chat.',
	)
	expect(await page.evaluate(() => window.__topicsFixture?.briefs)).toEqual(['udrzba'])
	// The page has no Brief me button.
	await slot.locator('.topics-tile').click()
	await expect(view.page).toBeVisible()
	await expect(view.page.getByRole('button', { name: /Brief me/ })).toHaveCount(0)
	// Arrows from the icon step tiles as from its tile.
	await page.keyboard.press('Escape')
	await icon.focus()
	await page.keyboard.press('ArrowDown')
	const tiles = view.topics.locator('.topics-tile')
	const index = await tiles.evaluateAll(list => list.findIndex(tile => tile.getAttribute('data-slug') === 'udrzba'))
	await expect(tiles.nth(index + 1)).toBeFocused()
})

test('Brief me off: the icon stays dim, its tooltip and a click say why; nothing is sent', async ({ page }) => {
	const view = await open(page, 'views-topics--brief-me-off')
	const slot = view.topics.locator('.topics-tile-slot').first()
	const icon = slot.locator('.topics-tile-brief button')
	await slot.locator('.topics-tile').hover()
	await expect(icon).toBeEnabled()
	await expect(icon).toHaveClass(/topics-tile-brief-off/)
	await expect(icon).toHaveAttribute('title', /Brief me is off: No dispatcher terminal is set/)
	await icon.click()
	await expect(slot.locator('.topics-tile-brief-receipt')).toHaveText(
		/^No dispatcher terminal is set: run helm dispatcher here/,
	)
	await expect(slot.locator('.topics-tile-brief-receipt')).toHaveAttribute('data-problem', 'true')
	await expect(icon).toHaveCSS('opacity', '0.45')
	// Off never reaches main: nothing is asked.
	expect(await page.evaluate(() => window.__topicsFixture?.briefs)).toEqual([])
})

test('readable ids and search: ⌘K from the terminal, ids typed any way, a question number opens its topic at it (§9 ruling 145)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--tiles')
	const search = view.topics.getByRole('searchbox', { name: 'Find a topic' })
	await expect(search).toHaveAttribute('placeholder', 'Find: HELM·7, Q187 or words')
	// Every tile and the page header carry the id; every question its number.
	await expect(view.topics.locator('.topics-tile[data-slug="udrzba"] .topics-id')).toHaveText('JVS·1')
	await expect(view.topics.locator('.topics-tile[data-slug="topics-vznik"] .topics-id')).toHaveText('HELM·2')

	// ⌘K from the terminal puts the keys in the field.
	await page.locator('.term-holder.active .xterm-screen').click()
	await page.keyboard.press('Meta+k')
	await expect(search).toBeFocused()
	for (const typed of ['HELM·2', 'helm2', 'helm-2', 'helm 2', 'Helm.2']) {
		await search.fill(typed)
		await expect(view.topics.locator('.topics-results .topics-tile').first()).toHaveAttribute(
			'data-slug',
			'topics-vznik',
		)
	}
	await search.press('Enter')
	await expect(view.page.locator('h2')).toHaveText('Jak vznikají témata (Topics)')
	await expect(view.page.locator('.topics-page-id')).toHaveText('HELM·2')
	await page.screenshot({ path: test.info().outputPath('topics-search-id.png') })

	// A question number: its topic, the question marked on the page.
	await search.fill('Q102')
	const hit = view.topics.locator('.topics-results .topics-tile').first()
	await expect(hit).toHaveAttribute('data-slug', 'udrzba')
	await expect(hit.locator('.topics-tile-found')).toContainText('Q102')
	await search.press('Enter')
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')
	const found = view.page.locator('.topics-question[data-found="true"]')
	await expect(found).toHaveCount(1)
	await expect(found).toContainText('Q102')
	await expect(found).toBeInViewport()

	// Enter right after typing waits for the answer to what is typed, never opens the previous list's first hit.
	await search.fill('jvs1')
	await expect(view.topics.locator('.topics-results .topics-tile').first()).toHaveAttribute('data-slug', 'udrzba')
	await search.fill('helm5')
	await search.press('Enter')
	await expect(view.page.locator('h2')).toHaveText('Okena pozná nativní Claude Code')

	// Words without accents; nothing found says so; Esc clears back to the areas.
	await search.fill('faktur')
	await expect(view.topics.locator('.topics-results .topics-tile')).toHaveCount(2)
	await expect(view.topics.locator('.topics-results .topics-area-label')).toHaveText('2 found')
	await search.fill('nic takoveho')
	await expect(view.topics.locator('.topics-results .topics-area-label')).toHaveText('Nothing matches “nic takoveho”')
	await search.press('Escape')
	await expect(search).toHaveValue('')
	await expect(view.topics.locator('.topics-results')).toHaveCount(0)
	await expect(view.topics.locator('.topics-area-label').first()).toHaveText('JVS')

	// ↓ from the field into the tiles, ↑ from the first tile back; `/` from the list goes to the field.
	await search.fill('jvs')
	await expect(view.topics.locator('.topics-results .topics-area-label')).toHaveText(/found$/)
	await search.press('ArrowDown')
	await expect(view.topics.locator('.topics-results .topics-tile').first()).toBeFocused()
	await page.keyboard.press('ArrowUp')
	await expect(search).toBeFocused()
	await search.press('Escape')
	await view.topics.locator('.topics-tile[data-slug="casova-osa"]').focus()
	await page.keyboard.press('/')
	await expect(search).toBeFocused()
})

test('visuals sit beside their question and in the topic list; a thumbnail opens the lightbox, ← → step, Esc returns focus (§9 ruling 147)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--visuals', 1600)
	const question = view.page.locator('.topics-question[data-visuals="beside"]').first()
	await expect(question).toBeVisible()
	const beside = question.locator('.topic-question-visuals')
	await expect(beside.getByRole('button', { name: 'Open image: Varianta B: posunutý warning' })).toBeVisible()
	await expect(beside.getByRole('button', { name: 'Open image: Varianta A: nová žlutá jen pro semafor' })).toBeVisible()
	await expect(beside.getByRole('button', { name: 'Open live page: Storybook: Button tones' })).toBeVisible()
	// A wide page: the visuals are a 280px column right of the question's text, not under it.
	const text = await question.locator('.topics-question-text').boundingBox()
	const column = await beside.boundingBox()
	expect(text && column && column.x >= text.x + text.width).toBe(true)
	expect(Math.round(column?.width ?? 0)).toBe(280)

	// The topic's own visuals: one compact list after For you, never a grid, stage or filmstrip.
	const list = view.page.getByRole('region', { name: 'Visuals' })
	await expect(list.locator('.topics-heading')).toContainText('Visuals')
	await expect(list.locator('.topic-visual-list-row .topic-visual-row-label')).toHaveText([
		'Storybook: Button states',
		'Přehled strojů po callu 4. 12.',
		'Kontrola na stavbě (telefon)',
		'Přihlášení po úpravě hesla',
		'Dev server: přehled strojů',
		'Vercel náhled P6',
	])
	await expect(view.page.locator('.topic-visual-grid, .topic-stage, .topic-filmstrip')).toHaveCount(0)
	// A page off the embed list says so in its row and only opens in the browser.
	const vercel = list.locator('.topic-visual-list-row').filter({ hasText: 'Vercel náhled P6' })
	await expect(vercel.locator('.topic-visual-row-detail')).toContainText('not on the embed list')
	await expect(vercel.getByRole('button', { name: 'Open in browser: Vercel náhled P6' })).toBeVisible()
	await expect(vercel.locator('iframe, webview')).toHaveCount(0)
	await page.screenshot({ path: test.info().outputPath('topic-visuals-beside.png') })

	// The lightbox steps through every image of the page in page order; Esc closes, focus returns to the thumbnail.
	const thumb = beside.getByRole('button', { name: 'Open image: Varianta B: posunutý warning' })
	await thumb.click()
	const lightbox = view.page.getByRole('dialog')
	await expect(lightbox.locator('.topic-lightbox-title')).toHaveText('Varianta B: posunutý warning')
	await expect(lightbox.locator('.topic-lightbox-meta')).toContainText('1 of 5')
	await expect(lightbox.locator('.topic-lightbox-img')).toBeVisible()
	await page.keyboard.press('ArrowRight')
	await expect(lightbox.locator('.topic-lightbox-title')).toHaveText('Varianta A: nová žlutá jen pro semafor')
	await expect(lightbox.locator('.topic-lightbox-meta')).toContainText('2 of 5')
	await page.keyboard.press('Escape')
	await expect(view.page.locator('.topic-lightbox')).toHaveCount(0)
	await expect(thumb).toBeFocused()
	// Esc closed the lightbox only, not the topic page.
	await expect(view.page).toBeVisible()
	// The question reads whole (text, meta and Answer) before what it shows.
	const order = await question.evaluate(node =>
		[...node.children].map(child => child.className).filter(name => /question-(meta|visuals)/.test(name)),
	)
	expect(order).toEqual(['topics-question-meta', 'topic-question-visuals'])
})

test('the lightbox is modal over the topic page only: keys typed in the search field stay there (§9 ruling 147)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--visuals', 1600)
	const thumb = view.page.getByRole('button', { name: 'Open image: Varianta B: posunutý warning' })
	await thumb.click()
	const lightbox = view.page.getByRole('dialog')
	await expect(lightbox.locator('.topic-lightbox-meta')).toContainText('1 of 5')
	// Tab stays inside the lightbox.
	for (let i = 0; i < 8; i++) {
		await page.keyboard.press('Tab')
		expect(await lightbox.evaluate(node => node.contains(document.activeElement))).toBe(true)
	}
	// Focus moved to the column's search field stays there; arrows and Esc there are the field's.
	const search = view.topics.getByRole('searchbox', { name: 'Find a topic' })
	await search.click()
	await expect(search).toBeFocused()
	await search.pressSequentially('jvs')
	await expect(search).toHaveValue('jvs')
	await page.keyboard.press('ArrowLeft')
	await expect(search).toBeFocused()
	await expect(lightbox.locator('.topic-lightbox-meta')).toContainText('1 of 5')
	await expect(view.page.locator('.topic-lightbox')).toHaveCount(1)
})

test('a failed image recovers everywhere it is shown when its Retry reads it (§9 ruling 147)', async ({ page }) => {
	const view = await open(page, 'views-topics--visuals-unreachable', 1600)
	const failing = view.page
		.locator('.topic-beside-image')
		.filter({ has: page.locator('.topic-visual-retry') })
		.first()
	const id = await failing.locator('.topic-visual-thumb').getAttribute('data-visual-thumb')
	// Pinned to that visual: once it recovers it has no Retry, and a filter on Retry would move on to another.
	const item = view.page.locator('.topic-beside-image').filter({ has: page.locator(`[data-visual-thumb="${id}"]`) })
	await expect(item.locator('.topic-visual-img-problem')).toHaveText('Image not loaded')
	// The list's 56×42 thumbnail shows only the glyph; its name says it did not load.
	const compact = view.page.locator('.topic-visual-list-row .topic-visual-img-problem').first()
	await expect(compact).toHaveText('')
	await expect(compact.locator('svg')).toHaveCount(1)
	await expect(view.page.locator('.topic-visual-thumb-row').first()).toHaveAttribute('aria-label', /\(not loaded\)$/)
	await page.evaluate(() => {
		if (window.__topicsFixture) window.__topicsFixture.imagesFail = false
	})
	await item.locator('.topic-visual-retry').click()
	// The thumbnail itself shows the image (its reader is not the Retry's), and Retry leaves.
	await expect(item.locator('.topic-visual-thumb .topic-visual-img')).toBeVisible()
	await expect(item.locator('.topic-visual-img-problem')).toHaveCount(0)
	await expect(item.locator('.topic-visual-retry')).toHaveCount(0)
})

test('a live page beside a question expands over the topic page without reloading its frame; Esc and Collapse return (§9 ruling 147)', async ({
	page,
}) => {
	await page.clock.install()
	const view = await open(page, 'views-topics--visuals', 1600)
	const opener = view.page.getByRole('button', { name: 'Open live page: Storybook: Button tones' })
	const live = view.page.locator('.topic-live[data-preview="true"]').first()
	await expect(live.locator('iframe.topic-live-frame')).toHaveCount(1)
	// A preview is a picture: the frame is no Tab stop and nothing a screen reader enters.
	const frame = live.locator('iframe.topic-live-frame')
	await expect(frame).toHaveAttribute('inert', '')
	await expect(frame).toHaveAttribute('tabindex', '-1')
	await expect(frame).toHaveAttribute('aria-hidden', 'true')
	await page.evaluate(() => {
		const frame = document.querySelector('.topic-live[data-preview="true"] iframe.topic-live-frame')
		;(window as unknown as { __liveFrame?: Element | null }).__liveFrame = frame
	})
	const sameFrame = () =>
		page.evaluate(
			() =>
				(window as unknown as { __liveFrame?: Element | null }).__liveFrame ===
				document.querySelector('.topic-live[data-preview="true"] iframe.topic-live-frame'),
		)

	await opener.click()
	await expect(live).toHaveAttribute('data-expanded', 'true')
	await expect(live).toHaveAttribute('role', 'dialog')
	// It covers the whole topic page.
	const pageBox = await view.page.boundingBox()
	const liveBox = await live.boundingBox()
	expect(pageBox && liveBox && Math.abs(liveBox.width - pageBox.width) <= 1).toBe(true)
	expect(pageBox && liveBox && liveBox.height >= pageBox.height - 1).toBe(true)
	await expect(live.getByRole('button', { name: 'Collapse' })).toBeVisible()
	await expect(live.getByRole('button', { name: 'Open in browser' })).toBeVisible()
	await expect(live.getByRole('button', { name: /^Hide: / })).toBeVisible()
	expect(await sameFrame()).toBe(true)
	// Focus goes to Collapse; Tab cycles inside the expanded page and never reaches the page under it.
	await expect(live.getByRole('button', { name: 'Collapse' })).toBeFocused()
	for (let i = 0; i < 8; i++) {
		await page.keyboard.press('Tab')
		expect(await live.evaluate(node => node.contains(document.activeElement))).toBe(true)
	}
	await live.getByRole('button', { name: 'Collapse' }).focus()
	// The topic page re-renders every 30 s (its ages): focus stays, the page stays expanded.
	await page.clock.fastForward(31_000)
	await page.clock.fastForward(31_000)
	await expect(live).toHaveAttribute('data-expanded', 'true')
	await expect(live.getByRole('button', { name: 'Collapse' })).toBeFocused()
	await page.screenshot({ path: test.info().outputPath('topic-visuals-expanded.png') })
	await page.keyboard.press('Escape')
	await expect(live).not.toHaveAttribute('data-expanded', 'true')
	await expect(view.page).toBeVisible()
	expect(await sameFrame()).toBe(true)
	await expect(opener).toBeFocused()

	await opener.click()
	await expect(live).toHaveAttribute('data-expanded', 'true')
	await live.getByRole('button', { name: 'Collapse' }).click()
	await expect(live).not.toHaveAttribute('data-expanded', 'true')
	expect(await sameFrame()).toBe(true)
})

test('an unreachable live page says so with Retry and Open in browser, never an empty frame (§9 ruling 147)', async ({
	page,
}) => {
	const view = await open(page, 'views-topics--visuals-unreachable', 1600)
	const live = view.page.locator('.topic-live[data-preview="true"]').first()
	await expect(live).toHaveAttribute('data-state', 'unreachable')
	await expect(live.locator('.topic-live-note')).toContainText('Not reachable: nothing answers at')
	// The frame itself is not shown while nothing answers.
	await expect(live.locator('.topic-live-frame')).toBeHidden()
	await live.getByRole('button', { name: /^Open live page/ }).click()
	await expect(live).toHaveAttribute('data-expanded', 'true')
	await expect(live.locator('.topic-live-cover').getByRole('button', { name: 'Retry' })).toBeVisible()
	await expect(live.locator('.topic-live-cover').getByRole('button', { name: 'Open in browser' })).toBeVisible()
	await expect(live.locator('.topic-live-frame')).toBeHidden()
	await page.screenshot({ path: test.info().outputPath('topic-visuals-unreachable.png') })
	await page.keyboard.press('Escape')
	// Images that could not be read say so and offer Retry.
	await expect(view.page.locator('.topic-visual-img-problem').first()).toHaveText('Image not loaded')
	await expect(view.page.locator('.topic-visual-retry').first()).toBeVisible()
})

test('Hide moves a visual into the "N hidden" fold; Show again brings it back (§9 ruling 147)', async ({ page }) => {
	const view = await open(page, 'views-topics--visuals', 1600)
	const list = view.page.getByRole('region', { name: 'Visuals' })
	const fold = list.locator('.topic-visual-hidden-toggle')
	await expect(fold).toHaveText('2 hidden')
	await list.getByRole('button', { name: 'Hide: Kontrola na stavbě (telefon)' }).click()
	await expect
		.poll(() => page.evaluate(() => window.__topicsFixture?.hiddenChanges.map(change => change.hidden)))
		.toEqual([true])
	await expect(list.locator('.topic-visual-list-row').filter({ hasText: 'Kontrola na stavbě' })).toHaveCount(0)
	await expect(fold).toHaveText('3 hidden')
	await fold.click()
	const row = list.locator('.topic-visual-hidden-row').filter({ hasText: 'Kontrola na stavbě (telefon)' })
	await expect(row).toContainText('hidden')
	await row.getByRole('button', { name: 'Show again: Kontrola na stavbě (telefon)' }).click()
	await expect
		.poll(() => page.evaluate(() => window.__topicsFixture?.hiddenChanges.map(change => change.hidden)))
		.toEqual([true, false])
	await expect(list.locator('.topic-visual-list-row').filter({ hasText: 'Kontrola na stavbě' })).toHaveCount(1)
	await expect(fold).toHaveText('2 hidden')
})

/** Writes `line` on the first row of the active terminal's cleared screen; its first cell's point. */
async function writeFirstRow(page: Page, line: string, shown = line): Promise<{ x: number; y: number }> {
	await page.evaluate(data => {
		const fixture = (window as Window & { __helmWorkspaceFixture?: { emitData(id: string, data: string): void } })
			.__helmWorkspaceFixture
		if (!fixture) throw new Error('Missing terminal fixture')
		fixture.emitData('shell', data)
	}, `\x1b[2J\x1b[H${line}`)
	const row = page.locator('.term-holder.active .xterm-rows > div').first()
	await expect(row).toContainText(shown)
	const box = await row.boundingBox()
	if (!box) throw new Error('Missing first terminal row')
	return { x: box.x + 6, y: box.y + box.height / 2 }
}

/** ⌘-click on a terminal link, after a plain click that must do nothing. */
async function commandClick(page: Page, point: { x: number; y: number }) {
	// From another row: xterm asks the link providers again only when the pointer enters another cell.
	await page.mouse.move(point.x, point.y + 60)
	await page.mouse.move(point.x, point.y)
	await expect(page.locator('.term-holder.active .xterm-screen')).toHaveClass(/xterm-cursor-pointer/)
	await page.keyboard.down('Meta')
	await page.mouse.click(point.x, point.y)
	await page.keyboard.up('Meta')
}

test('topic links: Q102, HELM·2, HELM-5 and helm://topic/… in a terminal (text or OSC 8) and from outside open the topic at its question', async ({
	page,
}) => {
	const dialogs: string[] = []
	page.on('dialog', dialog => {
		dialogs.push(dialog.message())
		void dialog.dismiss()
	})
	const view = await open(page, 'views-topics--signals-with-switch')
	await expect(view.signals).toBeVisible()
	const found = view.page.locator('.topics-question[data-found="true"]')
	const closePage = async () => {
		await view.page.focus()
		await page.keyboard.press('Escape')
		await expect(view.page).toHaveCount(0)
	}

	// A bare question number: a plain click does nothing; ⌘-click shows Topics with the topic open at the question.
	let point = await writeFirstRow(page, 'Q102 is waiting for you')
	await page.mouse.click(point.x, point.y)
	await page.waitForTimeout(150)
	await expect(view.signals).toBeVisible()
	await commandClick(page, point)
	await expect(view.topics).toBeVisible()
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')
	await expect(found).toHaveCount(1)
	await expect(found).toContainText('Q102')
	await expect(found).toBeInViewport()
	await page.screenshot({ path: test.info().outputPath('topic-link-question.png') })
	await closePage()

	// A readable id with Helm's separator, and with a hyphen for a code Helm knows.
	point = await writeFirstRow(page, 'HELM·2 je tady')
	await commandClick(page, point)
	await expect(view.page.locator('h2')).toHaveText('Jak vznikají témata (Topics)')
	await closePage()
	point = await writeFirstRow(page, 'HELM-5 taky')
	await commandClick(page, point)
	await expect(view.page.locator('h2')).toHaveText('Okena pozná nativní Claude Code')
	await closePage()

	// The URL text Claude Code prints for a Markdown helm:// link, and an OSC 8 hyperlink to one.
	point = await writeFirstRow(page, 'helm://topic/udrzba/q/102 (from the chat)')
	await commandClick(page, point)
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')
	await expect(found).toContainText('Q102')
	await closePage()
	point = await writeFirstRow(page, '\x1b]8;;helm://topic/topics-vznik\x1b\\vznik tematu\x1b]8;;\x1b\\', 'vznik tematu')
	await commandClick(page, point)
	await expect(view.page.locator('h2')).toHaveText('Jak vznikají témata (Topics)')

	await closePage()

	// An OSC 8 link of a scheme Helm does not open (eza, rg print file://) is no link: Q102 under it still is.
	point = await writeFirstRow(page, '\x1b]8;;file:///tmp/report.md\x1b\\Q102 report\x1b]8;;\x1b\\', 'Q102 report')
	await commandClick(page, point)
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')

	// From outside Helm (main's open-url): an unknown topic or question says so at the top of the list.
	await page.evaluate(() => window.__openTopicLink?.('helm://topic/nope'))
	await expect(view.page).toHaveCount(0)
	await expect(view.topics.getByRole('alert')).toHaveText('Topic “nope” not found.')
	await page.evaluate(() => window.__openTopicLink?.('helm://topic/udrzba/q/999'))
	await expect(view.topics.getByRole('alert')).toHaveText('Question Q999 not found.')
	await page.screenshot({ path: test.info().outputPath('topic-link-unknown.png') })
	await page.evaluate(() => window.__openTopicLink?.('helm://topic/JVS%C2%B71/q/102'))
	await expect(view.page.locator('h2')).toHaveText('Údržba & Servis')
	await expect(found).toContainText('Q102')
	await expect(view.topics.getByRole('alert')).toHaveCount(0)
	expect(dialogs).toEqual([])
})
