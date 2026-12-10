// D34 (docs/plans/design-system/spec.md § Open decisions): where Close topic / Pause / Resume / Reopen sit on
// a topic page. Each variant is the production desktop column on the fixture topics with "Údržba & Servis"
// open; only the place of the actions changes. Captions Czech, UI English. Nothing here is imported by
// production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicActionsPlace } from '../../topics/TopicStatusActions'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Desktop({ place }: { place: TopicActionsPlace }) {
	return (
		<Proposal decision="D34" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', open: 'udrzba', proposal: { actionsPlace: place } }}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D34 Topic actions/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Header: Story = { name: 'A · tlačítka v hlavičce', args: { place: 'header' } }
export const Menu: Story = { name: 'B · menu „…“ v hlavičce', args: { place: 'menu' } }
export const End: Story = { name: 'C · řádek na konci stránky', args: { place: 'end' } }
