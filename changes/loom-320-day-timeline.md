### Fixed

- Today's "The day so far" no longer draws hour labels on top of each
  other: the step widens (1, 2, 3, 4, 6, 12 or 24 hours) as the pane
  narrows, and the "now" label sits on its own row clear of the tick
  labels (LOOM-320).
- Work that began before the day — a wait already open, a turn crossing
  midnight — is marked as continuing from earlier, with an arrow and
  "since <date>" instead of looking like it started at midnight
  (LOOM-320).
- A dispatch that fails in routing (both models failed or timed out) now
  says routing failed, that no agent turn ran, and what to check, instead
  of "Loomux lost track of the turn" (LOOM-319).
