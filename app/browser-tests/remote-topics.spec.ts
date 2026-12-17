// Topics in Helm Remote over the in-memory fixture host (topics-fixture.ts): the production
// RemoteWorkspace, its controller and the pushed topic page with its desktop split (D29 phone B).
// Fixture proof, not a daemon or a physical phone.
import { type Page, expect, test } from '@playwright/test'
import { openRemoteDestination } from './remote-navigation.js'

const PHONE = { width: 390, height: 844 }
const NARROW = { width: 320, height: 640 }
const DESKTOP = { width: 1280, height: 844 }
const UDRZBA = 'Údržba & Servis'

const story = (id: string) => `/iframe.html?id=views-helm-remote-topics--${id}&viewMode=story`

async function answers(page: Page) {
	return page.evaluate(() => window.__remoteTopicsFixture?.answers.map(answer => ({ ...answer })) ?? [])
}

async function noHorizontalScroll(page: Page) {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
	expect(overflow).toBeLessThanOrEqual(0)
}

test('the drawer offers Topics; tiles group by area and carry whose move', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles').replace('tiles', 'tiles&args=destination:sessions'))
	await page.locator('.remote-navigation-trigger:visible').click()
	const items = page.getByRole('dialog', { name: 'Navigation' }).getByRole('navigation', { name: 'Remote sections' })
	await expect(items.getByRole('button')).toHaveText(['Topics', 'Sessions', 'Usage'])
	await items.getByRole('button', { name: 'Topics' }).click()
	const topics = page.getByRole('region', { name: 'Topics' })
	await expect(topics.getByRole('heading', { name: 'Topics' })).toBeVisible()
	await expect(topics.getByRole('region', { name: 'JVS' })).toBeVisible()
	const tile = topics.locator('[data-topic-tile="udrzba"]')
	await expect(tile).toContainText(UDRZBA)
	await expect(tile).toHaveAttribute('data-turn', 'jakub')
	await expect(tile.locator('[data-attention]')).toHaveText('3 questions for you')
	await expect(tile.locator('.remote-topic-tile-meta [data-meta]')).toHaveCount(1)
	await expect(tile).toHaveAccessibleName(/You's move.*3 questions for you/)
	await noHorizontalScroll(page)
	await page.setViewportSize(NARROW)
	await noHorizontalScroll(page)
})

test('a tile pushes the topic; history is hidden behind its entry at the bottom; Back returns to the tile', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	const tile = topics.locator('[data-topic-tile="udrzba"]')
	await tile.click()
	const topic = topics.getByRole('region', { name: UDRZBA })
	await expect(topic.getByRole('heading', { name: UDRZBA })).toBeFocused()
	// The tiles leave the screen on a phone.
	await expect(topics.locator('.remote-topics-list')).toBeHidden()
	await expect(topic.getByRole('region', { name: 'For you' }).locator('.remote-topic-questions > li')).toHaveCount(3)
	await expect(topic.getByRole('region', { name: 'Waiting on others' })).toBeVisible()
	// Decisions are folded on load behind their heading with its count (§9 ruling 136).
	await expect(
		topic.getByRole('region', { name: 'Decisions' }).getByRole('button', { name: /^Decisions \d+$/ }),
	).toHaveAttribute('aria-expanded', 'false')
	// No Overview / History switch: history closes the page, hidden on load behind a 44px entry (§9 ruling 141).
	await expect(topic.getByRole('tab')).toHaveCount(0)
	const history = topic.getByRole('region', { name: 'History' })
	await expect(history.locator('.remote-topic-events > li')).toHaveCount(0)
	const entry = history.getByRole('button', { name: /^History \d+$/ })
	await expect(entry).toHaveAttribute('aria-expanded', 'false')
	expect((await entry.boundingBox())?.height).toBeGreaterThanOrEqual(44)
	const body = history.locator(`[id="${await entry.getAttribute('aria-controls')}"]`)
	await expect(body).toHaveCount(1)
	await expect(body).toBeHidden()
	await entry.click()
	await expect(body).toBeVisible()
	await history.getByRole('button', { name: 'Decisions' }).click()
	await expect(history.locator('.remote-topic-events li').first()).toContainText('Decision')
	await page.screenshot({ path: test.info().outputPath('topic-history.png') })
	await page.goBack()
	await expect(topics.locator('.remote-topics-list')).toBeVisible()
	await expect(tile).toBeFocused()
	await tile.click()
	await page.keyboard.press('Escape')
	await expect(tile).toBeFocused()
})

test('answering a question sends it once and the question leaves For you', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('topic'))
	const topic = page.getByRole('region', { name: UDRZBA })
	const forYou = topic.getByRole('region', { name: 'For you' })
	await expect(forYou.locator('.remote-topic-questions > li')).toHaveCount(3)
	await page.screenshot({ path: test.info().outputPath('topic-overview.png') })
	const first = forYou.locator('[data-question="101"]')
	await first.getByRole('button', { name: 'Answer' }).click()
	const field = first.getByRole('textbox', { name: 'Your answer' })
	await expect(field).toBeFocused()
	await field.fill('Nová barva jen pro semafor')
	await field.press('Meta+Enter')
	await expect(forYou.locator('.remote-topic-questions > li')).toHaveCount(2)
	const sent = await answers(page)
	expect(sent).toHaveLength(1)
	expect(sent[0]).toMatchObject({ slug: 'udrzba', questionId: 101, text: 'Nová barva jen pro semafor' })
})

test('a stale answer says so; an unknown one is never retried', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('stale'))
	let forYou = page.getByRole('region', { name: UDRZBA }).getByRole('region', { name: 'For you' })
	await forYou.locator('[data-question="101"]').getByRole('button', { name: 'Answer' }).click()
	await forYou.getByRole('textbox', { name: 'Your answer' }).fill('a')
	await forYou.getByRole('button', { name: 'Send' }).click()
	await expect(forYou.locator('.remote-topic-questions > li')).toHaveCount(2)
	await page.goto(story('unknown'))
	forYou = page.getByRole('region', { name: UDRZBA }).getByRole('region', { name: 'For you' })
	const first = forYou.locator('[data-question="101"]')
	await first.getByRole('button', { name: 'Answer' }).click()
	await first.getByRole('textbox', { name: 'Your answer' }).fill('b')
	await first.getByRole('button', { name: 'Send' }).click()
	await expect(first.getByRole('status')).toHaveText('Not confirmed. Check the topic before answering again.')
	await expect(first.getByRole('button', { name: 'Send' })).toBeDisabled()
	expect(await answers(page)).toHaveLength(1)
	// Once Jakub has checked, he may answer again; nothing was sent by itself.
	await first.getByRole('button', { name: 'Answer again' }).click()
	await expect(first.getByRole('status')).toHaveCount(0)
	await expect(first.getByRole('button', { name: 'Send' })).toBeEnabled()
	expect(await answers(page)).toHaveLength(1)
})

test('on a phone Jakub writes what should happen under Next: a note, a decision, a refusal (§9 ruling 143)', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('topic'))
	const topic = page.getByRole('region', { name: UDRZBA })
	const writer = topic.getByRole('region', { name: 'What should happen' })
	await expect(topic.locator('.remote-topic-facts + .remote-topic-writer')).toHaveCount(1)
	const field = writer.getByRole('textbox', { name: 'What should happen' })
	await expect(writer.getByRole('button', { name: 'Send' })).toBeDisabled()
	await field.fill('Nejdřív P1.')
	await expect(writer.getByRole('status')).toHaveText('')
	await writer.getByRole('button', { name: 'Send' }).click()
	await expect(writer.getByRole('status')).toHaveText('Sent. It is in History as your note.')
	await expect(field).toHaveValue('')
	// The disabled button dropped focus while sending: it comes back to the field.
	await expect(field).toBeFocused()
	await field.fill(Array.from({ length: 13 }, (_, i) => `- ${i + 1}`).join('\n'))
	await expect(writer.getByText('A decision keeps at most 12 lines.')).toBeVisible()
	await expect(writer.getByRole('button', { name: 'Save as decision' })).toBeDisabled()
	await field.fill('Semafor bez nové barvy.')
	await writer.getByRole('button', { name: 'Save as decision' }).click()
	await expect(writer.getByRole('status')).toHaveText('Saved under Decisions as yours.')
	await topic.getByRole('button', { name: /^Decisions \d+$/ }).click()
	await expect(topic.getByRole('region', { name: 'Decisions' })).toContainText('Semafor bez nové barvy.')
	const writes = await page.evaluate(() => window.__remoteTopicsFixture?.writes.map(write => ({ ...write })) ?? [])
	expect(writes.map(({ text, as }) => ({ text, as }))).toEqual([
		{ text: 'Nejdřív P1.', as: 'note' },
		{ text: 'Semafor bez nové barvy.', as: 'decision' },
	])
	await noHorizontalScroll(page)
	await page.goto(story('read-only'))
	await expect(
		page.getByRole('region', { name: UDRZBA }).getByRole('region', { name: 'What should happen' }),
	).toHaveCount(0)
})

test('a not-confirmed write is never sent again until Jakub checks', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('unknown'))
	const writer = page.getByRole('region', { name: UDRZBA }).getByRole('region', { name: 'What should happen' })
	await writer.getByRole('textbox', { name: 'What should happen' }).fill('Jednou.')
	await writer.getByRole('button', { name: 'Send' }).click()
	await expect(writer.getByRole('status')).toHaveText('Not confirmed. Check the topic’s history before sending again.')
	await expect(writer.getByRole('button', { name: 'Send' })).toBeDisabled()
	await writer.getByRole('button', { name: 'Checked' }).click()
	await expect(writer.getByRole('status')).toHaveText('')
	await expect(writer.getByRole('textbox', { name: 'What should happen' })).toBeFocused()
	await expect(writer.getByRole('button', { name: 'Send' })).toBeEnabled()
	expect(await page.evaluate(() => window.__remoteTopicsFixture?.writes.length)).toBe(1)
})

test('read-only devices get no Answer; from 800px the tiles stay beside the topic', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('read-only'))
	const topic = page.getByRole('region', { name: UDRZBA })
	await expect(topic.getByRole('region', { name: 'For you' }).locator('.remote-topic-questions > li')).toHaveCount(3)
	await expect(topic.getByRole('button', { name: 'Answer' })).toHaveCount(0)
	await page.setViewportSize(DESKTOP)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	await expect(topics.getByRole('heading', { name: 'Choose a topic' })).toBeVisible()
	await topics.locator('[data-topic-tile="udrzba"]').click()
	await expect(topics.locator('.remote-topics-list')).toBeVisible()
	await expect(topics.locator('[data-topic-tile="udrzba"]')).toHaveAttribute('aria-current', 'true')
	const list = await topics.locator('.remote-topics-list').boundingBox()
	expect(list?.width).toBe(320)
	await page.screenshot({ path: test.info().outputPath('topics-split.png') })
})

test('an empty host says how topics arrive; a host without Topics has no Topics item', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('empty'))
	await expect(page.getByText('No topics. The dispatcher adds them with helm topic add.')).toBeVisible()
	await page.goto(story('unsupported'))
	await page.locator('.remote-navigation-trigger:visible').click()
	const items = page.getByRole('dialog', { name: 'Navigation' }).getByRole('navigation', { name: 'Remote sections' })
	await expect(items.getByRole('button')).toHaveText(['Sessions', 'Usage'])
	await page.keyboard.press('Escape')
	await openRemoteDestination(page, 'Usage')
})

test('a long Markdown state folds on a phone; Show all is a touch target; no sideways scroll', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('long-state'))
	const state = page.locator('.remote-topic-md-state')
	await expect(state.locator('ul li')).toHaveCount(9)
	await expect(state).toHaveAttribute('data-overflows', 'true')
	const toggle = state.getByRole('button', { name: 'Show all' })
	const box = await toggle.boundingBox()
	expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
	await noHorizontalScroll(page)
	await page.screenshot({ path: test.info().outputPath('long-state-phone.png') })
	await toggle.click()
	await expect(state.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
	await page.goto(story('markdown-history'))
	await expect(page.getByRole('region', { name: 'History' })).toBeVisible()
	await page
		.getByRole('region', { name: 'History' })
		.getByRole('button', { name: /^History \d+$/ })
		.click()
	const anchor = page.locator('.remote-topic-event-text a[href="https://github.com/neumie/helm/pull/61"]')
	await expect(anchor).toHaveAttribute('target', '_blank')
	await expect(anchor).toHaveAttribute('rel', 'noopener noreferrer')
	await noHorizontalScroll(page)
})

test('Remote opens on Topics, first in the drawer; without Topics it opens on the conversations', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('opens-on-topics'))
	await expect(page.getByRole('region', { name: 'Topics' }).getByRole('heading', { name: 'Topics' })).toBeVisible()
	await page.locator('.remote-navigation-trigger:visible').click()
	const items = page.getByRole('dialog', { name: 'Navigation' }).getByRole('navigation', { name: 'Remote sections' })
	await expect(items.getByRole('button')).toHaveText(['Topics', 'Sessions', 'Usage'])
	await expect(items.getByRole('button', { name: 'Topics' })).toHaveAttribute('aria-current', 'page')
	await page.goto(story('opens-on-sessions-without-topics'))
	await expect(page.getByPlaceholder('Search live conversations')).toBeVisible()
	await expect(page.getByRole('region', { name: 'Topics' })).toHaveCount(0)
})

test('references on a phone: question links under the question; the topic has no References section (Jakub 2026-12-17)', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('topic'))
	const topic = page.getByRole('region', { name: 'Topics' }).getByRole('region', { name: UDRZBA })
	await expect(topic.getByRole('region', { name: 'For you' })).toBeVisible()
	// The host still sends the topic's web references; the page shows none of them.
	await expect(topic.getByRole('region', { name: 'References' })).toHaveCount(0)
	await expect(topic.getByRole('link', { name: 'Storybook: všechny návrhy P6' })).toHaveCount(0)
	await expect(topic).not.toContainText('projects/jvs')
	await expect(topic).not.toContainText('Call s JVS')
	const links = topic.getByRole('list', { name: 'Links for this question' }).first()
	await expect(links.getByRole('link')).toHaveText(['Storybook: P6 semafor, varianty žluté', 'PR #1043 (náhled P6)'])
	for (const link of await links.getByRole('link').all()) {
		await expect(link).toHaveAttribute('target', '_blank')
		await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
		await link.scrollIntoViewIfNeeded()
		const box = await link.locator('xpath=..').boundingBox()
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
		// The whole row is the link's hit area, not only the underlined label.
		const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('a')?.textContent ?? null, {
			x: (box?.x ?? 0) + (box?.width ?? 0) - 4,
			y: (box?.y ?? 0) + 4,
		})
		expect(hit).toBe(await link.textContent())
	}
	await noHorizontalScroll(page)
	await page.screenshot({ path: test.info().outputPath('references.png'), fullPage: true })
})

test('on a phone Decisions start folded behind a 44px row; a topic unfolded stays so while the app is open', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	await topics.locator('[data-topic-tile="udrzba"]').click()
	const topic = topics.getByRole('region', { name: UDRZBA })
	const decisions = topic.getByRole('region', { name: 'Decisions' })
	const entry = decisions.getByRole('button', { name: /^Decisions \d+$/ })
	await expect(entry).toHaveAttribute('aria-expanded', 'false')
	expect((await entry.boundingBox())?.height).toBeGreaterThanOrEqual(44)
	await expect(decisions.locator('.remote-topic-decision')).toHaveCount(0)
	const controls = await entry.getAttribute('aria-controls')
	expect(controls).toBeTruthy()
	await expect(page.locator(`[id="${controls}"]`)).toBeHidden()
	await entry.scrollIntoViewIfNeeded()
	await page.screenshot({ path: test.info().outputPath('phone-decisions-folded.png') })
	await entry.click()
	await expect(entry).toHaveAttribute('aria-expanded', 'true')
	await expect(decisions.locator('.remote-topic-decision').first()).toBeVisible()
	await entry.scrollIntoViewIfNeeded()
	await page.screenshot({ path: test.info().outputPath('phone-decisions-open.png') })
	await noHorizontalScroll(page)
	// Another topic starts folded; back on the first it is still unfolded (memory only, while the app is open).
	await page.goBack()
	await topics.locator('[data-topic-tile="casova-osa"]').click()
	const other = topics.getByRole('region', { name: 'Decisions' }).getByRole('button', { name: /^Decisions \d+$/ })
	await expect(other).toHaveAttribute('aria-expanded', 'false')
	await page.goBack()
	await topics.locator('[data-topic-tile="udrzba"]').click()
	await expect(
		topics.getByRole('region', { name: UDRZBA }).getByRole('button', { name: /^Decisions \d+$/ }),
	).toHaveAttribute('aria-expanded', 'true')
	// Nothing of it is stored: a fresh load starts folded again.
	expect(await page.evaluate(() => window.localStorage.getItem('helm.topics.decisionsOpen'))).toBeNull()
	await page.reload()
	await page.getByRole('region', { name: 'Topics' }).locator('[data-topic-tile="udrzba"]').click()
	await expect(
		page
			.getByRole('region', { name: 'Topics' })
			.getByRole('region', { name: UDRZBA })
			.getByRole('button', { name: /^Decisions \d+$/ }),
	).toHaveAttribute('aria-expanded', 'false')
})

test('the phone shows a working agent as one short word; closed topics fold; Close and Reopen from the page', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	const helm = topics.locator('[data-topic-tile="helm-temata"] .remote-topic-tile-head .remote-topic-tile-turn')
	await expect(helm).toHaveText('Agent')
	await expect(helm).toHaveAttribute('title', 'Agent working · Helm Témata')
	await expect(helm.locator('.activity-indicator')).toBeVisible()
	await expect(topics.locator('[data-topic-tile="akce-temat"] .remote-topic-tile-turn')).toHaveText(/Unknown/)
	const toggle = topics.locator('section[aria-label="Closed topics"] .remote-topic-closed-toggle')
	await expect(toggle).toHaveText(/2 closed/)
	const pausedToggle = topics.locator('section[aria-label="Paused topics"] .remote-topic-closed-toggle')
	await expect(pausedToggle).toHaveText(/2 paused/)
	await expect(pausedToggle.locator('.remote-topic-fold-attention')).toHaveText('1 question for you')
	await expect(topics.locator('[data-topic-tile="web-jvs"]')).toHaveCount(0)
	await pausedToggle.click()
	await expect(topics.locator('[data-topic-tile="web-jvs"] .remote-topic-tile-turn')).toHaveText(/^Until /)
	await pausedToggle.click()
	await expect(topics.locator('[data-topic-tile="remote-signals"]')).toHaveCount(0)
	await toggle.click()
	await expect(topics.locator('[data-topic-tile="remote-signals"]')).toBeVisible()
	await toggle.click()
	await noHorizontalScroll(page)

	await topics.locator('[data-topic-tile="udrzba"]').click()
	const topic = topics.getByRole('region', { name: UDRZBA })
	// Open questions: Close asks first, and only the confirmation drops them (§9 ruling 146).
	await topic.getByRole('button', { name: 'Close topic' }).click()
	const confirm = topic.getByRole('button', { name: /^Close and drop \d+ open questions?$/ })
	await expect(confirm).toBeVisible()
	await noHorizontalScroll(page)
	await confirm.click()
	await expect(topic.getByRole('button', { name: 'Reopen' })).toBeVisible()
	const changes = await page.evaluate(() =>
		window.__remoteTopicsFixture?.statusChanges.map(change => [
			change.slug,
			change.status,
			change.from,
			change.dropOpen,
		]),
	)
	expect(changes).toHaveLength(1)
	expect(changes?.[0]?.slice(0, 3)).toEqual(['udrzba', 'done', 'active'])
	expect((changes?.[0]?.[3] as number[] | undefined)?.length).toBeGreaterThan(0)
	await topic.getByRole('button', { name: 'Reopen' }).click()
	await expect(topic.getByRole('button', { name: 'Pause' })).toBeVisible()
	await noHorizontalScroll(page)
	// Pause opens the snooze menu; In a week snoozes it and it leaves the areas for the paused fold.
	await topic.getByRole('button', { name: 'Pause' }).click()
	await page.getByRole('menuitem', { name: /^In a week/ }).click()
	await expect(topic.getByRole('button', { name: 'Resume' })).toBeVisible()
	const last = await page.evaluate(() => window.__remoteTopicsFixture?.statusChanges.at(-1))
	expect([last?.status, last?.from, typeof last?.until]).toEqual(['paused', 'active', 'string'])
	await noHorizontalScroll(page)
})

test('on a phone a decision with its question reads as labelled rows and who decided (§9 ruling 139)', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	await topics.locator('[data-topic-tile="casova-osa"]').click()
	const decisions = topics.getByRole('region', { name: 'Decisions' })
	await decisions.getByRole('button', { name: /^Decisions \d+$/ }).click()
	const first = decisions.locator('.remote-topic-decision').first()
	await expect(first.locator('.topic-qa-label')).toHaveText(['Question', 'Decision'])
	await expect(first.locator('.topic-qa-question-text')).toHaveText(/Záložky R188/)
	await expect(first.locator('.topic-qa-answer-text')).toHaveText('Ponechat všechno, jak je.')
	await expect(first.locator('.topic-qa-footer')).toHaveText('Jakub · Today · via dispecer')
	// The working agent keeps a gap before its word.
	await page.goBack()
	const tile = topics.locator('[data-topic-tile="helm-temata"]')
	const dots = await tile.locator('.topic-agent-indicator').boundingBox()
	const word = await tile.locator('.topic-agent-text').boundingBox()
	expect(dots && word && word.x - (dots.x + dots.width) >= 2).toBe(true)
	await noHorizontalScroll(page)
	await page.screenshot({ path: test.info().outputPath('phone-decisions.png') })
})

test('topics waiting on others close their own area under a dim label and say on whom (§9 ruling 142)', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('tiles'))
	const topics = page.getByRole('region', { name: 'Topics' })
	await expect(topics.locator('section.remote-topic-closed')).toHaveCount(2)
	await expect(topics.locator('section[aria-label="Topics waiting on others"]')).toHaveCount(0)
	const order = await topics
		.locator('section.remote-topic-closed')
		.evaluateAll(sections => sections.map(section => section.getAttribute('aria-label')))
	expect(order).toEqual(['Paused topics', 'Closed topics'])
	const helm = topics.locator('section[aria-label="Helm"]')
	await expect(helm.locator('.remote-topic-waiting-label')).toHaveText('Waiting on others')
	const waiting = helm.getByRole('list', { name: 'Helm: waiting on others' })
	await expect(waiting.locator('[data-topic-tile="okena-native-claude"] [data-meta="waiting"]')).toHaveText(
		'Waiting on Okena upstream · 1 question',
	)
	const helmOrder = await helm
		.locator('[data-topic-tile]')
		.evaluateAll(tiles => tiles.map(tile => tile.getAttribute('data-topic-tile')))
	expect(helmOrder.at(-1)).toBe('okena-native-claude')
	await expect(
		topics
			.getByRole('list', { name: 'JVS: waiting on others' })
			.locator('[data-topic-tile="balicky-jvs"] [data-meta="waiting"]'),
	).toHaveText('Waiting on review')
	await noHorizontalScroll(page)
	await page.setViewportSize(NARROW)
	await noHorizontalScroll(page)
})

test('a worktree in Human says why on the phone: its agent’s last message as Markdown and Open Okena', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('agent-waiting'))
	const topic = page.getByRole('region', { name: 'Topics' }).getByRole('region', { name: UDRZBA })
	const live = topic.getByRole('region', { name: 'Live' })
	const agent = live.locator('.remote-topic-agent')
	await expect(agent).toHaveCount(1)
	await expect(agent.locator('table tr')).toHaveCount(4)
	await expect(agent.locator('strong')).toHaveText('Doporučuji B')
	const okena = agent.getByRole('link', { name: 'Open Okena' })
	await expect(okena).toHaveAttribute('href', 'https://okena.example.ts.net:8443/')
	await expect(okena).toHaveAttribute('target', '_blank')
	await expect(okena).toHaveAttribute('rel', 'noopener noreferrer')
	expect((await okena.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
	await noHorizontalScroll(page)
	await page.screenshot({ path: test.info().outputPath('agent-waiting.png'), fullPage: true })
	// Unread and no Okena address: it still says the agent waits.
	await page.goto(story('agent-waiting-unread'))
	const unread = page
		.getByRole('region', { name: 'Topics' })
		.getByRole('region', { name: UDRZBA })
		.locator('.remote-topic-agent')
	await expect(unread).toHaveText('The agent is waiting for you: open its terminal.')
	await expect(unread.getByRole('link')).toHaveCount(0)
})

test('visuals on a phone: thumbnails from blob URLs, question images under the question, pages as links, the viewer', async ({
	page,
}) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('visuals'))
	const topic = page.getByRole('region', { name: UDRZBA })
	const visuals = topic.getByRole('region', { name: 'Visuals' })
	await expect(visuals.getByRole('heading', { name: /Visuals/ })).toBeVisible()
	// The topic's own two screenshots in the grid, each a real decoded blob: image.
	const thumbs = visuals.locator('.remote-topic-visual-grid .remote-topic-thumb')
	await expect(thumbs).toHaveCount(2)
	await expect(thumbs.locator('img')).toHaveCount(2)
	for (const img of await thumbs.locator('img').all()) {
		await expect(img).toHaveAttribute('src', /^blob:/)
		await expect.poll(() => img.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
	}
	// Live pages: a tailnet Storybook as a new-tab link, a page on the Mac as dim text with no link.
	const pages = visuals.getByRole('list', { name: 'Live pages' })
	const storybook = pages.getByRole('link', { name: 'Storybook: P6 semafor' })
	await expect(storybook).toHaveAttribute('target', '_blank')
	await expect(storybook).toHaveAttribute('rel', 'noopener noreferrer')
	await expect(pages).toContainText('Live page on the Mac')
	await expect(pages.getByRole('link')).toHaveCount(1)
	// The semafor variants sit under the question they illustrate.
	const question = topic.getByRole('region', { name: 'For you' }).locator('.remote-topic-questions > li').first()
	const small = question.getByRole('list', { name: 'Images for this question' }).getByRole('button')
	await expect(small).toHaveCount(2)
	await expect(question.locator('img')).toHaveCount(2)
	const box = await thumbs.first().boundingBox()
	expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
	await noHorizontalScroll(page)

	// The viewer: full screen, steps with the arrows and a swipe, Escape returns focus to the thumbnail.
	await small.first().click()
	await expect(page.getByRole('dialog', { name: 'Varianta B: posunutý warning' })).toBeVisible()
	// Its accessible name follows the image shown; the dialog itself stays.
	const viewer = page.locator('dialog.remote-topic-lightbox')
	await expect(viewer.getByRole('button', { name: 'Close' })).toBeFocused()
	await expect(viewer).toContainText('1 of 2')
	const shown = await viewer.boundingBox()
	expect(shown?.width).toBe(PHONE.width)
	expect(shown?.height).toBe(PHONE.height)
	await expect(viewer.locator('img')).toHaveAttribute('src', /^blob:/)
	await viewer.getByRole('button', { name: 'Next image' }).click()
	await expect(viewer).toContainText('2 of 2')
	await expect(viewer.locator('.remote-topic-lightbox-label')).toHaveText('Varianta A: nová žlutá jen pro semafor')
	await page.keyboard.press('ArrowRight')
	await expect(viewer).toContainText('1 of 2')
	const stage = viewer.locator('.remote-topic-lightbox-stage')
	const area = await stage.boundingBox()
	if (!area) throw new Error('no stage')
	const y = area.y + area.height / 2
	await stage.dispatchEvent('pointerdown', { isPrimary: true, pointerId: 7, clientX: area.x + 300, clientY: y })
	await stage.dispatchEvent('pointerup', { isPrimary: true, pointerId: 7, clientX: area.x + 120, clientY: y + 4 })
	await expect(viewer).toContainText('2 of 2')
	await page.keyboard.press('Escape')
	await expect(viewer).toBeHidden()
	await expect(small.first()).toBeFocused()
	await expect(topic.getByRole('heading', { name: UDRZBA })).toBeVisible()

	// Leaving the topic revokes every blob: URL.
	const urls = await topic.locator('img').evaluateAll(images => images.map(image => (image as HTMLImageElement).src))
	await topic.getByRole('button', { name: 'Back to topics' }).click()
	await expect(page.locator('[data-topic-tile="udrzba"]')).toBeVisible()
	for (const url of urls) {
		const alive = await page.evaluate(
			async source =>
				fetch(source).then(
					() => true,
					() => false,
				),
			url,
		)
		expect(alive, url).toBe(false)
	}
})

test('a visual that could not be read offers Retry, never a broken image', async ({ page }) => {
	await page.setViewportSize(PHONE)
	await page.goto(story('visuals-failed'))
	const visuals = page.getByRole('region', { name: UDRZBA }).getByRole('region', { name: 'Visuals' })
	const retry = visuals.getByRole('button', { name: /not loaded\. Retry/ })
	await expect(retry).toHaveCount(2)
	await expect(visuals.locator('img')).toHaveCount(0)
	await retry.first().click()
	await expect(visuals.getByRole('button', { name: /not loaded\. Retry/ })).toHaveCount(2)
})
