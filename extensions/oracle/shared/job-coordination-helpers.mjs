// Purpose: Provide shared oracle job coordination helpers for admission control, lease metadata, and queued promotion orchestration.
// Responsibilities: Normalize queue ordering, derive lease metadata, detect durable handoff/admission blockers, and run a single queued-promotion pass.
// Scope: Shared worker identity and coordination; filesystem mutations remain in injected callbacks.
// Usage: Imported by lib/queue.ts, lib/runtime.ts, lib/jobs.ts, and worker/run-job.mjs to keep concurrency semantics aligned.
// Invariants/Assumptions: Queued jobs have durable ids/archive paths, and callers provide side-effect callbacks that preserve atomic job updates.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { spawnDetachedNodeProcess, terminateTrackedProcess, trackedProcessState } from "./process-helpers.mjs";

/** @typedef {import("./job-coordination-helpers.d.mts").OracleAdmissionBlockingJobLike} OracleAdmissionBlockingJobLike */
/** @typedef {import("./job-coordination-helpers.d.mts").OracleConversationLeaseMetadataLike} OracleConversationLeaseMetadataLike */
/** @typedef {import("./job-coordination-helpers.d.mts").OracleRuntimeLeaseMetadataLike} OracleRuntimeLeaseMetadataLike */
/** @typedef {import("./job-coordination-helpers.d.mts").OracleSpawnedWorker} OracleSpawnedWorker */
/** @typedef {import("./job-coordination-helpers.d.mts").OracleWorkerIdentity} OracleWorkerIdentity */

/**
 * @param {{ status?: string } | undefined} job
 * @returns {boolean}
 */
export function isQueuedOracleJob(job) {
  return job?.status === "queued";
}

/**
 * @param {{ archivePath?: unknown; archiveDeletedAfterUpload?: unknown }} job
 * @returns {boolean}
 */
export function shouldRemoveJobArchive(job) {
  return typeof job.archivePath === "string" && job.archivePath.length > 0 && job.archiveDeletedAfterUpload !== true;
}

/**
 * @param {{ createdAt: string; queuedAt?: string; id: string }} left
 * @param {{ createdAt: string; queuedAt?: string; id: string }} right
 * @returns {number}
 */
export function compareQueuedOracleJobs(left, right) {
  const leftKey = left.queuedAt ?? left.createdAt;
  const rightKey = right.queuedAt ?? right.createdAt;
  return leftKey.localeCompare(rightKey) || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

/**
 * @param {{ status?: string; workerPid?: number } | undefined} job
 * @returns {boolean}
 */
export function hasDurableWorkerHandoff(job) {
  return Boolean(job?.workerPid && job.status !== "queued");
}

/** @param {string} workerPath @param {string} jobId @returns {Promise<OracleSpawnedWorker>} */
export async function spawnOracleWorker(workerPath, jobId) {
  const nonce = randomUUID();
  return { ...await spawnDetachedNodeProcess(workerPath, [jobId, nonce]), nonce };
}

/**
 * Older recollectors spread the record before replacing these three owner fields.
 * Match the session name too: PID and a second-resolution legacy token can collide.
 * @param {OracleWorkerIdentity & { runtimeSessionName?: string }} job
 */
export function boundWorkerIdentity(job) {
  const identity = job.workerIdentity;
  if (job.workerPid !== undefined && identity?.pid === job.workerPid &&
    identity.legacyStartedAt === job.workerStartedAt &&
    identity.runtimeSessionName === job.runtimeSessionName) return identity;
}

/**
 * A worker can publish its identity before the launcher observes it. Retain that identity
 * when the launcher could not read the process table, and never overwrite another owner.
 * @template {OracleWorkerIdentity & { runtimeSessionName: string }} TJob
 * @param {TJob} job
 * @param {OracleSpawnedWorker} worker
 * @returns {TJob & OracleWorkerIdentity}
 */
export function mergeWorkerHandoff(job, worker) {
  const existing = boundWorkerIdentity(job);
  if ((job.workerPid !== undefined && job.workerPid !== worker.pid) ||
    (existing?.nonce && worker.nonce && existing.nonce !== worker.nonce)) {
    throw new Error("Another worker already owns the oracle job");
  }
  const legacyStartedAt = (job.workerPid === worker.pid ? job.workerStartedAt : undefined) ?? worker.legacyStartedAt;
  return {
    ...job,
    workerPid: worker.pid,
    workerStartedAt: legacyStartedAt,
    workerIdentity: {
      pid: worker.pid,
      legacyStartedAt,
      runtimeSessionName: job.runtimeSessionName,
      startedAt: existing?.startedAt ?? worker.startedAt,
      nonce: existing?.nonce ?? worker.nonce,
    },
  };
}

/**
 * Don't confuse a pre-launch record with an older worker that advanced without its PID.
 * New workers cannot touch runtime resources until they have recorded their ownership.
 * @param {OracleAdmissionBlockingJobLike} job
 */
function workerMayHaveStarted(job) {
  return Boolean(job.workerStartedAt ||
    (Array.isArray(job.lifecycleEvents) && job.lifecycleEvents.some((event) => event?.source === "oracle:worker")));
}

/**
 * @param {OracleAdmissionBlockingJobLike} job
 * @param {typeof trackedProcessState} [readState]
 * @returns {ReturnType<typeof trackedProcessState>}
 */
export function jobWorkerState(job, readState = trackedProcessState) {
  if (job.workerPid === undefined) return workerMayHaveStarted(job) ? "unknown" : "dead";
  return readState(job.workerPid, boundWorkerIdentity(job)?.startedAt);
}

/** @param {OracleAdmissionBlockingJobLike} job @returns {Promise<boolean>} */
export async function terminateJobWorker(job) {
  if (job.workerPid === undefined) return !workerMayHaveStarted(job);
  return terminateTrackedProcess(job.workerPid, boundWorkerIdentity(job)?.startedAt);
}

/**
 * @param {OracleAdmissionBlockingJobLike | undefined} job
 * @param {typeof trackedProcessState} [readState]
 * @returns {boolean}
 */
export function hasAdmissionBlockingWorker(job, readState = trackedProcessState) {
  return job !== undefined && jobWorkerState(job, readState) !== "dead";
}

/**
 * @param {OracleAdmissionBlockingJobLike | undefined} job
 * @param {typeof trackedProcessState} [readState]
 * @returns {boolean}
 */
export function jobBlocksAdmission(job, readState = trackedProcessState) {
  return ["preparing", "submitted", "waiting"].includes(String(job?.status || "")) ||
    job?.cleanupPending === true ||
    hasAdmissionBlockingWorker(job, readState);
}

/**
 * @param {{ id: string; runtimeId: string; runtimeSessionName: string; runtimeProfileDir: string; projectId: string; sessionId: string }} job
 * @param {string} createdAt
 * @returns {OracleRuntimeLeaseMetadataLike}
 */
export function buildRuntimeLeaseMetadata(job, createdAt) {
  return {
    jobId: job.id,
    runtimeId: job.runtimeId,
    runtimeSessionName: job.runtimeSessionName,
    runtimeProfileDir: job.runtimeProfileDir,
    projectId: job.projectId,
    sessionId: job.sessionId,
    createdAt,
  };
}

/**
 * @param {{ id: string; conversationId?: string; projectId: string; sessionId: string }} job
 * @param {string} createdAt
 * @returns {OracleConversationLeaseMetadataLike | undefined}
 */
export function buildConversationLeaseMetadata(job, createdAt) {
  if (!job.conversationId) return undefined;
  return {
    jobId: job.id,
    conversationId: job.conversationId,
    projectId: job.projectId,
    sessionId: job.sessionId,
    createdAt,
  };
}

/**
 * @template {{ id: string; archivePath: string }} TJob
 * @template TWorker
 * @param {import("./job-coordination-helpers.d.mts").OracleQueuedPromotionOptions<TJob, TWorker>} options
 * @returns {Promise<{ promotedJobIds: string[] }>}
 */
export async function runQueuedJobPromotionPass(options) {
  const promotedJobIds = [];
  const isQueuedJob = options.isQueuedJob ?? isQueuedOracleJob;
  const durableHandoff = options.hasDurableWorkerHandoff ?? hasDurableWorkerHandoff;

  for (const queuedJob of options.listQueuedJobs()) {
    const promotedAt = new Date().toISOString();
    let runtimeLeaseAcquired = false;
    let conversationLeaseAcquired = false;
    /** @type {TWorker | undefined} */
    let spawnedWorker;

    try {
      const current = options.refreshJob(queuedJob.id);
      if (!isQueuedJob(current)) continue;
      if (!existsSync(current.archivePath)) {
        await options.failQueuedPromotion(current, `Queued oracle archive is missing: ${current.archivePath}`, promotedAt);
        continue;
      }

      const runtimeAttempt = await options.acquireRuntimeLease(current, promotedAt);
      if (!runtimeAttempt) break;
      runtimeLeaseAcquired = true;

      const conversationAttempt = await options.acquireConversationLease(current, promotedAt);
      if (!conversationAttempt) {
        await options.releaseRuntimeLease(current).catch(() => undefined);
        runtimeLeaseAcquired = false;
        continue;
      }
      conversationLeaseAcquired = true;

      await options.markSubmitted(current, promotedAt);
      spawnedWorker = await options.spawnWorker(current);
      await options.persistWorker(current, spawnedWorker);
      promotedJobIds.push(current.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = options.readLatestJob(queuedJob.id);
      if (spawnedWorker && durableHandoff(latest)) {
        promotedJobIds.push(queuedJob.id);
        await options.onDurableHandoff?.(queuedJob, latest);
        continue;
      }
      if (spawnedWorker && !await options.terminateSpawnedWorker(spawnedWorker)) break;
      if (latest && !options.isTerminalJob(latest)) {
        await options.failQueuedPromotion(latest, message, promotedAt);
      }
      const failureOutcome = await options.cleanupAfterFailure({
        job: queuedJob,
        latest,
        error,
        at: promotedAt,
        spawnedWorker,
        runtimeLeaseAcquired,
        conversationLeaseAcquired,
      });
      if (failureOutcome === "break") break;
    }
  }

  return { promotedJobIds };
}
