// @effect-diagnostics globalDate:off -- Tests pin the local clock the notice formats against.
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  SESSION_MOVE_LOCKED_MESSAGE,
  ThreadId,
  type SessionMoveResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isSessionMoveLockedError, sessionMoveNotice } from "./sessionMoveNotice.ts";

const startedAt = new Date(2026, 10, 29, 14, 54);
const time = startedAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const move = (patch: Partial<SessionMoveResult>): SessionMoveResult => ({
  requestId: CommandId.make("move-1"),
  threadId: ThreadId.make("thread-1"),
  targetThreadId: ThreadId.make("thread-1"),
  sourceEnvironmentId: EnvironmentId.make("myacer"),
  targetEnvironmentId: EnvironmentId.make("myalien"),
  projectId: ProjectId.make("project-1"),
  state: "copying",
  error: null,
  createdAt: startedAt.toISOString(),
  locked: true,
  updatedAt: new Date(2026, 10, 29, 15, 10).toISOString(),
  ...patch,
});
const sameDay = new Date(2026, 10, 29, 15, 30);

describe("sessionMoveNotice", () => {
  it("says where a moving session is going, since when, and how far it got", () => {
    expect(
      sessionMoveNotice(
        move({ error: "myalien: unreachable (Operation timed out after '2m')" }),
        "myalien",
        sameDay,
      ),
    ).toEqual({
      kind: "moving",
      title: "Moving to myalien",
      description: `Since ${time}. Copying the session: myalien: unreachable (Operation timed out after '2m'). Messages can be sent once it finishes.`,
      canCancel: true,
    });
    expect(
      sessionMoveNotice(move({ error: "No resume identifier." }), "myalien", sameDay)?.description,
    ).toContain("Copying the session: No resume identifier. Messages");
    expect(sessionMoveNotice(move({ state: "committing" }), "myalien", sameDay)).toMatchObject({
      kind: "moving",
      canCancel: false,
    });
  });

  it("names the day of a move that started on an earlier day", () => {
    expect(sessionMoveNotice(move({}), "myalien", new Date(2026, 10, 30, 9))?.description).toMatch(
      new RegExp(`^Since .+, ${time}\\.`),
    );
  });

  it("tells the old copy of a moved session where the live copy is", () => {
    expect(sessionMoveNotice(move({ state: "complete" }), "myalien", sameDay)).toEqual({
      kind: "moved",
      title: "Moved to myalien",
      description: "This copy is no longer live. Continue the conversation there.",
      canCancel: false,
    });
  });

  it("stays silent once the move no longer holds this copy", () => {
    expect(sessionMoveNotice(move({ state: "cancelled", locked: false }), "myalien")).toBeNull();
    // Moved away and back again: the old record is released.
    expect(sessionMoveNotice(move({ state: "complete", locked: false }), "myalien")).toBeNull();
    // Servers older than the lock field.
    expect(sessionMoveNotice(move({ locked: undefined }), "myalien")).toBeNull();
    expect(sessionMoveNotice(null, "myalien")).toBeNull();
  });
});

describe("isSessionMoveLockedError", () => {
  it("recognizes the server's move invariant inside a wrapped error", () => {
    expect(
      isSessionMoveLockedError(
        `Orchestration command invariant failed (thread.turn.start): ${SESSION_MOVE_LOCKED_MESSAGE} (copying). Use the move receipt to continue or cancel the transfer.`,
      ),
    ).toBe(true);
    expect(isSessionMoveLockedError("Provider unavailable")).toBe(false);
    expect(isSessionMoveLockedError(null)).toBe(false);
  });
});
