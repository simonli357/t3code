import type {
  EnvironmentId,
  ScopedThreadRef,
  ServerConfig,
  SessionMoveResult,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { SESSION_MOVE_REFRESH_MS, sessionMoveNotice } from "@t3tools/client-runtime/state/threads";
import { useNavigate } from "@tanstack/react-router";
import { ArrowRightLeftIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { sessionMoveStatus } from "../../state/agentSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * The open thread's own copy of a move that holds it. Read once its environment
 * is connected (or after a send the move refused), then rechecked only while in flight.
 */
export function useSessionMoveBanner(
  threadRef: ScopedThreadRef | null,
  environmentById: ReadonlyMap<
    EnvironmentId,
    {
      readonly label: string;
      readonly connection: { readonly phase: string };
      readonly serverConfig: ServerConfig | null;
    }
  >,
) {
  const status = useAtomCommand(sessionMoveStatus, { reportFailure: false });
  const navigate = useNavigate();
  const key = threadRef ? `${threadRef.environmentId}:${threadRef.threadId}` : null;
  const environment = threadRef ? environmentById.get(threadRef.environmentId) : undefined;
  // Asked before the environment connects, the status call fails as if nothing had moved.
  const supported =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.nativeSessionMoves === true;
  const [saved, setSaved] = useState<{ key: string; move: SessionMoveResult | null } | null>(null);
  const [checks, setChecks] = useState(0);
  const recheck = useCallback(() => setChecks((count) => count + 1), []);
  useEffect(() => {
    if (!threadRef || !key || !supported) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const result = await status({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      });
      if (disposed) return;
      // A thread that never moved has no outgoing record, which the server reports as a failure.
      const move = result._tag === "Success" && result.value.locked ? result.value : null;
      setSaved({ key, move });
      if (move && move.state !== "complete")
        timer = setTimeout(() => void refresh(), SESSION_MOVE_REFRESH_MS);
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A recheck rereads the move.
  }, [key, supported, status, threadRef, checks]);

  const move = saved?.key === key ? saved.move : null;
  const computer = move
    ? (environmentById.get(move.targetEnvironmentId)?.label ?? "another computer")
    : "";
  const notice = useMemo(() => sessionMoveNotice(move, computer), [computer, move]);
  const [cancelling, setCancelling] = useState(false);
  const cancel = useCallback(async () => {
    if (!threadRef) return;
    setCancelling(true);
    await status({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, cancel: true },
    });
    setCancelling(false);
    recheck();
  }, [recheck, status, threadRef]);
  const targetKnown = move !== null && environmentById.has(move.targetEnvironmentId);
  const bannerItem = useMemo<ComposerBannerStackItem | null>(() => {
    if (!move || !notice) return null;
    return {
      id: `session-move:${move.requestId}`,
      variant: move.error ? "warning" : "info",
      priority: "urgent",
      icon: <ArrowRightLeftIcon />,
      title: notice.title,
      description: notice.description,
      actions:
        notice.kind === "moved" && targetKnown ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(
                  scopeThreadRef(move.targetEnvironmentId, move.targetThreadId),
                ),
              })
            }
          >
            Open on {computer}
          </Button>
        ) : notice.canCancel ? (
          <Button size="xs" variant="ghost" disabled={cancelling} onClick={() => void cancel()}>
            {cancelling ? "Cancelling..." : "Cancel move"}
          </Button>
        ) : undefined,
    };
  }, [cancel, cancelling, computer, move, navigate, notice, targetKnown]);
  return { notice, bannerItem, recheck };
}
