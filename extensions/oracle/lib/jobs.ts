// Purpose: Manage durable oracle job state, lifecycle transitions, reconciliation, and worker orchestration from the extension side.
// Responsibilities: Persist job metadata, detect stale workers, coordinate notification/wake-up state, and spawn or terminate worker processes safely.
// Scope: Extension-facing job management only; low-level shared process and state primitives live in extensions/oracle/shared.
// Usage: Imported by oracle commands, tools, queue logic, poller flows, and runtime cleanup/reconciliation paths.
// Invariants/Assumptions: Job mutations happen under per-job locks, worker identity checks defend against PID reuse, and persisted jobs remain the source of truth.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ACTIVE_ORACLE_JOB_STATUSES,
  applyOracleJobCleanupWarnings,
  claimOracleJobNotification,
  clearOracleJobCleanupState,
  getOracleJobStatusForPhase,
  markOracleJobCreated,
  markOracleJobNotified,
  markOracleJobWakeupSettled,
  noteOracleJobWakeupRequested,
  OPEN_ORACLE_JOB_STATUSES,
  recordOracleJobNotificationTarget,
  releaseOracleJobNotificationClaim,
  TERMINAL_ORACLE_JOB_STATUSES,
  transitionOracleJobPhase,
} from "../shared/job-lifecycle-helpers.mjs";
import type { OracleJobLifecycleEvent as SharedOracleJobLifecycleEvent, OracleJobPhase as SharedOracleJobPhase, OracleJobStatus as SharedOracleJobStatus } from "../shared/job-lifecycle-helpers.mjs";
import { hasDurableWorkerHandoff as sharedHasDurableWorkerHandoff, shouldRemoveJobArchive } from "../shared/job-coordination-helpers.mjs";
import { primeProcessCommands, readWorkerState, spawnDetachedNodeProcess, stopWorkerProcess, type OracleWorkerPidView } from "../shared/process-helpers.mjs";
import { sharedBrowserCleanupFields, type ManagedBrowserRecord } from "../shared/managed-browser-helpers.mjs";
import type { OracleConfig, OracleResolvedSelection } from "./config.js";
import { getOracleJobsDir, isTrustedOracleJobDir, isValidOracleJobId, listTrustedOracleJobIds } from "../shared/state-path-helpers.mjs";
import type { OracleObservedSelection } from "../shared/job-observability-helpers.mjs";
import { parseTimestamp, sleep } from "../shared/time-helpers.mjs";
import { resolveOracleProviderArchivePlan } from "./provider-capabilities.js";
import { withJobLock, withLock } from "./locks.js";
import { cleanupRuntimeArtifacts, getProjectId, getSessionId, isHomeDirectoryOrAbove, isPathInsideDirectory, parseConversationId, requirePersistedSessionFile, type OracleCleanupReport } from "./runtime.js";

export type OracleJobStatus = SharedOracleJobStatus;
export type OracleJobPhase = SharedOracleJobPhase;

export type OracleWakeupSettlementSource = "oracle_read" | "oracle_status" | "oracle_read_command";

export { ACTIVE_ORACLE_JOB_STATUSES, OPEN_ORACLE_JOB_STATUSES, TERMINAL_ORACLE_JOB_STATUSES };
export const ORACLE_MISSING_WORKER_GRACE_MS = 30_000;
export const ORACLE_STALE_HEARTBEAT_MS = 3 * 60 * 1000;
/** A cancellation whose worker is still running after this long is retried by the next reconcile. */
const ORACLE_CANCEL_RETRY_MS = 30_000;
/** How long a cancellation waits for a worker it cannot check to stop itself; longer than the worker's heartbeat interval. */
const ORACLE_CANCEL_ANSWER_TIMEOUT_MS = 15_000;
export const ORACLE_NOTIFICATION_CLAIM_TTL_MS = 60_000;
export const ORACLE_WAKEUP_MAX_ATTEMPTS = 3;
export const ORACLE_WAKEUP_RETRY_DELAYS_MS = [0, 15_000, 60_000] as const;
export const ORACLE_WAKEUP_POST_SEND_RETENTION_MS = 2 * 60 * 1000;
const ORACLE_JOB_DIR_RM_MAX_RETRIES = 5;
const ORACLE_JOB_DIR_RM_RETRY_DELAY_MS = 50;
const ORACLE_COMPLETE_JOB_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const ORACLE_FAILED_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export { DEFAULT_ORACLE_JOBS_DIR, ORACLE_JOBS_DIR_ENV, getOracleJobsDir } from "../shared/state-path-helpers.mjs";
const ORACLE_JOBS_DIR = getOracleJobsDir();

export function isActiveOracleJob(job: Pick<OracleJob, "status">): boolean {
  return ACTIVE_ORACLE_JOB_STATUSES.includes(job.status);
}

export function isOpenOracleJob(job: Pick<OracleJob, "status">): boolean {
  return OPEN_ORACLE_JOB_STATUSES.includes(job.status);
}

export function isTerminalOracleJob(job: Pick<OracleJob, "status">): boolean {
  return TERMINAL_ORACLE_JOB_STATUSES.includes(job.status);
}

export function shouldAdvanceQueueAfterCancellation(job: Pick<OracleJob, "status" | "cleanupPending">): boolean {
  return job.status === "cancelled" && !job.cleanupPending;
}

export function hasRetainedPreSubmitArchive(job: Pick<OracleJob, "submittedAt" | "archiveDeletedAfterUpload" | "archivePath">): boolean {
  return !job.submittedAt && shouldRemoveJobArchive(job);
}

export { shouldRemoveJobArchive };

export function hasDurableWorkerHandoff(
  job: Pick<OracleJob, "status" | "phase" | "workerPid" | "workerStartedAt" | "heartbeatAt">,
): boolean {
  return sharedHasDurableWorkerHandoff(job);
}

export function hasPersistedOriginSession(
  job: Pick<OracleJob, "originSessionFile" | "sessionId">,
): job is Pick<OracleJob, "originSessionFile" | "sessionId"> & { originSessionFile: string } {
  return typeof job.originSessionFile === "string" && job.originSessionFile.length > 0 && job.sessionId === job.originSessionFile;
}

function hasActiveCancelIntent(job: Pick<OracleJob, "status" | "cancelRequestedAt">): boolean {
  return !isTerminalOracleJob(job) && typeof job.cancelRequestedAt === "string" && job.cancelRequestedAt.length > 0;
}

function markCancelRequested(job: OracleJob, reason: string, at: string): OracleJob {
  if (hasActiveCancelIntent(job)) return job;
  return {
    ...job,
    cancelRequestedAt: at,
    cancelReason: reason,
  };
}

export interface OracleArtifactRecord {
  candidateId?: string;
  displayName?: string;
  fileName?: string;
  sourcePath?: string;
  copiedPath?: string;
  url?: string;
  state?: number | string;
  required?: boolean;
  nativeMarkdown?: boolean;
  nativeDownload?: { guid: string; frameId: string; source: "blob" | "data"; totalBytes: number; activation?: unknown };
  size?: number;
  sha256?: string;
  detectedType?: string;
  unconfirmed?: boolean;
  error?: string;
  downloadId?: string;
  matchesUploadedArchive?: boolean;
}

export interface OracleExtensionProvenance {
  schemaVersion: 1;
  packageName: string;
  packageVersion: string;
  sourcePath: string;
  gitHead?: string;
}

export interface OracleJob {
  id: string;
  status: OracleJobStatus;
  phase: OracleJobPhase;
  phaseAt: string;
  createdAt: string;
  queuedAt?: string;
  submittedAt?: string;
  completedAt?: string;
  heartbeatAt?: string;
  cancelRequestedAt?: string;
  cancelReason?: string;
  cwd: string;
  projectId: string;
  sessionId: string;
  originSessionFile?: string;
  requestSource: "command" | "tool";
  selection: OracleResolvedSelection;
  extensionProvenance?: OracleExtensionProvenance;
  followUpToJobId?: string;
  chatUrl?: string;
  conversationId?: string;
  responsePath?: string;
  responseFormat?: "text/plain";
  artifactPaths: string[];
  artifactsManifestPath?: string;
  archivePath: string;
  archiveSha256?: string;
  archiveDeletedAfterUpload: boolean;
  notifiedAt?: string;
  notificationEntryId?: string;
  notificationSessionKey?: string;
  notificationSessionFile?: string;
  wakeupAttemptCount?: number;
  wakeupLastRequestedAt?: string;
  wakeupSettledAt?: string;
  wakeupSettledSource?: OracleWakeupSettlementSource;
  wakeupSettledSessionFile?: string;
  wakeupSettledSessionKey?: string;
  wakeupSettledBeforeFirstAttempt?: boolean;
  wakeupObservedAt?: string;
  wakeupObservedSource?: OracleWakeupSettlementSource;
  wakeupObservedSessionFile?: string;
  wakeupObservedSessionKey?: string;
  notifyClaimedAt?: string;
  notifyClaimedBy?: string;
  artifactFailureCount?: number;
  generationStatus?: "completed";
  collectionStatus?: "complete" | "partial" | "failed";
  collectionBinding?: { conversationId: string; responseIndex: number; messageId?: string; turnSha256?: string; frameId?: string };
  responseCapturePath?: string;
  collectionRequiredMissing?: string[];
  collectionOptionalMissing?: string[];
  recollectionError?: string;
  recollectionNeeded?: boolean;
  recollectionCompletionVerifiedAt?: string;
  promptSendState?: "not_sent" | "attempted" | "accepted";
  observedSelection?: OracleObservedSelection;
  observedTurn?: { at: string; durationLabel?: string; durationSeconds?: number };
  recollectionPriorWorker?: { runtimeSessionName?: string; workerPid?: number; workerStartedAt?: string; workerPidView?: OracleWorkerPidView; cleanupPending?: boolean; cleanupWarnings?: string[]; cleanupAttemptCount?: number; cleanupRetryAt?: string };
  error?: string;
  /** Stable machine-readable code for worker failures that callers must distinguish. */
  errorCode?: string;
  promptPath: string;
  reasoningPath?: string;
  logsDir: string;
  workerLogPath: string;
  workerPid?: number;
  workerNonce?: string;
  /** Written for releases through 0.4.19, which identify a worker by it. */
  workerStartedAt?: string;
  /** Where `workerPid` means something; ignored once another worker's PID or start time is recorded. */
  workerPidView?: OracleWorkerPidView;
  runtimeId: string;
  runtimeSessionName: string;
  runtimeProfileDir: string;
  seedGeneration?: string;
  config: OracleConfig;
  /** The job-owned pinned tab on the shared Chrome (the relay, or the managed browser). */
  relayTargetId?: string;
  /** Managed-browser mode: the browser instance the worker attached this job's tab to. */
  managedBrowser?: ManagedBrowserRecord;
  cleanupWarnings?: string[];
  lastCleanupAt?: string;
  cleanupPending?: boolean;
  cleanupAttemptCount?: number;
  cleanupRetryAt?: string;
  lifecycleEvents?: SharedOracleJobLifecycleEvent[];
}

export interface OracleSubmitInput {
  prompt: string;
  files: string[];
  selection: OracleResolvedSelection;
  followUpToJobId?: string;
  chatUrl?: string;
  requestSource: "command" | "tool";
}

export interface OracleRuntimeAllocation {
  runtimeId: string;
  runtimeSessionName: string;
  runtimeProfileDir: string;
  seedGeneration?: string;
}

function hasSessionFileAccessor(value: unknown): value is { getSessionFile: () => string | undefined } {
  return typeof value === "object" && value !== null && "getSessionFile" in value && typeof value.getSessionFile === "function";
}

export function getSessionFile(ctx: ExtensionContext): string | undefined {
  return hasSessionFileAccessor(ctx.sessionManager) ? ctx.sessionManager.getSessionFile() : undefined;
}

export function getJobDir(id: string): string {
  if (!isValidOracleJobId(id)) throw new Error(`Invalid oracle job id: ${id}`);
  return join(ORACLE_JOBS_DIR, `oracle-${id}`);
}

export function listOracleJobDirs(): string[] {
  return listTrustedOracleJobIds(ORACLE_JOBS_DIR).map(getJobDir);
}

export function readJob(jobDirOrId: string): OracleJob | undefined {
  let id: string;
  let jobDir: string;
  if (isValidOracleJobId(jobDirOrId)) {
    id = jobDirOrId;
    jobDir = getJobDir(id);
  } else {
    if (!isAbsolute(jobDirOrId) || resolve(dirname(jobDirOrId)) !== resolve(ORACLE_JOBS_DIR)) return undefined;
    const name = basename(jobDirOrId);
    if (!name.startsWith("oracle-")) return undefined;
    id = name.slice("oracle-".length);
    if (!isValidOracleJobId(id)) return undefined;
    jobDir = jobDirOrId;
  }
  if (!isTrustedOracleJobDir(jobDir)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8")) as OracleJob | null;
    return parsed?.id === id ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function listJobsForCwd(cwd: string): OracleJob[] {
  return listJobsForProject(getProjectId(cwd));
}

export function listJobsForProject(projectId: string): OracleJob[] {
  return listOracleJobDirs()
    .map((dir) => readJob(dir))
    .filter((job): job is OracleJob => Boolean(job && job.projectId === projectId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export class OracleJobProjectMismatchError extends Error {
  constructor(public readonly jobId: string, public readonly projectId: string) {
    super(`Oracle job ${jobId} belongs to project ${JSON.stringify(projectId)}. Pass projectId: ${JSON.stringify(projectId)} to oracle_read, or use /oracle-status ${jobId} --projectId ${JSON.stringify(projectId)}.`);
  }
}

/** Every project's jobs share one jobs root, so an id is found directly; only its owning projectId authorizes the read. */
export function readJobForProject(jobId: string, projectId: string): OracleJob {
  const job = readJob(jobId);
  if (job?.id !== jobId) throw new Error(`Oracle job not found in this project: ${jobId}`);
  if (job.projectId !== projectId) throw new OracleJobProjectMismatchError(jobId, job.projectId);
  return job;
}

async function writeJobUnlocked(job: OracleJob): Promise<void> {
  const jobDir = getJobDir(job.id);
  const jobPath = join(jobDir, "job.json");
  const tmpPath = `${jobPath}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  await chmod(jobDir, 0o700).catch(() => undefined);
  await writeFile(tmpPath, `${JSON.stringify(job, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600).catch(() => undefined);
  await rename(tmpPath, jobPath);
  await chmod(jobPath, 0o600).catch(() => undefined);
}

export async function writeJob(job: OracleJob): Promise<void> {
  await withJobLock(job.id, { processPid: process.pid, action: "writeJob" }, async () => {
    await writeJobUnlocked(job);
  });
}

export async function updateJob(id: string, mutate: (job: OracleJob) => OracleJob): Promise<OracleJob> {
  return withJobLock(id, { processPid: process.pid, action: "updateJob" }, async () => {
    const current = readJob(id);
    if (!current) throw new Error(`Oracle job not found: ${id}`);
    const next = mutate(current);
    await writeJobUnlocked(next);
    return next;
  });
}

export async function appendCleanupWarnings(jobId: string, warnings: string[], at = new Date().toISOString()): Promise<OracleJob | undefined> {
  if (warnings.length === 0) return readJob(jobId);
  try {
    return await updateJob(jobId, (job) => applyOracleJobCleanupWarnings(job, warnings, { at, source: "oracle:jobs" }));
  } catch {
    return readJob(jobId);
  }
}

export async function clearCleanupPending(jobId: string, at = new Date().toISOString()): Promise<OracleJob | undefined> {
  try {
    return await updateJob(jobId, (job) => clearOracleJobCleanupState(job, { at, source: "oracle:jobs" }));
  } catch {
    return readJob(jobId);
  }
}

function notificationClaimIsOwnedBy(job: Pick<OracleJob, "notifyClaimedAt" | "notifyClaimedBy">, claimedBy: string, now = Date.now()): boolean {
  if (job.notifyClaimedBy !== claimedBy) return false;
  const claimedAtMs = parseTimestamp(job.notifyClaimedAt);
  if (claimedAtMs === undefined) return false;
  return now - claimedAtMs < ORACLE_NOTIFICATION_CLAIM_TTL_MS;
}

function notificationClaimIsLive(job: Pick<OracleJob, "notifyClaimedAt" | "notifyClaimedBy">, now = Date.now()): boolean {
  if (!job.notifyClaimedBy) return false;
  const claimedAtMs = parseTimestamp(job.notifyClaimedAt);
  if (claimedAtMs === undefined) return false;
  return now - claimedAtMs < ORACLE_NOTIFICATION_CLAIM_TTL_MS;
}

function getWakeupRetentionGraceDeadline(job: Pick<OracleJob, "wakeupLastRequestedAt">, now = Date.now()): { retryAt: string; remainingMs: number } | undefined {
  const lastRequestedAtMs = parseTimestamp(job.wakeupLastRequestedAt);
  if (lastRequestedAtMs === undefined) return undefined;
  const retryAtMs = lastRequestedAtMs + ORACLE_WAKEUP_POST_SEND_RETENTION_MS;
  return {
    retryAt: new Date(retryAtMs).toISOString(),
    remainingMs: Math.max(0, retryAtMs - now),
  };
}

function wakeupRetentionGraceIsActive(job: Pick<OracleJob, "wakeupLastRequestedAt">, now = Date.now()): boolean {
  const lastRequestedAtMs = parseTimestamp(job.wakeupLastRequestedAt);
  if (lastRequestedAtMs === undefined) return false;
  return now - lastRequestedAtMs < ORACLE_WAKEUP_POST_SEND_RETENTION_MS;
}

export function getWakeupRetryDelayMs(attemptCount: number): number {
  return ORACLE_WAKEUP_RETRY_DELAYS_MS[Math.min(attemptCount, ORACLE_WAKEUP_RETRY_DELAYS_MS.length - 1)] ?? ORACLE_WAKEUP_RETRY_DELAYS_MS[ORACLE_WAKEUP_RETRY_DELAYS_MS.length - 1];
}

export function shouldRequestWakeup(job: Pick<OracleJob, "wakeupAttemptCount" | "wakeupLastRequestedAt" | "wakeupSettledAt">, now = Date.now()): boolean {
  if (job.wakeupSettledAt) return false;
  const attempts = job.wakeupAttemptCount ?? 0;
  if (attempts >= ORACLE_WAKEUP_MAX_ATTEMPTS) return false;
  const lastRequestedAtMs = parseTimestamp(job.wakeupLastRequestedAt);
  if (lastRequestedAtMs === undefined) return true;
  return now - lastRequestedAtMs >= getWakeupRetryDelayMs(attempts);
}

export function withJobPhase<T extends Pick<OracleJob, "phase" | "phaseAt" | "status">>(
  phase: OracleJobPhase,
  patch?: Omit<Partial<OracleJob>, "phase" | "phaseAt">,
  at = new Date().toISOString(),
): Partial<OracleJob> {
  return {
    ...(patch || {}),
    status: (patch?.status as OracleJobStatus | undefined) ?? getOracleJobStatusForPhase(phase),
    phase,
    phaseAt: at,
  };
}

function isTerminalOracleJobStatus(status: OracleJobStatus): boolean {
  return TERMINAL_ORACLE_JOB_STATUSES.includes(status);
}

/** When an active job last showed a sign of life: its worker's heartbeat or, before the first one, its submission. */
function getLastActivityMs(job: Pick<OracleJob, "heartbeatAt" | "submittedAt" | "createdAt">): number | undefined {
  return parseTimestamp(job.heartbeatAt) ?? parseTimestamp(job.submittedAt) ?? parseTimestamp(job.createdAt);
}

export function getStaleOracleJobReason(job: OracleJob, now = Date.now()): string | undefined {
  if (!isActiveOracleJob(job)) return undefined;

  const baselineMs = getLastActivityMs(job);
  if (!baselineMs) return "Oracle job has no valid timestamps";

  if (!job.workerPid) {
    if (now - baselineMs > ORACLE_MISSING_WORKER_GRACE_MS) {
      return "Oracle job is active but has no worker PID";
    }
    return undefined;
  }

  const workerState = readWorkerState(job);
  if (workerState === "dead") return `Oracle worker PID ${job.workerPid} is no longer running`;
  // Silence proves nothing about a worker that cannot be checked. Cancelling the job is what releases it.
  if (workerState === "unknown") return undefined;

  const cancelRequestedMs = parseTimestamp(job.cancelRequestedAt);
  if (cancelRequestedMs !== undefined && now - cancelRequestedMs > ORACLE_CANCEL_RETRY_MS) {
    return `Oracle worker PID ${job.workerPid} is still running after its cancellation was requested`;
  }

  if (now - baselineMs > ORACLE_STALE_HEARTBEAT_MS) {
    return `Oracle worker heartbeat is stale (${Math.round((now - baselineMs) / 1000)}s since last update)`;
  }

  return undefined;
}

/** Why a running worker's unfinished cleanup counts as abandoned, if it does. */
function getTerminalCleanupStaleReason(job: Pick<OracleJob, "cleanupPending" | "lastCleanupAt" | "heartbeatAt" | "completedAt" | "phaseAt" | "createdAt">, now = Date.now()): string | undefined {
  if (!job.cleanupPending) return undefined;

  const baselineMs =
    parseTimestamp(job.lastCleanupAt) ??
    parseTimestamp(job.heartbeatAt) ??
    parseTimestamp(job.completedAt) ??
    parseTimestamp(job.phaseAt) ??
    parseTimestamp(job.createdAt);
  if (baselineMs === undefined) return "Oracle terminal cleanup has no valid timestamps";

  if (now - baselineMs > ORACLE_STALE_HEARTBEAT_MS) {
    return `Oracle terminal cleanup is stale (${Math.round((now - baselineMs) / 1000)}s since last update)`;
  }

  return undefined;
}

export async function cleanupJobResources(
  job: Pick<OracleJob, "submittedAt" | "runtimeId" | "runtimeProfileDir" | "runtimeSessionName" | "conversationId" | "archivePath" | "archiveDeletedAfterUpload" | "config" | "relayTargetId" | "managedBrowser">,
): Promise<OracleCleanupReport> {
  const report: OracleCleanupReport = { attempted: [], warnings: [] };

  if (shouldRemoveJobArchive(job)) {
    report.attempted.push(job.submittedAt ? "archive" : "queuedArchive");
    await rm(job.archivePath, { force: true }).catch((error: Error) => {
      report.warnings.push(`Failed to remove unuploaded archive ${job.archivePath}: ${error.message}`);
    });
  }

  if (!job.submittedAt) {
    return report;
  }

  const runtimeReport = await cleanupRuntimeArtifacts({
    runtimeId: job.runtimeId,
    runtimeProfileDir: job.runtimeProfileDir,
    runtimeSessionName: job.runtimeSessionName,
    conversationId: job.conversationId,
    ...sharedBrowserCleanupFields(job),
  });

  return {
    attempted: [...report.attempted, ...runtimeReport.attempted],
    warnings: [...report.warnings, ...runtimeReport.warnings],
  };
}

function getCleanupRetentionMs(job: OracleJob): { complete: number; failed: number } {
  return {
    complete: job.config?.cleanup?.completeJobRetentionMs ?? ORACLE_COMPLETE_JOB_RETENTION_MS,
    failed: job.config?.cleanup?.failedJobRetentionMs ?? ORACLE_FAILED_JOB_RETENTION_MS,
  };
}

export function shouldPruneTerminalJob(job: OracleJob, now = Date.now()): boolean {
  if (!isTerminalOracleJobStatus(job.status)) return false;
  if (job.cleanupPending) return false;
  if (notificationClaimIsLive(job, now)) return false;
  if (wakeupRetentionGraceIsActive(job, now)) return false;
  const completedMs = parseTimestamp(job.completedAt) ?? parseTimestamp(job.createdAt);
  if (completedMs === undefined) return false;
  const ageMs = now - completedMs;

  const retention = getCleanupRetentionMs(job);

  if (job.status === "complete" || job.status === "cancelled") {
    return ageMs >= retention.complete;
  }

  if (job.status === "failed") {
    return ageMs >= retention.failed;
  }

  return false;
}

export async function removeTerminalOracleJob(job: OracleJob): Promise<{ removed: boolean; cleanupReport: OracleCleanupReport }> {
  if (!isTerminalOracleJob(job)) return { removed: false, cleanupReport: { attempted: [], warnings: [] } };

  return withJobLock(job.id, { processPid: process.pid, action: "removeTerminalOracleJob" }, async () => {
    const current = readJob(job.id);
    if (!current) return { removed: true, cleanupReport: { attempted: [], warnings: [] } };
    if (!isTerminalOracleJob(current)) return { removed: false, cleanupReport: { attempted: [], warnings: [] } };
    if (notificationClaimIsLive(current)) {
      return {
        removed: false,
        cleanupReport: {
          attempted: [],
          warnings: [`Refusing to remove terminal oracle job ${current.id} while a notification delivery is in flight.`],
        },
      };
    }
    const nowMs = Date.now();
    if (wakeupRetentionGraceIsActive(current, nowMs)) {
      const graceDeadline = getWakeupRetentionGraceDeadline(current, nowMs);
      const retryHint = graceDeadline
        ? ` Retry after ${graceDeadline.retryAt} (${Math.ceil(graceDeadline.remainingMs / 1000)}s remaining).`
        : "";
      return {
        removed: false,
        cleanupReport: {
          attempted: [],
          warnings: [`Refusing to remove terminal oracle job ${current.id} because its wake-up delivery is still within the post-send retention grace window.${retryHint}`],
        },
      };
    }
    const workerState = readWorkerState(current);
    if (workerState === "alive") {
      return {
        removed: false,
        cleanupReport: {
          attempted: [],
          warnings: [`Refusing to remove terminal oracle job ${current.id} while worker PID ${current.workerPid} is still live.`],
        },
      };
    }
    // Once its cleanup is recorded as finished, or has been silent for as long as a stale one, an unverifiable worker has no claim left.
    if (workerState === "unknown" && current.cleanupPending && !getTerminalCleanupStaleReason(current, nowMs)) {
      return {
        removed: false,
        cleanupReport: {
          attempted: [],
          warnings: [`Refusing to remove terminal oracle job ${current.id}: worker PID ${current.workerPid} cannot be checked from this session and was cleaning up less than ${ORACLE_STALE_HEARTBEAT_MS / 60_000} minutes ago.`],
        },
      };
    }

    const cleanupReport = await cleanupJobResources(current);
    if (cleanupReport.warnings.length > 0) {
      await writeJobUnlocked(applyOracleJobCleanupWarnings(current, cleanupReport.warnings, {
        at: new Date().toISOString(),
        source: "oracle:cleanup",
        message: "Terminal job cleanup completed with warnings during removal.",
      }));
      return { removed: false, cleanupReport };
    }
    await rm(getJobDir(current.id), {
      recursive: true,
      force: true,
      maxRetries: ORACLE_JOB_DIR_RM_MAX_RETRIES,
      retryDelay: ORACLE_JOB_DIR_RM_RETRY_DELAY_MS,
    });
    return { removed: true, cleanupReport };
  });
}

export async function pruneTerminalOracleJobs(now = Date.now()): Promise<string[]> {
  const removedJobIds: string[] = [];

  for (const jobDir of listOracleJobDirs()) {
    const job = readJob(jobDir);
    if (!job || !shouldPruneTerminalJob(job, now)) continue;
    const removed = await removeTerminalOracleJob(job);
    if (removed.removed) {
      removedJobIds.push(job.id);
    }
  }

  return removedJobIds;
}

function terminalCleanupIsDue(job: OracleJob, now: number): boolean {
  return isTerminalOracleJob(job) && (
    (job.cleanupPending && (!job.cleanupRetryAt || now >= Date.parse(job.cleanupRetryAt))) ||
    (!job.cleanupPending && Boolean(job.cleanupWarnings?.length) && job.cleanupAttemptCount === undefined)
  );
}

export async function reconcileStaleOracleJobs(): Promise<OracleJob[]> {
  const repaired: OracleJob[] = [];
  const now = Date.now();
  const recoveredAt = new Date(now).toISOString();
  const jobs = listOracleJobDirs().map(readJob).filter((job): job is OracleJob => Boolean(job));
  await primeProcessCommands(jobs.map((job) => job.workerPid));

  for (const job of jobs) {
    if (terminalCleanupIsDue(job, now)) {
      let cleanupTarget: OracleJob | undefined;
      let blockedWarning: string | undefined;

      await withJobLock(job.id, { processPid: process.pid, action: "reconcileTerminalCleanupJob" }, async () => {
        const current = readJob(job.id);
        if (!current || !terminalCleanupIsDue(current, now)) return;

        const workerState = readWorkerState(current);
        if (workerState === "unknown") return;
        if (workerState === "alive") {
          const staleCleanupReason = getTerminalCleanupStaleReason(current, now);
          if (!staleCleanupReason) return;
          const outcome = await stopWorkerProcess(current);
          if (outcome === "unknown") return;
          if (outcome === "running") {
            blockedWarning = `Oracle terminal cleanup is blocked because worker PID ${current.workerPid} could not be terminated safely after ${staleCleanupReason}.`;
            return;
          }
        }

        cleanupTarget = current;
      });

      if (blockedWarning) {
        const blocked = await appendCleanupWarnings(job.id, [blockedWarning], recoveredAt);
        if (blocked) repaired.push(blocked);
        continue;
      }
      if (!cleanupTarget) continue;

      const cleanupReport = await cleanupJobResources(cleanupTarget);
      if (cleanupReport.warnings.length > 0) {
        const withWarnings = await appendCleanupWarnings(job.id, cleanupReport.warnings, recoveredAt);
        if (withWarnings) repaired.push(withWarnings);
      } else {
        const recoveredJob = await clearCleanupPending(job.id, recoveredAt);
        if (recoveredJob) repaired.push(recoveredJob);
      }
      continue;
    }

    const staleReason = getStaleOracleJobReason(job, now);
    if (!staleReason) continue;

    let terminated = false;
    let transitioned = false;
    let repairedJob: OracleJob | undefined;

    await withJobLock(job.id, { processPid: process.pid, action: "reconcileStaleOracleJob" }, async () => {
      const current = readJob(job.id);
      if (!current) return;
      const currentStaleReason = getStaleOracleJobReason(current, now);
      if (!currentStaleReason) return;

      const cancelRequested = hasActiveCancelIntent(current);
      const outcome = await stopWorkerProcess(current);
      if (outcome === "unknown") return;
      terminated = outcome === "stopped";
      transitioned = true;
      const suffix = current.workerPid
        ? terminated
          ? ` Terminated stale worker PID ${current.workerPid}.`
          : ` Failed to terminate stale worker PID ${current.workerPid}.`
        : "";
      repairedJob = cancelRequested && terminated
        ? transitionOracleJobPhase(current, "cancelled", {
          at: recoveredAt,
          source: "oracle:reconcile",
          message: `Recovered requested cancellation: ${currentStaleReason}.${suffix}`.trim(),
          clearNotificationClaim: true,
          patch: {
            heartbeatAt: recoveredAt,
            cleanupPending: true,
            error: current.cancelReason ?? current.error ?? "Cancelled by user",
          },
        })
        : transitionOracleJobPhase(current, "failed", {
          at: recoveredAt,
          source: "oracle:reconcile",
          message: `Recovered stale job: ${currentStaleReason}.${suffix}`.trim(),
          clearNotificationClaim: true,
          patch: {
            heartbeatAt: recoveredAt,
            cleanupPending: terminated,
            error: current.error
              ? `${current.error}\nRecovered stale job: ${currentStaleReason}.${suffix}`.trim()
              : `Recovered stale job: ${currentStaleReason}.${suffix}`.trim(),
          },
        });
      await writeJobUnlocked(repairedJob);
    });

    if (!transitioned || !repairedJob || !isTerminalOracleJob(repairedJob)) continue;

    if (!terminated) {
      const cleanupWarnings = [
        `Oracle runtime cleanup is blocked because worker PID ${job.workerPid ?? "unknown"} could not be terminated safely.`,
      ];
      const blocked = await appendCleanupWarnings(repairedJob.id, cleanupWarnings, recoveredAt);
      repaired.push(blocked ?? repairedJob);
      continue;
    }

    const cleanupReport = await cleanupJobResources(repairedJob);
    if (cleanupReport.warnings.length > 0) {
      const withWarnings = await appendCleanupWarnings(repairedJob.id, cleanupReport.warnings, recoveredAt);
      repaired.push(withWarnings ?? repairedJob);
      continue;
    }

    const finalized = await clearCleanupPending(repairedJob.id, recoveredAt);
    repaired.push(finalized ?? repairedJob);
  }

  return repaired;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

export async function tryClaimNotification(jobId: string, claimedBy: string, now = new Date().toISOString()): Promise<OracleJob | undefined> {
  return withJobLock(jobId, { processPid: process.pid, action: "tryClaimNotification", claimedBy }, async () => {
    const current = readJob(jobId);
    if (!current) return undefined;
    if (!isTerminalOracleJobStatus(current.status)) return undefined;
    if (current.notifiedAt) return undefined;
    if (!hasPersistedOriginSession(current)) return undefined;
    const nowMs = parseTimestamp(now) ?? Date.now();
    if (shouldPruneTerminalJob(current, nowMs)) return undefined;
    if (!shouldRequestWakeup(current, nowMs)) return undefined;

    const claimedAtMs = parseTimestamp(current.notifyClaimedAt);
    const claimIsLive =
      current.notifyClaimedBy &&
      current.notifyClaimedBy !== claimedBy &&
      claimedAtMs !== undefined &&
      Date.now() - claimedAtMs < ORACLE_NOTIFICATION_CLAIM_TTL_MS;
    if (claimIsLive) return undefined;

    const next = claimOracleJobNotification(current, claimedBy, now);
    await writeJobUnlocked(next);
    return next;
  });
}

export async function recordNotificationTarget(
  jobId: string,
  claimedBy: string,
  options: { notificationSessionKey: string; notificationSessionFile?: string },
): Promise<OracleJob> {
  return withJobLock(jobId, { processPid: process.pid, action: "recordNotificationTarget", claimedBy }, async () => {
    const current = readJob(jobId);
    if (!current) throw new Error(`Oracle job not found: ${jobId}`);
    if (current.notifiedAt) return current;
    if (!notificationClaimIsOwnedBy(current, claimedBy)) {
      throw new Error(`Oracle notification claim is not owned by ${claimedBy}: ${jobId}`);
    }
    const next = recordOracleJobNotificationTarget(current, {
      at: new Date().toISOString(),
      source: "oracle:poller",
      notificationSessionKey: options.notificationSessionKey,
      notificationSessionFile: options.notificationSessionFile,
    });
    await writeJobUnlocked(next);
    return next;
  });
}

export async function markJobNotified(
  jobId: string,
  claimedBy: string,
  options?: { at?: string; notificationEntryId?: string; notificationSessionKey?: string; notificationSessionFile?: string },
): Promise<OracleJob> {
  const at = options?.at ?? new Date().toISOString();
  return withJobLock(jobId, { processPid: process.pid, action: "markJobNotified", claimedBy }, async () => {
    const current = readJob(jobId);
    if (!current) throw new Error(`Oracle job not found: ${jobId}`);
    if (current.notifiedAt) return current;
    if (!notificationClaimIsOwnedBy(current, claimedBy)) {
      throw new Error(`Oracle notification claim is not owned by ${claimedBy}: ${jobId}`);
    }
    const next = markOracleJobNotified(current, {
      at,
      source: "oracle:poller",
      notificationEntryId: options?.notificationEntryId,
      notificationSessionKey: options?.notificationSessionKey,
      notificationSessionFile: options?.notificationSessionFile,
    });
    await writeJobUnlocked(next);
    return next;
  });
}

export async function releaseNotificationClaim(jobId: string, claimedBy: string): Promise<OracleJob | undefined> {
  return withJobLock(jobId, { processPid: process.pid, action: "releaseNotificationClaim", claimedBy }, async () => {
    const current = readJob(jobId);
    if (!current) return undefined;
    if (current.notifyClaimedBy && current.notifyClaimedBy !== claimedBy) return current;
    const next = releaseOracleJobNotificationClaim(current);
    await writeJobUnlocked(next);
    return next;
  });
}

export async function noteWakeupRequested(jobId: string, at = new Date().toISOString()): Promise<OracleJob | undefined> {
  try {
    return await updateJob(jobId, (job) => noteOracleJobWakeupRequested(job, { at, source: "oracle:poller" }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("Oracle job not found:")) return undefined;
    throw error;
  }
}

export function getWakeupSessionKey(sessionFile: string | undefined, cwd: string | undefined): string | undefined {
  if (!sessionFile || !cwd) return undefined;
  const projectId = getProjectId(cwd);
  return `${projectId}::${getSessionId(sessionFile, projectId)}`;
}

export async function markWakeupSettled(
  jobId: string,
  options: {
    source: OracleWakeupSettlementSource;
    sessionFile?: string;
    cwd?: string;
    at?: string;
    allowBeforeFirstAttempt?: boolean;
  },
): Promise<OracleJob | undefined> {
  const at = options.at ?? new Date().toISOString();
  const sessionKey = getWakeupSessionKey(options.sessionFile, options.cwd);

  try {
    return await updateJob(jobId, (job) => markOracleJobWakeupSettled(job, {
      source: options.source,
      at,
      sessionFile: options.sessionFile,
      sessionKey,
      allowBeforeFirstAttempt: options.allowBeforeFirstAttempt,
    }));
  } catch {
    return readJob(jobId);
  }
}

/**
 * A worker that cannot be checked is never signalled: a running one reads the cancellation from its job record at its next
 * heartbeat and ends the job itself. Returns the job once it has, or still active if the worker reported recently but has not
 * answered. Returns undefined for a worker silent for as long as a stale one; the cancellation then releases its job.
 */
async function waitForWorkerToCancel(id: string): Promise<OracleJob | undefined> {
  const deadline = Date.now() + ORACLE_CANCEL_ANSWER_TIMEOUT_MS;
  for (;;) {
    const job = readJob(id);
    if (!job) throw new Error(`Oracle job not found: ${id}`);
    if (isTerminalOracleJob(job)) return job;
    if (Date.now() - (getLastActivityMs(job) ?? 0) > ORACLE_STALE_HEARTBEAT_MS) return undefined;
    if (Date.now() >= deadline) return job;
    await sleep(250);
  }
}

export async function cancelOracleJob(id: string, reason = "Cancelled by user"): Promise<OracleJob> {
  return withLock("admission", "global", { processPid: process.pid, action: "cancelOracleJob", jobId: id }, async () => {
    const current = readJob(id);
    if (!current) throw new Error(`Oracle job not found: ${id}`);
    if (!isOpenOracleJob(current)) return current;

    const now = new Date().toISOString();
    if (current.status === "queued") {
      const cancelled = await updateJob(id, (job) => transitionOracleJobPhase(job, "cancelled", {
        at: now,
        source: "oracle:cancel",
        message: `Job cancelled: ${reason}`,
        clearNotificationClaim: true,
        patch: {
          heartbeatAt: now,
          error: reason,
        },
      }));

      const cleanupReport = await cleanupJobResources(cancelled);
      if (cleanupReport.warnings.length === 0) return cancelled;

      return updateJob(id, (job) => applyOracleJobCleanupWarnings(job, cleanupReport.warnings, {
        at: now,
        source: "oracle:cancel",
        message: "Queued job cleanup completed with warnings after cancellation.",
      }));
    }

    let cancelTarget: OracleJob | undefined;
    await withJobLock(id, { processPid: process.pid, action: "markCancelRequested", jobId: id }, async () => {
      const latest = readJob(id);
      if (!latest || isTerminalOracleJob(latest) || latest.status === "queued") return;
      cancelTarget = latest;
      const next = markCancelRequested(latest, reason, now);
      if (next !== latest) {
        await writeJobUnlocked(next);
      }
    });

    const outcome = cancelTarget ? await stopWorkerProcess(cancelTarget) : "stopped";
    if (outcome === "unknown") {
      const answered = await waitForWorkerToCancel(id);
      if (answered) return answered;
    }
    const terminated = outcome !== "running";
    let transitioned = false;
    let cancelled: OracleJob | undefined;
    await withJobLock(id, { processPid: process.pid, action: "finalizeCancelOracleJob", jobId: id }, async () => {
      const latest = readJob(id);
      if (!latest) throw new Error(`Oracle job not found: ${id}`);
      if (isTerminalOracleJob(latest)) {
        cancelled = latest;
        return;
      }
      transitioned = true;
      cancelled = transitionOracleJobPhase(latest, terminated ? "cancelled" : "failed", {
        at: now,
        source: "oracle:cancel",
        message: terminated
          ? `Job cancelled: ${latest.cancelReason ?? reason}${outcome === "unknown" ? ` (worker PID ${latest.workerPid} could not be checked and had stopped reporting)` : ""}`
          : `Job cancellation failed because worker PID ${latest.workerPid ?? "unknown"} did not exit.`,
        clearNotificationClaim: true,
        patch: {
          heartbeatAt: now,
          cleanupPending: terminated,
          error: terminated ? latest.cancelReason ?? reason : `${latest.cancelReason ?? reason}; worker PID ${latest.workerPid ?? "unknown"} did not exit`,
        },
      });
      await writeJobUnlocked(cancelled);
    });
    if (!cancelled || !transitioned) return cancelled ?? readJob(id)!;

    if (!terminated) {
      const cleanupWarnings = [
        `Oracle runtime cleanup is blocked because worker PID ${cancelled.workerPid ?? cancelTarget?.workerPid ?? "unknown"} could not be terminated safely.`,
      ];
      return updateJob(id, (job) => applyOracleJobCleanupWarnings(job, cleanupWarnings, {
        at: now,
        source: "oracle:cancel",
        message: "Runtime cleanup remained blocked after cancellation.",
      }));
    }

    const cleanupReport = await cleanupJobResources(cancelled);
    if (cleanupReport.warnings.length === 0) {
      const finalized = await clearCleanupPending(id, now);
      return finalized ?? cancelled;
    }

    return updateJob(id, (job) => applyOracleJobCleanupWarnings(job, cleanupReport.warnings, {
      at: now,
      source: "oracle:cancel",
      message: "Runtime cleanup completed with warnings after cancellation.",
    }));
  });
}

const EXTENSION_SOURCE_PATH = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

export function readExtensionProvenance(sourcePath = EXTENSION_SOURCE_PATH): OracleExtensionProvenance {
  let packageName = "omp-oracle";
  let packageVersion = "unknown";
  try {
    const packageJson = JSON.parse(readFileSync(join(sourcePath, "package.json"), "utf8")) as { name?: string; version?: string };
    packageName = packageJson.name || packageName;
    packageVersion = packageJson.version || packageVersion;
  } catch {
    // Keep provenance present even when package metadata is unavailable in an
    // unusual loader; release proof rejects unknown versions.
  }

  // `gitHead` names the checkout a source-loaded extension runs from. An installed package has no
  // repository (npm records gitHead only in the registry manifest, not in the tarball), and the
  // project's own HEAD says nothing about the extension, so the field is omitted rather than borrowed.
  let gitHead: string | undefined;
  if (existsSync(join(sourcePath, ".git"))) {
    try {
      gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourcePath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      gitHead = undefined;
    }
  }

  return {
    schemaVersion: 1,
    packageName,
    packageVersion,
    sourcePath,
    gitHead,
  };
}

export async function createJob(
  id: string,
  input: OracleSubmitInput,
  cwd: string,
  originSessionFile: string | undefined,
  config: OracleConfig,
  runtime: OracleRuntimeAllocation,
  options?: { initialState?: "queued" | "submitted"; createdAt?: string },
): Promise<OracleJob> {
  const jobDir = getJobDir(id);
  const logsDir = join(jobDir, "logs");
  const workerLogPath = join(logsDir, "worker.log");
  const promptPath = join(jobDir, "prompt.md");
  const archivePath = join(jobDir, `context-${id}.${resolveOracleProviderArchivePlan(input.selection.provider).archiveExtension}`);
  const responsePath = join(jobDir, "response.md");
  const reasoningPath = join(jobDir, "reasoning.md");
  const artifactsManifestPath = join(jobDir, "artifacts.json");
  const projectId = getProjectId(cwd);
  const sessionFile = requirePersistedSessionFile(originSessionFile, "create oracle jobs");
  const sessionId = getSessionId(sessionFile, projectId);
  const conversationId = parseConversationId(input.chatUrl);

  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  await chmod(jobDir, 0o700).catch(() => undefined);
  await mkdir(join(jobDir, "artifacts"), { recursive: true, mode: 0o700 });
  await chmod(join(jobDir, "artifacts"), 0o700).catch(() => undefined);
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await chmod(logsDir, 0o700).catch(() => undefined);
  await writeFile(promptPath, input.prompt, { encoding: "utf8", mode: 0o600 });
  await chmod(promptPath, 0o600).catch(() => undefined);

  const createdAt = options?.createdAt ?? new Date().toISOString();
  const initialState = options?.initialState ?? "submitted";
  const job = markOracleJobCreated({
    id,
    status: initialState,
    phase: initialState,
    phaseAt: createdAt,
    createdAt,
    queuedAt: initialState === "queued" ? createdAt : undefined,
    submittedAt: initialState === "submitted" ? createdAt : undefined,
    cwd,
    projectId,
    sessionId,
    originSessionFile: sessionFile,
    requestSource: input.requestSource,
    selection: input.selection,
    extensionProvenance: readExtensionProvenance(),
    followUpToJobId: input.followUpToJobId,
    chatUrl: input.chatUrl,
    conversationId,
    responseFormat: "text/plain",
    artifactPaths: [],
    archivePath,
    archiveDeletedAfterUpload: false,
    promptPath,
    responsePath,
    reasoningPath,
    artifactsManifestPath,
    logsDir,
    workerLogPath,
    runtimeId: runtime.runtimeId,
    runtimeSessionName: runtime.runtimeSessionName,
    runtimeProfileDir: runtime.runtimeProfileDir,
    seedGeneration: runtime.seedGeneration,
    config,
  } satisfies OracleJob, {
    at: createdAt,
    source: "oracle:create",
    message: initialState === "queued" ? "Job created and queued for later admission." : "Job created and admitted for worker launch.",
  });

  await writeJob(job);
  return job;
}

export function resolveArchiveInputs(cwd: string, files: string[]): { absolute: string; relative: string }[] {
  if (files.length === 0) {
    throw new Error("oracle_submit requires at least one file or directory to archive");
  }

  const realCwd = realpathSync(cwd);
  return files.map((file) => {
    if (!file.trim()) {
      throw new Error("Archive input must be a non-empty project-relative path");
    }
    if (file.trim() === "." && file !== ".") {
      throw new Error("Archive input must use '.' exactly for a whole-repo archive");
    }
    if (file === "." && isHomeDirectoryOrAbove(realCwd)) {
      throw new Error(`Archive input '.' would archive ${realCwd}, the home directory or a directory above it. Start the session in the project directory, or name the files and directories to include.`);
    }
    const absolute = resolve(cwd, file);
    const relativeFromCwd = relativePath(cwd, absolute);
    if (relativeFromCwd === "" && file !== ".") {
      throw new Error("Archive input must use '.' exactly for a whole-repo archive");
    }
    if (relativeFromCwd && (relativeFromCwd === ".." || relativeFromCwd.startsWith(`..${sep}`) || isAbsolute(relativeFromCwd))) {
      throw new Error(`Archive input must be inside the project cwd: ${file}`);
    }
    const relative = relativeFromCwd === "" ? "." : relativeFromCwd.split(sep).join("/");
    if (!existsSync(absolute)) {
      throw new Error(`Archive input does not exist: ${file} (resolved against project root ${resolve(cwd)})`);
    }
    if (!isPathInsideDirectory(realCwd, realpathSync(absolute))) {
      throw new Error(`Archive input must resolve inside the project cwd without symlink escapes: ${file}`);
    }
    return { absolute, relative };
  });
}

export async function spawnWorker(
  workerPath: string,
  jobId: string,
): Promise<{ pid: number | undefined; nonce: string }> {
  const nonce = randomUUID();
  return { pid: await spawnDetachedNodeProcess(workerPath, [jobId, nonce]), nonce };
}
