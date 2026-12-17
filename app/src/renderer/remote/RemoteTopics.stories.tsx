import type { Meta, StoryObj } from '@storybook/react-vite'
import { useEffect, useState } from 'react'
import { withPresetTheme } from '../storybook/preset-theme.js'
import type { RemoteDestination } from './RemoteNavigationMenu.js'
import { RemoteWorkspace } from './RemoteWorkspace.js'
import { createRemoteFixture } from './remote-fixtures.js'
import type { TopicsFixture, TopicsFixtureOptions } from './topics-fixture.js'

declare global {
	interface Window {
		__remoteTopicsFixture?: TopicsFixture
	}
}

/**
 * The production `RemoteWorkspace` over the in-memory Topics host (topics-fixture.ts). Nothing here
 * reaches a daemon: an answer is recorded by the fixture. A tile pushes the topic as a page with Back
 * and an Overview / History switch; from 800px the tiles and the topic sit side by side (D29 phone B).
 */
function Harness({
	destination = 'topics',
	topic,
	readOnly = false,
	unsupported = false,
	empty = false,
	stale = false,
	unknown = false,
	production = false,
	agentWaits,
	okenaUrl,
	visuals = false,
	visualsFail = false,
}: {
	/** Údržba carries visuals (stand-in screenshots, a Storybook page, a page on the Mac). */
	visuals?: boolean
	/** With `visuals`: every image read fails (Retry). */
	visualsFail?: boolean
	agentWaits?: TopicsFixtureOptions['agentWaits']
	okenaUrl?: string
	/** Mount as production does, with no destination: Remote opens on Topics when the host offers it. */
	production?: boolean
	destination?: RemoteDestination
	topic?: string
	readOnly?: boolean
	unsupported?: boolean
	empty?: boolean
	stale?: boolean
	unknown?: boolean
}) {
	const [state] = useState(() => {
		const fixture = createRemoteFixture()
		const options: TopicsFixtureOptions = {
			readOnly,
			unsupported,
			empty,
			stale,
			unknown,
			...(agentWaits ? { agentWaits } : {}),
			...(okenaUrl ? { okenaUrl } : {}),
			...(visuals ? { visuals, visualsFail } : {}),
		}
		const topics = fixture.enableTopics(options)
		window.__remoteTopicsFixture = topics
		return { fixture, topics }
	})
	useEffect(() => () => state.topics.dispose(), [state])
	return production ? (
		<RemoteWorkspace transport={state.fixture.transport} />
	) : (
		<RemoteWorkspace transport={state.fixture.transport} initialDestination={destination} initialTopic={topic} />
	)
}

const meta = {
	title: 'Views/Helm Remote/Topics',
	component: Harness,
	parameters: { layout: 'fullscreen' },
	argTypes: {
		destination: { control: 'inline-radio', options: ['sessions', 'signals', 'topics', 'usage'] },
		topic: { control: 'text' },
	},
} satisfies Meta<typeof Harness>
export default meta
type Story = StoryObj<typeof meta>

/** The tiles, grouped by area; a tile pushes the topic. */
export const Tiles: Story = { args: {} }
/** Údržba open: its state, three questions for you with Answer, live work and decisions. */
export const Topic: Story = { args: { topic: 'udrzba' } }
/** A device with read only: no Answer buttons. */
export const ReadOnly: Story = { args: { readOnly: true, topic: 'udrzba' } }
/** The next answer comes back stale: the question was answered elsewhere. */
export const Stale: Story = { args: { stale: true, topic: 'udrzba' } }
/** The next answer applies but its response is lost: Not confirmed, no retry. */
export const Unknown: Story = { args: { unknown: true, topic: 'udrzba' } }
/** No topics yet. */
export const Empty: Story = { args: { empty: true } }
/** As production mounts it: Remote opens on Topics, first in the drawer (Jakub 2026-12-09). */
export const OpensOnTopics: Story = { args: { production: true } }
/** As production mounts it on an older host without Topics: it opens on the live conversations. */
export const OpensOnSessionsWithoutTopics: Story = { args: { production: true, unsupported: true } }
/** An older host without Topics: no Topics item in the drawer. */
export const Unsupported: Story = { args: { unsupported: true, destination: 'sessions' } }

/** A long Markdown state on a phone (§3.31 Text): folded to eight lines with Show all. */
export const LongState: Story = {
	args: { topic: 'topics-vznik' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
/** The same under the High contrast preset. */
export const LongStateHighContrast: Story = {
	args: { topic: 'topics-vznik' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
	decorators: [withPresetTheme('high-contrast')],
}
/** Wide: tiles beside the topic. */
export const LongStateWide: Story = { args: { topic: 'topics-vznik' } }
/** Markdown in history (Overview / History switch) and decisions. */
export const MarkdownHistory: Story = {
	args: { topic: 'helm-temata' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}

/**
 * Údržba on You because its design worktree sits in Okena's Human column: under it in Live, what its
 * agent last said (Markdown) and Open Okena (the host's `topics.okenaWebUrl`, Okena's web client).
 */
export const AgentWaiting: Story = {
	args: { topic: 'udrzba', agentWaits: 'message', okenaUrl: 'https://okena.example.ts.net:8443/' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
/** Okena could not give the message, and no Okena address is set: the page still says the agent waits. */
export const AgentWaitingUnread: Story = {
	args: { topic: 'udrzba', agentWaits: 'unread' },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}

/**
 * Údržba with visuals (docs/plans/topics/visuals.md §7): its own screenshots after For you, the semafor variants
 * under the question they illustrate, a Storybook page the phone can open and a dev-server page that stays on the
 * Mac. A tap opens the image full screen. The layout is D47's default until Jakub picks (Proposals / D47).
 */
export const Visuals: Story = {
	args: { topic: 'udrzba', visuals: true },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
/** The images could not be read: each thumbnail offers Retry. */
export const VisualsFailed: Story = {
	args: { topic: 'udrzba', visuals: true, visualsFail: true },
	globals: { viewport: { value: 'mobile2', isRotated: false } },
}
