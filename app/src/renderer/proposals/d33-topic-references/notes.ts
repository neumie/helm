// D33 shared captions and frame for the Desktop and Phone proposal groups. Nothing here is imported by production.
import type { TopicReferencesPlace } from '../../topics/TopicText'

export { FRAME_CSS } from '../d30-topic-state-fold/notes'

export const NOTES: Record<TopicReferencesPlace, { variant: string; note: string }> = {
	section: {
		variant: 'A · vlastní sekce nahoře',
		note: 'Podklady tématu (odkazy, schůzky, dokumenty z vaultu) mají vlastní sekci „References“ hned pod hlavičkou, nad historií a otázkami: jeden řádek na odkaz, vpravo šedě adresa. Odkazy u otázky jsou ve všech variantách stejné: přímo pod otázkou ve „For you“. Doporučuji: nejde je přehlédnout a dlouhý seznam neroztáhne hlavičku.',
	},
	row: {
		variant: 'B · řádek v hlavičce',
		note: 'Podklady jsou jeden řádek „References“ v hlavičce hned pod Next, odkazy vedle sebe (adresa až v bublině po najetí). Nejkompaktnější, ale u víc odkazů se řádek zalomí a hlavička naroste.',
	},
	side: {
		variant: 'C · první vpravo',
		note: 'Podklady jsou první sekce v pravém sloupci, nad „For you“ (na telefonu až za otázkami pro tebe). Jsou u otázek, ke kterým patří, ale nejsou úplně nahoře.',
	},
}
