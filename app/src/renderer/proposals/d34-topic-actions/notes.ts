// D34 shared captions and frame for the Desktop and Phone proposal groups. Nothing here is imported by production.
import type { TopicActionsPlace } from '../../topics/TopicStatusActions'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const NOTES: Record<TopicActionsPlace, { variant: string; note: string }> = {
	header: {
		variant: 'A · tlačítka v hlavičce',
		note: 'Close topic a Pause jsou dvě tichá malá tlačítka vpravo v řádku s názvem (na telefonu pod řádkem „čí tah“). U uzavřeného tématu je tam jen Reopen, u odloženého Resume a Close topic. Bez potvrzení: zavření vrátí Reopen. Doporučuji: je hned vidět, co jde s tématem udělat.',
	},
	menu: {
		variant: 'B · menu „…“ v hlavičce',
		note: 'Akce jsou schované v menu „…“ vpravo v hlavičce. Hlavička zůstane čistá, ale zavřít téma jsou dvě kliknutí a akce nejsou vidět.',
	},
	end: {
		variant: 'C · řádek na konci stránky',
		note: 'Pod obsahem tématu je řádek „Active · Close topic · Pause“. Nepřekáží při čtení, ale u dlouhého tématu je musíš doscrollovat.',
	},
}
