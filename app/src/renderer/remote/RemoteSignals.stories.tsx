import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import type { RemoteDestination } from './RemoteNavigationMenu.js'
import type { SignalsPresentation } from './RemoteSignals.js'
import { RemoteWorkspace } from './RemoteWorkspace.js'
import { createRemoteFixture } from './remote-fixtures.js'
import type { SignalsFixture, SignalsFixtureOptions } from './signals-fixture.js'

declare global {
	interface Window {
		__remoteSignalsFixture?: SignalsFixture
	}
}

/**
 * The production `RemoteWorkspace` over the in-memory Signals host (signals-fixture.ts). Nothing
 * here reaches a daemon or an agent: an answer goes pending and the fixture "types it in" after
 * 1.5 s. `presentation` is open decision D28 (Proposals / D28 Remote signals).
 */
function Harness({
	presentation = 'page',
	destination = 'signals',
	thread,
	unhealthy = false,
	readOnly = false,
	unsupported = false,
	stale = false,
	unknown = false,
	empty = false,
	omitted = 0,
	unconfirmed = false,
}: {
	presentation?: SignalsPresentation
	destination?: RemoteDestination
	thread?: number
	unhealthy?: boolean
	readOnly?: boolean
	unsupported?: boolean
	stale?: boolean
	unknown?: boolean
	empty?: boolean
	omitted?: number
	unconfirmed?: boolean
}) {
	const [state] = useState(() => {
		const fixture = createRemoteFixture()
		const options: SignalsFixtureOptions = {
			unhealthy,
			readOnly,
			unsupported,
			stale,
			unknown,
			empty,
			omitted,
			unconfirmed,
		}
		const signals = fixture.enableSignals(options)
		window.__remoteSignalsFixture = signals
		return { fixture, signals }
	})
	useEffect(() => () => state.signals.dispose(), [state])
	return (
		<RemoteWorkspace
			transport={state.fixture.transport}
			signalsPresentation={presentation}
			initialDestination={destination}
			initialSignal={thread}
		/>
	)
}

const meta = {
	title: 'Views/Helm Remote/Signals',
	component: Harness,
	parameters: { layout: 'fullscreen' },
	argTypes: {
		presentation: { control: 'inline-radio', options: ['page', 'inline', 'sheet'] },
		destination: { control: 'inline-radio', options: ['sessions', 'signals', 'usage'] },
		thread: { control: 'number' },
	},
} satisfies Meta<typeof Harness>
export default meta
type Story = StoryObj<typeof meta>

/** A · stránka: the list; a row pushes the thread. */
export const Page: Story = { args: { presentation: 'page' } }
/** A with the merge ask open (quick answers Ano / Ne, the answer capsule at the bottom). */
export const PageAsk: Story = { args: { presentation: 'page', thread: 102 } }
/** A with the design ask open (three quick answers and three links). */
export const PageDesignAsk: Story = { args: { presentation: 'page', thread: 101 } }
/** A with the dispatcher's long answer open: read, then Done. */
export const PageAnswer: Story = { args: { presentation: 'page', thread: 104 } }
/** A with a GitHub review: its head and Open on GitHub. */
export const PageReview: Story = { args: { presentation: 'page', thread: 105 } }

/** B · v seznamu: one row open at a time, its answer in the list. */
export const Inline: Story = { args: { presentation: 'inline' } }
export const InlineAsk: Story = { args: { presentation: 'inline', thread: 102 } }
export const InlineDesignAsk: Story = { args: { presentation: 'inline', thread: 101 } }
export const InlineAnswer: Story = { args: { presentation: 'inline', thread: 104 } }

/** C · list a sheet: the list stays, the thread rises in a bottom sheet. */
export const Sheet: Story = { args: { presentation: 'sheet' } }
export const SheetAsk: Story = { args: { presentation: 'sheet', thread: 102 } }
export const SheetDesignAsk: Story = { args: { presentation: 'sheet', thread: 101 } }
export const SheetAnswer: Story = { args: { presentation: 'sheet', thread: 104 } }

/** Mail needs permission and Slack failed: one dim line each above the sections, the tone on its glyph. */
export const Unhealthy: Story = { args: { unhealthy: true } }
/** Nothing waits: the resting words, and Done today 4. */
export const Empty: Story = { args: { empty: true } }
/** The host left threads out: Needs you reads `N+` and the list says how many are not shown. */
export const Omitted: Story = { args: { omitted: 12 } }
/** A device with read only: no answer controls, a note instead. */
export const ReadOnly: Story = { args: { readOnly: true, thread: 102 } }
/** The next write answers stale and the ask is renewed. */
export const Stale: Story = { args: { stale: true, thread: 102 } }
/** The next write answers unknown although it applied. */
export const Unknown: Story = { args: { unknown: true, thread: 102 } }
/**
 * Helm on the Mac took a phone answer and never confirmed it landed: "Not confirmed", and the answer
 * field is open again (a new answer replaces it).
 */
export const Unconfirmed: Story = { args: { unconfirmed: true, thread: 103 } }
/** An older host without Signals: no Signals item in the drawer. */
export const Unsupported: Story = { args: { unsupported: true, destination: 'sessions' } }
/** The session list with Signals waiting: the count on the navigation control. */
export const SessionsWithCount: Story = { args: { destination: 'sessions' } }
