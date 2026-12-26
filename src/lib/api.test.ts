import { describe, expect, it, vi, afterEach } from "vitest";
import { api, ApiError, normalizeStatus, openConversationStream, type StreamEvent } from "./api";

type SSEOptions = { onmessage: (msg: { event: string; data: string }) => void };
const sse = vi.hoisted(() => ({ options: null as SSEOptions | null, onUrl: null as ((url: string) => void) | null }));
vi.mock("@microsoft/fetch-event-source", () => ({
  fetchEventSource: (url: string, options: SSEOptions) => {
    sse.options = options;
    sse.onUrl?.(url);
    return new Promise(() => {});
  },
}));

describe("api", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("returns parsed JSON on success", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ token: "abc123" }), { status: 200 }),
    );

    const result = await api.login("hunter2");

    expect(result).toEqual({ token: "abc123" });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/v1/login",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("throws ApiError with the server's error message on failure", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid password" }), {
        status: 401,
      }),
    );

    await expect(api.login("wrong")).rejects.toMatchObject(
      new ApiError(401, "invalid password"),
    );
  });

  it("reads the machine-readable code beside the message (API v1)", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "a turn is already running", code: "conversation_busy", dispatch_id: "d1" }), {
        status: 409,
      }),
    );

    const err = await api.dispatch("t", "c1", "hi").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, message: "a turn is already running", code: "conversation_busy", dispatchId: "d1" });
  });

  it("leaves code unset for a pre-1.0 server's error body", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "not found" }), { status: 404 }),
    );

    const err = await api.getDispatch("t", "d1").catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 404, message: "not found" });
    expect((err as ApiError).code).toBeUndefined();
  });

  it("falls back to statusText when the error body isn't JSON", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("not json", { status: 500, statusText: "Server Error" }),
    );

    await expect(api.getVersion()).rejects.toMatchObject({ status: 500, message: "Server Error" });
  });

  // A proxy answers for a Loomux that's down, in HTML; over HTTP/2 there's
  // no status text either.
  it.each([502, 503, 504])("says Loomux isn't answering for a proxy's %i", async (status) => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("<h1>Bad Gateway</h1>", { status, statusText: "Bad Gateway" }));
    await expect(api.getVersion()).rejects.toMatchObject({ status, message: `Loomux isn't answering (HTTP ${status})` });
  });

  it("tells a proxy's answer from Loomux's own", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response("<h1>down</h1>", { status: 503 })).mockResolvedValueOnce(new Response(JSON.stringify({ error: "no master key" }), { status: 503 }));
    await expect(api.getVersion()).rejects.toMatchObject({ status: 503, fromLoomux: false });
    await expect(api.getVersion()).rejects.toMatchObject({ status: 503, fromLoomux: true });
  });

  it("names the status when there's no text for it", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("", { status: 500 }));
    await expect(api.getVersion()).rejects.toMatchObject({ status: 500, message: "HTTP 500" });
  });

  it("says Loomux can't be reached instead of the browser's words", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const err = await api.getVersion().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe("Loomux can't be reached");
  });

  it("says whether Loomux answers right now", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 200 })).mockResolvedValueOnce(new Response("", { status: 502 })).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect([await api.reachable(), await api.reachable(), await api.reachable()]).toEqual([true, false, false]);
  });

  it("leaves a cancelled request alone", async () => {
    const aborted = new DOMException("aborted", "AbortError");
    globalThis.fetch = vi.fn().mockRejectedValue(aborted);
    await expect(api.getVersion()).rejects.toBe(aborted);
  });

  it("sends the Authorization header for token-scoped calls", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ workspaces: [] }), { status: 200 }),
    );

    await api.listWorkspaces("my-token");

    const [, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    const headers = init.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer my-token");
  });

  // Task statuses: pre-1.0 servers spell them in kebab-case, API v1 in
  // snake_case. Whichever the server sends, the client sees snake_case.
  describe("status normalisation", () => {
    it("turns either spelling into snake_case", () => {
      expect(normalizeStatus("awaiting-input")).toBe("awaiting_input");
      expect(normalizeStatus("needs-attention")).toBe("needs_attention");
      expect(normalizeStatus("human-takeover")).toBe("human_takeover");
      expect(normalizeStatus("awaiting_input")).toBe("awaiting_input");
      expect(normalizeStatus("running")).toBe("running");
    });

    it.each([["awaiting-input"], ["awaiting_input"]])("listConversations reads %s as awaiting_input", async (status) => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ conversations: [{ conversation_id: "c1", workspace_id: "w1", status, updated_at: "x" }] }),
          { status: 200 },
        ),
      );
      const res = await api.listConversations("t");
      expect(res.conversations[0].status).toBe("awaiting_input");
    });

    it.each([["needs-attention"], ["needs_attention"]])("getConversation reads a task's %s as needs_attention", async (status) => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            conversation_id: "c1",
            tasks: [{ id: "t1", workspace_id: "w1", kind: "agent", agent_type: "a", status, created_at: "x", updated_at: "x" }],
            messages: [],
          }),
          { status: 200 },
        ),
      );
      const res = await api.getConversation("t", "c1");
      expect(res.tasks[0].status).toBe("needs_attention");
      expect(res.messages).toEqual([]);
    });

    it.each([["human-takeover"], ["human_takeover"]])("the stream reads a task_update's %s as human_takeover", (status) => {
      const events: StreamEvent[] = [];
      const stop = openConversationStream("t", "c1", {
        onEvent: (e) => events.push(e),
        onConnected: () => {},
        onUnauthorized: () => {},
      });
      sse.options!.onmessage({
        event: "task_update",
        data: JSON.stringify({ task_id: "t1", workspace_id: "w1", status, updated_at: "x" }),
      });
      stop();
      expect(events).toEqual([
        { type: "task_update", data: { task_id: "t1", workspace_id: "w1", status: "human_takeover", updated_at: "x" } },
      ]);
    });
  });

  // The contract with loomux/server's api/server.go route table: each
  // client function's method and path. A path or method drifting from
  // the server shows up here, not in production.
  it.each([
    ["login", () => api.login("p"), "POST", "/api/v1/login"],
    ["logout", () => api.logout("t"), "POST", "/api/v1/logout"],
    ["dispatch", () => api.dispatch("t", "c1", "hi"), "POST", "/api/v1/dispatch"],
    ["listWorkspaces", () => api.listWorkspaces("t"), "GET", "/api/v1/workspaces"],
    ["deleteWorkspace", () => api.deleteWorkspace("t", "w1"), "DELETE", "/api/v1/workspaces/w1"],
    ["setWorkspaceStatus", () => api.setWorkspaceStatus("t", "w1", "archived"), "PATCH", "/api/v1/workspaces/w1"],
    ["listConversations", () => api.listConversations("t"), "GET", "/api/v1/conversations"],
    ["getConversation", () => api.getConversation("t", "c1"), "GET", "/api/v1/conversations/c1"],
    ["getDispatch", () => api.getDispatch("t", "d1"), "GET", "/api/v1/dispatches/d1"],
    ["cancelDispatch", () => api.cancelDispatch("t", "d1"), "POST", "/api/v1/dispatches/d1/cancel"],
    ["listTargets", () => api.listTargets("t"), "GET", "/api/v1/targets"],
    ["createTarget", () => api.createTarget("t", { name: "n", kind: "local" } as never), "POST", "/api/v1/targets"],
    ["updateTarget", () => api.updateTarget("t", "x1", { name: "n", kind: "local" } as never), "PUT", "/api/v1/targets/x1"],
    ["deleteTarget", () => api.deleteTarget("t", "x1"), "DELETE", "/api/v1/targets/x1"],
    ["listCredentials", () => api.listCredentials("t"), "GET", "/api/v1/credentials"],
    ["createCredential", () => api.createCredential("t", { name: "N", value: "v" }), "POST", "/api/v1/credentials"],
    ["setCredentialValue", () => api.setCredentialValue("t", "k1", "v"), "PUT", "/api/v1/credentials/k1/value"],
    ["deleteCredential", () => api.deleteCredential("t", "k1"), "DELETE", "/api/v1/credentials/k1"],
    ["getAttachInfo", () => api.getAttachInfo("t", "task1"), "GET", "/api/v1/tasks/task1/attach-info"],
    ["releaseTask", () => api.releaseTask("t", "task1"), "POST", "/api/v1/tasks/task1/release"],
    ["getVersion", () => api.getVersion(), "GET", "/api/v1/version"],
    ["reachable", () => api.reachable(), "GET", "/api/v1/version"],
    [
      "listWaits",
      () => api.listWaits("t", new Date("2026-12-21T22:00:00Z"), new Date("2026-12-22T22:00:00Z")),
      "GET",
      "/api/v1/waits?from=2026-12-21T22%3A00%3A00.000Z&to=2026-12-22T22%3A00%3A00.000Z",
    ],
    ["getWebVersion", () => api.getWebVersion("t"), "GET", "/api/v1/web/version"],
    ["updateWeb", () => api.updateWeb("t"), "POST", "/api/v1/web/update"],
    ["rollbackWeb", () => api.rollbackWeb("t"), "POST", "/api/v1/web/rollback"],
    ["getTaskTranscript", () => api.getTaskTranscript("t", "task1"), "GET", "/api/v1/tasks/task1/transcript"],
    ["getConversationEvents", () => api.getConversationEvents("t", "c1"), "GET", "/api/v1/conversations/c1/events"],
    ["scanHostKey", () => api.scanHostKey("t", "x1"), "POST", "/api/v1/targets/x1/scan-host-key"],
    ["pinHostKey", () => api.pinHostKey("t", "x1", "SHA256:a"), "POST", "/api/v1/targets/x1/pin"],
    ["unpinHostKey", () => api.unpinHostKey("t", "x1"), "DELETE", "/api/v1/targets/x1/pin"],
    ["testTarget", () => api.testTarget("t", "x1"), "POST", "/api/v1/targets/x1/test"],
    ["probeTarget", () => api.probeTarget("t", "x1"), "POST", "/api/v1/targets/x1/probe"],
    ["signInAgent", () => api.signInAgent("t", "x1", "claude-code"), "POST", "/api/v1/targets/x1/agents/claude-code/sign-in"],
    ["listSessions", () => api.listSessions("t"), "GET", "/api/v1/sessions"],
    ["deleteSession", () => api.deleteSession("t", "s1"), "DELETE", "/api/v1/sessions/s1"],
    ["linkSession", () => api.linkSession("t", { token_hash: "0".repeat(64), label: "laptop", client_kind: "tui" }), "POST", "/api/v1/sessions"],
    ["getDeepHealth", () => api.getDeepHealth("t"), "GET", "/api/v1/health/deep"],
    ["getTaskPane", () => api.getTaskPane("t", "task1"), "GET", "/api/v1/tasks/task1/pane"],
    ["listSSHKeys", () => api.listSSHKeys("t"), "GET", "/api/v1/ssh-keys"],
    ["createSSHKey", () => api.createSSHKey("t", "k"), "POST", "/api/v1/ssh-keys"],
    ["deleteSSHKey", () => api.deleteSSHKey("t", "k1"), "DELETE", "/api/v1/ssh-keys/k1"],
    ["migrateSSH", () => api.migrateSSH("t", "x1", { dry_run: true }).catch(() => undefined), "POST", "/api/v1/targets/x1/migrate-ssh"],
    ["getRouterSettings", () => api.getRouterSettings("t"), "GET", "/api/v1/settings/router"],
    ["setRouterTier", () => api.setRouterTier("t", "primary", { base_url: "u", model: "m" }), "PUT", "/api/v1/settings/router/primary"],
    ["clearRouterTier", () => api.clearRouterTier("t", "escalation"), "DELETE", "/api/v1/settings/router/escalation"],
    ["testRouterTier", () => api.testRouterTier("t", "primary"), "POST", "/api/v1/settings/router/primary/test"],
    ["listRouterModels", () => api.listRouterModels("t", "primary", {}), "POST", "/api/v1/settings/router/primary/models"],
    ["listRouterSettingsChanges", () => api.listRouterSettingsChanges("t"), "GET", "/api/v1/settings/router/audit?limit=20"],
    ["getTarget", () => api.getTarget("t", "x1"), "GET", "/api/v1/targets/x1"],
    ["createMachine", () => api.createMachine("t", { name: "m", plugin: { id: "p1" } }), "POST", "/api/v1/targets"],
    ["startMachine", () => api.startMachine("t", "x1"), "POST", "/api/v1/targets/x1/start"],
    ["stopMachine", () => api.stopMachine("t", "x1"), "POST", "/api/v1/targets/x1/stop"],
    ["recreateMachine", () => api.recreateMachine("t", "x1"), "POST", "/api/v1/targets/x1/recreate"],
    ["listAvailablePlugins", () => api.listAvailablePlugins("t"), "GET", "/api/v1/plugins/available"],
    ["listPlugins", () => api.listPlugins("t"), "GET", "/api/v1/plugins"],
    ["getPlugin", () => api.getPlugin("t", "p1"), "GET", "/api/v1/plugins/p1"],
    ["installPlugin", () => api.installPlugin("t", { plugin: "kubernetes", source: "socket", label: "k", config: {} }), "POST", "/api/v1/plugins"],
    ["setPluginConfig", () => api.setPluginConfig("t", "p1", {}), "PUT", "/api/v1/plugins/p1/config"],
    ["pluginAction", () => api.pluginAction("t", "p1", "check"), "POST", "/api/v1/plugins/p1/check"],
    ["uninstallPlugin", () => api.uninstallPlugin("t", "p1", "keep"), "DELETE", "/api/v1/plugins/p1?targets=keep"],
    ["describeMachines", () => api.describeMachines("t", "p1"), "GET", "/api/v1/plugins/p1/targets"],
  ] as const)("%s calls %s %s", async (_name, call, method, path) => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    await call();
    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(path);
    expect((init?.method ?? "GET").toUpperCase()).toBe(method);
  });

  // LOOM-167: an id is one path segment, whatever it holds.
  const odd = "a/b?c#d%e";
  const enc = "a%2Fb%3Fc%23d%25e";
  it.each([
    ["deleteWorkspace", () => api.deleteWorkspace("t", odd), `/api/v1/workspaces/${enc}`],
    ["setWorkspaceStatus", () => api.setWorkspaceStatus("t", odd, "archived"), `/api/v1/workspaces/${enc}`],
    ["getConversation", () => api.getConversation("t", odd), `/api/v1/conversations/${enc}`],
    ["getDispatch", () => api.getDispatch("t", odd), `/api/v1/dispatches/${enc}`],
    ["cancelDispatch", () => api.cancelDispatch("t", odd), `/api/v1/dispatches/${enc}/cancel`],
    ["updateTarget", () => api.updateTarget("t", odd, { name: "n", kind: "local" } as never), `/api/v1/targets/${enc}`],
    ["deleteTarget", () => api.deleteTarget("t", odd), `/api/v1/targets/${enc}`],
    ["setCredentialValue", () => api.setCredentialValue("t", odd, "v"), `/api/v1/credentials/${enc}/value`],
    ["deleteCredential", () => api.deleteCredential("t", odd), `/api/v1/credentials/${enc}`],
    ["getAttachInfo", () => api.getAttachInfo("t", odd), `/api/v1/tasks/${enc}/attach-info`],
    ["releaseTask", () => api.releaseTask("t", odd), `/api/v1/tasks/${enc}/release`],
    ["getTaskTranscript", () => api.getTaskTranscript("t", odd), `/api/v1/tasks/${enc}/transcript`],
    ["getConversationEvents", () => api.getConversationEvents("t", odd), `/api/v1/conversations/${enc}/events`],
    ["scanHostKey", () => api.scanHostKey("t", odd), `/api/v1/targets/${enc}/scan-host-key`],
    ["pinHostKey", () => api.pinHostKey("t", odd, "SHA256:a"), `/api/v1/targets/${enc}/pin`],
    ["unpinHostKey", () => api.unpinHostKey("t", odd), `/api/v1/targets/${enc}/pin`],
    ["testTarget", () => api.testTarget("t", odd), `/api/v1/targets/${enc}/test`],
    ["probeTarget", () => api.probeTarget("t", odd), `/api/v1/targets/${enc}/probe`],
    ["signInAgent", () => api.signInAgent("t", odd, odd), `/api/v1/targets/${enc}/agents/${enc}/sign-in`],
    ["deleteSession", () => api.deleteSession("t", odd), `/api/v1/sessions/${enc}`],
    ["getTaskPane", () => api.getTaskPane("t", odd), `/api/v1/tasks/${enc}/pane`],
    ["deleteSSHKey", () => api.deleteSSHKey("t", odd), `/api/v1/ssh-keys/${enc}`],
    ["migrateSSH", () => api.migrateSSH("t", odd, { dry_run: true }).catch(() => undefined), `/api/v1/targets/${enc}/migrate-ssh`],
    ["setRouterTier", () => api.setRouterTier("t", odd, { base_url: "u", model: "m" }), `/api/v1/settings/router/${enc}`],
    ["clearRouterTier", () => api.clearRouterTier("t", odd), `/api/v1/settings/router/${enc}`],
    ["testRouterTier", () => api.testRouterTier("t", odd), `/api/v1/settings/router/${enc}/test`],
    ["getTarget", () => api.getTarget("t", odd), `/api/v1/targets/${enc}`],
    ["startMachine", () => api.startMachine("t", odd), `/api/v1/targets/${enc}/start`],
    ["recreateMachine", () => api.recreateMachine("t", odd), `/api/v1/targets/${enc}/recreate`],
    ["getPlugin", () => api.getPlugin("t", odd), `/api/v1/plugins/${enc}`],
    ["setPluginConfig", () => api.setPluginConfig("t", odd, {}), `/api/v1/plugins/${enc}/config`],
    ["pluginAction", () => api.pluginAction("t", odd, "enable"), `/api/v1/plugins/${enc}/enable`],
    ["uninstallPlugin", () => api.uninstallPlugin("t", odd), `/api/v1/plugins/${enc}`],
    ["describeMachines", () => api.describeMachines("t", odd), `/api/v1/plugins/${enc}/targets`],
  ] as const)("%s encodes the id", async (_name, call, path) => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    await call();
    const [url] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(path);
  });

  it("the stream encodes the conversation id", () => {
    let url = "";
    sse.onUrl = (u) => (url = u);
    const stop = openConversationStream("t", odd, { onEvent: () => {}, onConnected: () => {}, onUnauthorized: () => {} });
    stop();
    sse.onUrl = null;
    expect(url).toBe(`/api/v1/conversations/${enc}/stream`);
  });

  it("covers every client function", () => {
    // A new function needs a row above.
    expect(Object.keys(api).sort()).toEqual(
      [
        "cancelDispatch", "createCredential", "createTarget", "deleteCredential", "deleteTarget", "deleteWorkspace",
        "dispatch", "getAttachInfo", "releaseTask", "getConversation", "getDispatch", "getVersion", "reachable", "getWebVersion", "listConversations",
        "listCredentials", "listTargets", "listWorkspaces", "login", "logout", "rollbackWeb", "setCredentialValue",
        "setWorkspaceStatus", "updateTarget", "updateWeb",
        "getTaskTranscript", "getConversationEvents", "listWaits", "scanHostKey", "pinHostKey", "unpinHostKey", "testTarget",
        "probeTarget", "signInAgent", "listSessions", "deleteSession", "linkSession", "getDeepHealth", "getTaskPane",
        "listSSHKeys", "createSSHKey", "deleteSSHKey", "migrateSSH",
        "getRouterSettings", "setRouterTier", "clearRouterTier", "testRouterTier", "listRouterSettingsChanges", "listRouterModels",
        "getTarget", "createMachine", "startMachine", "stopMachine", "recreateMachine", "listAvailablePlugins", "listPlugins", "getPlugin",
        "installPlugin", "setPluginConfig", "pluginAction", "uninstallPlugin", "describeMachines",
      ].sort(),
    );
  });
});

// LOOM-322: Today asks for the waits that ended; an older server has no
// record of them, which is not a failure.
describe("listWaits", () => {
  afterEach(() => vi.restoreAllMocks());
  const list = () => api.listWaits("t", new Date(0), new Date(1));

  it.each([[404], [501]])("is null from a server without the record (%i)", async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "no" }), { status }));
    await expect(list()).resolves.toBeNull();
  });

  it("fails on any other error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "boom" }), { status: 500 }));
    await expect(list()).rejects.toMatchObject({ status: 500 });
  });
});

// LOOM-273: the link page approves a terminal's session by its token's
// hash. The body is exactly what the server takes; the token is never in it.
describe("linkSession", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts the hash, label and kind with the web's token, and returns the new session", async () => {
    const created = { id: "s-new", created_at: "2026-11-20T00:00:00Z", last_used_at: "2026-11-20T00:00:00Z", label: "laptop", client_kind: "tui", current: false };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(created), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = { token_hash: "a".repeat(64), label: "laptop", client_kind: "tui" as const };
    await expect(api.linkSession("web-token", body)).resolves.toEqual(created);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/v1/sessions");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual(body);
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer web-token");
    vi.unstubAllGlobals();
  });

  it("throws the server's 409 for a hash that already has a session", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "a session already exists for this token" }), { status: 409 })));
    await expect(api.linkSession("t", { token_hash: "a".repeat(64), label: "", client_kind: "tui" })).rejects.toMatchObject({ status: 409 });
    vi.unstubAllGlobals();
  });
});

// LOOM-138: migrate-ssh answers a plan it couldn't apply (409), or one
// whose test failed and was rolled back (502), with its own body: those
// come back as results, not errors. Anything else is an ApiError.
describe("migrateSSH", () => {
  const plan = { target_id: "x1", dry_run: false, can_apply: false, problems: ["ProxyJump"], plan: { host: "h", ssh_port: 22, user: "u", ssh_proxy: "none", key: null, host_keys: [] }, applied: false, rolled_back: false, test: null, target: null };
  it.each([200, 409, 502])("returns the body on %i", async (status) => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(plan), { status }));
    const r = await api.migrateSSH("t", "x1", { dry_run: false });
    expect(r.status).toBe(status);
    expect(r.result.problems).toEqual(["ProxyJump"]);
  });
  it("returns the body of a 500 that carries one", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...plan, problems: ["could not be put back"] }), { status: 500 }));
    const r = await api.migrateSSH("t", "x1", { dry_run: false });
    expect(r.status).toBe(500);
  });
  it("throws on a 502 {error} (the SSH config couldn't be read)", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "could not read the SSH config" }), { status: 502 }));
    await expect(api.migrateSSH("t", "x1", { dry_run: true })).rejects.toMatchObject({ status: 502 });
  });
  it("throws on an {error} answer", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "another target is being migrated" }), { status: 409 }));
    await expect(api.migrateSSH("t", "x1", { dry_run: false })).rejects.toMatchObject({ status: 409, message: "another target is being migrated" });
  });
});


// LOOM-274: Take back is a release with no hold id (loomux/server
// LOOM-264): it ends whoever holds the task, so it never names a hold.
describe("releaseTask", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts an empty body with the token and reads the task's status after", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ task_id: "task1", status: "awaiting-input", hold: { id: "h1", ended_reason: "taken_back" } }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await api.releaseTask("tok", "task1");
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({});
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
    expect(res.status).toBe("awaiting_input");
    expect(res.hold?.ended_reason).toBe("taken_back");
  });

  it("throws detach_failed when the holder couldn't be detached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "couldn't detach", code: "detach_failed" }), { status: 502 })),
    );
    await expect(api.releaseTask("t", "task1")).rejects.toMatchObject({ status: 502, code: "detach_failed" });
  });
});

// LOOM-274: the stream's task_hold (loomux/server LOOM-267) says a task
// was taken, taken from its holder, or given back. LOOM-275: and a
// watcher coming or going (watch_holds, LOOM-271).
describe("the stream's task_hold", () => {
  it("is passed on as it came, watch holds and all", () => {
    const events: StreamEvent[] = [];
    const watch = {
      id: "w1", task_id: "t1", session_id: "s1", client_kind: "tui", client_label: "laptop",
      mode: "watch", prev_status: "running", ttl_seconds: 45,
      acquired_at: "2026-11-20T13:02:00Z", renewed_at: "2026-11-20T13:02:30Z", expires_at: "2026-11-20T13:03:15Z",
    };
    const stop = openConversationStream("t", "c1", { onEvent: (e) => events.push(e), onConnected: () => {}, onUnauthorized: () => {} });
    sse.options!.onmessage({ event: "task_hold", data: JSON.stringify({ task_id: "t1", hold: null, watch_holds: [watch] }) });
    stop();
    expect(events).toEqual([{ type: "task_hold", data: { task_id: "t1", hold: null, watch_holds: [watch] } }]);
  });
});
