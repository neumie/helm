// The left column's Signals | Topics switch (D29 B): two quiet tabs in the column header, in place of
// its title. Presentation only; left-column.ts owns the mode.

export type ColumnView = 'signals' | 'topics'

const VIEWS: readonly { view: ColumnView; label: string }[] = [
	// Jakub 2026-12-09: Topics first (the view every launch starts in), Signals second.
	{ view: 'topics', label: 'Topics' },
	{ view: 'signals', label: 'Signals' },
]

export function ColumnSwitch({ active, onSwitch }: { active: ColumnView; onSwitch(view: ColumnView): void }) {
	return (
		<span className="column-switch" role="tablist" aria-label="Column">
			{VIEWS.map(({ view, label }) => (
				<button
					key={view}
					type="button"
					role="tab"
					aria-selected={view === active}
					tabIndex={view === active ? 0 : -1}
					className="column-switch-tab"
					onClick={() => {
						if (view !== active) onSwitch(view)
					}}
					onKeyDown={event => {
						if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
						event.preventDefault()
						event.stopPropagation()
						const next = VIEWS.find(item => item.view !== active)
						if (next) onSwitch(next.view)
					}}
				>
					{label}
				</button>
			))}
		</span>
	)
}
