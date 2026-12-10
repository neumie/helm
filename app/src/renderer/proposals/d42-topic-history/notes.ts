// D42 shared captions and frame (Proposals / D42 Topic history). Nothing here is imported by production.
import type { TopicHistoryEntry } from '../../topics/history-entry'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const HISTORY_NOTES: Record<TopicHistoryEntry, { variant: string; note: string }> = {
	bottom: {
		variant: 'A · řádek dole',
		note: 'Historie je schovaná celá. Stránku tématu uzavírá jen šedý řádek „› History 12“; klik ji rozbalí na místě i s filtry (All / Decisions / …), druhý klik ji zase schová. Sjedeš dolů, kde historie vždycky byla, a nic jiného na stránce neruší. Nasazená, doporučuji.',
	},
	header: {
		variant: 'B · tlačítko v hlavičce',
		note: 'Dole není nic. Tlačítko „History 12“ sedí nahoře vedle Close / Pause (na telefonu pod nimi); klik historii otevře na konci stránky a sjede k ní, „Hide history“ ji schová. Dostaneš se k ní bez scrollování, ale v hlavičce přibude další tlačítko.',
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
