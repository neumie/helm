# Témata (Topics) v Helmu — návrh

Stav: návrh, fáze 1 (jen design, nic v produkci). **Jakub 2026-12-09 vybral variantu B (desktop i telefon).** Větev `feat/topics`. Designové rozhodnutí D29 (`docs/plans/design-system/spec.md` § Open decisions), varianty ve Storybooku pod **Proposals / D29 Topics**.

## Co řešíme

Dlouhodobá práce (Údržba pro JVS, časová osa projektu, aktualizace balíčků, …) je dnes rozházená: stav a rozhodnutí ve vaultu, worktrees a agenti v Okeně, PR na GitHubu, úkoly v ClientCare, hovory ve Wispr Flow, otázky agentů v Signals. Na jedno místo se nedá podívat a zjistit:

- v jakém je to stavu a co je další krok,
- kdo je na tahu (já, agent, klient),
- co čeká na moji odpověď a co na odpověď druhé strany,
- co už je rozhodnuto (a kdy, na čem),
- co právě běží (worktrees, PR, úkoly) a co se dělo naposledy.

Inspirace „radnice“ (David Matějka): karty se slugem, stav + evidence, drafty briefů pro agenty, mobilní dashboard, agent hlásí hotovo, zápisy jen přes schválenou kartu.

## Datový model (doporučení)

### 1. Zdroj pravdy = poznámka ve vaultu, jedna na téma

Téma je markdown soubor ve vaultu (např. `projects/jvs/udrzba.md`). Vault je už dnes místo, kde Jakub a agenti píšou stav a rozhodnutí, je v gitu (historie zadarmo) a čte se v Obsidianu i bez Helmu. Helm vlastní DB pro obsah tématu nedává smysl: rozdvojila by se pravda.

Frontmatter nese strukturu, kterou Helm umí číst a zobrazit; tělo zůstává volný text:

```yaml
---
topic: udrzba                 # stabilní slug, klíč tématu
title: Údržba & Servis
area: JVS                     # skupina (klient / oblast)
status: active                # active | paused | done
next: Promítnout call 4. 12. do P6 a spec §0, pak dát lead agentovi go na fázi P1.
turn: auto                    # auto | jakub | agent | others (ruční přebití)
waiting_on: JVS               # kdo je "others", když je na tahu někdo venku
questions:
  - id: q-semafor
    text: "Žlutá v semaforu: nová barva jen pro semafor, nebo posunout warning?"
    answers: jakub            # jakub | others
    from: P6
    asked: 2026-11-26
decisions:
  - text: Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo.
    at: 2026-12-08
    by: Jakub
match:                        # jak k tématu najít živou práci
  branches: ["*udrzba*", "feat/servis-*"]
  repos: [crane-rental]
  clientcare: [0eaf690e, c47f45aa]
  meetings: ["údržb", "servis", "maintenance"]
  signals: [udrzba]           # klíče asků, které agenti označí --topic udrzba
links:
  - projects/jvs/udrzba-spec-refined.md
  - projects/jvs/udrzba-estimate.md
---

Volný text: kontext, poznámky…

## Log
- 2026-12-08 11:00 · Jakub · rozhodnutí: Přiřadit servis taky jen lidi…
- 2026-12-04 13:00 · dispatcher · Čekat na Petrovy podklady k servisu…
```

Helm čte jen nakonfigurované místo (`topics.dir`, výchozí `~/vault` + glob na soubory s `topic:` ve frontmatteru, nebo explicitní seznam). Nic jiného ve vaultu neindexuje — to je oblast Hold / knowledge a Helm tam zasahovat nesmí.

### 2. Živé vazby Helm odvozuje sám, nepíše je do poznámky

Daemon periodicky (ohraničeně, async, mimo hot path) skládá k tématu:

| Zdroj | Co | Jak se páruje |
|---|---|---|
| Okena | worktrees, sloupec na status boardu (Agent / Human / …), jestli agent pracuje | `match.branches` + `match.repos` proti `git_status.branch` / projektu |
| GitHub | otevřené PR, review, CI | `headRefName` proti `match.branches` (stejný `gh graphql` jako Signals) |
| ClientCare | úkoly a jejich stav | `match.clientcare` (ID) — klíčová slova nespolehlivá (úkol „Kubo posílám náhled servisů“ slovo údržba nemá) |
| Wispr Flow | meetingy | `match.meetings` proti názvu a shrnutí; výsledek jako *návrh* vazby |
| Signals | asky a odpovědi agentů | `helm signal add --topic udrzba` (nové pole), nebo `match.signals` |

Co se nedá spárovat jistě (meeting podle slov, nový úkol v ClientCare projektu), Helm nabídne jako **navrženou vazbu** a Jakub ji jedním klikem potvrdí (Helm pak zapíše ID do `match`) nebo zahodí.

### 3. Kdo je na tahu — odvozené, s ručním přebitím

Pořadí pravidel (první platné vyhrává), pokud frontmatter nemá `turn` jiné než `auto`:

1. **Jakub** — téma má otevřenou otázku `answers: jakub`, otevřený ask v Signals, nebo některý jeho worktree je ve sloupci Human.
2. **Agent** — některý worktree je ve sloupci Agent nebo agent v něm právě pracuje.
3. **Others** — otevřené otázky `answers: others`, PR čeká na review cizího člověka, nebo `waiting_on`.
4. **Idle** — nic z toho.

Text „kdo je na tahu“ se skládá z toho, co pravidlo trefilo („You: 3 questions, 2 worktrees“).

### 4. Kdo co zapisuje

- **Agenti a dispatcher** přes CLI, nikdy přímým editem cizí poznámky: `helm topic log udrzba "…"`, `helm topic decide udrzba "…"`, `helm topic ask udrzba --for jakub "…"`, `helm topic next udrzba "…"`. Daemon zapisuje atomicky (zámek, temp + rename, zachová zbytek souboru byte-identicky, jen upraví frontmatter a připíše řádek do `## Log`). Commit do vaultu dělá dál vault workflow, Helm ne.
- **Jakub** buď v Obsidianu (volně), nebo v Helmu: Answer u otázky, „Mark decided“, potvrzení navržené vazby — Helm to zapíše stejnou cestou.
- Ask v Signals s `--topic` se po odpovědi propíše do tématu jako událost (a když šlo o otázku z frontmatteru, ta se zavře).

### 5. Historie

Časová osa v detailu = sloučení:

- řádků `## Log` z poznámky (rozhodnutí, poznámky dispatchera),
- událostí, které Helm sám pozoroval (nový worktree, změna sloupce v Okeně, PR otevřen/mergnut, úkol v ClientCare změnil stav, nový meeting, ask zodpovězen) — ty Helm ukládá do vlastní tabulky `topic_events` (migrace 49; globální jako Signals, ne per profil; jen hlavičky, žádná těla), protože do vaultu by se nehodily (šum),
- git historie poznámky pro „kdo co kdy změnil“ (volitelně, později).

## Varianty UI (D29)

Všechny tři používají slovník Signals (§3.25: řádky 12/18, prose 13/20, glyfy místo ikon, barva jen na glyfech, žádné rámečky ani tučné písmo) a reálný stav Údržby k 9. 12. 2026 (vault, Okena, ClientCare, Wispr Flow). Odkazy (Storybook běží na neubooku přes Tailscale):

- Všechna rozhodnutí: http://neubook.tail850d85.ts.net:6029/?path=/story/proposals-all-decisions--page
- Desktop A: http://neubook.tail850d85.ts.net:6029/?path=/story/proposals-d29-topics-desktop--in-signals
- Desktop B: http://neubook.tail850d85.ts.net:6029/?path=/story/proposals-d29-topics-desktop--tiles
- Desktop C: http://neubook.tail850d85.ts.net:6029/?path=/story/proposals-d29-topics-desktop--brief
- Telefon A/B/C: http://neubook.tail850d85.ts.net:6029/?path=/story/proposals-d29-topics-phone--in-signals (a `--tiles`, `--brief`)

**A · sekce v Signals.** Pás Topics nahoře v seznamu Signals (nad Needs you), jeden dvouřádkový řádek na téma: glyf tahu, název, stáří, další krok, čí tah, počty. Klik otevře širší panel přes terminály (stejný princip jako detail asku): stav, další krok, otázky pro tebe / čeká na druhé, živá práce, rozhodnutí, meetingy a dokumenty, historie. Na telefonu pás nahoře na stránce Signals a téma jako stránka s Back (D28).
*Pro:* žádné nové místo, témata vidíš pokaždé, když otevřeš Signals; nejmenší implementace UI. *Proti:* pás zabírá místo nad asky; při 10+ tématech je potřeba sbalit.

**B · vlastní záložka s dlaždicemi.** Sloupec dostane přepínač Signals | Topics. Témata jako dlaždice podle klienta (výplň bez rámečku). Detail je celá stránka přes terminály: vlevo historie s filtrem (rozhodnutí, meetingy, agenti, úkoly), vpravo otázky, živá práce, rozhodnutí. Na telefonu dlaždice a detail s přepínačem Overview / History.
*Pro:* nejvíc místa, nejlepší pro dlouhou historii. *Proti:* nové místo, kam se musí chodit; dlaždice ohýbají flat-editorial register (výplně jako karty).

**C · stavový brief.** Záložka Topics řadí témata podle tahu (Your move / Agents working / Waiting on others). Detail je jeden čtecí sloupec (680 px) přes terminály, shora dolů jako stavová zpráva: stav, další krok, čí tah, číslované otázky, živé, rozhodnuto, historie, dokumenty. Na telefonu stejný dokument, jen užší.
*Pro:* nejlépe se čte, stejné na desktopu i telefonu, řazení podle tahu odpovídá na „co mám dělat“. *Proti:* nové místo (záložka); historie je až dole.

**Vybráno (Jakub 2026-12-09): B · vlastní záložka s dlaždicemi, desktop i telefon.** (Původní doporučení bylo A pro seznam + detail ve stylu C.)

## Implementační plán (po výběru varianty)

Odhady jsou čisté hodiny práce agenta + review, bez čekání na odpovědi.

1. **Formát a parser tématu** (4–6 h) — `src/topics/note.ts`: zod schéma frontmatteru, čtení přes ohraničený no-follow descriptor (jako document review), parser `## Log`, round-trip zápis zachovávající zbytek souboru. Testy na reálné kopii Údržby.
2. **Konfigurace a index** (3–4 h) — `topics.*` v `src/config.ts` + `config-document.ts` (zapnuto/vypnuto, kořen, glob, interval), `TopicIndex` s watcherem/poll na mtime, žádný sync exec. Settings sekce.
3. **Živé vazby** (8–12 h) — čtečky: Okena state + status board, GitHub PR (sdílet fragmenty se Signals), ClientCare úkoly podle ID (nová volitelná schopnost `TaskProvider.getTaskSummaries`), Wispr Flow meetingy (přes existující cestu, jinak ručně odkázané), Signals podle `--topic`. Výpočet „kdo je na tahu“. Navržené vazby.
4. **Události a migrace 49** (4–6 h) — tabulka `topic_events` (globální), zápis pozorovaných změn, sloučená časová osa.
5. **API + CLI** (5–7 h) — `GET /api/topics`, `GET /api/topics/:slug`, `POST …/log|decide|ask|answer|next|links`; `helm topic ls/show/log/decide/ask/next`; `helm signal add --topic`. Zápisy jen přes daemon, zámek na soubor, local-control token pro Jakubovy akce (jako reply v Signals).
6. **Desktop UI, varianta B** (10–14 h) — přepínač Signals | Topics v hlavičce levého sloupce (`left-column.ts` dostane třetí režim, tlačítko Settings v hlavičce Signals zůstává), nový `app/src/renderer/topics/`: dlaždice seskupené podle oblasti (výplň `--fill-subtle`, bez rámečku), detail jako stránka přes terminály (historie s filtrem vlevo, otázky / živé / rozhodnutí vpravo), klávesy j/k/↵/Esc jako Signals; stories, browser testy, §3 záznam v design-system.md, §9 řádek pro D29 (dlaždice jako výjimka z řádků bez výplně).
7. **Remote / telefon, varianta B** (6–8 h) — `/v1/topics` read projekce přes Remote host (úzký token jako Signals), nový cíl Topics v menu Remote (`RemoteDestination` + `'topics'`), dlaždice a detail s přepínačem Overview / History; Answer/decide z telefonu přes stejnou cestu jako odpověď na ask.
8. **Napojení dispatchera** (2–3 h) — vault konvence (šablona tématu v `_templates/`), instrukce dispatcheru a agentům používat `helm topic …` a `--topic`; převod Údržby na první téma.

**Celkem zhruba 42–60 h.** Rozumné MVP (1, 2, 3 bez meetingů, 5 jen čtení, 6) ~ 25–30 h; zápisy, historie, telefon a meetingy jako druhá vlna.

## Otázky pro Jakuba

1. ~~Varianta UI~~ — rozhodnuto: B na desktopu i telefonu.
2. **Zdroj pravdy:** souhlasíš s poznámkou ve vaultu + frontmatter, nebo chceš témata jen v Helmu (vlastní DB, vault jen odkazem)?
3. **Kde témata ve vaultu leží:** jedna poznámka na téma vedle existujících (`projects/jvs/udrzba.md`), nebo samostatná složka (`topics/`)? Může Helm do těch poznámek zapisovat (frontmatter + `## Log`), nebo jen číst a zápisy nechat na agentech přes vault?
4. **Otázky:** mají otevřené otázky žít ve frontmatteru tématu, nebo stačí Signals asky označené `--topic` (méně duplikace, ale otázky pro JVS v Signals nejsou)?
5. **ClientCare:** párovat úkoly jen ručně podle ID, nebo chceš, aby Helm navrhoval nové úkoly z celého projektu (JVS) jako „možná patří k Údržbě“?
6. **Meetingy:** stačí ruční odkaz / navržení podle slov v názvu, nebo chceš složku ve Wispr Flow na téma (Wispr umí složky) a párovat podle ní?
7. **Rozsah prvního kroku:** začít MVP jen pro čtení (Údržba + 2–3 další témata) a zápisy přidat po týdnu používání?
