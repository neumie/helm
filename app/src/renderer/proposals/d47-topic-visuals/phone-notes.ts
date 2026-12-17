// D47 phone captions and frame (Proposals / D47 Topic visuals / Phone). Nothing here is imported by production.
import type { RemoteTopicVisualsLayout } from '../../remote/topic-visuals-layout'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const PHONE_FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const PHONE_NOTES: Record<RemoteTopicVisualsLayout, { variant: string; note: string }> = {
	grid: {
		variant: 'A · mřížka náhledů (doporučuji)',
		note: 'Za „For you“ přibude sekce Visuals: obrázky ve dvou sloupcích s popiskem pod každým, pod nimi živé stránky jako odkazy (Storybook se otevře v Safari, stránka z localhostu je jen šedé „Live page on the Mac“). Obrázky k otázce jsou malé náhledy přímo pod ní. Ťuknutí otevře obrázek přes celou obrazovku, listuje se tažením nebo šipkami, Close zavře. Vidíš všechno naráz bez posouvání do strany. Doporučuji.',
	},
	strip: {
		variant: 'B · pruh náhledů',
		note: 'Stejná sekce Visuals, ale obrázky jsou v jednom vodorovném pruhu, který se posouvá prstem a zaskakuje po jednom náhledu; náhledy jsou větší a stránka je kratší. Odkazy na stránky, náhledy u otázky a celoobrazovkové prohlížení jako v A. Další obrázky ale uvidíš až po posunutí pruhu.',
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
