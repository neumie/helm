// D45 (docs/plans/design-system/spec.md § Open decisions): where the Topics column offers "Brief me", which asks the
// dispatcher agent to explain a topic (what is being worked on, what is done, what runs, what waits for Jakub, next).
// Each variant is the production desktop column on the fixture topics with Údržba open; only the action's place
// changes. Clicking works against the in-memory fixture (the dispatcher idle: "Sent to dispatcher"). Captions Czech,
// UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Desktop } from './desktop'

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D45 Topic brief/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
	args: { open: 'udrzba', dispatcher: 'idle' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Tile: Story = { name: 'A · ikona na dlaždici', args: { place: 'tile' } }
export const Page: Story = { name: 'B · tlačítko na stránce', args: { place: 'page' } }
export const Both: Story = { name: 'C · obojí', args: { place: 'both' } }
