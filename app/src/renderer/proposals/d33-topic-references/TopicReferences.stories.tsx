// D33 (docs/plans/design-system/spec.md § Open decisions): where a topic's references sit. Each variant is the
// production topic page on the fixture topics with "Údržba & Servis" open: its first question carries two
// `helm topic ask --link` references (under the question in every variant), the topic links a Storybook page,
// a meeting and a vault document. Only the place of the topic's references changes. Captions Czech, UI
// English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicReferencesPlace } from '../../topics/TopicText'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Desktop({ place }: { place: TopicReferencesPlace }) {
	return (
		<Proposal decision="D33" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open: 'udrzba', referencesPlace: place }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D33 Topic references/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Section: Story = { name: 'A · vlastní sekce nahoře', args: { place: 'section' } }
export const Row: Story = { name: 'B · řádek v hlavičce', args: { place: 'row' } }
export const Side: Story = { name: 'C · první vpravo', args: { place: 'side' } }
