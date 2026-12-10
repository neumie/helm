// D40 (docs/plans/design-system/spec.md § Open decisions): how a topic's decisions read with the question they settle
// and who decided, on the page and in its history. Each variant is the production desktop column on the fixture
// topics with "Časová osa projektu" open (its decisions were recorded by the dispatcher for Jakub); only the decision
// style changes. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import { DEFAULT_TOPIC_PRESENTATION, type TopicDecisionStyle } from '../../topics/presentation'
import { Proposal } from '../proposal'
import { DECISION_NOTES, FRAME_CSS } from './notes'

function Desktop({ style }: { style: TopicDecisionStyle }) {
	return (
		<Proposal decision="D40" variant={DECISION_NOTES[style].variant} note={DECISION_NOTES[style].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{
					start: 'topics',
					open: 'casova-osa',
					presentation: { ...DEFAULT_TOPIC_PRESENTATION, decision: style },
				}}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D40 Topic decisions/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const ContextAbove: Story = { name: 'A · otázka nad rozhodnutím', args: { style: 'context-above' } }
export const ContextBelow: Story = { name: 'B · rozhodnutí první', args: { style: 'context-below' } }
export const Labeled: Story = { name: 'C · popsané řádky', args: { style: 'labeled' } }
