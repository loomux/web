import { describe, expect, it, vi, afterEach } from "vitest";
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { api, ApiError } from "./api";
import { AuthProvider } from "./auth";
import { useAuth } from "./authContext";
import { useApiClient } from "./useApiClient";

function wrapper({ children }: { children: ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

function useBoth() {
  return { auth: useAuth(), client: useApiClient() };
}

function storageEvent(newValue: string | null) {
  window.dispatchEvent(new StorageEvent("storage", { key: "loomux.token", newValue }));
}

describe("AuthProvider", () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("clears the token on a 401", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "expired"));
    const { result } = renderHook(useBoth, { wrapper });

    await act(async () => {
      await expect(result.current.client.listWorkspaces()).rejects.toThrow();
    });
    expect(result.current.auth.token).toBeNull();
    expect(localStorage.getItem("loomux.token")).toBeNull();
  });

  it("clears saved drafts on log out, but keeps them when the session runs out", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    sessionStorage.setItem("loomux.draft.c1", "half a thought");
    vi.spyOn(api, "logout").mockResolvedValue(undefined);
    const { result } = renderHook(useBoth, { wrapper });
    act(() => result.current.auth.handleUnauthorized("tok-1"));
    expect(sessionStorage.getItem("loomux.draft.c1")).toBe("half a thought");
    act(() => result.current.auth.logout());
    expect(sessionStorage.getItem("loomux.draft.c1")).toBeNull();
  });

  it("clears this tab's drafts when another tab logs out, not when its session ran out", () => {
    localStorage.setItem("loomux.token", "tok-1");
    sessionStorage.setItem("loomux.draft.c1", "half a thought");
    renderHook(useBoth, { wrapper });
    act(() => storageEvent(null));
    expect(sessionStorage.getItem("loomux.draft.c1")).toBe("half a thought");
    localStorage.setItem("loomux.loggedOutAt", "1");
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "loomux.loggedOutAt", newValue: "1" })));
    expect(sessionStorage.getItem("loomux.draft.c1")).toBeNull();
  });

  // A phone that dropped this tab never told it about the log out elsewhere.
  it("clears the drafts of a tab that comes back after a log out in another", () => {
    localStorage.setItem("loomux.token", "tok-2");
    localStorage.setItem("loomux.loggedOutAt", "1700000000000");
    sessionStorage.setItem("loomux.draft.c1", "from before");
    const first = renderHook(useBoth, { wrapper });
    expect(sessionStorage.getItem("loomux.draft.c1")).toBeNull();
    // Only once: what's written since stays over the next reload.
    sessionStorage.setItem("loomux.draft.c1", "since then");
    first.unmount();
    renderHook(useBoth, { wrapper });
    expect(sessionStorage.getItem("loomux.draft.c1")).toBe("since then");
  });

  it("keeps what's written after logging out and in again in the same tab", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    vi.spyOn(api, "logout").mockResolvedValue(undefined);
    const { result, unmount } = renderHook(useBoth, { wrapper });
    act(() => result.current.auth.logout());
    sessionStorage.setItem("loomux.draft.c1", "since then");
    unmount();
    renderHook(useBoth, { wrapper });
    expect(sessionStorage.getItem("loomux.draft.c1")).toBe("since then");
  });

  it("tells other tabs about a log out", () => {
    localStorage.setItem("loomux.token", "tok-1");
    vi.spyOn(api, "logout").mockResolvedValue(undefined);
    const { result } = renderHook(useBoth, { wrapper });
    act(() => result.current.auth.logout());
    expect(localStorage.getItem("loomux.loggedOutAt")).not.toBeNull();
  });

  // A request sent with the old token comes back 401 after logging in
  // again: that mustn't log the new session out.
  it("leaves a newer token alone when an old request gets a 401", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    let reject!: (err: unknown) => void;
    vi.spyOn(api, "listWorkspaces").mockReturnValue(new Promise((_, r) => (reject = r)));
    vi.spyOn(api, "login").mockResolvedValue({ token: "tok-2" });
    const { result } = renderHook(useBoth, { wrapper });

    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.client.listWorkspaces().catch(() => undefined);
    });
    await act(() => result.current.auth.login("hunter2"));
    await act(async () => {
      reject(new ApiError(401, "expired"));
      await pending;
    });

    expect(result.current.auth.token).toBe("tok-2");
    expect(localStorage.getItem("loomux.token")).toBe("tok-2");
  });

  it("leaves a token another tab logged in with alone", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new ApiError(401, "expired"));
    const { result } = renderHook(useBoth, { wrapper });
    const client = result.current.client; // still bound to tok-1

    localStorage.setItem("loomux.token", "tok-2");
    act(() => storageEvent("tok-2"));
    await act(async () => {
      await expect(client.listWorkspaces()).rejects.toThrow();
    });

    expect(result.current.auth.token).toBe("tok-2");
    expect(localStorage.getItem("loomux.token")).toBe("tok-2");
  });

  it("follows a logout in another tab", () => {
    localStorage.setItem("loomux.token", "tok-1");
    const { result } = renderHook(useAuth, { wrapper });

    localStorage.removeItem("loomux.token");
    act(() => storageEvent(null));
    expect(result.current.token).toBeNull();
  });

  it("picks up a login from another tab", () => {
    const { result } = renderHook(useAuth, { wrapper });
    expect(result.current.token).toBeNull();

    localStorage.setItem("loomux.token", "tok-2");
    act(() => storageEvent("tok-2"));
    expect(result.current.token).toBe("tok-2");
  });
});
