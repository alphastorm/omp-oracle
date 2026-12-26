import type { OracleWorkerProcess } from "./process-helpers.mjs";

export interface OracleAdmissionBlockingJobLike extends OracleWorkerProcess {
  status?: string;
  cleanupPending?: boolean;
}

export interface OracleRuntimeLeaseMetadataLike {
  jobId: string;
  runtimeId: string;
  runtimeSessionName: string;
  runtimeProfileDir: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
}

export interface OracleConversationLeaseMetadataLike {
  jobId: string;
  conversationId: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
}

export interface OracleQueuedPromotionFailureContext<TJob> {
  job: TJob;
  latest?: TJob;
  error: unknown;
  at: string;
  runtimeLeaseAcquired: boolean;
  conversationLeaseAcquired: boolean;
}

export interface OracleQueuedPromotionOptions<TJob extends { id: string; archivePath: string }> {
  listQueuedJobs: () => TJob[];
  refreshJob: (jobId: string) => TJob | undefined;
  readLatestJob: (jobId: string) => TJob | undefined;
  isQueuedJob?: (job: TJob | undefined) => boolean;
  acquireRuntimeLease: (job: TJob, at: string) => Promise<boolean>;
  acquireConversationLease: (job: TJob, at: string) => Promise<boolean>;
  releaseRuntimeLease: (job: TJob) => Promise<void>;
  markSubmitted: (job: TJob, at: string) => Promise<void>;
  /** Resolves once the worker process has started; rejects only when none did. */
  spawnWorker: (job: TJob) => Promise<void>;
  isTerminalJob: (job: TJob) => boolean;
  failQueuedPromotion: (job: TJob, message: string, at: string) => Promise<void>;
  /** Runs only for a job whose worker never started. */
  cleanupAfterFailure: (context: OracleQueuedPromotionFailureContext<TJob>) => Promise<void>;
}

export declare function isQueuedOracleJob(job: { status?: string } | undefined): boolean;
export declare function shouldRemoveJobArchive(job: { archivePath?: unknown; archiveDeletedAfterUpload?: unknown }): boolean;
export declare function compareQueuedOracleJobs(
  left: { createdAt: string; queuedAt?: string; id: string },
  right: { createdAt: string; queuedAt?: string; id: string },
): number;
export declare function jobBlocksAdmission(job: OracleAdmissionBlockingJobLike | undefined): boolean;
export declare function buildRuntimeLeaseMetadata(
  job: { id: string; runtimeId: string; runtimeSessionName: string; runtimeProfileDir: string; projectId: string; sessionId: string },
  createdAt: string,
): OracleRuntimeLeaseMetadataLike;
export declare function buildConversationLeaseMetadata(
  job: { id: string; conversationId?: string; projectId: string; sessionId: string },
  createdAt: string,
): OracleConversationLeaseMetadataLike | undefined;
export declare function runQueuedJobPromotionPass<TJob extends { id: string; archivePath: string }>(
  options: OracleQueuedPromotionOptions<TJob>,
): Promise<{ promotedJobIds: string[] }>;
