import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import type { RemoteDestination } from './RemoteNavigationMenu.js'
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
 * 1.5 s. A row pushes the thread as a page with Back; from 800px the list and the thread sit side by
 * side (§9 ruling 126).
 */
function Harness({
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
	textLinks = false,
	markdown = false,
}: {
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
	textLinks?: boolean
	markdown?: boolean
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
			textLinks,
			markdown,
		}
		const signals = fixture.enableSignals(options)
		window.__remoteSignalsFixture = signals
		return { fixture, signals }
	})
	useEffect(() => () => state.signals.dispose(), [state])
	return <RemoteWorkspace transport={state.fixture.transport} initialDestination={destination} initialSignal={thread} />
}

const meta = {
	title: 'Views/Helm Remote/Signals',
	component: Harness,
	parameters: { layout: 'fullscreen' },
	argTypes: {
		destination: { control: 'inline-radio', options: ['sessions', 'signals', 'usage'] },
		thread: { control: 'number' },
	},
} satisfies Meta<typeof Harness>
export default meta
type Story = StoryObj<typeof meta>

/** The list; a row pushes the thread. */
export const Default: Story = { args: {} }
/** The merge ask open (quick answers Ano / Ne, the answer capsule at the bottom). */
export const Ask: Story = { args: { thread: 102 } }
/** The design ask open (four quick answers, the last one near the 80-unit limit, and three links). */
export const DesignAsk: Story = { args: { thread: 101 } }
/** The dispatcher's long answer open: read, then Done. */
export const Answer: Story = { args: { thread: 104 } }
/** A GitHub review: its head and Open on GitHub. */
export const Review: Story = { args: { thread: 105 } }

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

/**
 * An ask whose title and body carry URLs: each opens in a new tab like the links below it, the
 * sentence's full stop and the parentheses stay text, a long URL wraps, a host with no scheme stays text.
 */
export const TextLinks: Story = { args: { thread: 120, textLinks: true } }

/**
 * An ask the agent wrote in Markdown (the shape of Signals #587): its page renders the body like topic
 * text — bold, a table that scrolls sideways when it is wider than the phone, a list, a labelled link —
 * while raw HTML stays text; its row shows the title and preview as plain words.
 */
export const Markdown: Story = { args: { thread: 121, markdown: true } }
