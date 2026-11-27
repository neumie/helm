import { type Page, expect, test } from '@playwright/test'
import type { SignalsFixture } from '../src/renderer/signals/signals-fixtures'

declare global {
	interface Window {
		__signalsFixture?: SignalsFixture
		__slideOverExits?: SlideOverExit[]
	}
}

// The agent detail slide-over closes the way it opened, in reverse (design §3.25, §2.5): every way
// it closes keeps its last render on screen, inert and still showing the same thread, while it slides
// back out on the exit clock; then it is gone. Reduced motion closes it at once.

type SlideOverExit = {
	signalId: string | null
	kind: string | null
	inert: boolean
	animation: string
	pointerEvents: string
	startedAt: number
	removedAt: number | null
}

const story = (id: string) => `/iframe.html?id=${id}&viewMode=story`

async function open(page: Page, id: string) {
	await page.setViewportSize({ width: 1400, height: 820 })
	await page.goto(story(id))
	const signals = page.locator('section.signals')
	await expect(signals).toBeVisible()
	await expect.poll(() => page.evaluate(() => Boolean(window.__signalsFixture))).toBe(true)
	// Records every slide-over that starts closing: what it shows, then when it leaves the DOM.
	await page.evaluate(() => {
		const exits: SlideOverExit[] = []
		window.__slideOverExits = exits
		const watched = new Map<Element, SlideOverExit>()
		new MutationObserver(() => {
			for (const node of document.querySelectorAll('.signals-detail[data-layout="slide-over"][data-closing]')) {
				if (watched.has(node)) continue
				const style = getComputedStyle(node)
				const exit: SlideOverExit = {
					signalId: node.getAttribute('data-signal-id'),
					kind: node.querySelector('.signals-title-kind')?.textContent ?? null,
					inert: (node as HTMLElement).inert,
					animation: `${style.animationName} ${style.animationDuration}`,
					pointerEvents: style.pointerEvents,
					startedAt: performance.now(),
					removedAt: null,
				}
				watched.set(node, exit)
				exits.push(exit)
			}
			for (const [node, exit] of watched) {
				if (exit.removedAt === null && (!node.isConnected || !node.hasAttribute('data-closing')))
					exit.removedAt = performance.now()
			}
		}).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-closing'] })
	})
	return {
		signals,
		row: (id: number) => signals.locator(`.signals-tr[data-signal-id="${id}"]`),
		detail: page.locator('.signals-detail'),
	}
}

const exits = (page: Page) => page.evaluate(() => window.__slideOverExits ?? [])

/** The one exit since `from`: it showed `signalId` while it slid out on the exit clock, then left. */
async function expectExit(page: Page, from: number, signalId: string | null) {
	await expect.poll(async () => (await exits(page)).slice(from).every(exit => exit.removedAt !== null)).toBe(true)
	const recorded = (await exits(page)).slice(from)
	expect(recorded).toHaveLength(1)
	const [exit] = recorded
	if (!exit || exit.removedAt === null) throw new Error('no exit')
	expect(exit.signalId).toBe(signalId)
	expect(exit.inert).toBe(true)
	expect(exit.pointerEvents).toBe('none')
	expect(exit.animation).toBe('signals-slide-out 0.12s')
	// It stayed for its 120 ms slide (animationend), not one frame and not the 400 ms fallback.
	expect(exit.removedAt - exit.startedAt).toBeGreaterThan(80)
	expect(exit.removedAt - exit.startedAt).toBeLessThan(380)
}

test('every way the slide-over closes slides it out showing its last thread', async ({ page }) => {
	const view = await open(page, 'views-signals-detail--click-a-row')

	// A second click on its row.
	await view.row(505).click()
	await expect(view.detail).toBeVisible()
	await expect(view.detail).not.toHaveAttribute('data-closing')
	await view.row(505).click()
	await expectExit(page, 0, '505')
	await expect(view.detail).toHaveCount(0)

	// Esc, with the keys in the list.
	await page.keyboard.press('Enter')
	await expect(view.detail).toBeVisible()
	await page.keyboard.press('Escape')
	await expectExit(page, 1, '505')
	await expect(view.detail).toHaveCount(0)
	await expect(view.signals).toBeFocused()

	// Its own close button.
	await view.row(505).click()
	await view.detail.getByRole('button', { name: 'Back to Signals' }).click()
	await expectExit(page, 2, '505')

	// A press into a terminal: the terminal takes it (the closing panel lets it through).
	await view.row(505).click()
	const terms = await page.locator('#terms').boundingBox()
	const panel = await view.detail.boundingBox()
	if (!terms || !panel) throw new Error('not laid out')
	await page.mouse.click(Math.round((panel.x + panel.width + terms.x + terms.width) / 2), Math.round(terms.y + 80))
	await expectExit(page, 3, '505')
	await expect
		.poll(() => page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false))
		.toBe(true)

	// A flow taking the column (`o`: the ask's two links): it slides out, and comes back after Esc.
	await view.row(505).click()
	await expect(view.detail).not.toHaveAttribute('data-closing')
	await view.signals.focus()
	await page.keyboard.press('o')
	await expectExit(page, 4, '505')
	await page.keyboard.press('Escape')
	await expect(view.detail).toHaveAttribute('data-signal-id', '505')
	await expect(view.detail).not.toHaveAttribute('data-closing')
})

test('done from the panel slides the answer out as it was, not empty', async ({ page }) => {
	const view = await open(page, 'views-signals-detail--answer')
	await expect(view.detail).toHaveAttribute('data-signal-id', '601')
	await view.signals.focus()
	await page.keyboard.press('d')
	await expectExit(page, 0, '601')
	const [exit] = await exits(page)
	expect(exit?.kind).toMatch(/Answer from/)
	await expect(view.detail).toHaveCount(0)
})

test('opening it again mid-exit keeps the same panel, with its unsent answer', async ({ page }) => {
	const view = await open(page, 'views-signals-detail--click-a-row')
	await view.row(505).click()
	await view.detail.locator('.signals-answer-input').fill('Ano, ale až zítra')
	// Esc in the field, then a press on the row again before the next frame: well inside the 120 ms
	// exit (React commits each of them in a microtask).
	const same = await page.evaluate(async () => {
		const commit = () => new Promise<void>(resolve => queueMicrotask(resolve))
		const panel = document.querySelector('.signals-detail')
		const field = panel?.querySelector('.signals-answer-input')
		field?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
		await commit()
		const closing = panel?.hasAttribute('data-closing') ?? false
		document
			.querySelector('.signals-tr[data-signal-id="505"]')
			?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
		await commit()
		const reopened = document.querySelector('.signals-detail')
		return { closing, same: reopened === panel, closingAfter: reopened?.hasAttribute('data-closing') ?? true }
	})
	expect(same).toEqual({ closing: true, same: true, closingAfter: false })
	await expect(view.detail).toHaveCount(1)
	await expect(view.detail.locator('.signals-answer-input')).toHaveValue('Ano, ale až zítra')
})

test('reduced motion closes it at once', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' })
	const view = await open(page, 'views-signals-detail--click-a-row')
	await view.row(505).click()
	await expect(view.detail).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(view.detail).toHaveCount(0)
	expect(await exits(page)).toEqual([])
})
