import type { TaskHold } from "./api";

// Holds (loomux/server LOOM-264/267, docs/design/tui-client-design.md
// "Server awareness: holds"): who drives a task from a terminal, in the
// words every screen uses for it.

const HOLDER: Record<string, string> = {
  tui: "the terminal",
  web: "the web",
  app: "the app",
};

// "the terminal on laptop": the same words as the server's refusal of a
// message to a held conversation (router HeldError), so the two agree.
export function holderName(kind: string, label: string): string {
  const who = HOLDER[kind] ?? "a client";
  return label ? `${who} on ${label}` : who;
}

// The hold a person drives the task with, or null: nobody holds it, the
// server is from before holds, the hold has ended, or it's a read-only
// watch (automation keeps typing under one).
export function drivingHold(h: TaskHold | null | undefined): TaskHold | null {
  if (!h || h.ended_at || h.mode === "watch") return null;
  return h;
}

// Read-only watchers (loomux/server LOOM-271), oldest first: only the
// active watch holds, never a drive hold. [] for none, an older server
// (no field) or a task nobody watches.
export function watchHolds(holds: TaskHold[] | null | undefined): TaskHold[] {
  return (holds ?? []).filter((h) => !h.ended_at && h.mode === "watch");
}

// "1 watcher" / "2 watchers", for a list row's count.
export function watchersLabel(n: number): string {
  return `${n} ${n === 1 ? "watcher" : "watchers"}`;
}

// "Watched from the terminal on laptop", and for several watchers
// "Watched from X and Y" or "Watched from X, Y and Z": every watcher is
// named, so a watch from a device you don't know is never hidden behind a
// count. "" for none.
export function watchedFrom(holds: TaskHold[]): string {
  if (holds.length === 0) return "";
  const names = holds.map((h) => holderName(h.client_kind, h.client_label));
  if (names.length === 1) return `Watched from ${names[0]}`;
  return `Watched from ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// "14:02" for a hold taken today, "18 Nov, 09:30" before that.
export function heldSince(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return `${at.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

const CLIENT: Record<string, string> = {
  tui: "loomux TUI",
  web: "Web",
  app: "App",
};

// A session's client, for the devices list ("loomux TUI · laptop"); ""
// when the server doesn't say (older servers, older sessions).
export function clientName(kind: string | undefined): string {
  return (kind && CLIENT[kind]) || "";
}
