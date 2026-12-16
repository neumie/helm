// D45 frame: the production desktop column (Signals | Topics) on the fixture topics with one topic open; only
// where "Brief me" sits changes. Nothing here is imported by production.
import { SignalsWorkspace } from '../../signals/SignalsWorkspace'
import type { TopicBriefPlace } from '../../topics/brief-place'
import type { TopicsFixtureOptions } from '../../topics/topics-fixtures'
import { Proposal } from '../proposal'
import { BRIEF_NOTES, FRAME_CSS, OFF_NOTE } from './notes'

export function Desktop({
	place,
	open,
	dispatcher,
}: { place: TopicBriefPlace; open: string; dispatcher: NonNullable<TopicsFixtureOptions['dispatcher']> }) {
	const off = dispatcher === 'unset'
	return (
		<Proposal
			decision="D45"
			variant={off ? OFF_NOTE.variant : BRIEF_NOTES[place].variant}
			note={off ? OFF_NOTE.note : BRIEF_NOTES[place].note}
			css={FRAME_CSS}
		>
			<SignalsWorkspace
				scenario="asks"
				topics={{ start: 'topics', open, briefPlace: place, dispatcher, briefDelay: 600 }}
			/>
		</Proposal>
	)
}
