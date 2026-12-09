// D30 (docs/plans/design-system/spec.md § Open decisions): how a long topic state folds. Each variant is the
// production topic page on the fixture topics with "Jak vznikají témata" open (its state verbatim from
// `helm topic show topics-vznik`, rendered as Markdown); only the fold changes. Desktop: the Topics column over
// the terminals. Phone: Helm Remote at 414px. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicStateFold } from '../../topics/TopicText'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

function Desktop({ fold }: { fold: TopicStateFold }) {
	return (
		<Proposal decision="D30" variant={NOTES[fold].variant} note={NOTES[fold].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open: 'topics-vznik', stateFold: fold }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D30 Topic state fold/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Lines: Story = { name: 'A · osm řádků a Show all', args: { fold: 'lines' } }
export const First: Story = { name: 'B · první odstavec a Show all', args: { fold: 'first' } }
export const Whole: Story = { name: 'C · celý stav vždy', args: { fold: 'none' } }
