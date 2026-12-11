// An agent ask written in Markdown, for Storybook only (desktop Signals and Helm Remote fixtures): the
// shape of ask #77 of topic jvs-servisy-pred-2-11 (Signals #587): a bold title, a bold label, a
// table with bold cells, a list and a labelled link, inside an ask's 12-line / 1000-unit body bound. Never imported by production code.
export const SIGNAL_MARKDOWN_ASK = {
	title: '**Servisy před 2. 11.: jak je uzavřít?**',
	body: [
		'16 otevřených servisů. Náhled je hotový, nic se nezapsalo. JVS na poradě řekl: „označit jako dokončené, jeřáby plně funkční“.',
		'',
		'**Návrh:**',
		'',
		'| | Servisy | Co udělat |',
		'|---|---|---|',
		'| a | 7 naplánovaných: 0233, 0253, 0303, 0325–0328 | **Nerealizováno**, důvod „uzavřeno hromadně na žádost JVS, porada 11. 12.“ |',
		'| b | 5× Neopraveno: 0097, 0099, 0276, 0293, 0312 | doplnit stav jeřábu **plně provozní** (tím se uzavřou, výkazy beze změny) |',
		'| c | 0274 (znovu otevřel Hranička 8. 12.) | vrátit na **Opraveno 13. 10.** |',
		'',
		'- `<b>` a jiné HTML zůstane textem, obrázky se nenačtou.',
		'- Náhled změn: [PR #640](https://github.com/neumie/helm/pull/640).',
	].join('\n'),
} as const
