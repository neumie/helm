// D37 (docs/plans/design-system/spec.md § Open decisions): how a topic page lays out what waits on Jakub and what
// is live, with the history folded to its newest three entries at the bottom. Each variant is the production
// desktop column on the fixture topics with "Údržba & Servis" open; only the page layout changes. Captions
// Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicPageLayout } from '../../topics/page-layout'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Desktop({ layout, open = 'udrzba' }: { layout: TopicPageLayout; open?: string }) {
	return (
		<Proposal decision="D37" variant={NOTES[layout].variant} note={NOTES[layout].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open, proposal: { pageLayout: layout } }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D37 Topic page/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Column: Story = { name: 'A · jeden sloupec', args: { layout: 'column' } }
export const Rail: Story = { name: 'B · sloupec a pravý panel', args: { layout: 'rail' } }
export const Grouped: Story = { name: 'C · skupiny na ploše', args: { layout: 'grouped' } }
