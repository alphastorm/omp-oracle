import { StringEnum, type JsonObject, type JsonValue } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { GROK_MODES, ORACLE_PROVIDERS, ORACLE_SUBMIT_PRESET_IDS } from "./config.js";

const closed = { additionalProperties: false };
const provider = StringEnum(ORACLE_PROVIDERS);
const optionalString = Type.Optional(Type.String());
const optionalInteger = Type.Optional(Type.Integer());
const job = { jobId: Type.String(), status: Type.String() };
const model = {
  preset: Type.Optional(StringEnum(ORACLE_SUBMIT_PRESET_IDS)),
  mode: Type.Optional(StringEnum(GROK_MODES)),
};
const queue = Type.Object({ queued: Type.Boolean(), position: optionalInteger, depth: optionalInteger }, closed);
const errorFields = {
  code: Type.String(),
  message: Type.String(),
  rejectedValue: optionalString,
  allowedValues: Type.Optional(Type.Array(Type.String())),
  suggestedNextStep: optionalString,
};
const error = Type.Object(errorFields, closed);

export const PREFLIGHT_OUTPUT = Type.Object({
  ready: Type.Boolean(),
  provider: Type.Optional(provider),
  capacity: Type.Optional(Type.Object({
    activeJobs: Type.Integer(),
    maxActiveJobs: Type.Integer(),
    queuedJobs: Type.Integer(),
    maxQueuedJobs: Type.Integer(),
  }, closed)),
  session: Type.Object({ persisted: Type.Boolean(), sessionFile: optionalString }, closed),
  config: Type.Object({ ready: Type.Boolean() }, closed),
  auth: Type.Object({
    ready: Type.Boolean(),
    seedProfileDir: optionalString,
    relayEndpoint: optionalString,
    managedProfileDir: optionalString,
  }, closed),
  error: Type.Optional(error),
}, closed);

export const AUTH_OUTPUT = Type.Union([
  Type.Object({ refreshed: Type.Literal(true), provider, authSeedProfileDir: Type.String(), message: Type.String() }, closed),
  Type.Object({
    outcome: StringEnum(["already_signed_in", "sign_in_required"], { description: "Managed-browser sign-in status; no cookies were imported." }),
    provider,
    message: Type.String(),
  }, closed),
  error,
]);

export const SUBMIT_OUTPUT = Type.Union([
  Type.Object({
    ...job,
    provider,
    ...model,
    queue,
    workerPid: optionalInteger,
    archivePath: Type.String(),
    archiveBytes: optionalInteger,
    archiveFileCount: optionalInteger,
    responsePath: optionalString,
    artifactsPath: Type.String(),
    followUpToJobId: optionalString,
    chatUrl: optionalString,
  }, closed),
  Type.Object({ ...errorFields, jobId: optionalString, status: optionalString }, closed),
]);

export const READ_OUTPUT = Type.Union([
  Type.Object({
    ...job,
    phase: Type.String(),
    provider: Type.Optional(provider),
    ...model,
    queue,
    chatUrl: optionalString,
    responsePath: optionalString,
    responseAvailable: Type.Boolean(),
    responseText: Type.Optional(Type.String({ description: "Bounded response preview; read responsePath for the full response." })),
    responseTruncated: Type.Boolean(),
    artifactsPath: Type.String(),
    artifactPaths: Type.Array(Type.String()),
    promptSendState: Type.Optional(StringEnum(["not_sent", "attempted", "accepted"])),
    collectionStatus: Type.Optional(StringEnum(["complete", "partial", "failed"])),
    collectionRequiredMissing: Type.Optional(Type.Array(Type.String())),
    collectionOptionalMissing: Type.Optional(Type.Array(Type.String())),
    recollectionNeeded: Type.Optional(Type.Boolean()),
    recollectionCompletionVerifiedAt: optionalString,
    workerLogPath: optionalString,
    error: optionalString,
    errorCode: optionalString,
  }, closed),
  error,
]);

export const CANCEL_OUTPUT = Type.Union([
  Type.Object({ ...job, cancelled: Type.Boolean(), completedAt: optionalString }, closed),
  error,
]);

/** Omit absent optional fields from a structured result without changing the legacy details. */
export function toJsonObject(fields: Record<string, JsonValue | undefined>): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}
