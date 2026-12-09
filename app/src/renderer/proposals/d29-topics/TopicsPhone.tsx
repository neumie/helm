// D29 proposal only: each variant on a phone (Helm Remote, 390 px), the list and the opened Údržba side by side.
// Remote would get a Topics read contract like /v1/signals (proposal.md § Telefon); here the frames are static.
import { type ReactNode, useState } from 'react'
import { Band, DecisionList, Heading, LiveList, QuestionList, Timeline, TurnGlyph, countLine } from './TopicsParts'
import { TopicDetailA } from './VariantA'
import { TopicBriefC } from './VariantC'
import {
	TOPICS,
	TOPIC_BY_SLUG,
	TURN_WORD,
	type Topic,
	type TopicTurn,
	age,
	liveCounts,
	openQuestionsFor,
} from './topics-model'

function PhoneFrame({ title, back, children }: { title: string; back?: boolean; children: ReactNode }) {
	return (
		<div className="topics-phone">
			<header className="topics-phone-bar">
				<span className="topics-phone-nav" aria-hidden="true">
					{back ? '‹' : '≡'}
				</span>
				<span className="topics-phone-title">{title}</span>
			</header>
			<div className="topics-phone-body">{children}</div>
		</div>
	)
}

function PhoneRow({ topic, what, side }: { topic: Topic; what: string; side: string }) {
	return (
		<li className="signals-tr" data-section="needs">
			<span className="signals-edge" />
			<span className="signals-glyph">
				<TurnGlyph turn={topic.turn} />
			</span>
			<span className="signals-td-ref">{topic.title}</span>
			<span className="signals-td-age">{age(topic.updatedAt)}</span>
			<span className="signals-td-what">{what}</span>
			<span className="signals-td-agent">{side}</span>
			<span className="signals-td-detail">{countLine(topic)}</span>
			<span className="signals-edge" />
		</li>
	)
}

const UDRZBA = TOPIC_BY_SLUG.get('udrzba') as Topic

function noop() {}

export function PhoneA() {
	return (
		<div className="topics-phones">
			<PhoneFrame title="Signals">
				<div className="signals topics-phone-signals">
					<section className="signals-section">
						<Band label="Topics" count={TOPICS.length} tone="new" />
						<ul className="signals-table">
							{TOPICS.map(topic => (
								<PhoneRow key={topic.slug} topic={topic} what={topic.next} side={TURN_WORD[topic.turn]} />
							))}
						</ul>
					</section>
					<section className="signals-section">
						<Band label="Needs you" count={2} tone="new" />
						<ul className="signals-table">
							<li className="signals-tr" data-section="needs">
								<span className="signals-edge" />
								<span className="signals-glyph">?</span>
								<span className="signals-td-ref">dispatcher</span>
								<span className="signals-td-age">12m</span>
								<span className="signals-td-what">Merge PR #1051?</span>
								<span className="signals-td-agent" />
								<span className="signals-edge" />
							</li>
						</ul>
					</section>
				</div>
			</PhoneFrame>
			<PhoneFrame title={UDRZBA.title} back>
				<div className="topics-phone-page">
					<TopicDetailA topic={UDRZBA} onClose={noop} />
				</div>
			</PhoneFrame>
		</div>
	)
}

function PhoneTiles() {
	const areas = [...new Set(TOPICS.map(topic => topic.area))]
	return (
		<div className="signals topics-b-list topics-phone-tiles">
			{areas.map(area => (
				<section key={area} className="topics-b-area">
					<div className="topics-b-area-label">{area}</div>
					{TOPICS.filter(topic => topic.area === area).map(topic => {
						const counts = liveCounts(topic)
						const forJakub = openQuestionsFor(topic, 'jakub').length
						return (
							<button key={topic.slug} type="button" className="topics-tile">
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
									{counts.tasks > 0 ? <span>□ {counts.tasks}</span> : null}
									<span className="topics-tile-age">{age(topic.updatedAt)}</span>
								</span>
							</button>
						)
					})}
				</section>
			))}
		</div>
	)
}

function PhonePageB({ topic }: { topic: Topic }) {
	const [tab, setTab] = useState<'overview' | 'history'>('overview')
	return (
		<div className="signals topics-phone-b">
			<div className="topics-phone-b-head">
				<span className="topics-tile-turn" data-turn={topic.turn}>
					<TurnGlyph turn={topic.turn} /> {topic.turnText}
				</span>
				<p className="topics-state">{topic.state}</p>
				<p className="topics-next">
					<span className="topics-next-label">Next</span>
					{topic.next}
				</p>
				<div className="topics-b-filter" role="tablist">
					<button
						type="button"
						role="tab"
						className="topics-switch-tab"
						aria-selected={tab === 'overview'}
						onClick={() => setTab('overview')}
					>
						Overview
					</button>
					<button
						type="button"
						role="tab"
						className="topics-switch-tab"
						aria-selected={tab === 'history'}
						onClick={() => setTab('history')}
					>
						History
					</button>
				</div>
			</div>
			{tab === 'overview' ? (
				<div className="topics-phone-b-body">
					<Heading count={openQuestionsFor(topic, 'jakub').length}>For you</Heading>
					<QuestionList questions={openQuestionsFor(topic, 'jakub')} answerable />
					<Heading count={openQuestionsFor(topic, 'others').length}>Waiting on others</Heading>
					<QuestionList questions={openQuestionsFor(topic, 'others')} />
					<Heading>Live</Heading>
					<LiveList links={topic.links} kinds={['worktree', 'pr', 'task']} />
					<Heading count={topic.decisions.length}>Decisions</Heading>
					<DecisionList decisions={topic.decisions} limit={4} />
				</div>
			) : (
				<div className="topics-phone-b-body">
					<Timeline events={topic.events} />
				</div>
			)}
		</div>
	)
}

export function PhoneB() {
	return (
		<div className="topics-phones">
			<PhoneFrame title="Topics">
				<PhoneTiles />
			</PhoneFrame>
			<PhoneFrame title={UDRZBA.title} back>
				<PhonePageB topic={UDRZBA} />
			</PhoneFrame>
		</div>
	)
}

const GROUPS: readonly { label: string; turn: TopicTurn }[] = [
	{ label: 'Your move', turn: 'jakub' },
	{ label: 'Agents working', turn: 'agent' },
	{ label: 'Waiting on others', turn: 'others' },
]

export function PhoneC() {
	return (
		<div className="topics-phones">
			<PhoneFrame title="Topics">
				<div className="signals topics-phone-signals">
					{GROUPS.map(group => {
						const topics = TOPICS.filter(topic => topic.turn === group.turn)
						if (topics.length === 0) return null
						return (
							<section key={group.label} className="signals-section">
								<Band label={group.label} count={topics.length} tone={group.turn === 'jakub' ? 'new' : undefined} />
								<ul className="signals-table">
									{topics.map(topic => (
										<PhoneRow
											key={topic.slug}
											topic={topic}
											what={topic.turn === 'jakub' ? topic.turnText.replace(/^You: /, '') : topic.next}
											side={topic.area}
										/>
									))}
								</ul>
							</section>
						)
					})}
				</div>
			</PhoneFrame>
			<PhoneFrame title={UDRZBA.title} back>
				<TopicBriefC topic={UDRZBA} onClose={noop} phone />
			</PhoneFrame>
		</div>
	)
}
