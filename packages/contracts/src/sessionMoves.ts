import * as Schema from "effect/Schema";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SessionMoveInput = Schema.Struct({
  requestId: CommandId,
  threadId: ThreadId,
  environment: TrimmedNonEmptyString,
  projectId: ProjectId,
  providerInstanceId: Schema.optional(ProviderInstanceId),
});
export type SessionMoveInput = typeof SessionMoveInput.Type;

export const SessionMoveStatusInput = Schema.Struct({
  requestId: Schema.optional(CommandId),
  threadId: Schema.optional(ThreadId),
  cancel: Schema.optional(Schema.Boolean),
});
export type SessionMoveStatusInput = typeof SessionMoveStatusInput.Type;

export const SessionMoveState = Schema.Literals([
  "queued",
  "copying",
  "prepared",
  "committing",
  "complete",
  "cancelling",
  "cancelled",
  "error",
]);
export const SessionMoveResult = Schema.Struct({
  requestId: CommandId,
  threadId: ThreadId,
  targetThreadId: ThreadId,
  sourceEnvironmentId: EnvironmentId,
  targetEnvironmentId: EnvironmentId,
  projectId: ProjectId,
  state: SessionMoveState,
  error: Schema.NullOr(Schema.String),
  /** When the move was requested. Omitted by servers older than this field. */
  createdAt: Schema.optional(IsoDateTime),
  /** The move still holds the thread here: in flight, or moved away and not since moved back. */
  locked: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type SessionMoveResult = typeof SessionMoveResult.Type;

/** Detail of the invariant that rejects writes to a thread a move holds; clients match on it. */
export const SESSION_MOVE_LOCKED_MESSAGE =
  "This session is moving or has moved to another computer";

export class SessionMoveError extends Schema.TaggedError<SessionMoveError>()("SessionMoveError", {
  message: Schema.String,
}) {}
