import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { openListStream } from "./api";
import { useAuth } from "./authContext";

const LIST = { queryKey: ["conversations"], exact: true };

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
// Events that come while such a read is on its way share the one after it:
// the server sends one per conversation, so a terminal signing out with
// several open is a burst, and a read each would be a burst of list reads.
//
// A server from before the list stream refuses it (404); the list then
// just keeps its refresh.
export function useListStream(): void {
  const { token, handleUnauthorized } = useAuth();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!token) return;
    let reads = 0;
    // The number of the read on its way, 0 for none.
    let current = 0;
    let again = false;
    // The stream went down, or was closed while hidden, since it last opened.
    let dropped = false;
    const read = () => {
      const mine = ++reads;
      current = mine;
      // The page's first list, still on its way, isn't dropped for a new
      // one but joined, and may be from before the change: read again
      // once it's there.
      again = queryClient.getQueryData(LIST.queryKey) === undefined && queryClient.isFetching(LIST) > 0;
      void queryClient.invalidateQueries(LIST).then(() => {
        if (current !== mine) return;
        current = 0;
        if (again) read();
      });
    };
    const close = openListStream(token, {
      onEvent: () => {
        if (current) again = true;
        else read();
      },
      // Always a new read: one from before the connection was lost may
      // never answer. That goes for the page's first list too, which
      // read() alone would join.
      onConnected: (connected) => {
        if (connected) {
          if (dropped && queryClient.getQueryData(LIST.queryKey) === undefined) void queryClient.cancelQueries(LIST);
          read();
        }
        dropped = !connected;
      },
      onUnauthorized: () => handleUnauthorized(token),
    });
    return () => {
      current = -1;
      close();
    };
  }, [token, handleUnauthorized, queryClient]);
}
