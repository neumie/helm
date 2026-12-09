// D30 shared captions and frame for the Desktop and Phone proposal groups. Nothing here is imported by production.
import type { TopicStateFold } from '../../topics/TopicText'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const NOTES: Record<TopicStateFold, { variant: string; note: string }> = {
	lines: {
		variant: 'A · osm řádků a Show all',
		note: 'Stav se ukáže na osm řádků (na šířku 66 znaků), spodek vybledne a pod ním je „Show all“; rozbalený má „Show less“. Krátký stav nic nesbalí. Doporučuji: hned vidíš začátek i to, že pokračuje.',
	},
	first: {
		variant: 'B · první odstavec a Show all',
		note: 'Vidět je jen první blok (odstavec nebo seznam), zbytek až po „Show all“. Nic se neusekne v půlce věty, ale u stavu, který začíná nadpisem („Návrh dispečera…“), ukáže skoro nic.',
	},
	none: {
		variant: 'C · celý stav vždy',
		note: 'Žádné sbalování: celý stav jako Markdown s odstavci a seznamy, otázky a historie jsou až pod ním. Nejjednodušší, ale u dlouhého stavu musíš k otázkám scrollovat.',
	},
}
