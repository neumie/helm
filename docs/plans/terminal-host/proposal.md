# Terminal host: terminály s vlastním Full Disk Access (návrh, 17. 12. 2026)

Stav: NÁVRH, čeká na OK dispečera. Nic z toho zatím není postavené.

## 1. Co jsem zjistil pokusy

Pokusy byly v dočasném LaunchAgentovi (`dev.helm.tcc-probe`, už odstraněný), v Terminal shellu a v logu `tccd` (`log show --predicate 'subsystem == "com.apple.TCC"'`). Žádná Helm session jsem nezabil a v Nastavení systému jsem nic nezměnil.

| # | Řetězec | Výsledek |
|---|---|---|
| A | LaunchAgent `node` (má FDA, cdhash grant) → zsh / `dtach -n` → zsh → ls, git, node | vše ok, responsible = host node |
| E | totéž, host zabitý **před** první kontrolou přístupu (sonda 15 s po smrti hostu) | **ok**: osiřelé procesy si nesou identitu mrtvého hostu |
| B | host → `disclaim node` (FDA) → zsh | ok, přežije smrt hostu |
| D/F | Terminal → `disclaim zsh` (bez grantu) → ls/git; také po smrti rodiče | DENIED (log: `responsible=com.apple.zsh`, `DocumentsFolder authValue=1`) |
| G/H | cokoli → `dtach -n` (bez FDA) → zsh → ls/git | ok, protože homebrew **dtach má souhlas „Dokumenty“** (log: `responsible=dtach`, `DocumentsFolder authValue=2`). Grant je vázaný na cdhash, takže zmizí po `brew upgrade dtach`. |

Závěry:

1. **Přístup rozhoduje identita (podpis) responsible procesu, ne jeho živost.** `tccd` si identitu pamatuje i po smrti procesu. Helper `rp` u osiřelých procesů ukazuje „sám sebe“, ale to je jen zobrazení. Restart hostu ani Electronu tedy běžícím sessions přístup nebere, dokud identita zůstane stejná a má grant.
2. **Skutečná příčina incidentu 17. 12.:** `com.github.Electron` má v TCC.db `kTCCServiceSystemPolicyAllFiles auth_value=0` (vypnuto). Uživatel to nastavil 12:30:34, viz `last_modified`. Grant je navíc vázaný na cdhash ad-hoc podpisu. `brand-macos-electron.mjs` přepisuje Info.plist, takže `codesign --verify` hlásí rozbitý podpis. Když Helm nenastartuje z Terminálu, je responsible sám sebe (log 12:26: `responsible=-`, `Electron`) a všechny dtach masters i shelly se posuzují jako Electron, tedy bez přístupu. Hypotéza „mrtvý responsible pid → odmítnuto“ se nepotvrdila.
3. **Ad-hoc podpis = grant na cdhash.** Platí to pro node daemonu (`/opt/homebrew/Cellar/node/25.6.0/bin/node`), okena (`target/release/okena`), dtach i Electron. Každý rebuild nebo upgrade grant tiše ztratí.
4. **Self-signed cert dává stabilní designated requirement.** Ověřeno v dočasné keychain, která už je smazaná. Dvě různé binárky, podepsané `codesign -s "Helm Local Code Signing" -i dev.neumie.helm.terminal-host`, mají stejný DR: `identifier "dev.neumie.helm.terminal-host" and certificate leaf = H"…"`. Podepisování proběhlo neinteraktivně (`set-key-partition-list`). Jakubovo login keychain ani search list se nezměnil.
5. **`dtach -n` zahodí výstup, než se někdo připojí** (ověřeno: `EARLY` se ztratilo). Pty dostane výchozí termios, bez nastavení node-pty (IUTF8, VDSUSP, VSTATUS). Proto potřebujeme „start gate“, viz níže.

Co pokusem ověřit nejde, dokud Jakub neudělí grant: že náš podepsaný host s FDA předá přístup potomkům. Mechanismus je stejný jako u A/E, jen s jinou identitou. Hned po grantu to ověří `helm doctor --probe` (krok 6 v plánu).

## 2. Návrh

### 2.1 Podpisová identita (jednou)
- `helm signing setup` (interaktivně, jednou): vytvoří self-signed code-signing cert (RSA 2048, platnost 3 roky, EKU codeSigning, CN `Helm Local Code Signing`) do **vlastní keychain** `~/Library/Keychains/helm-signing.keychain-db`, která není v search listu.
- **Heslo se nikam neukládá.** `helm terminal-host install` ho chce od Jakuba pokaždé, keychain odemkne jen na dobu podpisu a pak ji zamkne. Host se mění zřídka a instaluje se jen ručně, takže agenti nemají jak podepisovat sami.
- Hranice: proces se stejným uid už dnes umí spustit příkaz v terminálu s FDA (`helm term open`). Zamčená keychain bez uloženého hesla navíc brání tomu, aby si takový proces razil vlastní FDA binárky.
- Odvolání: smazat položku v FDA a smazat keychain. Pozor: nový cert (`--force`) vezme přístup i běžícím sessions, které vytvořil host.
- Alternativa je stávající identita „Apple Development: … (77H5KGZ2A5)“. Je vázaná na Apple účet a každý rok se obnovuje (DR počítá s CN, takže obnovu přežije). Doporučuju self-signed.

### 2.2 `helm-terminal-host` (nativní, Swift, ~600 řádků)
- Je to bundle `~/.helm/terminal-host/HelmTerminalHost.app` (cesta bez mezer). V seznamu FDA se ukáže jako „Helm Terminal Host“. Identifier je `dev.neumie.helm.terminal-host`, podpis self-signed z 2.1.
- Běží jako LaunchAgent `com.helm.terminal-host` s `RunAtLoad`, `KeepAlive`, **`ProcessType=Interactive`** (bez toho launchd job škrtí CPU a I/O, a to by zdědily všechny buildy a agenti v terminálech) a **`AbandonProcessGroup=true`**. Bez toho by restart jobu zabil dtach masters; s ním přežily `bootout`, ověřeno. Instaluje ho `helm terminal-host install` v kódu (`src/cli/`), nebude to ruční plist jako u `com.helm.remote`. Instalace postaví a podepíše nový bundle do dočasné cesty, ověří DR, atomicky ho přejmenuje přes starý (nový inode, takže běžící host nedostane SIGKILL) a provede `bootstrap`, při upgradu `kickstart -k`. App ani worktree buildy host jen kompilují, nikdy neinstalují. Selhání Swift buildu neshodí build appky.
- Singleton: host před `bind`/`unlink` socketu drží flock na `~/.helm/terminal-host/host.lock`. Testy spouštějí vlastní instanci s `--control <tmp> --root /tmp/hr-*`, nikdy přes launchctl ani na živém socketu.
- Jako launchd job je host sám sobě responsible. `dtach -n` (homebrew `dtach`, jméno i cesta beze změny, protože na `dtach` v argv stojí attestace Claude hooků, foreground guard, `shellsBySocket` a scheduled supervisor) dědí jeho identitu, a tu dědí i celá session.
- IPC: JSON lines na `~/.helm/terminal-host/control.sock` (0700 adresář, kontrola `getpeereid` = stejné uid). Socket záměrně neleží v `/tmp/helm-<uid>`, protože `scanSessions` by ho bral jako session. Operace:
  - `hello` vrátí verzi protokolu, build a výsledek sondy FDA. Při jiné verzi protokolu Electron odmítne create s jasnou hláškou. **Sonda čte jen místo dostupné výhradně s FDA, které nikdy nevyvolá dialog** (první bajty `/Library/Application Support/com.apple.TCC/TCC.db`; EPERM = bez FDA). Host sám nikdy nesahá na `~/Documents`, `~/Desktop` ani `~/Downloads`, jinak by vyskočil dialog „Dokumenty“ a jeho povolení by dalo falešně zelenou.
  - `create {id, socketPath, program, args, env, cwd}`: idempotentní podle id. Živý master pro dané id vrátí `existing`, mrtvý zastaralý socket host sám odstraní, `unknown` probe odmítne. Validuje id/socket (jen živý kořen `/tmp/helm-<uid>` a jeho profilové podadresáře, nikdy kořen dodaný klientem), env (omezená velikost) a program. `dtach` volá přes cestu z allowlistu (`/opt/homebrew/bin/dtach`), nikdy přes cached realpath do Cellaru. Spouští `posix_spawn` s `CLOEXEC_DEFAULT`, `SETSIGDEF(all)`, `SETSIGMASK(prázdná)` a stdio na `/dev/null`, stejně jako node-pty: `dtach -n <sock> -E -r winch <host> gate -- <program> <args>` s **přesně** env od Electronu plus `TERM=xterm-256color` a `PWD`. Než odpoví `created`, zapíše řádek do ledgeru `~/.helm/terminal-host/created.jsonl` (socket, pid masteru, lstart, build/cdhash hostu, nikdy env). Env ani token nikdy neloguje a `list` je nevrací.
  - `list`: masters z ledgeru, které ještě žijí.
- **Start gate:** mód `gate` téže binárky běží jako program uvnitř masteru. Nastaví termios jako node-pty (IUTF8, VDSUSP, VSTATUS), resetuje signály a masku, zavře fd > 2 a nastaví umask. **Na nikoho nečeká zprávou.** Čeká, až jeho vlastní tty dostane nenulovou velikost (SIGWINCH / `TIOCGWINSZ`). dtach ji nastaví až po attach paketu klienta, takže nenulová velikost dokazuje, že je připojený klient, a shell nestartuje v 0×0.
  - Po 10 s shell spustí tak jako tak a nikdy neskončí sám, protože konec masteru by spustil reap.
  - `exec` shellu zachová pid, takže attestace „shell = non-dtach dítě masteru“ platí. Neztratí se první prompt ani výstup `helm term open`.
  - Chování dtach 0.9 (velikost po attach, zahazování výstupu) ověřím v jeho zdrojácích a testem před stavbou gate.
- Zavírání sessions zůstává v Electronu (`killSession`: lsof/pgrep → SIGTERM). Kill nepotřebuje TCC a je otestovaný. Argv hostu neobsahuje žádnou cestu k socketu (past s `pgrep -f`).

### 2.3 Změny v Helmu (Electron main)
- Tři místa, kde vzniká master (`pty:spawn` nový tab, restore po rebootu, warm pool), přestanou volat `dtach -A`. Nově: `host.create` → teprve když socket žije, node-pty `dtach -a`. **V operátorském Helmu s nainstalovaným hostem Electron nikdy nevytvoří master sám.** S `-A` by při výpadku hostu tiše vznikaly sessions bez přístupu. Totéž platí pro dnešní nepersistentní fallback `$SHELL -l`: buď půjde přes host, nebo ukáže stejný stav jako výpadek hostu.
- Výjimky přes `startupPolicy().terminalHost`: side-by-side, attestation canary, screenshot a izolované HOME běhy dál používají `dtach -A` v procesu a viditelně to logují. Nikdy nesmí použít živý host. Pokryje to test v `helm-side-by-side.test.ts`.
- Restore: probe `live` nebo `unknown` → jen `-a`, bez hostu. `dead` → `host.create` → `-a`. Klient `-a` je `attachPending` do prvního výstupu. Exit s chybou připojení znamená selhání attach, ne smrt session: nikdy reap, tab zůstane ve stavu Zkusit znovu.
- Každý await na host: profil a explicitní socket (`socketPathForProfile`) se zachytí předem a argv `-a` se postaví z nich. Po awaitu se znovu zkontroluje gate/profil/admission jako dnes v restore (`main.ts:2409`). Když kontrola neprojde, vytvořený master se zabije podle zachycené cesty. Žádné helpery nad aktivním profilem po awaitu.
- Warm pool dostane stav in-flight s cancel tokenem. `ensure()` nespustí druhý create, `discard()` ho zruší a pozdní master se zabije a vyřadí z `#unclaimed`.
- Nejasný výsledek create (timeout, pád nebo restart hostu): Electron znovu prověří socket a když žije, připojí se. Nikdy nedělá withdraw ani reap. `helm term open` v tom případě hlásí „možná běží, zkontroluj `helm term ls`“, ne „nic se nespustilo“.
- Signál „created/existing“ pochází z odpovědi hostu (nahrazuje probe na `main.ts:2409`).
- Past s reapem: `-a` klient, který skončí hned (master chybí), nesmí spustit reap (`reapSessionIfDead`), protože ten smaže řádek registry i snapshot. Selhání attach bude samostatný stav.
- Env (včetně HMAC tokenu Claude hooků) dál počítá Electron (`terminalEnv`) a posílá ho hostu po owner-private UDS. Je to stejná hranice jako dnešní socket `claude-remote.sock`.
- Rozhraní `TerminalWarmPool.spawn` bude asynchronní. Kontroly attestace (`process-attest`, `terminal-foreground`, `terminal-open-main`, `dtach-supervisor`) přijmou i master s argv `-n` a gate. Source-text testy v main.ts se musí upravit ve stejném kroku.

### 2.4 Fallback (host neběží / nemá FDA)
- Electron sleduje host živě: `hello` při startu, při každém create a každých 30 s, dokud je problém. Nejde o jednorázovou cache jako `getSessionSupport`.
- Host je nainstalovaný, ale nedostupný, nebo selže sonda FDA → **nový terminál se nevytvoří**. Pane ukáže jasnou hlášku s akcí (Zkusit znovu / návod `helm doctor`). Živé sessions se dál normálně připojují, protože `dtach -a` host nepotřebuje.
- **Po rebootu** (všechny masters jsou mrtvé) start s backoffem počká na host. Obnovovaný tab mezitím drží snapshot a ukazuje „čeká na terminal host / Zkusit znovu“, a až se host objeví, sám se připojí. Řádek registry ani snapshot se v tomto stavu nikdy nemaže. To je dnes díra: selhaný restore se tiše spolkne.
- **Rollout podle stavu instalace, ne podle dostupnosti.** Dokud `helm terminal-host install` nezapíše `~/.helm/terminal-host/installed`, zůstává dnešní cesta `-A` a Settings/doctor ukáže varování „terminály nemají vlastní přístup k disku“. Blokuje se až tehdy, když je host nainstalovaný a rozbitý. Běžný restart po merge tak nemůže nic zablokovat.
- Volitelně nouzová akce „Otevřít terminál bez přístupu k disku“ (výslovně, nikdy tiše). Rozhodne Jakub.
- Hláška: Jakub 2026-12-21 vybral D48 B · lišta nahoře (design-system §3.14, §9 ruling 148): jedna lišta nahoře v panelu terminálů, Retry (u nenainstalované služby Dismiss jednou provždy); po restartu Macu čekají obnovené taby ztlumené a připojí se samy; „+“ bez služby tab nezaloží. Health patří desktopu, ne Signals (ty vlastní daemon).

### 2.5 `helm doctor`
`src/cli/doctor.ts` (dnes nic takového není; `helm status` umí jen daemon) vypíše:
- jestli je job `com.helm.terminal-host` načtený, jeho pid a verzi,
- jestli DR binárky hostu odpovídá očekávanému certu,
- výsledek sondy FDA,
- pro každou Helm dtach session: pid masteru, živost a původ podle **ledgeru hostu** (pid + lstart). Session, která v ledgeru není, se ukáže jako „vytvořená mimo host, přístup neznámý“. Responsible pid se jako důkaz nebere, protože u osiřelých procesů lže. Jako volitelný důkaz poslouží odmítnutí z logu `tccd` pro pid masteru nebo shellu,
- terminál přesunutý mezi profily (terminal transfer) má v argv masteru pořád původní cestu socketu. Když jeho cestu žádné argv neuvádí, doctor se zeptá `lsof -t <socket>` (jen čtení) a hledá mezi držiteli dtach master; macOS `lsof` přejmenovaný socket podle nové cesty obvykle nenajde, proto pak bere master stejné session id (`<id>.sock`), jehož původní socket už neexistuje. Ledger páruje podle pid + startu bez ohledu na socket. Výsledek je „moved here from <původní cesta>“ s původem; „no master“ jen když socket nic nedrží,
- totéž pro Electron a daemon (u běžícího desktopu i jeho responsible proces: Helm.app sám, nebo cizí proces, s jehož přístupem běží).

`--probe` navíc spustí testovací session přes host ve vlastním kořeni `/tmp/helm-probe-<uid>`. Teprve když projde sonda jen pro FDA, zkusí v ní ls, git a node na `~/Documents`, pak session uklidí, včetně zbytků z dřívějších běhů.

## 3. Migrace běžících sessions
- **Nic se nezabíjí ani nepřesouvá.** Živé masters už mají svého responsible: dnešní z Terminal-Electronu jsou Terminal.app, starší jsou dtach nebo Electron. Podle závěru 1 si tuto identitu nesou dál. Nový Helm je jen připojí přes `-a`, stejně jako dnes. Dispečerův terminál zůstane netknutý.
- Přes host vznikají jen **nové** terminály. Staré sessions doctor označí „vytvořená mimo host“. Jakub je může zavřít, až se mu to hodí.
- Rizika:
  - Kdyby Jakub vypnul FDA pro Terminal.app, ztratí ho i dnešní sessions vzniklé pod Terminálem. Neplatí to pro nové sessions z hostu.
  - Restart po merge koordinuje dispečer. Na přechod stačí obyčejný restart Helmu podle návodu v AGENTS.md, nic víc.
- Pořadí nasazení:
  1. Merge a restart Helmu jako obvykle. Bez markeru `installed` se nic nemění, jen se objeví varování.
  2. Jakub spustí `helm signing setup` + `helm terminal-host install` (zadá heslo keychain).
  3. Udělí FDA podle návodu níže.
  4. `helm doctor --probe` = zelená.

  Od kroku 2 nové terminály jdou přes host. Restart Helmu kvůli tomu není potřeba, Electron čte marker živě.

## 4. Návod pro Jakuba (FDA grant, jednou)
1. Nastavení systému → Soukromí a zabezpečení → Plný přístup k disku → + (potvrďte Touch ID nebo heslem).
2. ⌘⇧G → `~/.helm/terminal-host/HelmTerminalHost.app` → Otevřít → zkontrolujte, že je „Helm Terminal Host“ zapnutý.
3. `helm terminal-host enable`: když host pořád hlásí, že přístup nemá, jednou ho restartuje (`launchctl kickstart -k`), protože přístup zjišťuje při startu. Běžícím terminálům to neublíží: jejich dtach masters běží ve vlastních sessions mimo job (`AbandonProcessGroup`).
4. `helm doctor --probe` musí ukázat `FDA: ok`.

Další buildy hostu podepsané stejným certem grant zachovají. Grant se ztratí jen při novém certu (`helm signing setup --force`).

## 5. Navazující kroky (mimo první dávku, k odsouhlasení)
- **Helm.app s vlastním FDA.** Electron sám čte soubory v `~/Documents` (Document Review, `helm open`, terminálová preference cwd). Řešení: APFS klon `Electron.app` jako `~/.helm/desktop/Helm.app` (vzor `side-by-side.sh`), bundle id `dev.neumie.helm`, podepsaný `--deep` stejným certem. Grant pak přežije i upgrade Electronu. Opraví to i rozbitý podpis po brand skriptu a routování `helm://`.
  - Helm.app spuštěný jako obyčejné dítě node/bun z `bun run start` by byl responsibility terminálu a běžel by s přístupem terminálu, ne se svým. `bun run start` ho proto spouští přes `<host> launch -- <Helm.app/Contents/MacOS/Electron> …`: host ho spustí přes `posix_spawn` s „responsibility disclaim“, předává SIGTERM/SIGINT/SIGHUP/SIGQUIT a skončí s kódem Helmu. Bez nainstalovaného hostu se Helm.app spustí přímo a `bun run start` vypíše, že běží s přístupem terminálu. `helm doctor` u běžícího desktopu ukazuje jeho responsible proces a jestli je to Helm.app sám.
  - `helm desktop install` a `helm fda install` odmítnou běh, dokud běží Helm.app z `~/.helm/desktop/Helm.app` (výměna bundlu pod běžící aplikací ji může shodit). Spustit hned po ukončení Helmu.
- **Scheduled runs a daemon.** Daemon (node s grantem na cdhash) spouští scheduled dtach sessions sám. Po `brew upgrade node` přijde daemon i tyto sessions o FDA a oba plisty ukazují na verzovanou cestu do Cellaru. Návrh: scheduled create také přes host, později podepsaný launcher daemonu.

## 6. Co si může převzít Okena (jen návrh, repo neměním)
- Okena má grant FDA na cdhash `target/release/okena`, takže ho ztratí po každém `cargo build --release` (dnešní grant je z 12:27). Nejlevnější oprava: po buildu `codesign -f -s "<self-signed cert>" -i <okena id>`. DR identifier+leaf přežije rebuildy a všechny okena dtach sessions dědí okena identitu.
- Robustnější varianta je stejný vzor terminal hostu, tedy LaunchAgent + `dtach -n` + start gate.
- Okena dtach sessions dnes často stojí na homebrew `dtach` (vlastní souhlas „Dokumenty“ na cdhash) nebo na Terminal.app. Po `brew upgrade dtach` by tiše přišly o přístup.

## 7. Plán stavby (po OK)
1. Swift host + gate + IPC + testy protokolu (unit + integrační test s izolovaným `/tmp/hr-*` socket rootem, bez dotyku živého `/tmp/helm-501`).
2. `helm signing setup`, `helm terminal-host install|status|uninstall`, build a podpis v `scripts/`.
3. Změny v Electronu (create přes host, `-a`, výjimky `startupPolicy`, restore a čekání na host, reap past, warm pool in-flight, nejasný create, attestace s `-n`) + testy.
4. `helm doctor` (+ `--probe`).
5. Proposals pro hlášku „host nedostupný“ → link na All decisions, čeká na výběr.
6. Ověření po grantu:
   - `helm doctor --probe`,
   - restart hostu (`kickstart -k`) se živou testovací session,
   - výměna binárky za nový build se stejným DR; session musí mít přístup i potom,
   - test parity procesu: signály, `ulimit -n` a `taskpolicy` shellu z hostu proti shellu z node-pty,
   - porovnání rychlosti buildu v obou typech sessions.
7. `npm run typecheck:all`, `npm test`, `npm run check:design`, app build; AGENTS.md doplnit.

## Hranice stejného uživatele (po bezpečnostní review)

Host ověřuje jen uid volajícího. Jakýkoli proces běžící jako Jakub si tedy může nechat spustit shell s FDA a Helm.app spouští JS z checkoutu, do kterého lze zapisovat. Tohle nic nerozšiřuje: takový proces už dnes může upravit `~/.zshrc` (načítá ho každý terminál s FDA) nebo `app/dist`, stejně jako u Terminal.app s FDA. Kontrola podpisu volajícího ani Electron fuses by hranici nepřidaly, dokud je helm CLI nepodepsaný node. Host přesto zahazuje `DYLD_*` z prostředí terminálů a v `launch` i `ELECTRON_RUN_AS_NODE` a `NODE_OPTIONS`, aby zděděná proměnná nevložila cizí kód do procesu s FDA.
