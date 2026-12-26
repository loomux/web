import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { api } from "../lib/api";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

function Thrower({ error }: { error: Error }): never {
  throw error;
}

const chunkError = () =>
  new TypeError("Failed to fetch dynamically imported module: https://x/assets/ConversationDetailPage-old.js");

describe("RouteErrorBoundary", () => {
  const reload = vi.fn();
  const originalLocation = window.location;

  beforeEach(() => {
    vi.spyOn(api, "reachable").mockResolvedValue(true);
    sessionStorage.clear();
    reload.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(window, "location", { configurable: true, value: { ...originalLocation, reload } });
  });
  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    vi.restoreAllMocks();
  });

  // A tab left open across a deploy asks for a chunk hash that no longer
  // exists: reload once by itself, so the user never sees an error for it.
  it("reloads once by itself when a lazy chunk fails to load", async () => {
    render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("doesn't loop: a second chunk failure right after the reload shows the button", async () => {
    render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText(/something went wrong/i).length).toBeGreaterThan(0);
  });

  it("doesn't reload by itself for other errors", () => {
    render(<RouteErrorBoundary><Thrower error={new Error("boom")} /></RouteErrorBoundary>);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /reload/i })).toBeInTheDocument();
  });

  // No connection, a VPN that's off, Loomux down: a reload would trade the
  // app for the browser's own error page.
  it("waits until Loomux can be reached, then reloads", async () => {
    const reachable = vi.mocked(api.reachable).mockResolvedValue(false);
    render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
    await waitFor(() => expect(reachable).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert")).toHaveTextContent("Waiting for Loomux to load this page.");
    // Back on a network, but Loomux still doesn't answer.
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(reachable).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();

    reachable.mockResolvedValue(true);
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // A login proxy in front of Loomux (Authentik, Cloudflare Access) whose own
  // session ran out refuses every request until the page itself is reloaded.
  it("offers a reload while it waits", async () => {
    vi.mocked(api.reachable).mockResolvedValue(false);
    render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
    expect(screen.getByRole("alert")).toHaveTextContent("Waiting for Loomux to load this page.");
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks again by itself: a VPN coming up fires no online event", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.reachable).mockResolvedValueOnce(false);
      render(<RouteErrorBoundary><Thrower error={chunkError()} /></RouteErrorBoundary>);
      await act(async () => {});
      expect(reload).not.toHaveBeenCalled();
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("knows Safari's words for a chunk that's gone", async () => {
    render(<RouteErrorBoundary><Thrower error={new TypeError("'text/html' is not a valid JavaScript MIME type.")} /></RouteErrorBoundary>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  // As App wires it: the error screen goes once the user goes elsewhere.
  it("shows the next page after navigating away from one that threw", async () => {
    function Shell() {
      const { pathname } = useLocation();
      return (
        <>
          <Link to="/fine">Elsewhere</Link>
          <RouteErrorBoundary resetKey={pathname}>
            <Routes>
              <Route path="/broken" element={<Thrower error={new Error("boom")} />} />
              <Route path="/fine" element={<p>Fine page</p>} />
            </Routes>
          </RouteErrorBoundary>
        </>
      );
    }
    render(<MemoryRouter initialEntries={["/broken"]}><Shell /></MemoryRouter>);
    expect(screen.getByText(/something went wrong/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(screen.getByText("Fine page")).toBeInTheDocument();
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
  });
});
