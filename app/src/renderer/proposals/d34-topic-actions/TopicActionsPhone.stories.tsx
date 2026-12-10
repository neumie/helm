// D34 on a phone: Helm Remote's topic page at 414px with "Údržba & Servis" open; only the place of Close topic
// / Pause / Resume / Reopen changes (see TopicActions.stories.tsx).
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicActionsPlace, TopicActionsPlaceContext } from '../../topics/TopicStatusActions'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Phone({ place }: { place: TopicActionsPlace }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D34" variant={NOTES[place].variant} note={NOTES[place].note} css={FRAME_CSS}>
			<TopicActionsPlaceContext value={place}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="udrzba" />
			</TopicActionsPlaceContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D34 Topic actions/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Header: Story = { name: 'A · tlačítka v hlavičce', args: { place: 'header' } }
export const Menu: Story = { name: 'B · menu „…“ v hlavičce', args: { place: 'menu' } }
export const End: Story = { name: 'C · řádek na konci stránky', args: { place: 'end' } }
