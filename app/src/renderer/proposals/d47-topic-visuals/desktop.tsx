// D47 frame: the production desktop column (Signals | Topics) on the fixture topics with Údržba open and its visuals
// (canvas-drawn screenshots, this Storybook as a live page, an unreachable dev server, a preview off the embed list);
// only where the topic page shows them changes. Nothing here is imported by production.
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicVisualsLayout } from '../../topics/visuals-layout'
import { Proposal } from '../proposal'
import { FRAME_CSS, NOTES } from './notes'

export function Desktop({ layout, open }: { layout: TopicVisualsLayout; open: string }) {
	return (
		<Proposal decision="D47" variant={NOTES[layout].variant} note={NOTES[layout].note} css={FRAME_CSS}>
			<SignalsWorkspace scenario="asks" topics={{ start: 'topics', open, visuals: true, visualsLayout: layout }} />
		</Proposal>
	)
}
