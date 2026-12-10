// D41 on a phone: Helm Remote's topic list at 414px, the same three count lines as the desktop
// (TileCounts.stories.tsx). Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import {
	DEFAULT_TOPIC_PRESENTATION,
	TopicPresentationContext,
	type TopicTileMetaStyle,
} from '../../topics/presentation'
import { FRAME_CSS, TILE_NOTES, ensureRandomUUID } from '../d40-topic-decisions/notes'
import { Proposal } from '../proposal'

function Phone({ style }: { style: TopicTileMetaStyle }) {
	const [fixture] = useState(() => {
		ensureRandomUUID()
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D41" variant={TILE_NOTES[style].variant} note={TILE_NOTES[style].note} css={FRAME_CSS}>
			<TopicPresentationContext value={{ ...DEFAULT_TOPIC_PRESENTATION, tileMeta: style }}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" />
			</TopicPresentationContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D41 Topic tile counts/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Words: Story = { name: 'A · slova', args: { style: 'words' } }
export const Actionable: Story = { name: 'B · jen co čeká na tebe', args: { style: 'actionable' } }
export const GlyphWords: Story = { name: 'C · ikona a slovo', args: { style: 'glyph-words' } }
