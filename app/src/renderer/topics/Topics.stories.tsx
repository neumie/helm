import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../signals/SignalsWorkspace'
import { withPresetTheme } from '../storybook/preset-theme'

/**
 * Topics (§3.31, Jakub's pick D29 B 2026-12-09): the left column's header switches Signals | Topics.
 * Topics lists one filled tile per topic, grouped by area: title, whose move it is (You in the warning
 * tone), the next step, then questions for you (?), worktrees (⎇, ● when an agent works), open pull
 * requests (◇) and tasks (□). A tile opens the topic page over the terminals: state and next step on
 * top, history with filters on the left, questions for you (Answer), questions waiting on others,
 * what is live and decisions on the right. Esc or Back closes it. The production column on the
 * fixture topics (2026-12-09 from Jakub's vault, Okena and ClientCare).
 */
const meta: Meta<typeof SignalsWorkspace> = {
	title: 'Views/Topics',
	component: SignalsWorkspace,
	parameters: { layout: 'fullscreen' },
	args: { scenario: 'asks', topics: { start: 'topics' } },
}

export default meta
type Story = StoryObj<typeof SignalsWorkspace>

/** The tiles, grouped by area; Údržba and Časová osa wait on you. */
export const Tiles: Story = {}

/**
 * Closing a topic with open questions (§9 ruling 146, Jakub 2026-12-17): Close topic asks first with
 * "Close and drop N open questions" and Cancel beside the actions; only that drops them with the close.
 */
export const CloseWithOpenQuestions: Story = {
	args: { topics: { start: 'topics', open: 'udrzba' } },
	play: async ({ canvas, userEvent }) => {
		await userEvent.click(await canvas.findByRole('button', { name: 'Close topic' }))
	},
}

/** Údržba open over the terminals. Answer a question for you: it goes to Helm as yours. */
export const Topic: Story = { args: { topics: { start: 'topics', open: 'udrzba' } } }

/** Answering takes a second (the sending state). */
export const Answering: Story = { args: { topics: { start: 'topics', open: 'udrzba', answerDelay: 1_500 } } }

/** Signals with its Signals | Topics switch in the header. */
export const SignalsWithSwitch: Story = { args: { topics: { start: 'signals' } } }

/** No topics yet. */
export const Empty: Story = { args: { topics: { start: 'topics', scenario: 'empty' } } }

/** The daemon unreachable. */
export const Unreachable: Story = { args: { topics: { start: 'topics', scenario: 'error' } } }

/**
 * A long state as Markdown (§3.31 Text): `helm topic show topics-vznik` verbatim, paragraphs and a
 * list instead of one block, 66ch measure, folded to eight lines with Show all. Helm is dark only
 * (§2.8); the second contrast check is High contrast.
 */
export const LongState: Story = { args: { topics: { start: 'topics', open: 'topics-vznik' } } }

/** The same under the High contrast preset. */
export const LongStateHighContrast: Story = {
	args: { topics: { start: 'topics', open: 'topics-vznik' } },
	decorators: [withPresetTheme('high-contrast')],
}

/** Markdown in history and decisions: a note with code, a list and a link; a bold decision. */
export const MarkdownHistory: Story = { args: { topics: { start: 'topics', open: 'helm-temata' } } }

/**
 * Údržba on You because its design worktree sits in Okena's Human column (Jakub 2026-12-11: "it must
 * always say why"): under that worktree in Live, what its agent last said in its terminal as Markdown,
 * and Show in Okena, which focuses that terminal.
 */
export const AgentWaiting: Story = { args: { topics: { start: 'topics', open: 'udrzba', agentWaits: 'message' } } }

/** A long last message: its end (the ask) with a note that the earlier part is in the terminal. */
export const AgentWaitingLong: Story = { args: { topics: { start: 'topics', open: 'udrzba', agentWaits: 'long' } } }

/** Okena could not give the message: the page still says the agent waits, with Show in Okena. */
export const AgentWaitingUnread: Story = { args: { topics: { start: 'topics', open: 'udrzba', agentWaits: 'unread' } } }

/**
 * Brief me (§9 ruling 144, Jakub's pick D45 A): hover a tile, its bubble icon replaces the age. A click
 * asks the dispatcher for a brief; `Sent to dispatcher …` stays under the tile for a moment.
 */
export const BriefMe: Story = { args: { topics: { start: 'topics', briefDelay: 600 } } }

/** The dispatcher works: the request is queued for after its turn. */
export const BriefMeQueued: Story = { args: { topics: { start: 'topics', dispatcher: 'working' } } }

/** No dispatcher terminal set: the icon is dim, its tooltip and a click say why under the tile. */
export const BriefMeOff: Story = { args: { topics: { start: 'topics', dispatcher: 'unset' } } }

/**
 * Search (§9 ruling 145): the field under the header holds a query on load; the daemon's own matcher over the
 * fixture topics answers. Ids `JVS·1`, `HELM·2`, questions `Q101`: type them, or words without accents.
 */
export const Search: Story = { args: { topics: { start: 'topics', query: 'faktur' } } }

/**
 * Visuals (§9 ruling 147): what agents attached to Údržba. The first question's visuals sit beside it (two
 * screenshots and a small live preview of this Storybook, which a click expands); the topic's own follow For you
 * as a compact list (thumbnails, live pages that open expanded, a page off the embed list), hidden or replaced
 * ones under "N hidden".
 */
export const Visuals: Story = { args: { topics: { start: 'topics', open: 'udrzba', visuals: true } } }

/** The image lightbox open: ← → step through every image of the page, Esc or a click beside it closes. */
export const VisualsLightbox: Story = {
	args: { topics: { start: 'topics', open: 'udrzba', visuals: true, visual: 'lightbox' } },
}

/** The live page expanded over the whole topic page (the same frame, never reloaded); Esc collapses it. */
export const VisualsExpanded: Story = {
	args: { topics: { start: 'topics', open: 'udrzba', visuals: true, visual: 'expanded' } },
}

/**
 * Nothing answers at a live page's address: it says so with Retry and Open in browser, never an empty frame;
 * image reads fail too (Image not loaded, Retry).
 */
export const VisualsUnreachable: Story = {
	args: { topics: { start: 'topics', open: 'udrzba', visuals: true, unreachable: true, visualsFail: true } },
}
