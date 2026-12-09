# Témata (Topics) v Helmu — návrh

Stav: rozhodnuto 2026-12-09, implementace na větvi `feat/topics`. Jakub vybral variantu UI **B** (desktop i telefon) a model **DB v Helmu + generovaná kopie ve vaultu, zápis od začátku**. Větev `feat/topics`. Designové rozhodnutí D29 (`docs/plans/design-system/spec.md` § Open decisions), varianty ve Storybooku pod **Proposals / D29 Topics**.

## Co řešíme

Dlouhodobá práce (Údržba pro JVS, časová osa projektu, aktualizace balíčků, …) je dnes rozházená: stav a rozhodnutí ve vaultu, worktrees a agenti v Okeně, PR na GitHubu, úkoly v ClientCare, hovory ve Wispr Flow, otázky agentů v Signals. Na jedno místo se nedá podívat a zjistit:

- v jakém je to stavu a co je další krok,
- kdo je na tahu (já, agent, klient),
- co čeká na moji odpověď a co na odpověď druhé strany,
- co už je rozhodnuto (a kdy, na čem),
- co právě běží (worktrees, PR, úkoly) a co se dělo naposledy.

Inspirace „radnice“ (David Matějka): karty se slugem, stav + evidence, drafty briefů pro agenty, mobilní dashboard, agent hlásí hotovo, zápisy jen přes schválenou kartu.

## Datový model (rozhodnuto 2026-12-09)

### Proč DB v Helmu, a ne poznámka ve vaultu

Jakub do vaultu ručně nepíše, všechno jde přes dispatchera. Jediný zapisovatel je tedy agent a pro agenta je `helm topic decide udrzba "…"` stejně snadné jako editace souboru. Rozhoduje to, co se děje mimo dispatchera:

- Jakubova kliknutí v Helmu a na telefonu (odpověď na otázku, rozhodnutí, potvrzení vazby) se do DB zapíší přímo. Ve vaultu by do souborů psali dva zapisovatelé (Helm a dispatcher), nebo by Helm každé kliknutí přeposílal dispatcherovi.
- Otázka pro Jakuba je zároveň ask v Signals a odpověď na jednom místě ji zavře na obou. To potřebuje stabilní ID a stav, ne odrážku v markdownu.
- Signals už fungují přesně takhle (CLI → daemon → DB → UI a telefon). Témata jsou stejný vzor.
- Helm nemá zapisovat do znalostní knihovny; do vaultu píše jen svoje vygenerované kopie ve vlastní složce.

Výhody vaultu (čitelnost v Obsidianu, git historie, paměť dispatchera) dává **generovaná kopie**: Helm po každé změně přepíše `<topics.mirrorDir>/<slug>.md` (výchozí vypnuto, Jakub nastaví např. `~/vault/topics`). Soubor nese hlavičku „generuje Helm, needitovat“ a Helm nikdy nepřepíše soubor bez té hlavičky. Složku vlastní jen Helm, takže kolize nehrozí; commituje ji dispatcher s ostatním. Dlouhé dokumenty (spec, odhad, zápisy) zůstávají ve vaultu a téma na ně odkazuje cestou.

### Tabulky (migrace 49, globální jako Signals, ne per profil)

- `topics` — `id`, `slug` (unikátní, kebab-case), `title`, `area` (klient/oblast, skupina dlaždic), `status` (`active` | `paused` | `done`), `state` (shrnutí stavu, próza), `next` (další krok), `turn_override` (`jakub` | `agent` | `others` | `idle` | null), `waiting_on` (kdo venku, např. „JVS“), `created_at`, `updated_at`.
- `topic_questions` — `id`, `topic_id`, `text`, `answers` (`jakub` | `others`), `source` (odkud: „P6“, „spec Q1“), `state` (`open` | `answered` | `dropped`), `answer`, `signal_id` (ask v Signals u otázky pro Jakuba), `asked_at`, `resolved_at`, `resolved_by`.
- `topic_decisions` — `id`, `topic_id`, `text`, `by`, `at` (kdy padlo, může být zpětně), `source` (např. „call 4. 12.“), `created_at`.
- `topic_links` — `id`, `topic_id`, `kind` (`branch` | `pr` | `task` | `meeting` | `doc` | `url`), `ref` (glob větve / URL PR / ID úkolu v ClientCare / cesta / URL), `label`, `created_at`.
- `topic_events` — `id`, `topic_id`, `at`, `kind` (`note` | `decision` | `question` | `answer` | `meeting` | `agent` | `pr` | `task` | `worktree` | `state`), `text`, `source` (kdo), `dedupe_key` (u pozorovaných událostí, aby se nezapsaly dvakrát). Časová osa = tahle tabulka; každá změna přes `helm topic …` i každé Jakubovo kliknutí v ní nechá řádek.
- `signal_threads.topic` — volitelný slug tématu u asku (`helm signal add --topic udrzba`).

### Živé vazby (Helm je skládá sám, neukládá je)

| Zdroj | Co | Jak se páruje |
|---|---|---|
| Okena | worktrees, sloupec status boardu (Agent / Human / On hold / …), jestli agent pracuje | odkazy `branch` (glob) proti `git_status.branch`; sloupec z `projects[].status` + názvy sloupců ze `settings.json` profilu |
| GitHub | otevřené a mergnuté PR | odkazy `pr` (URL), stav přes `gh` (async, ohraničeně) |
| ClientCare | název a stav úkolu | odkazy `task` (ID) přes aktivní `TaskProvider` |
| Signals | otevřené asky | `signal_threads.topic` |
| Wispr Flow | meetingy | Helm se k Wispru nepřipojuje (je to konektor jen pro agenty); po callu dispatcher zapíše `helm topic log udrzba --meeting "…"` |

### Kdo je na tahu

Pokud `turn_override` není nastavené, platí první pravidlo, které sedí:

1. **jakub** — otevřená otázka pro Jakuba, otevřený ask v Signals s tímto tématem, nebo worktree tématu ve sloupci Human.
2. **agent** — worktree ve sloupci Agent nebo Deploying, nebo v něm agent právě pracuje.
3. **others** — otevřená otázka pro druhé, nebo vyplněné `waiting_on`.
4. **idle** — nic z toho.

Text „kdo je na tahu“ se skládá z toho, co pravidlo trefilo („You: 3 questions, 2 worktrees“).

### Kdo co zapisuje

- **Dispatcher a agenti** přes CLI: `helm topic add|set|next|state|ask|answer|drop|decide|link|unlink|log|show|ls`. Každý zápis nese `--by` (výchozí název terminálu v Okeně, jinak `agent`).
- **Jakub** v Helmu a na telefonu: odpověď na otázku, zahození otázky, zapsání rozhodnutí. Tyhle zápisy jdou s lokálním control tokenem (jako odpověď v Signals), takže `by: Jakub` nemůže podvrhnout agent.
- Otázka pro Jakuba založí ask v Signals (klíč `topic:<slug>:q<id>`). Odpověď v Signals otázku v tématu zodpoví; odpověď v tématu ask v Signals zavře.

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

## Implementační plán

Odhady jsou čisté hodiny práce agenta + review.

1. **Doména a migrace 49** (5–7 h) — `src/topics/contract.ts` (typy + zod), `src/topics/store.ts` (`TopicStore` na `db.topics`), výpočet „kdo je na tahu“ jako čistá funkce, testy.
2. **API a CLI** (6–8 h) — `/api/topics` (čtení, zápisy, Jakubovy zápisy jen s control tokenem), `helm topic …`, `helm signal add --topic`, vazba otázka ↔ ask v Signals.
3. **Živé vazby** (8–12 h) — `TopicsObserver` v daemonu: Okena (worktrees + sloupec), GitHub PR, ClientCare úkoly, Signals; ohraničeně, async, cache; pozorované změny jako události.
4. **Kopie do vaultu** (2–3 h) — `topics.mirrorDir`, atomický zápis, jen soubory s hlavičkou Helmu.
5. **Desktop UI, varianta B** (10–14 h) — přepínač Signals | Topics v hlavičce levého sloupce (tlačítko Settings v hlavičce Signals zůstává), `app/src/renderer/topics/`: dlaždice podle oblasti, detail jako stránka přes terminály (historie s filtrem vlevo, otázky / živé / rozhodnutí vpravo), Answer a Decide; stories, browser testy, design-system §3 a §9 řádek pro D29.
6. **Telefon, varianta B** (6–8 h) — `/v1/topics` přes Remote host (úzký token jako Signals), cíl Topics v menu Remote, dlaždice a detail s Overview / History, odpověď z telefonu.
7. **Dispatcher a Údržba** (2–3 h) — instrukce pro dispatchera, import Údržby z poznámek ve vaultu.

**Celkem zhruba 40–55 h.**

## Otevřené body

- Má vault indexovat Hold i kopie témat? (Pokud Hold indexuje celý vault, dostane je automaticky.)
- Mapování sloupců Okeny na tah je výchozí podle názvů (Human → Jakub, Agent/Deploying → agent, On hold → others); jiné názvy sloupců by potřebovaly nastavení.
