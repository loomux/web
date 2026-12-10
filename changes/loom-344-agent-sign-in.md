### Added

- Agent sign-in on a machine's page (LOOM-344): after "Check agents and
  health", an agent that isn't signed in has a **Sign in** button. It opens
  the agent CLI's own login on the machine (server LOOM-316) and shows the
  login URL to open or copy without attaching, beside the attach commands
  (server LOOM-317, v0.4.7), the hint that the pasted code won't echo, and
  the command that prints the whole sign-in screen again if the URL
  scrolls off. Then it re-checks the agent every 5 seconds for up to 3
  minutes and says whether the sign-in finished, failed or closed. The
  login URL is never stored or logged.
