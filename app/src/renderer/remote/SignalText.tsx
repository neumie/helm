// Untrusted agent text with the URLs written in it openable (Helm Remote's Signals page). Its own module,
// React and the pure link/Markdown helpers only, written with `createElement` (like `icons/Icon.tsx`) so
// a node test renders exactly what ships.
import { Fragment, type ReactNode, createElement } from 'react'
import { signalTextParts } from '../../../../src/signals/text-links.js'
import { signalPlainParts } from '../signals/signal-markdown.js'

/**
 * Untrusted text with the URLs written in it openable: each link is a plain anchor whose text is
 * exactly its `href` (a literal http(s) URL the link rule accepts), opening a new tab with no
 * opener or referrer, like the `links` buttons. Everything else stays a React text node.
 */
export function SignalText({
	text,
	plain = false,
}: {
	text: string
	/** Markdown text shown as plain words (an agent's title): its syntax dropped, its URLs still links. */
	plain?: boolean
}): ReactNode {
	return createElement(
		Fragment,
		null,
		...(plain ? signalPlainParts(text) : signalTextParts(text)).map((part, index) =>
			part.url === undefined
				? part.text
				: createElement(
						'a',
						{
							// Parts are positional and the same URL may repeat.
							key: index,
							className: 'remote-signal-text-link',
							href: part.url,
							target: '_blank',
							rel: 'noopener noreferrer',
						},
						part.text,
					),
		),
	)
}
