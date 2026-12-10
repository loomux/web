import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../lib/auth";
import type { Target } from "../lib/api";
import { HealthActions } from "./Health";
import { SIGN_IN_POLL_MS, SIGN_IN_WAIT_MS } from "../lib/agentSignIn";

// The server's own answers, recorded at v0.4.7 (testdata/agent-sign-in).
function fixture(name: string): { status: number; body: unknown } {
  return JSON.parse(readFileSync(join(process.cwd(), "src/machines/testdata/agent-sign-in", `${name}.json`), "utf8"));
}
function answer(name: string) {
  const f = fixture(name);
  return new Response(JSON.stringify(f.body), { status: f.status });
}
const LOGIN_URL = (fixture("signin-opened").body as { agent: { auth: { sign_in: { login_url: string } } } }).agent.auth.sign_in.login_url;

const build: Target = {
  id: "t-build",
  name: "build",
  kind: "remote",
  host: "build.example.net",
  user: "dev",
  ssh_port: 22,
  purpose: "work",
  relay: "",
  relay_effective: "none",
  allow_provision: true,
  allow_shell: false,
  require_confirmation: true,
  allowed_agent_types: ["claude-code"],
  pinned_host_keys: [],
  health: null,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
} as Target;

interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

// Serves the machine's probe answers in turn (the last one repeats) and
// the sign-in answers in turn.
const aborted = { n: 0 };

function serve({ probes, signIns }: { probes: string[]; signIns: string[] }) {
  const calls: Call[] = [];
  aborted.n = 0;
  let p = 0;
  let s = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).replace("/api/v1", "");
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "POST" && url === "/targets/t-build/probe") {
      const name = probes[Math.min(p++, probes.length - 1)];
      // A probe that never answers until it is cut off.
      if (name === "stall") {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => {
            aborted.n++;
            reject(new DOMException("aborted", "AbortError"));
          }),
        );
      }
      // A probe without the agent.
      if (name === "no-agent") return new Response(JSON.stringify({ health: null, agents: [] }), { status: 200 });
      return answer(name);
    }
    if (method === "POST" && url === "/targets/t-build/agents/claude-code/sign-in") return answer(signIns[Math.min(s++, signIns.length - 1)]);
    if (method === "GET" && url === "/targets") return new Response(JSON.stringify({ targets: [build] }), { status: 200 });
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as typeof fetch;
  return calls;
}

function renderHealth() {
  localStorage.setItem("loomux.token", "tok");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <HealthActions target={build} />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

const probesOf = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/probe")).length;
const tick = (ms = SIGN_IN_POLL_MS) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("Agent sign-in (LOOM-344)", () => {
  const originalFetch = globalThis.fetch;
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    localStorage.clear();
    sessionStorage.clear();
  });

  async function openSignIn() {
    renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    const row = (await screen.findByText("claude-code")).closest("li")!;
    expect(within(row).getByText("installed, signed out")).toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Sign in claude-code" }));
    return screen.findByRole("group", { name: "Signing in claude-code" });
  }

  it("shows the login URL beside the attach command, the hint and the capture command, then reports signed in", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-waiting", "probe-signed-in"], signIns: ["signin-opened"] });
    const panel = await openSignIn();

    expect(calls.find((c) => c.url.endsWith("/sign-in"))?.body).toEqual({ restart: false });
    expect(within(panel).getByText("Loomux opened", { exact: false })).toHaveTextContent("Loomux opened the sign-in for claude-code on build.");
    // The login URL: a link to open, and the whole URL to copy.
    const link = within(panel).getByRole("link", { name: "Open the login page" });
    expect(link).toHaveAttribute("href", LOGIN_URL);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
    expect(within(panel).getByLabelText("Login URL")).toHaveTextContent(LOGIN_URL);
    // The ways to attach: the server's ssh form, then tmux on the machine.
    expect(within(panel).getByLabelText("Attach command, ssh")).toHaveTextContent(
      "ssh dev@build.example.net -t 'tmux -L loomux-apitest attach -t loomux-signin-claude-code'",
    );
    expect(within(panel).getByLabelText("Attach command, on the machine")).toHaveTextContent(
      "tmux -L loomux-apitest attach -t loomux-signin-claude-code",
    );
    expect(within(panel).getByText("The code won't echo as you type it: paste it once, then press Enter.")).toBeInTheDocument();
    expect(within(panel).getByLabelText("Capture command")).toHaveTextContent(
      "tmux -L loomux-apitest capture-pane -p -J -S - -t loomux-signin-claude-code",
    );
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");

    // Still signed out: still waiting, the URL still shown (the probe has none).
    await tick();
    expect(probesOf(calls)).toBe(2);
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
    expect(within(panel).getByLabelText("Login URL")).toHaveTextContent(LOGIN_URL);

    // Signed in: said so, the instructions gone, the list current, no more probes.
    await tick();
    expect(within(panel).getByRole("status")).toHaveTextContent("Signed in: claude-code on build is signed in now.");
    expect(within(panel).queryByLabelText("Login URL")).not.toBeInTheDocument();
    const row = screen.getByText("claude-code").closest("li")!;
    expect(within(row).getByText("installed, 2.1.332 (Claude Code)")).toBeInTheDocument();
    await tick(SIGN_IN_POLL_MS * 3);
    expect(probesOf(calls)).toBe(3);
  });

  it("keeps the login URL out of storage and the console", async () => {
    const logged: unknown[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args) => void logged.push(...args)),
    );
    serve({ probes: ["probe-closed", "probe-signed-in"], signIns: ["signin-opened"] });
    await openSignIn();
    await tick();
    const stored = [localStorage, sessionStorage].flatMap((st) => Object.keys(st).map((k) => st.getItem(k) ?? ""));
    expect(stored.some((v) => v.includes("oauth/authorize"))).toBe(false);
    expect(JSON.stringify(logged.map(String))).not.toContain("oauth/authorize");
    spies.forEach((s) => s.mockRestore());
  });

  it("points at the capture command when the URL couldn't be read", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-reused-no-url"] });
    const panel = await openSignIn();
    expect(within(panel).getByText("Already open:", { exact: false })).toHaveTextContent("Already open: the sign-in for claude-code on build.");
    expect(within(panel).getByText("Loomux couldn't read the login URL yet: the capture command below shows it.")).toBeInTheDocument();
    expect(within(panel).queryByRole("link")).not.toBeInTheDocument();
    expect(within(panel).getByLabelText("Capture command")).toBeInTheDocument();
  });

  it("makes no link of a URL that isn't https", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-opened"] });
    const bad = fixture("signin-opened").body as { agent: { auth: { sign_in: { login_url: string } } } };
    bad.agent.auth.sign_in.login_url = "javascript:alert(1)";
    const fetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/sign-in") ? new Response(JSON.stringify(bad), { status: 200 }) : fetch(input, init),
    ) as typeof fetch;
    const panel = await openSignIn();
    expect(within(panel).queryByRole("link")).not.toBeInTheDocument();
    expect(within(panel).queryByText("javascript:alert(1)")).not.toBeInTheDocument();
  });

  it("reports a failed sign-in and starts it again on request", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-failed"], signIns: ["signin-opened", "signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(within(panel).getByRole("alert")).toHaveTextContent("The sign-in didn't work: the agent's credentials were refused.");
    await user.click(within(panel).getByRole("button", { name: "Start the sign-in again" }));
    expect(calls.filter((c) => c.url.endsWith("/sign-in")).map((c) => c.body)).toEqual([{ restart: false }, { restart: true }]);
  });

  it("starts a new wait after a restart, even for the same session", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-failed", "probe-waiting", "probe-signed-in"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(within(panel).getByRole("alert")).toHaveTextContent("The sign-in didn't work");
    await user.click(within(panel).getByRole("button", { name: "Start the sign-in again" }));
    await screen.findByText(/Waiting for the sign-in to finish/);
    const again = screen.getByRole("group", { name: "Signing in claude-code" });
    expect(within(again).queryByRole("alert")).not.toBeInTheDocument();
    await tick();
    expect(within(again).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
    await tick();
    expect(within(again).getByRole("status")).toHaveTextContent("Signed in: claude-code on build is signed in now.");
    expect(probesOf(calls)).toBe(4);
  });

  it("cuts a stalled probe off at the deadline", async () => {
    const calls = serve({ probes: ["probe-closed", "stall"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(probesOf(calls)).toBe(2);
    await tick(SIGN_IN_WAIT_MS);
    expect(aborted.n).toBe(1);
    expect(within(panel).getByRole("status")).toHaveTextContent("Still waiting: claude-code on build is signed out.");
    expect(within(panel).getByRole("status")).not.toHaveTextContent("the last check failed");
    expect(probesOf(calls)).toBe(2);
  });

  it("keeps the panel and what it knew when a probe doesn't list the agent", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-waiting", "no-agent", "probe-signed-in"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
    // The probe without the agent: the row, the panel and the URL stay.
    await tick();
    expect(probesOf(calls)).toBe(3);
    expect(screen.getByText("claude-code").closest("li")).toContainElement(panel);
    expect(within(panel).getByLabelText("Login URL")).toHaveTextContent(LOGIN_URL);
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
    // And the wait goes on to the end.
    await tick();
    expect(within(panel).getByRole("status")).toHaveTextContent("Signed in: claude-code on build is signed in now.");
  });

  it("keeps an open sign-in through a manual check that doesn't list its agent", async () => {
    const calls = serve({ probes: ["probe-closed", "no-agent", "probe-waiting"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    expect(probesOf(calls)).toBe(2);
    expect(screen.getByText("claude-code").closest("li")).toContainElement(panel);
    expect(within(panel).getByLabelText("Login URL")).toHaveTextContent(LOGIN_URL);
    await tick();
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
  });

  it("names each copy button for its field", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    for (const name of ["Copy Login URL", "Copy Attach command, ssh", "Copy Attach command, on the machine", "Copy Capture command"]) {
      expect(within(panel).getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("doesn't probe from a hidden tab, and stops when the panel goes", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-waiting"], signIns: ["signin-opened"] });
    const view = renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    await user.click(await screen.findByRole("button", { name: "Sign in claude-code" }));
    await screen.findByRole("group", { name: "Signing in claude-code" });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await tick(SIGN_IN_POLL_MS * 3);
    expect(probesOf(calls)).toBe(1);
    visibility.mockRestore();
    await tick();
    expect(probesOf(calls)).toBe(2);
    view.unmount();
    await tick(SIGN_IN_POLL_MS * 3);
    expect(probesOf(calls)).toBe(2);
  });

  it("reports the session closing while still signed out", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(within(panel).getByRole("alert")).toHaveTextContent("The sign-in session closed while claude-code is still signed out.");
  });

  it("says still waiting after the wait, and waits again on request", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-waiting"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick(SIGN_IN_WAIT_MS);
    expect(within(panel).getByRole("status")).toHaveTextContent("Still waiting: claude-code on build is signed out.");
    const probes = probesOf(calls);
    // Every 5 s before the deadline, none at it (as loomuxd), after the list's own.
    expect(probes).toBe(1 + SIGN_IN_WAIT_MS / SIGN_IN_POLL_MS - 1);
    await tick(SIGN_IN_POLL_MS * 2);
    expect(probesOf(calls)).toBe(probes);
    await user.click(within(panel).getByRole("button", { name: "Keep waiting" }));
    await tick();
    expect(probesOf(calls)).toBe(probes + 1);
    expect(within(panel).getByRole("status")).toHaveTextContent("Waiting for the sign-in to finish");
  });

  it("says when the agent is already signed in", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-already-signed-in"] });
    renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    await user.click(await screen.findByRole("button", { name: "Sign in claude-code" }));
    expect(await screen.findByRole("status")).toHaveTextContent("claude-code on build is already signed in (claude.ai): nothing to open.");
  });

  it("offers the sign-in again when a later check finds the agent signed out", async () => {
    const calls = serve({ probes: ["probe-closed", "probe-signed-in", "probe-closed"], signIns: ["signin-opened"] });
    const panel = await openSignIn();
    await tick();
    expect(within(panel).getByRole("status")).toHaveTextContent("Signed in: claude-code on build is signed in now.");
    // Signed out again, found by a manual check.
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    expect(probesOf(calls)).toBe(3);
    const row = screen.getByText("claude-code").closest("li")!;
    expect(await within(row).findByRole("button", { name: "Sign in claude-code" })).toBeInTheDocument();
    expect(within(row).getByText("installed, signed out")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Signing in claude-code" })).not.toBeInTheDocument();
  });

  it("shows the sign-in's answer in the row, without its login URL", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-already-signed-in"] });
    renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    await user.click(await screen.findByRole("button", { name: "Sign in claude-code" }));
    const row = (await screen.findByRole("status")).closest("li")!;
    // The row was signed out; the answer says signed in.
    expect(within(row).getByText("installed, 2.1.332 (Claude Code)")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Sign in claude-code" })).not.toBeInTheDocument();
  });

  it("says why a sign-in couldn't open", async () => {
    serve({ probes: ["probe-closed"], signIns: ["signin-not-installed"] });
    renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    await user.click(await screen.findByRole("button", { name: "Sign in claude-code" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't open the sign-in: the agent's CLI isn't installed on this target");
  });

  it("offers no sign-in to a signed-in or missing agent", async () => {
    serve({ probes: ["probe-signed-in"], signIns: [] });
    renderHealth();
    await user.click(screen.getByRole("button", { name: "Check agents and health" }));
    await screen.findByText("claude-code");
    expect(screen.getByText("codex").closest("li")).toHaveTextContent("not installed");
    expect(screen.queryByRole("button", { name: /^Sign in/ })).not.toBeInTheDocument();
  });
});
