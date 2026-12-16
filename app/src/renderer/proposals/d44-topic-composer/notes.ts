// D44 shared captions and frame (Proposals / D44 Topic composer). Nothing here is imported by production.
import type { TopicComposerPlace } from '../../topics/composer-place'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

export const COMPOSER_NOTES: Record<TopicComposerPlace, { variant: string; note: string }> = {
	head: {
		variant: 'A · pole pod stavem',
		note: 'Pole „What should happen next…“ je vždycky vidět nahoře, hned pod stavem a Next, kde čteš, co se děje. Tlačítka (Save as decision, Send) se ukážou, až do něj klikneš nebo píšeš. Send = poznámka do historie od tebe, Save as decision = rozhodnutí; dispečer se probudí na obojí. U dlouhé stránky ale po odscrollování zmizí.',
	},
	bottom: {
		variant: 'B · composer dole',
		note: 'Jako chat: pole drží spodní okraj stránky a je vidět, ať scrolluješ kamkoli (i u dlouhého stavu a historie). Send = poznámka do historie, Save as decision = rozhodnutí; ⌘↵ odešle. Zabere trvale jeden řádek dole. Doporučuji.',
	},
	next: {
		variant: 'C · odkaz u Next',
		note: 'Nic navíc nevidíš, dokud nechceš: pod Next je tichý odkaz „Write what should happen“, klik otevře pole na místě (Cancel / Save as decision / Send) a po odeslání se zase sbalí. Nejméně ruší, ale je to klik navíc a nahoře jen dokud nescrolluješ.',
	},
}
