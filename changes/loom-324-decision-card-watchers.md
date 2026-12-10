### Fixed

- A conversation waiting on you shows its watchers in the inbox (LOOM-324). It is drawn as a decision card,
  not an activity row, and the card had no watcher line, so a watched conversation that was waiting for your
  reply never said it was watched. The card now carries the same line as an activity row, from the same
  list refresh: "1 watcher", "2 watchers", and "Driven from the terminal on laptop" on any card but the
  takeover, whose heading already names its holder. Inside the conversation the card leaves the line out,
  since the banner there names every watcher.
