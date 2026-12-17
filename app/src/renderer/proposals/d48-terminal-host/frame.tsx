// D48 frame: the production terminal workspace (through terminal-workspace-fixtures.tsx) plus one way of saying the
// terminal host is unavailable. The notice is built from production primitives (Btn, Banner, showToast, the
// #no-terms card classes); only where it sits changes per variant. "+" in the strip is refused here like Helm
// would refuse it with the host down, and shows the variant's notice again. Nothing here is imported by production.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Btn } from '../../button'
import { Banner } from '../../sidebar/ui'
import {
	type TerminalWorkspaceFixture,
	type TerminalWorkspaceFixtureOptions,
	TerminalWorkspaceFixtureView,
} from '../../terminal-workspace-fixtures'
import { type ToastHandle, showToast } from '../../toast'
import { Proposal } from '../proposal'
import { COPY, type HostState, type HostVariant, NOTES, SNAPSHOTS, VARIANT_NAME, variantCss } from './notes'

/** A host check takes a moment; in the stories it always finds the host still unavailable. */
const RETRY_MS = 900

type FixtureWindow = Window & { __helmWorkspaceFixture?: TerminalWorkspaceFixture }

/** Retry: busy while the check runs, then back (the host is still down in these stories). */
function useRetry(onDone?: () => void): { busy: boolean; retry: () => void } {
	const [busy, setBusy] = useState(false)
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
	useEffect(
		() => () => {
			if (timer.current !== null) clearTimeout(timer.current)
		},
		[],
	)
	const retry = useCallback(() => {
		if (timer.current !== null) return
		setBusy(true)
		timer.current = setTimeout(() => {
			timer.current = null
			setBusy(false)
			onDone?.()
		}, RETRY_MS)
	}, [onDone])
	return { busy, retry }
}

function RetryButton({ tone, sm }: { tone: 'primary' | 'quiet' | 'ghost'; sm?: boolean }) {
	const { busy, retry } = useRetry()
	return (
		<Btn tone={tone} sm={sm} busy={busy} onClick={retry}>
			{busy ? 'Retrying' : 'Retry'}
		</Btn>
	)
}

/** Variant A: the #no-terms card, covering the pane or floating over a restored tab's kept screen. */
function Cover({ state }: { state: HostState }) {
	const copy = COPY[state]
	return (
		<div className="d48-cover" data-over={state === 'reboot' ? 'snapshot' : undefined}>
			<output className="no-terms-card">
				<div className="no-terms-title">{copy.title}</div>
				<div className="no-terms-detail">{copy.detail}</div>
				<div className="no-terms-action">
					<RetryButton tone="primary" />
				</div>
			</output>
		</div>
	)
}

/** Variant B: one actionable banner row above the terminals (§3.12). */
function Row({ state, onDismiss }: { state: HostState; onDismiss: () => void }) {
	const copy = COPY[state]
	const info = state === 'not-installed'
	return (
		<div className="d48-row">
			<Banner
				tone={info ? 'info' : 'warning'}
				label={copy.title}
				action={
					info ? (
						<Btn sm onClick={onDismiss}>
							Dismiss
						</Btn>
					) : (
						<RetryButton tone="quiet" sm />
					)
				}
			>
				{copy.paneDetail ?? copy.detail}
			</Banner>
		</div>
	)
}

/** Variant C after a reboot: a quiet line at the bottom of one waiting tab's well. */
function TabLine() {
	const copy = COPY.reboot
	return (
		<output className="d48-tab-line">
			<span className="d48-tab-line-text" title={copy.detail}>
				<strong>{copy.title}</strong> This tab reconnects by itself. Run helm doctor for details.
			</span>
			<RetryButton tone="ghost" sm />
		</output>
	)
}

export function TerminalHostNotice({ state, variant }: { state: HostState; variant: HostVariant }) {
	const hostRef = useRef<HTMLDivElement>(null)
	const [right, setRight] = useState<HTMLElement | null>(null)
	const [holders, setHolders] = useState<HTMLElement[]>([])
	// A shows the card on a refused new terminal; choosing a tab or Esc puts the pane back.
	const [covered, setCovered] = useState(true)
	const [rowShown, setRowShown] = useState(true)
	const toast = useRef<ToastHandle | null>(null)
	const options = useMemo<TerminalWorkspaceFixtureOptions>(() => ({ expose: true }), [])
	const refusesNewTerminal = state === 'stopped' || state === 'no-access'

	const showNoticeToast = useCallback(() => {
		toast.current?.dismiss()
		const copy = COPY[state]
		// Production would keep the default-ish 10s; the story keeps it until dismissed so the pick can see it.
		toast.current = showToast({
			message: copy.title,
			detail: copy.detail,
			ttlMs: 10 * 60_000,
			...(state === 'not-installed'
				? {}
				: {
						action: {
							label: 'Retry',
							onClick: () => {
								toast.current?.dismiss()
								setTimeout(showNoticeToast, RETRY_MS)
							},
						},
					}),
		})
	}, [state])

	// Runs after the fixture view's own effect: its shell exists and its bridge is exposed, hydration not yet done.
	useEffect(() => {
		const host = hostRef.current
		const fixture = (window as FixtureWindow).__helmWorkspaceFixture
		if (!host || !fixture) return
		// Every tab restores its last screen through the production buffer path, before its PTY attaches.
		fixture.helm.buffers.read = async sessionId => SNAPSHOTS[sessionId] ?? null
		setRight(host.querySelector<HTMLElement>('#right'))
		const terms = host.querySelector<HTMLElement>('#terms')
		const observer = new MutationObserver(() =>
			setHolders([...(terms?.querySelectorAll<HTMLElement>(':scope > .term-holder') ?? [])]),
		)
		if (terms) observer.observe(terms, { childList: true })
		const onClick = (event: MouseEvent) => {
			const target = event.target as Element | null
			if (target?.closest('#new-tab') && refusesNewTerminal) {
				// Helm refuses a new terminal while the host is down: no terminal starts, the notice says why.
				event.preventDefault()
				event.stopPropagation()
				setCovered(true)
				if (variant === 'C') showNoticeToast()
				return
			}
			if (target?.closest('.tab')) setCovered(false)
		}
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setCovered(false)
		}
		host.addEventListener('click', onClick, { capture: true })
		window.addEventListener('keydown', onKey, { capture: true })
		if (variant === 'C' && state !== 'reboot') showNoticeToast()
		return () => {
			observer.disconnect()
			host.removeEventListener('click', onClick, { capture: true })
			window.removeEventListener('keydown', onKey, { capture: true })
			toast.current?.dismiss()
			toast.current = null
		}
	}, [state, variant, refusesNewTerminal, showNoticeToast])

	let notice: ReactNode = null
	if (variant === 'A' && state !== 'not-installed' && (covered || state === 'reboot'))
		notice = right ? createPortal(<Cover state={state} />, right) : null
	if (variant === 'B' && rowShown)
		notice = right ? createPortal(<Row state={state} onDismiss={() => setRowShown(false)} />, right) : null
	const tabLines =
		variant === 'C' && state === 'reboot' ? holders.map(holder => createPortal(<TabLine />, holder)) : null

	return (
		<Proposal
			decision="D48"
			variant={VARIANT_NAME[variant]}
			note={NOTES[state][variant]}
			css={variantCss(state, variant)}
		>
			<div className="d48-host" ref={hostRef}>
				<TerminalWorkspaceFixtureView options={options} />
				{notice}
				{tabLines}
			</div>
		</Proposal>
	)
}
