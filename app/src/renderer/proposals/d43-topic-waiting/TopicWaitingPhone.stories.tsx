// D43 on a phone: Helm Remote's Topics list at 414px. Same three layouts as the desktop (TopicWaiting.stories.tsx).
// Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicWaitingLayout, TopicWaitingLayoutContext } from '../../topics/waiting-layout'
import { Proposal } from '../proposal'
import { FRAME_CSS, WAITING_NOTES, ensureRandomUUID } from './notes'

function Phone({ layout }: { layout: TopicWaitingLayout }) {
	const [fixture] = useState(() => {
		ensureRandomUUID()
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D43" variant={WAITING_NOTES[layout].variant} note={WAITING_NOTES[layout].note} css={FRAME_CSS}>
			<TopicWaitingLayoutContext value={layout}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" />
			</TopicWaitingLayoutContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D43 Topics waiting/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Fold: Story = { name: 'A · sbalená složka', args: { layout: 'fold' } }
export const Section: Story = { name: 'B · otevřená sekce', args: { layout: 'section' } }
export const Area: Story = { name: 'C · na konci oblasti', args: { layout: 'area' } }
