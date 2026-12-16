// D45 shared captions and frame (Proposals / D45 Topic brief). Nothing here is imported by production.
import type { TopicBriefPlace } from '../../topics/brief-place'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const BRIEF_NOTES: Record<TopicBriefPlace, { variant: string; note: string }> = {
	tile: {
		variant: 'A · ikona na dlaždici',
		note: 'Najeď myší na dlaždici tématu vlevo: místo stáří se vpravo dole objeví ikona bubliny. Klik pošle dispečerovi do terminálu prompt „Jakub chce brief k tématu …“ a pod dlaždicí se na chvíli ukáže „Sent to dispatcher: the brief comes in its chat.“ (když dispečer pracuje: „Queued for dispatcher …“, přijde po jeho tahu). Brief máš na jeden klik rovnou ze seznamu, téma nemusíš otevírat; ikona je ale vidět jen při najetí.',
	},
	page: {
		variant: 'B · tlačítko na stránce tématu',
		note: 'Tiché tlačítko „Brief me“ v horní liště otevřeného tématu, vedle Close / Pause. Je vždycky vidět a jasně pojmenované, ale z dlaždice jsou to dva kliky (otevřít téma, pak Brief me). Výsledek se ukáže vlevo od tlačítka.',
	},
	both: {
		variant: 'C · obojí',
		note: 'Ikona na dlaždici při najetí (rychle ze seznamu) i „Brief me“ v liště otevřeného tématu (když už ho čteš). Obě dělají totéž a sdílí stav: druhý klik do 30 s se znovu neposílá. Doporučuji.',
	},
}

export const OFF_NOTE = {
	variant: 'vypnuto · dispečer nenastaven',
	note: 'Dokud dispečer v svém terminálu nespustí helm dispatcher here (nebo v něm neběží Claude), akce nic nepošle: ikona na dlaždici i „Brief me“ jsou ztlumené, nápověda říká proč a klik na „Brief me“ to napíše vedle tlačítka. Najeď na dlaždici, nebo klikni na „Brief me“.',
}
