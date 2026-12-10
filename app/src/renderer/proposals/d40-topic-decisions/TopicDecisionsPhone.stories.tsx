// D40 on a phone: Helm Remote's topic page at 414px with "Časová osa projektu" open (scroll to Decisions and
// History). Same three styles as the desktop (TopicDecisions.stories.tsx). Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import {
	DEFAULT_TOPIC_PRESENTATION,
	type TopicDecisionStyle,
	TopicPresentationContext,
} from '../../topics/presentation'
import { Proposal } from '../proposal'
import { DECISION_NOTES, FRAME_CSS, ensureRandomUUID } from './notes'

function Phone({ style }: { style: TopicDecisionStyle }) {
	const [fixture] = useState(() => {
		ensureRandomUUID()
		const remote = createRemoteFixture()
		return { remote, topics: remote.enableTopics({}) }
	})
	useEffect(() => () => fixture.topics.dispose(), [fixture])
	return (
		<Proposal decision="D40" variant={DECISION_NOTES[style].variant} note={DECISION_NOTES[style].note} css={FRAME_CSS}>
			<TopicPresentationContext value={{ ...DEFAULT_TOPIC_PRESENTATION, decision: style }}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination="topics" initialTopic="casova-osa" />
			</TopicPresentationContext>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D40 Topic decisions/Phone',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const ContextAbove: Story = { name: 'A · otázka nad rozhodnutím', args: { style: 'context-above' } }
export const ContextBelow: Story = { name: 'B · rozhodnutí první', args: { style: 'context-below' } }
export const Labeled: Story = { name: 'C · popsané řádky', args: { style: 'labeled' } }
