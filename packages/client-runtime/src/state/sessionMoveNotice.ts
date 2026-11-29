// @effect-diagnostics globalDate:off -- The notice names the move's start in local time.
import { SESSION_MOVE_LOCKED_MESSAGE, type SessionMoveResult } from "@t3tools/contracts";

/** How often an open thread rechecks a move that is still in progress. */
export const SESSION_MOVE_REFRESH_MS = 5_000;

const progress: Record<SessionMoveResult["state"], string> = {
  queued: "Waiting for current work to finish",
  copying: "Copying the session",
  prepared: "Copied, waiting to switch over",
  committing: "Switching over",
  cancelling: "Cancelling the move",
  complete: "Moved",
  cancelled: "Cancelled",
  error: "Failed",
};

export type SessionMoveNotice = {
  readonly kind: "moving" | "moved";
  readonly title: string;
  readonly description: string;
  readonly canCancel: boolean;
};

function formatSince(iso: string, now: Date) {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === now.toDateString()
    ? time
    : `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** What a thread's own copy says about a move that holds it, or null when it is live here. */
export function sessionMoveNotice(
  move: SessionMoveResult | null,
  computer: string,
  now = new Date(),
): SessionMoveNotice | null {
  if (!move?.locked || move.state === "cancelled") return null;
  if (move.state === "complete")
    return {
      kind: "moved",
      title: `Moved to ${computer}`,
      description: "This copy is no longer live. Continue the conversation there.",
      canCancel: false,
    };
  const step = move.error
    ? `${progress[move.state]}: ${move.error.replace(/\.$/, "")}`
    : progress[move.state];
  return {
    kind: "moving",
    title: `Moving to ${computer}`,
    description: `Since ${formatSince(move.createdAt ?? move.updatedAt, now)}. ${step}. Messages can be sent once it finishes.`,
    canCancel: move.state === "queued" || move.state === "copying" || move.state === "prepared",
  };
}

/** A send the server refused because a move holds the thread. */
export function isSessionMoveLockedError(message: string | null | undefined) {
  return message?.includes(SESSION_MOVE_LOCKED_MESSAGE) ?? false;
}
