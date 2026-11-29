import {
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const threadId = ThreadId.make("thread-1");
const turnId = TurnId.make("turn-1");

function question(
  requestId: string,
  questionTurnId: string,
  responseMode?: "message",
): OrchestrationThreadActivity {
  return {
    id: EventId.make(requestId),
    kind: "user-input.requested",
    summary: "User input requested",
    tone: "info",
    turnId: TurnId.make(questionTurnId),
    createdAt: NOW,
    payload: {
      requestId,
      ...(responseMode ? { responseMode } : {}),
      questions: [{ id: "0", header: "Q", question: "Continue?", options: [] }],
    },
  };
}

const readModel: OrchestrationReadModel = {
  snapshotSequence: 0,
  projects: [],
  threads: [
    {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      pullRequests: [],
      branch: null,
      worktreePath: null,
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: NOW,
        startedAt: NOW,
        completedAt: null,
        assistantMessageId: null,
      },
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities: [
        question("turn-question", "turn-1"),
        question("child-question", "child-turn"),
        question("async-question", "turn-1", "message"),
      ],
      checkpoints: [],
      session: null,
    },
  ],
  updatedAt: NOW,
};

const expiredRequestIds = (status: OrchestrationSession["status"]) =>
  decideOrchestrationCommand({
    readModel,
    command: {
      type: "thread.session.set",
      commandId: CommandId.make(`session-${status}`),
      threadId,
      createdAt: NOW,
      session: {
        threadId,
        status,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: status === "running" ? turnId : null,
        lastError: null,
        updatedAt: NOW,
      },
    },
  }).pipe(
    Effect.map((result) =>
      (Array.isArray(result) ? result : [result]).flatMap((event) =>
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind === "user-input.resolved"
          ? [(event.payload.activity.payload as { requestId: string }).requestId]
          : [],
      ),
    ),
  );

it.layer(NodeServices.layer)("native question expiry", (it) => {
  it.effect("keeps questions open while the session runs their turn", () =>
    Effect.gen(function* () {
      expect(yield* expiredRequestIds("running")).toEqual([]);
      expect(yield* expiredRequestIds("starting")).toEqual([]);
    }),
  );

  it.effect("expires only the settled turn's native question when the turn ends", () =>
    Effect.gen(function* () {
      expect(yield* expiredRequestIds("ready")).toEqual(["turn-question"]);
      expect(yield* expiredRequestIds("interrupted")).toEqual(["turn-question"]);
    }),
  );

  it.effect("expires every native question when the session stops", () =>
    Effect.gen(function* () {
      expect(yield* expiredRequestIds("stopped")).toEqual(["turn-question", "child-question"]);
    }),
  );
});
