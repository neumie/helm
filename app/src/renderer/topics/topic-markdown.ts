// Topic text as bounded Markdown (design §3.31): the state, Next, questions and answers, decisions and
// history notes, on the desktop topic page and in Helm Remote alike. Agents and sources write it, so it
// is untrusted: the shared safe renderer (safe-markdown.ts, also Remote's transcript and the dock's turn
// message) lexes it into explicit React elements only. No HTML (raw HTML stays literal text), no images
// (their alt text), GFM tables and a single line break as a break. Links are only credential-free
// absolute http(s) URLs and plain `mailto:` addresses, and they never open inside Helm: the desktop hands
// them to main (TopicsMain.open re-checks them), Remote opens a new tab with no opener or referrer.
// Written with `createElement` so a node test renders exactly what ships.
import { Lexer, type Token } from 'marked'
import { type MouseEvent, type ReactNode, createElement } from 'react'
import { type SafeMarkdownProfile, renderSafeMarkdown } from '../safe-markdown.js'

/** Where a topic's links go: a new tab (Remote) or the desktop's browser handoff. */
export type TopicLinks = 'anchor' | 'text' | { open(href: string): void }

const profiles = new Map<string, SafeMarkdownProfile>()

/** The profile of one surface. Anchor profiles are shared; an `open` profile is per handler. */
export function topicMarkdownProfile(className: string, links: TopicLinks): SafeMarkdownProfile {
	const make = (): SafeMarkdownProfile => ({
		className,
		plainClassName: `${className} ${className}-plain`,
		links,
		imageNoteClassName: null,
		tableClassName: `${className}-table`,
		mailto: true,
		breaks: true,
	})
	if (typeof links === 'object') return make()
	const key = `${links} ${className}`
	let profile = profiles.get(key)
	if (!profile) {
		profile = make()
		profiles.set(key, profile)
	}
	return profile
}

/** The text as Markdown elements in a `div` of `className`; null when it is empty. */
export function topicMarkdown(text: string, className: string, links: TopicLinks): ReactNode {
	return text.trim() === '' ? null : renderSafeMarkdown(text, topicMarkdownProfile(className, links))
}

/**
 * A reference's href (a question's `--link`, the topic's web links), else null: an absolute http(s) URL
 * with no credentials. The daemon stored only those (`signalAskLinkUrl`); desktop main and the Remote
 * schemas check again. Never `javascript:`, `file:`, relative paths or a `user:pass@` URL.
 */
export function topicReferenceHref(value: string): string | null {
	try {
		const url = new URL(value)
		if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname)
			return url.href
	} catch {
		/* Not a URL: shown as text. */
	}
	return null
}

/**
 * A reference as a link the same way topic text links are (safe-markdown.ts): a new tab with no opener
 * or referrer (Remote), or handed to `open` and never followed (desktop). With `text` or no safe href,
 * the children alone.
 */
export function topicReferenceLink(
	url: string,
	links: TopicLinks,
	children: ReactNode,
	props: { className?: string; title?: string } = {},
): ReactNode {
	const href = topicReferenceHref(url)
	if (href === null || links === 'text') return createElement('span', props, children)
	if (links === 'anchor')
		return createElement('a', { ...props, href, target: '_blank', rel: 'noopener noreferrer' }, children)
	const { open } = links
	return createElement(
		'a',
		{
			...props,
			href,
			draggable: false,
			// The renderer never follows it: no navigation, no new window (middle click).
			onClick: (event: MouseEvent) => {
				event.preventDefault()
				open(href)
			},
			onAuxClick: (event: MouseEvent) => event.preventDefault(),
		},
		children,
	)
}

const PLAIN_MAX = 2000
const PLAIN_TOKENS = 512

/**
 * The words of Markdown text on one line, its syntax dropped (`**Next:** fix` → `Next: fix`): for
 * places that show a line of it inside a control, like a topic tile's next step. Never HTML: the
 * result is a plain string. Lexing failures or a spent budget fall back to the text itself.
 */
export function topicPlainText(text: string): string {
	const bounded = text.slice(0, PLAIN_MAX)
	let budget = PLAIN_TOKENS
	const words = (tokens: readonly Token[]): string =>
		tokens
			.map(token => {
				if (--budget <= 0) return ''
				const nested = 'tokens' in token && Array.isArray(token.tokens) ? token.tokens : null
				if (token.type === 'list') return words((token as { items: Token[] }).items)
				if (nested) return words(nested)
				if (token.type === 'br' || token.type === 'space' || token.type === 'hr') return ' '
				if (token.type === 'def') return ''
				if ('text' in token && typeof token.text === 'string') return token.text
				return token.raw
			})
			.join(' ')
	try {
		const plain = words(new Lexer({ gfm: true }).lex(bounded))
			.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity: string) =>
				entity === 'amp' ? '&' : entity === 'lt' ? '<' : entity === 'gt' ? '>' : entity === 'quot' ? '"' : "'",
			)
			.replace(/\s+/g, ' ')
			.replace(/ ([.,:;!?)])/g, '$1')
			.trim()
		return budget > 0 ? plain : bounded.replace(/\s+/g, ' ').trim()
	} catch {
		return bounded.replace(/\s+/g, ' ').trim()
	}
}
