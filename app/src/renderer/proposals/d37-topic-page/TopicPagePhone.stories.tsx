// D37 on a phone: Helm Remote's topic page at 414px with "Údržba & Servis" open. The phone has one column either
// way (B is the desktop's rail); the question is flat sections or filled groups (see TopicPage.stories.tsx).
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicPageLayout, TopicPageLayoutContext } from '../../topics/page-layout'
import { Proposal } from '../proposal'
import { FRAME_CSS, PHONE_NOTES } from './notes'

function Phone({ layout }: { layout: Extract<TopicPageLayout, 'column' | 'grouped'> }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D37" variant={PHONE_NOTES[layout].variant} note={PHONE_NOTES[layout].note} css={FRAME_CSS}>
			<TopicPageLayoutContext value={layout}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="udrzba" />
			</TopicPageLayoutContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D37 Topic page/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Column: Story = { name: 'A · jeden sloupec', args: { layout: 'column' } }
export const Grouped: Story = { name: 'C · skupiny na ploše', args: { layout: 'grouped' } }
