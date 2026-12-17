// D48 copy, captions and frame CSS (Proposals / D48 Terminal host). UI English, captions Czech.
// Nothing here is imported by production.

/** Which terminal host trouble the story shows (docs/plans/terminal-host/proposal.md §2.4). */
export type HostState = 'stopped' | 'no-access' | 'reboot' | 'not-installed'
export type HostVariant = 'A' | 'B' | 'C'

/** The words every variant uses; only where they appear changes. */
export const COPY: Record<HostState, { title: string; detail: string; paneDetail?: string }> = {
	stopped: {
		title: 'Terminal host is not running',
		detail: 'New terminals start once it is back; open tabs keep working. Run helm doctor for details.',
	},
	'no-access': {
		title: 'Terminal host has no Full Disk Access',
		detail:
			'Turn it on in System Settings → Privacy & Security → Full Disk Access, then retry. Run helm doctor for details.',
	},
	reboot: {
		title: 'Waiting for the terminal host',
		detail:
			'This tab reconnects by itself when the host is back; its last screen stays here. Run helm doctor for details.',
		paneDetail: 'Restored terminals reconnect by themselves when it is back. Run helm doctor for details.',
	},
	'not-installed': {
		title: 'Terminals have no Full Disk Access of their own',
		detail: 'Set up the terminal host with helm terminal-host install. Run helm doctor for details.',
	},
}

export const VARIANT_NAME: Record<HostVariant, string> = {
	A: 'A · karta v panelu',
	B: 'B · lišta nahoře',
	C: 'C · toast a stav tabu',
}

export const NOTES: Record<HostState, Record<HostVariant, string>> = {
	stopped: {
		A: 'Jakub dal ⌘T / „+“, ale host neběží: panel se vyprázdní jako po zavření terminálu a uprostřed je karta ve stylu „No terminal open“ (nadpis, co dál, jedno hlavní tlačítko Retry). Otevřené taby dál fungují; klik na tab nebo Esc kartu zavře. Zkus „+“ nahoře: karta se vrátí.',
		B: 'Nahoře v panelu terminálu se objeví úzká lišta (varovný banner, §3.12) s Retry; terminál pod ní se o pár řádků zmenší, nic nepřekryje. Lišta zůstane, dokud host nenaběhne, i když přepneš tab. Zkus „+“: nový terminál nevznikne, lišta už tam je.',
		C: 'Jen toast vpravo dole (§3.6) se zprávou, detailem a Retry; panel ani taby se nemění. Nejtišší, ale toast zmizí (v produkci po ~10 s, tady drží, dokud ho nezavřeš) a stav pak není nikde vidět. Zkus „+“: toast se ukáže znovu.',
	},
	'no-access': {
		A: 'Host běží, ale nemá Full Disk Access: stejná karta jako „neběží“, jen detail říká, kde přístup zapnout. Retry znovu zkusí sondu. Zkus „+“.',
		B: 'Stejná lišta nahoře jako „neběží“, jen jiný text. Tady je delší detail (cesta v System Settings), takže lišta má dva řádky. Zkus „+“.',
		C: 'Toast s návodem v detailu. Detail toastu má jen jeden řádek, takže se cesta v System Settings ořízne; celý návod je pak jen v helm doctor. Zkus „+“.',
	},
	reboot: {
		A: 'Po restartu Macu se taby obnoví se svým posledním obsahem (ztlumeným, není živý) a nad ním plave karta „Waiting for the terminal host“ s Retry. Každý tab ji ukazuje zvlášť; až se host objeví, tab se sám připojí a karta zmizí. Přepni tab: karta je i tam.',
		B: 'Obnovené taby ukazují svůj poslední obsah (ztlumený) a jedna lišta nahoře v panelu říká, že se připojí samy, s jedním Retry pro všechny. Obsahu zakrývá nejmíň.',
		C: 'Bez globální hlášky: každý čekající tab má dole v panelu tichý řádek „Waiting for the terminal host…“ s Retry, obsah nad ním zůstane (ztlumený). Toast tu není, protože obnova není Jakubova akce.',
	},
	'not-installed': {
		A: 'Host ještě není nainstalovaný (dnešní stav, terminály dělá Helm sám): panel neukazuje nic. Varování „terminály nemají vlastní přístup k disku“ je jen v Settings a v helm doctor.',
		B: 'Jednou se nahoře v panelu ukáže tichý informační řádek s návodem (helm terminal-host install) a tlačítkem Dismiss; po zavření se už neukáže. Retry tu není, není co zkoušet znovu.',
		C: 'Jednou po startu přijde toast s návodem; po zavření už se neukáže. Nejméně vidět, snadno se přehlédne.',
	},
}

/** Snapshot text each restored tab shows (the production restore path writes it before the PTY attaches). */
export const SNAPSHOTS: Record<string, string> = {
	shell: [
		'~/Documents/code/neumie/helm main',
		'❯ git status',
		'On branch main',
		"Your branch is up to date with 'origin/main'.",
		'',
		'nothing to commit, working tree clean',
		'',
		'~/Documents/code/neumie/helm main',
		'❯ ',
	].join('\r\n'),
	compile: ['❯ npm run build', '', '> helm@0.1.0 build', '> tsc -p tsconfig.json', '', '❯ '].join('\r\n'),
	tests: ['❯ npm test', '', '# tests 1204', '# pass 1204', '# fail 0', '', '❯ '].join('\r\n'),
	logs: ['❯ helm logs -f', '[helm] daemon listening on :7474', '[helm] poller: 0 new tasks'].join('\r\n'),
}

// The workspace shell is 100vh tall; inside the caption frame it takes the stage's height instead.
export const FRAME_CSS = `
.proposal { height: 100vh; }
.proposal-stage { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage .d48-host { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
.proposal-stage #app { height: auto; flex: 1 1 auto; min-height: 0; }
`

/** Variant A: the pane cover in the #no-terms card language (§3.13); floating over a kept snapshot. */
const COVER_CSS = `
.d48-cover {
	grid-row: 1;
	grid-column: 1;
	position: absolute;
	inset: 0;
	z-index: var(--z-local-2);
	display: flex;
	align-items: center;
	justify-content: center;
	background: var(--term-bg);
}
.d48-cover[data-over="snapshot"] { background: transparent; pointer-events: none; }
.d48-cover .no-terms-card { display: block; max-width: 320px; }
.d48-cover[data-over="snapshot"] .no-terms-card {
	padding: 22px 26px;
	border: 1px solid var(--hairline);
	border-radius: var(--radius-lg);
	background: var(--chrome);
	box-shadow: var(--shadow-1);
}
`

/** Variant B: a notice row above the terminals in #right's grid; #terms refits below it. */
const ROW_CSS = `
#right { grid-template-rows: auto minmax(0, 1fr) auto; }
#right > #terms, #right > #no-terms { grid-row: 2; }
.d48-row { grid-row: 1; grid-column: 1; padding: 8px 8px 0; }
`

/** Variant C (after a reboot): a quiet line at the bottom of each waiting tab's well. */
const TAB_LINE_CSS = `
.d48-tab-line {
	position: absolute;
	left: 0;
	right: 0;
	bottom: 0;
	z-index: var(--z-local-2);
	display: flex;
	align-items: center;
	gap: 12px;
	min-height: 40px;
	padding: 0 8px 0 16px;
	border-top: 1px solid var(--hairline);
	background: var(--chrome);
	font-size: calc(12px * var(--ui-scale));
	color: var(--text-1);
}
.d48-tab-line-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.d48-tab-line-text strong { font-weight: 500; color: var(--text-0); }
`

/** A restored tab's kept screen is not live: it reads dimmed until the host reconnects it. */
const DIM_CSS = `
.term-holder .term-mount { opacity: 0.55; }
`

export function variantCss(state: HostState, variant: HostVariant): string {
	const parts = [FRAME_CSS]
	if (state === 'reboot') parts.push(DIM_CSS)
	if (variant === 'A') parts.push(COVER_CSS)
	if (variant === 'B') parts.push(ROW_CSS)
	if (variant === 'C' && state === 'reboot') parts.push(TAB_LINE_CSS)
	return parts.join('\n')
}
