// D29 variant A · Topics in Signals: a Topics band at the top of the Signals list, one two-line row per topic in
// the Signals row grammar; a row opens a wider slide-over over the terminals (the detail panel's model).
import { useState } from 'react'
import { Band, DecisionList, Heading, LiveList, QuestionList, Timeline, TurnGlyph, countLine } from './TopicsParts'
import { TOPICS, TOPIC_BY_SLUG, TURN_WORD, type Topic, age, openQuestionsFor } from './topics-model'

function TopicRow({ topic, selected, onOpen }: { topic: Topic; selected: boolean; onOpen(): void }) {
	return (
		<li
			className="signals-tr topics-a-row"
			data-selected={selected ? 'true' : undefined}
			data-section="needs"
			onClick={onOpen}
			onKeyDown={event => {
				if (event.key === 'Enter') onOpen()
			}}
			tabIndex={-1}
		>
			<span className="signals-edge" />
			<span className="signals-glyph">
				<TurnGlyph turn={topic.turn} />
			</span>
			<span className="signals-td-ref">{topic.title}</span>
			<span className="signals-td-age">{age(topic.updatedAt)}</span>
			<span className="signals-td-what">{topic.next}</span>
			<span className="signals-td-agent topics-a-turn" data-turn={topic.turn}>
				{TURN_WORD[topic.turn]}
			</span>
			<span className="signals-td-detail">{countLine(topic)}</span>
			<span className="signals-edge" />
		</li>
	)
}

export function TopicsBandA({ open, onOpen }: { open: string | null; onOpen(slug: string): void }) {
	const mine = TOPICS.filter(topic => topic.turn === 'jakub').length
	return (
		<section className="signals-section topics-a-section" aria-label="Topics">
			<Band label="Topics" count={TOPICS.length} tone={mine > 0 ? 'new' : undefined} />
			<ul className="signals-table" aria-label="Topics">
				{TOPICS.map(topic => (
					<TopicRow key={topic.slug} topic={topic} selected={open === topic.slug} onOpen={() => onOpen(topic.slug)} />
				))}
			</ul>
		</section>
	)
}

export function TopicDetailA({ topic, onClose }: { topic: Topic; onClose(): void }) {
	const [allDecisions, setAllDecisions] = useState(false)
	const forJakub = openQuestionsFor(topic, 'jakub')
	const forOthers = openQuestionsFor(topic, 'others')
	return (
		<aside className="signals topics-a-detail" aria-label={topic.title}>
			<header className="signals-title">
				<span className="signals-title-text">
					<span className="signals-title-kind">
						<TurnGlyph turn={topic.turn} />
						{topic.title}
					</span>
					<span className="signals-title-context">{topic.area}</span>
				</span>
				<button type="button" className="signals-title-btn">
					Open note
				</button>
				<button type="button" className="signals-title-btn" onClick={onClose}>
					Close
				</button>
			</header>
			<div className="signals-scroll topics-a-body">
				<p className="topics-state">{topic.state}</p>
				<p className="topics-next">
					<span className="topics-next-label">Next</span>
					{topic.next}
				</p>
				<p className="topics-turn-line" data-turn={topic.turn}>
					{topic.turnText}
				</p>
				<Heading count={forJakub.length}>For you</Heading>
				<QuestionList questions={forJakub} answerable />
				<Heading count={forOthers.length}>Waiting on others</Heading>
				<QuestionList questions={forOthers} />
				<Heading>Live</Heading>
				<LiveList links={topic.links} kinds={['worktree', 'pr', 'task']} />
				<Heading
					count={topic.decisions.length}
					action={
						topic.decisions.length > 3 ? (
							<button type="button" className="topics-inline-btn" onClick={() => setAllDecisions(!allDecisions)}>
								{allDecisions ? 'Latest' : 'All'}
							</button>
						) : undefined
					}
				>
					Decisions
				</Heading>
				<DecisionList decisions={topic.decisions} {...(allDecisions ? {} : { limit: 3 })} />
				<Heading>Meetings and documents</Heading>
				<LiveList links={topic.links} kinds={['meeting', 'doc']} />
				<Heading>History</Heading>
				<Timeline events={topic.events} limit={8} />
			</div>
			<footer className="topics-footer">
				<span>{topic.note}</span>
			</footer>
		</aside>
	)
}

/** Desktop: the band in the real Signals column, the open topic in the slide-over. */
export function useVariantA(initial: string | null) {
	const [open, setOpen] = useState<string | null>(initial)
	const topic = open === null ? undefined : TOPIC_BY_SLUG.get(open)
	return {
		list: <TopicsBandA open={open} onOpen={slug => setOpen(slug === open ? null : slug)} />,
		column: topic ? <TopicDetailA topic={topic} onClose={() => setOpen(null)} /> : null,
	}
}
