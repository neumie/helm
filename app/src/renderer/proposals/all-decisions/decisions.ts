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
		decision: 'D37',
		name: 'Stránka tématu',
		intro:
			'Hlavní je to, co čeká na tebe a co běží (dřív pravý pruh); historie jde dolů: 3 nejnovější záznamy a „Show all“, filtry až po rozbalení. Prázdné sekce se neukazují. Nasazená je varianta A.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D37 Topic page/Desktop',
				decision: 'D37',
				topic: 'Desktop: stránka tématu nad terminály',
				question: 'Jak rozložit stránku tématu?',
				height: 860,
			},
			{
				kind: 'stories',
				title: 'Proposals/D37 Topic page/Phone',
				decision: 'D37',
				topic: 'Telefon: Helm Remote',
				question: 'A na telefonu? (jeden sloupec vždy; ploché sekce, nebo skupiny)',
				height: 860,
			},
		],
	},
	{
		decision: 'D38',
		name: 'Pozastavená témata v seznamu',
		intro:
			'Pozastavená a odložená (snooze) témata se neukazují mezi aktivními. Odložené se samo vrátí v den, který zvolíš (v 8:00), nebo dřív, když na něm přijde nová otázka na tebe. Kam je v seznamu dát? Nasazená je A, i na telefonu.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D38 Paused topics',
				decision: 'D38',
				topic: 'Desktop: seznam témat (rozbal složku dole)',
				question: 'Vlastní složka „N paused“, nebo spolu se zavřenými?',
				height: 860,
			},
		],
	},
	{
		decision: 'D39',
		name: 'Odložení tématu (snooze)',
		intro:
			'Snooze = pauza s návratem: Tomorrow, In 3 days, In a week nebo vybrané datum. Obyčejná pauza zůstává bez data. Nasazená je A, i na telefonu.',
		questions: [
			{
				kind: 'stories',
				title: 'Proposals/D39 Snooze',
				decision: 'D39',
				topic: 'Desktop: stránka tématu, klikni na Pause / Snooze',
				question: 'Snooze v nabídce Pause, nebo samostatné tlačítko?',
				height: 860,
			},
		],
	},
]
