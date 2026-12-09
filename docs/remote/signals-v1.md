# Signals in Helm Remote (v1)

Status: merged to `main`, not deployed: it works only after the daemon, the Remote host and the
Helm app restart on the new build. The phone presentation is D28 A · stránka (Jakub
2026-11-27, design-system §9 ruling 126).

## What it does

Helm Remote (the phone PWA) gets a **Signals** destination next to Sessions and Usage. It shows
the same threads as desktop Signals / `helm signal ls`: agent asks, agent answers, GitHub,
Apple Mail (incl. Sentry) and Slack, in the same sections (Needs you, Managed, Snoozed, Done
today). A Topic question's ask (`agent:topic:…`) is not in the list: the daemon's projection drops
it before counting `omitted`, and the phone answers it in Topics. On the phone Jakub can:

- answer an agent ask with one of its quick answers or his own text,
- close a thread (an ask, an answer once read, or any Needs you row; desktop `d`),
- open a thread's page when it has one a phone can open (GitHub, Slack), an ask's links and the
  literal `http(s)://` URLs written in an agent thread's title or body (new-tab anchors showing
  exactly their `href`, found by `src/signals/text-links.ts`; no wire change).

Everything else stays on the desktop: mute/include, Slack replies, routing to agents (`p`/`n`),
snooze, filtered mail.

## Three seams

```
phone ──/v1/signals (Remote auth, grant read/answer)──▶ Remote host (com.helm.remote)
Remote host ──fixed loopback paths, Signals-only capability──▶ daemon /api/signals/remote/*
Helm on the Mac (Electron main) ──local control token──▶ daemon: claims replies saved from Remote,
                                      types them into the asking agent via the agent dock
```

### 1. Daemon → Remote: `/api/signals/remote/*`

- **Capability.** The daemon creates `~/.helm/remote-signals-token` (owner-private, no-follow,
  0600 in a 0700 dir, same file rules as `~/.helm/local-api-token`; `HELM_REMOTE_SIGNALS_AUTH_FILE`
  only for tests). It grants these routes and the Topics remote routes ([topics-v1.md](topics-v1.md)),
  nothing else. The full local control token is never
  given to Remote. Same-uid processes can read the file too (the same trust boundary as the local
  control token); it narrows the blast radius, it is not isolation.
- **Routes** (each requires `Authorization: Bearer <remote-signals token>`; the control token is
  NOT accepted here, so nothing but Remote uses them):
  - `GET /api/signals/remote` → `RemoteSignalList` (`src/remote/signals-protocol.ts`).
  - `GET /api/signals/remote/:id` → `{thread}` with the full body.
  - `POST /api/signals/remote/:id/reply {text, expectedActivityAt}` → saves Jakub's answer with
    `replyVia: 'remote'` and clears an earlier claim; 409 when the ask was renewed (CAS on
    `lastActivityAt`), 400 for an answer/non-ask or a done ask. Also 409 while Helm on the Mac
    holds a **fresh claim** on an earlier phone answer (`reply_claimed_at` younger than
    `SIGNALS_UNCONFIRMED_MS`, not yet delivered): a second device never replaces an answer that is
    being typed in. Once that claim is older (`unconfirmed`) a new answer replaces it. The desktop
    `r` reply is never refused by a claim.
  - `POST /api/signals/remote/:id/done {expectedActivityAt}` → done, `closedBy: 'jakub'` (the
    phone is Jakub), 409 on CAS mismatch.
  - `POST /api/signals/remote/:id/seen` → new → seen.
- **Projection** (`src/signals/remote-projection.ts`, pure): heads plus the ask fields the phone
  shows; drops `threadKey`, `askTerminal`, `fullRef`, `repo/number/branch`, `routedAgent` (except
  as `replyAgent` once replied) and Mail `message:` URLs. Source health never carries the daemon's
  own detail (free-form gh/osascript/Slack text that can name paths, accounts or mailboxes): each
  status maps to fixed words (`needs_permission` → "Needs permission on the Mac", `unavailable` →
  "<Source> is not available", `error` → "<Source> could not be read", `disabled` → "Off", `ok` →
  none). Not-done threads are capped at
  `SIGNALS_OPEN_MAX` with `omitted` counted; Done today rows (≤24 h, not `sender muted`) are
  capped at `SIGNALS_DONE_MAX` with no body. Every string is clipped to its schema bound so the
  projection never fails validation.

### 2. Remote host → phone: `/v1/signals*`

- `RemoteSignals` (`src/remote/signals.ts`) is the host's only daemon client: fixed paths from
  `DAEMON_SIGNALS_PATHS`, loopback base URL (`HELM_REMOTE_DAEMON_URL`, default
  `http://localhost:7474`, refused unless the host is `localhost`/`127.0.0.1`/`[::1]`), the
  capability read per request (re-read after a 401), an absolute deadline, actual-byte caps and
  strict re-validation before caching or serving. One list read is shared by every device for
  `SIGNALS_CACHE_MS`; writes invalidate it. No retries of writes.
- Routes negotiate `X-Helm-Signals: 1` (absent → 404 `unsupported`, the phone shows no Signals
  destination). Personal, not tied to a Pi session: authority is checked with scope `null`
  (like `/v1/catalog`). Read needs grant `read`; done and seen need `answer` (`canAnswer`);
  a reply needs `answer` AND `prompt` (`canReply`), because Helm types it into an agent's
  terminal, which is a prompt in effect. Writes carry `hostEpoch` (409 `stale_target` on mismatch)
  and re-authenticate after every await like the favorites/usage routes.
- Errors: daemon 409 → `409 {error:'stale'}`, 404 → `404 {error:'not_found'}`, daemon down or
  capability missing → `503 {error:'unavailable'}`, a write whose response never came →
  `504 {error:'unknown'}` (it may have applied; the phone says so and offers no blind retry).

### 3. Delivering a phone answer

A reply saved from the phone is typed into the asking agent by **Helm on the Mac**, never by
Remote (Remote gets no PTY/agent authority). Electron main's `SignalsRemoteReplies`
(`app/src/signals-remote-replies.ts`) looks for open asks with `replyVia: 'remote'`, no claim and
no `replied` route newer than the reply, then:

1. finds the asking agent's session in the agent dock (same rule as the desktop `r` path,
   `agentDelivery` / `askDeliveryTarget`, lifted into a main-importable module); a blocked or
   missing target leaves the reply pending and is retried on the next tick,
2. claims it: `POST /api/signals/:id/reply-claim {replyAt}` (control token; 409 when someone else
   claimed it, the reply changed or it was already delivered) — a claim is never re-taken, so a
   restart or an unconfirmed send never types it twice,
3. types `replyPrompt(...)` (same words as the desktop, so the ask resolver closes the ask when it
   lands) through the dock's `act`/`prompt` with `queue: true`,
4. on `sent` (typed in, or queued for a working agent: both count as replied) records
   `routed {how:'replied', replyAt}`. The receipt is **bound to the reply it typed**: the daemon
   refuses it (409, nothing recorded) unless `replyAt` is still the thread's reply, so a late or
   retried receipt for an earlier answer never marks a newer one as delivered. A receipt without
   `replyAt` (older Helm) still applies to whatever reply is there. On a refusal known not to have
   typed anything, Helm releases the claim (`POST /api/signals/:id/reply-claim/release {replyAt}`);
   anything else stays claimed.

`GET /api/signals` (control) carries `replyClaimedAt`, so Helm on the Mac can see a claim of its
own whose answer it never got.

What the phone shows (`replyState`, `REMOTE_REPLY_STATES`):

- `pending` — saved, not claimed yet: "Helm on your Mac types it into <ref>." With Helm closed on
  the Mac it stays pending; the agent can still read it with `helm signal show`.
- `sending` — claimed less than `SIGNALS_UNCONFIRMED_MS` (60 s) ago and not confirmed yet.
- `unconfirmed` — claimed longer ago than that and never confirmed (a lost response, an
  unconfirmed send). Never retried on its own: Jakub checks the agent on the Mac, or answers
  again, which replaces it.
- `replied` — typed into (or queued for) the asking agent; `replyAgent` names it.

## Daemon storage

Migration 47 adds `signal_threads.reply_via` (`helm` | `remote` | null) and
`reply_claimed_at`. `reply()` from the control-authenticated route writes `helm`, from the
Remote route `remote`; both clear the claim (the Remote route only once the claim is no longer
fresh, see above). Renewing an ask clears all three (as it already
clears the reply). Contract fields `replyVia?`, `replyClaimedAt?` (optional for older daemons).

## Phone UI (D28 A · stránka, §9 ruling 126)

Entry: **Signals** in the navigation drawer (Sessions, Signals, Usage) and a small count on the
navigation control while something needs Jakub.

- Below 800px the list fills the screen; a row opens a pushed page with the body, links, quick
  answers as 44px buttons that wrap their whole label, the Remote composer capsule for a free
  answer, and Done in the page header. Back (the header button, browser Back or Escape) returns
  to the same row; the page owns one history entry, and leaving Signals through the drawer
  consumes it.
- From 800px the list is a 320px column and the open thread sits beside it (`Choose a signal`
  while nothing is open); the header Back is hidden there.
- Stories: **Views / Helm Remote / Signals**; browser proof `app/browser-tests/remote-signals.spec.ts`.

## Not covered (v1)

- Snooze, mute/include, Slack reply, routing, filtered mail from the phone.
- Push notifications.
- Physical-phone certification: browser stories and tests only.
