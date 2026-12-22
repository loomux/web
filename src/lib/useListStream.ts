import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { openListStream } from "./api";
import { useAuth } from "./authContext";

// Keeps the conversation list current while a screen shows its rows
// (LOOM-323): one stream for them all (GET /stream) says when a holder or
// a watcher comes or goes, and the list is read again then, rather than
// on its next 15 s refresh.
//
// The list is read again, not patched from the event, so a refresh that
// was already on its way with older rows is dropped instead of undoing
// the change. It is also read when the stream opens: the stream says only
// what changes after that, not what changed while the tab was hidden or
// the connection down.
//
// A server from before the list stream refuses it (404); the list then
// just keeps its refresh.
export function useListStream(): void {
  const { token, handleUnauthorized } = useAuth();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!token) return;
    const read = () => queryClient.invalidateQueries({ queryKey: ["conversations"], exact: true });
    const refresh = () => {
      // The first list, still on its way, isn't dropped for a new one but
      // joined: once it's there, read again.
      const first = queryClient.getQueryData(["conversations"]) === undefined;
      const done = read();
      if (first) void done.then(read);
    };
    return openListStream(token, {
      onEvent: refresh,
      onConnected: (connected) => {
        if (connected) refresh();
      },
      onUnauthorized: () => handleUnauthorized(token),
    });
  }, [token, handleUnauthorized, queryClient]);
}
