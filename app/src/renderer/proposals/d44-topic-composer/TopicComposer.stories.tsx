// D44 (docs/plans/design-system/spec.md § Open decisions): where Jakub writes what should happen on a topic page.
// Each variant is the production desktop column on the fixture topics with "Aktualizace balíčků" open (no question for
// him, so today there is nowhere to write); only the field's place changes. Typing and Send work against the in-memory
// fixture. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicComposerPlace } from '../../topics/composer-place'
import { Proposal } from '../proposal'
import { COMPOSER_NOTES, FRAME_CSS } from './notes'

function Desktop({ place, open }: { place: TopicComposerPlace; open: string }) {
	return (
		<Proposal decision="D44" variant={COMPOSER_NOTES[place].variant} note={COMPOSER_NOTES[place].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open, composerPlace: place }} />
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D44 Topic composer/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
	args: { open: 'balicky-jvs' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Head: Story = { name: 'A · pole pod stavem', args: { place: 'head' } }
export const Bottom: Story = { name: 'B · composer dole', args: { place: 'bottom' } }
export const Next: Story = { name: 'C · odkaz u Next', args: { place: 'next' } }
