// Close / Pause / Resume / Reopen on a topic page, the desktop column's and Helm Remote's one control
// (design-system §3.31). The same write as `helm topic set --status`: the topic's history says who did
// it and dispatchers waiting on `helm events wait --kinds topic.status` hear it. No confirmation: every
// change is one click and undone by the next (Reopen after Close).
//
// Where the actions sit is open as D34 (docs/plans/design-system/spec.md § Open decisions), how closed
// topics show in the list as D35; the contexts below carry a Proposals story's variant, production
// renders the defaults.
import { createContext } from 'react'
import type { TopicStatus } from '../../shared-helm'
import { Btn } from '../button'
import { GLYPH, MenuButton } from '../sidebar/ui'
import { STATUS_WORD, topicStatusActions } from './model'

/** D34: in the page header (A), behind a `…` menu in the header (B), or at the end of the page (C). */
export type TopicActionsPlace = 'header' | 'menu' | 'end'
export const TopicActionsPlaceContext = createContext<TopicActionsPlace>('header')

/** D35: closed topics fold under "N closed" at the end of the list (A) or open as their own list (B). */
export type ClosedTopicsView = 'fold' | 'list'
export const ClosedTopicsContext = createContext<ClosedTopicsView>('fold')

export interface TopicStatusControlsProps {
	/** The status the page shows; the change is sent as from this one. */
	status: TopicStatus
	place: TopicActionsPlace
	/** The status a change on its way asks for, else null. */
	pending: TopicStatus | null
	/** Why the last change was refused or not confirmed (shown next to the actions). */
	problem: string | null
	/** No grant (a read-only device), a read-only Helm: the actions are not offered at all. */
	hidden?: boolean
	/** A change that was not confirmed blocks another until it is acknowledged. */
	blocked?: boolean
	onChange(to: TopicStatus): void
	/** After a refused or not-confirmed change: forget it so the actions can be used again. */
	onAcknowledge?(): void
	/** The surface's own class (desktop `topics-…`, Remote `remote-topic-…`). */
	className?: string
}

export function TopicStatusControls({
	status,
	place,
	pending,
	problem,
	hidden = false,
	blocked = false,
	onChange,
	onAcknowledge,
	className,
}: TopicStatusControlsProps) {
	if (hidden) return null
	const actions = topicStatusActions(status)
	const busy = pending !== null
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
	if (place === 'menu')
		return (
			<span className={`topic-status-actions${className ? ` ${className}` : ''}`} data-place="menu">
				{note}
				<MenuButton
					entries={actions.map(action => ({
						label: pending === action.to ? action.busy : action.label,
						onSelect: () => onChange(action.to),
						disabled: busy || blocked,
					}))}
					trigger={GLYPH.ellipsis}
					triggerLabel="Topic actions"
					disabled={busy || blocked}
				/>
			</span>
		)
	return (
		<div className={`topic-status-actions${className ? ` ${className}` : ''}`} data-place={place}>
			{place === 'end' ? <span className="topic-status-word">{STATUS_WORD[status]}</span> : null}
			{actions.map(action => (
				<Btn key={action.to} tone="quiet" sm disabled={busy || blocked} onClick={() => onChange(action.to)}>
					{pending === action.to ? action.busy : action.label}
				</Btn>
			))}
			{note}
		</div>
	)
}
