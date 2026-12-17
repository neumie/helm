# Topic visuals: images and live pages on a topic

Jakub, 2026-12-17: „jak máme v helmu topics, tak když na ně kliknu tak tam mam popisek jasný, ale nemam tam vizuály, na který se často koukám. šlo by tam zapracovat, že agenti tam můžou dávat obrázky a nebo přímo i interaktivní stránky? chci abych tam viděl nějaký UI co dělá, nebo abych si tam mohl proklikat třeba storybook a tak.“

Agents (the dispatcher above all) attach **visuals** to a topic, or to one of its questions:

- **image**: a PNG, JPEG or WebP screenshot. The CLI reads the local file and uploads its bytes; Helm keeps its own copy, so a cleaned scratchpad does not lose it.
- **page**: a live web page (a Storybook story, a local dev server, a tailnet address) embedded in the desktop topic page, where it can be clicked through.

Each visual has an optional one-line label, an optional question (Q197: shown with that question), and an optional key (a later visual with the same key replaces the older one, which is hidden, not lost).

This document is the implementation spec. The look is decision D47 (Proposals / D47 Topic visuals); see `docs/plans/design-system/spec.md`.

## 1. Data (daemon, global like every topic)

Migration 55 (`src/db/schema.ts`), a new table, `CREATE TABLE IF NOT EXISTS` only (re-run safe):

```sql
CREATE TABLE IF NOT EXISTS topic_visuals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  question_id INTEGER,                       -- topic_questions.id; NULL = the whole topic
  kind TEXT NOT NULL CHECK (kind IN ('image','page')),
  label TEXT NOT NULL DEFAULT '',
  url TEXT,                                  -- page only
  image_type TEXT,                           -- image only: png | jpeg | webp (sniffed, never declared)
  image_width INTEGER, image_height INTEGER, image_bytes INTEGER,
  image_sha256 TEXT,                         -- image only: content address of the stored file
  key TEXT NOT NULL DEFAULT '',
  hidden_at TEXT,                            -- hidden (by hand, or replaced)
  replaced_by INTEGER,                       -- the visual that replaced it (same key)
  added_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_topic_visuals_topic ON topic_visuals(topic_id, created_at);
CREATE INDEX IF NOT EXISTS idx_topic_visuals_sha ON topic_visuals(image_sha256);
```

Contract (`src/topics/contract.ts`, copied to `app/src/shared-helm.ts`, parity in `tests/contracts/maintenance.ts`):

```ts
export const TOPIC_VISUAL_KINDS = ['image', 'page'] as const
export type TopicVisualKind = (typeof TOPIC_VISUAL_KINDS)[number]
export const TOPIC_IMAGE_TYPES = ['png', 'jpeg', 'webp'] as const
export type TopicImageType = (typeof TOPIC_IMAGE_TYPES)[number]

export interface TopicVisualImage {
  type: TopicImageType
  width: number
  height: number
  bytes: number
  sha256: string
}

export interface TopicVisual {
  id: number
  topicId: number
  /** The question it belongs to (shown with it); null = the whole topic. */
  questionId: number | null
  kind: TopicVisualKind
  /** One line; '' = none (the UI then shows the page's host or "Image"). */
  label: string
  /** Page only: the credential-free http(s) URL. */
  url: string | null
  /** Image only. */
  image: TopicVisualImage | null
  /** '' = none. A later visual with the same key replaces this one. */
  key: string
  /** When it was hidden (by hand or replaced); null = shown. */
  hiddenAt: string | null
  replacedBy: number | null
  /** Page only: whether the URL is on the embed allowlist now (config can change after attaching). */
  embeddable: boolean
  by: string
  createdAt: string
}

// TopicDetail gains:  visuals: TopicVisual[]   (newest first; every shown one + the newest TOPIC_LIMITS.hiddenVisualsShown hidden)
```

Limits (`TOPIC_LIMITS`): `visualLabel: 200`, `visualKey: 64` (`/^[a-z0-9][a-z0-9._-]{0,63}$/i`, stored lowercase), `visuals: 40` shown (not hidden) per topic (a 41st is refused 429: hide or replace one), `visualsKept: 120` rows per topic (the oldest hidden rows beyond it are deleted with their files), `hiddenVisualsShown: 30`, `imageBytes: 10 * 1024 * 1024`, `imagePixels: 40_000_000`, `questionVisuals: 8` shown per question.

History and live events: no new kinds (an older Remote host's strict schemas know only the existing ones). Attach, hide, show and remove write history kind `link` (`Image: <label>`, `Live page: <label or url>`, `Hid image: …`, `Showed image: …`, `Removed image: …`; ` (Q197)` when tied to a question; ` replaces #12` when a key replaced one) and emit `topic.link` with `detail { visual: id, kind, question: id|null, hidden?: bool, removed?: true }`. Every write `touch`es the topic (the desktop page re-reads on `updatedAt`).

## 2. Image files

`src/topics/visual-files.ts`, `TopicVisualFiles(root)`. Root `<daemon root>/topic-visuals/` (next to `helm.db`, injected from `src/index.ts`; root-anchored `/topic-visuals/` in `.gitignore`).

- `admit(bytes)`: magic bytes decide the type (PNG, JPEG, WebP only; never SVG/GIF/HEIC; never the caller's name or declared type), `readImageHeader` (`src/document-review/image-header.ts`) gives width/height, refuse above `imagePixels` or `imageBytes`, sha256.
- Content-addressed `<sha256>.<png|jpg|webp>`, directory 0700, file 0600, written to an `O_EXCL|O_NOFOLLOW` temp then renamed; an existing identical file is reused.
- `read(sha256, type)`: bounded no-follow descriptor read of a regular single-link file, size checked.
- `remove(sha256, type)` only when no row references the sha any more (after the DB commit, best effort). `sweep(inUse)` at startup removes unreferenced files.

The daemon never reads a path a caller names (that would serve any readable file back over loopback): the CLI reads the file and uploads its bytes.

## 3. Embed allowlist

`src/topics/embed-policy.ts` (pure, import-free; used by the daemon, Electron main and the renderer):

- Built-in hosts: `localhost`, `127.0.0.1`, `[::1]`, `*.ts.net`.
- Settings → Topics → **Embed hosts** (`topics.embedHosts`, textarea, one per line): `host`, `*.domain` (any subdomain, never the bare suffix).
- `embeddablePageUrl(url, extraHosts)`: credential-free absolute http(s) (same rules as `signalAskLinkUrl`: no backslash, controls, bidi, whitespace; the parsed host must equal the authority written), host on the list; returns the normalized URL or null.
- `isLoopbackHost(host)`.

The daemon refuses to attach a page that is not embeddable now (400 that says so and points at `--link`). A detail read marks each page's `embeddable` against the current config.

## 4. Daemon routes (`src/server/routes/topics.ts`)

| Route | |
|---|---|
| `GET /api/topics/embed-policy` | `{ hosts: string[] }` (built-in + config). Registered before `/:ref`; `embed-policy` is a reserved slug. |
| `POST /api/topics/:ref/visuals` | own `bodyLimit` (~14.5 MB). `{kind:'image', dataBase64, name?, label?, question?, key?, by?}` or `{kind:'page', url, label?, question?, key?, by?}`. Strict base64 check before decoding. 201 `TopicVisual`. |
| `GET /api/topics/:ref/visuals` | every visual, hidden included. |
| `GET /api/topics/:ref/visuals/:id/image` | the bytes: `Content-Type` from the stored type, `nosniff`, `Content-Disposition: inline`, `CSP default-src 'none'; sandbox`, `Cache-Control: private, max-age=86400` (content-addressed). 404 when the visual is not this topic's image. |
| `POST /api/topics/:ref/visuals/:id/hidden` | `{hidden: boolean, by?}`. Helm (control token) writes as Jakub. |
| `DELETE /api/topics/:ref/visuals/:id?by=` | removes the row; the file goes when nothing else uses it. |
| `GET /api/topics/remote/:slug/visuals/:id/image` | Remote capability only (§7). |

Writer identity as every topic write (`writer()`): control token = Jakub; agents name themselves.

## 5. CLI (`src/cli/topic.ts`)

```
helm topic attach SLUG FILE|URL [--label T] [--question Q197] [--key K]
helm topic visuals SLUG [--all] [--json]          list (hidden ones with --all)
helm topic hide SLUG ID [--show]                  hide (or show again)
helm topic detach SLUG ID                         remove
helm topic ask SLUG TEXT … [--image FILE [--image-label T]]… [--embed URL [--embed-label T]]…
```

A URL argument (`http://` or `https://`) is a page; anything else is a local file. The CLI `stat`s the file first (regular file, at most `imageBytes`) and sends base64. `ask --image/--embed` asks first, then attaches each visual to the new question; if an attach fails the question stays and the CLI says which visual failed and the command to retry. `helm topic show` lists visuals (VISUALS section, and under each question).

## 6. Desktop

Main (`app/src/topics-main.ts` + `app/src/topic-embed.ts`):

- `topics:visual-image(slug, id)`: binary GET from the daemon, 10 s, at most `imageBytes`, magic bytes must match the declared type; returns `{type, bytes: Uint8Array}`. The renderer shows it through a `blob:` URL (CSP `img-src 'self' data: blob:`).
- `topics:visual-hidden(slug, id, hidden)`: a write as Jakub (refused in read-only side-by-side).
- Live pages are an Electron `<webview>` in the topic page (`webviewTag: true` on the main window only), partition `topic-embed` (in-memory, never `persist:`). Main enforces, in `will-attach-webview`: the partition is exactly `topic-embed`, no preload, `nodeIntegration: false`, `sandbox: true`, `contextIsolation: true`, `webviewTag: false`, and the `src` is a page URL main itself received in a topic detail and that passes the current allowlist (`GET /api/topics/embed-policy`). Otherwise the webview is refused.
- The `topic-embed` session: every permission, device and display-media request denied; downloads cancelled; `webRequest.onBeforeRequest` cancels non-http(s)/ws(s)/data/blob schemes, any request to the Helm daemon's port on a loopback host, and any frame navigation (main frame or subframe) to a host off the allowlist. Guest `setWindowOpenHandler` opens http(s) in the browser and denies the window; guest Escape returns focus to the topic page.
- The main window gets a `will-navigate` guard (only its own `index.html`): a dropped or default link can no longer navigate the cockpit.

Renderer: the topic page shows visuals (D47 decides where and how): image thumbnails open a lightbox (arrows, Esc); a live page panel can be expanded over the whole topic page (CSS only: the webview is never moved in the DOM, so it does not reload) and opened in the browser; an unreachable page says so (`did-fail-load`, e.g. -102 connection refused: „Not reachable: nothing answers at localhost:6006. Is Storybook running?“), offers Retry and Open in browser, never an empty frame. Hidden and replaced visuals fold under „N hidden“; each visual can be hidden by Jakub.

Storybook has no `<webview>`: `TopicsService.embedFrame` is `'iframe'` in fixtures (an `<iframe>` to the same Storybook) and `'webview'` in the app.

## 7. Helm Remote (phone)

- Images: optional `visuals` in the strict remote detail (emitted only when non-empty; deploy daemon and host together): `{id, kind:'image', label, question?, width, height, bytes, sha256}` plus pages `{id, kind:'page', label, question?, url?}` (`url` only when the host is not loopback: localhost on the phone is the phone).
- Bytes: daemon `GET /api/topics/remote/:slug/visuals/:id/image` (capability), host `GET /v1/topics/:slug/visuals/:id/image` (negotiated header, read grant, bounded, re-sniffed), browser fetches through the transport and shows a `blob:` URL (cached by sha256 in memory, revoked on leave; never Cache Storage).
- Live pages are links on the phone (no embedding through Remote).
