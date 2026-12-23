### Changed

- The open inbox shows a holder or watcher as they come and go (LOOM-323), on activity rows and decision
  cards alike, instead of on the list's next 15 s refresh. It follows one stream for the whole list
  (`GET /api/v1/stream`), open only while the inbox is the screen shown. Against a server without that
  stream the inbox keeps its 15 s refresh, as before.
