// D42 on a phone: Helm Remote's topic page at 414px with "Časová osa projektu" open. Same two entries as the desktop
// (TopicHistory.stories.tsx). Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { type TopicHistoryEntry, TopicHistoryEntryContext } from '../../topics/history-entry'
import { Proposal } from '../proposal'
import { FRAME_CSS, HISTORY_NOTES, ensureRandomUUID } from './notes'

function Phone({ entry }: { entry: TopicHistoryEntry }) {
	const [fixture] = useState(() => {
		ensureRandomUUID()
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D42" variant={HISTORY_NOTES[entry].variant} note={HISTORY_NOTES[entry].note} css={FRAME_CSS}>
			<TopicHistoryEntryContext value={entry}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="casova-osa" />
			</TopicHistoryEntryContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D42 Topic history/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Bottom: Story = { name: 'A · řádek dole', args: { entry: 'bottom' } }
export const Header: Story = { name: 'B · tlačítko v hlavičce', args: { entry: 'header' } }
