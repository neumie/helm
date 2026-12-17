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
		decision: 'D48',
		name: 'Terminal host nedostupný',
		intro:
			'Nové terminály bude vytvářet terminal host s vlastním Full Disk Access. Když neběží nebo přístup nemá, nový terminál nevznikne a Helm to musí jasně říct: vždy s Retry a odkazem na helm doctor, bez tlačítka „otevřít terminál bez přístupu“. Varianty jsou A · karta v panelu, B · lišta nahoře, C · toast a stav u tabu; u každého stavu můžeš vybrat jinou. U „neběží“ a „bez přístupu“ zkus kliknout na „+“ v liště tabů.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D48 Terminal host/Not running',
				decision: 'D48',
				topic: 'Host neběží a ty chceš nový terminál',
				question: 'Kde má být hláška „Terminal host is not running“ s Retry?',
				height: 620,
			},
			{
				kind: 'stories',
				title: 'Proposals/D48 Terminal host/No disk access',
				decision: 'D48',
				topic: 'Host běží, ale nemá Full Disk Access',
				question: 'Stejné místo jako u „neběží“, nebo jinak (tady je delší návod)?',
				height: 620,
			},
			{
				kind: 'stories',
				title: 'Proposals/D48 Terminal host/After reboot',
				decision: 'D48',
				topic: 'Po restartu Macu: obnovené taby čekají, až host naběhne',
				question: 'Jak má čekající tab ukázat, že se připojí sám (obsah zůstává)?',
				height: 620,
			},
			{
				kind: 'stories',
				title: 'Proposals/D48 Terminal host/Not installed',
				decision: 'D48',
				topic: 'Host ještě není nainstalovaný (dnešní stav)',
				question: 'Nic (jen Settings a helm doctor), jednou tichý řádek nahoře, nebo jednou toast?',
				height: 620,
			},
		],
	},
]
