// D41 (docs/plans/design-system/spec.md § Open decisions): what a topic tile says under its title (questions,
// worktrees and agents, PRs, tasks) without glyphs to learn. Each variant is the production desktop column on the
// fixture topics; only the count line changes. Captions Czech, UI English. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import { DEFAULT_TOPIC_PRESENTATION, type TopicTileMetaStyle } from '../../topics/presentation'
import { FRAME_CSS, TILE_NOTES } from '../d40-topic-decisions/notes'
import { Proposal } from '../proposal'

function Desktop({ style }: { style: TopicTileMetaStyle }) {
	return (
		<Proposal decision="D41" variant={TILE_NOTES[style].variant} note={TILE_NOTES[style].note} css={FRAME_CSS}>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', presentation: { ...DEFAULT_TOPIC_PRESENTATION, tileMeta: style } }}
			/>
		</Proposal>
	)
}

const meta: Meta<typeof Desktop> = {
	title: 'Proposals/D41 Topic tile counts/Desktop',
	component: Desktop,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Desktop>

export const Words: Story = { name: 'A · slova', args: { style: 'words' } }
export const Actionable: Story = { name: 'B · jen co čeká na tebe', args: { style: 'actionable' } }
export const GlyphWords: Story = { name: 'C · ikona a slovo', args: { style: 'glyph-words' } }
