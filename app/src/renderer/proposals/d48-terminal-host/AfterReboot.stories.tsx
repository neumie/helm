// D48 (docs/plans/design-system/spec.md § Open decisions): how Helm says the terminal host is unavailable.
// State: Po restartu Macu, taby čekají na host. Each variant is the production terminal workspace; only the notice changes.
// Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { TerminalHostNotice } from './frame'

const meta: Meta<typeof TerminalHostNotice> = {
	title: 'Proposals/D48 Terminal host/After reboot',
	component: TerminalHostNotice,
	parameters: { layout: 'fullscreen' },
	args: { state: 'reboot' },
}
export default meta
type Story = StoryObj<typeof TerminalHostNotice>

export const Card: Story = { name: 'A · karta v panelu', args: { variant: 'A' } }
export const Row: Story = { name: 'B · lišta nahoře', args: { variant: 'B' } }
export const Toast: Story = { name: 'C · toast a stav tabu', args: { variant: 'C' } }
