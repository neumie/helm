# Topics in Helm Remote (v1)

Status: on `feat/topics`, not deployed: it works only after the daemon and the Remote host restart
on the new build. Built exactly like [Signals in Helm Remote](signals-v1.md): the same capability,
the same daemon client rules, the same host route rules.

## What it does

Helm Remote (the phone PWA) gets a **Topics** destination. It shows the same not-done topics as
the desktop Topics column / `helm topic ls`, Jakub's move first, each with whose move it is, the
next step and its counts (questions for Jakub, worktrees, agents working, open pull requests,
tasks). A topic's page shows its state, open questions (for Jakub and for others), decisions,
history, worktrees, pull requests and tasks.

The one write: Jakub **answers an open question for him**. The answer is recorded as Jakub's (the
phone is Jakub) and closes the question's Signals ask as his, exactly as answering in Helm on the
Mac does.

Everything else stays on the desktop or the CLI: creating and editing topics, asking, dropping,
deciding, links, logging, turn overrides, answering a question for others.

## Three seams

```
phone ──/v1/topics (Remote auth, grant read/answer)──▶ Remote host (com.helm.remote)
Remote host ──fixed loopback paths, Remote capability──▶ daemon /api/topics/remote/*
```

There is no third seam: an answer needs no delivery into an agent's terminal. Agents read it from
the topic (`helm topic show`) and the closed Signals ask.

### 1. Daemon → Remote: `/api/topics/remote/*`

- **Capability.** The same `~/.helm/remote-signals-token` as Remote Signals
  (`src/auth/remote-signals-capability.ts`; the file keeps its original name). It grants the
  Signals and Topics remote routes and nothing else; the full local control token is never given
  to Remote. Wired in `src/index.ts` as `topics.remoteAuthorized`.
- **Routes** (`src/server/routes/topics.ts`, mounted before `/:ref`; each requires
  `Authorization: Bearer <remote token>`; the control token is NOT accepted here, and the ordinary
  topic routes never treat the Remote token as Jakub). No capability loaded → 503
  `Remote Topics is not configured`; missing or wrong → 401.
  - `GET /api/topics/remote` → `RemoteTopicList` (`src/remote/topics-protocol.ts`).
  - `GET /api/topics/remote/:slug` → `RemoteTopicDetail`. The exact slug only (never a numeric id);
    unknown → 404.
  - `POST /api/topics/remote/:slug/questions/:id/answer {text}` (strict, body ≤
    `TOPICS_REQUEST_BYTES`) → `{topic}`. The question must belong to the topic (else 404), be for
    Jakub and open (else 409: answered, dropped or for others). Recorded with writer `Jakub`,
    closes the Signals ask with `closedBy: 'jakub'`, refreshes the vault mirror.
  - `POST /api/topics/remote/:slug/status {status, from}` (strict; protocol 71) → `{topic}`: Close /
    Pause / Resume / Reopen from the phone, written as `Jakub` (history line + `topic.status` live
    event). `from` is the status the phone showed: the store refuses with 409 when the topic is in
    another status now (`expectStatus`, the same compare-and-set Helm's desktop sends). Reopening is
    refused (409) past the open-topic limit. A close of a topic with open questions must carry `dropOpen`
    (protocol 78: the ids of the open questions the phone shows, at most 100); they are dropped with the
    close (`topic closed`, their Signals asks closed by Jakub). Any other open question, or no `dropOpen`,
    is refused with 409 (`stale` on the phone).
  - `POST /api/topics/remote/:slug/write {text, as}` (strict; protocol 75; §9 ruling 143) → `{topic}`:
    Jakub's own field on the topic page. `as: 'note'` records a history note (live event `topic.note`),
    `as: 'decision'` a decision (`topic.decision`), both with writer `Jakub`. Text the store would cut
    with "…" is refused (400), never cut: over 1000 characters, over 20 lines for a note or 12 for a
    decision (`src/topics/write-rules.ts`, the store's line count).
  - `GET /api/topics/remote/:slug/visuals/:id/image` → the bytes of one shown image visual of that
    topic (docs/plans/topics/visuals.md §7): PNG, JPEG or WebP with its stored type, `no-store`;
    404 unless the visual is an image of this topic and not hidden. Never a path.
  - The slug `remote` is reserved: creating a topic with it is refused (400).
- **Projection** (`src/topics/remote-projection.ts`, pure): not-done topics in `topics`, Jakub's move
  first then newest update, capped at `TOPICS_LIST_MAX` with `omitted` counted; closed topics (protocol
  71, optional on the wire) in `closed`, newest first, at most `TOPICS_CLOSED_MAX` within what is left of
  the list byte budget, with `closedCount` = all of them. A detail is served for a closed topic too. Counts follow the
  desktop tiles (`tileCounts`): questions = open questions for Jakub + open Signals asks of the
  topic, open pull requests = not merged and not closed, plus `working` = worktrees with an agent
  working. Detail: open questions only, oldest first (over the cap, Jakub's are kept first);
  decisions and history newest first, capped; worktrees with `attention` when their Okena column
  means Jakub's move (`columnTurn`). A worktree whose agent waits for Jakub (attention, nobody working)
  also carries `message` (optional, 2026-12-11): its agent's last message from its Okena terminal as
  bounded Markdown `{text, clipped}` (the end of the message, at most `TOPICS_AGENT_MESSAGE_MAX`;
  `null` when the daemon could not read it), at most `TOPICS_AGENT_MESSAGES_MAX` per page; the detail
  then also carries `okenaUrl` (the daemon's `topics.okenaWebUrl`, only when it is a credential-free
  http(s) URL), which the page links as Open Okena. Never the Okena profile or terminal id. An older
  strict host or browser rejects these fields: deploy the daemon and the host together and reload the
  phone. Pull requests only with a plain
  `https://github.com/<owner>/<repo>/pull/<n>` URL; tasks as title + status only. References
  (D33, protocol 70): each open question's `links` (`helm topic ask --link`) and the topic's
  `references` (its `url` links only; still sent, but since Jakub 2026-12-17 the browser no longer
  renders them, design §9 ruling 132), each `{url, label}`
  and only when the URL passes `signalAskLinkUrl` unchanged (credential-free absolute http(s), the
  shown host is the real one). Never served: doc paths, meetings (titles or share links), branch globs, task
  ids/URLs, Signals ids, Okena ids, resolved questions and their answers. Every string is clipped
  to its schema bound (a URL is never clipped: one over `TOPICS_URL_MAX` is left out); a list row
  that would not fit `TOPICS_LIST_BYTES` is left out and counted, a detail over
  `TOPICS_DETAIL_BYTES` drops the topic's references first (not shown any more), then its oldest
  history, then its oldest decisions, then its oldest visuals, then question links (newest question
  first), then questions.
- **Visuals** (optional on the wire, docs/plans/topics/visuals.md §7): `visuals` on the detail, sent only when
  there is one, shown (not hidden) visuals only, newest first, at most `TOPICS_VISUALS_MAX` (24). Each is
  `{id, kind, label, question?}` plus, for an image, `{width, height, bytes, sha256}` (never a URL or a
  path: the phone fetches the bytes through the host) and, for a live page, `url` only when it is a plain
  reference (`signalAskLinkUrl` unchanged, at most `TOPICS_URL_MAX`) whose host is not the Mac's loopback
  (`isLoopbackHost`: `localhost` on the phone is the phone). A page with no `url` is shown as "Live page on
  the Mac". `question` names the open question it belongs to. Over `TOPICS_DETAIL_BYTES` the oldest
  visuals go after the topic's references and the oldest history and decisions, before question links.
- **Rollout.** `links`, `references` and `visuals` are optional on the wire, so a new host reads an older
  daemon. An older host's strict schema rejects a newer daemon's detail that carries them: deploy
  the daemon and the Remote host together, then refresh the browser.

### 2. Remote host → phone: `/v1/topics*`

- `RemoteTopics` (`src/remote/topics.ts`) is the host's daemon client for Topics and shares
  `RemoteSignals`' transport (`src/remote/signals.ts`): fixed paths from `DAEMON_TOPICS_PATHS`, the
  loopback base URL (`HELM_REMOTE_DAEMON_URL`, same rules), the capability read per request
  (re-read once after a 401), an absolute deadline (`TOPICS_REQUEST_TIMEOUT_MS`), actual-byte caps
  (`TOPICS_LIST_BYTES`, `TOPICS_DETAIL_BYTES`) and strict re-validation before caching or serving.
  One list read is shared by every device for `TOPICS_CACHE_MS`; a failed read serves the last
  good list for at most `TOPICS_STALE_MS`; an answer invalidates it. Writes are never retried.
- Routes negotiate `X-Helm-Topics: 1` (absent → 404 `unsupported`). Personal, not tied to a Pi
  session: authority is checked with scope `null`. Reading needs grant `read`; answering needs
  `answer` (`canAnswer` on both responses). The answer carries `hostEpoch` (409 `stale_target`
  on mismatch) and re-authenticates after every await, like the Signals writes.
  - `GET /v1/topics` → `RemoteTopicsResponse`.
  - `GET /v1/topics/:slug` → `RemoteTopicResponse`.
  - `POST /v1/topics/:slug/questions/:id/answer {text, hostEpoch}` → `RemoteTopicResponse`.
  - `POST /v1/topics/:slug/status {status, from, hostEpoch, dropOpen?}` → `RemoteTopicResponse` (grant
    `answer`, same guards and error mapping as the answer; `stale` = the topic moved meanwhile).
  - `POST /v1/topics/:slug/write {text, as, hostEpoch}` → `RemoteTopicResponse` (grant `answer`, same
    guards and error mapping; the line and character rules are checked before the daemon).
  - `GET /v1/topics/:slug/visuals/:id/image` → an image visual's bytes (grant `read`, re-authenticated
    after the daemon read). `RemoteTopics.visualImage` reads at most `TOPICS_IMAGE_BYTES` (10 MB) within
    `TOPICS_IMAGE_TIMEOUT_MS`, at most `TOPICS_IMAGE_CONCURRENCY` (3) bodies at once (more wait, a bounded
    queue, then `unavailable`). The host checks the bytes again (`sniffRemoteTopicImage`: PNG/JPEG/WebP magic
    and header, at most `TOPICS_IMAGE_PIXELS` = 40 MP for the phone's decoder; the daemon's declared type
    must agree) and serves the type the bytes say, `no-store`, `nosniff`, `Content-Security-Policy:
    default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`. A failed check is 503
    `unavailable`, a missing image 404; bytes are never logged. Reads are never `unknown`.
- Errors: daemon 409 → `409 {error:'stale'}` (the question is no longer open for Jakub), 404 →
  `404 {error:'not_found'}`, daemon down or capability missing → `503 {error:'unavailable'}`, an
  answer whose response never came or could not be read → `504 {error:'unknown'}` (it may have
  applied; the phone re-reads and never retries on its own).

## Phone UI

Design: design-system §3.31 (Helm Remote) and §9 ruling 127 (D29 phone B). Code: `app/src/renderer/remote/RemoteTopics.tsx` (view), `RemoteTopicVisuals.tsx` (visuals and the viewer), `topics-controller.ts` (reads, answers, image URLs), `transport.ts` (`topics`, `topic`, `answerTopic`, `topicVisualImage`, the `X-Helm-Topics` negotiation and byte caps).

- **Destination.** Topics is the first drawer item and the screen Remote opens on (Jakub 2026-12-09; Signals second, then Sessions and Usage), shown only while the host negotiates Topics (an older host, a 404 or a device without a read grant has none). It adds no navigation count: questions for Jakub already show in Signals.
- **Reads.** `RemoteTopicsController` reads the list once to learn whether the host has Topics, then every 5 s only while the destination is shown and the page is visible. Reads never overlap and are fenced by a generation. An open topic's page is read when it opens and again when the list's `updatedAt` or `observedAt` moves. 401/403 end access; a failed read keeps the last list with a stale note.
- **Tiles.** One filled tile per topic, grouped by area (Other last): title, whose move, next step, counts, age. A topic waiting on others (turn `others`) closes its own area under a dim `Waiting on others` label (design §3.31, §9 ruling 142) and says on whom on its tile; the wire is unchanged (the browser reads `turn` and `turnText`).
- **Topic page.** A pushed page with Back that owns one history entry (browser Back and Escape close it and return focus to the tile); from 800px the tiles stay as a 320px column beside it. Overview: state, Next / Waiting on, For you (with Answer, each question's references under it as new-tab links), Waiting on others, Live (pull requests; a worktree whose agent waits for Jakub shows that agent's last message as Markdown and Open Okena, or `The agent is waiting for you: open its terminal.`), Decisions. No References section: the topic's own links are not shown (Jakub 2026-12-17, design §9 ruling 132). Decisions start folded behind a 44px `› Decisions N` row like History's; a topic Jakub unfolds stays unfolded while the app is open (memory only, never stored; design §9 ruling 136). Topic text (state, Next, questions, answers, decisions, history) is Markdown through the shared safe renderer: no raw HTML or images, links only credential-free http(s) and plain `mailto:`, opened as new-tab anchors with `noopener noreferrer`; a long state folds to eight lines with Show all (design §3.31 Text, §9 ruling 129). The wire is unchanged: the host still sends the text as written (line breaks kept), the browser renders it. History: hidden on load behind one quiet 44px `› History N` row closing the page (design §3.31, §9 ruling 141), then the desktop's filters, grouped by day.
- **Status.** Close topic / Pause / Resume / Reopen under the whose-move line (design §3.31 Status actions, §9 ruling 134; closing with open questions asks first, §9 ruling 146): one change per topic at a time, sent with the status on screen; a refusal says `Not changed …`, an unreadable response `Not confirmed …` (never sent again; OK clears it and re-reads). Closed topics fold under `N closed` after the areas (§9 ruling 135). Read-only devices get no actions.
- **What should happen** (design §3.31, §9 ruling 143). Under Next / Waiting on, Jakub's own field: Send records his note, Save as decision his decision. One write per topic at a time, admitted synchronously; text the daemon would cut is refused with the reason before sending; the draft stays in the controller per topic until the text that went is recorded (an edit made while sending stays). A not-confirmed write shows `Not confirmed …` and is never sent again by itself; `Checked` clears it and re-reads the topic. Read-only devices get no field.
- **Visuals** (design §3.31, §9 ruling 147: the phone's two-column grid, Jakub 2026-12-17). The topic's own visuals in a `Visuals` section after For you: images as thumbnails in a two-column grid, live pages as 44px link rows (new tab, `noopener noreferrer`; a page with no `url` is a dim `Live page on the Mac`). A question's visuals sit under its text as small thumbnails and link rows; one tied to a question the page does not show belongs to the topic. A tap opens a native modal `<dialog>` full screen (swipe or arrows step, wrapping; Escape or Close leaves and focus returns to the thumbnail; no history entry). An `<img>` cannot send the negotiated header or the development bearer, so `transport.topicVisualImage` fetches the bytes (`X-Helm-Topics`, actual-byte cap, the type the bytes say, the length the page said and, where the browser can hash (a secure context), its sha256), and `RemoteTopicsController` keeps them as `blob:` URLs in memory for the open topic only, keyed slug + id + sha256: at most three reads at once, a failure waits for an explicit Retry, every URL is revoked when its image leaves the page, the topic closes, access ends or the controller disconnects. Never Cache Storage, the service worker or storage.
- **Answers.** Admitted synchronously, one per question; empty or over `TOPIC_LIMITS.answer` is refused before sending. Stale refusals re-read the page. An unknown outcome shows `Not confirmed` and is never sent again by itself; once Jakub has checked, `Answer again` clears it and re-reads the topic. Read-only devices get no Answer.
- **Proof.** `tests/remote-topics-controller.test.ts`, `tests/remote-topics.test.ts` (host image route), `tests/topics-remote-projection.test.ts`, `app/browser-tests/remote-topics.spec.ts` over the fixture host `topics-fixture.ts` (its `visuals` option draws stand-in screenshots on a canvas), stories **Views / Helm Remote / Topics** (Visuals, VisualsFailed). Fixture proof, not a physical phone.

## Not covered (v1)

- Every topic write except answering a question for Jakub.
- Done topics (the list serves not-done ones only).
- Opening docs, meetings, branches or tasks from the phone; only pull request URLs are served.
- Live pages inline on the phone (they are links only), hidden visuals, attaching or hiding visuals from the phone.
- Push notifications.
- Physical-phone certification: browser stories and tests only.
