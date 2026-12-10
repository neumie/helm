// D36 on a phone: Helm Remote's Topics list at 414px; only the place of the agent label on the tile changes
// (see TopicAgent.stories.tsx).
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicAgentPlace, TopicAgentPlaceContext } from '../../topics/TopicAgent'
import { FRAME_CSS } from '../d34-topic-actions/notes'
import { Proposal } from '../proposal'
import { NOTES } from './notes'

function Phone({ place }: { place: TopicAgentPlace }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D36" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<TopicAgentPlaceContext value={place}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" />
			</TopicAgentPlaceContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D36 Topic agent/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Line: Story = { name: 'A · vlastní řádek pod názvem', args: { place: 'line' } }
export const Head: Story = { name: 'B · v řádku s názvem', args: { place: 'head' } }
