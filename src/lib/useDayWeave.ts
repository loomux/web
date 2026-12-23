import { useEffect, useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { isTerminalDispatch } from "./dispatchTurn";
import { limiter } from "./limit";
import { useApiClient } from "./useApiClient";
import { LIST_REFRESH_MS, useNeedsYou } from "./useNeedsYou";
import { buildWeave, dayBounds, type Weave } from "./weave";

const eventsSlot = limiter(6);
const LIMIT = 60;

function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

// One day's weave (build-plan §8): the conversations that moved that day,
// each one's audit trail (GET /conversations/{id}/events, at most six at
// a time, refetched only when the conversation moves on), turns running
// now, and the knots of what waited on you then: still open, from the
// Inbox's decisions, or ended, from the server's record (LOOM-322).
// ended: false leaves the latter out, for the Inbox's strip, whose every
// knot has a card.
export interface DayWeave {
  weave: Weave | null;
  now: number;
  isLoading: boolean;
  error: unknown;
  // The ended waits couldn't be read, or read again: the day is drawn with
  // those it last read, if any.
  waitsFailed: boolean;
  // Set when some of the day is from before the server's record of waits
  // is complete: from when it is.
  waitsRecordedSince?: number;
}

export function useDayWeave(date: Date, { ended = true }: { ended?: boolean } = {}): DayWeave {
  const apiClient = useApiClient();
  const now = useMinuteClock();
  const day = useMemo(() => dayBounds(date), [date]);
  const isToday = now >= day.start && now < day.end;
  const needsYou = useNeedsYou();

  const list = useQuery({ queryKey: ["conversations"], queryFn: apiClient.listConversations });
  const workspaces = useQuery({ queryKey: ["workspaces"], queryFn: apiClient.listWorkspaces });
  const targets = useQuery({ queryKey: ["targets"], queryFn: apiClient.listTargets });
  // Refreshed on a past day too: what still waits is drawn there as well,
  // and once answered it is only in this record.
  const waits = useQuery({
    queryKey: ["waits", day.start],
    queryFn: () => apiClient.listWaits(new Date(day.start), new Date(day.end)),
    enabled: ended && now >= day.start,
    refetchInterval: LIST_REFRESH_MS,
  });

  const summaries = useMemo(() => list.data?.conversations ?? [], [list.data]);
  const inDay = useMemo(
    () =>
      summaries
        .filter((s) => Date.parse(s.updated_at) >= day.start)
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
        .slice(0, LIMIT),
    [summaries, day.start],
  );

  // updated_at in the key: a conversation that moved on is read again; one
  // that didn't is served from the cache.
  const events = useQueries({
    queries: inDay.map((s) => ({
      queryKey: ["events", s.conversation_id, s.updated_at],
      queryFn: () => eventsSlot(() => apiClient.getConversationEvents(s.conversation_id)),
      staleTime: Infinity,
      retry: false,
    })),
  });

  const runningIds = isToday ? inDay.filter((s) => s.status === "running").map((s) => s.conversation_id) : [];
  const runningDetails = useQueries({
    queries: runningIds.map((id) => ({
      queryKey: ["conversation", id],
      queryFn: () => apiClient.getConversation(id),
      staleTime: 10_000,
      retry: false,
    })),
  });

  const eventsKey = events.map((e) => e.dataUpdatedAt).join(",");
  const runningKey = runningDetails.map((d) => d.dataUpdatedAt).join(",");

  const weave = useMemo(() => {
    if (!list.data || !workspaces.data || !targets.data) return null;
    const eventsById = new Map(inDay.map((s, i) => [s.conversation_id, events[i]?.data?.events] as const));
    const running = new Map<string, { since: number; workspaceId?: string }>();
    runningIds.forEach((id, i) => {
      const detail = runningDetails[i]?.data;
      const turn = detail?.dispatches?.findLast((d) => !isTerminalDispatch(d.status));
      if (!turn) return;
      running.set(id, {
        since: Date.parse(turn.started_at ?? turn.created_at),
        workspaceId: detail?.tasks.findLast((t) => t.kind === "agent")?.workspace_id,
      });
    });
    return buildWeave({
      day,
      now,
      summaries,
      eventsById,
      running,
      // Nothing has waited yet on a day to come.
      decisions: now >= day.start ? [...needsYou.current, ...needsYou.older] : [],
      ended: ended ? (waits.data?.waits ?? []) : [],
      workspaces: workspaces.data.workspaces ?? [],
      targets: targets.data.targets ?? [],
      limit: LIMIT,
    });
    // events/runningDetails are new arrays each render; their keys say when
    // their data changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.data, workspaces.data, targets.data, inDay, eventsKey, runningKey, day, now, needsYou.current, needsYou.older, ended, waits.data]);

  const recordedSince = ended && waits.data ? Date.parse(waits.data.recorded_since) : undefined;

  return {
    now,
    weave,
    isLoading: list.isLoading || workspaces.isLoading || targets.isLoading,
    error: list.error ?? workspaces.error ?? targets.error,
    waitsFailed: ended && waits.isError,
    waitsRecordedSince: recordedSince !== undefined && recordedSince > day.start ? recordedSince : undefined,
  };
}
