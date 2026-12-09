// D31 (docs/plans/design-system/spec.md § Open decisions): Topic questions for Jakub no longer list in
// Signals (he reads and answers them in Topics). Does Signals still say they exist? Each variant is the
// production Signals column on the `asks` fixture, which carries four Topic questions; only the note
// changes. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import type { TopicQuestionsNote } from '../../signals/Signals'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import { Proposal } from '../proposal'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

const NOTES: Record<TopicQuestionsNote, { variant: string; note: string }> = {
	hidden: {
		variant: 'A · nic',
		note: 'Otázky z témat v Signals vůbec nejsou. Kolik jich čeká, ukazuje jen dlaždice tématu („You: 4 questions“) za přepínačem Topics. Nejčistší, ale v Signals nepoznáš, že v Tématech na tebe něco čeká. Doporučuji, pokud Témata otevíráš denně.',
	},
	line: {
		variant: 'B · dole „4 in Topics“',
		note: 'Spodní řádek seznamu („Done today · filtered“) má navíc „4 in Topics“; klik přepne sloupec na Témata. Tiché připomenutí, nic se nepočítá do Needs you.',
	},
	row: {
		variant: 'C · řádek nahoře',
		note: 'Nad sekcemi jeden řádek „? 4 questions in Topics →“; klik přepne na Témata. Je vidět hned, ale zabere řádek a do Needs you se nepočítá.',
	},
}

function Column({ note }: { note: TopicQuestionsNote }) {
	return (
		<Proposal decision="D31" variant={NOTES[note].variant} note={NOTES[note].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'signals' }} topicQuestions={note} />
		</Proposal>
	)
}

const meta: Meta<typeof Column> = {
	title: 'Proposals/D31 Topic questions in Signals',
	component: Column,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Column>

export const Hidden: Story = { name: 'A · nic', args: { note: 'hidden' } }
export const Line: Story = { name: 'B · dole „4 in Topics“', args: { note: 'line' } }
export const Row: Story = { name: 'C · řádek nahoře', args: { note: 'row' } }
