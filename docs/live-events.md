# Live events

Agents (the dispatcher above all) must react the moment Jakub answers, not on the next poll. The daemon
keeps one ordered, persisted feed of what agents wait for in Topics and Signals and pushes it over
Server-Sent Events; `helm events wait` blocks on that stream and exits on the first matching event, so a
background command ends (and wakes the agent that started it) at once.

## Events

Table `live_events` (migration 50, global like Signals and Topics). Each event:

| field | |
| --- | --- |
| `id` | monotonic, persisted: the resume cursor (`since`) |
| `at` | ISO time |
| `kind` | see below |
| `topic` | topic slug (a `signal.*` event: the ask's `--topic`), or null |
| `question` | Topic question id, or null |
| `signal` | Signals thread id, or null |
| `author` | `Jakub` (only Helm's UI with the control token, the phone), an agent's name, `agent`, a source (`mail`, `slack`, `github`: never a sender's display name, which stays in `detail.from`) |
| `text` | what happened: the answer, the decision, the Signal's title (untrusted plain text) |
| `terminal` | the Okena terminal the question/ask is bound to, or null |
| `detail` | a few flat extra fields per kind |

Kinds:

- `topic.created`, `topic.question`, `topic.answer`, `topic.drop`, `topic.decision`, `topic.note` (`log`),
  `topic.next`, `topic.state` (state/title/area/waiting-on/turn lines), `topic.status` (the topic was
  closed, paused, resumed or reopened: `text` = `Topic closed` / `Topic paused` / `Topic resumed` /
  `Topic reopened`, `detail` = `{from, to}` with `active`/`paused`/`done`; written by `helm topic set
  --status` and by Helm's Close / Pause / Reopen, author `Jakub`; a snooze (`helm topic snooze`, Helm's
  Pause menu) adds `until`, the ISO time it comes back, and its text is `Topic snoozed until Sat 13 Dec`;
  the return is author `helm`, text `Back from snooze…`, `detail` `{from: paused, to: active, reason:
  snooze | question, until}`), `topic.decision` (`text` = what holds; `question` = the topic question it
  settles or null; `detail` = `{decidedAt, source, questionText, decidedBy}`: what was decided, in words,
  and who decided when not the author, each null when not said), `topic.link` (link/unlink; also a
  visual attached, hidden, shown or removed: `detail` `{visual, kind: image | page, question, hidden?,
  removed?}`, docs/plans/topics/visuals.md),
  `topic.delivery` (how an answer reached the asking agent's terminal).
- `signal.new`: a thread that needs Jakub (state `new`, owner `jakub`): created, new activity, a snooze
  ending. `signal.reply`: Jakub's reply to an agent ask (`terminal` = the ask's `--terminal`).
  `signal.done`: an agent ask closed. A Topic question's bridged ask emits no `signal.*` events: its
  `topic.question`/`topic.answer`/`topic.drop` already say it once.

Stores append inside their own write transaction (`LiveEventStore.append`), so an event exists exactly when
its change committed. Retention: the newest 10,000.

## `GET /api/events` (SSE)

Why SSE, not WebSocket: the feed is one way, plain HTTP through the same Hono app (no upgrade handler, no
extra dependency), `Last-Event-ID` gives resume for free, and `curl -N` can read it.

Query: `since` (event id; absent = from now), `kinds` (comma list; a family `topic` or `topic.*` matches all
of it), `notBy` (comma list of writer names; accents/case ignored, a name matches itself and itself followed
by more words: `dispatcher` matches `dispatcher (vault session)`), `topic`, `question`, `signal`, `terminal`.
A `Last-Event-ID` header wins over a smaller `since`. A bad filter is a 400.

Messages: `ready` first (`{since, latest, oldest}`), then `live` per matching event (SSE `id` = event id),
`gap` when `since` is older than the oldest kept event or newer than the newest (a reset database: the stream
starts from now), `ping` at least every 15 s without other output, also while only filtered-out events arrive,
with `{cursor}` (the newest id the stream has read, so a waiting client moves past what it skipped). The stream wakes when a write commits (an in-process notifier per SQLite connection) and
reads the new rows itself; nothing polls the table. Open like the other local reads (`GET /api/topics`).

## `helm events`

```
helm events wait [--since ID] [--cursor-file F] [--kinds K,K] [--not-by NAME] [--topic SLUG]
                 [--question N] [--signal N] [--terminal ID] [--timeout SEC] [--json]
helm events tail [same filters] [--json]
```

`wait` prints the first matching event, then `since: N`, writes `N` to `--cursor-file` and exits 0
(`--json`: one line `{"event": …, "since": N}`). `--timeout` exits 3 and saves the cursor past the
events the filter skipped. A dropped connection or a daemon restart reconnects silently from the last
event seen; no heartbeat for 45 s counts as dropped. An older daemon without the route fails with exit 1.

The dispatcher's loop (run it as a background command; it ends the moment something happens):

```
helm events wait --kinds topic.answer,topic.drop,topic.decision,topic.note,topic.next,signal.reply,signal.new \
  --not-by dispatcher --cursor-file ~/.helm/dispatcher-events.cursor
```

Then act on the event, and start the same command again: the cursor file makes sure nothing that happened
in between is lost.

## Answers typed into the asking agent's terminal

`helm topic ask SLUG "…" --deliver` (this terminal, `$OKENA_TERMINAL_ID`) or `--terminal ID` (must be open in
Okena now) binds the question to an Okena terminal; `--deliver` also records the asking Claude session
(`$CLAUDE_CODE_SESSION_ID`), and the answer is typed only while that session still runs there, never into
another agent that took the pane over (`failed`: "Another Claude session runs in that terminal now"). When someone other than the asker answers or drops it
(Jakub in Helm, on the phone or in Signals, or another agent), TopicStore marks the question's delivery
`pending` in the same write, and `TopicAnswerDelivery` (daemon) sends it through Okena's prompt API
(`POST /v1/claude/terminals/{id}/prompt`, the path the agent dock's Reply and `okena claude prompt` use),
trying every Okena profile (a terminal lives in one). The question and any non-Jakub answer are fenced in
`<external>`, and so is a non-Jakub writer's name; Jakub's answer is his words, verbatim.

Outcomes (`TopicQuestion.delivery`, plus a `topic.delivery` event and a history line): `delivered`,
`queued` (Okena holds it until the agent's turn ends), `failed` (409 or another refusal such as a stale
token or Okena starting, after the retries, about 33 minutes; 404 in every profile: the terminal is gone), `unconfirmed` (a transport error after the request may have
landed, or Helm restarted while sending: never sent twice). Okena answers 409 "No Claude session detected"
for a pane whose Claude Code it does not recognise (a native install without Okena's hooks): the answer
then still lands in the topic, the event fires, and the delivery fails visibly.

**An agent that moved.** Agents are restarted in a new Okena terminal with `claude --resume <session>`, which
keeps the Claude session id. For a question asked with `--deliver` (it remembers the session), every try first
looks up where that session runs now: Okena's `GET /v1/claude/sessions/{id}` in each profile (as `okena claude
find`), then Claude Code's own session registry (`~/.claude/sessions/<pid>.json` matched to the pane by the
process's `OKENA_TERMINAL_ID`, `src/topics/claude-session.ts`), which also sees panes Okena's hooks never
reached. Found elsewhere, the answer is typed there, the outcome detail says `the asking agent moved to terminal
T2 (was T1)`, the `topic.delivery` event names the new terminal with `detail.movedFrom`, and the store moves the
question's binding, and that of every other open question of the same session in the old terminal, to it.
Found nowhere while the old terminal is gone: retried (it may be resuming right now), then `failed` with
"Okena has no open terminal … and the asking agent's Claude session … runs in no other terminal". When the
registry shows another session in the old terminal, nothing is typed there.

**A busy agent Okena cannot queue for.** A pane Okena has no hooks for (restarted by hand with `claude --resume`,
not `okena claude start`) answers 409 "Claude is busy and Okena's hooks are not attached" while the agent works.
Okena types the prompt itself once it sees the pane idle, so Helm asks again every minute without using up a try
(`delivery.detail`: "Waiting for the agent to finish its work…"), for up to 12 hours after the answer, then
`failed`. Helm never types into a busy pane itself (`okena send` + Enter): with no hooks nobody knows whether a
permission dialog is open, and Enter would answer it.

**Undelivered answers in Signals.** A final `failed` or `unconfirmed` outcome also files one Signals row (kind
`answer`, from `helm`, key `delivery:<slug>:q<id>`, on the topic): `Answer not delivered: Q205 …` with why, the
terminal and the answer, in Needs you, so Jakub can tell the agent himself.

Jakub often answers the agent directly in that terminal instead. `TopicTerminalAnswers`
(`src/topics/terminal-answers.ts`) reads the Claude Code session running in each bound terminal (matched by
pid, start time and `OKENA_TERMINAL_ID`, `src/topics/claude-session.ts`) every 15 s, and closes each open
question with the first of Jakub's prompts written after it was asked: answered as `Jakub` with his prompt
plus "(Answered directly in the agent's terminal.)", at the prompt's time, a normal `topic.answer` event
(`detail.via: "terminal"`, `deliver: false`), the Signals ask closed by Jakub with the note "answered in the terminal", and
nothing typed back (the agent already has it). Which prompts are Jakub's is `src/topics/terminal-prompts.ts`:
Claude Code records relays and Okena deliveries exactly like typing, so a prompt counts unless it is
recognisably someone else's: Claude's own tags and notifications, slash commands, interrupts, anything with
an `<external>` fence or Helm's delivery headers, and the dispatcher's relays (its fixed openings such as
"Přečti si a proveď brief", "Jakub rozhodl", "Doplnění od Jakuba", "Dispečer:", a path into its
`~/.claude/jobs/` folder, or a first line naming the dispatcher or Jakub in the third person). A paste counts
(his dictations arrive as pastes, stored without the paste markers), and so does a screenshot alone. A prompt
queued while the agent worked is timed by when it was sent (`sentAtMs`). Only a transcript
read back to before the question counts (from its first record, or for a window that starts mid-file from
the latest of its first conversation records) (a new agent or `/clear` in the pane never answers an older
question), and a question asked with `--deliver` only by its own session.

It closes the question only when that is certain (`answersCertainly`): the question is the terminal's only
open one asked before the prompt, it was asked in the agent's latest exchange (no other prompt reached the
agent between the question and Jakub's), the agent's last message before his prompt asked exactly one thing
(one line ending in "?", outside code), and Jakub does not ask back ("?", "nechápu", "jak to myslíš"). He
often answers one of several numbered points or asks back, so anything else leaves the question open and adds
one history note by `helm` ("Jakub replied in the agent's terminal; the question stays open: check whether that
answered it (question #N: …)") with a `topic.note` live event (`detail.question`, `detail.via: "terminal"`),
once per question (dedupe key `terminal-reply:q<id>`). Two false closes on 2026-12-16 led to this: "3 nechápu…"
after a message with points 2 and 3 closed both questions, and a reply about a design pick closed the second
question of the same message.

Opt-in on purpose: an agent that waits with `helm events wait` would otherwise get the answer twice.
Signals asks keep their own binding (`helm signal add --terminal`, delivered by Helm desktop).

`helm signal add --terminal ID` and `helm topic ask --terminal ID` refuse a terminal Okena does not list
right now; that is usually a terminal whose worktree was removed meanwhile (seen 2026-12-08: the JVS
worktree's `before_worktree_remove` hook ran three minutes before the dispatcher filed the ask).
