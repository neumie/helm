// "Brief me" on a topic (Jakub 2026-12-16: „chci mít možnost nějak kliknout a to ti pošle prompt ať mi
// vysvětlíš co vlastně v tom topicu aktuálně řešíme a co dál“). One click asks the dispatcher agent for a
// brief: Helm types a request into its terminal (main's topic-brief.ts) and the dispatcher answers in its
// own chat. Where the action sits is open as D45 (brief-place.ts): a hover action on the tile, a button
// in the topic page bar, or both.
//
// The action is off, with the reason as its tooltip (and, on the page, said on click), until a dispatcher
// terminal is set (`helm dispatcher here`) and the agent dock lists a Claude session there. What happened
// stays under it for a moment: sent, queued (the dispatcher works; it comes after its turn) or why not.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TopicBriefResult, TopicsDispatcherView } from '../../shared'
import { Btn } from '../button'
import { IconBtn } from '../icon-button'
import { iconElement } from '../icons/Icon'
import { ICONS } from '../icons/icons'
import type { TopicsService } from './services'

/** How long a sent request's receipt stays (a refusal stays until the next try or this, doubled). */
export const BRIEF_RECEIPT_MS = 10_000

export type BriefReceipt =
	| { phase: 'sending' }
	| { phase: 'sent'; result: Extract<TopicBriefResult, { ok: true }> }
	| { phase: 'problem'; text: string; uncertain: boolean }

/** Words for a receipt (one quiet line). */
export function briefReceiptText(receipt: BriefReceipt): string {
	if (receipt.phase === 'sending') return 'Asking the dispatcher…'
	if (receipt.phase === 'problem') return receipt.text
	const { agent, delivery } = receipt.result
	return delivery === 'queued'
		? `Queued for ${agent}: it is working, the brief comes after its turn.`
		: `Sent to ${agent}: the brief comes in its chat.`
}

/** Why the action is off, or null when it is offered. */
export function briefOff(dispatcher: TopicsDispatcherView | undefined): string | null {
	if (!dispatcher) return 'This Helm cannot ask the dispatcher.'
	if (!dispatcher.ready) return dispatcher.why ?? 'Looking for the dispatcher…'
	return null
}

/** The action's tooltip: what it does, or why it is off. */
export function briefTooltip(dispatcher: TopicsDispatcherView | undefined): string {
	const off = briefOff(dispatcher)
	if (off) return `Brief me is off: ${off}`
	const who = dispatcher?.name ? ` (${dispatcher.name})` : ''
	const note = dispatcher?.why ? ` ${dispatcher.why}` : ''
	return `Ask the dispatcher${who} what this topic is about now and what comes next.${note}`
}

/**
 * The column's brief requests: one per topic in flight (the button is busy meanwhile; main also answers a
 * second click within 30 s with the first request) and each topic's last receipt for a moment.
 */
export function useTopicBriefs(service: TopicsService) {
	const [receipts, setReceipts] = useState<ReadonlyMap<string, BriefReceipt>>(new Map())
	const timers = useRef(new Map<string, number>())
	const flying = useRef(new Set<string>())
	useEffect(() => {
		const owned = timers.current
		return () => {
			for (const timer of owned.values()) window.clearTimeout(timer)
			owned.clear()
		}
	}, [])
	const put = useCallback((slug: string, receipt: BriefReceipt | null, clearAfter?: number) => {
		const old = timers.current.get(slug)
		if (old !== undefined) window.clearTimeout(old)
		timers.current.delete(slug)
		setReceipts(current => {
			const next = new Map(current)
			if (receipt) next.set(slug, receipt)
			else next.delete(slug)
			return next
		})
		if (receipt && clearAfter !== undefined)
			timers.current.set(
				slug,
				window.setTimeout(() => {
					timers.current.delete(slug)
					setReceipts(current => {
						if (current.get(slug) !== receipt) return current
						const next = new Map(current)
						next.delete(slug)
						return next
					})
				}, clearAfter),
			)
	}, [])
	const ask = useCallback(
		async (slug: string) => {
			if (flying.current.has(slug)) return
			flying.current.add(slug)
			put(slug, { phase: 'sending' })
			const result = await service.brief(slug)
			flying.current.delete(slug)
			if (result.ok) put(slug, { phase: 'sent', result }, BRIEF_RECEIPT_MS)
			else
				put(slug, { phase: 'problem', text: result.error, uncertain: result.uncertain === true }, BRIEF_RECEIPT_MS * 2)
		},
		[service, put],
	)
	/** The action is off: say why where its receipt would be. */
	const explain = useCallback(
		(slug: string, why: string) => put(slug, { phase: 'problem', text: why, uncertain: false }, BRIEF_RECEIPT_MS),
		[put],
	)
	return { receipts, ask, explain }
}

/** The tile's hover action (D45 A/C): an icon button over the tile's age, shown on hover and focus. */
export function BriefTileAction({
	title,
	dispatcher,
	receipt,
	onAsk,
}: {
	title: string
	dispatcher: TopicsDispatcherView | undefined
	receipt: BriefReceipt | undefined
	onAsk(): void
}) {
	const off = briefOff(dispatcher)
	return (
		<span className="topics-tile-brief" data-shown={receipt ? 'true' : undefined}>
			<IconBtn
				label={`Brief me on ${title}. ${briefTooltip(dispatcher)}`}
				// Not disabled while sending (focus would fall to the body); a second click is a no-op meanwhile.
				disabled={off !== null}
				onClick={onAsk}
			>
				{iconElement(ICONS.chatBubbleLeftEllipsis)}
			</IconBtn>
		</span>
	)
}

/** The page bar's button (D45 B/C): a quiet small button before the status actions. */
export function BriefPageAction({
	dispatcher,
	receipt,
	onAsk,
	onExplain,
}: {
	dispatcher: TopicsDispatcherView | undefined
	receipt: BriefReceipt | undefined
	onAsk(): void
	onExplain(why: string): void
}) {
	const off = briefOff(dispatcher)
	return (
		<span className="topics-brief-page">
			{receipt ? (
				<span
					className="topics-brief-receipt"
					data-problem={receipt.phase === 'problem' ? 'true' : undefined}
					aria-live="polite"
					title={briefReceiptText(receipt)}
				>
					{briefReceiptText(receipt)}
				</span>
			) : null}
			{/* Off still answers a click: with the reason, where the receipt goes. */}
			<Btn
				tone="quiet"
				sm
				className={off ? 'topics-brief-button topics-brief-off' : 'topics-brief-button'}
				title={briefTooltip(dispatcher)}
				onClick={() => (off ? onExplain(off) : onAsk())}
			>
				Brief me
			</Btn>
		</span>
	)
}
