// D33 on a phone: Helm Remote's topic page at 414px with "Údržba & Servis" open, only the place of the topic's
// references changes (see TopicReferences.stories.tsx). The phone gets web references only, never vault paths.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { TopicReferencesContext, type TopicReferencesPlace } from '../../topics/TopicText'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Phone({ place }: { place: TopicReferencesPlace }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D33" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<TopicReferencesContext value={place}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="udrzba" />
			</TopicReferencesContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D33 Topic references/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Section: Story = { name: 'A · vlastní sekce nahoře', args: { place: 'section' } }
export const Row: Story = { name: 'B · řádek v hlavičce', args: { place: 'row' } }
export const Side: Story = { name: 'C · první vpravo', args: { place: 'side' } }
