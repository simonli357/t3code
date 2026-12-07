import * as ProviderAllocation from "../allocation/ProviderAllocation.ts";
import {
  renewalIntentSql,
  renewalToolWaitsSql,
  workerWakeIntentSql,
} from "./WorkerRenewalQueries.ts";
import * as SessionWorkspaces from "../workspace/SessionWorkspaces.ts";
import { pendingDeliverySql, refreshCommunicationClock } from "./WorkerCommunicationClock.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BaseSessions from "../project/BaseSessions.ts";
import { renewalWorkingHours } from "./renewalWorkingTime.ts";
import {
  SessionOwnershipInput,
  SessionOwnershipResult,
  SessionOwnershipError,
  CommandId,
  EventId,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  OrchestrationThreadShell,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkerRenewalSettings,
  WORKER_ACCOUNT_DISABLED_REASON,
} from "@t3tools/contracts";
import { makeSessionOrganizationQuery } from "./SessionOrganizationQuery.ts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../provider/Services/ProviderSessionDirectory.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { forkThread } from "../project/ThreadFork.ts";
import { PeerLinks, layer as peerLinksLayer } from "./PeerLinks.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  WORKER_REVIEW_BLOCKED as REVIEW_BLOCKED,
  WORKER_REVIEW_DONE as REVIEW_DONE,
  WORKER_REVIEW_NOTE as REVIEW_NOTE,
  describeInputRequest,
  formatPeerMessage,
} from "@t3tools/shared/workerMessages";
import { findCatalogModel } from "@t3tools/shared/model";

const reportTime = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});
const reportClock = (createdAt: string) =>
  DateTime.formatIntl(DateTime.makeUnsafe(createdAt), reportTime);
const reportHeader = (title: string, createdAt?: string) =>
  `[T3 worker report — ${title}${createdAt ? ` — ${reportClock(createdAt)}` : ""}]`;
// A peer message names its sender and time on its first line. A delivery repeated after a
// lost reply may land in a later minute, so it matches on the rest.
const afterFirstLine = (text: string) => text.slice(text.indexOf("\n"));
/** A provider or cap refusal that another account, or waiting for the reset, gets past. */
const USAGE_LIMIT_ERROR =
  /usage[ _-]?(?:limit|cap)|usageLimitExceeded|quota[ _-]?(?:exceeded|exhausted)/i;
/** The model is overloaded for every account; only a later try helps. */
const MODEL_CAPACITY_ERROR = /model is at capacity/i;
/** Sent when the stopped turn had no stored prompt, such as one the worker started itself. */
const USAGE_RESUME_PROMPT =
  "Your previous turn was stopped by a provider usage limit before it finished. Continue the assignment from where it left off.";
/** How long to wait when a switch could not be applied or the reset time is unknown. */
const USAGE_RETRY_MS = 30 * 60_000;
// Names the tool the way RuntimeInstructions does.
const UNREPORTED_REMINDER =
  "[T3 reminder] Your turn ended without a report to your master. If the assignment is finished, needs review or is blocked, call the t3-code MCP server's t3_worker_report tool now (Claude Code names it mcp__t3-code__t3_worker_report; load it with ToolSearch first if it is deferred). If you are still waiting on background work, do nothing.";

/** A spawn refuses with this when the account's provider is off, missing or lacks the model. */
export const PROVIDER_UNAVAILABLE_REASON =
  "The selected provider/model is unavailable; no substitution was made.";
export class WorkerError extends Schema.TaggedError<WorkerError>()("WorkerError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
  successorThreadId: Schema.optional(ThreadId),
  /** The thread this refusal is about was deleted, which a purge keeps on record. */
  deletedThreadId: Schema.optional(Schema.String),
}) {}
export const SpawnInput = Schema.Struct({
  allocation: Schema.optional(
    Schema.Struct({ assignmentId: TrimmedNonEmptyString, startIntent: TrimmedNonEmptyString }),
  ),
  sourceThreadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  prompt: TrimmedNonEmptyString,
  /** A start queued for a limit's reset: the first assignment waits until then. */
  startAt: Schema.optional(Schema.String),
});
export const SendInput = Schema.Struct({
  threadId: ThreadId,
  clientRequestId: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
});
/** `environment` names a linked peer (label or ID) where the worker should live. */
export const RemoteSpawnInput = Schema.Struct({
  ...SpawnInput.fields,
  environment: Schema.optional(TrimmedNonEmptyString),
});
/** `environment` names a linked peer (label or ID) that holds the recipient. */
export const MessageInput = Schema.Struct({
  ...SendInput.fields,
  environment: Schema.optional(TrimmedNonEmptyString),
  /** Ignored legacy field retained for older callers. */
  confirmationToken: Schema.optional(Schema.String),
});
const SessionAddress = Schema.Struct({ environmentId: Schema.String, threadId: ThreadId });
const SessionInfo = Schema.Struct({
  ...SessionAddress.fields,
  title: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  owner: Schema.NullOr(SessionAddress),
  revision: Schema.Number,
});
const MessagePolicy = Schema.Struct({ sender: SessionInfo, recipient: SessionInfo });
export const SessionMessageResult = Schema.Struct({
  warning: Schema.optional(Schema.String),
  requestId: Schema.String,
  threadId: ThreadId,
  state: Schema.Literals(["queued", "dispatched", "error"]),
  error: Schema.NullOr(Schema.String),
});
export const ReclaimInput = Schema.Struct({
  clientRequestId: TrimmedNonEmptyString,
  workerThreadIds: Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  /** Ignored legacy field retained for older callers. */
  userRequest: Schema.optional(Schema.String),
});
export const ReclaimResult = Schema.Struct({
  ownerThreadId: ThreadId,
  workerThreadIds: Schema.Array(ThreadId),
  userMessageId: Schema.NullOr(MessageId),
});
export const ReportInput = Schema.Struct({
  /** Omitted, the server derives one from the assignment and the report's content. */
  clientRequestId: Schema.optional(TrimmedNonEmptyString),
  /**
   * `review` is finished work that needs the master's review or merge; it is delivered like `done`.
   * `note` passes the master something to act on while the assignment stays open.
   */
  outcome: Schema.Literals(["done", "review", "blocked", "note"]),
  /** Who must act on a blocker. Defaults to the master. */
  needs: Schema.optional(Schema.Literals(["user", "master"])),
  /** New reports should stay within 300; a longer one is kept whole and clients clip what they show first. */
  summary: TrimmedNonEmptyString,
  evidence: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export const ReadInput = Schema.Struct({
  threadId: ThreadId,
  afterSequence: Schema.optional(NonNegativeInt),
  textOffset: Schema.optional(NonNegativeInt),
  includeProgress: Schema.optional(Schema.Boolean),
});
export const WaitInput = Schema.Struct({
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  timeoutMs: Schema.optional(NonNegativeInt),
});
export const ControlInput = Schema.Struct({
  threadId: ThreadId,
  notifications: Schema.optional(Schema.Boolean),
  cancelRequestId: Schema.optional(TrimmedNonEmptyString),
  adoptCurrentSettings: Schema.optional(Schema.Boolean),
  modelSelection: Schema.optional(ModelSelection),
});
export const HandoffInput = Schema.Struct({
  ...SpawnInput.fields,
  selfFork: Schema.optional(Schema.Boolean),
});
export const HandoffStatusInput = Schema.Struct({
  threadId: ThreadId,
  cancel: Schema.optional(Schema.Boolean),
});
export const HandoffResult = Schema.Struct({
  warning: Schema.optional(Schema.String),
  threadId: ThreadId,
  previousOwnerThreadId: ThreadId,
  state: Schema.Literals(["queued", "completed", "error", "cancelled"]),
  error: Schema.NullOr(Schema.String),
  transferredWorkerIds: Schema.Array(ThreadId),
  startupState: Schema.NullOr(Schema.String),
  startupError: Schema.NullOr(Schema.String),
});
type Handoff = {
  thread_id: string;
  owner_id: string;
  plan_json: string;
  state: (typeof HandoffResult.Type)["state"];
  error: string | null;
  transferred_json: string;
  startup_state?: string | null;
  startup_error?: string | null;
  ownership_started?: number;
};
const decodeHandoff = Schema.decodeUnknownSync(Schema.fromJsonString(HandoffInput));
const decodeTransferredWorkers = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ThreadId)),
);
const handoffResult = (row: Handoff): typeof HandoffResult.Type => ({
  threadId: ThreadId.make(row.thread_id),
  previousOwnerThreadId: ThreadId.make(row.owner_id),
  state: row.state,
  error: row.error,
  transferredWorkerIds: decodeTransferredWorkers(row.transferred_json),
  startupState: row.startup_state ?? null,
  startupError: row.startup_error ?? null,
});
const JobState = Schema.Literals([
  "queued",
  "submitted",
  "completed",
  "error",
  "interrupted",
  "cancelled",
]);
export const JobResult = Schema.Struct({
  warning: Schema.optional(Schema.String),
  requestId: Schema.String,
  threadId: ThreadId,
  state: JobState,
  turnId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
/** `held` means the master paused reports; the report is delivered when they resume. */
export const ReportResult = Schema.Struct({ ...JobResult.fields, held: Schema.Boolean });
export const WorkerResult = Schema.Struct({
  warning: Schema.optional(Schema.String),
  threadId: ThreadId,
  ownerThreadId: ThreadId,
  sourceThreadId: Schema.NullOr(ThreadId),
  title: Schema.String,
  modelSelection: ModelSelection,
  state: Schema.String,
  error: Schema.NullOr(Schema.String),
  notifications: Schema.Boolean,
  latestRequest: Schema.NullOr(JobResult),
  pendingReports: Schema.Number,
  deliveryError: Schema.NullOr(Schema.String),
  /** Label of the peer environment that runs this worker; absent when local. */
  environment: Schema.optional(Schema.String),
});
export const ReadResult = Schema.Struct({
  worker: WorkerResult,
  items: Schema.Array(
    Schema.Struct({
      sequence: Schema.Number,
      kind: Schema.String,
      text: Schema.String,
      streaming: Schema.Boolean,
    }),
  ),
  nextSequence: Schema.Number,
  nextTextOffset: Schema.Number,
  hasMore: Schema.Boolean,
});
export const WaitResult = Schema.Struct({ request: JobResult, timedOut: Schema.Boolean });
type Job = {
  id: string;
  worker_id: string;
  target_id: string;
  kind: string;
  prompt: string;
  created_at: string;
  state: typeof JobState.Type;
  attempt: number;
  turn_id: string | null;
  error: string | null;
  reported: number;
  dispatched_at: string | null;
  policy_json: string | null;
  report_ids_json: string | null;
  resume_at: string | null;
  resume_when_clear: number;
};
type Authority = {
  active: number;
  retirement_warned: number;
  successor_id: string | null;
  retired_sequence: number;
  revision: number;
};
type Worker = {
  thread_id: string;
  owner_id: string | null;
  source_id: string | null;
  plan_json: string;
  baseline: number;
  state: string;
  error: string | null;
  notify: number;
  read_seq: number;
  read_offset: number;
  communication_anchor_at: string | null;
};
const Plan = Schema.Struct({
  ...SpawnInput.fields,
  runtimeMode: OrchestrationThreadShell.fields.runtimeMode,
  interactionMode: OrchestrationThreadShell.fields.interactionMode,
  /** On a master's record of a worker that runs in this peer environment. */
  environmentId: Schema.optional(Schema.String),
  /** On a worker owned by a peer master: that master's permission ceiling. */
  ownerRuntimeMode: Schema.optional(OrchestrationThreadShell.fields.runtimeMode),
  /** Execution authority for this revision; legacy rows may still name a former master. */
  authorityEnvironmentId: Schema.optional(Schema.String),
  authorityRevision: Schema.optional(Schema.Number),
  organizationHosts: Schema.optional(Schema.Array(Schema.String)),
});
const OrganizationSnapshot = Schema.Struct({
  threadId: ThreadId,
  authority: Schema.String,
  execution: Schema.String,
  owner: Schema.NullOr(SessionAddress),
  revision: Schema.Number,
  plan: Plan,
  hasChildren: Schema.Boolean,
});
type OrganizationSnapshot = typeof OrganizationSnapshot.Type;
const OrganizationPatch = Schema.Struct({
  snapshot: OrganizationSnapshot,
  owner: Schema.NullOr(SessionAddress),
  ownerRuntimeMode: Schema.optional(OrchestrationThreadShell.fields.runtimeMode),
  hosts: Schema.Array(Schema.String),
  revision: Schema.Number,
});
type OrganizationPatch = typeof OrganizationPatch.Type;
const OrganizationDecision = Schema.Struct({
  authorityEnvironmentId: Schema.optional(Schema.String),
  state: Schema.Literals(["preparing", "committed", "complete", "aborted"]),
  participants: Schema.Array(Schema.String),
  patch: Schema.NullOr(OrganizationPatch),
});
type OrganizationTransaction = {
  id: string;
  request_json: string;
  state: (typeof OrganizationDecision.Type)["state"];
  participants_json: string;
  patch_json: string | null;
  result_json: string | null;
  error: string | null;
};
const decodeOrganizationSnapshot = Schema.decodeUnknownSync(OrganizationSnapshot);
const decodeOrganizationPatch = Schema.decodeUnknownSync(Schema.fromJsonString(OrganizationPatch));
const decodeOrganizationDecision = Schema.decodeUnknownSync(OrganizationDecision);
const decodeOrganizationRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ input: SessionOwnershipInput, actor: Schema.optional(SessionAddress) }),
  ),
);
const decodeOrganizationResponse = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), result: SessionOwnershipResult }),
    Schema.Struct({
      ok: Schema.Literal(false),
      message: Schema.String,
      code: Schema.optional(Schema.String),
    }),
  ]),
);
const decodeHosts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodePlan = Schema.decodeUnknownSync(Schema.fromJsonString(Plan));
const encodeUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodePolicy = Schema.encodeSync(Schema.fromJsonString(MessagePolicy));
const decodeSessionInfo = Schema.decodeUnknownSync(SessionInfo);
const decodeOwnershipResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(SessionOwnershipResult),
);
const decodePeerOwnership = Schema.decodeUnknownSync(
  Schema.Struct({
    owner: Schema.NullOr(SessionAddress),
    runtimeMode: Schema.NullOr(OrchestrationThreadShell.fields.runtimeMode),
    revision: Schema.Number,
  }),
);
const decodeReclaimPlan = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ result: ReclaimResult, inputs: Schema.Array(SessionOwnershipInput) }),
  ),
);
const decodeReclaimResult = Schema.decodeUnknownSync(Schema.fromJsonString(ReclaimResult));
const decodeReportIds = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodePlan = Schema.encodeSync(Schema.fromJsonString(Plan));
const terminal = (state: string) =>
  ["completed", "error", "interrupted", "cancelled"].includes(state);
const jobResult = (job: Job): typeof JobResult.Type => ({
  requestId: job.id,
  threadId: ThreadId.make(job.worker_id),
  state: job.state,
  turnId: job.turn_id,
  error: job.error,
});
// Thresholds come from the `workerRenewal` server setting, read for each report.
type WorkTime = { hours: number; turns: number; compactions: number; renewalScale: number };
/** One report line; `advice` follows once the session reaches its renewal threshold. */
const workLine = (who: string, work: WorkTime, threshold: number, advice: string) =>
  `${who}: ${work.hours.toFixed(1)} h over ${work.turns} turn${work.turns === 1 ? "" : "s"}, ${work.compactions} compaction${work.compactions === 1 ? "" : "s"}.` +
  (threshold > 0 && work.hours >= threshold
    ? ` Over the ${threshold} h renewal threshold: ${advice}`
    : "");
/** The worker's context size; from `threshold` tokens on, the master is told to start afresh. */
const contextLine = (tokens: number, threshold: number) =>
  `Worker context: ${Math.round(tokens / 1000)}k tokens.` +
  (threshold > 0 && tokens >= threshold
    ? ` Over the ${Math.round(threshold / 1000)}k threshold: start a fresh worker for further unrelated work.`
    : "");
const decodeWorkerRenewal = Schema.decodeSync(WorkerRenewalSettings);
// REVIEW_DONE and REVIEW_BLOCKED, the instructions a master receives with each report, live
// in @t3tools/shared/workerMessages so clients can tell them from what the worker wrote.
const isWorkerError = Schema.is(WorkerError);
const failure = (cause: unknown) =>
  isWorkerError(cause)
    ? cause
    : new WorkerError({
        message: cause instanceof Error ? cause.message : String(cause),
      });
// Sessions in a linked environment are addressed as `peer:<environmentId>:<threadId>`
// wherever a local thread ID would go (owners, message senders, job targets).
const peerRef = (environmentId: string, threadId: string) => `peer:${environmentId}:${threadId}`;
const parsePeerRef = (id: string | null) => {
  if (id === null) return undefined;
  const at = id.startsWith("peer:") ? id.indexOf(":", 5) : -1;
  return at < 0
    ? undefined
    : { environmentId: id.slice(5, at), threadId: ThreadId.make(id.slice(at + 1)) };
};
const PeerOwner = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: OrchestrationThreadShell.fields.runtimeMode,
  interactionMode: OrchestrationThreadShell.fields.interactionMode,
});
/** Server-to-server requests; both ends run this module. */
export const PeerRequest = Schema.TaggedUnion({
  ping: {},
  communicationCheck: { threadId: ThreadId, jobId: Schema.optional(Schema.String) },
  communicationChanged: {},
  organizationInspect: { threadId: ThreadId },
  organizationAccept: { snapshot: OrganizationSnapshot },
  organizationRenewal: { previous: ThreadId, successor: ThreadId },
  organizationRenew: { previous: ThreadId, successor: ThreadId },
  organizationRenewChild: { previous: ThreadId, successor: ThreadId, threadId: ThreadId },
  organizationSynchronize: { threadId: ThreadId },
  organizationReserve: { id: Schema.String },
  organizationDecision: { id: Schema.String },
  organizationFinish: { id: Schema.String, release: Schema.optional(Schema.Boolean) },
  organizationChange: {
    executionAuthority: Schema.optional(Schema.Boolean),
    input: SessionOwnershipInput,
    actor: Schema.optional(SessionAddress),
  },
  sessionInfo: { threadId: ThreadId },
  workerOwner: { threadId: ThreadId },
  ownership: { threadId: ThreadId },
  synchronizeOwnership: { threadId: ThreadId },
  deliver: {
    jobId: TrimmedNonEmptyString,
    deliveryId: Schema.optional(Schema.String),
    kind: Schema.Literals(["message", "notice", "done", "blocked", "note"]),
    senderThreadId: ThreadId,
    recipientThreadId: ThreadId,
    prompt: TrimmedNonEmptyString,
    policy: Schema.optional(MessagePolicy),
    forwardedFrom: Schema.optional(Schema.String),
    relayedFor: Schema.optional(ThreadId),
  },
  spawn: { owner: PeerOwner, input: SpawnInput },
  worker: {
    owner: PeerOwner,
    workerThreadId: ThreadId,
    op: Schema.Literals(["describe", "read", "send", "wait", "control", "settle"]),
    input: Schema.Unknown,
    forwardedFrom: Schema.optional(Schema.String),
  },
});
const CommunicationStatus = Schema.Struct({
  remainingMs: Schema.Number,
  pendingDelivery: Schema.Boolean,
  relevant: Schema.Boolean,
});
const decodeCommunicationStatus = Schema.decodeUnknownSync(CommunicationStatus);
const communicationRefusal = (remainingMs: number, pendingDelivery: boolean) =>
  `Worker communication window: ${Math.ceil(remainingMs / 1000)} seconds remaining${pendingDelivery ? " after the queued assignment starts" : ""}. What would you do if you were the master or user? Make reasonable decisions within your authority, investigate alternatives, and continue. Report done only when the entire assignment is finished. Only an explicit t3_worker_report outcome done or review, or a note that asks nothing, may pass during this window; blockers and requests for the user or master cannot pass.`;
const decodePeerRequest = Schema.decodeUnknownSync(PeerRequest);
const encodePeerRequest = Schema.encodeSync(PeerRequest);
const decodeWorkerResult = Schema.decodeUnknownSync(WorkerResult);
const decodeReadResult = Schema.decodeUnknownSync(ReadResult);
const decodeJobResult = Schema.decodeUnknownSync(JobResult);
const decodeWaitResult = Schema.decodeUnknownSync(WaitResult);
const decodeReadInput = Schema.decodeUnknownSync(ReadInput);
const decodeSendInput = Schema.decodeUnknownSync(SendInput);
const decodeWaitInput = Schema.decodeUnknownSync(WaitInput);
const decodeControlInput = Schema.decodeUnknownSync(ControlInput);
const selectionKey = (value: typeof ModelSelection.Type) =>
  JSON.stringify({
    ...value,
    options: [...(value.options ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
  });

export class WorkerControls extends Context.Service<
  WorkerControls,
  {
    readonly readOwnership: (
      threadId: ThreadId,
      threadEnvironmentId?: string,
    ) => Effect.Effect<typeof SessionOwnershipResult.Type, SessionOwnershipError>;
    readonly changeOwnership: (
      input: typeof SessionOwnershipInput.Type,
      actor?: { readonly threadId: ThreadId; readonly userRequest?: string },
    ) => Effect.Effect<typeof SessionOwnershipResult.Type, SessionOwnershipError>;
    readonly withCoordinationLock: <A, E>(
      effect: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | WorkerError>;
    readonly spawn: (
      owner: ThreadId,
      input: typeof RemoteSpawnInput.Type,
    ) => Effect.Effect<typeof WorkerResult.Type, WorkerError>;
    /** Fails when the allocation policy keeps workers off this account. */
    readonly checkWorkerAccount: (selection: ModelSelection) => Effect.Effect<void, WorkerError>;
    readonly list: (
      owner: ThreadId,
    ) => Effect.Effect<ReadonlyArray<typeof WorkerResult.Type>, WorkerError>;
    readonly read: (
      owner: ThreadId,
      input: typeof ReadInput.Type,
    ) => Effect.Effect<typeof ReadResult.Type, WorkerError>;
    readonly send: (
      owner: ThreadId,
      input: typeof SendInput.Type,
    ) => Effect.Effect<typeof JobResult.Type, WorkerError>;
    readonly message: (
      sender: ThreadId,
      input: typeof MessageInput.Type,
    ) => Effect.Effect<typeof SessionMessageResult.Type, WorkerError>;
    /** Handles a request from linked environment `from`; see {@link PeerRequest}. */
    readonly receive: (from: string, request: unknown) => Effect.Effect<unknown, WorkerError>;
    readonly report: (
      worker: ThreadId,
      input: typeof ReportInput.Type,
    ) => Effect.Effect<typeof ReportResult.Type, WorkerError>;
    readonly wait: (
      owner: ThreadId,
      input: typeof WaitInput.Type,
    ) => Effect.Effect<typeof WaitResult.Type, WorkerError>;
    readonly control: (
      owner: ThreadId,
      input: typeof ControlInput.Type,
    ) => Effect.Effect<typeof WorkerResult.Type, WorkerError>;
    readonly handoff: (
      owner: ThreadId,
      input: typeof HandoffInput.Type,
    ) => Effect.Effect<typeof HandoffResult.Type, WorkerError>;
    readonly handoffStatus: (
      owner: ThreadId,
      input: typeof HandoffStatusInput.Type,
    ) => Effect.Effect<typeof HandoffResult.Type, WorkerError>;
    readonly reclaim: (
      owner: ThreadId,
      input: typeof ReclaimInput.Type,
    ) => Effect.Effect<typeof ReclaimResult.Type, WorkerError>;
    readonly start: () => Effect.Effect<void, WorkerError, Scope.Scope>;
    readonly drain: () => Effect.Effect<void, WorkerError>;
  }
>()("t3/orchestration/WorkerControls") {}

/** True inside a drain pass, which gives up its queue lock while it waits on a linked server. */
const LendsLockToPeers = Context.Reference<boolean>(
  "t3/orchestration/WorkerControls/LendsLockToPeers",
  { defaultValue: () => false },
);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const querySessionOrganization = yield* makeSessionOrganizationQuery;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const snapshots = yield* ProjectionSnapshotQuery;
  const provider = yield* ProviderService;
  const baseLayer = BaseSessions.layer.pipe(Layer.provide(WorkspacePaths.layer));
  const baseContext = yield* Effect.context<Layer.Services<typeof baseLayer>>();
  const directory = yield* ProviderSessionDirectory;
  const catalog = yield* ProviderRegistry;
  const allocation = yield* Effect.serviceOption(ProviderAllocation.ProviderAllocation);
  const links = yield* PeerLinks;
  const settings = yield* ServerSettingsService;
  const workspaces = yield* Effect.serviceOption(SessionWorkspaces.SessionWorkspaces);
  const scope = yield* Effect.scope;
  let communicationTimer: Fiber.Fiber<void> | undefined;
  const lock = yield* Semaphore.make(1);
  // One drain pass at a time, including while the pass has lent `lock` out.
  const passLock = yield* Semaphore.make(1);
  // A linked server's handler may need its own lock while its drain waits on
  // ours, so a pass never holds `lock` across a peer call: both servers waited
  // until the peer timeout and retried into the same wait. A transaction keeps
  // it, because a lock holder would then queue on this connection.
  const peers = PeerLinks.of({
    ...links,
    call: (environmentId, request, timeoutMs) =>
      Effect.gen(function* () {
        const call = links
          .call(environmentId, request, timeoutMs)
          .pipe(Effect.provideService(LendsLockToPeers, false));
        if (
          !(yield* LendsLockToPeers) ||
          Option.isSome(yield* Effect.serviceOption(sql.transactionService))
        )
          return yield* call;
        return yield* Effect.acquireUseRelease(
          lock.release(1),
          () => call,
          () => lock.take(1),
        );
      }),
  });
  const messageLock = yield* Semaphore.make(1);
  // Holds at most one pending pass, so a burst of events or requests costs one drain.
  const drainRequests = yield* Queue.dropping<void>(1);
  const persisted = yield* sql<Worker>`SELECT * FROM custom_workers`;
  const peerMessages =
    yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE kind = 'message' AND state = 'queued'`;
  const pendingHandoffs =
    yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE state = 'queued'`;
  const watched = new Set([
    ...pendingHandoffs.flatMap((row) => [
      row.owner_id,
      row.thread_id,
      decodeHandoff(row.plan_json).sourceThreadId ?? row.owner_id,
    ]),
    ...persisted.flatMap((worker) =>
      worker.owner_id ? [worker.thread_id, worker.owner_id] : [worker.thread_id],
    ),
    ...peerMessages.flatMap((job) => [job.worker_id, job.target_id]),
  ]);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  // A deleted thread keeps its thread.deleted event through a purge. Naming it, or a
  // thread this computer never created, lets the master of that worker on another
  // computer stop tracking it.
  const missing = Effect.fn(function* (id: string, message: string) {
    const [found] = yield* sql<{ deleted: number; known: number }>`SELECT
      EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread'
        AND stream_id = ${id} AND event_type = 'thread.deleted') AS deleted,
      EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${id})
        OR EXISTS (SELECT 1 FROM custom_workers WHERE thread_id = ${id})
        OR EXISTS (SELECT 1 FROM custom_session_moves WHERE thread_id = ${id}) AS known`;
    return yield* new WorkerError(
      found?.deleted
        ? { message: `Thread ${id} was deleted.`, deletedThreadId: id }
        : { message, ...(found?.known ? {} : { deletedThreadId: id }) },
    );
  });
  const thread = Effect.fn(function* (id: string) {
    const result = yield* snapshots.getThreadShellById(ThreadId.make(id));
    if (Option.isNone(result))
      return yield* missing(id, `Thread ${id} no longer exists or is archived.`);
    return result.value;
  });
  // The executor owns both the clock and the live setting. Proxy/master settings
  // never silently override it. Move snapshots carry the persisted anchor.
  const communicationStatus: (
    workerId: string,
    jobId?: string,
  ) => Effect.Effect<typeof CommunicationStatus.Type, WorkerError> = Effect.fn(
    "WorkerControls.communicationStatus",
  )(function* (workerId: string, jobId?: string) {
    const remote = parsePeerRef(workerId);
    if (remote)
      return yield* peers
        .call(remote.environmentId, {
          _tag: "communicationCheck",
          threadId: remote.threadId,
          ...(jobId ? { jobId } : {}),
        })
        .pipe(Effect.flatMap(peerResult(decodeCommunicationStatus)));
    const worker =
      (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${workerId}`)[0];
    if (!worker) return { remainingMs: 0, pendingDelivery: false, relevant: false };
    const execution = decodePlan(worker.plan_json).environmentId;
    if (worker.state === "remote" && execution)
      return yield* peers
        .call(execution, {
          _tag: "communicationCheck",
          threadId: workerId,
          ...(jobId ? { jobId } : {}),
        })
        .pipe(Effect.flatMap(peerResult(decodeCommunicationStatus)));
    // First actual running delivery is persisted once per assignment. Routine
    // routing only reconciles unresolved active assignments, never old turns.
    yield* refreshCommunicationClock(sql, workerId);
    const anchor = (yield* sql<{
      communication_anchor_at: string | null;
    }>`SELECT communication_anchor_at FROM custom_workers WHERE thread_id = ${workerId}`)[0]
      ?.communication_anchor_at;
    const pendingDelivery = (yield* sql.unsafe(pendingDeliverySql, [workerId])).length > 0;
    const minutes = (yield* settings.getSettings).workerCommunicationWindowMinutes;
    const current = DateTime.toEpochMillis(yield* DateTime.now);
    const remainingMs =
      minutes === 0
        ? 0
        : pendingDelivery
          ? minutes * 60_000
          : anchor
            ? Math.max(0, Date.parse(anchor) + minutes * 60_000 - current)
            : 0;
    let relevant = worker.owner_id !== null;
    if (jobId) {
      // Relays preserve the original job ID after their peer prefix.
      const noticeAt = jobId.indexOf("notice:");
      const reportAt = jobId.indexOf("report:");
      const originalId =
        noticeAt >= 0 ? jobId.slice(noticeAt) : reportAt >= 0 ? jobId.slice(reportAt) : jobId;
      const job = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${originalId}`)[0];
      if (job?.kind === "notice" && originalId.endsWith(":unreported")) {
        relevant &&= !(yield* superseded(originalId));
      } else if (job?.kind === "notice") {
        const latest = (yield* sql<Job>`SELECT * FROM custom_worker_jobs
          WHERE worker_id = ${workerId} AND kind = 'work' ORDER BY rowid DESC LIMIT 1`)[0];
        const source = latest && originalId.startsWith(`notice:${latest.id}:`) ? latest : undefined;
        relevant &&= !!source;
        if (source) {
          const currentThread = yield* snapshots.getThreadShellById(ThreadId.make(workerId));
          const suffix = originalId.slice(`notice:${source.id}:`.length);
          if (suffix === "terminal") {
            relevant &&= ["error", "interrupted"].includes(source.state);
          } else if (!suffix.startsWith("usage-")) {
            const activity = (yield* sql<{
              kind: string;
              payload_json: string;
            }>`SELECT kind, payload_json FROM projection_thread_activities WHERE activity_id = ${suffix} AND thread_id = ${workerId}`)[0];
            const requestId = activity
              ? (yield* sql<{
                  request_id: string | null;
                }>`SELECT json_extract(payload_json, '$.requestId') AS request_id FROM projection_thread_activities WHERE activity_id = ${suffix} AND thread_id = ${workerId}`)[0]
                  ?.request_id
              : null;
            const resolved =
              requestId &&
              (yield* sql`SELECT 1 FROM projection_thread_activities WHERE thread_id = ${workerId}
              AND kind IN ('approval.resolved', 'user-input.resolved') AND json_extract(payload_json, '$.requestId') = ${requestId} LIMIT 1`)
                .length > 0;
            relevant &&=
              !resolved &&
              Option.isSome(currentThread) &&
              (activity?.kind === "approval.requested"
                ? currentThread.value.hasPendingApprovals
                : currentThread.value.hasPendingUserInput);
          }
          // An explicit completion supersedes a deferred runtime notice.
          relevant &&= !(yield* sql`SELECT 1 FROM custom_worker_jobs WHERE worker_id = ${workerId}
            AND kind = 'done' AND rowid > (SELECT rowid FROM custom_worker_jobs WHERE id = ${source.id}) LIMIT 1`)
            .length;
        }
      } else if (job?.kind === "blocked") {
        relevant &&= !(yield* sql`SELECT 1 FROM custom_worker_jobs newer
          WHERE newer.worker_id = ${workerId} AND newer.kind = 'work'
          AND newer.rowid > (SELECT rowid FROM custom_worker_jobs WHERE id = ${job.id}) LIMIT 1`)
          .length;
      } else if (noticeAt >= 0) relevant = false;
    }
    return { remainingMs, pendingDelivery, relevant };
  }, Effect.mapError(failure));
  const assertCommunicationAllowed = Effect.fn(function* (workerId: string) {
    const status = yield* communicationStatus(workerId);
    if (status.remainingMs > 0)
      return yield* new WorkerError({
        code: "worker_communication_window",
        message: communicationRefusal(status.remainingMs, status.pendingDelivery),
      });
  });
  const announceCommunicationChange = Effect.fn(function* () {
    const workers =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE state = 'ready' AND owner_id IS NOT NULL`;
    const destinations = new Set(
      workers.flatMap((worker) => {
        const plan = decodePlan(worker.plan_json);
        return [
          parsePeerRef(worker.owner_id)?.environmentId,
          plan.authorityEnvironmentId,
          ...(plan.organizationHosts ?? []),
        ].filter((id): id is string => !!id);
      }),
    );
    const local = (yield* peers.localEnvironment).environmentId;
    for (const destination of destinations) {
      if (destination !== local)
        yield* peers.call(destination, { _tag: "communicationChanged" }).pipe(Effect.ignore);
    }
  });
  const authorityOf = Effect.fn(function* (id: string) {
    return (yield* sql<Authority>`SELECT * FROM custom_orchestrator_authority WHERE thread_id = ${id}`)[0];
  });
  // Only successful caller actions consume the warning, never reads or background
  // delivery checks. Claim it atomically so concurrent launches warn once too.
  const warnIfRetired =
    (id: ThreadId) =>
    <A extends object, E, R>(action: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const before = yield* authorityOf(id);
        const result = yield* action;
        if (!before || before.active || before.retirement_warned) return result;
        const [claimed] = yield* sql<Authority>`UPDATE custom_orchestrator_authority
          SET retirement_warned = 1 WHERE thread_id = ${id} AND retirement_warned = 0
          RETURNING *`;
        if (!claimed) return result;
        let successor = claimed.successor_id;
        const seen = new Set<string>([id]);
        while (successor && !seen.has(successor)) {
          seen.add(successor);
          const next = yield* authorityOf(successor);
          if (!next || next.active || !next.successor_id) break;
          successor = next.successor_id;
        }
        return {
          ...result,
          warning: `This session previously handed off to ${successor ?? "a successor"}. This action is proceeding; no confirmation or reclaim is needed to create and supervise new workers. Previously transferred workers remain with their current master. Reclaim them only if the user requests it. This informational warning is shown once per session.`,
        };
      });
  const localSessionInfo = Effect.fn(function* (id: ThreadId) {
    const value = yield* thread(id);
    if (value.archivedAt !== null)
      return yield* new WorkerError({
        message: "The session is archived. Unarchive it before messaging.",
      });
    const local = yield* peers.localEnvironment;
    const owner = (yield* canonicalOrganization(id)).owner;
    const project = yield* snapshots.getProjectShellById(value.projectId);
    return {
      environmentId: local.environmentId,
      threadId: id,
      title: value.title,
      projectId: value.projectId,
      projectTitle: Option.isSome(project) ? project.value.title : value.projectId,
      owner,
      revision: (yield* authorityOf(id))?.revision ?? 0,
    } satisfies typeof SessionInfo.Type;
  });
  const sessionInfo = Effect.fn(function* (id: string) {
    const remote = parsePeerRef(id);
    if (!remote) return yield* localSessionInfo(ThreadId.make(id));
    const raw = yield* peers.call(remote.environmentId, {
      _tag: "sessionInfo",
      threadId: remote.threadId,
    });
    return yield* Effect.try({
      try: () => decodeSessionInfo(raw),
      catch: () =>
        new WorkerError({
          message: "The linked server does not support session messaging.",
        }),
    });
  });
  const messagePolicy = Effect.fn(function* (senderId: string, targetId: string) {
    if (senderId === targetId)
      return yield* new WorkerError({ message: "Choose another session as the recipient." });
    const sender = yield* sessionInfo(senderId);
    const recipient = yield* sessionInfo(targetId);
    const same = (a: typeof SessionAddress.Type | null, b: typeof SessionAddress.Type) =>
      a?.environmentId === b.environmentId && a.threadId === b.threadId;
    if (same(recipient.owner, sender))
      return yield* new WorkerError({
        message:
          "Use t3_worker_send for your own worker; generic messaging cannot bypass assignment controls.",
      });
    if (same(sender.owner, recipient)) {
      yield* assertCommunicationAllowed(senderId);
      return yield* new WorkerError({
        message:
          'Use t3_worker_report to reach your current master; the server chooses the recipient. Outcome "note" passes something the master must act on, such as the user\'s decision, without ending your assignment.',
      });
    }
    return { sender, recipient };
  });
  // Sums started turns, counting only the latest one while it runs, then removes
  // long tool waits. Undefined for a thread that is not in this environment.
  const renewal = settings.getSettings.pipe(
    Effect.map((current) => current.workerRenewal),
    Effect.orElseSucceed(() => decodeWorkerRenewal({})),
  );
  const workOf = Effect.fn(function* (threadId: string, limits: WorkerRenewalSettings) {
    const turns = yield* sql<{
      start: string;
      end: string | null;
    }>`SELECT started_at AS start, completed_at AS end
      FROM projection_turns WHERE thread_id = ${threadId} AND started_at IS NOT NULL
        AND (completed_at IS NOT NULL OR row_id = (SELECT MAX(row_id) FROM projection_turns WHERE thread_id = ${threadId}))`;
    if (turns.length === 0) return undefined;
    const waits = yield* sql.unsafe<{ start: string | null; end: string | null }>(
      renewalToolWaitsSql,
      [threadId],
    );
    const count =
      (yield* sql<{ total: number }>`SELECT COUNT(*) AS total FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND kind = 'context-compaction'`)[0]?.total ?? 0;
    const hours = renewalWorkingHours(
      turns,
      waits,
      DateTime.toEpochMillis(yield* DateTime.now),
      limits.toolWaitSeconds,
    );
    // The session's own provider record; reports must not wait on the provider registry.
    const shell = yield* snapshots.getThreadShellById(ThreadId.make(threadId));
    const provider = Option.isSome(shell) ? shell.value.session?.providerName : undefined;
    const renewalScale = provider === "codex" ? limits.codexScale : 1;
    return {
      hours,
      turns: turns.length,
      compactions: count,
      renewalScale,
    } satisfies WorkTime;
  });
  const masterLine = Effect.fn(function* (masterId: string) {
    const limits = yield* renewal;
    const work = yield* workOf(masterId, limits);
    return work
      ? `\n${workLine("Your working time as master", work, limits.masterHours * work.renewalScale, limits.masterHardHours === null ? "Consider a handoff at a convenient point; this warning does not stop work." : `Automatic renewal is configured at ${limits.masterHardHours * work.renewalScale} h and waits for a safe turn boundary.`)}`
      : "";
  });
  const owned = Effect.fn(function* (owner: string, id: string) {
    const rows =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${id} AND owner_id = ${owner}`;
    if (!rows[0])
      return yield* new WorkerError({
        message: `Thread ${id} is not a worker owned by this master.`,
      });
    const plan = decodePlan(rows[0].plan_json);
    if (plan.organizationHosts) {
      const local = (yield* peers.localEnvironment).environmentId;
      const canonical = yield* canonicalOrganization(ThreadId.make(id));
      if (localId(canonical.owner, local) !== owner)
        return yield* new WorkerError({
          message: "This is not a worker owned by this master.",
        });
    }
    return rows[0];
  });
  const getJob = Effect.fn(function* (worker: Worker, id: string) {
    const rows =
      yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id} AND worker_id = ${worker.thread_id} AND kind = 'work'`;
    if (!rows[0]) return yield* new WorkerError({ message: `Unknown assignment ${id}.` });
    return rows[0];
  });
  const describe = Effect.fn(function* (worker: Worker) {
    const plan = decodePlan(worker.plan_json);
    const latest =
      yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE worker_id = ${worker.thread_id} AND kind = 'work' ORDER BY rowid DESC LIMIT 1`;
    const status = yield* snapshots.getThreadShellById(plan.threadId);
    const notices = yield* sql<{ pending: number; error: string | null }>`SELECT
      COALESCE(SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END), 0) AS pending,
      MAX(CASE WHEN state = 'error' THEN error END) AS error
      FROM custom_worker_jobs WHERE worker_id = ${worker.thread_id} AND kind IN ('notice', 'done', 'blocked', 'note')`;
    const state =
      worker.state !== "ready"
        ? worker.state
        : Option.isNone(status)
          ? "deleted"
          : status.value.hasPendingApprovals
            ? "needs-approval"
            : status.value.hasPendingUserInput
              ? "needs-input"
              : (latest[0]?.state ?? "ready");
    return {
      threadId: plan.threadId,
      ownerThreadId: ThreadId.make(worker.owner_id ?? worker.thread_id),
      sourceThreadId: plan.sourceThreadId ?? null,
      title: Option.isSome(status) ? status.value.title : plan.title,
      modelSelection: plan.modelSelection,
      state,
      error: worker.error,
      notifications: worker.notify === 1,
      latestRequest: latest[0] ? jobResult(latest[0]) : null,
      pendingReports: notices[0]?.pending ?? 0,
      deliveryError: notices[0]?.error ?? null,
    } satisfies typeof WorkerResult.Type;
  });
  const busy = Effect.fn(function* (value: OrchestrationThreadShell) {
    if (
      value.session?.activeTurnId ||
      ["starting", "running"].includes(value.session?.status ?? "") ||
      value.latestTurn?.state === "running" ||
      value.hasPendingApprovals ||
      value.hasPendingUserInput
    )
      return true;
    const rows =
      yield* sql`SELECT 1 FROM projection_turns WHERE thread_id = ${value.id} AND state IN ('pending', 'running') LIMIT 1`;
    return rows.length > 0;
  });
  const enqueue = Effect.fn(function* (
    id: string,
    worker: Pick<Worker, "thread_id">,
    target: string,
    kind: string,
    prompt: string,
    turnId?: string,
    /** Not delivered before this time. */
    resumeAt?: string,
  ) {
    const createdAt = yield* now;
    const inserted =
      yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at, turn_id, resume_at)
      VALUES (${id}, ${worker.thread_id}, ${target}, ${kind}, ${prompt}, ${createdAt}, ${turnId ?? null}, ${resumeAt ?? null}) ON CONFLICT(id) DO NOTHING RETURNING id`;
    const rows = yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id}`;
    const job = rows[0]!;
    if (
      job.worker_id !== worker.thread_id ||
      job.target_id !== target ||
      job.prompt !== prompt ||
      job.kind !== kind
    )
      return yield* new WorkerError({
        message:
          "This request ID already belongs to a different assignment. Reuse the original prompt or choose a new ID.",
      });
    if (kind === "work" && inserted.length)
      yield* sql`UPDATE custom_workers SET communication_anchor_at = MAX(COALESCE(communication_anchor_at, ''), ${createdAt}) WHERE thread_id = ${worker.thread_id}`;
    return job;
  }, sql.withTransaction);
  const checkSelection = Effect.fn(function* (selection: typeof ModelSelection.Type) {
    const providers = yield* catalog.getProviders;
    const instance = providers.find((entry) => entry.instanceId === selection.instanceId);
    const model = instance?.models.find((entry) => entry.slug === selection.model);
    if (
      !instance?.enabled ||
      !instance.installed ||
      instance.availability === "unavailable" ||
      !model
    )
      return yield* new WorkerError({
        message: PROVIDER_UNAVAILABLE_REASON,
      });
    for (const option of selection.options ?? []) {
      const descriptor = model.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === option.id,
      );
      if (
        !descriptor ||
        (descriptor.type === "select" &&
          !descriptor.options.some((entry) => entry.id === option.value))
      )
        return yield* new WorkerError({
          message: `Model ${selection.model} does not support ${option.id}=${option.value}.`,
        });
    }
  });
  // Masters may name a provider-qualified model by its short name, e.g. "deepseek-flash".
  const catalogSelection = Effect.fn(function* (selection: typeof ModelSelection.Type) {
    const providers = yield* catalog.getProviders;
    const instance = providers.find((entry) => entry.instanceId === selection.instanceId);
    const model = findCatalogModel(instance?.models ?? [], selection.model);
    return model ? { ...selection, model: model.slug } : selection;
  });
  // The one switch is in the coordinator's allocation policy, whichever computer runs the worker.
  const checkWorkerAccount = Effect.fn(function* (selection: ModelSelection) {
    if (
      Option.isSome(allocation) &&
      (yield* allocation.value
        .workersOff(selection.instanceId)
        .pipe(Effect.mapError((error) => new WorkerError({ message: error.detail }))))
    )
      return yield* new WorkerError({ message: WORKER_ACCOUNT_DISABLED_REASON });
  });
  const checkSuccessorAccount = Effect.fn(function* (owner: string, selection: ModelSelection) {
    const [worker] = yield* sql<{
      owner_id: string | null;
    }>`SELECT owner_id FROM custom_workers WHERE thread_id = ${owner}`;
    if (worker?.owner_id) yield* checkWorkerAccount(selection);
  });
  const checkPermissions = Effect.fn(function* (
    ownerId: string,
    target: OrchestrationThreadShell,
    peerOwnerMode?: OrchestrationThreadShell["runtimeMode"],
  ) {
    // A peer master's mode is recorded with its requests; a missing one grants nothing extra.
    const ownerMode = parsePeerRef(ownerId) ? peerOwnerMode : (yield* thread(ownerId)).runtimeMode;
    if (target.runtimeMode === "full-access" && ownerMode !== "full-access")
      return yield* new WorkerError({
        message: "The worker has broader permissions than the master.",
      });
  });
  const checkWorkerSettings = Effect.fn(function* (
    worker: Worker,
    target: OrchestrationThreadShell,
  ) {
    const plan = decodePlan(worker.plan_json);
    if (worker.owner_id !== null)
      yield* checkPermissions(worker.owner_id, target, plan.ownerRuntimeMode);
    if (
      selectionKey(target.modelSelection) !== selectionKey(plan.modelSelection) ||
      target.runtimeMode !== plan.runtimeMode ||
      target.interactionMode !== plan.interactionMode
    )
      return yield* new WorkerError({
        message:
          "Worker settings changed. If the change was intentional, use t3_worker_control with adoptCurrentSettings=true; otherwise restore the saved provider/model/effort and modes.",
      });
    yield* checkSelection(plan.modelSelection);
  });
  const report = Effect.fn(function* (
    worker: Worker,
    job: Job,
    suffix: string,
    detail: string,
    review = `${REVIEW_BLOCKED} A runtime failure is not task completion.`,
  ) {
    if (!worker.notify || worker.owner_id === null) return;
    const plan = decodePlan(worker.plan_json);
    const current = yield* snapshots.getThreadShellById(plan.threadId);
    const title = Option.isSome(current) ? current.value.title : plan.title;
    const createdAt = yield* now;
    yield* enqueue(
      `notice:${job.id}:${suffix}`,
      worker,
      worker.owner_id,
      "notice",
      `${reportHeader(title, createdAt)}\nWorker: ${worker.thread_id}\nAssignment: ${job.id}\n${detail}\n${review}`,
    );
  });
  /** A report or a newer assignment has arrived since this job was queued. */
  const superseded = (id: string) =>
    sql`SELECT 1 FROM custom_worker_jobs old JOIN custom_worker_jobs newer
      ON newer.worker_id = old.worker_id AND newer.rowid > old.rowid
      WHERE old.id = ${id} AND (newer.kind IN ('done', 'blocked')
        OR (newer.kind = 'work' AND newer.id NOT LIKE 'direct:%')) LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
    );
  /**
   * A worker's turn ended normally. With its assignment unreported and nothing queued or running
   * for it or its own workers, remind it once. When a later turn ends the same way and no
   * background work is known, tell the master once.
   */
  const followUpUnreported = Effect.fn(function* (
    worker: Worker,
    job: Job,
    target: OrchestrationThreadShell,
    reply: string,
  ) {
    const assignment = (yield* sql<Job>`SELECT * FROM custom_worker_jobs
      WHERE worker_id = ${worker.thread_id} AND kind = 'work' AND id NOT LIKE 'direct:%'
      ORDER BY rowid DESC LIMIT 1`)[0];
    if (!assignment || (assignment.id !== job.id && assignment.state !== "completed")) return;
    if (yield* superseded(assignment.id)) return;
    const waiting = yield* sql`SELECT 1 FROM custom_worker_jobs
      WHERE kind = 'work' AND state IN ('queued', 'submitted') AND id != ${job.id}
        AND worker_id IN (SELECT ${worker.thread_id} UNION ALL
          SELECT thread_id FROM custom_workers WHERE owner_id = ${worker.thread_id})
      LIMIT 1`;
    // A session being renewed is replaced, not reminded.
    const renewing = yield* sql`SELECT 1 FROM custom_session_renewals
      WHERE thread_id = ${worker.thread_id} AND checkpoint_id IS NOT NULL`;
    if (waiting.length || renewing.length) return;
    const nudgeId = `nudge:${assignment.id}`;
    const nudge = (yield* sql<{ state: string; answered: number }>`SELECT state,
        rowid < (SELECT rowid FROM custom_worker_jobs WHERE id = ${job.id}) AS answered
      FROM custom_worker_jobs WHERE id = ${nudgeId}`)[0];
    if (!nudge) {
      // Not an assignment: it neither restarts the communication window nor becomes the latest request.
      yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at)
        VALUES (${nudgeId}, ${worker.thread_id}, ${worker.thread_id}, 'nudge', ${UNREPORTED_REMINDER}, ${yield* now})
        ON CONFLICT(id) DO NOTHING`;
      return;
    }
    const noticeId = `notice:${assignment.id}:unreported`;
    if (
      nudge.state !== "completed" ||
      !nudge.answered ||
      target.backgroundLiveness != null ||
      (yield* sql`SELECT 1 FROM custom_worker_jobs WHERE id = ${noticeId}`).length
    )
      return;
    // An ending without words quotes what the worker said before it.
    const last =
      reply.trim() ||
      (yield* sql<{ text: string }>`SELECT text FROM projection_thread_messages
        WHERE thread_id = ${worker.thread_id} AND role = 'assistant' AND trim(text) != ''
        ORDER BY created_at DESC, message_id DESC LIMIT 1`)[0]?.text.trim() ||
      "";
    yield* report(
      worker,
      assignment,
      "unreported",
      `Runtime state: completed without a report, also after a reminder\n${last.split(/\n\s*\n/)[0]!.slice(0, 600)}`,
      "Review: read the worker with t3_worker_read, then settle verified finished work or send one concrete correction with t3_worker_send. An ended turn is not a completion report.",
    );
  });

  const later = (ms: number) =>
    DateTime.now.pipe(
      Effect.map((at) => DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(at) + ms))),
    );
  /** A worker that supervises its own workers keeps its account and only waits for the reset. */
  const usageRoute = Effect.fn(function* (
    worker: Worker,
    target: OrchestrationThreadShell,
    rejected: boolean,
  ) {
    const proceed: ProviderAllocation.UsageRoute = { _tag: "proceed" };
    if (Option.isNone(allocation)) return proceed;
    const supervises =
      (yield* sql`SELECT 1 FROM custom_workers WHERE owner_id = ${worker.thread_id} LIMIT 1`)
        .length > 0;
    return yield* allocation.value
      .reroute(target.id, target.modelSelection, { rejected, switchAccount: !supervises })
      .pipe(
        Effect.catch((cause): Effect.Effect<ProviderAllocation.UsageRoute> =>
          rejected
            ? Effect.logWarning("Usage routing unavailable; retrying on this account later", {
                cause,
              }).pipe(
                Effect.andThen(later(USAGE_RETRY_MS)),
                Effect.map((until) => ({ _tag: "wait", until, observed: false, long: false })),
              )
            : Effect.succeed(proceed),
        ),
      );
  });
  /** Applies an account switch now; returns when the assignment may start and what to tell the master. */
  const settleUsageRoute = Effect.fn(function* (
    worker: Worker,
    target: OrchestrationThreadShell,
    route: ProviderAllocation.UsageRoute,
  ) {
    const providers = yield* catalog.getProviders;
    const label = (id: string) => providers.find((p) => p.instanceId === id)?.displayName ?? id;
    const from = label(target.modelSelection.instanceId);
    if (route._tag === "switch") {
      const switched = yield* controlUnlocked(ThreadId.make(worker.owner_id!), {
        threadId: target.id,
        modelSelection: route.selection,
      }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Worker account switch failed; waiting instead", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (switched)
        return {
          resumeAt: null,
          whenClear: false,
          waiting: null,
          notice: route.modelChanged
            ? ([
                "usage-switch",
                `switched ${target.title} from ${from} ${target.modelSelection.model} to ${label(route.selection.instanceId)} ${route.selection.model} after a usage limit`,
              ] as const)
            : null,
        };
    }
    const resumeAt =
      route._tag === "wait"
        ? route.until
        : route._tag === "switch"
          ? yield* later(USAGE_RETRY_MS)
          : null;
    if (resumeAt === null) return { resumeAt, whenClear: false, waiting: null, notice: null };
    return {
      resumeAt,
      whenClear: route._tag === "wait" && route.observed,
      waiting: `Waiting for ${from} until ${resumeAt}; resumes by itself.`,
      notice:
        route._tag === "wait" && route.long
          ? ([
              "usage-wait",
              `${target.title} is waiting for ${from} until ${resumeAt} (usage limit or cap) and resumes by itself. Switch its account to resume sooner.`,
            ] as const)
          : null,
    };
  });
  /** One wait notice per assignment, however many times its retries have to wait again. */
  const notifyUsageRoute = Effect.fn(function* (
    worker: Worker,
    job: Job,
    outcome: Effect.Success<ReturnType<typeof settleUsageRoute>>,
  ) {
    if (!outcome.notice) return;
    const [suffix, detail] = outcome.notice;
    if (suffix === "usage-wait") {
      const attempts = job.id.split("usage-retry:");
      const root = attempts.at(-1)!;
      const chain = attempts.map(
        (_, index) => `notice:${"usage-retry:".repeat(index)}${root}:usage-wait`,
      );
      if (
        (yield* sql`SELECT 1 FROM custom_worker_jobs WHERE ${sql.in("id", chain)} LIMIT 1`).length
      )
        return;
    }
    yield* report(worker, job, suffix, detail);
  });
  /**
   * Before an assignment starts on an account already known to be limited or capped: move the
   * worker to another account, or hold the assignment until the provider reset. True holds it
   * for this pass.
   */
  const holdForUsage = Effect.fn(function* (job: Job, worker: Worker) {
    if (
      worker.state !== "ready" ||
      worker.owner_id === null ||
      Option.isNone(allocation) ||
      !(yield* settings.getSettings).workerAutoSwitchOnUsageLimit
    )
      return false;
    const shell = yield* snapshots.getThreadShellById(ThreadId.make(job.target_id));
    if (Option.isNone(shell)) return false;
    const target = shell.value;
    if (!(yield* allocation.value.limited(target.modelSelection))) return false;
    // A running turn finishes where it is; a new assignment is not steered into it.
    if (yield* busy(target)) return true;
    const route = yield* usageRoute(worker, target, false);
    if (route._tag === "proceed") return false;
    const outcome = yield* settleUsageRoute(worker, target, route);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE custom_worker_jobs SET resume_at = ${outcome.resumeAt}, resume_when_clear = ${outcome.whenClear ? 1 : 0}, error = ${outcome.waiting} WHERE id = ${job.id}`;
        yield* notifyUsageRoute(worker, job, outcome);
      }),
    );
    // A switched worker starts on the next pass, from its new settings.
    if (outcome.resumeAt === null) yield* Queue.offer(drainRequests, undefined);
    return true;
  });

  const refreshJobs = Effect.fn(function* () {
    // Adopt direct input without replaying superseded historical turns on upgrade.
    // Persist it as already submitted: observing a turn must never send it again.
    yield* sql`INSERT INTO custom_worker_jobs
      (id, worker_id, target_id, kind, prompt, created_at, state, turn_id, dispatched_at)
      SELECT 'direct:' || w.thread_id || ':' || t.turn_id, w.thread_id, w.thread_id,
        'work', COALESCE(m.text, ''), t.requested_at, 'submitted', t.turn_id, t.requested_at
      FROM custom_workers w
      JOIN projection_threads p ON p.thread_id = w.thread_id
      JOIN projection_turns t ON t.thread_id = w.thread_id
      LEFT JOIN projection_thread_messages m ON m.thread_id = t.thread_id AND m.message_id = t.pending_message_id
      WHERE w.state = 'ready' AND t.turn_id IS NOT NULL
        AND p.deleted_at IS NULL AND p.archived_at IS NULL AND p.settled_at IS NULL
        AND t.row_id = (SELECT MAX(row_id) FROM projection_turns WHERE thread_id = w.thread_id AND turn_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM custom_worker_jobs j WHERE j.worker_id = w.thread_id AND j.kind = 'work'
          AND (j.turn_id = t.turn_id OR 'worker-job:' || j.id = t.pending_message_id
            OR (j.kind = 'work' AND j.state = 'submitted' AND j.turn_id IS NULL)))
      ON CONFLICT(id) DO NOTHING`;
    // Paused workers keep unreported outcomes for when reports resume, without
    // revisiting every one of them on each pass.
    const jobs = yield* sql<Job>`SELECT * FROM custom_worker_jobs
      WHERE kind = 'work' AND (state = 'submitted' OR (reported = 0 AND state IN ('completed', 'error', 'interrupted')
        AND worker_id IN (SELECT thread_id FROM custom_workers WHERE notify = 1)))
      ORDER BY rowid`;
    for (const workerId of new Set(jobs.map((job) => job.worker_id)))
      yield* refreshCommunicationClock(sql, workerId);
    for (const job of jobs) {
      const workers =
        yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${job.worker_id}`;
      const worker = workers[0];
      if (!worker) continue;
      // A busy send uses the normal turn path. Its provider receipt, rather
      // than command acceptance, tells us whether steering actually succeeded.
      const steering =
        job.state === "submitted" &&
        (yield* sql`SELECT 1 FROM orchestration_command_receipts
          WHERE command_id = ${`worker-job:${job.id}:${job.attempt}:steer`} AND status = 'accepted'`)
          .length > 0;
      const delivery = steering
        ? (yield* sql<{ kind: string; turn_id: string | null }>`SELECT kind, turn_id
            FROM projection_thread_activities WHERE thread_id = ${job.target_id}
              AND kind IN ('provider.turn.steered', 'provider.turn.start.failed')
              AND json_extract(payload_json, '$.requestId') = ${`worker-job:${job.id}`}
            ORDER BY rowid DESC LIMIT 1`)[0]
        : undefined;
      if (delivery?.kind === "provider.turn.start.failed") {
        // Retry once idle, retaining the same durable job and message identity.
        yield* sql`UPDATE custom_worker_jobs SET state = 'queued', attempt = attempt + 1,
          turn_id = NULL, dispatched_at = NULL, error = NULL WHERE id = ${job.id}`;
        continue;
      }
      const turns = yield* sql<{
        state: string;
        turn_id: string | null;
      }>`SELECT state, turn_id FROM projection_turns
        WHERE row_id IN (
          SELECT row_id FROM projection_turns WHERE thread_id = ${job.target_id}
            AND pending_message_id = ${`worker-job:${job.id}`}
          UNION ALL
          SELECT row_id FROM projection_turns WHERE thread_id = ${job.target_id} AND turn_id = ${delivery?.turn_id ?? job.turn_id})
        ORDER BY row_id DESC LIMIT 1`;
      let turn = turns[0];
      if (!turn && job.state === "submitted") {
        const started = yield* sql<{
          state: string;
          turn_id: string | null;
        }>`SELECT state, turn_id FROM projection_turns AS t
          WHERE thread_id = ${job.target_id} AND turn_id IS NOT NULL AND pending_message_id IS NULL
            AND requested_at >= ${job.dispatched_at ?? job.created_at}
            AND NOT EXISTS (SELECT 1 FROM custom_worker_jobs WHERE turn_id = t.turn_id AND kind = 'work')
          ORDER BY row_id LIMIT 1`;
        turn = started[0];
      }
      if (turn?.turn_id && turn.turn_id !== job.turn_id) {
        yield* sql`UPDATE custom_worker_jobs SET turn_id = ${turn.turn_id} WHERE id = ${job.id}`;
        // Recover first delivery for legacy turns lacking a pending-message ID,
        // before a terminal job leaves the active lookup.
        yield* refreshCommunicationClock(sql, job.worker_id);
      }
      const session = yield* snapshots.getThreadShellById(ThreadId.make(job.target_id));
      let state = turn?.state ?? job.state;
      let error = job.error;
      let failedStart = false;
      const sessionInstance = Option.isSome(session)
        ? session.value.session?.providerInstanceId
        : undefined;
      const switching =
        sessionInstance !== undefined &&
        sessionInstance !== decodePlan(worker.plan_json).modelSelection.instanceId;
      if (state === "error" && !error && Option.isSome(session))
        error = session.value.session?.lastError ?? "Provider turn failed.";
      // Failed startup removes the pending placeholder without ever allocating a native turn.
      if (!turn && job.state === "submitted") {
        const failed = yield* sql<{
          summary: string;
        }>`SELECT summary FROM projection_thread_activities
          WHERE thread_id = ${job.target_id} AND kind = 'provider.turn.start.failed'
            AND json_extract(payload_json, '$.requestId') = ${`worker-job:${job.id}`} LIMIT 1`;
        failedStart = failed[0] !== undefined;
        if (
          failed[0] ||
          Option.isNone(session) ||
          (Option.isSome(session) &&
            !switching &&
            ["error", "interrupted", "stopped"].includes(session.value.session?.status ?? ""))
        ) {
          state = "error";
          error =
            failed[0]?.summary ??
            (Option.isSome(session) ? session.value.session?.lastError : null) ??
            "Worker stopped before its turn started.";
        }
      }
      const limitError = USAGE_LIMIT_ERROR.test(error ?? "");
      if (
        state === "error" &&
        (turn?.state === "error" || failedStart) &&
        job.state === "submitted" &&
        worker.state === "ready" &&
        worker.owner_id !== null &&
        (limitError || MODEL_CAPACITY_ERROR.test(error ?? "")) &&
        (yield* settings.getSettings).workerAutoSwitchOnUsageLimit &&
        Option.isSome(allocation) &&
        Option.isSome(session) &&
        session.value.archivedAt === null &&
        session.value.settledAt === null &&
        session.value.snoozedUntil == null &&
        !(yield* busy(session.value)) &&
        // The reminder is not work to resume; its failure reaches the master as a runtime notice.
        job.prompt !== UNREPORTED_REMINDER &&
        // A turn the worker started itself after reporting done has nothing left to resume.
        (job.prompt.trim() !== "" ||
          (yield* sql<{ kind: string }>`SELECT kind FROM custom_worker_jobs
            WHERE worker_id = ${worker.thread_id} AND (kind = 'done' OR (kind = 'work' AND id NOT LIKE 'direct:%'))
            ORDER BY rowid DESC LIMIT 1`)[0]?.kind !== "done")
      ) {
        const retryId = `usage-retry:${job.id}`;
        if (!(yield* sql`SELECT 1 FROM custom_worker_jobs WHERE id = ${retryId}`).length) {
          const recovered = yield* Effect.gen(function* () {
            const target = session.value;
            // Claim this failure before rerouting. Only submitted jobs recover, so a restart
            // cannot repeat the attempt; a retry that is limited again recovers as its own job.
            yield* sql`UPDATE custom_worker_jobs SET state = 'error', error = ${error} WHERE id = ${job.id}`;
            const routed = limitError ? yield* usageRoute(worker, target, true) : undefined;
            // No reading explains the refusal: an overloaded model is tried again after 5 minutes
            // and an unexplained limit after 30, doubling each time it repeats, up to 6 hours.
            const repeats = job.id.split("usage-retry:").length - 1;
            const route =
              routed?._tag === "switch" || (routed?._tag === "wait" && routed.observed)
                ? routed
                : {
                    _tag: "wait" as const,
                    until: yield* later(Math.min(360, (routed ? 30 : 5) * 2 ** repeats) * 60_000),
                    observed: false,
                    long: false,
                  };
            const outcome = yield* settleUsageRoute(worker, target, route);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at, resume_at, resume_when_clear, error)
                  VALUES (${retryId}, ${worker.thread_id}, ${worker.thread_id}, 'work', ${job.prompt.trim() ? job.prompt : USAGE_RESUME_PROMPT}, ${yield* now}, ${outcome.resumeAt}, ${outcome.whenClear ? 1 : 0}, ${outcome.waiting})`;
                yield* sql`UPDATE custom_worker_jobs SET reported = 1 WHERE id = ${job.id}`;
                yield* notifyUsageRoute(worker, { ...job, id: retryId }, outcome);
              }),
            );
            return true;
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Worker usage-limit recovery failed", { cause }).pipe(
                Effect.as(false),
              ),
            ),
          );
          if (recovered) continue;
        }
      }
      if (terminal(state)) {
        const replies = yield* sql<{ text: string }>`SELECT text FROM projection_thread_messages
          WHERE thread_id = ${job.target_id} AND turn_id = ${turn?.turn_id ?? job.turn_id} AND role = 'assistant'
          ORDER BY created_at DESC, message_id DESC LIMIT 1`;
        const selfStarted = job.id.startsWith("direct:") && job.prompt === "";
        const backgroundLive =
          selfStarted && Option.isSome(session) && session.value.backgroundLiveness != null;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            if (
              !job.reported &&
              job.state === "submitted" &&
              state !== "completed" &&
              !turn?.turn_id
            )
              yield* sql`UPDATE custom_workers SET communication_anchor_at = MAX(COALESCE(communication_anchor_at, ''), ${yield* now}) WHERE thread_id = ${worker.thread_id}`;
            if (worker.notify && !job.reported && !backgroundLive && state !== "completed")
              yield* report(
                worker,
                job,
                "terminal",
                `Runtime state: ${state}${selfStarted ? " (turn started by the worker)" : ""}${error ? `\nError: ${error}` : ""}\n${(replies[0]?.text ?? "").slice(0, 600)}`,
              );
            if (
              state === "completed" &&
              !job.reported &&
              worker.notify &&
              worker.state === "ready" &&
              worker.owner_id !== null &&
              Option.isSome(session) &&
              session.value.archivedAt === null &&
              session.value.settledAt === null
            )
              yield* followUpUnreported(worker, job, session.value, replies[0]?.text ?? "");
            yield* sql`UPDATE custom_worker_jobs SET state = ${state}, error = ${error},
            turn_id = ${turn?.turn_id ?? job.turn_id}, reported = ${worker.notify ? 1 : job.reported} WHERE id = ${job.id}`;
          }),
        );
      } else {
        const questions = yield* sql<{
          activity_id: string;
          summary: string;
          payload_json: string;
        }>`SELECT activity_id, summary, payload_json FROM projection_thread_activities AS a
          WHERE thread_id = ${job.target_id} AND turn_id IS ${turn?.turn_id ?? job.turn_id}
            AND created_at >= ${job.dispatched_at ?? job.created_at}
            AND kind IN ('user-input.requested', 'approval.requested')
            AND NOT EXISTS (SELECT 1 FROM custom_worker_jobs WHERE id = ${`notice:${job.id}:`} || a.activity_id)`;
        for (const question of questions) {
          // The first line says what is being asked, so a short view of this notice can too.
          const asked = describeInputRequest(question.payload_json);
          yield* report(
            worker,
            job,
            question.activity_id,
            `Needs input: ${question.summary}${asked ? ` — ${asked}` : ""}\n${question.payload_json.slice(0, 600)}`,
          );
        }
      }
    }
  });
  const submitReport = Effect.fn("WorkerControls.report")(
    function* (workerId: ThreadId, input: typeof ReportInput.Type) {
      const rows =
        yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${workerId} AND state = 'ready'`;
      const worker = rows[0];
      if (!worker || worker.owner_id === null)
        return yield* new WorkerError({
          message: "This session is not a managed T3 worker; it has no master to report to.",
        });
      // A review is finished work: it is stored and delivered as done. A note is routed like
      // the other reports but never counts as one, so the assignment stays open.
      const kind = input.outcome === "review" ? "done" : input.outcome;
      const outcome =
        input.outcome === "done"
          ? "done"
          : input.outcome === "review"
            ? "done, needs review"
            : input.outcome === "note"
              ? "note, assignment continues"
              : `blocked, needs ${input.needs === "user" ? "the user" : "the master"}`;
      const review = kind === "done" ? REVIEW_DONE : kind === "note" ? REVIEW_NOTE : REVIEW_BLOCKED;
      const body = `\nWorker: ${workerId}\nOutcome: ${outcome}\n${input.summary}${input.evidence ? `\nEvidence: ${input.evidence}` : ""}\n\n${review}`;
      let requestId = input.clientRequestId;
      if (!requestId) {
        // The same result for the same assignment is the same report, so a retry never duplicates it.
        const assignment = (yield* sql<{
          id: string;
        }>`SELECT id FROM custom_worker_jobs WHERE worker_id = ${workerId} AND kind = 'work' ORDER BY rowid DESC LIMIT 1`)[0]
          ?.id;
        const digest = yield* crypto.digest(
          "SHA-256",
          new TextEncoder().encode(`${assignment ?? ""}${body}`),
        );
        requestId = Buffer.from(digest).toString("hex").slice(0, 32);
      }
      const reportId = `report:${workerId}:${requestId}`;
      if (
        kind === "blocked" &&
        !(yield* sql`SELECT 1 FROM custom_worker_jobs WHERE id = ${reportId}`).length
      )
        yield* assertCommunicationAllowed(workerId);
      const source = yield* thread(workerId);
      const limits = yield* renewal;
      const work = yield* workOf(workerId, limits);
      const context = (yield* sql<{
        used: number | null;
      }>`SELECT json_extract(payload_json, '$.usedTokens') AS used FROM projection_thread_activities
        WHERE kind = 'context-window.updated' AND thread_id = ${workerId} ORDER BY created_at DESC LIMIT 1`)[0]
        ?.used;
      const workerLines = [
        ...(work
          ? [
              workLine(
                "Worker working time",
                work,
                limits.workerHours * work.renewalScale,
                limits.workerHardHours === null
                  ? "Consider renewing this worker; this warning does not stop work."
                  : `Automatic renewal is configured at ${limits.workerHardHours * work.renewalScale} h and waits for a safe turn boundary.`,
              ),
            ]
          : []),
        ...(typeof context === "number" ? [contextLine(context, limits.workerContextTokens)] : []),
      ];
      // A remote master adds its own line when the report arrives there.
      const usage =
        (workerLines.length ? `\n\n${workerLines.join("\n")}` : "") +
        (parsePeerRef(worker.owner_id) ? "" : yield* masterLine(worker.owner_id));
      const createdAt = yield* now;
      const turnId = source.session?.activeTurnId ?? source.latestTurn?.turnId ?? null;
      // Persisted without the queue lock so a report is never lost behind a long
      // pass. Reading the owner in the insert keeps it consistent with a handoff,
      // which retargets queued reports in one transaction.
      yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at, turn_id)
        SELECT ${reportId}, thread_id, CASE WHEN json_extract(plan_json, '$.organizationHosts') IS NOT NULL
          AND json_extract(plan_json, '$.authorityEnvironmentId') != ${(yield* peers.localEnvironment).environmentId}
          THEN 'peer:' || json_extract(plan_json, '$.authorityEnvironmentId') || ':' || thread_id ELSE owner_id END, ${kind}, ${reportHeader(source.title, createdAt) + body + usage}, ${createdAt}, ${turnId}
        FROM custom_workers WHERE thread_id = ${workerId} AND owner_id IS NOT NULL
        ON CONFLICT(id) DO NOTHING`;
      const job = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${reportId}`)[0];
      // Titles and working time can change after submission. Match the report body
      // while retaining its saved header, including reports from before timestamps.
      if (
        !job ||
        job.kind !== kind ||
        !job.prompt.slice(job.prompt.indexOf(`\nWorker: ${workerId}\n`)).startsWith(body)
      )
        return yield* new WorkerError({
          message: "This report ID already belongs to a different assignment.",
        });
      return job.id;
    },
    sql.withTransaction,
    Effect.mapError(failure),
  );
  const submitMessage = Effect.fn("WorkerControls.message")(function* (
    senderId: ThreadId,
    input: typeof SendInput.Type,
  ) {
    if (senderId === input.threadId)
      return yield* new WorkerError({ message: "Choose another session as the recipient." });
    const sender = yield* thread(senderId);
    const target = yield* thread(input.threadId);
    if (target.archivedAt !== null)
      return yield* new WorkerError({
        message: "The recipient is archived. Unarchive it before messaging.",
      });
    const job = yield* enqueue(
      `message:${senderId}:${input.clientRequestId}`,
      { thread_id: senderId },
      target.id,
      "message",
      formatPeerMessage({
        senderId,
        senderTitle: sender.title,
        time: reportClock(yield* now),
        body: input.prompt,
      }),
    );
    watched.add(senderId);
    watched.add(target.id);
    return job.id;
  }, Effect.mapError(failure));
  // Finished reports wake an idle master immediately. While it is working,
  // collect them into one digest for the end of its turn.
  const batchDoneReports = Effect.fn(function* () {
    const pending = yield* sql<Job>`SELECT j.* FROM custom_worker_jobs j
      JOIN custom_workers w ON w.thread_id = j.worker_id
      WHERE j.kind = 'done' AND j.state = 'queued' AND j.target_id NOT LIKE 'peer:%' AND w.notify = 1 AND w.owner_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM custom_session_moves m WHERE m.locked = 1
          AND (m.thread_id = j.worker_id OR m.thread_id = j.target_id))
        AND NOT EXISTS (SELECT 1 FROM orchestration_command_receipts r
          WHERE r.command_id = 'worker-report-visible:' || j.id AND r.status = 'accepted')
      ORDER BY j.rowid`;
    const held = new Set<string>();
    for (const target of new Set(pending.map((job) => job.target_id))) {
      const group = pending.filter((job) => job.target_id === target);
      const masterThread = yield* thread(target);
      if (
        masterThread.session?.activeTurnId ||
        ["starting", "running"].includes(masterThread.session?.status ?? "") ||
        masterThread.latestTurn?.state === "running"
      ) {
        for (const job of group) held.add(job.id);
        continue;
      }
      if (group.length < 2) continue;
      // One message: each report without its review text, then one review and
      // the master's latest working-time line.
      const split = group.map((job) => {
        const [head, tail = ""] = job.prompt.split(`\n\n${REVIEW_DONE}`);
        const lines = tail.split("\n");
        return {
          body: [
            head,
            ...lines.filter(
              (line) => line.startsWith("Worker working time") || line.startsWith("Worker context"),
            ),
          ].join("\n"),
          master: lines.find((line) => line.startsWith("Your working time as master")),
        };
      });
      const master = split.at(-1)?.master;
      const prompt = `[T3 worker reports — ${group.length} finished]\n\n${split.map((part) => part.body).join("\n\n")}\n\n${REVIEW_DONE}${master ? `\n${master}` : ""}`;
      const createdAt = yield* now;
      const digestId = `digest:${target}:${yield* crypto.randomUUIDv4}`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at, report_ids_json)
            VALUES (${digestId}, ${group[0]!.worker_id}, ${target}, 'done', ${prompt}, ${createdAt}, ${encodeUnknown(group.map((job) => job.id))})
            ON CONFLICT(id) DO NOTHING`;
          yield* sql`UPDATE custom_worker_jobs SET state = 'completed'
            WHERE ${sql.in(
              "id",
              group.map((job) => job.id),
            )}`;
        }),
      );
    }
    return held;
  });
  const drainJobs = Effect.fn("WorkerControls.drain")(function* () {
    yield* refreshJobs();
    yield* processRenewals();
    if (!(yield* sql`SELECT 1 FROM custom_ownership_reservation`).length) yield* processHandoffs();
    // Install committed ownership routes before any report can reach its owner.
    yield* syncOwnershipChanges();
    // Refresh historical master copies before forming digests or dispatching
    // pending reports. An offline execution host cannot authorize stale delivery.
    const staleReports = new Set<string>();
    const remoteWorkers =
      yield* sql<Worker>`SELECT w.* FROM custom_workers w WHERE w.state = 'remote' AND EXISTS (
        SELECT 1 FROM custom_worker_jobs j WHERE j.state = 'queued'
          AND ((j.worker_id = w.thread_id AND j.kind IN ('notice', 'done', 'blocked', 'note'))
            OR (j.id LIKE 'digest:%' AND instr(j.prompt, 'Worker: ' || w.thread_id || char(10)) > 0)))`;
    for (const record of remoteWorkers) {
      const refreshed = yield* Effect.gen(function* () {
        const snapshot = yield* canonicalOrganization(ThreadId.make(record.thread_id));
        yield* applyOrganization({
          snapshot,
          owner: snapshot.owner,
          ownerRuntimeMode: snapshot.plan.ownerRuntimeMode,
          hosts: [
            ...new Set([
              ...(snapshot.plan.organizationHosts ?? []),
              (yield* peers.localEnvironment).environmentId,
            ]),
          ],
          revision: snapshot.revision,
        }).pipe(sql.withTransaction);
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!refreshed) staleReports.add(record.thread_id);
    }
    const held = staleReports.size ? new Set<string>() : yield* batchDoneReports();
    // Old builds queued turn completions as assignment completions. Retire
    // only those undelivered automatic notices; retain input/error notices.
    yield* sql`UPDATE custom_worker_jobs SET state = 'cancelled'
        WHERE kind = 'notice' AND state = 'queued' AND id IN (
          SELECT 'notice:' || id || ':terminal' FROM custom_worker_jobs
          WHERE kind = 'work' AND state = 'completed'
        )`;
    const jobs =
      yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE state = 'queued' ORDER BY CASE WHEN id LIKE 'handoff-start:%' THEN 0 WHEN id LIKE 'usage-retry:%' THEN 2 WHEN kind = 'work' THEN 3 ELSE 1 END, rowid`;
    let communicationDeadline: number | undefined;
    const blocked = new Set<string>();
    const unreachable = new Set<string>();
    const passAt = DateTime.toEpochMillis(yield* DateTime.now);
    const parked = Effect.fn(function* (job: Job) {
      if (
        ["done", "blocked", "notice", "note"].includes(job.kind) &&
        (yield* sql`SELECT 1 FROM custom_ownership_reservation`).length
      )
        return true;
      // Transfers park pending assignments/reports instead of turning a move
      // into a failed assignment. The move owns routing until commit/cancel.
      return (
        (yield* sql`SELECT 1 FROM custom_session_moves WHERE locked = 1 AND
        (thread_id = ${job.target_id} OR thread_id = ${job.worker_id}) AND (state != 'complete' OR ${job.kind} = 'work') LIMIT 1`)
          .length > 0
      );
    });
    const sameRouting = (a: Worker | undefined, b: Worker | undefined) =>
      a?.state === b?.state &&
      a?.owner_id === b?.owner_id &&
      a?.notify === b?.notify &&
      a?.plan_json === b?.plan_json;
    // Peer calls lend `lock` out, so a job may change while this pass handles it.
    let changed = false;
    for (const listed of jobs) {
      const job =
        (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${listed.id} AND state = 'queued'`)[0];
      if (!job || blocked.has(job.target_id) || held.has(job.id)) continue;

      if (
        staleReports.has(job.worker_id) &&
        ["done", "blocked", "notice", "note"].includes(job.kind)
      )
        continue;
      if (yield* parked(job)) continue;
      const workers =
        yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${job.worker_id}`;
      const worker = workers[0];
      // An assignment waiting for a provider reset keeps its place; the timer below wakes it.
      // A wait on an exhaustion that readings or caps showed ends early once they show it gone.
      if (
        job.kind === "work" &&
        job.resume_at &&
        Date.parse(job.resume_at) > passAt &&
        !(
          job.resume_when_clear &&
          worker &&
          Option.isSome(allocation) &&
          !(yield* allocation.value
            .limited(decodePlan(worker.plan_json).modelSelection)
            .pipe(Effect.orElseSucceed(() => true)))
        )
      ) {
        const deadline = Date.parse(job.resume_at);
        communicationDeadline = Math.min(communicationDeadline ?? deadline, deadline);
        blocked.add(job.target_id);
        continue;
      }
      // Peer messages share durable delivery, not worker ownership/control.
      const preparing = yield* sql`SELECT 1 FROM custom_orchestrator_handoffs
          WHERE thread_id = ${job.target_id} AND state != 'completed'`;
      if (preparing.length && job.id === `spawn:${job.target_id}`) continue;
      if (job.kind !== "message") {
        // A master's record of a peer worker receives that worker's forwarded reports.
        if (!worker || (worker.state !== "ready" && worker.state !== "remote")) continue;
        if (job.kind !== "work" && (!worker.notify || worker.owner_id === null)) continue;
      }
      if (job.kind === "nudge" && (yield* superseded(job.id))) {
        yield* sql`UPDATE custom_worker_jobs SET state = 'cancelled' WHERE id = ${job.id}`;
        continue;
      }
      if (
        worker &&
        (job.kind === "notice" || job.kind === "blocked") &&
        // The waiting assignment has not started, so its communication window would hold this back.
        !job.id.endsWith(":usage-wait")
      ) {
        const status = yield* communicationStatus(worker.thread_id, job.id).pipe(
          Effect.catch((cause) =>
            sql`UPDATE custom_worker_jobs SET error = ${failure(cause).message} WHERE id = ${job.id}`.pipe(
              Effect.as(undefined),
            ),
          ),
        );
        // An unreachable executor cannot authorize delivery. Existing peer retry
        // activity handles reconnection; never reinterpret failure as permission.
        if (!status) continue;
        if (job.error !== null)
          yield* sql`UPDATE custom_worker_jobs SET error = NULL WHERE id = ${job.id}`;
        if (!status.relevant) {
          yield* sql`UPDATE custom_worker_jobs SET state = 'cancelled' WHERE id = ${job.id}`;
          continue;
        }
        if (status.remainingMs > 0) {
          if (!status.pendingDelivery) {
            const deadline = DateTime.toEpochMillis(yield* DateTime.now) + status.remainingMs;
            communicationDeadline = Math.min(communicationDeadline ?? deadline, deadline);
          }
          continue;
        }
      }
      // Recheck at delivery: a queued message cannot reach a session that has since
      // become the sender's worker or master. Internal handoff messages are not peer mail.
      let policy: typeof MessagePolicy.Type | undefined;
      if (job.kind === "message" && !job.id.startsWith("handoff-")) {
        policy = yield* messagePolicy(job.worker_id, job.target_id).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              const transient = "_tag" in cause && cause._tag === "PeerUnavailable";
              yield* sql`UPDATE custom_worker_jobs SET state = ${transient ? "queued" : "error"}, error = ${failure(cause).message} WHERE id = ${job.id}`;
              return undefined;
            }),
          ),
        );
        if (!policy) continue;
      }
      // A linked server may have retargeted, reserved or parked this job, or
      // moved its worker, during the checks above. The next pass starts over.
      const latest = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${job.id}`)[0];
      if (
        latest?.state !== "queued" ||
        latest.target_id !== job.target_id ||
        latest.attempt !== job.attempt ||
        !sameRouting(
          (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${job.worker_id}`)[0],
          worker,
        ) ||
        (yield* parked(job))
      ) {
        changed = true;
        continue;
      }
      const remote = parsePeerRef(job.target_id);
      if (
        !remote &&
        job.kind === "work" &&
        worker &&
        (yield* holdForUsage(job, worker).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Worker usage check failed; dispatching anyway", { cause }).pipe(
              Effect.as(false),
            ),
          ),
        ))
      ) {
        blocked.add(job.target_id);
        continue;
      }
      if (remote) {
        if (unreachable.has(remote.environmentId)) continue;
        const relocated =
          job.kind !== "message" &&
          (yield* sql`SELECT 1 FROM custom_session_moves
          WHERE direction = 'out' AND thread_id = ${remote.threadId} AND peer_environment_id = ${remote.environmentId}
          AND state IN ('committing', 'complete') LIMIT 1`).length > 0;
        const origin =
          relocated && worker?.state === "remote"
            ? decodePlan(worker.plan_json).environmentId
            : undefined;
        const originalPrefix = origin ? `peer:${origin}:` : undefined;
        const forwardedFrom =
          originalPrefix && job.id.startsWith(originalPrefix) ? origin : undefined;
        yield* peers
          .call(
            remote.environmentId,
            encodePeerRequest({
              _tag: "deliver",
              jobId: forwardedFrom ? job.id.slice(originalPrefix!.length) : job.id,
              ...(worker && decodePlan(worker.plan_json).organizationHosts
                ? {
                    deliveryId: job.id.startsWith("peer:")
                      ? job.id
                      : peerRef((yield* peers.localEnvironment).environmentId, job.id),
                  }
                : {}),
              kind: job.kind as "message" | "notice" | "done" | "blocked" | "note",
              senderThreadId: ThreadId.make(job.worker_id),
              recipientThreadId: remote.threadId,
              prompt: job.prompt,
              // Servers that still confirm peer messages compare this with their own check.
              ...(policy ? { policy } : {}),
              ...(relocated ? { relayedFor: remote.threadId } : {}),
              ...(forwardedFrom ? { forwardedFrom } : {}),
            }),
          )
          .pipe(
            Effect.andThen(
              sql`UPDATE custom_worker_jobs SET state = 'completed', error = NULL WHERE id = ${job.id}`,
            ),
            // Stays queued; the retry timer and later passes try again.
            Effect.catchTag("PeerUnavailable", (error) => {
              unreachable.add(remote.environmentId);
              return sql`UPDATE custom_worker_jobs SET error = ${error.message} WHERE id = ${job.id}`;
            }),
            Effect.catchTag(
              "PeerRejected",
              (error) =>
                sql`UPDATE custom_worker_jobs SET state = 'error', error = ${error.message} WHERE id = ${job.id}`,
            ),
          );
        continue;
      }
      let steering = false;
      const attempt = Effect.gen(function* () {
        let commandId = CommandId.make(`worker-job:${job.id}:${job.attempt}`);
        const receipts = yield* sql<{
          command_id: string;
          status: string;
          error: string | null;
        }>`SELECT command_id, status, error FROM orchestration_command_receipts WHERE command_id IN (${commandId}, ${`${commandId}:steer`})`;
        steering = receipts[0]?.command_id.endsWith(":steer") ?? false;
        if (receipts[0]?.status === "accepted") {
          yield* sql`UPDATE custom_worker_jobs SET state = ${job.kind !== "work" ? "completed" : "submitted"}, error = NULL WHERE id = ${job.id}`;
          return;
        }
        if (receipts[0]?.status === "rejected")
          return yield* new WorkerError({
            message: receipts[0].error ?? "Dispatch was rejected.",
          });
        const baseTarget = yield* thread(job.target_id);
        const bases = yield* BaseSessions.BaseSessions.pipe(
          Effect.provide(baseLayer),
          Effect.provide(baseContext),
        );
        const baseDispatchedAt = job.dispatched_at ?? job.created_at;
        const baseInput = {
          type: "thread.turn.start" as const,
          commandId,
          threadId: baseTarget.id,
          message: {
            messageId: MessageId.make(`worker-job:${job.id}`),
            role: "user" as const,
            text: job.prompt,
            attachments: [],
          },
          modelSelection: baseTarget.modelSelection,
          runtimeMode: baseTarget.runtimeMode,
          interactionMode: baseTarget.interactionMode,
          createdAt: baseDispatchedAt,
        };
        if (yield* bases.shouldRoute(baseInput)) {
          if (job.kind !== "message")
            return yield* new WorkerError({
              message:
                "Base session protected. Send ordinary tasks through t3_base_submit; worker ownership remains on the original session.",
            });
          yield* sql`UPDATE custom_worker_jobs SET dispatched_at = ${baseDispatchedAt} WHERE id = ${job.id}`;
          const result = yield* bases.submit(baseInput);
          yield* sql`UPDATE custom_worker_jobs SET target_id = ${result.threadId ?? baseTarget.id}, state = 'completed', error = NULL WHERE id = ${job.id}`;
          return;
        }
        const isReport = job.kind !== "work";
        // Persist reports independently of starting/steering a turn. Stop,
        // snooze and archive may suppress the wake-up, never the visible report.
        // Held reports are retried on every pass, so skip the engine queue once
        // that copy is accepted.
        const visible = isReport
          ? yield* sql`SELECT 1 FROM orchestration_command_receipts
              WHERE command_id = ${`worker-report-visible:${job.id}`}
                AND aggregate_id = ${job.target_id} AND status = 'accepted'`
          : [];
        if (isReport && visible.length === 0) {
          yield* engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make(`worker-report-visible:${job.id}`),
            threadId: ThreadId.make(job.target_id),
            message: {
              messageId: MessageId.make(`worker-job:${job.id}`),
              text: job.prompt,
              attachments: [],
            },
            createdAt: yield* now,
          });
        }
        const sequence = yield* engine.latestSequence;
        const target = yield* thread(job.target_id);
        if (target.archivedAt !== null || target.snoozedUntil != null) return;
        if (isReport) {
          // Ignore our own wake-ups when deciding whether the owner pressed
          // Stop. Persisted intent survives restarts; normal input resumes it.
          const intent = yield* sql.unsafe<{ event_type: string }>(workerWakeIntentSql, [
            target.id,
          ]);
          if (intent[0]?.event_type === "thread.turn-interrupt-requested") return;
        } else if (yield* busy(target)) {
          // Startup and a failed steer keep today's queue.
          // A settings change is for the next turn, never the running provider.
          const changedSettings = yield* sql`SELECT 1 FROM orchestration_events
            WHERE stream_id = ${target.id} AND event_type = 'thread.meta-updated'
              AND json_extract(payload_json, '$.modelSelection') IS NOT NULL
              AND sequence > COALESCE((SELECT MAX(sequence) FROM orchestration_events
                WHERE stream_id = ${target.id} AND event_type = 'thread.turn-start-requested'), 0)
            LIMIT 1`;
          if (
            job.attempt > 0 ||
            target.session?.status !== "running" ||
            !target.session.activeTurnId ||
            changedSettings.length
          ) {
            blocked.add(job.target_id);
            return;
          }
          steering = true;
          commandId = CommandId.make(`${commandId}:steer`);
        }
        if (job.kind === "work" && worker) yield* checkWorkerSettings(worker, target);
        const dispatchedAt = job.dispatched_at ?? (yield* now);
        yield* sql`UPDATE custom_worker_jobs SET dispatched_at = ${dispatchedAt} WHERE id = ${job.id}`;
        yield* engine.dispatch({
          type: "thread.turn.start",
          commandId,
          threadId: target.id,
          expectedThreadSequence: sequence,
          message: {
            messageId: MessageId.make(`worker-job:${job.id}`),
            role: "user",
            text: job.prompt,
            attachments: [],
          },
          modelSelection: target.modelSelection,
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          createdAt: dispatchedAt,
        });
        yield* sql`UPDATE custom_worker_jobs SET state = ${job.kind !== "work" ? "completed" : "submitted"}, error = NULL WHERE id = ${job.id}`;
        if (!isReport) blocked.add(job.target_id);
      });
      yield* attempt.pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const message = failure(cause).message;
            if (steering || message.includes("Worker dispatch precondition changed")) {
              blocked.add(job.target_id);
              yield* sql`UPDATE custom_worker_jobs SET attempt = attempt + 1 WHERE id = ${job.id}`;
              return;
            }
            yield* sql`UPDATE custom_worker_jobs SET state = 'error', error = ${message} WHERE id = ${job.id}`;

            yield* Effect.logWarning("Worker delivery failed", { requestId: job.id, message });
          }),
        ),
      );
    }
    if (changed) yield* Queue.offer(drainRequests, undefined);
    if (communicationTimer) yield* Fiber.interrupt(communicationTimer);
    communicationTimer = undefined;
    if (communicationDeadline !== undefined) {
      const deadline = communicationDeadline;
      // The timer reads the clock when it starts running, not when it is forked: time that
      // passes in between would otherwise be added to the wait.
      communicationTimer = yield* DateTime.now.pipe(
        Effect.flatMap((current) =>
          // Node's maximum timer delay is a platform limit, not a policy threshold.
          Effect.sleep(
            Math.min(Math.max(0, deadline - DateTime.toEpochMillis(current)), 2_147_483_647),
          ),
        ),
        Effect.andThen(Queue.offer(drainRequests, undefined)),
        Effect.asVoid,
        Effect.forkIn(scope),
      );
    }
  }, Effect.mapError(failure));
  const syncOwnershipChanges = Effect.fn(function* () {
    const changes = yield* sql<{
      id: string;
      result_json: string;
    }>`SELECT id, result_json FROM custom_session_ownership_changes WHERE announced = 0 ORDER BY rowid`;
    const unavailable = new Set<string>();
    for (const change of changes) {
      const result = decodeOwnershipResult(change.result_json);
      const worker =
        (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${result.threadId}`)[0];
      const organizationHosts = worker ? decodePlan(worker.plan_json).organizationHosts : undefined;
      if (organizationHosts) {
        const local = (yield* peers.localEnvironment).environmentId;
        let complete = true;
        for (const host of organizationHosts) {
          if (host === local) continue;
          const synced = yield* peers
            .call(host, { _tag: "organizationSynchronize", threadId: result.threadId })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
          if (!synced) complete = false;
        }
        if (complete)
          yield* sql`UPDATE custom_session_ownership_changes SET announced = 1 WHERE id = ${change.id}`;
        continue;
      }
      const environment =
        worker?.state === "remote" ? decodePlan(worker.plan_json).environmentId : undefined;
      if (environment) {
        if (unavailable.has(environment)) continue;
        const delivered = yield* peers
          .call(environment, { _tag: "synchronizeOwnership", threadId: result.threadId })
          .pipe(
            Effect.as(true),
            Effect.catch(() => {
              unavailable.add(environment);
              return Effect.succeed(false);
            }),
          );
        if (!delivered) continue;
      }
      yield* sql`UPDATE custom_session_ownership_changes SET announced = 1 WHERE id = ${change.id}`;
    }
  });
  const publishedOrganizations = new Map<string, string>();
  const publishOrganizations = Effect.fn(function* () {
    const ids = [...watched].filter((id): id is string => id !== null && !id.startsWith("peer:"));
    if (!ids.length) return;
    const local = yield* sql<{
      thread_id: string;
    }>`SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL AND ${sql.in("thread_id", ids)}`;
    const organizations = yield* querySessionOrganization(
      local.map((row) => ThreadId.make(row.thread_id)),
    );
    for (const [id, value] of organizations) {
      const serialized = encodeUnknown(value);
      if (publishedOrganizations.get(id) === serialized) continue;
      // A metadata-only event gives the normal shell stream a durable cursor.
      // It neither appends a transcript nor wakes the agent. A restart republishes
      // the compact projection, including changes committed before a crash.
      if (
        (yield* sql`SELECT 1 FROM custom_session_moves WHERE thread_id = ${id} AND direction = 'out' AND locked = 1 LIMIT 1`)
          .length
      )
        continue;
      yield* engine.dispatch({
        type: "thread.meta.update",
        threadId: id,
        commandId: CommandId.make(`worker-organization:${yield* crypto.randomUUIDv4}`),
      });
      publishedOrganizations.set(id, serialized);
    }
  });
  const drainAndPublish = () =>
    drainJobs().pipe(
      Effect.andThen(publishOrganizations()),
      Effect.provideService(LendsLockToPeers, true),
      Effect.mapError(failure),
    );
  const drain = () =>
    recoverOrganizations().pipe(
      Effect.andThen(passLock.withPermit(lock.withPermit(drainAndPublish()))),
      Effect.mapError(failure),
    );
  // Tool calls never wait behind a running pass: they deliver now when the queue
  // is free and otherwise leave their already persisted work to the next pass.
  const kick = () =>
    passLock
      .withPermitsIfAvailable(1)(lock.withPermitsIfAvailable(1)(drainAndPublish()))
      .pipe(
        Effect.flatMap((ran) =>
          Option.isSome(ran) && Option.isSome(ran.value)
            ? Effect.void
            : Queue.offer(drainRequests, undefined),
        ),
      );

  const peerResult =
    <A>(decode: (value: unknown) => A) =>
    (value: unknown) =>
      Effect.try({
        try: () => decode(value),
        catch: () =>
          new WorkerError({ message: "The linked environment sent an unexpected response." }),
      });
  const peerInput = <A>(decode: (value: unknown) => A, value: unknown) =>
    Effect.try({
      try: () => decode(value),
      catch: () => new WorkerError({ message: "Invalid request from the linked environment." }),
    });
  const callPeer = (environmentId: string, request: typeof PeerRequest.Type, timeoutMs?: number) =>
    peers.call(environmentId, encodePeerRequest(request), timeoutMs).pipe(
      Effect.mapError(
        (error) =>
          new WorkerError({
            message: error.message,
            ...(error._tag === "PeerRejected"
              ? { code: error.code, deletedThreadId: error.deletedThreadId }
              : {}),
          }),
      ),
    );
  /** A linked peer by label or ID; undefined when the name is this environment. */
  const resolvePeer = Effect.fn(function* (environment: string) {
    const local = yield* peers.localEnvironment;
    if (
      environment === local.environmentId ||
      environment.toLowerCase() === local.label.toLowerCase()
    )
      return undefined;
    const peer = yield* peers.resolve(environment);
    if (Option.isNone(peer))
      return yield* new WorkerError({
        message: `No linked environment named ${environment}. Link it with t3w peer link first.`,
      });
    return peer.value;
  });
  const peerLabel = (environmentId: string) =>
    peers
      .resolve(environmentId)
      .pipe(
        Effect.map(Option.match({ onNone: () => environmentId, onSome: (peer) => peer.label })),
      );
  // A master's record of a worker it owns in a peer environment.
  const remoteWorker = Effect.fn(function* (owner: string, id: string) {
    const rows =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${id} AND owner_id = ${owner} AND state = 'remote'`;
    return rows[0];
  });
  // Its computer deleted the worker (a settled-thread purge or the user), so
  // nothing is left to control or renew and the master stops tracking it.
  const deletedRemotely = (worker: Worker) => (error: object) =>
    "deletedThreadId" in error && error.deletedThreadId === worker.thread_id;
  const forgetRemote = (worker: Worker) =>
    sql`DELETE FROM custom_workers WHERE thread_id = ${worker.thread_id} AND state = 'remote'`;
  const forward = Effect.fn(function* (
    owner: ThreadId,
    worker: Worker,
    op: "describe" | "read" | "send" | "wait" | "control" | "settle",
    input: unknown,
    timeoutMs?: number,
  ) {
    const master = yield* thread(owner);
    return yield* callPeer(
      decodePlan(worker.plan_json).environmentId ?? "",
      {
        _tag: "worker",
        owner: {
          threadId: owner,
          runtimeMode: master.runtimeMode,
          interactionMode: master.interactionMode,
        },
        workerThreadId: ThreadId.make(worker.thread_id),
        op,
        input,
      },
      timeoutMs,
    ).pipe(
      Effect.catchIf(deletedRemotely(worker), (error) =>
        forgetRemote(worker).pipe(Effect.andThen(Effect.fail(error))),
      ),
    );
  });
  const asLocal = Effect.fn(function* (
    owner: ThreadId,
    worker: Worker,
    result: typeof WorkerResult.Type,
  ) {
    const environment = yield* peerLabel(decodePlan(worker.plan_json).environmentId ?? "");
    yield* sql`UPDATE custom_workers SET notify = ${result.notifications ? 1 : 0} WHERE thread_id = ${worker.thread_id}`;
    return { ...result, ownerThreadId: owner, environment };
  });
  const describeRemote = Effect.fn(function* (owner: ThreadId, worker: Worker) {
    const plan = decodePlan(worker.plan_json);
    return yield* forward(owner, worker, "describe", {}).pipe(
      Effect.flatMap(peerResult(decodeWorkerResult)),
      Effect.flatMap((result) => asLocal(owner, worker, result)),
      Effect.catchIf(deletedRemotely(worker), () => Effect.succeed(undefined)),
      Effect.catch((error) =>
        peerLabel(plan.environmentId ?? "").pipe(
          Effect.map((environment): typeof WorkerResult.Type => ({
            threadId: plan.threadId,
            ownerThreadId: owner,
            sourceThreadId: plan.sourceThreadId ?? null,
            title: plan.title,
            modelSelection: plan.modelSelection,
            state: "unreachable",
            error: error.message,
            notifications: true,
            latestRequest: null,
            pendingReports: 0,
            deliveryError: null,
            environment,
          })),
        ),
      ),
    );
  });
  const spawnRemote = Effect.fn("WorkerControls.spawnRemote")(function* (
    owner: ThreadId,
    environmentId: string,
    input: typeof SpawnInput.Type,
  ) {
    const master = yield* thread(owner);
    if (input.threadId === owner || input.threadId === input.sourceThreadId)
      return yield* new WorkerError({ message: "A worker must have its own new thread ID." });
    const existing =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${input.threadId}`;
    if (existing[0]) {
      const plan = decodePlan(existing[0].plan_json);
      if (
        existing[0].owner_id !== owner ||
        existing[0].state !== "remote" ||
        plan.environmentId !== environmentId ||
        plan.sourceThreadId !== input.sourceThreadId ||
        plan.projectId !== input.projectId ||
        plan.title !== input.title ||
        plan.prompt !== input.prompt ||
        selectionKey(plan.modelSelection) !== selectionKey(input.modelSelection)
      )
        return yield* new WorkerError({
          message: "This worker ID is already reserved with different ownership or task settings.",
        });
    } else {
      if (Option.isSome(yield* snapshots.getThreadShellById(input.threadId)))
        return yield* new WorkerError({ message: "That destination thread already exists." });
      const plan = encodePlan({
        ...input,
        runtimeMode: master.runtimeMode,
        interactionMode: master.interactionMode,
        environmentId,
      });
      yield* sql`INSERT INTO custom_workers (thread_id, owner_id, source_id, plan_json, state)
        VALUES (${input.threadId}, ${owner}, ${input.sourceThreadId ?? null}, ${plan}, 'remote')`;
    }
    watched.add(owner);
    const worker = yield* owned(owner, input.threadId);
    // The peer creates the worker idempotently, so a failed call is retried with the same input.
    const result = yield* callPeer(
      environmentId,
      {
        _tag: "spawn",
        owner: {
          threadId: owner,
          runtimeMode: master.runtimeMode,
          interactionMode: master.interactionMode,
        },
        input,
      },
      120_000,
    ).pipe(
      // A typed refusal proves the peer created nothing, so nothing is left to track.
      Effect.tapError((error) =>
        error.code === "allocation_start_rejected"
          ? sql`DELETE FROM custom_workers WHERE thread_id = ${input.threadId} AND owner_id = ${owner} AND state = 'remote'`.pipe(
              Effect.asVoid,
            )
          : Effect.void,
      ),
    );
    // A list during this call may have forgotten the record before the peer created the worker.
    yield* sql`INSERT OR IGNORE INTO custom_workers (thread_id, owner_id, source_id, plan_json, state)
      VALUES (${worker.thread_id}, ${worker.owner_id}, ${worker.source_id}, ${worker.plan_json}, 'remote')`;
    return yield* asLocal(owner, worker, yield* peerResult(decodeWorkerResult)(result));
  }, Effect.mapError(failure));
  const submitRemoteMessage = Effect.fn("WorkerControls.message")(function* (
    senderId: ThreadId,
    environmentId: string,
    input: typeof SendInput.Type,
  ) {
    yield* thread(senderId);
    const job = yield* enqueue(
      `message:${senderId}:${input.clientRequestId}`,
      { thread_id: senderId },
      peerRef(environmentId, input.threadId),
      "message",
      input.prompt,
    );
    watched.add(senderId);
    return job.id;
  }, Effect.mapError(failure));

  const spawn = Effect.fn("WorkerControls.spawn")(function* (
    owner: string,
    parent: {
      readonly projectId?: ProjectId;
      readonly runtimeMode: OrchestrationThreadShell["runtimeMode"];
      readonly interactionMode: OrchestrationThreadShell["interactionMode"];
      readonly peerOwner?: boolean;
    },
    input: typeof SpawnInput.Type,
    forHandoff = false,
    continuation?: OrchestrationThreadShell,
  ) {
    yield* assertTopologyAvailable();
    input = { ...input, modelSelection: yield* catalogSelection(input.modelSelection) };
    if (input.threadId === owner || input.threadId === input.sourceThreadId)
      return yield* new WorkerError({ message: "A worker must have its own new thread ID." });
    const existing =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${input.threadId}`;
    let worker = existing[0];
    if (worker) {
      const plan = decodePlan(worker.plan_json);
      if (
        worker.owner_id !== owner ||
        worker.source_id !== (input.sourceThreadId ?? null) ||
        (input.projectId !== undefined && plan.projectId !== input.projectId) ||
        plan.title !== input.title ||
        plan.prompt !== input.prompt ||
        selectionKey(plan.modelSelection) !== selectionKey(input.modelSelection)
      )
        return yield* new WorkerError({
          message: "This worker ID is already reserved with different ownership or task settings.",
        });
    } else {
      if (Option.isSome(yield* snapshots.getThreadShellById(input.threadId)))
        return yield* new WorkerError({ message: "That destination thread already exists." });
      const source = input.sourceThreadId ? yield* thread(input.sourceThreadId) : undefined;
      if (
        !forHandoff &&
        source &&
        source.modelSelection.instanceId !== input.modelSelection.instanceId
      )
        return yield* new WorkerError({
          message: "The base and worker must use the same provider account.",
        });
      if (source?.runtimeMode === "full-access" && parent.runtimeMode !== "full-access")
        return yield* new WorkerError({
          message: "The base has broader permissions than the master.",
        });
      if (forHandoff) yield* checkSuccessorAccount(owner, input.modelSelection);
      else yield* checkWorkerAccount(input.modelSelection);
      yield* checkSelection(input.modelSelection);
      if (source && (yield* busy(source)))
        return yield* new WorkerError({
          message: "The base is busy. Wait before forking; it will not be interrupted.",
        });
      const projectId = source?.projectId ?? input.projectId ?? parent.projectId;
      if (!projectId)
        return yield* new WorkerError({
          message:
            "Choose the worker's projectId in this environment, or a sourceThreadId to fork.",
        });
      if (input.projectId !== undefined && input.projectId !== projectId)
        return yield* new WorkerError({ message: "The fork source belongs to another project." });
      if (Option.isNone(yield* snapshots.getProjectShellById(projectId)))
        return yield* new WorkerError({ message: "The project no longer exists." });
      const plan = encodePlan({
        ...input,
        projectId,
        runtimeMode: source?.runtimeMode ?? parent.runtimeMode,
        interactionMode: source?.interactionMode ?? parent.interactionMode,
        ...(parent.peerOwner ? { ownerRuntimeMode: parent.runtimeMode } : {}),
      });
      yield* sql`INSERT INTO custom_workers (thread_id, owner_id, source_id, plan_json)
        VALUES (${input.threadId}, ${owner}, ${input.sourceThreadId ?? null}, ${plan})`;
      worker = yield* owned(owner, input.threadId);
    }
    watched.add(owner);
    watched.add(input.threadId);
    if (worker.state !== "ready") {
      const plan = decodePlan(worker.plan_json);
      yield* Effect.gen(function* () {
        if (plan.sourceThreadId) {
          yield* forkThread({
            sourceThreadId: plan.sourceThreadId,
            threadId: plan.threadId,
          }).pipe(
            Effect.provideService(OrchestrationEngineService, engine),
            Effect.provideService(ProjectionSnapshotQuery, snapshots),
            Effect.provideService(ProviderService, provider),
            Effect.provideService(ProviderSessionDirectory, directory),
          );
        } else {
          if (!plan.projectId)
            return yield* new WorkerError({ message: "The fresh worker has no saved project." });
          const continuedJob =
            continuation && Option.isSome(workspaces)
              ? yield* workspaces.value.inherit(continuation.id, plan.threadId)
              : null;
          const continuedProject = continuation
            ? yield* snapshots.getProjectShellById(continuation.projectId)
            : Option.none();
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`worker:${plan.threadId}:create`),
            threadId: plan.threadId,
            projectId: plan.projectId,
            title: plan.title,
            modelSelection: plan.modelSelection,
            runtimeMode: plan.runtimeMode,
            interactionMode: plan.interactionMode,
            branch: continuation?.branch ?? null,
            worktreePath:
              continuedJob?.workspaceDirectory ??
              continuation?.worktreePath ??
              (Option.isSome(continuedProject) ? continuedProject.value.workspaceRoot : null),
            // A renewal continues a workspace, including legacy paths. It must
            // bypass fresh-workspace provisioning even if settings changed.
            ...(continuation ? { historyImport: true } : {}),
            createdAt: yield* now,
          });
        }
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(`worker:${input.threadId}:configure`),
          threadId: input.threadId,
          title: input.title,
          modelSelection: input.modelSelection,
        });
        const baseline = yield* engine.latestSequence;
        yield* sql`UPDATE custom_workers SET state = 'ready', error = NULL, baseline = ${baseline} WHERE thread_id = ${input.threadId}`;
      }).pipe(
        Effect.tapError(
          (cause) =>
            sql`UPDATE custom_workers SET state = 'error', error = ${failure(cause).message} WHERE thread_id = ${input.threadId}`,
        ),
      );
    }
    worker = yield* owned(owner, input.threadId);
    yield* enqueue(
      `spawn:${input.threadId}`,
      worker,
      worker.thread_id,
      "work",
      input.prompt,
      undefined,
      input.startAt,
    );
    return yield* describe(worker);
  }, Effect.mapError(failure));

  const send = Effect.fn("WorkerControls.send")(function* (
    owner: ThreadId,
    input: typeof SendInput.Type,
  ) {
    const worker = yield* owned(owner, input.threadId);
    const requestId = `${input.threadId}:${input.clientRequestId}`;
    const existing = yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${requestId}`;
    if (!existing[0]) yield* checkWorkerSettings(worker, yield* thread(input.threadId));
    return jobResult(
      yield* enqueue(
        `${input.threadId}:${input.clientRequestId}`,
        worker,
        worker.thread_id,
        "work",
        input.prompt,
      ),
    );
  }, Effect.mapError(failure));
  const list = Effect.fn("WorkerControls.list")(function* (owner: ThreadId) {
    // A successor being prepared, or whose handoff failed, is not one of the master's workers.
    const workers = yield* sql<Worker>`SELECT * FROM custom_workers WHERE owner_id = ${owner}
      AND thread_id NOT IN (SELECT thread_id FROM custom_orchestrator_handoffs
        WHERE owner_id = ${owner} AND state IN ('queued', 'error'))
      ORDER BY rowid`;
    const local = (yield* peers.localEnvironment).environmentId;
    const current = yield* Effect.forEach(
      workers,
      Effect.fnUntraced(function* (worker: Worker) {
        if (worker.state !== "remote") return yield* describe(worker);
        const ownership = yield* canonicalOrganization(ThreadId.make(worker.thread_id)).pipe(
          Effect.option,
        );
        if (Option.isSome(ownership) && localId(ownership.value.owner, local) !== owner) return;
        return yield* describeRemote(owner, worker);
      }),
      { concurrency: 8 },
    );
    return current.filter((worker) => worker !== undefined);
  }, Effect.mapError(failure));
  const read = Effect.fn("WorkerControls.read")(function* (
    owner: ThreadId,
    input: typeof ReadInput.Type,
  ) {
    const worker = yield* owned(owner, input.threadId);
    let nextSequence = Math.max(worker.baseline, input.afterSequence ?? worker.read_seq);
    let nextTextOffset =
      input.textOffset ?? (input.afterSequence === undefined ? worker.read_offset : 0);
    const head = yield* engine.latestSequence;
    const events = yield* engine
      .readThreadEvents({
        threadId: input.threadId,
        fromSequenceExclusive: nextSequence,
        toSequenceInclusive: head,
        limit: 100,
      })
      .pipe(Stream.runCollect);
    const items: Array<(typeof ReadResult.Type.items)[number]> = [];
    let budget = 12000;
    for (const event of events) {
      let text = "";
      let kind: string = event.type;
      let streaming = false;
      if (event.type === "thread.message-sent") {
        if (!event.payload.streaming && event.payload.role === "assistant") {
          const messages = yield* sql<{ text: string }>`SELECT text FROM projection_thread_messages
            WHERE thread_id = ${input.threadId} AND message_id = ${event.payload.messageId}`;
          text = messages[0]?.text ?? event.payload.text;
        } else if (
          input.includeProgress ||
          (!event.payload.streaming && event.payload.role === "user")
        ) {
          text = event.payload.text;
        }
        kind = event.payload.role;
        streaming = event.payload.streaming;
      } else if (
        event.type === "thread.activity-appended" &&
        (input.includeProgress ||
          ["user-input.requested", "approval.requested", "provider.turn.start.failed"].includes(
            event.payload.activity.kind,
          ))
      ) {
        kind = event.payload.activity.kind;
        text = `${event.payload.activity.summary}\n${encodeUnknown(event.payload.activity.payload)}`;
      }
      if (text) {
        const part = text.slice(nextTextOffset, nextTextOffset + budget);
        items.push({ sequence: event.sequence, kind, text: part, streaming });
        budget -= part.length;
        nextTextOffset += part.length;
        if (nextTextOffset < text.length) break;
      }
      nextSequence = event.sequence;
      nextTextOffset = 0;
      if (budget === 0) break;
    }
    yield* sql`UPDATE custom_workers SET read_seq = ${nextSequence}, read_offset = ${nextTextOffset} WHERE thread_id = ${worker.thread_id}`;
    return {
      worker: yield* describe(worker),
      items,
      nextSequence,
      nextTextOffset,
      hasMore:
        nextTextOffset > 0 ||
        events.some((event) => event.sequence > nextSequence) ||
        (events.length === 100 && nextSequence < head),
    };
  }, Effect.mapError(failure));
  const wait = Effect.fn("WorkerControls.wait")(
    function* (owner: ThreadId, input: typeof WaitInput.Type) {
      const worker = yield* owned(owner, input.threadId);
      const changes = yield* engine.subscribeDomainEvents;
      const result = yield* Stream.concat(Stream.succeed(null), changes).pipe(
        Stream.mapEffect(() => kick().pipe(Effect.andThen(getJob(worker, input.requestId)))),
        Stream.filter((job) => terminal(job.state)),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeoutOption(Math.min(input.timeoutMs ?? 30000, 55000)),
      );
      const job = Option.isSome(result) ? result.value[0]! : yield* getJob(worker, input.requestId);
      return { request: jobResult(job), timedOut: Option.isNone(result) };
    },
    Effect.scoped,
    Effect.mapError(failure),
  );
  const controlUnlocked = Effect.fn("WorkerControls.control")(function* (
    owner: ThreadId,
    input: typeof ControlInput.Type,
  ) {
    const worker = yield* owned(owner, input.threadId);
    if (input.modelSelection && input.adoptCurrentSettings)
      return yield* new WorkerError({
        message: "Choose modelSelection or adoptCurrentSettings, not both.",
      });
    const cancelled = input.cancelRequestId
      ? yield* getJob(worker, input.cancelRequestId)
      : undefined;
    if (cancelled && cancelled.state !== "queued")
      return yield* new WorkerError({
        message: "Only queued assignments can be cancelled here. Stop a running worker through T3.",
      });
    let adopted: string | undefined;
    if (input.adoptCurrentSettings || input.modelSelection) {
      const target = yield* thread(input.threadId);
      const plan = decodePlan(worker.plan_json);
      yield* checkPermissions(owner, target, plan.ownerRuntimeMode);
      const selection = input.modelSelection
        ? yield* catalogSelection(input.modelSelection)
        : target.modelSelection;
      if (input.modelSelection || selectionKey(selection) !== selectionKey(plan.modelSelection))
        yield* checkWorkerAccount(selection);
      yield* checkSelection(selection);
      if (input.modelSelection) {
        if (worker.state !== "ready")
          return yield* new WorkerError({
            message: "Finish creating the worker before changing its provider or account.",
          });
        if (
          target.runtimeMode !== plan.runtimeMode ||
          target.interactionMode !== plan.interactionMode
        )
          return yield* new WorkerError({
            message:
              "Worker modes changed. Restore them or explicitly adoptCurrentSettings before changing its provider/model.",
          });
        if (selectionKey(selection) !== selectionKey(target.modelSelection))
          yield* engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make(`worker-settings:${yield* crypto.randomUUIDv4}`),
            threadId: input.threadId,
            modelSelection: selection,
          });
      }
      adopted = encodePlan({
        ...plan,
        modelSelection: selection,
        runtimeMode: target.runtimeMode,
        interactionMode: target.interactionMode,
      });
    }
    // Dispatch uses the engine's own transaction; never hold a SQL transaction
    // while awaiting it. A retry repairs a crash between metadata and plan writes.
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (adopted !== undefined)
          yield* sql`UPDATE custom_workers SET plan_json = ${adopted} WHERE thread_id = ${input.threadId}`;
        // A wait belonged to the previous account.
        if (input.modelSelection)
          yield* sql`UPDATE custom_worker_jobs SET resume_at = NULL, resume_when_clear = 0, error = NULL
            WHERE worker_id = ${input.threadId} AND kind = 'work' AND state = 'queued' AND resume_at IS NOT NULL`;
        if (input.notifications !== undefined)
          yield* sql`UPDATE custom_workers SET notify = ${input.notifications ? 1 : 0} WHERE thread_id = ${input.threadId}`;
        if (cancelled)
          yield* sql`UPDATE custom_worker_jobs SET state = 'cancelled' WHERE id = ${cancelled.id}`;
      }),
    );
    return yield* describe(yield* owned(owner, input.threadId));
  }, Effect.mapError(failure));
  const control = (owner: ThreadId, input: typeof ControlInput.Type) =>
    lock.withPermit(controlUnlocked(owner, input));
  const settleWorker = Effect.fn(function* (id: string) {
    const target = yield* thread(id);
    if (target.archivedAt === null && target.settledOverride !== "settled")
      yield* engine.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`worker-settle:${yield* crypto.randomUUIDv4}`),
        threadId: target.id,
      });
  });
  // Settling a master settles its workers, on this computer and on linked ones.
  // Each worker settled here settles its own workers the same way. A worker that
  // cannot settle now (a running turn, an offline computer) stays as it is, and
  // settling the master again retries it.
  const settleWorkers = Effect.fn("WorkerControls.settleWorkers")(function* (owner: ThreadId) {
    const workers = yield* sql<Worker>`SELECT * FROM custom_workers WHERE owner_id = ${owner}`;
    yield* Effect.forEach(
      workers,
      (worker) =>
        (worker.state === "remote"
          ? forward(owner, worker, "settle", {})
          : settleWorker(worker.thread_id)
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Worker not settled with its master", {
              owner,
              worker: worker.thread_id,
              error: error.message,
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );
  });
  const retargetReports = Effect.fn(function* (
    ids: ReadonlyArray<string>,
    owners: ReadonlyArray<string>,
    owner: string | null,
  ) {
    // Split undelivered digests before moving a subset of their workers.
    const digests = yield* sql<Job>`SELECT * FROM custom_worker_jobs
      WHERE id LIKE 'digest:%' AND state = 'queued' AND ${sql.in("target_id", owners)}`;
    for (const digest of digests) {
      if (!ids.some((workerId) => digest.prompt.includes(`Worker: ${workerId}\n`))) continue;
      if (!digest.report_ids_json)
        return yield* new WorkerError({
          message:
            "A pending digest from an older build includes this worker. Review that digest before reclaiming it.",
        });
      const accepted = yield* sql`SELECT 1 FROM orchestration_command_receipts
        WHERE command_id = ${`worker-job:${digest.id}:${digest.attempt}`} AND status = 'accepted'`;
      yield* sql`UPDATE custom_worker_jobs SET state = ${accepted.length ? "completed" : "cancelled"} WHERE id = ${digest.id}`;
      if (!accepted.length) {
        const reports = decodeReportIds(digest.report_ids_json);
        yield* sql`UPDATE custom_worker_jobs SET state = 'queued' WHERE ${sql.in("id", reports)} AND state = 'completed'`;
      }
    }
    yield* sql`UPDATE custom_worker_jobs SET state = 'completed'
      WHERE state = 'queued' AND kind IN ('notice', 'done', 'blocked', 'note') AND ${sql.in("worker_id", ids)}
        AND EXISTS (SELECT 1 FROM orchestration_command_receipts r
          WHERE r.command_id = 'worker-job:' || custom_worker_jobs.id || ':' || custom_worker_jobs.attempt AND r.status = 'accepted')`;
    yield* sql`UPDATE custom_worker_jobs SET target_id = COALESCE(${owner}, worker_id), attempt = attempt + 1, dispatched_at = NULL
      WHERE state = 'queued' AND kind IN ('notice', 'done', 'blocked', 'note') AND ${sql.in("worker_id", ids)}`;
  });
  const queueOwnershipSync = Effect.fn(function* (ids: ReadonlyArray<string>) {
    if (!ids.length) return;
    const records =
      yield* sql<Worker>`SELECT * FROM custom_workers WHERE ${sql.in("thread_id", ids)}`;
    for (const record of records) {
      const local = (yield* peers.localEnvironment).environmentId;
      if (
        decodePlan(record.plan_json).authorityEnvironmentId &&
        decodePlan(record.plan_json).authorityEnvironmentId !== local
      )
        continue;
      const revision = (yield* authorityOf(record.thread_id))?.revision ?? 0;
      if (decodePlan(record.plan_json).organizationHosts)
        yield* sql`UPDATE custom_workers SET plan_json = ${encodePlan({ ...decodePlan(record.plan_json), authorityRevision: revision })} WHERE thread_id = ${record.thread_id}`;
      const owner = record.owner_id === null ? null : ThreadId.make(record.owner_id);
      const result = {
        threadId: ThreadId.make(record.thread_id),
        ownerThreadId: owner,
        previousOwnerThreadId: owner,
        revision,
      };
      yield* sql`INSERT INTO custom_session_ownership_changes (id, request_json, result_json)
        VALUES (${`sync:${record.thread_id}:${revision}`}, '{}', ${encodeUnknown(result)}) ON CONFLICT(id) DO NOTHING`;
    }
  });
  const assertTopologyAvailable = Effect.fn(function* () {
    if ((yield* sql`SELECT 1 FROM custom_ownership_reservation`).length)
      return yield* new WorkerError({
        code: "pending",
        message:
          "An ownership change is awaiting recovery. Retry that change before another topology operation.",
      });
  });
  const address = (id: string | null, environmentId: string) =>
    id === null ? null : (parsePeerRef(id) ?? { environmentId, threadId: ThreadId.make(id) });
  const localId = (ref: typeof SessionAddress.Type | null, local: string) =>
    ref === null
      ? null
      : ref.environmentId === local
        ? ref.threadId
        : peerRef(ref.environmentId, ref.threadId);
  const inspectOrganization = Effect.fn(function* (threadId: ThreadId) {
    const local = (yield* peers.localEnvironment).environmentId;
    const record =
      (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${threadId}`)[0];
    const target = record?.state === "remote" ? null : yield* thread(threadId);
    if (target?.archivedAt)
      return yield* new WorkerError({
        message: "Unarchive the session before changing ownership.",
      });
    if (record && !["ready", "remote"].includes(record.state))
      return yield* new WorkerError({
        message: "Finish creating or recovering this worker before changing ownership.",
      });
    const plan = record
      ? decodePlan(record.plan_json)
      : {
          threadId,
          projectId: target!.projectId,
          title: target!.title,
          modelSelection: target!.modelSelection,
          runtimeMode: target!.runtimeMode,
          interactionMode: target!.interactionMode,
          prompt: "Existing session assignment",
        };
    // The native execution host serializes ownership, including legacy workers
    // whose former master used to be their authority.
    const authority = record?.state === "remote" ? plan.environmentId! : local;
    return {
      threadId,
      authority,
      execution: record?.state === "remote" ? plan.environmentId! : local,
      owner: address(record?.owner_id ?? null, local),
      revision: Math.max(
        (yield* authorityOf(threadId))?.revision ?? 0,
        plan.authorityRevision ?? 0,
      ),
      plan: target ? { ...plan, runtimeMode: target.runtimeMode } : plan,
      hasChildren:
        (yield* sql`SELECT 1 FROM custom_workers WHERE owner_id = ${threadId} LIMIT 1`).length > 0,
    } satisfies OrganizationSnapshot;
  });
  const inspectAt = Effect.fn(function* (ref: typeof SessionAddress.Type) {
    const local = (yield* peers.localEnvironment).environmentId;
    return ref.environmentId === local
      ? yield* inspectOrganization(ref.threadId)
      : yield* peers
          .call(ref.environmentId, { _tag: "organizationInspect", threadId: ref.threadId })
          .pipe(Effect.flatMap(peerResult(decodeOrganizationSnapshot)));
  });
  const canonicalOrganization = Effect.fn(function* (threadId: ThreadId, environment?: string) {
    let current = environment ?? (yield* peers.localEnvironment).environmentId;
    let snapshot = yield* inspectAt({ environmentId: current, threadId });
    const seen = new Set<string>();
    while (snapshot.execution !== current) {
      if (seen.has(snapshot.execution))
        return yield* new WorkerError({
          message: "Ownership routing is inconsistent; retry after recovery.",
        });
      seen.add(current);
      current = snapshot.execution;
      snapshot = yield* inspectAt({ environmentId: current, threadId });
    }
    return { ...snapshot, authority: snapshot.execution };
  });
  const organizationResult = (
    snapshot: OrganizationSnapshot,
    owner = snapshot.owner,
    revision = snapshot.revision,
  ) => ({
    threadId: snapshot.threadId,
    ownerThreadId: owner?.threadId ?? null,
    ownerEnvironmentId: owner?.environmentId ?? null,
    previousOwnerThreadId: snapshot.owner?.threadId ?? null,
    previousOwnerEnvironmentId: snapshot.owner?.environmentId ?? null,
    authorityEnvironmentId: snapshot.authority,
    revision,
  });
  const ownershipFailure = (cause: unknown) =>
    new SessionOwnershipError({
      message: failure(cause).message,
      code: isWorkerError(cause) ? cause.code : "pending",
    });
  const readOwnership = Effect.fn("WorkerControls.readOwnership")(function* (
    threadId: ThreadId,
    environment?: string,
  ) {
    return organizationResult(yield* canonicalOrganization(threadId, environment));
  }, Effect.mapError(ownershipFailure));
  const reserveOrganization = Effect.fn(
    function* (coordinator: string, id: string) {
      const held = (yield* sql<{
        id: string;
        coordinator: string;
      }>`SELECT * FROM custom_ownership_reservation`)[0];
      if (held && (held.id !== id || held.coordinator !== coordinator))
        return yield* new WorkerError({
          code: "conflict",
          message: `Ownership transaction ${held.id} is reserved by ${held.coordinator}. Reconnect that coordinator and retry its original request to reconcile the durable decision before starting another transfer.`,
        });
      if (
        (yield* sql`SELECT 1 FROM custom_orchestrator_handoffs WHERE state IN ('queued', 'error') LIMIT 1`)
          .length
      )
        return yield* new WorkerError({
          code: "conflict",
          message: "Finish or cancel the pending master renewal before changing ownership.",
        });
      // Completed moves and cancelled incoming copies stay locked on purpose;
      // they are finished and must not block ownership changes.
      if (
        (yield* sql`SELECT 1 FROM custom_session_moves WHERE locked = 1
          AND state != 'complete' AND NOT (direction = 'in' AND state = 'cancelled') LIMIT 1`)
          .length
      )
        return yield* new WorkerError({
          code: "conflict",
          message: "Wait for the native session move to finish.",
        });
      yield* sql`INSERT INTO custom_ownership_reservation (singleton, id, coordinator) VALUES (1, ${id}, ${coordinator}) ON CONFLICT DO NOTHING`;
    },
    sql.withTransaction,
    lock.withPermit,
  );
  const organizationDecision = Effect.fn(function* (id: string) {
    const row =
      (yield* sql<OrganizationTransaction>`SELECT * FROM custom_ownership_transactions WHERE id = ${id}`)[0];
    if (!row) return yield* new WorkerError({ message: "Unknown ownership transaction." });
    const request = decodeOrganizationRequest(row.request_json);
    const record =
      (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.input.threadId}`)[0];
    return {
      authorityEnvironmentId:
        record?.state === "remote"
          ? decodePlan(record.plan_json).environmentId
          : (yield* peers.localEnvironment).environmentId,
      state: row.state,
      participants: decodeHosts(row.participants_json),
      patch: row.patch_json ? decodeOrganizationPatch(row.patch_json) : null,
    };
  });
  const acceptOrganization = Effect.fn(function* (snapshot: OrganizationSnapshot) {
    const local = (yield* peers.localEnvironment).environmentId;
    const existing =
      (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${snapshot.threadId}`)[0];
    if (existing) {
      const current = yield* inspectOrganization(snapshot.threadId);
      if (
        current.authority !== snapshot.authority ||
        (!decodePlan(existing.plan_json).organizationHosts &&
          current.execution !== snapshot.execution)
      )
        return yield* new WorkerError({
          message:
            "A different scoped session already uses this worker ID on a participant. Its relationship was preserved.",
        });
    } else if (
      local !== snapshot.execution &&
      Option.isSome(yield* snapshots.getThreadShellById(snapshot.threadId))
    )
      return yield* new WorkerError({
        message:
          "A different local conversation uses this worker ID. Its relationship was preserved.",
      });
  });
  const applyOrganization = Effect.fn(function* (patch: OrganizationPatch) {
    const local = (yield* peers.localEnvironment).environmentId;
    if (!patch.hosts.includes(local)) return;
    const { snapshot } = patch;
    if (snapshot.authority !== snapshot.execution)
      return yield* new WorkerError({
        code: "conflict",
        message: "Ownership decisions must come from the execution host.",
      });
    const record =
      (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${snapshot.threadId}`)[0];
    if (record) {
      const plan = decodePlan(record.plan_json);
      const revision = Math.max(
        plan.authorityRevision ?? -1,
        local === snapshot.execution
          ? ((yield* authorityOf(snapshot.threadId))?.revision ?? -1)
          : -1,
      );
      if (revision > patch.revision) return;
      if (revision === patch.revision) {
        if (localId(patch.owner, local) !== record.owner_id)
          return yield* new WorkerError({
            code: "conflict",
            message: "Conflicting owners at the same ownership revision.",
          });
        if (plan.authorityEnvironmentId === snapshot.authority) return;
      }
    }
    const owner = localId(patch.owner, local);
    const {
      environmentId: _execution,
      ownerRuntimeMode: _mode,
      ...priorPlan
    } = record ? decodePlan(record.plan_json) : snapshot.plan;
    const plan = encodePlan({
      ...priorPlan,
      ...(snapshot.execution !== local ? { environmentId: snapshot.execution } : {}),
      authorityEnvironmentId: snapshot.authority,
      authorityRevision: patch.revision,
      organizationHosts: patch.hosts,
      ...(patch.ownerRuntimeMode ? { ownerRuntimeMode: patch.ownerRuntimeMode } : {}),
    });
    // Execution sends directly to the current owner. Retained delivery identities
    // let legacy relays and retries reconcile without replaying accepted reports.
    yield* retargetReports([snapshot.threadId], record?.owner_id ? [record.owner_id] : [], owner);
    const baseline = yield* engine.latestSequence;
    yield* sql`INSERT INTO custom_workers (thread_id, owner_id, plan_json, state, baseline, read_seq)
      VALUES (${snapshot.threadId}, ${owner}, ${plan}, ${snapshot.execution === local ? "ready" : "remote"}, ${baseline}, ${baseline})
      ON CONFLICT(thread_id) DO UPDATE SET owner_id = excluded.owner_id, plan_json = excluded.plan_json`;
    yield* sql`INSERT INTO custom_orchestrator_authority (thread_id, revision) VALUES (${snapshot.threadId}, ${patch.revision})
      ON CONFLICT(thread_id) DO UPDATE SET revision = MAX(revision, excluded.revision)`;
    watched.add(snapshot.threadId);
    if (owner && !parsePeerRef(owner)) watched.add(owner);
    if (record?.owner_id && !parsePeerRef(record.owner_id)) watched.add(record.owner_id);
  });
  const finishOrganization = Effect.fn(function* (
    coordinator: string,
    id: string,
    release = false,
  ) {
    const local = (yield* peers.localEnvironment).environmentId;
    const decision =
      local === coordinator
        ? yield* organizationDecision(id)
        : yield* peers
            .call(coordinator, { _tag: "organizationDecision", id })
            .pipe(Effect.flatMap(peerResult(decodeOrganizationDecision)));
    if (!decision.participants.includes(local))
      return yield* new WorkerError({ message: "This computer is not a transaction participant." });
    yield* Effect.gen(function* () {
      const held = (yield* sql<{
        id: string;
        coordinator: string;
      }>`SELECT * FROM custom_ownership_reservation`)[0];
      // A completed release is idempotent. A delayed packet never releases a newer reservation.
      if (!held || held.id !== id || held.coordinator !== coordinator) return;
      if (decision.state === "preparing") return;
      const legacyCommit =
        decision.patch !== null &&
        decision.patch.snapshot.authority !== decision.patch.snapshot.execution;
      if (decision.state !== "aborted" && decision.patch) {
        const patch = decision.patch;
        // A pre-upgrade reservation is proof that this participant joined the
        // legacy decision. Reconcile its durable commit, then fence future
        // decisions at native execution. New legacy reservations are refused.
        if (
          patch.snapshot.authority !== patch.snapshot.execution &&
          patch.snapshot.authority !== coordinator
        )
          return yield* new WorkerError({
            code: "conflict",
            message: "The reserved coordinator does not own this legacy decision.",
          });
        yield* applyOrganization({
          ...patch,
          snapshot: { ...patch.snapshot, authority: patch.snapshot.execution },
        });
        if (legacyCommit && local === patch.snapshot.execution)
          yield* queueOwnershipSync([patch.snapshot.threadId]);
      }
      // A durable legacy commit is decided; an offline historical participant
      // must not keep the upgraded execution host globally locked. Persisted
      // synchronization installs its routes and reports retain their receipts.
      if (legacyCommit || release || decision.state === "aborted" || decision.state === "complete")
        yield* sql`DELETE FROM custom_ownership_reservation WHERE id = ${id} AND coordinator = ${coordinator}`;
    }).pipe(sql.withTransaction, lock.withPermit);
    yield* Queue.offer(drainRequests, undefined);
  });
  const recoverOrganization = Effect.fn(function* (id: string) {
    const local = (yield* peers.localEnvironment).environmentId;
    const decision = yield* organizationDecision(id);
    if (decision.state === "preparing") return;
    // Install every route before releasing any report producer. A lost response
    // repeats installation with the same revision and delivery identities.
    for (const release of [false, true])
      for (const participant of decision.participants) {
        if (participant === local) yield* finishOrganization(local, id, release);
        else yield* peers.call(participant, { _tag: "organizationFinish", id, release });
      }
    if (decision.state === "committed")
      yield* sql`UPDATE custom_ownership_transactions SET state = 'complete' WHERE id = ${id}`;
    if (decision.state === "aborted")
      yield* sql`UPDATE custom_ownership_transactions SET participants_json = '[]' WHERE id = ${id}`;
  });
  const ownershipLock = yield* Semaphore.make(1);
  const coordinateOwnership = Effect.fn(function* (
    input: typeof SessionOwnershipInput.Type,
    actor?: typeof SessionAddress.Type,
  ) {
    const local = (yield* peers.localEnvironment).environmentId;
    const id = `organization:${actor ? peerRef(actor.environmentId, actor.threadId) : "user"}:${input.clientRequestId}`;
    const request = encodeUnknown({ input, actor });
    const prior =
      (yield* sql<OrganizationTransaction>`SELECT * FROM custom_ownership_transactions WHERE id = ${id}`)[0];
    if (prior && prior.request_json !== request)
      return yield* new WorkerError({
        message: "This request ID belongs to a different ownership change.",
      });
    if (prior?.state === "aborted")
      return yield* new WorkerError({
        code: "conflict",
        message: prior.error ?? "The change was rejected. Refresh the relationship and retry.",
      });
    if (prior?.result_json) {
      yield* recoverOrganization(id);
      const result = decodeOwnershipResult(prior.result_json);
      yield* queueOwnershipSync([result.threadId]);
      return result;
    }
    yield* sql`INSERT INTO custom_ownership_transactions (id, request_json, state) VALUES (${id}, ${request}, 'preparing') ON CONFLICT DO NOTHING`;
    const participants = new Set(prior ? decodeHosts(prior.participants_json) : []);
    const reserve = Effect.fn(function* (environment: string) {
      participants.add(environment);
      // Persist before sending: a lost reservation response is still recoverable.
      yield* sql`UPDATE custom_ownership_transactions SET participants_json = ${encodeUnknown([...participants])} WHERE id = ${id}`;
      if (environment === local) yield* reserveOrganization(local, id);
      else yield* peers.call(environment, { _tag: "organizationReserve", id });
    });
    const inspect = Effect.fn(function* (ref: typeof SessionAddress.Type) {
      let current = ref;
      const seen = new Set<string>();
      while (true) {
        if (seen.has(current.environmentId))
          return yield* new WorkerError({
            message: "Ownership authority routing contains a cycle.",
          });
        seen.add(current.environmentId);
        yield* reserve(current.environmentId);
        const value = yield* inspectAt(current);
        if (value.execution === current.environmentId)
          return { ...value, authority: value.execution };
        current = { threadId: current.threadId, environmentId: value.execution };
      }
    });
    return yield* Effect.gen(function* () {
      const snapshot = yield* inspect({ environmentId: local, threadId: input.threadId });
      if (snapshot.authority !== local)
        return yield* new WorkerError({
          code: "conflict",
          message: "Ownership authority moved. Refresh and retry.",
        });
      let owner =
        input.ownerThreadId === null
          ? null
          : { environmentId: input.ownerEnvironmentId ?? local, threadId: input.ownerThreadId };
      const expected =
        input.expectedOwnerThreadId === null
          ? null
          : {
              environmentId: input.expectedOwnerEnvironmentId ?? local,
              threadId: input.expectedOwnerThreadId,
            };
      if (
        encodeUnknown(snapshot.owner) !== encodeUnknown(expected) ||
        snapshot.revision !== input.expectedRevision
      )
        return yield* new WorkerError({
          code: "conflict",
          message:
            "This relationship changed. Its current owner has been refreshed; review and retry.",
        });
      const hosts = new Set([local, snapshot.execution, ...(owner ? [owner.environmentId] : [])]);
      for (const host of hosts) {
        yield* reserve(host);
        if (host === local) yield* acceptOrganization(snapshot);
        else yield* peers.call(host, { _tag: "organizationAccept", snapshot });
      }
      let ancestor = owner;
      const seen = new Set([peerRef(snapshot.execution, snapshot.threadId)]);
      let ownerRuntimeMode: typeof OrchestrationThreadShell.Type.runtimeMode | undefined;
      while (ancestor) {
        const parent = yield* inspect(ancestor);
        const key = peerRef(parent.execution, parent.threadId);
        if (seen.has(key))
          return yield* new WorkerError({
            message: "A session cannot own itself or one of its ancestors.",
          });
        seen.add(key);
        if (!ownerRuntimeMode) {
          yield* reserve(parent.execution);
          const liveParent = yield* inspectAt({
            environmentId: parent.execution,
            threadId: parent.threadId,
          });
          ownerRuntimeMode = liveParent.plan.runtimeMode;
          owner = { environmentId: parent.execution, threadId: parent.threadId };
          if (!hosts.has(parent.execution)) {
            hosts.add(parent.execution);
            if (parent.execution === local) yield* acceptOrganization(snapshot);
            else yield* peers.call(parent.execution, { _tag: "organizationAccept", snapshot });
          }
        }
        ancestor = parent.owner;
      }
      const executionState = yield* inspectAt({
        environmentId: snapshot.execution,
        threadId: snapshot.threadId,
      });
      if (
        ownerRuntimeMode &&
        executionState.plan.runtimeMode === "full-access" &&
        ownerRuntimeMode !== "full-access"
      )
        return yield* new WorkerError({
          message: "The worker has broader permissions than the new master.",
        });
      if (snapshot.owner === null && owner && snapshot.hasChildren)
        return yield* new WorkerError({
          message:
            "This session already owns workers. Assign an independent session, or transfer an existing worker with its children.",
        });
      const revision =
        snapshot.revision + (encodeUnknown(owner) === encodeUnknown(snapshot.owner) ? 0 : 1);
      const patch: OrganizationPatch = {
        snapshot,
        owner,
        ownerRuntimeMode,
        hosts: [
          ...new Set([
            ...hosts,
            ...(snapshot.plan.organizationHosts ?? []),
            ...(snapshot.owner ? [snapshot.owner.environmentId] : []),
          ]),
        ],
        revision,
      };
      const result = organizationResult(snapshot, owner, revision);
      yield* Effect.gen(function* () {
        yield* applyOrganization(patch);
        yield* sql`UPDATE custom_ownership_transactions SET state = 'committed', patch_json = ${encodeUnknown(patch)}, result_json = ${encodeUnknown(result)} WHERE id = ${id}`;
        yield* queueOwnershipSync([snapshot.threadId]);
      }).pipe(sql.withTransaction, lock.withPermit);
      yield* recoverOrganization(id);
      yield* queueOwnershipSync([snapshot.threadId]);
      return result;
    }).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const decision = yield* organizationDecision(id);
          if (
            decision.state === "committed" ||
            decision.state === "complete" ||
            ("_tag" in cause && cause._tag === "PeerUnavailable")
          )
            return yield* new WorkerError({
              code: "pending",
              message: `Ownership change awaiting recovery. Retry this same request. ${failure(cause).message}`,
            });
          yield* sql`UPDATE custom_ownership_transactions SET state = 'aborted', error = ${failure(cause).message} WHERE id = ${id}`;
          yield* recoverOrganization(id).pipe(Effect.catch(() => Effect.void));
          return yield* new WorkerError({
            code: isWorkerError(cause) ? (cause.code ?? "rejected") : "rejected",
            message: failure(cause).message,
          });
        }),
      ),
    );
  }, ownershipLock.withPermit);
  const recoverOrganizations = Effect.fn(function* () {
    const pending = yield* sql<OrganizationTransaction>`SELECT * FROM custom_ownership_transactions
      WHERE state IN ('preparing', 'committed') OR (state = 'aborted' AND participants_json != '[]')`;
    for (const row of pending) {
      const request = decodeOrganizationRequest(row.request_json);
      yield* (
        row.state === "preparing"
          ? coordinateOwnership(request.input, request.actor)
          : recoverOrganization(row.id)
      ).pipe(Effect.catch(() => Effect.void));
    }
    const held = (yield* sql<{
      id: string;
      coordinator: string;
    }>`SELECT * FROM custom_ownership_reservation`)[0];
    if (held)
      yield* finishOrganization(held.coordinator, held.id).pipe(Effect.catch(() => Effect.void));
  });
  const changeOwnership = Effect.fn("WorkerControls.changeOwnership")(
    function* (
      input: typeof SessionOwnershipInput.Type,
      actor?: { readonly threadId: ThreadId; readonly userRequest?: string },
    ) {
      const local = (yield* peers.localEnvironment).environmentId;
      const legacy = (yield* sql<{
        request_json: string;
        result_json: string;
      }>`SELECT * FROM custom_session_ownership_changes WHERE id = ${`ownership:${actor?.threadId ?? "user"}:${input.clientRequestId}`}`)[0];
      if (legacy) {
        if (legacy.request_json !== encodeUnknown(input))
          return yield* new WorkerError({
            message: "This request ID belongs to a different ownership change.",
          });
        const result = decodeOwnershipResult(legacy.result_json);
        return {
          ...result,
          authorityEnvironmentId: local,
          ownerEnvironmentId: result.ownerThreadId ? local : null,
          previousOwnerEnvironmentId: result.previousOwnerThreadId ? local : null,
        };
      }
      if (actor) yield* thread(actor.threadId);
      const snapshot = yield* canonicalOrganization(input.threadId, input.threadEnvironmentId);
      const verifiedActor = actor ? { environmentId: local, threadId: actor.threadId } : undefined;
      const scopedInput = {
        ...input,
        ownerEnvironmentId: input.ownerEnvironmentId ?? local,
        expectedOwnerEnvironmentId: input.expectedOwnerEnvironmentId ?? local,
      };
      if (snapshot.authority === local)
        return yield* coordinateOwnership(scopedInput, verifiedActor);
      const response = yield* peers
        .call(snapshot.authority, {
          _tag: "organizationChange",
          executionAuthority: true,
          input: scopedInput,
          actor: verifiedActor,
        })
        .pipe(Effect.flatMap(peerResult(decodeOrganizationResponse)));
      if (!response.ok)
        return yield* new WorkerError({ message: response.message, code: response.code });
      return response.result;
    },
    Effect.tap(() => kick()),
    Effect.mapError(ownershipFailure),
  );

  const prepareReclaim = Effect.fn("WorkerControls.prepareReclaim")(
    function* (owner: ThreadId, input: typeof ReclaimInput.Type) {
      const ids = [...new Set(input.workerThreadIds)].sort();
      const request = encodeUnknown({ ...input, workerThreadIds: ids });
      const id = `reclaim:${owner}:${input.clientRequestId}`;
      const existing = (yield* sql<{
        request_json: string;
        result_json: string;
      }>`SELECT * FROM custom_worker_reclaims WHERE id = ${id}`)[0];
      if (existing) {
        if (existing.request_json !== request)
          return yield* new WorkerError({
            message:
              "This reclaim request ID already belongs to different workers or instructions.",
          });
        return { result: decodeReclaimResult(existing.result_json), inputs: [] };
      }
      const planned = (yield* sql<{
        request_json: string;
        result_json: string;
      }>`SELECT * FROM custom_session_ownership_changes WHERE id = ${`plan:${id}`}`)[0];
      if (planned) {
        if (planned.request_json !== request)
          return yield* new WorkerError({
            message: "This reclaim request ID already belongs to different instructions.",
          });
        return decodeReclaimPlan(planned.result_json);
      }
      yield* assertTopologyAvailable();
      const claimant = yield* thread(owner);
      const authority = yield* authorityOf(owner);
      if (!authority)
        return yield* new WorkerError({
          message: "Only a former master can reclaim workers it previously handed off.",
        });
      const selected: Worker[] = [];
      for (const workerId of ids) {
        const record =
          (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${workerId}`)[0];
        const history =
          yield* sql`SELECT 1 FROM custom_orchestrator_handoffs h, json_each(h.transferred_json) item
        WHERE h.owner_id = ${owner} AND h.state = 'completed' AND item.value = ${workerId} LIMIT 1`;
        if (
          !record ||
          !history.length ||
          record.owner_id === null ||
          !["ready", "remote"].includes(record.state)
        )
          return yield* new WorkerError({
            message: `Worker ${workerId} is not a handed-off worker available for this master to reclaim.`,
          });
        const changing = yield* sql`SELECT 1 FROM custom_orchestrator_handoffs
        WHERE owner_id IN (${owner}, ${record.owner_id}) AND state = 'queued' LIMIT 1`;
        if (changing.length)
          return yield* new WorkerError({
            message: "Finish or cancel the pending handoff before reclaiming workers.",
          });
        if (record.state === "remote") {
          if (
            decodePlan(record.plan_json).runtimeMode === "full-access" &&
            claimant.runtimeMode !== "full-access"
          )
            return yield* new WorkerError({
              message: "The worker has broader permissions than the reclaiming master.",
            });
        } else yield* checkPermissions(owner, yield* thread(workerId));
        selected.push(record);
      }
      const result = {
        ownerThreadId: owner,
        workerThreadIds: ids,
        userMessageId: null,
      };
      const local = (yield* peers.localEnvironment).environmentId;
      const inputs: Array<typeof SessionOwnershipInput.Type> = [];
      for (const worker of selected) {
        const canonical = yield* canonicalOrganization(ThreadId.make(worker.thread_id));
        inputs.push({
          clientRequestId: `${id}:${worker.thread_id}`,
          threadId: canonical.threadId,
          threadEnvironmentId: canonical.authority,
          ownerThreadId: owner,
          ownerEnvironmentId: local,
          expectedOwnerThreadId: canonical.owner?.threadId ?? null,
          expectedOwnerEnvironmentId: canonical.owner?.environmentId ?? null,
          expectedRevision: canonical.revision,
        });
      }
      const plan = { result, inputs };
      yield* sql`INSERT INTO custom_session_ownership_changes (id, request_json, result_json, announced)
        VALUES (${`plan:${id}`}, ${request}, ${encodeUnknown(plan)}, 1)`;
      return plan;
    },
    lock.withPermit,
    Effect.mapError(failure),
  );

  const reclaim = Effect.fn("WorkerControls.reclaim")(function* (
    owner: ThreadId,
    input: typeof ReclaimInput.Type,
  ) {
    const plan = yield* prepareReclaim(owner, input);
    // Handoff history and runtime permissions were checked before persisting this
    // plan. Each member now uses the same fenced transition as the UI/MCP editor.
    for (const change of plan.inputs) yield* changeOwnership(change);
    yield* Effect.gen(function* () {
      yield* sql`UPDATE custom_orchestrator_authority SET active = 1, revision = revision + 1 WHERE thread_id = ${owner}`;
      yield* sql`INSERT INTO custom_worker_reclaims (id, owner_id, request_json, user_message_id, result_json)
        VALUES (${`reclaim:${owner}:${input.clientRequestId}`}, ${owner}, ${encodeUnknown({ ...input, workerThreadIds: [...new Set(input.workerThreadIds)].sort() })}, ${plan.result.userMessageId ?? ""}, ${encodeUnknown(plan.result)}) ON CONFLICT DO NOTHING`;
    }).pipe(sql.withTransaction, lock.withPermit);
    return plan.result;
  }, Effect.mapError(failure));

  // A renewal can fail after linked computers moved some workers to the
  // successor, and a lost reply leaves a moved worker recorded here under the
  // old master. Each still owned by the successor returns through the same
  // fenced change as the ownership editor; a repeated cancel retries the rest.
  const returnRenewedWorkers = Effect.fn(function* (owner: ThreadId, successor: ThreadId) {
    const local = (yield* peers.localEnvironment).environmentId;
    const records = yield* sql<Worker>`SELECT * FROM custom_workers
      WHERE owner_id = ${successor} OR (owner_id = ${owner} AND state = 'remote')`;
    const unreturned: string[] = [];
    for (const record of records)
      yield* Effect.gen(function* () {
        const current = yield* canonicalOrganization(ThreadId.make(record.thread_id));
        if (current.owner?.environmentId !== local || current.owner.threadId !== successor) return;
        yield* changeOwnership({
          clientRequestId: `renewal-cancel:${successor}:${yield* crypto.randomUUIDv4}`,
          threadId: current.threadId,
          threadEnvironmentId: current.authority,
          ownerThreadId: owner,
          ownerEnvironmentId: local,
          expectedOwnerThreadId: successor,
          expectedOwnerEnvironmentId: local,
          expectedRevision: current.revision,
        });
      }).pipe(
        Effect.catchIf(deletedRemotely(record), () => forgetRemote(record)),
        Effect.catch((cause) =>
          Effect.sync(() => unreturned.push(`${record.thread_id}: ${failure(cause).message}`)),
        ),
      );
    if (unreturned.length)
      return yield* new WorkerError({
        message: `The renewal is cancelled, but these workers could not be checked or returned yet. Cancel again to retry them.\n${unreturned.join("\n")}`,
      });
  });
  const handoffStatus = Effect.fn("WorkerControls.handoffStatus")(function* (
    owner: ThreadId,
    input: typeof HandoffStatusInput.Type,
  ) {
    const rows =
      yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE thread_id = ${input.threadId} AND owner_id = ${owner}`;
    if (!rows[0]) return yield* new WorkerError({ message: "Unknown handoff for this master." });
    if (input.cancel) {
      // Waits out a drain pass, which lends the lock while it moves workers.
      const row = yield* Effect.gen(function* () {
        yield* assertTopologyAvailable();
        const saved =
          (yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE thread_id = ${input.threadId}`)[0]!;
        if (!["queued", "error", "cancelled"].includes(saved.state))
          return yield* new WorkerError({
            message: "A completed ownership transfer cannot be cancelled.",
          });
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE custom_worker_jobs SET state = 'cancelled' WHERE id = ${`spawn:${input.threadId}`} AND state = 'queued'`;
            yield* sql`DELETE FROM custom_workers WHERE thread_id = ${input.threadId} AND owner_id = ${owner}`;
            yield* sql`UPDATE custom_orchestrator_handoffs SET state = 'cancelled' WHERE thread_id = ${input.threadId}`;
            // An automatic renewal stops instead of preparing this successor again.
            yield* sql`UPDATE custom_session_renewals SET state = 'error', error = 'Renewal cancelled.'
              WHERE thread_id = ${owner} AND successor_id = ${input.threadId}`;
          }),
        );
        return saved;
      }).pipe(lock.withPermit, passLock.withPermit);
      if (row.ownership_started) yield* returnRenewedWorkers(owner, input.threadId);
    }
    const current =
      yield* sql<Handoff>`SELECT h.*, j.state AS startup_state, j.error AS startup_error
          FROM custom_orchestrator_handoffs h LEFT JOIN custom_worker_jobs j ON j.id = 'handoff-start:' || h.thread_id
          WHERE h.thread_id = ${input.threadId}`;
    return handoffResult(current[0]!);
  }, Effect.mapError(failure));
  const handoff = Effect.fn("WorkerControls.handoff")(
    function* (owner: ThreadId, input: typeof HandoffInput.Type) {
      yield* assertTopologyAvailable();
      if (input.selfFork) {
        if (input.sourceThreadId && input.sourceThreadId !== owner)
          return yield* new WorkerError({
            message: "selfFork cannot select another source session.",
          });
        input = { ...input, sourceThreadId: owner };
      }
      input = { ...input, modelSelection: yield* catalogSelection(input.modelSelection) };
      yield* thread(owner);
      if (input.threadId === owner || input.threadId === input.sourceThreadId)
        return yield* new WorkerError({ message: "A successor must have a new thread ID." });
      const saved =
        yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE thread_id = ${input.threadId}`;
      const planJson = encodeUnknown(input);
      if (saved[0]) {
        if (saved[0].owner_id !== owner || saved[0].plan_json !== planJson)
          return yield* new WorkerError({
            message: "This successor ID already has different handoff settings.",
          });
        if (saved[0].state !== "error") return handoffResult(saved[0]);
      } else {
        const outstanding =
          yield* sql`SELECT 1 FROM custom_orchestrator_handoffs WHERE owner_id = ${owner} AND state IN ('queued', 'error')`;
        if (outstanding.length)
          return yield* new WorkerError({
            message: "Resolve the existing handoff before preparing another successor.",
          });
        if (Option.isSome(yield* snapshots.getThreadShellById(input.threadId)))
          return yield* new WorkerError({ message: "That destination thread already exists." });
      }
      yield* checkSuccessorAccount(owner, input.modelSelection);
      yield* checkSelection(input.modelSelection);
      if (input.sourceThreadId) yield* checkPermissions(owner, yield* thread(input.sourceThreadId));
      yield* sql`INSERT INTO custom_orchestrator_handoffs (thread_id, owner_id, plan_json)
        VALUES (${input.threadId}, ${owner}, ${planJson})
        ON CONFLICT(thread_id) DO UPDATE SET state = 'queued', error = NULL`;
      watched.add(owner);
      watched.add(input.threadId);
      if (input.sourceThreadId) watched.add(input.sourceThreadId);
      return handoffResult(
        (yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE thread_id = ${input.threadId}`)[0]!,
      );
    },
    lock.withPermit,
    Effect.mapError(failure),
  );
  // Automatic renewal uses the same durable handoff as an agent-requested
  // renewal. The old agent writes a checkpoint; only the server creates the
  // successor. It never interrupts an active turn or guesses that it finished.
  const renewalMeasurements = new Map<string, { key: string; work: WorkTime | undefined }>();
  const processRenewals = Effect.fn(function* () {
    const limits = yield* renewal;
    if ((yield* sql`SELECT 1 FROM custom_ownership_reservation`).length) return;
    const candidates = yield* sql<{ thread_id: string; role: "master" | "worker" }>`
      SELECT t.thread_id, CASE WHEN EXISTS (
        SELECT 1 FROM custom_workers children WHERE children.owner_id = t.thread_id
      ) THEN 'master' ELSE 'worker' END AS role
      FROM projection_threads t
      WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.settled_at IS NULL
        AND t.is_base = 'false'
        AND NOT EXISTS (SELECT 1 FROM custom_orchestrator_authority a
          WHERE a.thread_id = t.thread_id AND a.active = 0)
        AND (EXISTS (SELECT 1 FROM custom_workers w WHERE w.thread_id = t.thread_id
          AND w.owner_id IS NOT NULL AND w.state = 'ready')
          OR EXISTS (SELECT 1 FROM custom_workers w WHERE w.owner_id = t.thread_id))`;
    for (const candidate of candidates) {
      const id = candidate.thread_id;
      yield* Effect.gen(function* () {
        // Most enrolled sessions only need one soft warning. Check durable state
        // and the current settings before reading their history on every drain.
        const soft = candidate.role === "master" ? limits.masterHours : limits.workerHours;
        const hard = candidate.role === "master" ? limits.masterHardHours : limits.workerHardHours;
        let row = (yield* sql<{
          warned: number;
          successor_id: string | null;
          checkpoint_id: string | null;
          state: string;
          error: string | null;
        }>`SELECT * FROM custom_session_renewals WHERE thread_id = ${id}`)[0];
        if (row?.state === "completed" || row?.state === "error") return;
        if (hard === null && (soft === 0 || row?.warned)) return;
        const target = yield* thread(id);
        if (target.snoozedUntil !== null || target.archivedAt !== null) return;
        if (
          (yield* sql`SELECT 1 FROM custom_session_moves WHERE thread_id = ${id} AND locked = 1`)
            .length
        )
          return;
        const terminal = yield* sql`SELECT 1 FROM custom_worker_jobs r
          WHERE r.worker_id = ${id} AND r.kind IN ('done', 'blocked')
            AND NOT EXISTS (SELECT 1 FROM custom_worker_jobs w
              WHERE w.worker_id = ${id} AND w.kind = 'work' AND w.created_at > r.created_at)
            AND NOT EXISTS (SELECT 1 FROM projection_turns t
              WHERE t.thread_id = ${id} AND t.requested_at > r.created_at
                AND t.turn_id IS NOT r.turn_id AND COALESCE(t.pending_message_id, '') NOT LIKE 'renewal:%') LIMIT 1`;
        if (terminal.length) return;
        const intent = (yield* sql.unsafe<{ event_type: string }>(renewalIntentSql, [id]))[0];
        if (intent?.event_type === "thread.turn-interrupt-requested") return;
        if (target.backgroundLiveness != null) return;
        const active = yield* busy(target);
        const measurementKey = JSON.stringify([
          limits,
          target.latestTurn,
          target.session,
          active ? Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 30_000) : null,
        ]);
        let measured = renewalMeasurements.get(id);
        if (measured?.key !== measurementKey) {
          measured = { key: measurementKey, work: yield* workOf(id, limits) };
          renewalMeasurements.set(id, measured);
        }
        const work = measured.work;
        if (!work) return;
        const activity = (suffix: string, summary: string) =>
          Effect.gen(function* () {
            const createdAt = yield* now;
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`renewal:${id}:${suffix}`),
              threadId: target.id,
              activity: {
                id: EventId.make(`renewal:${id}:${suffix}`),
                tone: "info",
                kind: "session.renewal",
                summary,
                payload: { role: candidate.role },
                turnId: null,
                createdAt,
              },
              createdAt,
            });
          });
        if (soft > 0 && work.hours >= soft * work.renewalScale && !row?.warned) {
          yield* activity(
            "warning",
            `Session renewal warning: ${candidate.role} has worked ${work.hours.toFixed(1)} hours.`,
          );
          yield* sql`INSERT INTO custom_session_renewals (thread_id, warned) VALUES (${id}, 1)
            ON CONFLICT(thread_id) DO UPDATE SET warned = 1`;
        }
        // Disabling automation leaves the original session and any checkpoint
        // intact. It never stops a native turn already in progress.
        if (hard === null || work.hours < hard * work.renewalScale) return;
        if (active) return;
        const handoffs =
          yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE owner_id = ${id}
          AND state IN ('queued', 'error', 'completed')`;
        if (handoffs.some((handoff) => handoff.state === "error"))
          return yield* new WorkerError({
            message:
              handoffs.find((handoff) => handoff.state === "error")!.error ??
              "The prepared handoff needs recovery.",
          });
        if (handoffs.length) return;
        // Pending assignments belong ahead of a housekeeping turn. Never
        // swallow, supersede or silently reroute an accepted user request.
        if (
          (yield* sql`SELECT 1 FROM custom_worker_jobs WHERE target_id = ${id}
          AND state IN ('queued', 'submitted', 'running') LIMIT 1`).length
        )
          return;
        if (!row?.checkpoint_id) {
          const successor = yield* crypto.randomUUIDv4;
          const checkpoint = `renewal:${id}:checkpoint`;
          yield* sql`INSERT INTO custom_session_renewals (thread_id, successor_id, checkpoint_id, state)
            VALUES (${id}, ${successor}, ${checkpoint}, 'checkpoint')
            ON CONFLICT(thread_id) DO UPDATE SET successor_id = excluded.successor_id,
              checkpoint_id = excluded.checkpoint_id, state = 'checkpoint'`;
          row = {
            warned: row?.warned ?? 0,
            successor_id: successor,
            checkpoint_id: checkpoint,
            state: "checkpoint",
            error: null,
          };
        }
        const checkpoint = row.checkpoint_id!;
        const receipt = (yield* sql<{ status: string; error: string | null }>`SELECT status, error
          FROM orchestration_command_receipts WHERE command_id = ${checkpoint}`)[0];
        if (!receipt) {
          const sequence = yield* engine.latestSequence;
          yield* engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(checkpoint),
            threadId: target.id,
            expectedThreadSequence: sequence,
            message: {
              messageId: MessageId.make(checkpoint),
              role: "user",
              attachments: [],
              text: "[Automatic session renewal]\nThe configured hard working-time limit has been reached. Prepare a concise handoff in your final response only. Include the current objective, user constraints, exact workspace and dirty/uncommitted work, active workers and assignments, outstanding operations, tests/results, and the concrete next action. Preserve all files and ongoing jobs. Do not create a successor, stop workers, restart services, or perform more task work in this turn; T3 will transfer ownership and start the successor after this checkpoint completes. If there is no remaining task, state that clearly. The full conversation stays available to the successor.",
            },
            modelSelection: target.modelSelection,
            runtimeMode: target.runtimeMode,
            interactionMode: target.interactionMode,
            createdAt: yield* now,
          });
          watched.add(id);
          return;
        }
        if (receipt.status !== "accepted")
          return yield* new WorkerError({
            message: receipt.error ?? "Renewal checkpoint was rejected.",
          });
        const turn = (yield* sql<{
          turn_id: string | null;
          state: string;
          row_id: number;
        }>`SELECT turn_id, state, row_id
          FROM projection_turns WHERE thread_id = ${id} AND pending_message_id = ${checkpoint}
          ORDER BY row_id DESC LIMIT 1`)[0];
        if (!turn) {
          const failed = yield* sql<{
            summary: string;
          }>`SELECT summary FROM projection_thread_activities
            WHERE thread_id = ${id} AND kind = 'provider.turn.start.failed'
              AND json_extract(payload_json, '$.requestId') = ${checkpoint} LIMIT 1`;
          if (failed[0]) return yield* new WorkerError({ message: failed[0].summary });
          return;
        }
        if (["pending", "running"].includes(turn.state)) return;
        if (turn.state !== "completed")
          return yield* new WorkerError({
            message: "Renewal checkpoint did not complete. The original session remains available.",
          });
        if (
          (yield* sql`SELECT 1 FROM projection_turns WHERE thread_id = ${id} AND row_id > ${turn.row_id}`)
            .length
        )
          return yield* new WorkerError({
            message:
              "New work arrived after the renewal checkpoint. Renew this session manually from its current state.",
          });
        const replies = yield* sql<{ text: string }>`SELECT text FROM projection_thread_messages
          WHERE thread_id = ${id} AND turn_id = ${turn.turn_id} AND role = 'assistant'
          ORDER BY created_at, message_id`;
        const summary = replies
          .map((reply) => reply.text)
          .join("\n")
          .trim();
        if (!summary)
          return yield* new WorkerError({
            message: "Renewal checkpoint was empty. The original session remains available.",
          });
        const project = yield* snapshots.getProjectShellById(target.projectId);
        const previousWorkspace =
          target.worktreePath ??
          (Option.isSome(project)
            ? project.value.workspaceRoot
            : "the project's existing checkout");
        const input: typeof HandoffInput.Type = {
          threadId: ThreadId.make(row.successor_id!),
          projectId: target.projectId,
          title: `${target.title.replace(/ · renewed$/, "")} · renewed`,
          modelSelection: target.modelSelection,
          prompt: `Automatic renewal of ${id}. Continue only its unfinished task. Read the preceding conversation with t3_thread_read if the checkpoint leaves anything unclear. Original workspace: ${previousWorkspace}. Continue work in that exact workspace. The successor retains its existing workspace binding and lifecycle registration when present; preserve its unfinished files. Existing work and files remain there; inspect them before continuing and do not repeat completed work.\n\n${summary.slice(0, 48000)}${summary.length > 48000 ? "\n[Checkpoint truncated; read the original conversation before continuing.]" : ""}`,
        };
        yield* checkSuccessorAccount(id, input.modelSelection);
        yield* checkSelection(input.modelSelection);
        yield* sql`INSERT INTO custom_orchestrator_handoffs (thread_id, owner_id, plan_json)
          VALUES (${input.threadId}, ${id}, ${encodeUnknown(input)})`;
        yield* sql`UPDATE custom_session_renewals SET state = 'handoff' WHERE thread_id = ${id}`;
        watched.add(input.threadId);
      }).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const message = failure(cause).message;
            yield* sql`INSERT INTO custom_session_renewals (thread_id, state, error) VALUES (${id}, 'error', ${message})
          ON CONFLICT(thread_id) DO UPDATE SET state = 'error', error = excluded.error`;
            const createdAt = yield* now;
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`renewal:${id}:error`),
              threadId: ThreadId.make(id),
              activity: {
                id: EventId.make(`renewal:${id}:error`),
                tone: "error",
                kind: "session.renewal",
                summary: `Automatic renewal needs attention: ${message}`,
                payload: {},
                turnId: null,
                createdAt,
              },
              createdAt,
            });
          }),
        ),
      );
    }
  });
  // Called by a drain pass. Preparation uses normal fork/create commands;
  // ownership and undelivered report routing change in one SQL transaction.
  const processHandoffs = Effect.fn(function* () {
    const rows =
      yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE state = 'queued' ORDER BY rowid`;
    for (const row of rows) {
      yield* Effect.gen(function* () {
        if (
          (yield* sql`SELECT 1 FROM custom_session_moves WHERE thread_id = ${row.owner_id} AND locked = 1`)
            .length
        )
          return;
        const input = decodeHandoff(row.plan_json);
        const parent = yield* thread(row.owner_id);
        if (parent.archivedAt !== null || parent.snoozedUntil !== null) return;
        const automatic =
          (yield* sql`SELECT 1 FROM custom_session_renewals
          WHERE thread_id = ${row.owner_id} AND successor_id = ${row.thread_id}`).length > 0;
        const automaticAllowed = Effect.gen(function* () {
          const configured = yield* renewal;
          const isMaster =
            (yield* sql`SELECT 1 FROM custom_workers WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id}`)
              .length > 0;
          const hard = isMaster ? configured.masterHardHours : configured.workerHardHours;
          if (hard === null) return false;
          const current = yield* thread(row.owner_id);
          if (
            current.isBase ||
            current.settledAt !== null ||
            current.archivedAt !== null ||
            current.snoozedUntil !== null ||
            current.backgroundLiveness != null ||
            (yield* busy(current))
          )
            return false;
          const stopped = (yield* sql.unsafe<{ event_type: string }>(renewalIntentSql, [
            row.owner_id,
          ]))[0];
          if (stopped?.event_type === "thread.turn-interrupt-requested") return false;
          const latest = (yield* sql<{
            pending_message_id: string | null;
          }>`SELECT pending_message_id FROM projection_turns
            WHERE thread_id = ${row.owner_id} ORDER BY row_id DESC LIMIT 1`)[0];
          if (latest?.pending_message_id !== `renewal:${row.owner_id}:checkpoint`)
            return yield* new WorkerError({
              message:
                "New work arrived after the renewal checkpoint. Continue in the original session.",
            });
          if (selectionKey(current.modelSelection) !== selectionKey(input.modelSelection))
            return yield* new WorkerError({
              message:
                "The session profile changed after the renewal checkpoint. Continue with its current settings.",
            });
          const terminal =
            yield* sql`SELECT 1 FROM custom_worker_jobs r WHERE r.worker_id = ${row.owner_id}
            AND r.kind IN ('done', 'blocked') AND NOT EXISTS (SELECT 1 FROM custom_worker_jobs w
              WHERE w.worker_id = r.worker_id AND w.kind = 'work' AND w.created_at > r.created_at)
            AND NOT EXISTS (SELECT 1 FROM projection_turns t WHERE t.thread_id = r.worker_id
              AND t.requested_at > r.created_at AND t.turn_id IS NOT r.turn_id
              AND COALESCE(t.pending_message_id, '') NOT LIKE 'renewal:%') LIMIT 1`;
          if (terminal.length) return false;
          const work = yield* workOf(row.owner_id, configured);
          return !!work && work.hours >= hard * work.renewalScale;
        });
        if (automatic && !row.ownership_started) {
          if (!(yield* automaticAllowed)) return;
          const newer = yield* sql`SELECT 1 FROM projection_turns WHERE thread_id = ${row.owner_id}
            AND row_id > (SELECT MAX(row_id) FROM projection_turns WHERE thread_id = ${row.owner_id}
              AND pending_message_id = ${`renewal:${row.owner_id}:checkpoint`}) LIMIT 1`;
          if (newer.length)
            return yield* new WorkerError({
              message:
                "New work arrived after the automatic renewal checkpoint. The original session remains in control.",
            });
        }
        // Self-forks must snapshot the completed native turn, never a live tool call.
        if (input.sourceThreadId && (yield* busy(yield* thread(input.sourceThreadId)))) return;
        const intent = yield* sql.unsafe<{ event_type: string }>(workerWakeIntentSql, [
          row.owner_id,
        ]);
        if (intent[0]?.event_type === "thread.turn-interrupt-requested") return;
        const successorMode = input.sourceThreadId
          ? (yield* thread(input.sourceThreadId)).runtimeMode
          : parent.runtimeMode;
        if (successorMode !== "full-access") {
          const children =
            yield* sql<Worker>`SELECT * FROM custom_workers WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id} AND state != 'remote'`;
          for (const child of children) {
            if ((yield* thread(child.thread_id)).runtimeMode === "full-access")
              return yield* new WorkerError({
                message:
                  "The successor would have less permission than an existing worker. Choose a compatible source.",
              });
          }
        }
        const parentRecord =
          (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${row.owner_id}`)[0];
        yield* spawn(row.owner_id, parent, input, true, automatic ? parent : undefined);
        if (automatic && !row.ownership_started && !(yield* automaticAllowed)) return;
        const local = (yield* peers.localEnvironment).environmentId;
        const parentAuthority =
          parentRecord?.state === "remote"
            ? decodePlan(parentRecord.plan_json).environmentId
            : undefined;
        if (parentAuthority && parentAuthority !== local)
          yield* sql`UPDATE custom_orchestrator_handoffs SET ownership_started = 1 WHERE thread_id = ${row.thread_id}`;
        const renewedParent =
          parentAuthority && parentAuthority !== local
            ? yield* peers
                .call(parentAuthority, {
                  _tag: "organizationRenew",
                  previous: row.owner_id,
                  successor: row.thread_id,
                })
                .pipe(Effect.flatMap(peerResult(decodeOrganizationSnapshot)))
            : undefined;
        const workers =
          yield* sql<Worker>`SELECT * FROM custom_workers WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id}`;
        const transferred: string[] = [];
        const dropped: string[] = [];
        for (const child of workers) {
          const authority =
            child.state === "remote" ? decodePlan(child.plan_json).environmentId : local;
          if (authority && authority !== local) {
            yield* sql`UPDATE custom_orchestrator_handoffs SET ownership_started = 1 WHERE thread_id = ${row.thread_id}`;
            const updated = yield* peers
              .call(authority, {
                _tag: "organizationRenewChild",
                previous: row.owner_id,
                successor: row.thread_id,
                threadId: child.thread_id,
              })
              .pipe(
                Effect.flatMap(peerResult(decodeOrganizationSnapshot)),
                Effect.catchIf(deletedRemotely(child), () =>
                  forgetRemote(child).pipe(Effect.as(undefined)),
                ),
              );
            if (!updated) {
              dropped.push(`- ${decodePlan(child.plan_json).title} (${child.thread_id})`);
              continue;
            }
            yield* applyOrganization({
              snapshot: updated,
              owner: updated.owner,
              ownerRuntimeMode: updated.plan.ownerRuntimeMode,
              hosts: updated.plan.organizationHosts!,
              revision: updated.revision,
            }).pipe(sql.withTransaction);
          }
          transferred.push(child.thread_id);
        }
        // Refreshes the communication clock this successor inherits. A remote check
        // is a peer call, which must not wait inside the transaction.
        if (parentRecord?.owner_id) yield* communicationStatus(parentRecord.thread_id);
        const prompt = `[T3 orchestrator handoff]\nPrevious orchestrator: ${row.owner_id}\nYou are the successor orchestrator. Existing worker ownership has transferred to this session. Use t3_worker_list/read to review current assignments and evidence before giving concrete follow-ups. Queued/running work continues; do not duplicate it. The previous conversation remains available.${dropped.length ? `\nDropped worker records, whose threads were deleted or never created on their computers:\n${dropped.join("\n")}` : ""}\n\n${input.prompt}`;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // The renewal calls above lent the queue lock out. Retry from fresh rows
            // if the old master gained a worker or its own record changed meanwhile.
            const parentNow =
              (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${row.owner_id}`)[0];
            const children =
              yield* sql<Worker>`SELECT * FROM custom_workers WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id}`;
            if (
              children.some((child) => !transferred.includes(child.thread_id)) ||
              parentNow?.owner_id !== parentRecord?.owner_id ||
              parentNow?.plan_json !== parentRecord?.plan_json
            ) {
              yield* Queue.offer(drainRequests, undefined);
              return;
            }
            // A receipt may have committed just before a restart, before queue state did.
            yield* sql`UPDATE custom_worker_jobs SET state = 'completed' WHERE kind IN ('notice', 'done', 'blocked', 'note') AND state = 'queued'
            AND EXISTS (SELECT 1 FROM orchestration_command_receipts r WHERE r.command_id = 'worker-job:' || custom_worker_jobs.id || ':' || custom_worker_jobs.attempt AND r.status = 'accepted')`;
            yield* sql`UPDATE custom_worker_jobs SET target_id = ${row.thread_id}, attempt = attempt + 1, dispatched_at = NULL
            WHERE target_id = ${row.owner_id} AND kind IN ('notice', 'done', 'blocked', 'note') AND state = 'queued'
            AND worker_id IN (SELECT thread_id FROM custom_workers WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id})`;
            yield* sql`UPDATE custom_workers SET owner_id = ${row.thread_id} WHERE owner_id = ${row.owner_id} AND thread_id != ${row.thread_id}`;
            for (const id of transferred)
              yield* sql`INSERT INTO custom_orchestrator_authority (thread_id, revision) VALUES (${id}, 1)
              ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1`;
            yield* queueOwnershipSync(transferred);
            const retiredSequence = yield* engine.latestSequence;
            yield* sql`INSERT INTO custom_orchestrator_authority
              (thread_id, active, successor_id, retired_sequence, revision)
              VALUES (${row.owner_id}, 0, ${row.thread_id}, ${retiredSequence}, 1)
              ON CONFLICT(thread_id) DO UPDATE SET active = 0, successor_id = excluded.successor_id,
                retired_sequence = excluded.retired_sequence, revision = revision + 1`;
            // A nested successor keeps the real parent above this group. The old
            // conversation remains accessible under that parent with its history.
            yield* sql`DELETE FROM custom_worker_jobs WHERE id = ${`spawn:${row.thread_id}`} AND state = 'queued'`;
            if (parentRecord?.owner_id) {
              yield* sql`UPDATE custom_workers SET communication_anchor_at = (SELECT communication_anchor_at FROM custom_workers WHERE thread_id = ${parentRecord.thread_id}) WHERE thread_id = ${row.thread_id}`;
              yield* sql`UPDATE custom_workers SET owner_id = ${parentRecord.owner_id} WHERE thread_id = ${row.thread_id}`;
              if (renewedParent) {
                const successorRecord =
                  (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${row.thread_id}`)[0]!;
                yield* sql`UPDATE custom_workers SET plan_json = ${encodePlan({
                  ...decodePlan(successorRecord.plan_json),
                  authorityEnvironmentId: renewedParent.authority,
                  authorityRevision: renewedParent.revision,
                  organizationHosts: renewedParent.plan.organizationHosts,
                  ownerRuntimeMode: renewedParent.plan.ownerRuntimeMode,
                })} WHERE thread_id = ${row.thread_id}`;
              }
              if (!renewedParent) {
                const successor = yield* inspectOrganization(ThreadId.make(row.thread_id));
                const owner = address(parentRecord.owner_id, local);
                yield* applyOrganization({
                  snapshot: { ...successor, authority: local, execution: local },
                  owner,
                  ownerRuntimeMode: decodePlan(parentRecord.plan_json).ownerRuntimeMode,
                  hosts: [
                    ...new Set([
                      local,
                      ...(decodePlan(parentRecord.plan_json).organizationHosts ?? []),
                      ...(owner ? [owner.environmentId] : []),
                    ]),
                  ],
                  revision: 1,
                });
                yield* queueOwnershipSync([row.thread_id]);
              }
              watched.add(parentRecord.owner_id);
            } else yield* sql`DELETE FROM custom_workers WHERE thread_id = ${row.thread_id}`;
            yield* enqueue(
              `handoff-start:${row.thread_id}`,
              { thread_id: row.owner_id },
              row.thread_id,
              "message",
              prompt,
            );
            yield* sql`UPDATE custom_orchestrator_handoffs SET state = 'completed', error = NULL,
            transferred_json = ${encodeUnknown(transferred)} WHERE thread_id = ${row.thread_id}`;
            if (automatic)
              yield* sql`UPDATE custom_session_renewals SET state = 'completed' WHERE thread_id = ${row.owner_id}`;
          }),
        );
      }).pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const message = failure(cause).message;
            yield* sql`UPDATE custom_orchestrator_handoffs SET state = 'error', error = ${message} WHERE thread_id = ${row.thread_id}`;
            // An automatic renewal shows its error as an activity. An agent asked for this
            // one and has likely ended its turn, so tell it rather than leave it waiting.
            if (
              (yield* sql`SELECT 1 FROM custom_session_renewals
                WHERE thread_id = ${row.owner_id} AND successor_id = ${row.thread_id}`).length
            )
              return;
            yield* enqueue(
              `handoff-error:${row.thread_id}:${yield* crypto.randomUUIDv4}`,
              { thread_id: row.owner_id },
              row.owner_id,
              "message",
              `[T3 orchestrator handoff failed]\nSuccessor: ${row.thread_id}\n${message}\nYour workers stay with you. Retry t3_orchestrator_handoff with the same input, or cancel it with t3_orchestrator_handoff_status.`,
            );
          }),
        ),
      );
    }
  });
  const sendJob = (owner: ThreadId, input: typeof SendInput.Type) =>
    send(owner, input).pipe(
      Effect.tap(() => kick()),
      Effect.tap(() => announceCommunicationChange().pipe(Effect.mapError(failure))),
      Effect.flatMap((job) =>
        owned(owner, input.threadId).pipe(
          Effect.flatMap((worker) => getJob(worker, job.requestId)),
          Effect.map(jobResult),
          Effect.mapError(failure),
        ),
      ),
    );
  const receive = Effect.fn("WorkerControls.receive")(function* (from: string, raw: unknown) {
    // Only linked environments: replies and reports need a way back.
    if (Option.isNone(yield* peers.resolve(from)))
      return yield* new WorkerError({
        message: "This environment has no peer link to the caller.",
      });
    const request = yield* peerInput(decodePeerRequest, raw);
    const label = yield* peerLabel(from);
    switch (request._tag) {
      case "communicationCheck":
        return yield* communicationStatus(request.threadId, request.jobId);
      case "communicationChanged":
        yield* Queue.offer(drainRequests, undefined);
        return { accepted: true };
      case "organizationInspect":
        return yield* inspectOrganization(request.threadId);
      case "organizationAccept":
        yield* acceptOrganization(request.snapshot);
        return { accepted: true };
      case "organizationRenewal": {
        const handoff =
          (yield* sql<Handoff>`SELECT * FROM custom_orchestrator_handoffs WHERE owner_id = ${request.previous} AND thread_id = ${request.successor} AND state IN ('queued', 'completed', 'error')`)[0];
        if (!handoff)
          return yield* new WorkerError({ message: "No matching durable renewal intent." });
        return yield* inspectOrganization(request.successor);
      }
      case "organizationRenew": {
        const successor = yield* peers
          .call(from, {
            _tag: "organizationRenewal",
            previous: request.previous,
            successor: request.successor,
          })
          .pipe(Effect.flatMap(peerResult(decodeOrganizationSnapshot)));
        return yield* Effect.gen(function* () {
          yield* assertTopologyAvailable();
          const previous = yield* inspectOrganization(request.previous);
          const local = (yield* peers.localEnvironment).environmentId;
          if (
            previous.authority !== local ||
            previous.execution !== from ||
            successor.execution !== from
          )
            return yield* new WorkerError({
              message: "Only the current execution computer can renew this worker.",
            });
          const existing =
            (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.successor}`)[0];
          if (existing) {
            const receipt =
              (yield* sql`SELECT 1 FROM custom_session_ownership_changes WHERE id = ${`renew:${from}:${request.previous}:${request.successor}`}`)[0];
            if (!receipt)
              return yield* new WorkerError({
                message: "This successor already belongs to another operation.",
              });
            return yield* inspectOrganization(request.successor);
          }
          const owner = localId(previous.owner, local);
          const hosts = [
            ...new Set([
              local,
              from,
              ...(previous.plan.organizationHosts ?? []),
              ...(previous.owner ? [previous.owner.environmentId] : []),
            ]),
          ];
          const snapshot: OrganizationSnapshot = {
            ...successor,
            authority: local,
            owner: previous.owner,
            revision: 0,
          };
          yield* applyOrganization({
            snapshot,
            owner: previous.owner,
            ownerRuntimeMode:
              previous.owner?.environmentId === local
                ? (yield* thread(previous.owner.threadId)).runtimeMode
                : previous.plan.ownerRuntimeMode,
            hosts,
            revision: 1,
          });
          yield* sql`INSERT INTO custom_session_ownership_changes (id, request_json, result_json) VALUES (${`renew:${from}:${request.previous}:${request.successor}`}, '{}', ${encodeUnknown(organizationResult(snapshot, previous.owner, 1))})`;
          if (owner) watched.add(owner);
          return yield* inspectOrganization(request.successor);
        }).pipe(sql.withTransaction, lock.withPermit);
      }
      case "organizationRenewChild": {
        const successor = yield* peers
          .call(from, {
            _tag: "organizationRenewal",
            previous: request.previous,
            successor: request.successor,
          })
          .pipe(Effect.flatMap(peerResult(decodeOrganizationSnapshot)));
        return yield* Effect.gen(function* () {
          yield* assertTopologyAvailable();
          const current = yield* inspectOrganization(request.threadId);
          const local = (yield* peers.localEnvironment).environmentId;
          const nextOwner = { environmentId: from, threadId: request.successor };
          if (
            current.authority !== local ||
            successor.execution !== from ||
            (encodeUnknown(current.owner) !== encodeUnknown(nextOwner) &&
              encodeUnknown(current.owner) !==
                encodeUnknown({ environmentId: from, threadId: request.previous }))
          )
            return yield* new WorkerError({
              message: "Only the current master's renewal can transfer this worker.",
            });
          if (current.owner?.threadId !== request.successor) {
            const hosts = [
              ...new Set([
                local,
                from,
                current.execution,
                ...(current.plan.organizationHosts ?? []),
              ]),
            ];
            yield* applyOrganization({
              snapshot: current,
              owner: nextOwner,
              ownerRuntimeMode: successor.plan.runtimeMode,
              hosts,
              revision: current.revision + 1,
            });
            yield* queueOwnershipSync([request.threadId]);
          }
          return yield* inspectOrganization(request.threadId);
        }).pipe(sql.withTransaction, lock.withPermit);
      }
      case "organizationSynchronize": {
        const current =
          (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.threadId}`)[0];
        const snapshot = yield* peers
          .call(from, { _tag: "organizationInspect", threadId: request.threadId })
          .pipe(Effect.flatMap(peerResult(decodeOrganizationSnapshot)));
        const local = (yield* peers.localEnvironment).environmentId;
        if (
          snapshot.authority !== from ||
          !snapshot.plan.organizationHosts?.includes(local) ||
          (current &&
            (current.state !== "remote" || decodePlan(current.plan_json).environmentId !== from))
        )
          return yield* new WorkerError({
            message: "This computer is not the current ownership authority.",
          });
        yield* applyOrganization({
          snapshot,
          owner: snapshot.owner,
          ownerRuntimeMode: snapshot.plan.ownerRuntimeMode,
          hosts: snapshot.plan.organizationHosts,
          revision: snapshot.revision,
        }).pipe(sql.withTransaction, lock.withPermit);
        yield* Queue.offer(drainRequests, undefined);
        return { synchronized: true };
      }
      case "organizationReserve": {
        const decision = yield* peers
          .call(from, { _tag: "organizationDecision", id: request.id })
          .pipe(Effect.flatMap(peerResult(decodeOrganizationDecision)));
        if (
          decision.state !== "preparing" ||
          decision.authorityEnvironmentId !== from ||
          !decision.participants.includes((yield* peers.localEnvironment).environmentId)
        )
          return yield* new WorkerError({
            message: "This ownership reservation is no longer preparing.",
          });
        yield* reserveOrganization(from, request.id);
        return { reserved: true };
      }
      case "organizationDecision":
        return yield* organizationDecision(request.id);
      case "organizationFinish":
        yield* finishOrganization(from, request.id, request.release);
        return { finished: true };
      case "organizationChange": {
        if (request.executionAuthority !== true)
          return yield* new WorkerError({
            code: "conflict",
            message:
              "This peer uses the retired ownership protocol. Read ownership and transfer through the execution host using an updated client.",
          });
        if (request.actor && request.actor.environmentId !== from)
          return yield* new WorkerError({
            message: "A peer cannot impersonate another environment's session.",
          });
        return yield* coordinateOwnership(request.input, request.actor).pipe(
          Effect.map((result) => ({ ok: true, result })),
          Effect.catch((cause) =>
            Effect.succeed({
              ok: false,
              message: failure(cause).message,
              code: isWorkerError(cause) ? cause.code : "pending",
            }),
          ),
        );
      }
      case "ping":
        return yield* peers.localEnvironment;
      case "sessionInfo":
        return yield* localSessionInfo(request.threadId);
      case "synchronizeOwnership": {
        const record =
          (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.threadId}`)[0];
        if (
          !record ||
          decodePlan(record.plan_json).authorityEnvironmentId ===
            (yield* peers.localEnvironment).environmentId ||
          (parsePeerRef(record.owner_id)?.environmentId !== from &&
            decodePlan(record.plan_json).authorityEnvironmentId !== from)
        )
          return yield* new WorkerError({
            message: "This peer is not the worker's ownership authority.",
          });
        const ownership = yield* peers
          .call(from, { _tag: "ownership", threadId: request.threadId })
          .pipe(Effect.flatMap(peerResult(decodePeerOwnership)));
        const owner = ownership.owner
          ? peerRef(ownership.owner.environmentId, ownership.owner.threadId)
          : null;
        yield* Effect.gen(function* () {
          const current =
            (yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${record.thread_id}`)[0];
          if (
            !current ||
            (decodePlan(current.plan_json).authorityRevision ?? -1) >= ownership.revision
          )
            return;
          if (
            parsePeerRef(current.owner_id)?.environmentId !== from &&
            decodePlan(current.plan_json).authorityEnvironmentId !== from
          )
            return yield* new WorkerError({
              message: "Ownership authority moved while synchronizing.",
            });
          if (
            (yield* sql`SELECT 1 FROM custom_session_moves WHERE thread_id = ${record.thread_id} AND locked = 1`)
              .length
          )
            return yield* new WorkerError({
              message: "Ownership synchronization will retry after the native move.",
            });
          yield* retargetReports(
            [current.thread_id],
            current.owner_id ? [current.owner_id] : [],
            owner,
          );
          const { ownerRuntimeMode: _oldMode, ...plan } = decodePlan(current.plan_json);
          yield* sql`UPDATE custom_workers SET owner_id = ${owner}, plan_json = ${encodePlan({
            ...plan,
            authorityEnvironmentId: from,
            authorityRevision: ownership.revision,
            ...(ownership.runtimeMode ? { ownerRuntimeMode: ownership.runtimeMode } : {}),
          })} WHERE thread_id = ${record.thread_id}`;
          yield* sql`INSERT INTO custom_orchestrator_authority (thread_id, revision) VALUES (${record.thread_id}, 1)
            ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1`;
        }).pipe(sql.withTransaction, lock.withPermit);
        watched.add(record.thread_id);
        // Do not drain here: the caller's pass waits for this answer, and a pass
        // here would first make its own peer calls, possibly back to the caller.
        yield* Queue.offer(drainRequests, undefined);
        return { synchronized: true };
      }
      case "ownership": {
        const snapshot = yield* canonicalOrganization(request.threadId);
        return {
          owner: snapshot.owner,
          runtimeMode:
            snapshot.plan.ownerRuntimeMode ??
            (snapshot.owner?.environmentId === (yield* peers.localEnvironment).environmentId
              ? (yield* thread(snapshot.owner.threadId)).runtimeMode
              : null),
          revision: snapshot.revision,
        };
      }
      case "workerOwner":
        return (yield* canonicalOrganization(request.threadId)).owner;
      case "spawn":
        return yield* Effect.gen(function* () {
          const owner = peerRef(from, request.owner.threadId);
          const allocation = request.input.allocation;
          if (allocation) {
            const receipt = (yield* sql<{
              reason: string;
            }>`SELECT reason FROM provider_allocation_start_rejections WHERE assignment_id = ${allocation.assignmentId}`)[0];
            if (receipt)
              return yield* new WorkerError({
                code: "allocation_start_rejected",
                message: receipt.reason,
              });
          }
          return yield* spawn(owner, { ...request.owner, peerOwner: true }, request.input).pipe(
            Effect.catchTag("WorkerError", (error) =>
              Effect.gen(function* () {
                // spawn inserts its durable worker row before any dispatch. Only a
                // typed refusal with neither row nor thread proves no start occurred.
                if (
                  allocation &&
                  !(yield* sql`SELECT 1 FROM custom_workers WHERE thread_id = ${request.input.threadId}`)
                    .length &&
                  Option.isNone(yield* snapshots.getThreadShellById(request.input.threadId))
                ) {
                  yield* sql`INSERT INTO provider_allocation_start_rejections (assignment_id, thread_id, start_intent, owner_id, reason) VALUES (${allocation.assignmentId}, ${request.input.threadId}, ${allocation.startIntent}, ${owner}, ${error.message})`;
                  return yield* new WorkerError({
                    code: "allocation_start_rejected",
                    message: error.message,
                  });
                }
                return yield* error;
              }),
            ),
          );
        }).pipe(
          lock.withPermit,
          Effect.tap(() => kick()),
        );
      case "deliver": {
        const relay =
          request.relayedFor &&
          request.relayedFor === request.recipientThreadId &&
          (yield* sql`SELECT 1 FROM custom_session_moves WHERE direction = 'in'
            AND thread_id = ${request.relayedFor} AND peer_environment_id = ${from}
            AND state IN ('prepared', 'complete') LIMIT 1`).length > 0;
        if ((request.forwardedFrom || request.relayedFor) && !relay)
          return yield* new WorkerError({
            message: "The caller cannot relay this moved session's reports.",
          });
        const effectiveFrom = request.forwardedFrom ?? from;
        const incomingId = request.deliveryId ?? `peer:${effectiveFrom}:${request.jobId}`;
        const alias = (yield* sql<{
          job_id: string;
        }>`SELECT job_id FROM custom_session_move_job_aliases
          WHERE incoming_id = ${incomingId} AND thread_id = ${request.recipientThreadId}`)[0];
        const id = alias?.job_id ?? incomingId;
        let target: string;
        let sender: string;
        let prompt: string;
        if (request.kind === "message") {
          const policy = yield* messagePolicy(
            peerRef(from, request.senderThreadId),
            request.recipientThreadId,
          );
          const recipient = yield* thread(request.recipientThreadId);
          if (recipient.archivedAt !== null)
            return yield* new WorkerError({
              message: "The recipient is archived. Unarchive it before messaging.",
            });
          target = recipient.id;
          sender = peerRef(from, request.senderThreadId);
          prompt = formatPeerMessage({
            senderId: request.senderThreadId,
            senderTitle: policy.sender.title,
            time: reportClock(yield* now),
            body: request.prompt,
            environment: { id: from, label },
          });
        } else {
          const records =
            yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.senderThreadId} `;
          const record = records.find(
            (row) =>
              decodePlan(row.plan_json).environmentId === effectiveFrom ||
              relay ||
              (request.deliveryId !== undefined &&
                decodePlan(row.plan_json).organizationHosts?.includes(from)),
          );
          if (request.deliveryId && !record?.plan_json.includes('"organizationHosts"'))
            return yield* new WorkerError({
              message: "This report has no coordinated ownership route.",
            });
          if (!record)
            return yield* new WorkerError({
              message: `No master here owns worker ${request.senderThreadId} in ${label}.`,
            });
          // The record's current owner, so a report reaches a handoff successor.
          const canonical = yield* canonicalOrganization(ThreadId.make(record.thread_id));
          target =
            localId(canonical.owner, (yield* peers.localEnvironment).environmentId) ??
            record.thread_id;
          sender = record.thread_id;
          const existing = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id}`)[0];
          if (
            existing &&
            existing.worker_id === sender &&
            existing.kind === request.kind &&
            (existing.prompt === request.prompt ||
              existing.prompt.startsWith(request.prompt + "\nWorker environment:") ||
              request.prompt.startsWith(existing.prompt + "\nWorker environment:"))
          )
            return { requestId: id, state: existing.state };
          if (request.kind === "blocked") yield* assertCommunicationAllowed(sender);
          prompt = request.deliveryId
            ? request.prompt
            : `${request.prompt}\nWorker environment: ${label}${request.kind === "notice" || parsePeerRef(target) ? "" : yield* masterLine(target)}`;
        }
        const createdAt = yield* now;
        yield* sql`INSERT INTO custom_worker_jobs (id, worker_id, target_id, kind, prompt, created_at, policy_json)
          VALUES (${id}, ${sender}, ${target}, ${request.kind}, ${prompt}, ${createdAt}, ${request.policy ? encodePolicy(request.policy) : null})
          ON CONFLICT(id) DO NOTHING`;
        // A retry after a lost response repeats an accepted delivery; it may since be retargeted.
        const saved = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id}`)[0];
        const unchanged = (text: string) =>
          request.kind === "message"
            ? afterFirstLine(text) === afterFirstLine(prompt)
            : text === prompt;
        if (!saved || saved.kind !== request.kind || !unchanged(saved.prompt))
          return yield* new WorkerError({
            message: "This delivery ID already belongs to a different message.",
          });
        watched.add(target);
        yield* kick();
        return { requestId: id, state: saved.state };
      }
      case "worker": {
        let effectiveFrom = from;
        if (request.forwardedFrom) {
          if (
            !(yield* sql`SELECT 1 FROM custom_session_moves WHERE direction = 'in'
            AND thread_id = ${request.workerThreadId} AND peer_environment_id = ${from}
            AND state IN ('prepared', 'complete') LIMIT 1`).length
          )
            return yield* new WorkerError({
              message: "The caller cannot forward this worker's controls.",
            });
          effectiveFrom = request.forwardedFrom;
        }
        const rows =
          yield* sql<Worker>`SELECT * FROM custom_workers WHERE thread_id = ${request.workerThreadId}`;
        let worker = rows[0];
        if (!worker)
          return yield* missing(
            request.workerThreadId,
            `Thread ${request.workerThreadId} is not a worker owned from ${label}.`,
          );
        const plan = decodePlan(worker.plan_json);
        if (
          worker.state === "remote" &&
          plan.environmentId &&
          worker.owner_id === peerRef(effectiveFrom, request.owner.threadId) &&
          (yield* sql`SELECT 1 FROM custom_session_moves WHERE direction = 'out'
            AND thread_id = ${worker.thread_id} AND peer_environment_id = ${plan.environmentId}
            AND state IN ('committing', 'complete') LIMIT 1`).length
        )
          return yield* peers.call(
            plan.environmentId,
            { ...request, forwardedFrom: effectiveFrom },
            70_000,
          );
        const currentOwner = (yield* localSessionInfo(request.workerThreadId)).owner;
        if (
          currentOwner?.environmentId !== effectiveFrom ||
          currentOwner.threadId !== request.owner.threadId
        )
          return yield* new WorkerError({
            message: "This is not a worker owned by this master.",
          });
        const currentOwnerId = peerRef(effectiveFrom, request.owner.threadId);
        if (worker.owner_id !== currentOwnerId) {
          yield* sql`UPDATE custom_workers SET owner_id = ${currentOwnerId} WHERE thread_id = ${worker.thread_id}`;
          worker = { ...worker, owner_id: currentOwnerId };
        }
        if (plan.ownerRuntimeMode !== request.owner.runtimeMode)
          yield* sql`UPDATE custom_workers SET plan_json = ${encodePlan({ ...plan, ownerRuntimeMode: request.owner.runtimeMode })}
            WHERE thread_id = ${worker.thread_id}`;
        const owner = ThreadId.make(worker.owner_id ?? "");
        switch (request.op) {
          case "describe":
            return yield* describe(yield* owned(owner, worker.thread_id));
          case "read":
            return yield* read(owner, yield* peerInput(decodeReadInput, request.input));
          case "send":
            return yield* sendJob(owner, yield* peerInput(decodeSendInput, request.input));
          case "wait":
            return yield* wait(owner, yield* peerInput(decodeWaitInput, request.input));
          case "control":
            return yield* control(owner, yield* peerInput(decodeControlInput, request.input)).pipe(
              Effect.tap(() => kick()),
            );
          case "settle":
            yield* settleWorker(worker.thread_id);
            return { settled: true };
        }
      }
    }
  }, Effect.mapError(failure));
  const start = Effect.fn("WorkerControls.start")(function* () {
    const settingChanges = yield* settings.subscribeChanges;
    yield* settingChanges.pipe(
      Stream.map((value) =>
        JSON.stringify([
          value.workerRenewal,
          value.workerCommunicationWindowMinutes,
          value.workerAutoSwitchOnUsageLimit,
        ]),
      ),
      Stream.changes,
      Stream.runForEach(() =>
        Queue.offer(drainRequests, undefined).pipe(Effect.andThen(announceCommunicationChange())),
      ),
      Effect.forkScoped,
    );
    const changes = yield* engine.subscribeDomainEvents;
    yield* changes.pipe(
      Stream.filter(
        (event) =>
          watched.has(event.aggregateId) &&
          (event.type !== "thread.message-sent" || !event.payload.streaming) &&
          (event.type !== "thread.activity-appended" ||
            [
              "user-input.requested",
              "user-input.resolved",
              "approval.requested",
              "approval.resolved",
              "provider.turn.start.failed",
              "provider.turn.steered",
              "task.completed",
              "tool.completed",
            ].includes(event.payload.activity.kind)),
      ),
      Stream.runForEach((event) =>
        Queue.offer(drainRequests, undefined).pipe(
          Effect.andThen(
            event.type === "thread.session-set" ||
              (event.type === "thread.activity-appended" &&
                ["user-input.resolved", "approval.resolved", "provider.turn.start.failed"].includes(
                  event.payload.activity.kind,
                ))
              ? announceCommunicationChange()
              : Effect.void,
          ),
        ),
      ),
      Effect.forkScoped,
    );
    // Automatic settlement is about one thread's own inactivity or pull request,
    // so only a settle someone asked for reaches the workers.
    yield* (yield* engine.subscribeDomainEvents).pipe(
      Stream.filter(
        (event) =>
          event.type === "thread.settled" && !event.commandId?.startsWith("server:auto-settle:"),
      ),
      Stream.runForEach((event) =>
        settleWorkers(ThreadId.make(event.aggregateId)).pipe(
          Effect.catch((error) => Effect.logError("Settling a master's workers failed", error)),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Queue.take(drainRequests).pipe(
      Effect.andThen(drain()),
      Effect.catch((error) => Effect.logError("Worker queue reconciliation failed", error)),
      Effect.forever,
      Effect.forkScoped,
    );
    // Existing peer/digest recovery cadence. Communication-window notices use
    // the one-shot deadline above, never this polling path unless delivery or
    // executor lookup actually failed. Local events/settings reschedule them.
    // An assignment held for a visible limit or cap is rechecked here, because a raised cap
    // or a fresh reading emits no thread event.
    yield* sql`SELECT 1 FROM custom_worker_jobs WHERE state = 'queued' AND (kind = 'done' OR (target_id LIKE 'peer:%' AND kind NOT IN ('notice', 'blocked')) OR (kind IN ('notice', 'blocked') AND error IS NOT NULL) OR (kind = 'work' AND resume_when_clear = 1)) UNION ALL SELECT 1 FROM custom_session_ownership_changes WHERE announced = 0 UNION ALL SELECT 1 FROM custom_ownership_transactions WHERE state IN ('preparing', 'committed') UNION ALL SELECT 1 FROM custom_ownership_reservation LIMIT 1`.pipe(
      Effect.flatMap((rows) => (rows.length ? Queue.offer(drainRequests, undefined) : Effect.void)),
      Effect.catch((error) => Effect.logError("Peer delivery retry failed", error)),
      Effect.repeat(Schedule.spaced("30 seconds")),
      Effect.forkScoped,
    );
    // One unprocessable worker, such as a thread locked by a session move, must not stop the server.
    yield* drain().pipe(
      Effect.catch((error) => Effect.logError("Worker queue reconciliation failed", error)),
    );
  });
  const peerFor = (environment: string | undefined) =>
    environment ? resolvePeer(environment) : Effect.succeed(undefined);
  return WorkerControls.of({
    readOwnership,
    changeOwnership,
    checkWorkerAccount,
    withCoordinationLock: (effect) =>
      assertTopologyAvailable().pipe(
        Effect.andThen(effect),
        Effect.tap(() =>
          sql<Worker>`SELECT thread_id, owner_id FROM custom_workers`.pipe(
            Effect.map((rows) => {
              for (const worker of rows) {
                watched.add(worker.thread_id);
                if (worker.owner_id !== null) watched.add(worker.owner_id);
              }
            }),
          ),
        ),
        lock.withPermit,
        Effect.mapError(failure),
      ),
    spawn: (owner, { environment, ...input }) =>
      peerFor(environment).pipe(
        Effect.tap(() => assertTopologyAvailable()),
        Effect.flatMap((peer) =>
          peer
            ? spawnRemote(owner, peer.environmentId, input)
            : thread(owner).pipe(
                Effect.flatMap((parent) => spawn(owner, parent, input)),
                lock.withPermit,
                Effect.tap(() => kick()),
              ),
        ),
        warnIfRetired(owner),
        Effect.mapError(failure),
      ),
    send: (owner, input) =>
      remoteWorker(owner, input.threadId).pipe(
        Effect.flatMap((worker) =>
          worker
            ? forward(owner, worker, "send", input).pipe(
                Effect.flatMap(peerResult(decodeJobResult)),
              )
            : sendJob(owner, input),
        ),
        warnIfRetired(owner),
        Effect.mapError(failure),
      ),
    receive,
    message: (sender, input) =>
      Effect.gen(function* () {
        const peer = yield* peerFor(input.environment);
        const targetId = peer ? peerRef(peer.environmentId, input.threadId) : input.threadId;
        const id = `message:${sender}:${input.clientRequestId}`;
        const existing = (yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id}`)[0];
        // Identical retries of accepted messages return their receipt, never resend.
        if (existing) {
          const same = peer
            ? existing.prompt === input.prompt
            : afterFirstLine(existing.prompt) ===
              afterFirstLine(
                formatPeerMessage({
                  senderId: sender,
                  senderTitle: "",
                  time: "",
                  body: input.prompt,
                }),
              );
          if (existing.target_id !== targetId || !same)
            return yield* new WorkerError({
              message: "This request ID already belongs to a different message. Use a new ID.",
            });
          return id;
        }
        // An offline linked recipient is checked when the message is delivered.
        yield* messagePolicy(sender, targetId).pipe(
          Effect.catchTag("PeerUnavailable", () => Effect.void),
        );
        if (peer) yield* submitRemoteMessage(sender, peer.environmentId, input);
        else yield* submitMessage(sender, input);
        return id;
      }).pipe(
        messageLock.withPermit,
        Effect.tap(() => kick()),
        Effect.flatMap((result) =>
          Effect.gen(function* () {
            const rows = yield* sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${result}`;
            const job = rows[0]!;
            return {
              requestId: job.id,
              threadId: parsePeerRef(job.target_id)?.threadId ?? ThreadId.make(job.target_id),
              state:
                job.state === "completed"
                  ? ("dispatched" as const)
                  : job.state === "error"
                    ? ("error" as const)
                    : ("queued" as const),
              error: job.error,
            };
          }),
        ),
        warnIfRetired(sender),
        Effect.mapError(failure),
      ),
    report: (worker, input) =>
      submitReport(worker, input).pipe(
        Effect.tap(() => kick()),
        Effect.flatMap((id) =>
          Effect.all([
            sql<Job>`SELECT * FROM custom_worker_jobs WHERE id = ${id}`,
            sql<{ notify: number }>`SELECT notify FROM custom_workers WHERE thread_id = ${worker}`,
          ]),
        ),
        Effect.map(([jobs, workers]) => ({
          ...jobResult(jobs[0]!),
          held: jobs[0]!.state === "queued" && workers[0]?.notify === 0,
        })),
        warnIfRetired(worker),
        Effect.mapError(failure),
      ),
    handoff: (owner, input) =>
      handoff(owner, input).pipe(
        Effect.tap(() => kick()),
        Effect.flatMap(() => handoffStatus(owner, { threadId: input.threadId })),
        warnIfRetired(owner),
        Effect.mapError(failure),
      ),
    handoffStatus,
    reclaim,
    list,
    read: (owner, input) =>
      remoteWorker(owner, input.threadId).pipe(
        Effect.flatMap((worker) =>
          worker
            ? forward(owner, worker, "read", input).pipe(
                Effect.flatMap(peerResult(decodeReadResult)),
                Effect.flatMap((result) =>
                  asLocal(owner, worker, result.worker).pipe(
                    Effect.map((local) => ({ ...result, items: [...result.items], worker: local })),
                  ),
                ),
              )
            : read(owner, input),
        ),
        Effect.mapError(failure),
      ),
    wait: (owner, input) =>
      remoteWorker(owner, input.threadId).pipe(
        Effect.flatMap((worker) =>
          worker
            ? forward(owner, worker, "wait", input, 70_000).pipe(
                Effect.flatMap(peerResult(decodeWaitResult)),
              )
            : wait(owner, input),
        ),
        Effect.mapError(failure),
      ),
    control: (owner, input) =>
      remoteWorker(owner, input.threadId).pipe(
        Effect.flatMap((worker) =>
          worker
            ? forward(owner, worker, "control", input).pipe(
                Effect.flatMap(peerResult(decodeWorkerResult)),
                Effect.flatMap((result) => asLocal(owner, worker, result)),
              )
            : control(owner, input).pipe(Effect.tap(() => kick())),
        ),
        warnIfRetired(owner),
        Effect.mapError(failure),
      ),
    start,
    drain,
  });
});
/** Requires {@link PeerLinks}; tests provide their own links between environments. */
export const layer = Layer.effect(WorkerControls, make);
export const liveLayer = layer.pipe(
  Layer.provide(ProviderAllocation.liveLayer),
  Layer.provide(peerLinksLayer),
);
