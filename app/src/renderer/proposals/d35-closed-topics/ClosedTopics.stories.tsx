// D35 (docs/plans/design-system/spec.md § Open decisions): how closed topics show in the desktop column. The
// list never shows them on load; both variants are the production column on the fixture topics (two closed
// topics) after Jakub clicked "2 closed". Helm Remote folds them in place (A) either way. Captions Czech, UI
// English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { ClosedTopicsView } from '../../topics/TopicStatusActions'
import { FRAME_CSS } from '../d34-topic-actions/notes'
import { Proposal } from '../proposal'

const NOTES: Record<ClosedTopicsView, { variant: string; note: string }> = {
	fold: {
		variant: 'A · sbalené „2 closed“ na konci',
		note: 'Uzavřená témata jsou na konci seznamu pod tichým řádkem „2 closed“; klik je rozbalí na místě (nejnovější nahoře), další klik sbalí. Při spuštění sbalené. Doporučuji: jsou po ruce a nepřekáží.',
	},
	list: {
		variant: 'B · samostatný seznam s Back',
		note: 'Řádek „2 closed“ otevře místo seznamu jen uzavřená témata s Back, jako Done today v Signals. Čistší seznam, ale k uzavřenému tématu je o krok dál.',
	},
}

function Desktop({ view }: { view: ClosedTopicsView }) {
	return (
		<Proposal decision="D35" variant={NOTES[view].variant} note={NOTES[view].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', proposal: { closedView: view, closedShown: true } }}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D35 Closed topics',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Fold: Story = { name: 'A · sbalené „2 closed“ na konci', args: { view: 'fold' } }
export const List: Story = { name: 'B · samostatný seznam s Back', args: { view: 'list' } }
