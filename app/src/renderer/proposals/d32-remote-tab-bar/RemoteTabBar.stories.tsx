// D32 (docs/plans/design-system/spec.md § Open decisions): Helm Remote's sections in a tab bar at the bottom
// of the phone. Each variant is the production RemoteWorkspace at 414px over the in-memory Signals and Topics
// hosts; only the bar changes (RemoteTabBar.tsx, mounted only inside `RemoteTabBarProposal`). Helm is
// dark-only (design-system §2.8), so the second look is the High contrast preset, not a light mode.
// Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import type { RemoteDestination } from '../../remote/RemoteNavigationMenu'
import { RemoteTabBarProposal, type RemoteTabBarVariant } from '../../remote/RemoteTabBar'
import { RemoteWorkspace } from '../../remote/RemoteWorkspace'
import { createRemoteFixture } from '../../remote/remote-fixtures'
import { withPresetTheme } from '../../storybook/preset-theme'
import { Proposal } from '../proposal'

// The workspace is 100dvh tall; inside the caption frame it takes the stage's height instead.
const FRAME_CSS = `
.proposal { height: 100dvh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

const NOTES: Record<RemoteTabBarVariant, { variant: string; note: string }> = {
	bar: {
		variant: 'A · lišta s ikonami',
		note: 'Klasická spodní lišta jako v aplikacích iPhonu: ikona a popisek, vybraná sekce modře, odznaky s počtem (Signals: čeká na tebe, Topics: tvůj tah). Pod ní místo pro home indikátor. V otevřené konverzaci zmizí, ať má chat celou obrazovku. Doporučuji: nejznámější, palec ji najde bez dívání.',
	},
	capsule: {
		variant: 'B · plovoucí kapsle',
		note: 'Stejné sekce v zaoblené mléčné kapsli, jakou má psací pole konverzace; vybraná sekce na světlejší pilulce. Ladí s Remote, ale zabere o kousek víc výšky.',
	},
	text: {
		variant: 'C · jen slova',
		note: 'Bez ikon: čtyři slova, vybrané na světlejší pilulce (jako přepínač Signals | Topics na desktopu). Nejtišší a nejnižší, ale hůř se trefuje bez dívání.',
	},
}

function Phone({ variant, destination }: { variant: RemoteTabBarVariant; destination: RemoteDestination }) {
	const [fixture] = useState(() => {
		const remote = createRemoteFixture()
		return { remote, signals: remote.enableSignals({}), topics: remote.enableTopics({}) }
	})
	useEffect(
		() => () => {
			fixture.signals.dispose()
			fixture.topics.dispose()
		},
		[fixture],
	)
	return (
		<Proposal decision="D32" variant={NOTES[variant].variant} note={NOTES[variant].note} css={FRAME_CSS}>
			<RemoteTabBarProposal value={variant}>
				<RemoteWorkspace transport={fixture.remote.transport} initialDestination={destination} />
			</RemoteTabBarProposal>
		</Proposal>
	)
}

const meta: Meta<typeof Phone> = {
	title: 'Proposals/D32 Remote tab bar',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
	args: { destination: 'signals' },
	argTypes: { destination: { control: 'inline-radio', options: ['sessions', 'signals', 'topics', 'usage'] } },
}
export default meta
type Story = StoryObj<typeof Phone>

export const Bar: Story = { name: 'A · lišta s ikonami', args: { variant: 'bar' } }
export const Capsule: Story = { name: 'B · plovoucí kapsle', args: { variant: 'capsule' } }
export const Text: Story = { name: 'C · jen slova', args: { variant: 'text' } }
export const BarHighContrast: Story = {
	name: 'A · lišta s ikonami (High contrast)',
	args: { variant: 'bar' },
	decorators: [withPresetTheme('high-contrast')],
}
export const CapsuleHighContrast: Story = {
	name: 'B · plovoucí kapsle (High contrast)',
	args: { variant: 'capsule' },
	decorators: [withPresetTheme('high-contrast')],
}
export const TextHighContrast: Story = {
	name: 'C · jen slova (High contrast)',
	args: { variant: 'text' },
	decorators: [withPresetTheme('high-contrast')],
}
