// An agent ask written in Markdown, for Storybook only (desktop Signals and Helm Remote fixtures):
// ask #77 of topic jvs-servisy-pred-2-11 (Signals #587) as its agent wrote it (a bold title, a bold
// label, a six-row table with bold cells, the recommendation; 16 lines, which the old 12-line bound
// cut after row d), plus a list with raw HTML and a labelled link. Never imported by production code.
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
		'| d | 0212, 0256 (výjezdy proběhly, mají protokol a fotky) | nechat dokončit provozní v Adminu; Nerealizováno by nebyla pravda |',
		'| e | 0329 Myčka Žatec (čeká jen na Kontrolu) | „Dokončit bez odeslání“ v Adminu musíš ty nebo provozní |',
		'| f | 33 údržeb před 2. 11. | vynechat |',
		'',
		'**Doporučení:** vše dle návrhu. Stačí odpovědět „ok“, nebo napsat, co změnit.',
		'',
		'- `<b>` a jiné HTML zůstane textem, obrázky se nenačtou.',
		'- Náhled změn: [PR #640](https://github.com/neumie/helm/pull/640).',
	].join('\n'),
} as const
