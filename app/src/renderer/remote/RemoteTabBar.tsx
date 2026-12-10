// Helm Remote's sections in a floating capsule at the bottom of the screen (D32 B, design-system §3.23,
// §9 ruling 131), beside the navigation drawer, which keeps its section list. It reuses the drawer's
// destinations, its Signals count and the same `chooseDestination`, so history entries, pushed pages and
// deep links behave as from the drawer. Hidden while a phone conversation is open (remote.css).
import { useContext } from 'react'
import { iconElement } from '../icons/Icon.js'
import { ICONS, type IconData } from '../icons/icons.js'
import { type RemoteDestination, RemoteSignalsCount } from './RemoteNavigationMenu.js'

const TABS: Record<RemoteDestination, { label: string; icon: IconData }> = {
	sessions: { label: 'Sessions', icon: ICONS.remoteSessions },
	signals: { label: 'Signals', icon: ICONS.remoteSignals },
	topics: { label: 'Topics', icon: ICONS.remoteTopics },
	usage: { label: 'Usage', icon: ICONS.remoteUsage },
}

const badgeText = (count: number, more: boolean) => (count > 99 ? '99+' : more ? `${count}+` : String(count))

export function RemoteTabBar({
	current,
	onSelect,
	signals,
	topics,
	topicsTurn,
}: {
	current: RemoteDestination
	onSelect: (destination: RemoteDestination) => void
	/** The host negotiated Signals / Topics (as the drawer: without it, no tab). */
	signals: boolean
	topics: boolean
	/** Topics where it is Jakub's move, as far as the last read knows. */
	topicsTurn: number
}) {
	const signalsCount = useContext(RemoteSignalsCount)
	const destinations: readonly RemoteDestination[] = [
		// Jakub 2026-12-09: Topics first (the screen Remote opens on), Signals second.
		...(topics ? (['topics'] as const) : []),
		...(signals ? (['signals'] as const) : []),
		'sessions',
		'usage',
	]
	const badge = (destination: RemoteDestination) => {
		if (destination === 'signals' && signalsCount.count > 0)
			return {
				text: badgeText(signalsCount.count, signalsCount.more),
				label:
					signalsCount.count === 1 && !signalsCount.more
						? '1 signal needs you'
						: `${signalsCount.more ? 'at least ' : ''}${signalsCount.count} signals need you`,
			}
		if (destination === 'topics' && topicsTurn > 0)
			return {
				text: badgeText(topicsTurn, false),
				label: topicsTurn === 1 ? '1 topic is your move' : `${topicsTurn} topics are your move`,
			}
		return null
	}
	return (
		<nav className="remote-tab-bar" aria-label="Remote sections">
			<div className="remote-tab-bar-items">
				{destinations.map(destination => {
					const tab = TABS[destination]
					const count = badge(destination)
					return (
						<button
							key={destination}
							type="button"
							className="remote-tab"
							aria-current={destination === current ? 'page' : undefined}
							aria-label={count ? `${tab.label}, ${count.label}` : undefined}
							onClick={() => onSelect(destination)}
						>
							<span className="remote-tab-icon" aria-hidden="true">
								{iconElement(tab.icon)}
							</span>
							<span className="remote-tab-label">{tab.label}</span>
							{count && (
								<span className="remote-tab-count" aria-hidden="true">
									{count.text}
								</span>
							)}
						</button>
					)
				})}
			</div>
		</nav>
	)
}
