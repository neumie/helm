// D29 variant C · Topics as a status brief: the column's Topics tab groups topics by whose move it is (Your move,
// Agents working, Waiting on others) in the Signals row grammar; a topic opens one reading column over the
// terminals that reads top to bottom like a status report, the same order on the phone.
import { useState } from 'react'
import { Band, DecisionList, LiveList, QuestionList, Timeline, TurnGlyph, countLine } from './TopicsParts'
import { ColumnSwitch } from './VariantB'
import { TOPICS, TOPIC_BY_SLUG, type Topic, type TopicTurn, age, openQuestionsFor } from './topics-model'

const GROUPS: readonly { label: string; turns: readonly TopicTurn[] }[] = [
	{ label: 'Your move', turns: ['jakub'] },
	{ label: 'Agents working', turns: ['agent'] },
	{ label: 'Waiting on others', turns: ['others'] },
	{ label: 'Quiet', turns: ['idle'] },
]

function BriefRow({ topic, selected, onOpen }: { topic: Topic; selected: boolean; onOpen(): void }) {
	return (
		<li
			className="signals-tr"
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
			<span className="signals-td-what">
				{topic.turn === 'jakub' ? topic.turnText.replace(/^You: /, '') : topic.next}
			</span>
			<span className="signals-td-agent">{topic.area}</span>
			<span className="signals-td-detail">{countLine(topic)}</span>
			<span className="signals-edge" />
		</li>
	)
}

export function TopicsBriefListC({ open, onOpen }: { open: string | null; onOpen(slug: string): void }) {
	return (
		<div className="signals topics-c-column">
			<ColumnSwitch active="topics" />
			<div className="signals-scroll">
				<div className="signals-list">
					{GROUPS.map(group => {
						const topics = TOPICS.filter(topic => group.turns.includes(topic.turn))
						if (topics.length === 0) return null
						return (
							<section key={group.label} className="signals-section" aria-label={group.label}>
								<Band
									label={group.label}
									count={topics.length}
									tone={group.label === 'Your move' ? 'new' : undefined}
								/>
								<ul className="signals-table">
									{topics.map(topic => (
										<BriefRow
											key={topic.slug}
											topic={topic}
											selected={open === topic.slug}
											onOpen={() => onOpen(topic.slug)}
										/>
									))}
								</ul>
							</section>
						)
					})}
				</div>
			</div>
		</div>
	)
}

/** The brief: one column at the reading measure. Used on desktop over the terminals and as the phone page. */
export function TopicBriefC({ topic, onClose, phone }: { topic: Topic; onClose(): void; phone?: boolean }) {
	const forJakub = openQuestionsFor(topic, 'jakub')
	const forOthers = openQuestionsFor(topic, 'others')
	return (
		<article className="topics-c-brief" data-phone={phone ? 'true' : undefined} aria-label={topic.title}>
			<div className="topics-c-measure">
				<div className="topics-c-toolbar">
					<button type="button" className="signals-title-btn" onClick={onClose}>
						Back
					</button>
					<span className="topics-dim">
						{topic.area} · updated {age(topic.updatedAt)} ago
					</span>
					<button type="button" className="signals-title-btn">
						Open note
					</button>
				</div>
				<h2 className="topics-c-title">{topic.title}</h2>
				<p className="topics-c-lead">{topic.state}</p>
				<dl className="topics-c-now">
					<dt>Next</dt>
					<dd>{topic.next}</dd>
					<dt>Whose move</dt>
					<dd data-turn={topic.turn}>
						<TurnGlyph turn={topic.turn} /> {topic.turnText}
					</dd>
				</dl>
				<h3 className="topics-c-h">For you · {forJakub.length}</h3>
				<QuestionList questions={forJakub} numbered answerable />
				<h3 className="topics-c-h">Waiting on others · {forOthers.length}</h3>
				<QuestionList questions={forOthers} numbered />
				<h3 className="topics-c-h">Live</h3>
				<LiveList links={topic.links} kinds={['worktree', 'pr', 'task', 'meeting']} />
				<h3 className="topics-c-h">Decided · {topic.decisions.length}</h3>
				<DecisionList decisions={topic.decisions} />
				<h3 className="topics-c-h">History</h3>
				<Timeline events={topic.events} />
				<h3 className="topics-c-h">Documents</h3>
				<LiveList links={topic.links} kinds={['doc']} />
				<p className="topics-c-source">Source: {topic.note}</p>
			</div>
		</article>
	)
}

export function useVariantC(initial: string | null) {
	const [open, setOpen] = useState<string | null>(initial)
	const topic = open === null ? undefined : TOPIC_BY_SLUG.get(open)
	return {
		column: (
			<>
				<TopicsBriefListC open={open} onOpen={setOpen} />
				{topic ? (
					<div className="topics-c-over">
						<TopicBriefC topic={topic} onClose={() => setOpen(null)} />
					</div>
				) : null}
			</>
		),
	}
}
