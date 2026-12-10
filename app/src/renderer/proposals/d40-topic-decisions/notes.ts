// D40 and D41 shared captions and frame (Proposals / D40 Topic decisions, D41 Topic tile counts). Nothing here is
// imported by production.
import type { TopicDecisionStyle, TopicTileMetaStyle } from '../../topics/presentation'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const DECISION_NOTES: Record<TopicDecisionStyle, { variant: string; note: string }> = {
	'context-above': {
		variant: 'A · otázka nad rozhodnutím',
		note: 'Otázka šedě na vlastním řádku (12 px), pod ní rozhodnutí plnou barvou s ✓, dole „Jakub · Today · via dispecer“. Čte se jako dialog: na co se ptalo, co platí. Stejně v historii u odpovědí a rozhodnutí. Staré záznamy bez otázky zůstávají jednořádkové. Nasazená, doporučuji: otázka dává smysl rozhodnutí, ale nepřekřikuje ho.',
	},
	'context-below': {
		variant: 'B · rozhodnutí první',
		note: 'Nahoře rozhodnutí plnou barvou s ✓, pod ním šedě „On: otázka“ a kdo rozhodl. Při rychlém čtení vidíš jen to, co platí; otázku dohledáš pod ním. Seznam rozhodnutí je kratší na skenování, ale u historie se otázka čte až po odpovědi.',
	},
	labeled: {
		variant: 'C · popsané řádky',
		note: 'Dva řádky s popiskem vlevo: „Question“ šedě a „Decision“ zeleně, text zarovnaný za nimi. Nejjednoznačnější, nic se nesplete, ale je to nejdelší a v historii u každé odpovědi opakuje popisky.',
	},
}

export const TILE_NOTES: Record<TopicTileMetaStyle, { variant: string; note: string }> = {
	words: {
		variant: 'A · slova',
		note: 'Počty slovy bez ikon: „4 questions · 1 worktree · 1 PR · 2 tasks“. Pracující agent se řekne slovy („1 agent working“, „3 worktrees, 1 agent working“), šedá tečka zmizela. Otázky na tebe zůstávají žlutě. Nasazená, doporučuji: nic se nemusíš učit a na telefonu se řádek zalomí.',
	},
	actionable: {
		variant: 'B · jen co čeká na tebe',
		note: 'Na dlaždici jen „4 questions for you“ (a stáří); worktrees, PR a úkoly až na stránce tématu. Nejklidnější seznam, ale nevidíš z něj, kde běží práce (kromě slova „Agent“ vpravo).',
	},
	'glyph-words': {
		variant: 'C · ikona a slovo',
		note: 'Původní ikony zůstávají a za nimi slovo: „? 4 questions · ⎇ 1 worktree · ◇ 1 PR · □ 2 tasks“. Kdo je zná, najde je rychle, nový čtenář má slovo. Nejširší, ikony samy nic nového neřeknou.',
	},
}

/**
 * The phone fixtures mint ids with `crypto.randomUUID`, which browsers offer only in a secure context; the Proposals
 * link Jakub opens is plain http on the tailnet. Story-only: production Remote always runs over HTTPS.
 */
export function ensureRandomUUID(): void {
	if (typeof crypto.randomUUID === 'function') return
	Object.defineProperty(crypto, 'randomUUID', {
		configurable: true,
		value: () => {
			const b = crypto.getRandomValues(new Uint8Array(16))
			b[6] = ((b[6] ?? 0) & 0x0f) | 0x40
			b[8] = ((b[8] ?? 0) & 0x3f) | 0x80
			const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
		},
	})
}
