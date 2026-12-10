// A decision, or an answer in a topic's history, with the question it settles (design-system §3.31, D40):
// what holds now in full colour, what was asked dim, so the two never read as one sentence. Desktop topic
// page and Helm Remote alike; each surface sizes it in its own stylesheet (topics.css, remote.css) through
// the `topic-qa` classes. With no question (every decision recorded before migration 53) it is just the
// text. The question is plain text (`topicPlainText`): a dim line of context, not a second Markdown block.
import type { ReactNode } from 'react'
import type { TopicDecisionStyle } from './presentation'
import { topicPlainText } from './topic-markdown'

export function TopicQA({
	style,
	question,
	label,
	mark,
	footer,
	children,
}: {
	style: TopicDecisionStyle
	/** What was asked; '' when not said. */
	question: string
	/** What `children` is, for the labelled style and the accessible text: "Decision", "Answer". */
	label: string
	/** The leading mark (a decision's ✓); omitted in the history, which has its own glyph column. */
	mark?: ReactNode
	/** A dim line under it all (who decided, when). */
	footer?: ReactNode
	/** What holds: the decision or the answer, as the surface renders its Markdown. */
	children: ReactNode
}) {
	const asked = question ? topicPlainText(question) : ''
	const labeled = style === 'labeled' && asked !== ''
	const context =
		asked === '' ? null : (
			<p className="topic-qa-question">
				{labeled ? (
					<span className="topic-qa-label">Question</span>
				) : (
					<span className="sr-only">{style === 'context-below' ? '' : 'Question: '}</span>
				)}
				{style === 'context-below' ? <span className="topic-qa-on">On: </span> : null}
				<span className="topic-qa-question-text">{asked}</span>
			</p>
		)
	return (
		<div
			className="topic-qa"
			data-style={asked === '' ? undefined : style}
			data-mark={mark !== undefined && !labeled ? 'true' : undefined}
		>
			{mark !== undefined && !labeled ? (
				<span className="topic-qa-mark" aria-hidden="true">
					{mark}
				</span>
			) : null}
			{style === 'context-below' ? null : context}
			<div className="topic-qa-answer">
				{labeled ? (
					<span className="topic-qa-label" data-label={label}>
						{label}
					</span>
				) : asked !== '' ? (
					<span className="sr-only">{`${label}: `}</span>
				) : null}
				<div className="topic-qa-answer-text">{children}</div>
			</div>
			{style === 'context-below' ? context : null}
			{footer ? <p className="topic-qa-footer">{footer}</p> : null}
		</div>
	)
}
