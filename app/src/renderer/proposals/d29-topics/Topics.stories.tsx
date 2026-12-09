// D29 (docs/plans/topics/proposal.md, docs/plans/design-system/spec.md § Open decisions): how Helm shows Topics
// (Témata), long-running work like Údržba with its state, next step, open questions, decisions, live worktrees,
// tasks and meetings. Each desktop variant is the production cockpit (terminals, agent dock, the Signals column
// on its fixture services) with the variant portalled in, Údržba open. The data is the real state of
// 2026-12-09 from Jakub's vault notes, Okena, ClientCare and Wispr Flow, put in by hand. Captions Czech, UI
// English, topic content as written in the vault. Nothing here is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Proposal } from '../proposal'
import { CockpitHost } from './CockpitHost'
import { useVariantA } from './VariantA'
import { useVariantB } from './VariantB'
import { useVariantC } from './VariantC'
import './topics.css'

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

type VariantKey = 'a' | 'b' | 'c'

function Desktop({ variant, open }: { variant: VariantKey; open: string | null }) {
	const a = useVariantA(open)
	const b = useVariantB(open)
	const c = useVariantC(open)
	const parts = variant === 'a' ? a : variant === 'b' ? { column: b.column } : { column: c.column }
	return <CockpitHost>{() => parts}</CockpitHost>
}

function Variant({
	variant,
	open,
	label,
	note,
}: { variant: VariantKey; open: string | null; label: string; note: string }) {
	return (
		<Proposal decision="D29" variant={label} note={note} css={FRAME_CSS}>
			<Desktop variant={variant} open={open} />
		</Proposal>
	)
}

const meta: Meta<typeof Variant> = {
	title: 'Proposals/D29 Topics/Desktop',
	component: Variant,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Variant>

export const InSignals: Story = {
	name: 'A · sekce v Signals',
	args: {
		variant: 'a',
		open: 'udrzba',
		label: 'A · sekce v Signals',
		note: 'Témata jsou první pás v Signals nad Needs you, jeden dvouřádkový řádek na téma (další krok, čí je tah, počty). Klik otevře širší panel přes terminály jako detail asku: stav, další krok, otázky pro tebe, živé worktrees a úkoly, rozhodnutí, historie. Žádné nové místo v aplikaci; klikni na jiné téma nebo Close.',
	},
}

export const Tiles: Story = {
	name: 'B · vlastní záložka s dlaždicemi',
	args: {
		variant: 'b',
		open: 'udrzba',
		label: 'B · vlastní záložka s dlaždicemi',
		note: 'Sloupec dostane přepínač Signals | Topics. Témata jako dlaždice podle klienta (výplň bez rámečku): název, čí tah, další krok, počty. Detail je celá stránka přes terminály: vlevo historie s filtrem (rozhodnutí, meetingy, agenti, úkoly), vpravo otázky, živá práce a rozhodnutí. Nejvíc místa, ale je to nové místo, kam se musíš podívat.',
	},
}

export const Brief: Story = {
	name: 'C · stavový brief',
	args: {
		variant: 'c',
		open: 'udrzba',
		label: 'C · stavový brief',
		note: 'Záložka Topics řadí témata podle toho, čí je tah (Your move, Agents working, Waiting on others) v řádcích jako Signals. Detail je jeden sloupec k čtení (680 px) přes terminály, shora dolů jako stavová zpráva: stav, další krok, čí tah, otázky, živé, rozhodnuto, historie, dokumenty. Na telefonu stejné pořadí.',
	},
}
