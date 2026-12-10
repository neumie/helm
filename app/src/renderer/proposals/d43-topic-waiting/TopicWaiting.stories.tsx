// D43 (docs/plans/design-system/spec.md § Open decisions): where topics waiting on someone else sit in the Topics
// list. Each variant is the production desktop column on the fixture topics (two wait on others: review and Okena
// upstream); only the layout changes. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicWaitingLayout } from '../../topics/waiting-layout'
import { Proposal } from '../proposal'
import { FRAME_CSS, WAITING_NOTES } from './notes'

function Desktop({ layout }: { layout: TopicWaitingLayout }) {
	return (
		<Proposal decision="D43" variant={WAITING_NOTES[layout].variant} note={WAITING_NOTES[layout].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', waitingLayout: layout }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D43 Topics waiting/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Fold: Story = { name: 'A · sbalená složka', args: { layout: 'fold' } }
export const Section: Story = { name: 'B · otevřená sekce', args: { layout: 'section' } }
export const Area: Story = { name: 'C · na konci oblasti', args: { layout: 'area' } }
