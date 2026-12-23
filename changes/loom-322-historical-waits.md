### Added

- Today shows how long things waited on you, not only what waits now: a
  wait that was answered, expired or otherwise ended keeps its place on the
  day as an hourglass with a neutral tail, its real start and end, and how
  it ended. Past days show their waits too, those still open included.
  Ended waits need a server that records them (`GET /api/v1/waits`);
  against an older one Today draws only the open ones (LOOM-322, #125).

### Changed

- On Today, an agent that went from one prompt to another without an answer
  in between has waited since the first (LOOM-322).
