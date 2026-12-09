import {
	type KeyboardEvent as ReactKeyboardEvent,
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
} from 'react'
import { GLYPH, IconBtn } from '../sidebar/ui.js'

export type RemoteDestination = 'sessions' | 'signals' | 'topics' | 'usage'

const LABELS: Record<RemoteDestination, string> = {
	sessions: 'Sessions',
	signals: 'Signals',
	topics: 'Topics',
	usage: 'Usage',
}

/**
 * Signals that wait on Jakub (`waitsOnJakub`), for the small count on every navigation control.
 * Counted over the rows the host served; `more` when it left some out (`omitted`), so the count
 * reads `N+`. Zero, or a host without Signals, shows none.
 */
export const RemoteSignalsCount = createContext<{ count: number; more: boolean }>({ count: 0, more: false })

const countLabel = ({ count, more }: { count: number; more: boolean }) =>
	more ? `at least ${count} signals need you` : count === 1 ? '1 signal needs you' : `${count} signals need you`
const countText = ({ count, more }: { count: number; more: boolean }) =>
	count > 99 ? '99+' : more ? `${count}+` : String(count)

export function RemoteNavigationTrigger({ onOpen }: { onOpen: () => void }) {
	const signals = useContext(RemoteSignalsCount)
	return (
		<IconBtn
			className="remote-navigation-trigger"
			label={signals.count > 0 ? `Open navigation, ${countLabel(signals)}` : 'Open navigation'}
			onClick={onOpen}
		>
			{GLYPH.menu}
			{signals.count > 0 && (
				<span className="remote-navigation-count" aria-hidden="true">
					{countText(signals)}
				</span>
			)}
		</IconBtn>
	)
}

export function RemoteNavigationMenu({
	current,
	onClose,
	onSelect,
	conversationTitle,
	onModel,
	signals = false,
	topics = false,
}: {
	current: RemoteDestination
	onClose: () => void
	onSelect: (destination: RemoteDestination) => void
	conversationTitle?: string
	onModel?: () => void
	/** The host negotiated Signals; without it there is no Signals item at all. */
	signals?: boolean
	/** The host negotiated Topics; without it there is no Topics item. */
	topics?: boolean
}) {
	const signalsCount = useContext(RemoteSignalsCount)
	const count = signalsCount.count
	const destinations: readonly RemoteDestination[] = [
		// Jakub 2026-12-09: Topics first (the screen Remote opens on), Signals second.
		...(topics ? (['topics'] as const) : []),
		...(signals ? (['signals'] as const) : []),
		'sessions',
		'usage',
	]
	const menu = useRef<HTMLDialogElement>(null)
	const activeItem = useRef<HTMLButtonElement>(null)
	useLayoutEffect(() => {
		activeItem.current?.focus({ preventScroll: true })
	}, [])
	useEffect(() => {
		// Capture phase: the modal drawer is the top layer, so its Escape runs before (and marks
		// handled for) any destination's own Escape underneath, whatever order they registered in.
		function onKeyDown(event: globalThis.KeyboardEvent) {
			if (event.key !== 'Escape' || event.defaultPrevented) return
			event.preventDefault()
			onClose()
		}
		window.addEventListener('keydown', onKeyDown, true)
		return () => window.removeEventListener('keydown', onKeyDown, true)
	}, [onClose])
	function trapFocus(event: ReactKeyboardEvent<HTMLDialogElement>) {
		if (event.key !== 'Tab') return
		const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
		const first = buttons[0]
		const last = buttons.at(-1)
		if (!first || !last) return
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault()
			last.focus()
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault()
			first.focus()
		}
	}
	return (
		<div className="remote-navigation-scrim">
			<button type="button" className="remote-navigation-dismiss" aria-label="Close navigation" onClick={onClose} />
			<dialog
				ref={menu}
				open
				className="remote-navigation-menu"
				aria-modal="true"
				aria-label="Navigation"
				onKeyDown={trapFocus}
			>
				<header className="remote-navigation-menu-header">
					<h2>Helm</h2>
					<IconBtn label="Close navigation" onClick={onClose}>
						{GLYPH.close}
					</IconBtn>
				</header>
				{conversationTitle && onModel && (
					<div className="remote-navigation-conversation">
						<p className="remote-navigation-conversation-title" title={conversationTitle}>
							{conversationTitle}
						</p>
						<button type="button" className="remote-navigation-item" onClick={onModel}>
							Model
						</button>
					</div>
				)}
				<nav className="remote-navigation-items" aria-label="Remote sections">
					{destinations.map(destination => (
						<button
							key={destination}
							ref={destination === current ? activeItem : undefined}
							type="button"
							className="remote-navigation-item"
							aria-current={destination === current ? 'page' : undefined}
							aria-label={
								destination === 'signals' && count > 0 ? `${LABELS.signals}, ${countLabel(signalsCount)}` : undefined
							}
							onClick={() => onSelect(destination)}
						>
							{LABELS[destination]}
							{destination === 'signals' && count > 0 && (
								<span className="remote-navigation-item-count" aria-hidden="true">
									{countText(signalsCount)}
								</span>
							)}
						</button>
					))}
				</nav>
			</dialog>
		</div>
	)
}
