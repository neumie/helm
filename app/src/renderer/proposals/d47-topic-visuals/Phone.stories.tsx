// D47 on a phone: Helm Remote's topic page at 414px with Údržba & Servis open and its visuals (stand-in screenshots
// drawn by the fixture, a Storybook page, a page on the Mac). Two layouts of the same section; a tap on a thumbnail
// opens the full-screen viewer in both. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type RemoteTopicVisualsLayout, RemoteTopicVisualsLayoutContext } from '../../remote/topic-visuals-layout'
import { Proposal } from '../proposal'
import { PHONE_FRAME_CSS, PHONE_NOTES, ensureRandomUUID } from './phone-notes'

function Phone({ layout }: { layout: RemoteTopicVisualsLayout }) {
	const [fixture] = useState(() => {
		ensureRandomUUID()
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({ visuals: true }) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal
			decision="D47"
			variant={PHONE_NOTES[layout].variant}
			note={PHONE_NOTES[layout].note}
			css={PHONE_FRAME_CSS}
		>
			<RemoteTopicVisualsLayoutContext value={layout}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="udrzba" />
			</RemoteTopicVisualsLayoutContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D47 Topic visuals/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Grid: Story = { name: 'A · mřížka náhledů (doporučuji)', args: { layout: 'grid' } }
export const Strip: Story = { name: 'B · pruh náhledů', args: { layout: 'strip' } }
