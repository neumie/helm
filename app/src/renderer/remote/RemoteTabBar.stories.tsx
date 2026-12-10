import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { withPresetTheme } from '../storybook/preset-theme.js'
import type { RemoteDestination } from './RemoteNavigationMenu.js'
import { RemoteWorkspace } from './RemoteWorkspace.js'
import { createRemoteFixture } from './remote-fixtures.js'

/**
 * Helm Remote's bottom tab bar (D32 B, design-system §3.23, §9 ruling 131): the sections in a floating
 * frosted capsule like the composer's, the current one on a raised pill, Topics first. Badges: Signals
 * counts what needs you (the drawer's count), Topics the topics where it is your move. It hides while a
 * phone conversation is open; the navigation drawer keeps its section list. The production
 * `RemoteWorkspace` over the in-memory Signals and Topics hosts.
 */
function Phone({ destination }: { destination: RemoteDestination }) {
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
	return <RemoteWorkspace transport={fixture.remote.transport} initialDestination={destination} />
}

const meta: Meta<typeof Phone> = {
	title: 'Views/Helm Remote/Tab bar',
	component: Phone,
	parameters: { layout: 'fullscreen' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
	args: { destination: 'topics' },
	argTypes: { destination: { control: 'inline-radio', options: ['sessions', 'signals', 'topics', 'usage'] } },
}
export default meta
type Story = StoryObj<typeof Phone>

/** Where Remote opens: Topics, its badge the topics where it is your move. */
export const Topics: Story = {}

/** The live sessions; a conversation opened from here hides the bar on a phone. */
export const Sessions: Story = { args: { destination: 'sessions' } }

export const HighContrast: Story = { name: 'High contrast', decorators: [withPresetTheme('high-contrast')] }
