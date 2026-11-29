### Added

- Watchers beside the holder (LOOM-275, loomux/server LOOM-271's watch holds): a task someone looks at
  read-only from a terminal says "Watched from the terminal on laptop", inside the holder's banner when one
  drives it and on its own quiet strip when nobody does. Inbox activity rows count them ("1 watcher", "2
  watchers") beside the holder, and a conversation that is only watched says that without one. The stream's
  `task_hold` event covers a watcher coming or going, so both update without a reload. A server from before
  watch holds sends none of this, and those screens look as before.
