// D39 (docs/plans/design-system/spec.md § Open decisions): how a topic page offers snoozing. Each variant is the
// production desktop column with "Údržba & Servis" open; only the control changes. Click Pause / Snooze to see
// the menu. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicSnoozeControl } from '../../topics/TopicStatusActions'
import { FRAME_CSS } from '../d37-topic-page/notes'
import { Proposal } from '../proposal'

const NOTES: Record<TopicSnoozeControl, { variant: string; note: string }> = {
	'pause-menu': {
		variant: 'A · Pause otevře nabídku',
		note: 'Tlačítko Pause otevře nabídku: „Until I resume it“ (obyčejná pauza), pak Tomorrow / In 3 days / In a week (s datem vpravo, vždy v 8:00) a „Pick a date…“ (pole s datem). U pozastaveného tématu je vedle Resume „Snooze“ / „Change date“. Doporučuji: v hlavičce zůstanou dvě tlačítka (Pause, Close). Nasazeno, i na telefonu.',
	},
	'snooze-button': {
		variant: 'B · samostatné Snooze',
		note: 'Pause zůstane jedno klepnutí (pauza bez data) a vedle je samostatné tlačítko Snooze se stejnou nabídkou dnů. O klik rychlejší obyčejná pauza, ale v hlavičce tři tlačítka.',
	},
}

function Page({ control }: { control: TopicSnoozeControl }) {
	return (
		<Proposal decision="D39" variant={NOTES[control].variant} note={NOTES[control].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', open: 'udrzba', proposal: { snoozeControl: control } }}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Page> = {
	title: 'Proposals/D39 Snooze',
	component: Page,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Page>

export const PauseMenu: Story = { name: 'A · Pause otevře nabídku', args: { control: 'pause-menu' } }
export const SnoozeButton: Story = { name: 'B · samostatné Snooze', args: { control: 'snooze-button' } }
