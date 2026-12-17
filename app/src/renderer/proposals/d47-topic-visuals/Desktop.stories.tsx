// D47 (docs/plans/design-system/spec.md § Open decisions): where a topic page shows the images and live pages agents
// attach (docs/plans/topics/visuals.md). Each variant is the production desktop column on the fixture topics with
// Údržba open and its visuals; only the layout changes (app/src/renderer/topics/visuals-layout.ts). Thumbnails open
// the lightbox, a live page expands over the whole topic page, Hide and Show again work against the in-memory
// fixture. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Desktop } from './desktop'

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D47 Topic visuals/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
	args: { open: 'udrzba' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Section: Story = { name: 'A · sekce Vizuály (doporučuji)', args: { layout: 'section' } }
export const Stage: Story = { name: 'B · scéna nahoře', args: { layout: 'stage' } }
export const Beside: Story = { name: 'C · vedle otázky', args: { layout: 'beside' } }
