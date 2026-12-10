// A decision, or an answer in a topic's history, with the question it settles (design-system §3.31, §9 ruling
// 139): two labelled rows, "Question" dim and "Decision"/"Answer" in full colour, so the two never read as one
// sentence. Desktop topic page and Helm Remote alike; each surface sizes it in its own stylesheet (topics.css,
// remote.css) through the `topic-qa` classes. With no question (every decision recorded before migration 53)
// it is just the text after its mark. The question is plain text (`topicPlainText`): a line of context, not a
// second Markdown block.
import type { ReactNode } from 'react'
import { topicPlainText } from './topic-markdown'

export function TopicQA({
	question,
	label,
	mark,
	footer,
	children,
}: {
	/** What was asked; '' when not said. */
	question: string
	/** What `children` is, the second row's label: "Decision", "Answer". */
	label: string
	/** The leading mark (a decision's ✓) when there is no question; the history has its own glyph column. */
	mark?: ReactNode
	/** A dim line under it all (who decided, when). */
	footer?: ReactNode
	/** What holds: the decision or the answer, as the surface renders its Markdown. */
	children: ReactNode
}) {
	const asked = question ? topicPlainText(question) : ''
	const labeled = asked !== ''
	const marked = mark !== undefined && !labeled
	return (
		<div className="topic-qa" data-style={labeled ? 'labeled' : undefined} data-mark={marked ? 'true' : undefined}>
			{marked ? (
				<span className="topic-qa-mark" aria-hidden="true">
					{mark}
				</span>
			) : null}
			{labeled ? (
				<p className="topic-qa-question">
					<span className="topic-qa-label">Question</span>
					<span className="topic-qa-question-text">{asked}</span>
				</p>
			) : null}
			<div className="topic-qa-answer">
				{labeled ? (
					<span className="topic-qa-label" data-label={label}>
						{label}
					</span>
				) : null}
				<div className="topic-qa-answer-text">{children}</div>
			</div>
			{footer ? <p className="topic-qa-footer">{footer}</p> : null}
		</div>
	)
}
