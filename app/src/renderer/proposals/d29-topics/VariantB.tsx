// D29 variant B · Topics tab with tiles: the column gets a Signals | Topics switch; Topics lists one filled tile
// per topic (no border), grouped by area. A tile opens a full page over the terminals: the timeline on the left,
// what needs deciding and what is live on the right.
import { useState } from 'react'
import { DecisionList, Heading, LiveList, QuestionList, Timeline, TurnGlyph } from './TopicsParts'
import {
	TOPICS,
	TOPIC_BY_SLUG,
	TURN_WORD,
	type Topic,
	type TopicEventKind,
	age,
	liveCounts,
	openQuestionsFor,
} from './topics-model'

export function ColumnSwitch({ active }: { active: 'signals' | 'topics' }) {
	return (
		<header className="signals-title topics-switch-title">
			<span className="topics-switch" role="tablist" aria-label="Column">
				<button type="button" role="tab" aria-selected={active === 'signals'} className="topics-switch-tab">
					Signals
				</button>
				<button type="button" role="tab" aria-selected={active === 'topics'} className="topics-switch-tab">
					Topics
				</button>
			</span>
			<button type="button" className="signals-title-btn">
				New topic
			</button>
		</header>
	)
}

function Tile({ topic, selected, onOpen }: { topic: Topic; selected: boolean; onOpen(): void }) {
	const counts = liveCounts(topic)
	const forJakub = openQuestionsFor(topic, 'jakub').length
	return (
		<button type="button" className="topics-tile" data-selected={selected ? 'true' : undefined} onClick={onOpen}>
			<span className="topics-tile-head">
				<span className="topics-tile-title">{topic.title}</span>
				<span className="topics-tile-turn" data-turn={topic.turn}>
					<TurnGlyph turn={topic.turn} /> {TURN_WORD[topic.turn]}
				</span>
			</span>
			<span className="topics-tile-next">{topic.next}</span>
			<span className="topics-tile-meta">
				{forJakub > 0 ? <span data-attention="true">? {forJakub}</span> : null}
				{counts.worktrees > 0 ? <span>⎇ {counts.worktrees}</span> : null}
				{counts.prs > 0 ? <span>◇ {counts.prs}</span> : null}
				{counts.tasks > 0 ? <span>□ {counts.tasks}</span> : null}
				<span className="topics-tile-age">{age(topic.updatedAt)}</span>
			</span>
		</button>
	)
}

export function TopicsTilesB({ open, onOpen }: { open: string | null; onOpen(slug: string): void }) {
	const areas = [...new Set(TOPICS.map(topic => topic.area))]
	return (
		<div className="signals topics-b-column">
			<ColumnSwitch active="topics" />
			<div className="signals-scroll topics-b-list">
				{areas.map(area => (
					<section key={area} className="topics-b-area" aria-label={area}>
						<div className="topics-b-area-label">{area}</div>
						{TOPICS.filter(topic => topic.area === area).map(topic => (
							<Tile key={topic.slug} topic={topic} selected={open === topic.slug} onOpen={() => onOpen(topic.slug)} />
						))}
					</section>
				))}
			</div>
		</div>
	)
}

const FILTERS: readonly { label: string; kinds: readonly TopicEventKind[] | null }[] = [
	{ label: 'All', kinds: null },
	{ label: 'Decisions', kinds: ['decision'] },
	{ label: 'Meetings', kinds: ['meeting'] },
	{ label: 'Agents', kinds: ['agent', 'pr'] },
	{ label: 'Tasks', kinds: ['task'] },
]

export function TopicPageB({ topic, onClose }: { topic: Topic; onClose(): void }) {
	const [filter, setFilter] = useState(0)
	const kinds = FILTERS[filter]?.kinds ?? null
	const events = kinds === null ? topic.events : topic.events.filter(event => kinds.includes(event.kind))
	return (
		<section className="topics-b-page" aria-label={topic.title}>
			<header className="topics-b-page-head">
				<div className="topics-b-page-title">
					<button type="button" className="signals-title-btn" onClick={onClose}>
						Back
					</button>
					<h2>{topic.title}</h2>
					<span className="topics-dim">{topic.area}</span>
					<span className="topics-b-page-turn" data-turn={topic.turn}>
						<TurnGlyph turn={topic.turn} /> {topic.turnText}
					</span>
					<button type="button" className="signals-title-btn">
						Open note
					</button>
				</div>
				<p className="topics-state">{topic.state}</p>
				<p className="topics-next">
					<span className="topics-next-label">Next</span>
					{topic.next}
				</p>
			</header>
			<div className="topics-b-page-cols">
				<div className="topics-b-main">
					<div className="topics-b-filter" role="tablist" aria-label="Show">
						{FILTERS.map((item, index) => (
							<button
								key={item.label}
								type="button"
								role="tab"
								aria-selected={index === filter}
								className="topics-switch-tab"
								onClick={() => setFilter(index)}
							>
								{item.label}
							</button>
						))}
					</div>
					<Timeline events={events} />
				</div>
				<div className="topics-b-side">
					<Heading count={openQuestionsFor(topic, 'jakub').length}>For you</Heading>
					<QuestionList questions={openQuestionsFor(topic, 'jakub')} answerable />
					<Heading count={openQuestionsFor(topic, 'others').length}>Waiting on others</Heading>
					<QuestionList questions={openQuestionsFor(topic, 'others')} />
					<Heading>Live</Heading>
					<LiveList links={topic.links} />
					<Heading count={topic.decisions.length}>Decisions</Heading>
					<DecisionList decisions={topic.decisions} />
				</div>
			</div>
		</section>
	)
}

export function useVariantB(initial: string | null) {
	const [open, setOpen] = useState<string | null>(initial)
	const topic = open === null ? undefined : TOPIC_BY_SLUG.get(open)
	return {
		column: (
			<>
				<TopicsTilesB open={open} onOpen={setOpen} />
				{topic ? <TopicPageB topic={topic} onClose={() => setOpen(null)} /> : null}
			</>
		),
	}
}
