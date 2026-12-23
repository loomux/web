# Loomux — Web Client Design (LOOM-23)

## Overview

This is Phase B's first client: a browser-based single-page app that is the
primary way a human drives Loomux day-to-day — log in, see registered
workspaces, hold conversations with the agent fleet, watch a dispatch
progress live, and get the attach-info needed to `ssh` + `tmux attach` for a
manual takeover. It plays the same role for Phase B that the original core
design (`core-design.md`) plays for Phase A: it formalizes and replaces a
manual workflow (in this case, curl-ing `loomuxd` directly) rather than
inventing new server behavior.

This spec covers the client only. The server-side API it consumes
(`docs/design/core-design.md` §9, §10 axis 1) already exists and is treated
here as a fixed contract — see "API surface consumed," below, for the exact
shapes.

## Scope

**In scope for this design:**
- Framework and build tooling
- Auth flow (login, token storage, session handling)
- Page/route structure
- The data layer against the existing API surface
- Real-time updates (SSE)
- Hosting/serving model
- Error handling
- Testing strategy

**Explicitly out of scope** (each is either a separate future spec or
already filed as its own ticket):
- Android/iOS clients (LOOM-26, LOOM-30 — own design passes)
- SSO/OAuth (the API's own design already names this as a planned future
  swap of `checkPassword` alone, per `api/README.md` — this client's auth
  layer is built with that seam in mind but does not implement it)
- GitHub-provisioning UI (LOOM-28, LOOM-29)
- Multi-user support (the server itself is single-user by design, per
  `core-design.md` §9)

## API surface consumed

All under `/api/v1/`, Bearer-token auth except `/login` and `/version`
(`api/server.go`, current as of this repo's `main` at the time of writing):

- `POST /login` — `{password}` → `{token}`
- `POST /logout` — auth'd, revokes the presented token
- `POST /dispatch` — auth'd, `{conversation_id, message, workspace_hint?}`,
  sent with `Prefer: respond-async` and an `Idempotency-Key` (a UUID per
  submit) → `202` with the queued job `{dispatch_id, status, …}`
  (LOOM-80/81). `409 {dispatch_id}` means a turn is already running in
  the conversation; `503` means the server is restarting.
- `GET /dispatches/{id}` — auth'd, one job: `{status: queued | running |
  succeeded | failed | interrupted, reply?, error?, error_class?}`
- `GET /workspaces` — auth'd, `{workspaces: [{id, name, target_id,
  status}, ...]}`
- `GET /conversations` — auth'd, `{conversations: [{conversation_id,
  workspace_id, status, updated_at}, ...]}`, most-recently-updated first
- `GET /conversations/{id}` — auth'd, `{conversation_id, tasks: [{id,
  workspace_id, kind, agent_type, status, created_at, updated_at,
  started_at?, completed_at?}, ...]}`, oldest first, `404` if unknown
- `GET /stream` — auth'd, SSE, `event: conversation_holds` (LOOM-323)
- `GET /conversations/{id}/stream` — auth'd, SSE, `event: task_update` /
  `data: {task_id, workspace_id, status, updated_at}` whenever the
  conversation's latest task's `(id, status, updated_at)` changes; `:
  heartbeat` comments every 15s
- `GET /tasks/{id}/attach-info` — auth'd, `{task_id, tmux_session, target:
  {id, name, kind, host, user}}`, `404` if unknown
- `GET /version` — unauthenticated, `{server_version, api_version}`

### Persisted message transcript (LOOM-31 — shipped)

`GET /conversations/{id}` returns a `messages` array (per-turn transcript,
oldest first — `{id, role, content, task_id, created_at}`) alongside the
task-lifecycle rows, landed server-side in LOOM-31 and wired into this
client in `loomux/web#1` (merged 2026-09-07). `history.messages` is the
chat view's source of truth for persisted turns; the only client-side
state is a short-lived optimistic copy of the just-sent message, until the
refetch after the `202` lands (the server stores the message when it
accepts the dispatch). The conversation's `dispatches` and each user
message's `dispatch_id` tie a turn to its job, so a failed turn is still
shown after a reload: an error card under the message, in plain words
from its `error_class` (`lib/dispatchTurn.ts`; the raw text sits under
"Details"), with Retry, which sends the same text with a new key. A job
still running on load gets the in-flight card (LOOM-81). Reopening an
older conversation, or opening one from a second device, now shows the
real prior message text, not just the task-history skeleton.

## Architecture Overview

```
┌─────────────────────────┐
│   Browser (SPA)          │
│   React + Vite build     │
│   served as static files │
└─────────────┬────────────┘
              │ HTTPS (reverse proxy terminates TLS —
              │ same deployment assumption as api/README.md)
              ▼
┌─────────────────────────┐
│        loomuxd            │
│  /api/v1/*  → api.Server   │  (existing)
│  /*         → static files │  (new — see "Hosting," below)
└─────────────────────────┘
```

Same-origin: the client is served by the same `loomuxd` process (behind the
same reverse proxy) that serves the API. No CORS story is needed.

## Components

### Framework and tooling

**Vite + React 19 + TypeScript.** Not a meta-framework with SSR (Next.js's
or SvelteKit's default mode) — that requires a Node process at runtime,
which contradicts "served by loomuxd as static files." Vite's `build`
output is plain HTML/CSS/JS: trivial for a Go binary to serve, no separate
Node deploy target. React over an alternative (e.g. Svelte) specifically
because this codebase will most likely be extended across future sessions
by Claude Code agents, the same way this server repo has been — React's
ecosystem size and training-data coverage make that more reliable than a
smaller framework's leaner-but-less-common patterns would be worth.

Supporting stack:
- **React Router** — a handful of routes, nothing more is needed
- **TanStack Query** — caching/loading/retry state for the list endpoints
  (`/workspaces`, `/conversations`), instead of hand-rolling it
- **`@microsoft/fetch-event-source`** for SSE — not native `EventSource`:
  caught during scaffolding that `EventSource` cannot send a custom
  `Authorization` header (only cookie auth), and
  `/conversations/{id}/stream` is Bearer-token auth-gated via
  `requireAuth` like every other endpoint. This small `fetch`-based
  library sends the same headers as any other API call and handles
  reconnection itself — avoids a server-side change (e.g. accepting the
  token as a query param) to keep the header-based auth model uniform
  across every endpoint
- **Tailwind CSS** for styling
- **Vitest + React Testing Library** for tests

### Auth flow

`/login` posts `{password}` → stores the returned bearer token in
`localStorage` → an `AuthProvider` attaches `Authorization: Bearer <token>`
to every request via a thin fetch wrapper. Token in `localStorage` (not
memory-only) so a page reload doesn't force re-login, matching the API's
own 30-day sliding-expiration design intent (`api/README.md`) — this is a
personal single-user tool checked from a phone throughout the day, not a
target where XSS-hardened token storage is the dominant risk.

A `401` from any call clears the stored token and redirects to `/login` —
covers both real logout-elsewhere and the sliding TTL lapsing. There is no
separate "session expired" detection beyond this; the server is the source
of truth for validity.

`GET /version` is called unauthenticated on app boot to catch a stale
client / mismatched API version early (spec's own §10 axis 1 intent
extended to this client) — a persistent banner, not a hard block, since
`v1` is the only version that exists today.

### Pages / routes

- `/login` — password form
- `/link` — approve a terminal's sign-in (LOOM-273, the terminal
  client's link flow: loomux/server `docs/design/tui-client-design.md`,
  "The link flow"). `loomux login` opens `/link#h=<H>&label=<host>`,
  where `H` is `hex(sha256(T))` of a token the terminal keeps. The page
  shows the code `first 8 of base32(sha256("loomux-link-v1:" + H))`,
  and Approve sends `POST /sessions {token_hash: H, label, client_kind:
  "tui"}`. The link stays in the fragment (never sent, never logged) and
  leaves the address once decided; a fragment changed while the page is
  open is refused; Approve arms only after the page has had the focus
  for a second; nothing is approved inside a frame or without WebCrypto.
  A `409` (the link was used) changes nothing; Undo revokes a session
  approved after its terminal stopped waiting.
- `/workspaces` — list: id, name, target, status (mirrors
  `workspaceSummary` exactly, no client-side enrichment)
- `/conversations` — list, most-recently-updated first (mirrors
  `conversationSummary`)
- `/conversations/:id` — the chat view: message composer, live status via
  SSE, task history, and attach-info (see below) surfaced per task
- New conversation: composing a message with no existing `conversation_id`
  simply generates a fresh UUID client-side and dispatches with it — the
  server has no "create conversation" endpoint, since a conversation isn't
  a stored entity (`core-design.md`/`api/README.md`) — it's implicit in
  shared `conversation_id`s across tasks

### Attach-info surfacing

When a task's status implies a human might want to intervene (`running`,
`awaiting-input`, `human-takeover`), its card in the chat view exposes a
"attach" affordance that calls `GET /tasks/{id}/attach-info` and displays
the resolved `ssh <user>@<host>` + `tmux attach -t <session>` command as
copyable text. The client never attempts to open an SSH connection itself
— purely informational, matching the design spec's own attach model (§4):
attaching is something a human does directly against the target, outside
Loomux's client/server boundary entirely.

### Holds: who drives a task from a terminal

The terminal client attaches through a **hold**, a lease the server keeps
on the task (loomux/server `docs/design/tui-client-design.md`, "Server
awareness: holds"; LOOM-264/267). The web shows it and never takes one
(LOOM-274):

- A task's `hold` (on `GET /conversations/{id}`) is a banner under the
  conversation's header: "Driven from the terminal on laptop since 14:02",
  in the same words as the server's own refusal of a message. It goes by
  the hold, not the status, since a failed task kept for a sign-in can be
  held too. A watch hold, or an ended one, isn't shown as driving.
- **Take back** is `POST /tasks/{id}/release` with no `hold_id`. It asks
  first, since it detaches whoever is typing there. On `502
  detach_failed` nothing changed, and the banner says so.
- The stream's `task_hold` makes the page read the conversation again.
- List rows carry `held_by`; the inbox's takeover card names the holder
  and takes it back when its detail (with the task) has been read.
- A message refused with error class `held` names the holder from the
  server's text. A turn ended by a takeover (`taken_over`) isn't a failure
  in the inbox.
- Settings → Devices names each session's client and device from
  `client_kind` and `label` ("loomux TUI · laptop").
- The tasks panel offers `loomux open <id>` to copy.

A server from before holds sends no `hold` and no `held_by`, and none of
this shows.

### Watchers: who is looking read-only

A **watch hold** is a lease for a read-only attach (LOOM-275; loomux/server
`docs/design/tui-client-design.md`, "Watching", LOOM-271). It changes
nothing about the turn, so it is shown more quietly than a holder:

- A task's `watch_holds` (on `GET /conversations/{id}`) are named beside
  the holder in its banner, "Watched from the terminal on laptop", or on
  their own strip when nobody drives the task. A watch hold in `hold`
  never makes a holder.
- List rows carry `watchers`, a count, beside `held_by`: "2 watchers". A
  row that is only watched says that without a holder, and a row nobody
  watches says nothing extra.
- A conversation that waits on you is a decision card in the inbox, not an
  activity row, and its card carries the same line from the same list row
  (LOOM-324): "1 watcher", and "Driven from …" on any card but the
  takeover, whose heading already names its holder. Inside the
  conversation the card leaves the line out: the banner names them.
- The stream's `task_hold` covers watch holds too, so an open conversation
  updates as a watcher comes or goes. A hold event seen on an open
  conversation marks the list stale, so going back to it is current.
- The open inbox follows the list stream (LOOM-323, "Real-time updates"), so
  a holder or watcher shows on its row or card as it comes and goes.
- A server from before watch holds sends no `watch_holds` and no
  `watchers`, and none of this shows.

### Real-time updates

`fetchEventSource` (`@microsoft/fetch-event-source`) against
`/conversations/{id}/stream`, with the same `Authorization: Bearer <token>`
header as every other call, drives the turn in flight (LOOM-81):
`dispatch_update` moves its job through queued → running → done, and
`task_update` (which triggers a refetch of the conversation's tasks)
gives its stage — deciding where it goes, the agent working in its
workspace, waiting for you — with the elapsed time and the attach command.
The server has no per-stage events yet (LOOM-96), so the stage is read off
the job and task states. When the job ends, the conversation is refetched:
the reply is in `messages`, a failure in `dispatches`. While the stream is
down, the conversation is polled every 3s instead, only while a turn is in
flight.

The inbox opens one more stream, `GET /stream` (LOOM-323; loomux/server
`docs/design/tui-client-design.md`, L1), for all its rows: never one per
row, and only while the inbox is the screen shown. Its
`conversation_holds` (`{conversation_id, held_by, watchers}`) makes the
page read the list again at once. The list is read, not patched from the
event, so an older refresh still on its way can't undo the change, and it
is read again whenever the stream opens, since the stream doesn't replay
what changed while it was down. The server sends one event per
conversation, so those that come while a read is on its way share one more
read after it. The 15 s refresh stays: it carries
everything else a row shows, and it is all there is against a server from
before the stream (`404`).
The library handles
reconnection on drop itself; no custom reconnect logic is written.

## Hosting / serving integration

**Shipped (LOOM-33, `loomux/server#34`, merged 2026-09-07).** `loomuxd` now
serves a configured static directory (`LOOMUX_STATIC_DIR`) for any
non-`/api/*` path, with SPA fallback to `index.html` for client-side
routes, so a hard refresh on `/conversations/abc123` doesn't 404. This was
tracked as its own ticket against loomux-server rather than LOOM-24
(scoped to the client repo), exactly as flagged when this design was
originally written.

## Error handling

- Network/API failure on any call → surfaced as an inline banner/toast
  carrying the server's `error` message verbatim (mirrors
  `core-design.md`'s "never silently drop" stance for routing failures,
  extended to every client-side call) — never swallowed.
- SSE stream drop → `fetchEventSource`'s built-in reconnect; a
  "reconnecting…" indicator shown if disconnected for more than 5 seconds.
- API version mismatch (`/version` reports something this build wasn't
  built against) → persistent banner, app remains otherwise usable — a
  soft warning, not a hard block, since `v1` is the only version that
  exists today and a false negative here (blocking a client that's
  actually fine) would be worse than a stale-but-functional one.
- `404` on `GET /conversations/{id}` (unknown conversation) → the
  composer still works (a first message to a fresh `conversation_id`
  always 404s on history before it exists) — this is expected, not an
  error state to surface to the user.

## Testing strategy

Vitest + React Testing Library for components, hooks, and the auth layer;
the API client tested against a mocked `fetch` rather than a real server.
No end-to-end tooling (Playwright, etc.) for v1 — YAGNI for a single-user
pre-alpha tool with one active developer; revisit once LOOM-24 build-out is
further along and the surface is stable enough to be worth the maintenance
cost of E2E tests.

## Deferred (separate future work, several already filed)

- Android, iOS clients (LOOM-26, LOOM-30)
- SSO/OAuth login
- GitHub-provisioning UI (LOOM-28, LOOM-29)
- Offline support / PWA install
