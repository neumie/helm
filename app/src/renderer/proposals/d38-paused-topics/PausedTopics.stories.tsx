// D38 (docs/plans/design-system/spec.md § Open decisions): where paused and snoozed topics go in the Topics
// list. Each variant is the production desktop column on the fixture topics (one snoozed, one paused with a
// question for Jakub, two closed); only the placement changes. Captions Czech, UI English. Nothing here is
// imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import { FRAME_CSS } from '../d37-topic-page/notes'
import { Proposal } from '../proposal'

type Placement = 'separate' | 'together'

const NOTES: Record<Placement, { variant: string; note: string }> = {
	separate: {
		variant: 'A · vlastní složka „N paused“',
		note: 'Pozastavená a odložená témata zmizí z aktivních a složí se pod „2 paused“ nad „2 closed“ na konci seznamu. Když na pozastaveném tématu čeká otázka na tebe, ukáže se na složce „? 1“. Odložené téma má v dlaždici např. „Until Sun 13 Dec“. Doporučuji: aktivní seznam je čistý, a přesto vidíš, že tam něco čeká. Nasazeno.',
	},
	together: {
		variant: 'B · spolu se zavřenými',
		note: 'Jedna složka na konci „2 paused · 2 closed“: po rozbalení nejdřív pozastavená, pak zavřená. Méně řádků, ale pozastavené (vrátí se) a zavřené (hotové) se míchají.',
	},
}

function List({ placement }: { placement: Placement }) {
	return (
		<Proposal decision="D38" variant={NOTES[placement].variant} note={NOTES[placement].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', proposal: { pausedPlacement: placement } }} />
		</Proposal>
	)
}

const meta: Meta<typeof List> = {
	title: 'Proposals/D38 Paused topics',
	component: List,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof List>

export const Separate: Story = { name: 'A · vlastní složka', args: { placement: 'separate' } }
export const Together: Story = { name: 'B · spolu se zavřenými', args: { placement: 'together' } }
