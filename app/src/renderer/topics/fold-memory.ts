// Which topics have their Decisions section unfolded (Jakub 2026-12-17: „sekce Decisions má být ve výchozím
// stavu sbalená … Rozbalení si klidně pamatuj per topic“). The desktop keeps it in localStorage; Helm Remote
// keeps the same bounded list in memory only (a PWA stores no private data). Display preference only.

/** The desktop's localStorage key: a JSON array of topic slugs, the most recently unfolded last. */
export const DECISIONS_OPEN_KEY = 'helm.topics.decisionsOpen'
/** At most this many slugs are remembered; the oldest go first. */
export const DECISIONS_OPEN_MAX = 200
/** A slug longer than this is not remembered (real slugs are short). */
const SLUG_MAX = 200

/** The list with `slug` unfolded (moved to the end) or folded (removed), bounded to `max`. */
export function withDecisionsOpen(
	slugs: readonly string[],
	slug: string,
	open: boolean,
	max = DECISIONS_OPEN_MAX,
): string[] {
	const rest = slugs.filter(item => item !== slug)
	if (!open || slug === '' || slug.length > SLUG_MAX) return rest.slice(-max)
	return [...rest, slug].slice(-max)
}

/** The stored list, or empty when it is missing or not a list of short strings. */
export function parseDecisionsOpen(raw: string | null): string[] {
	if (raw === null) return []
	try {
		const value: unknown = JSON.parse(raw)
		if (!Array.isArray(value)) return []
		const slugs = value.filter(
			(item): item is string => typeof item === 'string' && item !== '' && item.length <= SLUG_MAX,
		)
		return [...new Set(slugs)].slice(-DECISIONS_OPEN_MAX)
	} catch {
		return []
	}
}

/** Desktop: is this topic's Decisions section unfolded? Storage failures read as folded. */
export function readDecisionsOpen(slug: string): boolean {
	try {
		return parseDecisionsOpen(window.localStorage.getItem(DECISIONS_OPEN_KEY)).includes(slug)
	} catch {
		return false
	}
}

/** Desktop: remember it. A storage failure never blocks the toggle (the page keeps its own state). */
export function writeDecisionsOpen(slug: string, open: boolean): void {
	try {
		const slugs = parseDecisionsOpen(window.localStorage.getItem(DECISIONS_OPEN_KEY))
		window.localStorage.setItem(DECISIONS_OPEN_KEY, JSON.stringify(withDecisionsOpen(slugs, slug, open)))
	} catch {
		// Private mode, quota, a disabled store: the section still opens and closes.
	}
}
