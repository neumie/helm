// D28 (docs/plans/design-system/spec.md § Open decisions): how a Signals thread opens in Helm Remote. One
// question, one presentation for every width: each variant frames the production Views / Helm Remote / Signals
// stories (the real RemoteWorkspace on the in-memory Signals fixture) in iframes, two phones (390 × 844) and a
// narrow phone (320 px, the 80-unit quick answer wraps) above, the same variant on a wide screen (1200 × 800)
// below. The phone layout is a media query of the frame's own width. Captions Czech, UI English. Nothing here
// is imported by production.
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Proposal } from '../proposal'

const FRAME_CSS = `
.proposal-stage .d28-variant { display: grid; gap: 24px; padding: 16px; }
.proposal-stage .d28-frames { display: flex; flex-wrap: wrap; gap: 24px; justify-content: center; align-items: flex-start; }
.proposal-stage .d28-frame { display: grid; gap: 8px; justify-items: center; min-width: 0; }
.proposal-stage .d28-frame p { margin: 0; color: var(--text-1); font-size: 12px; }
.proposal-stage .d28-frame iframe { border: 0; border-radius: 8px; box-shadow: var(--shadow-2); background: var(--pane); }
.proposal-stage .d28-wide { max-width: 100%; overflow-x: auto; justify-items: start; }
`

const story = (id: string) => `iframe.html?id=views-helm-remote-signals--${id}&viewMode=story`

interface Frame {
	label: string
	/** A `Views / Helm Remote / Signals` story id; its args open the state shown. */
	story: string
	width: number
	height: number
}

const PHONE = { width: 390, height: 844 }
const NARROW = { width: 320, height: 640 }
const WIDE = { width: 1200, height: 800 }

function FrameView({ variant, frame, wide = false }: { variant: string; frame: Frame; wide?: boolean }) {
	return (
		<div className={wide ? 'd28-frame d28-wide' : 'd28-frame'}>
			<iframe title={`${variant}: ${frame.label}`} src={story(frame.story)} width={frame.width} height={frame.height} />
			<p>{frame.label}</p>
		</div>
	)
}

function Variant({
	variant,
	note,
	list,
	ask,
}: {
	variant: string
	note: string
	/** The list story and the open design ask story of this presentation. */
	list: string
	ask: string
}) {
	const phones: Frame[] = [
		{ label: 'Seznam', story: list, ...PHONE },
		{ label: 'Otevřený ask', story: ask, ...PHONE },
		{ label: 'Úzký telefon 320 px', story: ask, ...NARROW },
	]
	return (
		<Proposal decision="D28" variant={variant} note={note} css={FRAME_CSS}>
			<div className="d28-variant">
				<div className="d28-frames">
					{phones.map(frame => (
						<FrameView key={frame.label} variant={variant} frame={frame} />
					))}
				</div>
				<div className="d28-frames">
					<FrameView variant={variant} frame={{ label: 'Široký displej 1200 × 800', story: ask, ...WIDE }} wide />
				</div>
			</div>
		</Proposal>
	)
}

const meta: Meta<typeof Variant> = {
	title: 'Proposals/D28 Remote signals/Variants',
	component: Variant,
	parameters: { layout: 'fullscreen' },
}
export default meta
type Story = StoryObj<typeof Variant>

const TRY = 'Zkus rychlou odpověď (uloží se a po 1,5 s ji Helm na Macu „napíše“), Done a Zpět.'

export const A: Story = {
	name: 'A · stránka',
	args: {
		variant: 'A · stránka (doporučuji)',
		note: `Řádek otevře vlákno jako novou stránku se Zpět vlevo nahoře a Done vpravo, odpověď se píše ve stejné kapsli jako v konverzaci (klávesnice ji zvedne stejně). Otázka má celou obrazovku. Na širokém displeji je z toho seznam 320 px vlevo a vlákno vpravo jako u Sessions. Stojí to krok navíc: otevřít a vrátit se zpět. Doporučuji, protože se chová stejně jako konverzace a dlouhá otázka i odpověď mají nejvíc místa. ${TRY}`,
		list: 'page',
		ask: 'page-design-ask',
	},
}

export const B: Story = {
	name: 'B · v seznamu',
	args: {
		variant: 'B · v seznamu',
		note: `Řádek se rozbalí přímo v seznamu (vždy jen jeden), rychlé odpovědi jsou tlačítka vedle sebe a pod nimi pole se Send a Done v jednom řádku. Nejrychlejší na krátké otázky typu Ano/Ne, nic se nepřekrývá. U dlouhé otázky ale seznam odjede dolů a pole je menší než kapsle v konverzaci. Na širokém displeji je jeden seznam uprostřed na šířce 800 px. ${TRY}`,
		list: 'inline',
		ask: 'inline-design-ask',
	},
}

export const C: Story = {
	name: 'C · list a sheet',
	args: {
		variant: 'C · list a sheet',
		note: `Seznam zůstane pod ztmaveným pozadím a vlákno vyjede zespodu jako sheet (stejný jako výběr modelu): rychlé odpovědi jsou velké řádky, pod nimi kapsle a Done. Seznam je pořád vidět a zavře se klepnutím mimo nebo Escape. Klávesnice ale sheet zmenší a dlouhé tělo se pak posouvá v malém okně. Na širokém displeji je jeden seznam uprostřed a vlákno jako dialog uprostřed obrazovky. ${TRY}`,
		list: 'sheet',
		ask: 'sheet-design-ask',
	},
}
