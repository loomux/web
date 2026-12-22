# Today: answered and past-day waits (LOOM-322, #125)

Design only; nothing here is implemented. Server code is cited from
loomux/server `359ce47`, web code from this repository at `3327c85`.

## Intent

Today's timeline should show how long things waited on you, not only what
waits now. A wait asked yesterday and answered today keeps its span and its
real start; a past day shows the waits that were open then.

Today it can't: knots come from the current open decisions, and only for
today (`src/lib/useDayWeave.ts`).

**Goals:** ended waits drawn with their real start and end; past days show
their waits; open waits keep behaving as they do now.

**Non-goals:** takeovers as waits (the weave already leaves them out);
statistics or reports about waiting; history from before the server records
it; changing the Inbox cards.

**Anti-goal:** a span that is guessed. A missing wait is better than a wrong
one.

## Which events give a wait's open and close time

"Wait" means what `deriveDecisions` (`src/lib/needsYou.ts`) calls a decision,
without takeovers.

| Wait | Opens | Closes | Read from today's API | Verdict |
| --- | --- | --- | --- | --- |
| Offer | the confirmation's `created_at` (the `offer` event is a separate, slightly later record) | the earlier of `resolved_at` and `expires_at` | `GET /conversations/{id}` → `confirmations[]` | **Recorded.** Events alone aren't enough: they carry no expiry. A lapsed offer is settled only by the next message or a restart, and a restart expires every pending one, hence "earlier of". These are the times the server wrote, moments off what the chat saw; recording an answer is best effort, and if it fails the close falls back to `expires_at`, up to 15 minutes late. Resolved offers are kept 30 days. |
| Failed turn | the dispatch's `finished_at` | the next dispatch's `created_at` | `GET /conversations/{id}` → `dispatches[]`, skipping `cancelled` and `taken_over` | **Recorded.** The `outcome` event is not enough: a turn interrupted by a restart records none. Kept 90 days. |
| Agent waiting for a reply | the `agent_turn` event with outcome `awaiting input` | nothing records it; the next dispatch is a guess | `GET /conversations/{id}/events` | **Both ends approximate.** The task starts waiting before the relay and the event is written after it, best effort (a failed write is dropped). A takeover, a cancel or a deleted workspace ends the wait with no event. A direct answer sends a message while the agent still waits, and a one-shot takes the wait off Needs you without answering it. |
| Agent prompt (permission, question, trust) | **not recorded** | **not recorded**: an `outcome` event with detail `answer_prompt` is also written for a refused answer, with the prompt still open | — | **Can't be rebuilt.** Stopping at a prompt writes no event, and the task's `updated_at`, the only trace, is overwritten by the answer. |

So **the server has to add it.** Without that, an answered prompt cannot be
drawn at all, and an answered "waiting for your reply" only approximately.

A related inaccuracy on today's view: reaping an idle session sets the task's
`updated_at` (`SetTaskReapedAt`), so a live "waiting for your reply" knot's
start moves to the reap time. The server change below stops that.

## Approaches

| | What | For | Against |
| --- | --- | --- | --- |
| A. Web only | Rebuild from conversation details and events | No server change | No answered prompts; reply waits end by guesswork; two requests per conversation; only the 60 most recently active conversations, so older days lose waits |
| B. Server events | Add `wait_opened` / `wait_closed` to the audit trail | Reuses the events endpoint; old clients ignore unknown kinds | Still one request per conversation, with the same 60 cut; the client pairs events |
| **C. Server record (recommended)** | A `waits` table and `GET /api/v1/waits` for a time range | One request holds the whole day; open and close are recorded as they happen | A schema migration and a new endpoint |

C is recommended because the hard part of a past day is knowing *which*
conversations had a wait then, and only a list-level query answers that
completely. **The pick between A, B and C is the owner's;** the rest of this
document assumes C.

## One source for each half

| | Comes from | Why |
| --- | --- | --- |
| **Open** waits | the current decisions, as now | they agree with Needs you by construction, snooze included |
| **Ended** waits | the server's record | only it knows both ends |

The two are never merged or matched against each other. So there is no rule
for which wins, and no span is made from one source's start and another's end.

## Proposed split

1. **Web, no server change.** A past day also draws the current open
   decisions whose `since` is before the day's end. They were open then. This
   is also the permanent behaviour against an older server. It shows only what
   Needs you shows: offers and failed turns come from conversation details,
   fetched for at most 30 conversations, those updated in the last day or
   whose status needs you. An older failed turn may be missing. After the
   newest task of a conversation is deleted, an older waiting task reappears
   with its old time, so it is drawn over days when Needs you hid it (the
   agent was waiting; the client can't tell it was hidden).
2. **Server** (ticket text at the end; not filed).
3. **Web**, after 2: read `/waits` and draw the ended waits.

## Server contract

```
GET /api/v1/waits?from=<RFC 3339>&to=<RFC 3339>

{ "waits": [ {
      "id": "…", "conversation_id": "…",
      "kind": "offer" | "prompt" | "awaiting" | "failed",
      "opened_at": "…",
      "closed_at": "…",
      "close_reason": "answered" | "expired" | "ended",
      "workspace_id": "…", "task_id": "…",
      "dispatch_id": "…", "confirmation_id": "…"
  } ],
  "recorded_since": "…" }
```

**Ended waits only**, those that overlap the range: `opened_at < to` and
`closed_at > from`. Oldest first. Auth as for every other list. The list is
complete, never paged; `to` minus `from` is at most 31 days, else `400`.
`recorded_since` is the time from which the record is complete: when it was
created, or the retention horizon if later.

The server stores a row when a wait opens and completes it when it closes:

| Kind | Opens | Closes (`close_reason`) |
| --- | --- | --- |
| `offer` | the offer is made | approved or denied (`answered`); past `expires_at` (`expired`, `closed_at` = `expires_at`, also worked out on read while the row is still open); expired early by a restart (`expired`, at the restart) |
| `prompt` | a task goes into needs-attention from another status. A prompt replacing a prompt keeps the open wait; it opens a new one only if this task's last wait was ended by another task | it goes back to running (`answered`); anything else (`ended`) |
| `awaiting` | an agent task becomes awaiting-input, at the end of a turn or when a takeover hold is released | the task goes to running (`answered`); taken over, completed, failed or deleted (`ended`) |
| `failed` | a dispatch ends failed or interrupted, except `cancelled` and `taken_over` | the conversation's next dispatch is submitted (`answered`) |

- At most one task wait (`prompt` or `awaiting`) per conversation is open:
  creating or transitioning another task of that conversation, a command or
  one-shot included, closes it (`ended`). Needs you looks only at the task
  with the newest `updated_at`.
- Command and one-shot tasks never open a wait.
- If the relay of the same turn then completes the task, the `awaiting` row is
  **deleted**, on purpose. The task reads awaiting-input while the relay runs,
  but nothing was ever asked of the user.
- A direct answer changes no task, so it leaves an `awaiting` wait open, as
  the live view does.
- **Reaping must stop moving `updated_at`** (`SetTaskReapedAt`). Today it
  moves an open wait's live start, and can put a superseded task back on
  Needs you.
- **Deleting tasks can bring an older waiting one back** on Needs you, with
  its old `updated_at`, so it would be drawn as open over the stretch when the
  newer task hid it. The delete must, in its transaction, set that task's
  `updated_at` to now and open a new wait.
- Rows are written in the same transaction as the change they record; an
  offer's, with the confirmation it belongs to. The router drops an offer from
  memory before that write, so if the write fails the wait reads as expired at
  `expires_at`: up to 15 minutes too long. Accepted, for a failing database.
- Ended rows are pruned after `LOOMUX_EVENT_RETENTION`; open rows are kept.
- No history before the migration and no backfill. A wait already open then
  isn't recorded, because its real start isn't known (`updated_at` moves), and
  replacing its prompt doesn't start one.

## Web behaviour

**Which waits a day draws.** A pure function in `src/lib/`, given the day, the
current decisions (snoozed ones already left out, takeovers ignored) and the
server's ended waits (none from an older server):

1. Every ended wait that overlaps the day: one ended knot each, snoozed or not,
   because it is history.
2. Every decision whose `since` is before the day's end: one open knot each.
   On today that is what is drawn now.

A wait answered since the decisions were last read can show twice, ended and
still open, until the next refresh. It corrects itself, as a stale knot does
today.

**Knot shape.** `Knot` keeps `since` and `continuedFrom` and gains:

- `until?`: when it ended, clamped to the day's end; absent while open.
- `continuedUntil?`: the real end, when it is after the day.
- `reason?`: `close_reason`, unknown values read as `ended`. An ended knot's
  `key` is the wait's `id`; an open one keeps the decision's key.
- `title`: from the conversation list, because a wait can belong to a
  conversation with no stitch that day.

**Drawing.**

- Open wait: unchanged (marigold diamond, dashed marigold tail).
- Ended wait: not marigold, which means "needs you". A neutral mark that also
  differs in shape from the offer and answered glyphs; a neutral dashed tail
  from `since` to `until` with a short end bar; a legend entry.
- The tail runs to `until`, else to now or the axis end.
- The axis counts where every knot ends, not only `since`: `until`; for an
  open wait, now on today and the day's end on a past day. The day's end itself
  must count (today's filter is `t < day.end`), so a wait across a whole past
  day gives a whole-day axis and a tail that reaches it.
- A wait's lane is its `workspace_id`, else "Answered directly", as now.

**Words.**

- Open: as now ("waiting since …").
- Ended: "waited 6:40 PM to 9:05 AM" in the reader's locale, with the date on
  whichever end is outside the day; then the kind's label, and "answered",
  "expired" or "ended".
- Phone timeline: open waits stay first; ended waits sort with the turns, by
  when they ended, and read "Waited 14 h 25 m · Waiting for your reply ·
  answered".

**Counts and the Inbox.** "N waiting on you" and the Inbox day strip count and
draw open waits only, so the strip's knot always has a card to jump to.

**Fetching.** `["waits", day.start]`, refreshed like the other lists on today.
A `404` or `501` means an older server: no ended waits, no error. Any other
failure draws the day without them and says so. When the day starts before
`recorded_since`, say that answered waits from before that date weren't
recorded.

## Tests

`today-historical-waits.vectors.json`, beside this file, holds the cases.
Times are UTC.

- `web`: inputs and the exact knots expected from the pure function. The
  implementation's unit tests load the file.
- `server`: what happens to a conversation and the waits it must leave. The
  server ticket's table-driven tests follow them.

Two cases also run **through the shipped timeline** (`TodayPage` with a fake
API, both `Weave` and `DayTimeline`), as #125 asks:

- `yesterday-open-answered-today`, at `/today` and at yesterday's date: the
  accessible labels and phone rows give the real start and end, and the header
  doesn't count it as waiting.
- `past-day-open-wait` and `past-day-wait-still-open`, at that day's date: the
  wait is drawn across the day: the axis ends at midnight and the tail
  reaches it, also with no other activity that day.

## Left to the builder

The ended mark's exact glyph and tail weight; how the fake API serves the
vectors.

## Server ticket text (not filed)

> **Record when each wait on the user opens and closes, and list them by time
> range** (for loomux/web#125, LOOM-322)
>
> The web's Today timeline can't draw answered or past-day waits: an agent
> stopping at a prompt writes no audit event, and a wait ended by a takeover,
> cancel or workspace delete leaves no trace.
>
> Also stop `SetTaskReapedAt` moving a task's `updated_at`, and when a delete
> leaves an older waiting task newest, move that one's to now.
>
> Add a `waits` table (migration) written in the same transaction as the task,
> offer and dispatch changes it records, and `GET /api/v1/waits?from&to`,
> which lists ended waits.
> Contract, open and close rules, and retention: loomux/web
> `docs/design/today-historical-waits.md`. Additive to API v1.
>
> Done when the `server` cases in `today-historical-waits.vectors.json` pass as
> tests on every store, and `api/README.md` and the v1 contract file list the
> endpoint.
