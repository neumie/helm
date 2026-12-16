// D45, the off state: no dispatcher terminal set (`helm dispatcher here` not run yet). Both places are shown
// (variant C); the tile icon and the page button are dim, the tooltip says why and a click on the page button
// says it beside it. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Desktop } from './desktop'

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D45 Topic brief/Off',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
	args: { open: 'udrzba', dispatcher: 'unset', place: 'both' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Unset: Story = { name: 'Dispečer nenastaven' }
