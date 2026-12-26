import { Component, type ReactNode } from "react";
import { api } from "../lib/api";

interface Props {
  children: ReactNode;
  // Clears the error when it changes (the app passes the pathname), so
  // navigating away from a page that threw shows the new page.
  resetKey?: string;
}

interface State {
  hasError: boolean;
  // The page's code couldn't be fetched: reload once Loomux can be reached.
  waiting?: boolean;
  resetKey?: string;
}

// Wraps the lazy-loaded routes. A failed chunk fetch (e.g. a tab left open
// across a redeploy — Vite's content-hashed filenames mean an old chunk
// 404s against the new deployment) throws out of React.lazy with nothing
// else to catch it, which would otherwise unmount the whole app to a blank
// screen. Reloading re-fetches index.html and the current chunk hashes, so
// for that case it reloads by itself, once: a marker in sessionStorage
// stops a loop if the reload doesn't help, and then the button shows.
// It first asks whether Loomux answers: with no connection, a VPN that's off
// or Loomux down, a reload would leave the app for the browser's own error
// page. Until it does, this says so and asks again. The button is for a
// login proxy in front of Loomux whose session ran out: it refuses every
// request, this one too, until the page itself is loaded again.
const reloadMarker = "loomux.chunkReloadAt";
const reloadWindowMs = 10_000;
const retryMs = 5_000;

function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|is not a valid JavaScript MIME type|Unable to preload CSS/i.test(
    message,
  );
}

function reloadedRecently(): boolean {
  try {
    const at = Number(sessionStorage.getItem(reloadMarker));
    return Number.isFinite(at) && Date.now() - at < reloadWindowMs;
  } catch {
    return true; // no storage: never risk a reload loop
  }
}

export class RouteErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, resetKey: this.props.resetKey };

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { hasError: false, waiting: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, waiting: isChunkLoadError(error) && !reloadedRecently() };
  }

  private mounted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  componentDidMount() {
    this.mounted = true;
    window.addEventListener("online", this.reloadWhenReachable);
  }

  componentWillUnmount() {
    this.mounted = false;
    clearTimeout(this.timer);
    window.removeEventListener("online", this.reloadWhenReachable);
  }

  componentDidCatch(error: unknown) {
    console.error("RouteErrorBoundary caught an error:", error);
    void this.reloadWhenReachable();
  }

  reloadWhenReachable = async () => {
    if (!this.state.waiting) return;
    clearTimeout(this.timer);
    const reachable = await api.reachable();
    // Gone elsewhere in the meantime.
    if (!this.mounted || !this.state.waiting) return;
    if (!reachable) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.reloadWhenReachable(), retryMs);
      return;
    }
    try {
      sessionStorage.setItem(reloadMarker, String(Date.now()));
    } catch {
      this.setState({ waiting: false });
      return;
    }
    window.location.reload();
  };

  render() {
    if (this.state.waiting) {
      return (
        <div role="alert" className="flex flex-col items-center gap-3 px-4 py-16 text-center">
          <p className="font-bold text-ink">Waiting for Loomux to load this page.</p>
          <p className="text-ink-2">It opens by itself once Loomux can be reached. If you sign in somewhere before Loomux, reload to sign in there again.</p>
          <button
            onClick={() => window.location.reload()}
            className="min-h-11 rounded-control border border-line px-4 font-bold text-ink hover:bg-surface-2"
          >
            Reload
          </button>
        </div>
      );
    }
    if (this.state.hasError) {
      return (
        <div role="alert" className="flex min-h-svh flex-col items-center justify-center gap-3 bg-ground p-4 text-center">
          <p className="font-bold text-ink">Something went wrong loading this page.</p>
          <p className="text-ink-2">Reloading usually fixes it.</p>
          <button
            onClick={() => window.location.reload()}
            className="min-h-11 rounded-control bg-accent px-4 font-bold text-accent-ink hover:bg-accent-hover"
          >
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
