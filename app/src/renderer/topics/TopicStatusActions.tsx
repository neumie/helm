// Close / Pause / Snooze / Resume / Reopen on a topic page, the desktop column's and Helm Remote's one
// control (design-system §3.31). The same write as `helm topic set --status` / `helm topic snooze`: the
// topic's history says who did it and dispatchers waiting on `helm events wait --kinds topic.status` hear
// it. No confirmation: every change is one click and undone by the next (Reopen after Close).
//
// They sit at the end of the page header as quiet small buttons, desktop and Remote alike (§9 ruling 134).
// Snoozing (open as D39): Pause opens a menu, "Until I resume it" first, then Tomorrow / In 3 days / In a
// week / Pick a date… (`pause-menu`, shipped); or Pause stays one click and a separate Snooze menu sits
// beside it (`snooze-button`). A paused topic offers Snooze (or a new date) beside Resume either way.
import { useState } from 'react'
import type { TopicStatus } from '../../shared-helm'
import { Btn } from '../button'
import { MenuButton, type MenuEntry } from '../sidebar/ui'
import { SNOOZE_PRESETS, snoozeAfter, snoozeDay, snoozeMinDate, snoozeOnDate, topicStatusActions } from './model'

export type TopicSnoozeControl = 'pause-menu' | 'snooze-button'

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
	onChange(to: TopicStatus): void
	/** Snooze to `until` (ISO; null = paused with no date). Absent: no snooze offered. */
	onSnooze?(until: string | null): void
	/** When a snoozed topic comes back; null or absent when it is not snoozed. */
	snoozedUntil?: string | null
	/** How snoozing is offered (D39). */
	snoozeControl?: TopicSnoozeControl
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
	onSnooze,
	snoozedUntil = null,
	snoozeControl = 'pause-menu',
	now = Date.now(),
	onAcknowledge,
	className,
}: TopicStatusControlsProps) {
	const [picking, setPicking] = useState(false)
	const [picked, setPicked] = useState('')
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
				group: index === 0 && status === 'active' && snoozeControl === 'pause-menu',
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
		// An active topic's Pause opens the snooze menu (D39 A): "Until I resume it" first.
		if (action.to === 'paused' && onSnooze && snoozeControl === 'pause-menu')
			return menu(pending === 'snooze' ? 'Snoozing…' : label, [
				{ label: 'Until I resume it', onSelect: () => onChange('paused') },
				...snoozeEntries(),
			])
		return (
			<Btn key={action.to} tone="quiet" sm disabled={disabled} onClick={() => onChange(action.to)}>
				{label}
			</Btn>
		)
	})
	// A separate Snooze (D39 B), or on a paused topic a new date beside Resume.
	const separate =
		onSnooze && (status === 'paused' || (status === 'active' && snoozeControl === 'snooze-button'))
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
		<div className={`topic-status-actions${className ? ` ${className}` : ''}`}>
			{status === 'paused' ? [buttons[0], separate, ...buttons.slice(1)] : [...buttons, separate]}
			{picker}
			{note}
		</div>
	)
}
