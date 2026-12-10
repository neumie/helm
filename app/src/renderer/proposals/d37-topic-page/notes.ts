// D37 shared captions and frame for the Desktop and Phone proposal groups. Nothing here is imported by production.
import type { TopicPageLayout } from '../../topics/page-layout'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
.proposal-stage .remote-workspace { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const NOTES: Record<TopicPageLayout, { variant: string; note: string }> = {
	column: {
		variant: 'A · jeden sloupec',
		note: 'Všechno v jednom sloupci uprostřed (760 px): nahoře Back a akce, název, čí tah, stav a Next; pak jen sekce, které něco mají: For you, References, Waiting on others, Live, Decisions, oddělené tenkou linkou. Historie na konci: 3 nejnovější a „Show all“ (pak filtry a dny). Doporučuji: čte se shora dolů podle důležitosti, nic se nepřekrývá a drží to plochý styl Helmu (§9 pravidlo 1).',
	},
	rail: {
		variant: 'B · sloupec a pravý panel',
		note: 'Otázky (For you, Waiting on others) a rozhodnutí v hlavním sloupci, References a Live v úzkém panelu vpravo (300 px); pod 880 px se složí do jednoho sloupce. Historie dole přes celou šířku. Lépe využije široké okno, ale oko skáče mezi dvěma sloupci.',
	},
	grouped: {
		variant: 'C · skupiny na ploše',
		note: 'Každá sekce na jemné vyplněné ploše bez rámečku (materiál dlaždic), ve dvou sloupcích; For you a historie přes celou šířku. Nejvíc „karet“, ale je to výjimka z plochého stylu (§9 pravidla 1 a 3): musel bych je rozšířit.',
	},
}

/** The phone has one column either way; its captions say what differs there. */
export const PHONE_NOTES: Record<'column' | 'grouped', { variant: string; note: string }> = {
	column: {
		variant: 'A · jeden sloupec',
		note: 'Bez přepínače Overview / History: stav a Next, pak jen neprázdné sekce (For you, References, Waiting on others, Live, Decisions) oddělené linkou; historie na konci: 3 nejnovější a „Show all“. Doporučuji, stejně jako na desktopu.',
	},
	grouped: {
		variant: 'C · skupiny na ploše',
		note: 'Totéž, ale každá sekce na jemné vyplněné ploše se zaoblením jako dlaždice. Víc „karet“, výjimka z plochého stylu.',
	},
}
