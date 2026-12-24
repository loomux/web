// A message being written, kept per conversation for as long as the tab
// lives: a reload, a phone that dropped the page while it was in the
// background, a look at the Inbox or a session that ran out doesn't lose
// it. sessionStorage, so it never outlives the tab; logging out, here or
// in another tab, clears it.
const PREFIX = "loomux.draft.";
// Beside it, the last message that may have reached the server without us
// hearing back, with its idempotency key and workspace_hint (the server
// refuses a key whose request changed): sent again as it was, even after a
// reload, it can't start a second turn.
const SENT = PREFIX + "sent.";

export interface UnansweredSend {
  text: string;
  confirmationId?: string;
  workspaceHint?: string;
  key: string;
}

// Goes up when drafts are cleared: a send that started before that and
// fails after it must not write its text back.
let era = 0;
export const draftEra = () => era;

function read(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function write(key: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // no storage, or it's full: the draft lives in the page only
  }
}

export function readDraft(conversationId: string | null): string {
  return conversationId ? read(PREFIX + conversationId) : "";
}

export function writeDraft(conversationId: string | null, text: string): void {
  if (conversationId) write(PREFIX + conversationId, text);
}

export function readUnansweredSend(conversationId: string): UnansweredSend | null {
  try {
    const v = JSON.parse(read(SENT + conversationId) || "null") as UnansweredSend | null;
    return v && typeof v.text === "string" && typeof v.key === "string" ? v : null;
  } catch {
    return null;
  }
}

export function writeUnansweredSend(conversationId: string, sent: UnansweredSend | null): void {
  write(SENT + conversationId, sent ? JSON.stringify(sent) : "");
}

// The two as one message, the earlier first.
export function joinDrafts(earlier: string, later: string): string {
  return [earlier, later].filter(Boolean).join("\n");
}

export function clearDrafts(): void {
  era++;
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
  } catch {
    // nothing kept
  }
}
