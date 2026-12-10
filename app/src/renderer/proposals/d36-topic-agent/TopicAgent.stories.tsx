// D36 (docs/plans/design-system/spec.md § Open decisions): how a tile shows that an agent works on the topic.
// The production desktop column on the fixture topics: "Témata v Helmu" has an agent working in the Okena
// terminal "Helm Témata", "Akce na tématu" could not read Okena. Only the place of the agent label on the
// tile changes; the topic page header is the same in both. Captions Czech, UI English. Nothing here is
// imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicAgentPlace } from '../../topics/TopicAgent'
import { FRAME_CSS } from '../d34-topic-actions/notes'
import { Proposal } from '../proposal'
import { NOTES } from './notes'

function Desktop({ place }: { place: TopicAgentPlace }) {
	return (
		<Proposal decision="D36" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', open: 'helm-temata', proposal: { agentPlace: place } }}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D36 Topic agent/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Line: Story = { name: 'A · vlastní řádek pod názvem', args: { place: 'line' } }
export const Head: Story = { name: 'B · v řádku s názvem', args: { place: 'head' } }
