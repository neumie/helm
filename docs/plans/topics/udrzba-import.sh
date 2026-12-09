#!/usr/bin/env bash
# Import of the Údržba topic from the vault notes (state 2026-12-09):
#   ~/vault/projects/jvs/udrzba-spec-refined.md (§0 call 27. 11., §2 decisions, §13 open questions)
#   ~/vault/projects/jvs/jvs.md (call 4. 12., P6 rounds, 8. 12.)
# Run ONCE, by the dispatcher, after the Topics daemon is deployed, and only after checking the
# state, next step and open questions below against what it knows today (the notes may be behind).
# Writes go through the running daemon (`helm topic …`); nothing here touches the vault.
#
#   HELM=helm BY=dispatcher bash docs/plans/topics/udrzba-import.sh
#   HELM_URL=http://127.0.0.1:7475 bash …   # another daemon
set -euo pipefail

HELM=${HELM:-helm}
BY=${BY:-dispatcher}
SLUG=udrzba
t() { $HELM topic "$@" --by "$BY" >/dev/null; }

if $HELM topic show "$SLUG" >/dev/null 2>&1; then
	echo "Topic $SLUG already exists; nothing imported." >&2
	exit 1
fi

t add "$SLUG" --title "Údržba & Servis" --area JVS
t set "$SLUG" \
	--state "Spec v1 je hotová (§0 podle callu s JVS 27. 11.), design P6 je ve Storybooku na proposal/p6-udrzba-design. Call 4. 12. upřesnil nahlášení komponenty, bránu vyskladnění, přesun jeřábu a partu na kontrolu. Implementace nezačala." \
	--next "Promítnout call 4. 12. do spec §0 a P6, poslat Petrovi shrnutí rozhodnutí k písemnému odsouhlasení (D1), pak dát lead agentovi go na fázi P1." \
	--waiting-on "JVS: otevřené otázky spec §13, data kritických bodů (Q2)"

# Links: work and documents. Branch globs match Okena worktrees.
t link "$SLUG" branch "proposal/p6-udrzba-*" --label "P6 design"
t link "$SLUG" branch "*udrzba*"
t link "$SLUG" doc "projects/jvs/udrzba-spec-refined.md" --label "Specifikace v1"
t link "$SLUG" doc "projects/jvs/udrzba-estimate.md" --label "Odhad"
t link "$SLUG" doc "projects/jvs/udrzba-spec-2026-11-13.md" --label "Zadání JVS 13. 11."
t link "$SLUG" url "https://claude.ai/artifact/6fDAD6wu69RR9HeLF3pjG6" --label "Spec (Docs)"
t link "$SLUG" url "https://claude.ai/artifact/8McYpSfG3hRcUQqj57DSt4" --label "Design (canvas)"
t link "$SLUG" meeting "Crane Cabin Maintenance Planning" --label "Call s JVS 27. 11."
t link "$SLUG" meeting "Maintenance Inventory and Component Status" --label "Call s JVS 4. 12."

# History, oldest first.
t log "$SLUG" "Schůzka s JVS: kabely, servisy, údržba. Petr poslal spec a vizualizaci (artefakty)." --meeting --at 2026-11-13T12:00
t log "$SLUG" "Spec vyplněná (14 sekcí, 66 rozhodnutí, forky F1–F5), odhad 675–1102 h. Design P6 ve Storybooku, 203 stories." --at 2026-11-23T18:00
t log "$SLUG" "Kvalitativní brána P6: kolo 1 průměr 6.2, kolo 4 průměr 7.1 (9 nálezů); polish pokračuje." --kind agent --at 2026-11-25T04:00
t log "$SLUG" "Admin P6 vrácen do našeho vzhledu s obsahem z designu (ec2a6d371); F1 a žlutá v semaforu otevřené." --kind agent --at 2026-11-26T12:00
t log "$SLUG" "Call s JVS: rozsah jen v1, automatické plánování, servis a kontrola odděleně, vědomé ukončení aktivit, kabina, nastavení napevno, protokol. Zapsáno jako spec §0 a předáno agentovi P6." --meeting --at 2026-11-27T10:00
t log "$SLUG" "Call s JVS: nahlášení komponenty jako vlastní flow, brána jen kritické body, přesun jeřábu založí údržbu, parta na celou kontrolu, deník = pohled protokolu." --meeting --at 2026-12-04T10:03

# Decisions, oldest first.
t decide "$SLUG" "Brána vyskladnění je tvrdá: nesplněný kritický bod blokuje, nikdo ji nepřebije (Q5)." --at 2026-11-23 --source "Jakub"
t decide "$SLUG" "Nastavení a stav nese bod, položka = nejhorší z bodů, verdikt z kritických bodů (Q23)." --at 2026-11-23 --source "Jakub"
t decide "$SLUG" "F2 B: verdikt i v hlavičce karty." --at 2026-11-23 --source "Jakub, P6"
t decide "$SLUG" "Jen v1: náhradní díly a stav komponenty se nedělají." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Údržba po demontáži a tříměsíční kontrola vznikají automaticky; tlačítka pro ruční naplánování z karty pryč." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Servis a tříměsíční kontrola jsou dvě samostatné aktivity propojené odkazem." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Každá aktivita se vědomě ukončí jako hotová, nebo nekompletní; nekompletní založí novou předvyplněnou." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Nastavení je převážně napevno; „Nedávno vyměněný díl stačí zrevidovat“ a typy odpovědí pryč." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Protokol = snapshot deníku jeřábu od–do; nic se nikam neposílá." --at 2026-11-27 --source "call s JVS"
t decide "$SLUG" "Vyskladnění blokují jen kritické body, které nejsou OK; údržbu nejde uzavřít jako hotovou s nedokončenými kritickými body." --at 2026-12-04 --source "call s JVS"
t decide "$SLUG" "Přesun jeřábu bez návratu na středisko založí údržbu při demontáži; přeskočit ji smí jen admin s důvodem a auditem." --at 2026-12-04 --source "call s JVS"
t decide "$SLUG" "Pracovníci se přiřazují na celou kontrolu, ne na body. Deník = pohled protokolu s PDF a tiskem." --at 2026-12-04 --source "call s JVS"
t decide "$SLUG" "V1 pokrývá jeřáb, připojené komponenty a kabinu; samostatné komponenty jen „v pořádku“ při naskladnění." --at 2026-12-04 --source "call s JVS"
t decide "$SLUG" "Přiřadit servis taky jen lidi; blokující bod na stavbě má stejné pravidlo." --at 2026-12-08 --source "Jakub"

# Open questions for Jakub (each also becomes a Signals ask).
t ask "$SLUG" "Žlutá v semaforu: nová barva jen pro semafor, nebo posunout warning?" --for jakub --source "P6"
t ask "$SLUG" "Karta jeřábu: strom přes šíři + historie v sheetu (A), nebo master-detail s historií trvale vpravo (B)?" --for jakub --source "P6 F1"
t ask "$SLUG" "Nekritický nález jen varuje a vyskladnění neblokuje (D5) – potvrzuješ?" --for jakub --source "spec D5"
t ask "$SLUG" "„Kabina s jeřábem“ = aktivní rezervace kabiny na projektu, nebo aktuální umístění kusu?" --for jakub --source "spec Q25"
t ask "$SLUG" "Zhoršení verdiktu po schválení převodky: stačí integrity issue a upozornění, nebo vrátit schválení do draftu?" --for jakub --source "spec Q26"

# Open questions for JVS (spec §13, without the ones the calls of 27. 11. and 4. 12. settled).
t ask "$SLUG" "Název 4. stavu: Nevyhovuje, nebo Nefunkční?" --for others --source "spec Q1"
t ask "$SLUG" "Kritický bod „Částečně“ na středisku: blokuje vyskladnění?" --for others --source "spec Q1b"
t ask "$SLUG" "Seznam kritických bodů, intervaly, proveditelnost na stavbě, minuty, foto; originál Excelu se žlutou." --for others --source "spec Q2"
t ask "$SLUG" "Start bez historie: stačí šedé body, nebo výchozí záznam při spuštění?" --for others --source "spec Q3"
t ask "$SLUG" "Kdo schvaluje servisní záznamy do deníku?" --for others --source "spec Q6"
t ask "$SLUG" "Kabina: 32, nebo 33 bodů; blokuje kritický bod kabiny něco?" --for others --source "spec Q9"
t ask "$SLUG" "Kdo na kterém středisku dostává nahlášení dílů?" --for others --source "spec Q12"
t ask "$SLUG" "Důležitost: 3 úrovně, nebo 2?" --for others --source "spec Q14"
t ask "$SLUG" "Odchylky nastavení pro konkrétní výrobní číslo ve v1?" --for others --source "spec Q17"
t ask "$SLUG" "Stačí důvod u bodu mimo V pořádku, nebo i povinná poznámka k položce?" --for others --source "spec Q18"
t ask "$SLUG" "Stará údržba: nechat legacy aktivity jako historii a spustit všude naráz?" --for others --source "spec Q22"

echo "Imported $SLUG."
$HELM topic show "$SLUG"
