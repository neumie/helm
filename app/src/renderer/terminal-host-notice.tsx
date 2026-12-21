// The terminal host notice (design §3.14 "Terminal host notice", §9 ruling 148; Jakub's pick D48 B · lišta nahoře):
// one actionable banner row (§3.12) at the top of the terminal pane, above the terminals, which refit below it.
//
// What it says comes only from main's read-only terminal host status (app/src/terminal-host-main.ts) plus how many
// restored tabs wait for the host; nothing here polls. The decision and the words are terminal-host-notice-model.ts;
// the workspace (terminal-workspace.ts) owns those tabs, the Retry and the reconnect; this module is the view.

import { type Root, createRoot } from 'react-dom/client'
import { Btn } from './button'
import { Banner } from './sidebar/ui'
import type { TerminalHostNotice } from './terminal-host-notice-model'

export interface TerminalHostNoticeViewProps {
	notice: TerminalHostNotice
	/** A Retry is running (main is asking the host, then waiting tabs try to reconnect). */
	busy: boolean
	onRetry: () => void
	onDismiss: () => void
}

/** The production row: the shared actionable Banner, warning with a quiet Retry or info with Dismiss. */
export function TerminalHostNoticeView({ notice, busy, onRetry, onDismiss }: TerminalHostNoticeViewProps) {
	return (
		<Banner
			tone={notice.tone}
			label={notice.title}
			action={
				notice.action === 'dismiss' ? (
					<Btn sm onClick={onDismiss}>
						Dismiss
					</Btn>
				) : (
					<Btn tone="quiet" sm busy={busy} onClick={onRetry}>
						{busy ? 'Retrying' : 'Retry'}
					</Btn>
				)
			}
		>
			{notice.detail}
		</Banner>
	)
}

export interface MountedTerminalHostNotice {
	render(props: TerminalHostNoticeViewProps | null): void
	dispose(): void
}

/** Renders the row into its static host (`#terminal-host-notice` in #right); hidden takes no grid row. */
export function mountTerminalHostNotice(host: HTMLElement): MountedTerminalHostNotice {
	let root: Root | null = null
	let shown = false
	return {
		render(props) {
			if (!props) {
				if (!shown) return
				shown = false
				host.hidden = true
				root?.render(null)
				return
			}
			root ??= createRoot(host)
			root.render(<TerminalHostNoticeView {...props} />)
			host.dataset.kind = props.notice.kind
			if (!shown) {
				shown = true
				host.hidden = false
			}
		},
		dispose() {
			root?.unmount()
			root = null
			shown = false
			host.hidden = true
		},
	}
}
