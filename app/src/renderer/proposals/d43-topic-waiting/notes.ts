// D43 shared captions and frame (Proposals / D43 Topics waiting). Nothing here is imported by production.
import type { TopicWaitingLayout } from '../../topics/waiting-layout'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const WAITING_NOTES: Record<TopicWaitingLayout, { variant: string; note: string }> = {
	fold: {
		variant: 'A · sbalená složka',
		note: 'Témata, kde je na tahu někdo jiný (otázka --for others, --waiting-on, sloupec On hold), zmizí z oblastí do sbalené složky „2 waiting on others · review, Okena upstream“ nad „N paused“. Na koho se čeká, vidíš i bez rozbalení; klik ji rozbalí, dlaždice uvnitř mají šedě „Waiting on …“. Jakmile přijde odpověď nebo je zase tah na tobě či agentovi, téma se samo vrátí mezi aktivní. Nasazená, doporučuji.',
	},
	section: {
		variant: 'B · otevřená sekce',
		note: 'Čekající témata jsou pořád vidět, ale až pod všemi oblastmi v tiché sekci „Waiting on others 2“: jeden řádek na téma bez dlaždice a bez dalšího kroku, jen název, na koho se čeká (třeba „review“) a stáří. Nic se nerozbaluje, zabere ale místo v seznamu.',
	},
	area: {
		variant: 'C · na konci oblasti',
		note: 'Čekající téma zůstává ve své oblasti (JVS, Helm…), jen až na jejím konci pod šedým popiskem „Waiting on others“, s „Waiting on …“ na dlaždici. Zachová kontext klienta, ale oddělení je slabší: pořád se míchá s tím, co je na tobě.',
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
