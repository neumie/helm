// The open design-system decisions that have Storybook variants (docs/plans/design-system/spec.md § Open decisions)
// on one page, plus open ones that are not visible as text questions. Decided groups leave this list and their
// stories are deleted; an open decision with no proposal yet is not listed until its Proposals/ stories exist.
// Visible decisions name their Proposals/ story group; the page reads that group's variants from the Storybook
// index, so a new variant shows up without editing this file. tests/design-proposals-order.test.ts checks that
// every Proposals/ group has an entry here and every entry names an existing group.

export interface TextOption {
	/** Short code Jakub answers with, e.g. "a". */
	code: string
	label: string
	detail: string
	recommended?: boolean
}

/** A structural decision with no Storybook variants: the options are text. */
export interface TextQuestion {
	kind: 'text'
	key: string
	decision: string
	topic: string
	question: string
	options: readonly TextOption[]
}

/** A visible decision: the options are the stories of one Proposals/ group. */
export interface StoryQuestion {
	kind: 'stories'
	/** The story group title, e.g. "Proposals/D5 Contrast/Meta text". Also the pick key. */
	title: string
	decision: string
	topic: string
	question: string
	/** Preview height in px when the default does not show the variant's point. */
	height?: number
}

export type Question = TextQuestion | StoryQuestion

export interface DecisionGroup {
	decision: string
	name: string
	/** One sentence before the sub-questions, only when the group has several. */
	intro?: string
	questions: readonly Question[]
}

export const questionKey = (question: Question): string => (question.kind === 'text' ? question.key : question.title)

export const DECISIONS: readonly DecisionGroup[] = [
	{
		decision: 'D27',
		name: 'Odezva rychlé odpovědi v Signals',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D27 Quick answer feedback/Signals detail',
				decision: 'D27',
				topic: 'Po kliknutí na rychlou odpověď',
				question:
					'Když v detailu asku klikneš na rychlou odpověď („Jo“), skoro nejde poznat, že se něco stalo. Jak to má panel ukázat?',
				height: 760,
			},
		],
	},
	{
		decision: 'D30',
		name: 'Dlouhý stav tématu',
		intro:
			'Stav, otázky, rozhodnutí a historie témat jsou teď Markdown (odstavce, seznamy, tučné, kód, odkazy). Dlouhý stav („Jak vznikají témata“) zabere celou obrazovku – jak ho sbalit?',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D30 Topic state fold/Desktop',
				decision: 'D30',
				topic: 'Desktop: stránka tématu nad terminály',
				question: 'Jak má stránka tématu ukázat dlouhý stav?',
				height: 760,
			},
			{
				kind: 'stories',
				title: 'Proposals/D30 Topic state fold/Phone',
				decision: 'D30',
				topic: 'Telefon: Helm Remote',
				question: 'A na telefonu? (obvykle stejně jako desktop)',
				height: 760,
			},
		],
	},
	{
		decision: 'D31',
		name: 'Otázky z témat v Signals',
		intro:
			'Otázky z témat pro tebe (helm topic ask --for jakub) už v Signals nejsou: čtou se a odpovídá se na ně v Tématech. Má o nich Signals aspoň něco říct?',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D31 Topic questions in Signals',
				decision: 'D31',
				topic: 'Desktop: sloupec Signals',
				question: 'Co má Signals ukázat o otázkách, které jsou v Tématech?',
				height: 760,
			},
		],
	},
	{
		decision: 'D32',
		name: 'Spodní navigace v Helm Remote',
		intro:
			'Sekce Remote (Sessions, Signals, Topics, Usage) jsou dnes jen v šuplíku pod ikonou vlevo nahoře. Spodní lišta je dá pod palec, s odznaky: Signals = co čeká na tebe, Topics = témata, kde jsi na tahu. V otevřené konverzaci lišta zmizí.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D32 Remote tab bar',
				decision: 'D32',
				topic: 'Telefon: Helm Remote, 414 px',
				question: 'Jakou podobu má mít spodní navigace?',
				height: 900,
			},
		],
	},
	{
		decision: 'D33',
		name: 'Podklady v tématu',
		intro:
			'Otázka v tématu teď nese podklady (helm topic ask --link URL --link-label T): odkazy jsou přímo pod otázkou ve „For you“, klikací, a jdou i do Signals asku. Odkazy tématu (helm topic link … url, schůzky, dokumenty) už nejsou schované v „Live“. Kam s nimi na stránce tématu?',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D33 Topic references/Desktop',
				decision: 'D33',
				topic: 'Desktop: stránka tématu nad terminály',
				question: 'Kde mají být podklady tématu?',
				height: 760,
			},
			{
				kind: 'stories',
				title: 'Proposals/D33 Topic references/Phone',
				decision: 'D33',
				topic: 'Telefon: Helm Remote',
				question: 'A na telefonu? (obvykle stejně jako desktop)',
				height: 760,
			},
		],
	},
]
