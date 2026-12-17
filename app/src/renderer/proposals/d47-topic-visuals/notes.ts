// D47 shared captions and frame (Proposals / D47 Topic visuals, desktop). Nothing here is imported by production.
import type { TopicVisualsLayout } from '../../topics/visuals-layout'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const NOTES: Record<TopicVisualsLayout, { variant: string; note: string }> = {
	section: {
		variant: 'A · sekce Vizuály',
		note: 'Pod „For you“ je sekce Vizuály: nejnovější živá stránka rovnou v tématu (tady tenhle Storybook, dá se proklikat), nad ní tichá lišta Expand / Open in browser / Hide. Další stránky jsou řádky s „Show live“, obrázky mřížka náhledů (klik otevře velký náhled, šipkami listuješ). Vizuály k otázce jsou malé náhledy přímo pod jejím textem. Skryté a nahrazené jsou dole pod „2 hidden“. Doporučuji.',
	},
	stage: {
		variant: 'B · scéna nahoře',
		note: 'Hned pod hlavičkou tématu je velká scéna s jedním vizuálem (výchozí nejnovější), pod ní vodorovný pás náhledů všech vizuálů: klik ho dá na scénu. U otázky jsou jen štítky s názvem vizuálu („Varianta A …“), které ten vizuál dají na scénu a posunou stránku k ní. Vizuály jsou to první, co v tématu uvidíš; otázky pro tebe jsou až pod nimi.',
	},
	beside: {
		variant: 'C · vedle otázky',
		note: 'Na širokém tématu má otázka vizuály vpravo vedle sebe (280 px pod sebou): obrázky jako náhledy, stránky jako malé živé náhledy, klik je otevře přes celé téma. Ostatní vizuály tématu jsou kompaktní seznam „Visuals“ (náhled, název, kdo · kdy, Hide). Živá stránka se v klidu neukazuje velká, jen po rozbalení. Na úzkém tématu jsou vizuály pod otázkou.',
	},
}
