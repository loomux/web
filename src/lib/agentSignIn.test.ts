import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSignInResult, TargetAgent, TargetProbeResult } from "./api";
import { attachChoices, isSignedIn, judgeSignIn, later, mergeAgents, needsSignIn } from "./agentSignIn";

// The server's own answers, recorded at v0.4.7 (testdata README).
function fixture<T>(name: string): T {
  const f = JSON.parse(readFileSync(join(process.cwd(), "src/machines/testdata/agent-sign-in", `${name}.json`), "utf8"));
  return f.body as T;
}
const signIn = (name: string) => fixture<AgentSignInResult>(name).agent;
const probed = (name: string) => fixture<TargetProbeResult>(name).agents.find((a) => a.agent_type === "claude-code")!;

function agent(over: Partial<TargetAgent> = {}): TargetAgent {
  return { agent_type: "claude-code", available: true, checked_at: "2026-12-10T12:00:00Z", ...over };
}

describe("isSignedIn", () => {
  it("is the derived state, logged_in with no problem", () => {
    expect(isSignedIn(probed("probe-signed-in"))).toBe(true);
    expect(isSignedIn(probed("probe-waiting"))).toBe(false);
    expect(isSignedIn(agent({ auth_status: "logged_in", auth: { state: "logged_in", problem: { kind: "expired", observed_at: "x" } } }))).toBe(false);
  });

  it("counts a usage limit on a CLI that says logged in", () => {
    expect(isSignedIn(agent({ auth_status: "logged_in", auth: { state: "rate_limited" } }))).toBe(true);
    expect(isSignedIn(agent({ auth_status: "logged_out", auth: { state: "rate_limited" } }))).toBe(false);
  });

  it("falls back to auth_status on a server without auth", () => {
    expect(isSignedIn(agent({ auth_status: "logged_in" }))).toBe(true);
    expect(isSignedIn(agent({ auth_status: "logged_out" }))).toBe(false);
  });
});

describe("needsSignIn", () => {
  it("offers a sign-in to an installed agent that isn't signed in, or has one open", () => {
    expect(needsSignIn(probed("probe-waiting"))).toBe(true);
    expect(needsSignIn(signIn("signin-reused-no-url"))).toBe(true);
    expect(needsSignIn(probed("probe-signed-in"))).toBe(false);
    expect(needsSignIn(fixture<TargetProbeResult>("probe-waiting").agents.find((a) => a.agent_type === "codex")!)).toBe(false);
  });

  it("offers none where the server has no sign-in to open", () => {
    // auth is absent when the CLI has no auth check, or before LOOM-316.
    expect(needsSignIn(agent({ auth_status: "logged_out" }))).toBe(false);
    expect(needsSignIn(agent({ auth: { state: "unknown" } }))).toBe(false);
  });
});

describe("judgeSignIn", () => {
  const initial = signIn("signin-opened");

  it("waits while the agent is still signed out and the session open", () => {
    expect(judgeSignIn(initial, probed("probe-waiting"))).toEqual({ kind: "waiting", state: "logged_out" });
    expect(judgeSignIn(initial, undefined)).toEqual({ kind: "waiting", state: "logged_out" });
  });

  it("reports signed in", () => {
    expect(judgeSignIn(initial, probed("probe-signed-in"))).toEqual({ kind: "signed_in", state: "logged_in" });
  });

  it("reports a new problem as a failure", () => {
    expect(judgeSignIn(initial, probed("probe-failed"))).toEqual({ kind: "failed", problem: "invalid_credentials" });
  });

  it("doesn't take the problem the sign-in started with for a failure", () => {
    const started = signIn("signin-reused-no-url");
    const same = { ...probed("probe-waiting"), auth: { ...probed("probe-waiting").auth!, state: "expired", problem: started.auth!.problem } };
    expect(judgeSignIn(started, same)).toEqual({ kind: "waiting", state: "expired" });
    // Seen again later, it is one.
    const again = { ...same, auth: { ...same.auth, problem: { kind: "expired", observed_at: "2026-12-10T12:05:00Z" } } };
    expect(judgeSignIn(started, again)).toEqual({ kind: "failed", problem: "expired" });
  });

  it("reports a newly expired sign-in as a failure, but not one that started expired", () => {
    const expiredNow = { ...probed("probe-waiting"), auth: { ...probed("probe-waiting").auth!, state: "expired" } };
    expect(judgeSignIn(initial, expiredNow)).toEqual({ kind: "failed", problem: "expired" });
    const startedExpired = { ...initial, auth: { ...initial.auth!, state: "expired" } };
    expect(judgeSignIn(startedExpired, expiredNow)).toEqual({ kind: "waiting", state: "expired" });
  });

  it("never reports signed in over an expiry", () => {
    const both = { ...probed("probe-signed-in"), auth: { ...probed("probe-signed-in").auth!, state: "expired" } };
    expect(judgeSignIn(initial, both)).toEqual({ kind: "failed", problem: "expired" });
  });

  it("reports the session closing while still signed out", () => {
    expect(judgeSignIn(initial, probed("probe-closed"))).toEqual({ kind: "closed", state: "logged_out" });
  });

  it("can't tell when an agent signed in already signs in again", () => {
    const already = { ...probed("probe-signed-in"), auth: { ...probed("probe-signed-in").auth!, sign_in: initial.auth!.sign_in } };
    expect(judgeSignIn(already, probed("probe-signed-in"))).toEqual({ kind: "unknowable" });
  });
});

describe("later", () => {
  it("compares to the nanosecond, as the server does", () => {
    expect(later("2026-12-10T12:00:01Z", "2026-12-10T12:00:00Z")).toBe(true);
    expect(later("2026-12-10T12:00:00.000000002Z", "2026-12-10T12:00:00.000000001Z")).toBe(true);
    expect(later("2026-12-10T12:00:00.0000001Z", "2026-12-10T12:00:00.0000001Z")).toBe(false);
    expect(later("2026-12-10T12:00:00.5Z", "2026-12-10T12:00:00.499999999Z")).toBe(true);
    expect(later("2026-12-10T12:00:00Z", "2026-12-10T12:00:00.000000001Z")).toBe(false);
    // Another zone, the same instant.
    expect(later("2026-12-10T14:00:00+02:00", "2026-12-10T12:00:00Z")).toBe(false);
  });

  it("tells a problem seen again within the same millisecond", () => {
    const started = { ...signIn("signin-reused-no-url") };
    started.auth = { ...started.auth!, problem: { kind: "expired", observed_at: "2026-12-10T10:58:59.000000100Z" } };
    const seen = { ...probed("probe-waiting"), auth: { ...probed("probe-waiting").auth!, state: "expired", problem: { kind: "expired", observed_at: "2026-12-10T10:58:59.000000200Z" } } };
    expect(judgeSignIn(started, seen)).toEqual({ kind: "failed", problem: "expired" });
  });
});

describe("attachChoices", () => {
  it("lists the server's ways in, then tmux on the machine", () => {
    const s = signIn("signin-opened").auth!.sign_in!;
    expect(attachChoices(s)).toEqual([
      { via: "ssh", command: "ssh dev@build.example.net -t 'tmux -L loomux-apitest attach -t loomux-signin-claude-code'" },
      { via: "on the machine", command: "tmux -L loomux-apitest attach -t loomux-signin-claude-code" },
    ]);
  });

  it("is tmux alone on a local target", () => {
    const s = signIn("signin-opened-local").auth!.sign_in!;
    expect(attachChoices(s)).toEqual([{ via: "on the machine", command: "tmux -L loomux-apitest attach -t loomux-signin-claude-code" }]);
  });
});

describe("mergeAgents", () => {
  const a = (t: string, version = "1") => agent({ agent_type: t, version });
  it("takes the probe's agents and keeps the ones it didn't list", () => {
    expect(mergeAgents(null, [a("claude-code")])).toEqual([a("claude-code")]);
    expect(mergeAgents([a("claude-code", "1"), a("codex", "1")], [a("claude-code", "2")])).toEqual([a("claude-code", "2"), a("codex", "1")]);
    expect(mergeAgents([a("claude-code")], [])).toEqual([a("claude-code")]);
  });
});
