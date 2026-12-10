import type { AgentSignInSession, TargetAgent } from "./api";

// An agent's sign-in on a machine (server LOOM-316, LOOM-317), judged the
// way `loomuxd agents sign-in` judges it, so both clients report the same
// thing for the same answers.

// How often a sign-in in progress re-checks the agent, and for how long,
// as `loomuxd agents sign-in` does: the pasted code doesn't echo, so this
// is how the person learns it worked.
export const SIGN_IN_POLL_MS = 5_000;
export const SIGN_IN_WAIT_MS = 3 * 60_000;

// The agent's auth.state in words that read after "is" and in a list.
export function stateWords(state: string): string {
  switch (state) {
    case "logged_in":
      return "signed in";
    case "logged_out":
      return "signed out";
    case "expired":
      return "signed out (the sign-in expired)";
    case "rate_limited":
      return "at its usage limit";
    default:
      return "in an unknown state";
  }
}

// Signed in as the server derives it: auth.state logged_in with no
// sign-in problem (an expiry or a problem wins over the CLI's own word),
// or rate_limited while the CLI itself says logged_in (a usage limit
// outranks logged_in in the derived state, but the agent is signed in).
// A server without auth falls back to the CLI's auth_status.
export function isSignedIn(a: TargetAgent): boolean {
  if (!a.auth) return a.auth_status === "logged_in";
  if (a.auth.problem) return false;
  return a.auth.state === "logged_in" || (a.auth.state === "rate_limited" && a.auth_status === "logged_in");
}

// Whether to offer "Sign in": an installed agent the server reports a
// sign-in state for, that isn't signed in or has a sign-in open. An
// unknown state (the check couldn't tell) offers none; neither does a
// server too old to have the sign-in.
export function needsSignIn(a: TargetAgent): boolean {
  if (!a.available || !a.auth) return false;
  if (a.auth.sign_in) return true;
  return a.auth.state !== "unknown" && !isSignedIn(a);
}

export type SignInOutcome =
  // Nothing has changed yet.
  | { kind: "waiting"; state: string }
  | { kind: "signed_in"; state: string }
  // The agent reports a problem, or the sign-in expired, since it opened.
  | { kind: "failed"; problem: string }
  // The session ended while still signed out: a cancelled browser flow,
  // a closed shell.
  | { kind: "closed"; state: string }
  // The agent was signed in when this sign-in opened (another account):
  // when the new login finishes can't be told.
  | { kind: "unknowable" };

// What a probe after the sign-in says, compared with the agent as the
// sign-in call answered (initial). Only a change counts: a problem or an
// expiry already recorded when the sign-in opened (often its reason) isn't
// a failure until it's seen again later. current undefined: no probe yet,
// or the agent missing from it.
export function judgeSignIn(initial: TargetAgent, current: TargetAgent | undefined): SignInOutcome {
  if (isSignedIn(initial)) return { kind: "unknowable" };
  if (!current) return { kind: "waiting", state: initial.auth?.state ?? "unknown" };
  const p = current.auth?.problem;
  const was = initial.auth?.problem;
  if (p && (p.kind !== was?.kind || later(p.observed_at, was.observed_at))) {
    return { kind: "failed", problem: p.kind };
  }
  if (current.auth?.state === "expired" && initial.auth?.state !== "expired") return { kind: "failed", problem: "expired" };
  const state = current.auth?.state ?? current.auth_status ?? "unknown";
  // After every failure above: a CLI that says logged in on an expired
  // sign-in is never reported signed in.
  if (isSignedIn(current)) return { kind: "signed_in", state };
  if (initial.auth?.sign_in && !current.auth?.sign_in) return { kind: "closed", state };
  return { kind: "waiting", state };
}

// Whether RFC 3339 time a is after b, to the nanosecond as Go compares
// them: Date.parse keeps milliseconds only, so equal milliseconds are told
// apart by the fraction's further digits.
export function later(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (ta !== tb) return ta > tb;
  const sub = (s: string) => (/\.(\d+)/.exec(s)?.[1] ?? "").padEnd(9, "0").slice(3, 9);
  return sub(a) > sub(b);
}

// The ways to attach to the sign-in, in the server's order (a plugin's
// or ssh), then tmux on the machine itself: all a local target has.
export function attachChoices(s: AgentSignInSession): { via: string; command: string }[] {
  return [
    ...(s.attach_commands ?? []).map((c) => ({ via: c.via, command: c.command })),
    { via: "on the machine", command: s.attach_command },
  ];
}

// A probe's agents over the list shown: an agent the probe doesn't list
// keeps its row, so a sign-in open there (its panel, login URL and wait)
// survives any probe, the manual one or another agent's wait.
export function mergeAgents(shown: TargetAgent[] | null, probed: TargetAgent[]): TargetAgent[] {
  if (!shown) return probed;
  const listed = new Set(probed.map((a) => a.agent_type));
  return [...probed, ...shown.filter((a) => !listed.has(a.agent_type))];
}
