import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ApiError, type AgentSignInResult, type Target, type TargetAgent } from "../lib/api";
import {
  attachChoices,
  isSignedIn,
  judgeSignIn,
  needsSignIn,
  SIGN_IN_POLL_MS,
  SIGN_IN_WAIT_MS,
  stateWords,
  type SignInOutcome,
} from "../lib/agentSignIn";
import { useApiClient } from "../lib/useApiClient";
import { Button } from "../ui/Button";
import { CopyText } from "../ui/CopyText";

const PROBLEM_WORDS: Record<string, string> = {
  expired: "the sign-in expired",
  invalid_credentials: "the agent's credentials were refused",
  signed_out: "the agent is still signed out",
};

// "Sign in" for one agent on a machine (LOOM-344): opens the agent CLI's
// own login in a tmux session there (server LOOM-316), then shows how to
// finish it: the login URL to open or copy (LOOM-317), the attach command,
// the hint that the pasted code won't echo, and the capture command as the
// fallback; and re-checks the agent until the sign-in shows. onAgents gets
// every re-check's agents, so the list beside it stays current.
//
// The login URL lives in this component's state only: never stored, never
// logged, like the server keeps it.
export function AgentSignIn({
  target,
  agent,
  onAgents,
}: {
  target: Target;
  agent: TargetAgent;
  onAgents: (agents: TargetAgent[]) => void;
}) {
  const apiClient = useApiClient();
  const [result, setResult] = useState<AgentSignInResult | null>(null);
  const open = useMutation({
    mutationFn: (restart: boolean) => apiClient.signInAgent(target.id, agent.agent_type, restart),
    onSuccess: setResult,
  });

  const error = open.isError && (
    <p role="alert" className="basis-full text-sm text-bad">
      {open.error instanceof ApiError && open.error.status === 501
        ? "This server can't open agent sign-ins."
        : `Couldn't open the sign-in: ${(open.error as Error).message}`}
    </p>
  );

  if (!result) {
    if (!needsSignIn(agent)) return null;
    return (
      <>
        <Button
          size="sm"
          isDisabled={open.isPending}
          isPending={open.isPending}
          pendingLabel="Opening…"
          aria-label={`Sign in ${agent.agent_type}`}
          onPress={() => open.mutate(false)}
        >
          Sign in
        </Button>
        {error}
      </>
    );
  }

  const session = result.agent.auth?.sign_in;
  if (!session) {
    const how = result.agent.auth?.method ? ` (${result.agent.auth.method})` : "";
    return (
      <p role="status" className="basis-full text-sm text-ink-2">
        {agent.agent_type} on {target.name} is already signed in{how}: nothing to open.
      </p>
    );
  }
  return (
    <SignInPanel
      // A restart is a new sign-in: its wait starts over.
      key={`${session.tmux_session} ${session.started_at}`}
      target={target}
      result={result}
      onAgents={onAgents}
      restart={() => open.mutate(true)}
      restarting={open.isPending}
      error={error}
    />
  );
}

function SignInPanel({
  target,
  result,
  onAgents,
  restart,
  restarting,
  error,
}: {
  target: Target;
  result: AgentSignInResult;
  onAgents: (agents: TargetAgent[]) => void;
  restart: () => void;
  restarting: boolean;
  error: React.ReactNode;
}) {
  const agent = result.agent;
  const session = agent.auth!.sign_in!;
  const wait = useSignInWait(target.id, agent, onAgents);
  // The server only returns https URLs on the agent's own login hosts;
  // anything else isn't made a link.
  const loginURL = session.login_url?.startsWith("https://") ? session.login_url : undefined;
  const finished = wait.outcome.kind === "signed_in";

  return (
    <div
      role="group"
      aria-label={`Signing in ${agent.agent_type}`}
      className="flex basis-full flex-col gap-3 rounded-control border border-line p-3"
    >
      {!finished && (
        <>
          <p className="font-bold text-ink">
            {result.reused ? "Already open:" : "Loomux opened"} the sign-in for {agent.agent_type} on {target.name}.
          </p>
          {loginURL ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-ink-2">
                The login page, to open or copy without attaching:{" "}
                <a
                  href={loginURL}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="font-bold text-accent underline underline-offset-2 hover:no-underline"
                >
                  Open the login page
                </a>
              </p>
              <CopyText text={loginURL} label="Login URL" />
            </div>
          ) : (
            <p className="text-ink-2">Loomux couldn't read the login URL yet: the capture command below shows it.</p>
          )}
          <div className="flex flex-col gap-1.5">
            <p className="text-ink-2">Attach and finish the login there:</p>
            {attachChoices(session).map((c) => (
              <div key={c.via} className="flex flex-col gap-1">
                <span className="text-xs font-bold text-ink-3">{c.via}</span>
                <CopyText text={c.command} label={`Attach command, ${c.via}`} />
              </div>
            ))}
          </div>
          <p className="font-bold text-ink">The code won't echo as you type it: paste it once, then press Enter.</p>
          {session.capture_command && (
            <div className="flex flex-col gap-1.5">
              <p className="text-ink-2">If the login URL scrolls off, print the whole screen on the machine:</p>
              <CopyText text={session.capture_command} label="Capture command" />
            </div>
          )}
        </>
      )}
      <WaitStatus
        agent={agent.agent_type}
        machine={target.name}
        wait={wait}
        restart={restart}
        restarting={restarting}
      />
      {error}
    </div>
  );
}

interface Wait {
  outcome: SignInOutcome;
  // Stopped waiting with nothing changed.
  timedOut: boolean;
  // Why the last re-check failed, while waiting.
  lastError: string | null;
  waitAgain: () => void;
}

// Re-probes the machine every SIGN_IN_POLL_MS for SIGN_IN_WAIT_MS, until
// the sign-in shows signed in, failed or closed (judgeSignIn), and hands
// each probe's agents to onAgents. A hidden tab skips its probes.
function useSignInWait(targetId: string, initial: TargetAgent, onAgents: (agents: TargetAgent[]) => void): Wait {
  const apiClient = useApiClient();
  const report = useRef(onAgents);
  useEffect(() => {
    report.current = onAgents;
  });
  const [round, setRound] = useState(0);
  const [outcome, setOutcome] = useState<SignInOutcome>(() => judgeSignIn(initial, undefined));
  const [timedOut, setTimedOut] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  useEffect(() => {
    if (isSignedIn(initial)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + SIGN_IN_WAIT_MS;
    const next = () => {
      const left = deadline - Date.now();
      if (left <= 0) setTimedOut(true);
      else timer = setTimeout(() => void check(), Math.min(SIGN_IN_POLL_MS, left));
    };
    const check = async () => {
      if (document.visibilityState !== "hidden") {
        try {
          const r = await apiClient.probeTarget(targetId);
          if (stopped) return;
          report.current(r.agents);
          setLastError(null);
          const o = judgeSignIn(initial, r.agents.find((a) => a.agent_type === initial.agent_type));
          setOutcome(o);
          if (o.kind !== "waiting") return;
        } catch (e) {
          if (stopped) return;
          setLastError((e as Error).message);
        }
      }
      if (!stopped) next();
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [apiClient, targetId, initial, round]);

  return {
    outcome,
    timedOut,
    lastError,
    waitAgain: () => {
      setTimedOut(false);
      setRound((r) => r + 1);
    },
  };
}

function WaitStatus({
  agent,
  machine,
  wait,
  restart,
  restarting,
}: {
  agent: string;
  machine: string;
  wait: Wait;
  restart: () => void;
  restarting: boolean;
}) {
  const o = wait.outcome;
  const again = (
    <Button size="sm" isDisabled={restarting} isPending={restarting} pendingLabel="Opening…" onPress={restart}>
      Start the sign-in again
    </Button>
  );
  switch (o.kind) {
    case "signed_in":
      return (
        <p role="status" className="font-bold text-good">
          Signed in: {agent} on {machine} is {stateWords(o.state)} now.
        </p>
      );
    case "failed":
      return (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="font-bold text-bad">
            The sign-in didn't work: {PROBLEM_WORDS[o.problem] ?? `the agent reports "${o.problem}"`}.
          </p>
          {again}
        </div>
      );
    case "closed":
      return (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="font-bold text-bad">
            The sign-in session closed while {agent} is still {stateWords(o.state)}.
          </p>
          {again}
        </div>
      );
    case "unknowable":
      return (
        <p role="status" className="text-sm text-ink-2">
          {agent} was already signed in when this sign-in opened, so Loomux can't tell when the new login finishes.
          When it has, check the agents again.
        </p>
      );
  }
  if (wait.timedOut) {
    return (
      <div role="status" className="flex flex-col items-start gap-2">
        <p className="text-ink">
          Still waiting: {agent} on {machine} is {stateWords(o.state)}
          {wait.lastError ? ` (the last check failed: ${wait.lastError})` : ""}.
        </p>
        <Button size="sm" onPress={wait.waitAgain}>
          Keep waiting
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="text-sm text-ink-2">
      Waiting for the sign-in to finish: Loomux checks {agent} every {SIGN_IN_POLL_MS / 1000} seconds.
      {wait.lastError ? ` The last check failed: ${wait.lastError}` : ""}
    </p>
  );
}
