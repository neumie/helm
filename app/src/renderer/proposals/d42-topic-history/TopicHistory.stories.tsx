// D42 (docs/plans/design-system/spec.md § Open decisions): the topic page's history is hidden on load; where is the way
// to it? Each variant is the production desktop column on the fixture topics with "Časová osa projektu" open; only the
// history entry changes. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicHistoryEntry } from '../../topics/history-entry'
import { Proposal } from '../proposal'
import { FRAME_CSS, HISTORY_NOTES } from './notes'

function Desktop({ entry }: { entry: TopicHistoryEntry }) {
	return (
		<Proposal decision="D42" variant={HISTORY_NOTES[entry].variant} note={HISTORY_NOTES[entry].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open: 'casova-osa', historyEntry: entry }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D42 Topic history/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Bottom: Story = { name: 'A · řádek dole', args: { entry: 'bottom' } }
export const Header: Story = { name: 'B · tlačítko v hlavičce', args: { entry: 'header' } }
