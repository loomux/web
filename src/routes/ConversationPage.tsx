import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { MachinePlan } from "../components/MachinePlan";
import { MessageContent } from "../components/MessageContent";
import { Composer } from "../conversation/Composer";
import { HolderBanner, WatchBanner } from "../conversation/HolderBanner";
import { OpenInTerminal } from "../conversation/OpenInTerminal";
import { TaskList } from "../conversation/TaskList";
import { TurnCard } from "../conversation/TurnCard";
import { TurnSteps } from "../conversation/TurnSteps";
import { useConversation, type DisplayMessage } from "../conversation/useConversation";
import { DecisionCard } from "../inbox/DecisionCard";
import type { Confirmation, Dispatch } from "../lib/api";
import { isTerminalDispatch } from "../lib/dispatchTurn";
import { drivingHold } from "../lib/holds";
import type { ConversationDetail, Decision, DecisionKind } from "../lib/needsYou";
import { draftEra, joinDrafts, readDraft, writeDraft } from "../lib/draft";
import { machinePlan, offerAction, offerHeading } from "../lib/offerText";
import { formatRelativeTime } from "../lib/time";
import { useApiClient } from "../lib/useApiClient";
import { useDocumentTitle } from "../lib/useDocumentTitle";
import { stitchFromEvent, type Stitch } from "../lib/weave";
import { Button } from "../ui/Button";
import { BrandTile } from "../ui/Wordmark";
import { Sheet } from "../ui/Sheet";
import { StatusShapeIcon } from "../ui/StatusMark";

// A conversation (build-plan §6 PR 4): the thread, with every decision
// answered in place where it arose (an offer under the reply that made it,
// a failure under the message that started it, an agent's prompt at the
// end), the turn in flight with its steps, attach command and terminal,
// and a composer you can keep writing in while a turn runs. On wide
// screens the conversation's tasks sit beside the thread; narrower, they
// open from the header. The behaviour lives in useConversation.

const RESOLVED: Record<Confirmation["status"], string> = {
  pending: "",
  approved: "Approved",
  denied: "Denied: nothing was run",
  expired: "Expired: nothing was run. Send the request again if you still want it.",
};

const TASK_DECISION: Record<string, DecisionKind> = {
  needs_attention: "prompt",
  awaiting_input: "awaiting",
  human_takeover: "takeover",
};

// Whether the conversation, as last read, has something waiting on the
// user: an open offer, an agent's prompt or wait, a takeover, or a latest
// turn that failed.
function waitingOnUser(history: ConversationDetail, now: number): boolean {
  if (history.confirmations?.some((cf) => cf.status === "pending" && Date.parse(cf.expires_at) > now)) return true;
  const latest = history.tasks.reduce<ConversationDetail["tasks"][number] | undefined>(
    (best, t) => (!best || Date.parse(t.updated_at) >= Date.parse(best.updated_at) ? t : best),
    undefined,
  );
  if (latest && TASK_DECISION[latest.status]) return true;
  // A prompt takes the next message as its answer even when its task isn't the latest.
  if (history.tasks.some((t) => t.status === "needs_attention" && t.attention)) return true;
  const last = history.dispatches?.reduce<Dispatch | undefined>(
    (best, d) => (!best || Date.parse(d.created_at) >= Date.parse(best.created_at) ? d : best),
    undefined,
  );
  return last?.status === "failed" || last?.status === "interrupted";
}

// An offer once it's answered or has expired: what it was and how it
// ended, under the same name as the card it replaces.
function ResolvedOffer({ c }: { c: Confirmation }) {
  const status = c.status;
  const action = offerAction(c);
  const plan = machinePlan(c);
  // A yes refused afterwards says why rather than only that nothing ran.
  const label = status === "denied" && c.status_reason ? `Denied: ${c.status_reason}` : RESOLVED[status];
  return (
    <section aria-label="Confirmation" className="flex flex-col gap-2 rounded-card border border-line bg-surface-2 p-4">
      <p className="font-bold text-ink-2">{offerHeading(c)}</p>
      {plan ? (
        <MachinePlan rows={plan} />
      ) : (
        action && <code className="rounded-md bg-sunken px-2 py-1 font-mono text-sm break-all text-ink-2">{action}</code>
      )}
      <p role="status" className="flex items-center gap-2 font-bold text-ink">
        <StatusShapeIcon shape={status === "approved" ? "check" : "cross"} tone={status === "approved" ? "good" : "muted"} />
        {label}
      </p>
    </section>
  );
}

function Bubble({ m }: { m: DisplayMessage }) {
  const mine = m.role === "user";
  return (
    <div className={`flex gap-2.5 ${mine ? "justify-end" : ""}`}>
      {!mine && (
        <BrandTile className="mt-0.5 size-8" />
      )}
      <div
        className={`min-w-0 max-w-[min(42rem,85%)] rounded-card px-4 py-3 ${
          mine ? "bg-accent text-accent-ink" : "border border-line bg-surface text-ink"
        }`}
      >
        <span className="sr-only">{mine ? "You:" : "Loomux:"}</span>
        <MessageContent role={m.role} text={m.text} />
        {m.createdAt && (
          <time
            dateTime={new Date(m.createdAt).toISOString()}
            title={new Date(m.createdAt).toLocaleString()}
            className={`mt-1 block text-xs ${mine ? "text-right text-accent-ink" : "text-ink-3"}`}
          >
            {formatRelativeTime(m.createdAt)}
          </time>
        )}
      </div>
    </div>
  );
}

// The route's page, keyed by the conversation's id, so opening another
// conversation starts clean: no draft, held message or turn carried over.
export function ConversationRoute() {
  const { id } = useParams<{ id: string }>();
  return <ConversationPage key={id} />;
}

export function ConversationPage() {
  const { id } = useParams<{ id: string }>();
  const conversationId = id ?? null;
  const location = useLocation();
  const c = useConversation(conversationId);
  const [draft, setDraft] = useState(() => readDraft(conversationId));
  // Written here before, so this conversation is real even if the server
  // never got its first message.
  const [hadDraft] = useState(draft !== "");
  const [tasksOpen, setTasksOpen] = useState(false);

  const firstUser = c.messages.find((m) => m.role === "user")?.text;
  const title = firstUser ? firstUser.split("\n")[0] : "New conversation";
  useDocumentTitle(firstUser ? title.slice(0, 60) : "New conversation");

  // An unsent message goes back into the composer, and into its saved draft
  // at once: a refused session has already taken this page away. In front
  // of what was typed since, and not after logging out.
  const giveBack = () => {
    const era = draftEra();
    return (text: string) => {
      if (era !== draftEra()) return;
      writeDraft(conversationId, joinDrafts(text, readDraft(conversationId)));
      setDraft((d) => joinDrafts(text, d));
    };
  };
  const send = (text: string) => {
    // Your own message is always shown, even if you had scrolled up.
    stick.current = true;
    void c.send(text, { onAccepted: () => setDraft(""), onRejected: giveBack() });
  };

  // A message held while a turn ran (principles 6). The server reads the
  // next message as the answer to whatever is waiting (router
  // attention.go parseAnswer: "ok" approves a prompt; confirm.go: any
  // message consumes an offer), so it only goes once the history read
  // after that turn shows nothing waiting. Otherwise it's handed back,
  // unsent, to be sent on purpose after the card is answered.
  const [queued, setQueued] = useState<{ text: string; after: string } | null>(null);
  const [held, setHeld] = useState(false);
  // A held message is only in this page, so it's saved with the draft.
  const unsent = joinDrafts(queued?.text ?? "", draft);
  useEffect(() => writeDraft(conversationId, unsent), [conversationId, unsent]);
  const { send: sendNow, history } = c;
  const settled = queued ? history?.dispatches?.find((d) => d.dispatch_id === queued.after) : undefined;
  const turnSettled = !!settled && isTerminalDispatch(settled.status) && !c.inFlight && !c.sending;
  useEffect(() => {
    if (!queued || !turnSettled || !history) return;
    release(queued.text, waitingOnUser(history, Date.now()));
    // release only reads state setters and sendNow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, turnSettled, history, sendNow]);

  function release(text: string, blocked: boolean) {
    if (blocked) {
      setDraft((d) => joinDrafts(text, d));
      setQueued(null);
      setHeld(true);
      return;
    }
    void sendNow(text, {
      onAccepted: () => setQueued(null),
      onRejected: giveBack(),
    });
  }

  // Keep the end in view as the thread grows, unless the reader has
  // scrolled up to read something: then leave them where they are.
  const endRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastKey = c.messages[c.messages.length - 1]?.key;
  useLayoutEffect(() => {
    if (stick.current) endRef.current?.scrollIntoView?.({ block: "end" });
  }, [lastKey, c.messages.length, c.inFlight, c.stage?.label]);

  const workspaceName = (wid: string | undefined) => (wid ? c.workspaceNameById.get(wid) : undefined);

  // Each turn's steps, from the audit trail (GET /conversations/{id}/events),
  // read again whenever the thread moves on.
  const apiClient = useApiClient();
  const { data: eventsData } = useQuery({
    queryKey: ["events", conversationId, lastKey ?? "", c.inFlight],
    queryFn: () => apiClient.getConversationEvents(conversationId!),
    enabled: !!conversationId && !!c.history,
    retry: false,
  });
  const { data: targetsData } = useQuery({ queryKey: ["targets"], queryFn: apiClient.listTargets });
  const stepsByTurn = new Map<string, Stitch[]>();
  for (const e of eventsData?.events ?? []) {
    if (!e.dispatch_id) continue;
    const st = stitchFromEvent(conversationId!, e, () => "", {
      workspace: workspaceName,
      target: (tid) => targetsData?.targets.find((t) => t.id === tid)?.name,
    });
    if (st) stepsByTurn.set(e.dispatch_id, [...(stepsByTurn.get(e.dispatch_id) ?? []), st]);
  }

  // /conversations/<id>?turn=<dispatch> (a stitch in Today) opens at that turn.
  const [search] = useSearchParams();
  const turnParam = search.get("turn");
  const jumped = useRef<string | null>(null);
  const turnFound = !!turnParam && c.messages.some((m) => m.dispatchId === turnParam);
  useEffect(() => {
    if (!turnParam || !turnFound || jumped.current === turnParam) return;
    jumped.current = turnParam;
    stick.current = false;
    document.getElementById(`turn-${turnParam}`)?.scrollIntoView?.({ block: "center" });
  }, [turnParam, turnFound]);

  // The latest task's own decision (an agent's prompt, a wait for your
  // reply, a takeover), shown at the end until it's answered, and not
  // while a turn is on its way. A prompt an agent is stopped at comes
  // first: the server reads the next message as its answer, before
  // anything else (router Dispatch), so no other card may ask for one.
  const latest = c.attentionTask ?? c.latestTask;
  // A takeover whose holder is known is the banner under the header
  // (LOOM-274), with Take back; the card would only say it again.
  const endKind = latest && !(latest.status === "human_takeover" && drivingHold(latest.hold)) ? TASK_DECISION[latest.status] : undefined;
  const endDecision: Decision | null =
    latest && endKind && c.pendingUser === null && !c.inFlight
      ? {
          key: `task:${latest.id}:${latest.status}@${latest.updated_at}`,
          kind: endKind,
          conversationId: conversationId!,
          since: latest.updated_at,
          workspaceId: latest.workspace_id,
          task: latest,
        }
      : null;

  const answerWith = ({ message, confirmationId }: { message: string; confirmationId?: string }) =>
    void c.send(message, { confirmationId });

  const tasks = c.history?.tasks ?? [];
  const loading = c.historyStatus === "pending";
  const loadFailed = c.historyStatus === "error" && !c.notFound;
  // A new conversation has no history until its first message, so its 404
  // is expected; the New conversation buttons say so in the navigation.
  // Anything else that 404s doesn't exist.
  const fresh = (location.state as { fresh?: boolean } | null)?.fresh === true;
  if (c.notFound && !fresh && !hadDraft && c.messages.length === 0 && !c.sending && !c.inFlight) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-10 md:px-8">
        <h1 className="text-[1.75rem] font-extrabold text-ink">Conversation not found</h1>
        <p className="mt-2 text-ink-2">There's no conversation at this address. It may have been deleted, or the link is wrong.</p>
        <Link to="/" className="mt-4 inline-block font-bold text-accent">
          Go to the inbox
        </Link>
      </div>
    );
  }

  return (
    <>
      {/* Room for the header and the composer at least: with large text on a
          short screen the page scrolls, instead of Send lying under the bar. */}
      <div aria-hidden="true" className="h-60" />
      {/* Fills what the shell's banners (offline, version) and bottom bar leave. */}
      <div className="absolute inset-0 flex min-w-0">
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-start gap-3 border-b border-line bg-surface px-4 py-3 md:px-6">
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-lg font-extrabold text-ink">{title}</h1>
              <p className="flex flex-wrap items-center gap-x-3 text-sm text-ink-2">
                {c.latestWorkspaceName && <span className="min-w-0">workspace: {c.latestWorkspaceName}</span>}
                {c.history && (
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className={`size-2 rounded-full ${c.connected ? "bg-good" : "bg-ink-3"}`} />
                    {c.connected ? "Live" : c.streamRefused ? "Not live" : "Reconnecting…"}
                  </span>
                )}
              </p>
            </div>
            <Button size="sm" className="xl:hidden" onPress={() => setTasksOpen(true)}>
              Tasks ({tasks.length})
            </Button>
          </header>
          {c.holdGroups.map((g) =>
            g.hold ? (
              <HolderBanner key={g.taskId} hold={g.hold} watchers={g.watchers} onTakenBack={() => void c.refetchHistory()} />
            ) : (
              <WatchBanner key={g.taskId} watchers={g.watchers} />
            ),
          )}

          <div
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
            }}
            // relative: keeps the visually hidden labels inside this list; without
            // it they lengthen the page, which then scrolls under the composer.
            className="relative flex-1 overflow-y-auto"
          >
            <div role="log" aria-label="Messages" className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-5 md:px-6">
              {loading && <p className="text-ink-3">Loading the conversation…</p>}
              {loadFailed && (
                <div role="alert" className="rounded-card border border-bad/40 bg-bad-soft p-4">
                  <p className="font-bold text-bad">Couldn't load this conversation.</p>
                  <p className="mt-1 text-sm text-ink-2">Check that Loomux is reachable, then try again.</p>
                  <Button size="sm" className="mt-3" onPress={() => void c.refetchHistory()}>
                    Try again
                  </Button>
                </div>
              )}
              {!loading && !loadFailed && c.messages.length === 0 && (
                <div className="py-10 text-center">
                  <p className="text-lg font-bold text-ink">Start the conversation</p>
                  <p className="mt-1 text-ink-2">Say what you want done and, if it matters, on which machine.</p>
                </div>
              )}

              {c.messages.map((m) => {
                // A pending offer is a decision card, which goes inert by itself
                // at expires_at; an answered one is a record of how it ended.
                const conf = m.confirmation;
                const open = conf?.status === "pending";
                return (
                  <div
                    key={m.key}
                    id={m.role === "user" && m.dispatchId ? `turn-${m.dispatchId}` : undefined}
                    className={`flex flex-col gap-3 ${
                      m.role === "user" && m.dispatchId && m.dispatchId === turnParam ? "-mx-2 rounded-card bg-accent-soft/60 px-2 py-2" : ""
                    }`}
                  >
                    <Bubble m={m} />
                    {m.role === "user" && m.dispatchId && <TurnSteps steps={stepsByTurn.get(m.dispatchId) ?? []} />}
                    {conf && open && (
                      <DecisionCard
                        decision={{ key: `offer:${conf.id}`, kind: "offer", conversationId: conversationId!, since: conf.created_at, confirmation: conf }}
                        workspaceName={workspaceName}
                        answerWith={answerWith}
                        disabled={c.busy}
                        showSource={false}
                      />
                    )}
                    {conf && !open && <ResolvedOffer c={conf} />}
                    {m.failed && (
                      <DecisionCard
                        decision={{
                          key: `failed:${m.failed.dispatch_id}`,
                          kind: "failed",
                          conversationId: conversationId!,
                          since: m.failed.finished_at ?? m.failed.created_at,
                          dispatch: m.failed,
                          retryMessage: m.text,
                        }}
                        workspaceName={workspaceName}
                        answerWith={answerWith}
                        disabled={c.busy}
                        showSource={false}
                      />
                    )}
                  </div>
                );
              })}

              {c.inFlight && c.active && c.stage && (
                <TurnCard active={c.active} stage={c.stage} onCancel={() => void c.cancelActive()} cancelling={c.cancelling} />
              )}

              {endDecision && (
                <DecisionCard decision={endDecision} workspaceName={workspaceName} answerWith={answerWith} disabled={c.sending} showSource={false} />
              )}

              {c.error && (
                <p role="alert" className="text-sm text-bad">
                  {c.error}
                </p>
              )}
              <div ref={endRef} />
            </div>
          </div>

          <Composer
            draft={draft}
            onDraftChange={setDraft}
            sending={c.sending}
            inFlight={c.inFlight}
            queued={queued?.text ?? null}
            held={held}
            onSend={(text) => {
              setHeld(false);
              send(text);
            }}
            onQueue={(text) => {
              if (!c.active) return;
              setHeld(false);
              setQueued({ text, after: c.active.dispatch_id });
              setDraft("");
            }}
            onUnqueue={() => {
              setDraft((d) => joinDrafts(queued?.text ?? "", d));
              setQueued(null);
            }}
            autoFocusKey={`${conversationId}:${c.busy}`}
          />
        </div>

        <aside aria-label="Tasks in this conversation" className="hidden w-80 shrink-0 overflow-y-auto border-l border-line bg-surface px-4 py-4 xl:block">
          <h2 className="mb-1 text-lg font-extrabold text-ink">Tasks</h2>
          {conversationId && <OpenInTerminal conversationId={conversationId} />}
          <TaskList tasks={tasks} workspaceName={(wid) => workspaceName(wid)} />
        </aside>

        <Sheet title="Tasks in this conversation" isOpen={tasksOpen} onOpenChange={setTasksOpen}>
          <div className="max-h-[70svh] overflow-y-auto px-5 pb-2">
            {conversationId && <OpenInTerminal conversationId={conversationId} />}
            <TaskList tasks={tasks} workspaceName={(wid) => workspaceName(wid)} />
          </div>
        </Sheet>
      </div>
    </>
  );
}
