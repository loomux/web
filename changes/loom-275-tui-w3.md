### Added

- Watchers beside the holder (LOOM-275, loomux/server LOOM-271's watch holds): a task someone looks at
  read-only from a terminal says "Watched from the terminal on laptop", inside the holder's banner when one
  drives it and on its own quiet strip when nobody does. Inbox activity rows count them ("1 watcher", "2
  watchers") beside the holder, and a conversation that is only watched says that without one. Every
  watcher is named. An open conversation updates from the stream's `task_hold` event as a watcher comes or
  goes; inbox rows follow the list's 15-second refresh, as the holder does. A server from before watch holds
  sends none of this, and those screens look as before.
