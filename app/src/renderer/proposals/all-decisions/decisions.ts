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
		decision: 'D36',
		name: 'Agent na tématu',
		intro:
			'Téma, na kterém pracuje agent, ukazovalo „Quiet“. Teď dlaždice i hlavička říkají „Agent working · <terminál z Okeny>“ s běžícím indikátorem, a když Okena nejde přečíst, „Agent state unavailable“. Nasazená je varianta A.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D36 Topic agent/Desktop',
				decision: 'D36',
				topic: 'Desktop: sloupec Témata',
				question: 'Kde má být na dlaždici vidět, že na tématu pracuje agent?',
				height: 760,
			},
			{
				kind: 'stories',
				title: 'Proposals/D36 Topic agent/Phone',
				decision: 'D36',
				topic: 'Telefon: Helm Remote',
				question: 'A na telefonu? (obvykle stejně jako desktop)',
				height: 760,
			},
		],
	},
	{
		decision: 'D34',
		name: 'Akce na tématu',
		intro:
			'Téma jde teď z Helmu zavřít, odložit a znovu otevřít (stejně jako helm topic set --status; dispečer se to dozví z helm events wait). Kde mají tlačítka být? Nasazená je varianta A.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D34 Topic actions/Desktop',
				decision: 'D34',
				topic: 'Desktop: stránka tématu nad terminály',
				question: 'Kde mají být Close topic / Pause / Reopen?',
				height: 760,
			},
			{
				kind: 'stories',
				title: 'Proposals/D34 Topic actions/Phone',
				decision: 'D34',
				topic: 'Telefon: Helm Remote',
				question: 'A na telefonu? (obvykle stejně jako desktop)',
				height: 760,
			},
		],
	},
	{
		decision: 'D35',
		name: 'Uzavřená témata v seznamu',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D35 Closed topics',
				decision: 'D35',
				topic: 'Desktop: sloupec Témata',
				question:
					'Uzavřená témata nejsou při spuštění vidět. Jak je ukázat po kliknutí na „2 closed“? (telefon je rozbalí na místě) Nasazená je varianta A.',
				height: 760,
			},
		],
	},
]
