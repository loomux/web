# Today: answered and past-day waits (LOOM-322, #125)

Built as designed here, with approach C: the server records waits
(`GET /api/v1/waits`, `waiting_since`) and the web draws them. Against a
server without the record, Today draws open waits only. The sections below
were written before that: "today's API" and the code they cite are
loomux/server `359ce47` and this repository at `3327c85`.

## Intent

Today's timeline should show how long things waited on you, not only what
waits now. A wait asked yesterday and answered today keeps its span and its
real start; a past day shows the waits that were open then.

Today it can't: knots come from the current open decisions, and only for
today (`src/lib/useDayWeave.ts`).

**Goals:** ended waits drawn with their real start and end; past days show
their waits; open waits keep behaving as they do now, except that the timeline
starts each one where the wait began.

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
| **C. Server record (picked)** | A `waits` table and `GET /api/v1/waits` for a time range | One request holds the whole day; open and close are recorded as they happen | A schema migration and a new endpoint |

C is recommended because the hard part of a past day is knowing *which*
conversations had a wait then, and only a list-level query answers that
completely. **C was picked.**

## One source for each half

| | Comes from | Why |
| --- | --- | --- |
| **Open** waits | the current decisions, as now; a task wait's start also uses the server's `waiting_since` | they agree with Needs you by construction, snooze included |
| **Ended** waits | the server's record | only it knows both ends |

The two are never merged or matched against each other. So there is no rule
for which wins, and no span is made from one source's start and another's end.

A decision's `since` alone isn't the start of its wait: it is the task's
`updated_at`, which a prompt replacing a prompt moves. A prompt opened
yesterday and replaced today would be missing from yesterday while still
open. Holding `updated_at` still instead is no fix: the snooze key and the
web's refetch both need it to move for a new prompt.

## Proposed split

1. **Web, no server change.** A past day also draws the current open
   decisions whose `since` is before the day's end. They were open then. This
   is also the permanent behaviour against an older server. It shows only what
   Needs you shows: offers and failed turns come from conversation details,
   fetched for at most 30 conversations, those updated in the last day or
   whose status needs you. An older failed turn may be missing. A prompt
   replaced since shows only from its latest replacement. After the
   newest task of a conversation is deleted, an older waiting task reappears
   with its old time, so it is drawn over days when Needs you hid it (the
   agent was waiting; the client can't tell it was hidden).
2. **Server** (ticket text at the end).
3. **Web**, after 2: read `/waits` and draw the ended waits, and start open
   task waits at `waiting_since`.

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
never paged; `to` minus `from` is at most 31 days, else `400`.
`recorded_since` is the time from which no wait is missing: the latest of
when the record was created, the retention horizon, and the `closed_at` of any
wait that was already open at the migration (below). It can move forward.

A waiting task also gains `waiting_since`, the `opened_at` of its open wait:
on each such task in `GET /conversations/{id}`, and on a list row of
`GET /conversations` whose status is that wait's (the web falls back to the
row when it has no detail). It is absent on every other task, takeovers
included. For a wait already open at the migration it is the migration time:
the task was waiting then, though it may have started earlier. Both fields are
additive.

The server stores a row when a wait opens and completes it when it closes:

| Kind | Opens | Closes (`close_reason`) |
| --- | --- | --- |
| `offer` | the offer is made | approved or denied (`answered`); past `expires_at` (`expired`, `closed_at` = `expires_at`, also worked out on read while the row is still open); expired early by a restart (`expired`, at the restart) |
| `prompt` | a task goes into needs-attention from another status. A prompt replacing a prompt keeps the open wait; it opens a new one only if this task's last wait was ended by another task | it goes back to running, or fails because of the reply, below (`answered`); anything else (`ended`) |
| `awaiting` | an agent task becomes awaiting-input, at the end of a turn or when a takeover hold is released | the task goes to running, or fails because of the reply, below (`answered`); taken over, completed, deleted or failed any other way (`ended`) |
| `failed` | a dispatch ends failed or interrupted, except `cancelled` and `taken_over` | the conversation's next dispatch is submitted (`answered`) |

- At most one task wait (`prompt` or `awaiting`) per conversation is open:
  creating or transitioning another task of that conversation, a command or
  one-shot included, closes it (`ended`). Needs you looks only at the task
  with the newest `updated_at`.
- **A reply answers even when it doesn't reach the agent.** A waiting task
  that fails with `session_lost` (its session was reaped or lost),
  `agent_exited` or `send_failed` closes its wait as `answered`: only a reply
  fails a waiting task with these. `target_unreachable` counts only with a
  dispatch, queued or running, sent since the wait opened, because a target
  can also be lost while the turn that opened the wait is still being relayed.
  A cancel, a takeover, a duplicate task being retired, a failure inside
  Loomux (`internal`) and a reply that starts a task in another workspace
  stay `ended`.
- Command and one-shot tasks never open a wait.
- If the relay of the same turn then completes or fails the task, the
  `awaiting` row is **deleted**, on purpose. The task reads awaiting-input
  while the relay runs, but nothing was ever asked of the user. The server
  knows the same turn by its dispatch, queued or running and created no later
  than the wait opened. A turn without one (`loomuxd -message`) keeps the row,
  which closes by the rules above.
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
- No history before the migration and no backfill: a wait already open then is
  never served (for a task the real start isn't even known, as `updated_at`
  moves). The migration stores a row for each (a conversation's newest task if
  it is waiting; a latest turn that failed; a pending offer), marked as already
  open, with the migration time as `opened_at`. It follows the rules above, so
  replacing its prompt keeps it, but `/waits` leaves it out. Once it closes,
  the days it covered lack it, so `recorded_since` moves to its `closed_at`.
  That includes an offer the same startup expires moments later.
- While such a task wait is open, the web starts it at `since` when that is
  earlier than the migration, as it does without the server change. So the
  limit under Proposed split 1 stays for it: if a delete before the migration
  brought an older waiting task back, it is also drawn over the days when the
  newer task hid it. Starting every such wait at the migration instead would
  lose the earlier days of all the others.

## Web behaviour

**Which waits a day draws.** A pure function in `src/lib/`, given the day, the
current decisions (snoozed ones already left out, takeovers ignored) and the
server's ended waits (none from an older server):

1. Every ended wait that overlaps the day: one ended knot each, snoozed or not,
   because it is history.
2. Every decision whose start is before the day's end: one open knot each,
   from that start. The start is the earlier of `since` and `waitingSince`
   (the task's or list row's `waiting_since`, when sent). On today the same
   knots are drawn as now.
   `since` itself doesn't change, so the Inbox cards' age, sort, "Older" fold
   and snooze keys stay; after a replaced prompt the card shows the prompt's
   age and the timeline the whole wait.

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
  whichever end is outside the day; then the kind's label ("Waiting on you"
  for a kind the web doesn't know), and "answered", "expired" or "ended".
- Phone timeline: open waits stay first; ended waits sort with the turns, by
  when they ended, and read "Waited 14 h 25 m · Waiting for your reply ·
  answered".

**Counts and the Inbox.** "N waiting on you" and the Inbox day strip count and
draw open waits only, so the strip's knot always has a card to jump to.

**Fetching.** `["waits", day.start]`, refreshed like the other lists, on a past
day too: an open wait drawn there is only in this record once it ends.
A `404` or `501` means an older server: no ended waits, no error. Any other
failure says that some may be missing, and draws those it last read. When the day starts before
`recorded_since`, say that some waits from before that date may be missing.

## Tests

`today-historical-waits.vectors.json`, beside this file, holds the cases.
Times are UTC.

- `web`: inputs and the exact knots expected from the pure function. The
  implementation's unit tests load the file.
- `server`: what happens to a conversation and the waits it must leave. The
  server ticket's table-driven tests follow them.

These cases also run **through the shipped timeline** (`TodayPage` with a fake
API, both `Weave` and `DayTimeline`); #125 asks for the first two fixtures:

- `yesterday-open-answered-today`, at `/today` and at yesterday's date: the
  accessible labels and phone rows give the real start and end, and the header
  doesn't count it as waiting.
- `past-day-open-wait` and `past-day-wait-still-open`, at that day's date: the
  wait is drawn across the day: the axis ends at midnight and the tail
  reaches it, also with no other activity that day.
- `replaced-prompt-keeps-its-earlier-days`, at yesterday's date: the open wait
  is there, from its first prompt.

## Left to the builder

The ended mark's exact glyph and tail weight; how the fake API serves the
vectors.

## Server ticket text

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
> which lists ended waits. Mark the waits already open at the migration:
> they aren't listed, and closing one moves `recorded_since`. Return
> `waiting_since` on a waiting task in `GET /conversations/{id}` and on its row
> in `GET /conversations`.
> Contract, open and close rules, and retention: loomux/web
> `docs/design/today-historical-waits.md`. Additive to API v1.
>
> Done when the `server` cases in `today-historical-waits.vectors.json` pass as
> tests on every store, and `api/README.md` and the v1 contract file list the
> endpoint and the two fields.
