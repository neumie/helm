// D30 on a phone: Helm Remote's topic page at 414px, only the fold changes (see TopicStateFold.stories.tsx).
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicStateFold, TopicStateFoldContext } from '../../topics/TopicText'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Phone({ fold }: { fold: TopicStateFold }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D30" variant={NOTES[fold].variant} note={NOTES[fold].note} css={FRAME_CSS}>
			<TopicStateFoldContext value={fold}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="topics-vznik" />
			</TopicStateFoldContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D30 Topic state fold/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Lines: Story = { name: 'A · osm řádků a Show all', args: { fold: 'lines' } }
export const First: Story = { name: 'B · první odstavec a Show all', args: { fold: 'first' } }
export const Whole: Story = { name: 'C · celý stav vždy', args: { fold: 'none' } }
