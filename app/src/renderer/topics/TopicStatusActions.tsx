// Close / Pause / Resume / Reopen on a topic page, the desktop column's and Helm Remote's one control
// (design-system §3.31). The same write as `helm topic set --status`: the topic's history says who did
// it and dispatchers waiting on `helm events wait --kinds topic.status` hear it. No confirmation: every
// change is one click and undone by the next (Reopen after Close).
//
// They sit at the end of the page header as quiet small buttons, desktop and Remote alike (§9 ruling 134).
import type { TopicStatus } from '../../shared-helm'
import { Btn } from '../button'
import { topicStatusActions } from './model'

export interface TopicStatusControlsProps {
	/** The status the page shows; the change is sent as from this one. */
	status: TopicStatus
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
	return (
		<div className={`topic-status-actions${className ? ` ${className}` : ''}`}>
			{actions.map(action => (
				<Btn key={action.to} tone="quiet" sm disabled={busy || blocked} onClick={() => onChange(action.to)}>
					{pending === action.to ? action.busy : action.label}
				</Btn>
			))}
			{note}
		</div>
	)
}
