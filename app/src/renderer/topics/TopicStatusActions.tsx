// Close / Pause / Snooze / Resume / Reopen on a topic page, the desktop column's and Helm Remote's one
// control (design-system §3.31). The same write as `helm topic set --status` / `helm topic snooze`: the
// topic's history says who did it and dispatchers waiting on `helm events wait --kinds topic.status` hear
// it. No confirmation: every change is one click and undone by the next (Reopen after Close).
//
// They sit at the end of the page header as quiet small buttons, desktop and Remote alike (§9 ruling 134).
// Closing a topic that still has open questions is the one change that asks first (§9 ruling 146, Jakub
// 2026-12-17): Close shows "Close and drop N open questions" and Cancel beside the actions; only that drops them
// (the daemon refuses a close that would leave open questions behind, and drops only the ones shown).
// Snoozing (§9 ruling 138): Pause opens a menu, "Until I resume it" first, then Tomorrow / In 3 days / In
// a week / Pick a date…; a paused topic offers Snooze (or Change date) beside Resume.
import { useEffect, useRef, useState } from 'react'
import type { TopicStatus } from '../../shared-helm'
import { Btn } from '../button'
import { MenuButton, type MenuEntry } from '../sidebar/ui'
import { SNOOZE_PRESETS, snoozeAfter, snoozeDay, snoozeMinDate, snoozeOnDate, topicStatusActions } from './model'

export interface TopicStatusControlsProps {
	/** The status the page shows; the change is sent as from this one. */
	status: TopicStatus
	/** The status a change on its way asks for (`snooze` while a snooze is), else null. */
	pending: TopicStatus | 'snooze' | null
	/** Why the last change was refused or not confirmed (shown next to the actions). */
	problem: string | null
	/** No grant (a read-only device), a read-only Helm: the actions are not offered at all. */
	hidden?: boolean
	/** A change that was not confirmed blocks another until it is acknowledged. */
	blocked?: boolean
	/** `dropOpen`: closing drops these open questions too (the ones the page shows). */
	onChange(to: TopicStatus, dropOpen?: number[]): void
	/** Ids of the open questions the page shows; closing with any asks first and drops them. */
	openQuestions?: readonly number[]
	/** Snooze to `until` (ISO; null = paused with no date). Absent: no snooze offered. */
	onSnooze?(until: string | null): void
	/** When a snoozed topic comes back; null or absent when it is not snoozed. */
	snoozedUntil?: string | null
	/** Now, for the menu's days (stories pin it). */
	now?: number
	/** After a refused or not-confirmed change: forget it so the actions can be used again. */
	onAcknowledge?(): void
	/** The surface's own class (desktop `topics-…`, Remote `remote-topic-…`). */
	className?: string
}

export function TopicStatusControls({
	status,
	pending,
	problem,
	hidden = false,
	blocked = false,
	onChange,
	openQuestions = [],
	onSnooze,
	snoozedUntil = null,
	now = Date.now(),
	onAcknowledge,
	className,
}: TopicStatusControlsProps) {
	const [picking, setPicking] = useState(false)
	const [picked, setPicked] = useState('')
	// The close confirmation belongs to the status and open questions it was asked for: when either changes
	// (closed elsewhere, a question answered or asked), it is gone, never shown again unasked.
	const confirmKey = `${status}:${openQuestions.join(',')}`
	const [confirmFor, setConfirmFor] = useState<string | null>(null)
	const confirming = confirmFor === confirmKey
	// Focus follows the confirmation (keyboard and screen-reader users keep their place): to its first button
	// when it opens, back to Close on Cancel, to the actions after a confirmed close.
	const closeRef = useRef<HTMLButtonElement>(null)
	const confirmRef = useRef<HTMLButtonElement>(null)
	const rootRef = useRef<HTMLDivElement>(null)
	const focusNext = useRef<'confirm' | 'close' | 'root' | null>(null)
	useEffect(() => {
		const target = focusNext.current
		if (target === null) return
		focusNext.current = null
		const element = target === 'confirm' ? confirmRef.current : target === 'close' ? closeRef.current : rootRef.current
		element?.focus({ preventScroll: true })
	})
	if (hidden) return null
	const actions = topicStatusActions(status)
	const busy = pending !== null
	const disabled = busy || blocked
	const snoozeEntries = (): MenuEntry[] => {
		if (!onSnooze) return []
		const entries: MenuEntry[] = SNOOZE_PRESETS.map((preset, index) => {
			const until = snoozeAfter(preset.days, now)
			return {
				label: preset.label,
				meta: snoozeDay(until),
				group: index === 0 && status === 'active',
				onSelect: () => onSnooze(until),
			}
		})
		entries.push({ label: 'Pick a date…', onSelect: () => setPicking(true) })
		if (status === 'paused' && snoozedUntil)
			entries.push({ label: 'Keep paused, no date', group: true, onSelect: () => onSnooze(null) })
		return entries
	}
	const menu = (label: string, entries: MenuEntry[]) => (
		<MenuButton
			key="snooze"
			entries={entries}
			trigger={label}
			triggerLabel={label}
			triggerClass="btn btn-quiet btn-sm topic-snooze-trigger"
			disabled={disabled}
		/>
	)
	const buttons = actions.map(action => {
		const label = pending === action.to ? action.busy : action.label
		// An active topic's Pause opens the snooze menu: "Until I resume it" first.
		if (action.to === 'paused' && onSnooze)
			return menu(pending === 'snooze' ? 'Snoozing…' : label, [
				{ label: 'Until I resume it', onSelect: () => onChange('paused') },
				...snoozeEntries(),
			])
		// Closing with open questions asks first (see the top of the file).
		const asks = action.to === 'done' && openQuestions.length > 0
		return (
			<Btn
				key={action.to}
				ref={asks ? closeRef : undefined}
				tone="quiet"
				sm
				disabled={disabled}
				ariaExpanded={asks ? confirming : undefined}
				onClick={() => {
					if (!asks) return onChange(action.to)
					focusNext.current = 'confirm'
					setConfirmFor(confirmKey)
				}}
			>
				{label}
			</Btn>
		)
	})
	const count = openQuestions.length
	const confirm =
		confirming && count > 0 && status !== 'done' ? (
			<span className="topic-close-confirm">
				<Btn
					ref={confirmRef}
					tone="quiet"
					sm
					disabled={disabled}
					onClick={() => {
						focusNext.current = 'root'
						setConfirmFor(null)
						onChange('done', [...openQuestions])
					}}
				>
					{`Close and drop ${count} open question${count === 1 ? '' : 's'}`}
				</Btn>
				<Btn
					tone="ghost"
					sm
					onClick={() => {
						focusNext.current = 'close'
						setConfirmFor(null)
					}}
				>
					Cancel
				</Btn>
			</span>
		) : null
	// On a paused topic: Snooze (or a new date) beside Resume.
	const separate =
		onSnooze && status === 'paused'
			? menu(
					pending === 'snooze' ? 'Snoozing…' : status === 'paused' && snoozedUntil ? 'Change date' : 'Snooze',
					snoozeEntries(),
				)
			: null
	const until = snoozeOnDate(picked, now)
	const picker =
		picking && onSnooze ? (
			<span className="topic-snooze-pick">
				<input
					type="date"
					className="topic-snooze-date"
					aria-label="Snooze until"
					min={snoozeMinDate(now)}
					value={picked}
					onChange={event => setPicked(event.target.value)}
				/>
				<Btn
					tone="quiet"
					sm
					disabled={disabled || until === null}
					onClick={() => {
						if (until === null) return
						setPicking(false)
						setPicked('')
						onSnooze(until)
					}}
				>
					Snooze
				</Btn>
				<Btn
					tone="ghost"
					sm
					onClick={() => {
						setPicking(false)
						setPicked('')
					}}
				>
					Cancel
				</Btn>
			</span>
		) : null
	const note = problem ? (
		<output className="topic-status-problem" role="alert">
			{problem}
			{onAcknowledge ? (
				<>
					{' '}
					<Btn tone="ghost" sm onClick={onAcknowledge}>
						OK
					</Btn>
				</>
			) : null}
		</output>
	) : null
	return (
		<div ref={rootRef} tabIndex={-1} className={`topic-status-actions${className ? ` ${className}` : ''}`}>
			{status === 'paused' ? [buttons[0], separate, ...buttons.slice(1)] : buttons}
			{picker}
			{confirm}
			{note}
		</div>
	)
}
