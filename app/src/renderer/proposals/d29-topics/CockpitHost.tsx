// D29 proposal only: the production cockpit (terminal workspace + the Signals column on its fixture services,
// SignalsWorkspace) with the variant portalled into it. `column` is the Signals column's host (absolutely
// positioned, the column's width), `list` the Signals list inside it (variant A puts its Topics band there).
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'

export interface CockpitTargets {
	column: HTMLElement
	list: HTMLElement
}

export function CockpitHost({
	width,
	children,
}: {
	width?: number
	children(targets: CockpitTargets): { column?: ReactNode; list?: ReactNode }
}) {
	const wrap = useRef<HTMLDivElement>(null)
	const [targets, setTargets] = useState<CockpitTargets | null>(null)
	const [slot, setSlot] = useState<HTMLElement | null>(null)

	useEffect(() => {
		const root = wrap.current
		if (!root) return
		let frame = 0
		const find = () => {
			const list = root.querySelector<HTMLElement>('.signals-list')
			const column = list?.closest<HTMLElement>('.left-column-host') ?? null
			if (list && column) {
				// A slot of our own at the top of the Signals list: React of the Signals column never touches it.
				let own = list.querySelector<HTMLElement>(':scope > .topics-a-slot')
				if (!own) {
					own = document.createElement('div')
					own.className = 'topics-a-slot'
					list.prepend(own)
				}
				setSlot(own)
				setTargets({ column, list })
				return
			}
			frame = requestAnimationFrame(find)
		}
		frame = requestAnimationFrame(find)
		return () => cancelAnimationFrame(frame)
	}, [])

	const parts = targets ? children(targets) : null
	return (
		<div ref={wrap} className="topics-cockpit" style={{ display: 'contents' }}>
			<SignalsWorkspace scenario="asks" {...(width === undefined ? {} : { width })} />
			{targets && parts?.column ? createPortal(parts.column, targets.column) : null}
			{slot && parts?.list ? createPortal(parts.list, slot) : null}
		</div>
	)
}
