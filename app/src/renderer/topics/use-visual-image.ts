// An image visual's `blob:` URL for <img> (docs/plans/topics/visuals.md §6): main reads the bytes from the daemon
// (TopicsService.visualImage), the renderer wraps them in a Blob. Images are content-addressed, so one URL serves
// every <img> of the same sha256 (a thumbnail and the lightbox); it is revoked once nothing shows it, after a short
// idle list of recently shown ones (so stepping the lightbox back and forth does not read again).
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TopicVisual } from '../../shared-helm'
import type { TopicsService } from './services'

/** Recently shown images whose URL is kept after nothing shows them. */
const IDLE_KEPT = 16

interface Entry {
	url: string
	refs: number
}

const entries = new Map<string, Entry>()
/** Unused entries, oldest first. */
const idle: string[] = []
const reading = new Map<string, Promise<string>>()
/**
 * Every mounted reader per sha256: a read that succeeded, or Retry from any of them, tells the others, so a thumbnail
 * whose read failed shows the image once its Retry beside it (or the lightbox) read it.
 */
const readers = new Map<string, Set<() => void>>()

function tellReaders(sha: string): void {
	for (const reader of [...(readers.get(sha) ?? [])]) reader()
}

function forgetIdle(sha: string): void {
	const at = idle.indexOf(sha)
	if (at !== -1) idle.splice(at, 1)
}

function acquire(sha: string, url: string): void {
	const entry = entries.get(sha)
	if (entry) {
		entry.refs += 1
		forgetIdle(sha)
	} else entries.set(sha, { url, refs: 1 })
}

function release(sha: string): void {
	const entry = entries.get(sha)
	if (!entry) return
	entry.refs -= 1
	if (entry.refs > 0) return
	idle.push(sha)
	while (idle.length > IDLE_KEPT) {
		const old = idle.shift()
		if (old === undefined) break
		const gone = entries.get(old)
		if (gone && gone.refs <= 0) {
			URL.revokeObjectURL(gone.url)
			entries.delete(old)
		}
	}
}

function read(service: TopicsService, slug: string, visual: TopicVisual): Promise<string> {
	const sha = visual.image?.sha256 ?? ''
	const known = entries.get(sha)
	if (known) return Promise.resolve(known.url)
	const pending = reading.get(sha)
	if (pending) return pending
	const promise = service
		.visualImage(slug, visual.id)
		.then(result => {
			if (!result.data) throw new Error(result.error ?? 'Image not loaded')
			// Another reader may have finished first.
			const done = entries.get(sha)
			if (done) return done.url
			const url = URL.createObjectURL(new Blob([result.data.bytes as BlobPart], { type: `image/${result.data.type}` }))
			// Unreferenced until a reader acquires it (every reader does, then releases on unmount).
			entries.set(sha, { url, refs: 0 })
			// Readers of the same bytes whose own read failed earlier show it now.
			queueMicrotask(() => tellReaders(sha))
			return url
		})
		.finally(() => reading.delete(sha))
	reading.set(sha, promise)
	return promise
}

export type VisualImageState =
	| { phase: 'loading'; url: null; retry(): void }
	| { phase: 'ready'; url: string; retry(): void }
	| { phase: 'error'; url: null; retry(): void }

/**
 * The image's URL while the caller is mounted; `retry` reads it again after an error, for every reader of the same
 * bytes (a thumbnail and the Retry beside it read separately, but recover together).
 */
export function useVisualImage(service: TopicsService, slug: string, visual: TopicVisual): VisualImageState {
	const sha = visual.image?.sha256 ?? ''
	const [attempt, setAttempt] = useState(0)
	const [state, setState] = useState<{ phase: 'loading' | 'ready' | 'error'; url: string | null }>(() => {
		const known = entries.get(sha)
		return known ? { phase: 'ready', url: known.url } : { phase: 'loading', url: null }
	})
	const failed = useRef(false)
	failed.current = state.phase === 'error'
	// A reader in error reads again when another reader of the same bytes succeeded or asked to retry.
	useEffect(() => {
		if (sha === '') return
		const reader = () => {
			if (failed.current) setAttempt(value => value + 1)
		}
		const set = readers.get(sha) ?? new Set()
		set.add(reader)
		readers.set(sha, set)
		return () => {
			set.delete(reader)
			if (set.size === 0) readers.delete(sha)
		}
	}, [sha])
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry signal; visual.id/slug follow sha
	useEffect(() => {
		if (sha === '') {
			setState({ phase: 'error', url: null })
			return
		}
		let alive = true
		let held = false
		setState(current =>
			current.phase === 'ready' && entries.get(sha)?.url === current.url ? current : { phase: 'loading', url: null },
		)
		read(service, slug, visual).then(
			url => {
				acquire(sha, url)
				if (!alive) {
					release(sha)
					return
				}
				held = true
				setState({ phase: 'ready', url })
			},
			() => {
				if (alive) setState({ phase: 'error', url: null })
			},
		)
		return () => {
			alive = false
			if (held) release(sha)
		}
	}, [service, sha, attempt])
	const retry = useCallback(() => {
		setAttempt(value => value + 1)
		// Every reader of these bytes that failed reads again too (a bump batched with this one's own is harmless).
		for (const reader of [...(readers.get(sha) ?? [])]) reader()
	}, [sha])
	if (state.phase === 'ready' && state.url) return { phase: 'ready', url: state.url, retry }
	return { phase: state.phase === 'error' ? 'error' : 'loading', url: null, retry }
}
