// D29 on the phone (Helm Remote, 390 px): each variant's list and the opened Údržba side by side. See
// Topics.stories.tsx for the data. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Proposal } from '../proposal'
import { PhoneA, PhoneB, PhoneC } from './TopicsPhone'
import './topics.css'

function Variant({ variant, label, note }: { variant: 'a' | 'b' | 'c'; label: string; note: string }) {
	return (
		<Proposal decision="D29" variant={label} note={note}>
			{variant === 'a' ? <PhoneA /> : variant === 'b' ? <PhoneB /> : <PhoneC />}
		</Proposal>
	)
}

const meta: Meta<typeof Variant> = {
	title: 'Proposals/D29 Topics/Phone',
	component: Variant,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Variant>

export const InSignals: Story = {
	name: 'A · sekce v Signals',
	args: {
		variant: 'a',
		label: 'A · sekce v Signals',
		note: 'Na telefonu je pás Topics nahoře na stránce Signals; téma se otevře jako stránka s Back (jako vlákno podle D28).',
	},
}

export const Tiles: Story = {
	name: 'B · vlastní záložka s dlaždicemi',
	args: {
		variant: 'b',
		label: 'B · vlastní záložka s dlaždicemi',
		note: 'Topics jako vlastní cíl v menu Remote; detail má přepínač Overview / History, protože dva sloupce se na telefon nevejdou.',
	},
}

export const Brief: Story = {
	name: 'C · stavový brief',
	args: {
		variant: 'c',
		label: 'C · stavový brief',
		note: 'Topics jako vlastní cíl v menu Remote, seřazené podle tahu; detail je ten samý brief jako na desktopu, jen užší.',
	},
}
