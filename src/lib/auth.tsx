import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "./api";
import { AuthContext } from "./authContext";
import { clearDrafts } from "./draft";

// Token lives in localStorage (not memory-only): a page reload shouldn't
// force re-login, matching the server's own 30-day sliding-expiration
// design intent (loomux-server api/README.md) — see
// docs/design/web-client-design.md "Auth flow" for the full reasoning.
const STORAGE_KEY = "loomux.token";
export const SIGNED_OUT_KEY = "loomux.signedOut";
// When someone last logged out in this browser. The token going away looks
// the same to another tab as a session that ran out; this doesn't, and
// only a log out clears the drafts there.
const LOGGED_OUT_AT_KEY = "loomux.loggedOutAt";

// Clears this tab's drafts if there was a log out it hasn't heard of: the
// phone may have dropped the tab at the time. The last one it knows is
// kept in sessionStorage, beside the drafts.
function followLogOut() {
  try {
    const at = localStorage.getItem(LOGGED_OUT_AT_KEY);
    if (!at || at === sessionStorage.getItem(LOGGED_OUT_AT_KEY)) return;
    clearDrafts();
    sessionStorage.setItem(LOGGED_OUT_AT_KEY, at);
  } catch {
    // no storage, no drafts
  }
}
// This browser's device token (LOOM-151): kept across logouts, since
// it's what lets the server tell this browser's login attempts from a
// stranger's. It's never a session and never skips the password.
export const DEVICE_KEY = "loomux.device";

function readDevice(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => {
    followLogOut();
    return localStorage.getItem(STORAGE_KEY);
  });

  const login = useCallback(async (password: string) => {
    const { token: newToken, device } = await api.login(password, readDevice());
    if (device) {
      try {
        localStorage.setItem(DEVICE_KEY, device);
      } catch {
        // next login just shares the global backoff
      }
    }
    localStorage.setItem(STORAGE_KEY, newToken);
    setToken(newToken);
  }, []);

  const logout = useCallback(() => {
    const current = token;
    localStorage.removeItem(STORAGE_KEY);
    clearDrafts();
    try {
      localStorage.setItem(LOGGED_OUT_AT_KEY, String(Date.now()));
      followLogOut();
    } catch {
      // other tabs keep their drafts until they close
    }
    setToken(null);
    if (current) {
      // Best-effort: revoke server-side too, but the client is logged out
      // either way — a failed revoke shouldn't block or re-show the app.
      void api.logout(current).catch(() => undefined);
    }
  }, [token]);

  // Another tab logged in or out: follow it.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === LOGGED_OUT_AT_KEY) followLogOut();
      if (e.key === STORAGE_KEY || e.key === null) setToken(localStorage.getItem(STORAGE_KEY));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // The server refused the session (expired, or revoked from another
  // device): note it, so the login page can say why it's showing. A 401
  // for a token that's since been replaced (a newer login, here or in
  // another tab) is stale and leaves the new one alone.
  const handleUnauthorized = useCallback((rejected: string) => {
    if (localStorage.getItem(STORAGE_KEY) !== rejected) return;
    localStorage.removeItem(STORAGE_KEY);
    try {
      sessionStorage.setItem(SIGNED_OUT_KEY, "1");
    } catch {
      // the login page just won't explain
    }
    setToken(null);
  }, []);

  const value = useMemo(
    () => ({ token, login, logout, handleUnauthorized }),
    [token, login, logout, handleUnauthorized],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
