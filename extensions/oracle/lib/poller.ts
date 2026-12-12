// Purpose: Poll oracle jobs in the background, reconcile stale state, and deliver best-effort wake-up reminders to eligible sessions.
// Responsibilities: Track live wake-up targets, promote queued jobs, scan terminal jobs for delivery, re-check oracle readiness, and keep session status text current.
// Scope: Poller/orchestration only; durable lifecycle mutations live in jobs.ts and shared observability formatting lives in extensions/oracle/shared.
// Usage: Imported by the oracle extension entrypoint to start or stop per-session oracle polling.
// Invariants/Assumptions: Poller scans are serialized per session key, wake-up delivery is best-effort, and terminal-job notifications always re-read durable job state before send.
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildOracleStatusText, buildOracleWakeupBatchNotificationContent, buildOracleWakeupNotificationContent, type OracleReadinessStatus } from "../shared/job-observability-helpers.mjs";
import { isProcessAlive, primeProcessStartedAt, readLegacyProcessStartedAt, readProcessStartedAt, trackedProcessState } from "../shared/process-helpers.mjs";
import { parseTimestamp } from "../shared/time-helpers.mjs";
import { isLockTimeoutError, listLeaseMetadata, releaseLease, withGlobalReconcileLock, writeLeaseMetadata } from "./locks.js";
import {
  getJobDir,
  getSessionFile,
  getStaleOracleJobReason,
  hasPersistedOriginSession,
  isActiveOracleJob,
  listOracleJobDirs,
  markJobNotified,
  noteWakeupRequested,
  readJob,
  recordNotificationTarget,
  reconcileStaleOracleJobs,
  releaseNotificationClaim,
  shouldPruneTerminalJob,
  shouldRequestWakeup,
  tryClaimNotification,
} from "./jobs.js";
import { promoteQueuedJobs } from "./queue.js";
import { getProjectId, getSessionId } from "./runtime.js";

interface OraclePollerContextSnapshot {
  cwd: string;
  sessionFile: string | undefined;
  hasUI: boolean;
  ui: ExtensionContext["ui"];
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
}

interface OracleActivePoller {
  active: boolean;
  sessionKey: string;
  timer?: NodeJS.Timeout;
}

interface OraclePollerLifecycle {
  isActive?: () => boolean;
}

const activePollers = new Map<string, OracleActivePoller>();
const readinessBySession = new Map<string, OracleReadinessCheckResult>();
const scansInFlight = new Set<string>();
const readinessChecksInFlight = new Set<string>();
const POLLER_LOCK_TIMEOUT_MS = 50;
const WAKEUP_TARGET_LEASE_KIND = "wakeup-target";
const WAKEUP_TARGET_STALE_MS = 2 * 60 * 1000;
const ORACLE_WAKEUP_REMINDER_CUSTOM_TYPE = "oracle-job-wakeup";

interface OracleWakeupTargetLeaseMetadata {
  leaseKey: string;
  projectId: string;
  sessionId: string;
  processPid: number;
  processStartedAt?: string;
  processIdentity?: { pid: number; legacyStartedAt?: string; startedAt?: string };
  updatedAt: string;
}


type OraclePollerJob = NonNullable<ReturnType<typeof readJob>>;

export interface OraclePollerHooks {
  collectLiveWakeupTargets?: (now?: number) => Promise<Set<string>>;
  beforeNotificationClaim?: (jobId: string) => Promise<void> | void;
  afterNotificationClaim?: (job: OraclePollerJob) => Promise<void> | void;
  beforeNotificationPersist?: (job: OraclePollerJob) => Promise<void> | void;
  afterNotificationPersisted?: (job: OraclePollerJob) => Promise<void> | void;
  beforeMarkJobNotified?: (job: OraclePollerJob) => Promise<void> | void;
  afterWakeupCommitted?: (job: OraclePollerJob) => Promise<void> | void;
}

export interface OracleReadinessCheckResult {
  readiness: OracleReadinessStatus;
  message?: string;
}

export interface OraclePollerOptions {
  hooks?: OraclePollerHooks;
  /** Runs on every poll so the footer follows the browser, auth, and dependency state without a new session. */
  checkReadiness?: () => Promise<OracleReadinessCheckResult>;
}

export function getPollerSessionKey(sessionFile: string | undefined, cwd: string): string {
  const projectId = getProjectId(cwd);
  const sessionId = getSessionId(sessionFile, projectId);
  return `${projectId}::${sessionId}`;
}

function jobMatchesContext(job: { projectId: string; sessionId: string }, sessionFile: string | undefined, cwd: string, projectId = getProjectId(cwd)): boolean {
  const sessionId = getSessionId(sessionFile, projectId);
  return job.projectId === projectId && job.sessionId === sessionId;
}

function getWakeupTargetLeaseKey(sessionKey: string, processPid = process.pid, processStartedAt = readLegacyProcessStartedAt(process.pid) || "unknown"): string {
  return `${sessionKey}::${processPid}::${processStartedAt}`;
}

/** Releases wake-up targets that are malformed, stale, or whose process is gone, without reading the process table. */
async function releaseDeadWakeupTargetLeases(now = Date.now()): Promise<OracleWakeupTargetLeaseMetadata[]> {
  const remaining: OracleWakeupTargetLeaseMetadata[] = [];
  for (const lease of listLeaseMetadata<OracleWakeupTargetLeaseMetadata>(WAKEUP_TARGET_LEASE_KIND)) {
    const leaseKey = lease?.leaseKey;
    const updatedAtMs = parseTimestamp(lease?.updatedAt);
    const stale = updatedAtMs !== undefined && now - updatedAtMs > WAKEUP_TARGET_STALE_MS;
    const missingIdentity = !lease?.projectId || !lease?.sessionId || !lease?.processPid || !leaseKey;
    if (missingIdentity || stale || !isProcessAlive(lease.processPid)) {
      if (leaseKey) await releaseLease(WAKEUP_TARGET_LEASE_KIND, leaseKey).catch(() => undefined);
      continue;
    }
    remaining.push(lease);
  }
  return remaining;
}

async function collectLiveWakeupTargetLeases(now = Date.now()): Promise<Array<OracleWakeupTargetLeaseMetadata & { sessionKey: string }>> {
  const leases = await releaseDeadWakeupTargetLeases(now);
  await primeProcessStartedAt(leases.map((lease) => lease.processPid));
  const liveTargets: Array<OracleWakeupTargetLeaseMetadata & { sessionKey: string }> = [];
  for (const lease of leases) {
    // An inconclusive probe does not displace a live session's lease before its TTL.
    const identity = lease.processIdentity;
    const startedAt = identity?.pid === lease.processPid && identity.legacyStartedAt === lease.processStartedAt ? identity.startedAt : undefined;
    if (trackedProcessState(lease.processPid, startedAt) === "dead") {
      await releaseLease(WAKEUP_TARGET_LEASE_KIND, lease.leaseKey).catch(() => undefined);
      continue;
    }
    liveTargets.push({ ...lease, sessionKey: `${lease.projectId}::${lease.sessionId}` });
  }
  return liveTargets;
}

async function collectLiveWakeupTargets(now = Date.now()): Promise<Set<string>> {
  return new Set((await collectLiveWakeupTargetLeases(now)).map((lease) => lease.sessionKey));
}

function jobHasLiveWakeupTarget(job: { projectId: string; sessionId: string }, liveWakeupTargets: Set<string>): boolean {
  return liveWakeupTargets.has(`${job.projectId}::${job.sessionId}`);
}

function jobCanNotifyContext(
  job: { projectId: string; sessionId: string; originSessionFile?: string },
  sessionFile: string | undefined,
  cwd: string,
  liveWakeupTargets: Set<string>,
  projectId = getProjectId(cwd),
): boolean {
  if (!hasPersistedOriginSession(job)) return false;
  if (jobMatchesContext(job, sessionFile, cwd, projectId)) return true;
  return job.projectId === projectId && !jobHasLiveWakeupTarget(job, liveWakeupTargets);
}

function snapshotPollerContext(ctx: ExtensionContext): OraclePollerContextSnapshot {
  const isIdle = ctx.isIdle;
  const hasPendingMessages = ctx.hasPendingMessages;
  return {
    cwd: ctx.cwd,
    sessionFile: getSessionFile(ctx),
    hasUI: ctx.hasUI,
    ui: ctx.ui,
    isIdle: typeof isIdle === "function" ? () => isIdle.call(ctx) : undefined,
    hasPendingMessages: typeof hasPendingMessages === "function" ? () => hasPendingMessages.call(ctx) : undefined,
  };
}

function canDeliverWakeup(snapshot: OraclePollerContextSnapshot, lifecycle: OraclePollerLifecycle): boolean {
  if (lifecycle.isActive?.() === false) return false;
  try {
    if (!(snapshot.isIdle?.() ?? true)) return false;
    if (lifecycle.isActive?.() === false) return false;
    return !(snapshot.hasPendingMessages?.() ?? false) && lifecycle.isActive?.() !== false;
  } catch {
    return false;
  }
}

function listSessionJobs(snapshot: OraclePollerContextSnapshot): OraclePollerJob[] {
  return listOracleJobDirs()
    .map((jobDir) => readJob(jobDir))
    .filter((job): job is OraclePollerJob => Boolean(job && jobMatchesContext(job, snapshot.sessionFile, snapshot.cwd)));
}

function countSessionJobs(jobs: OraclePollerJob[]): { active: number; queued: number } {
  return jobs.reduce(
    (counts, job) => {
      if (job.status === "queued") counts.queued += 1;
      else if (isActiveOracleJob(job) && !getStaleOracleJobReason(job)) counts.active += 1;
      return counts;
    },
    { active: 0, queued: 0 },
  );
}

/** Primes this session's running workers and returns its jobs as they stand afterwards; with no running job one scan serves both. */
async function primeStatusPids(snapshot: OraclePollerContextSnapshot): Promise<OraclePollerJob[] | undefined> {
  if (!snapshot.hasUI || !snapshot.sessionFile) return undefined;
  const jobs = listSessionJobs(snapshot);
  const workerPids = jobs.filter((job) => isActiveOracleJob(job)).map((job) => job.workerPid);
  if (workerPids.length === 0) return jobs;
  await primeProcessStartedAt(workerPids);
  // A worker can finish while the process table is read; count what it wrote.
  return listSessionJobs(snapshot);
}

function refreshOracleStatusSnapshot(snapshot: OraclePollerContextSnapshot, sessionJobs?: OraclePollerJob[]): void {
  if (!snapshot.hasUI) return;
  if (!snapshot.sessionFile) {
    snapshot.ui.setStatus("oracle", snapshot.ui.theme.fg("error", "oracle: unavailable"));
    return;
  }
  const counts = countSessionJobs(sessionJobs ?? listSessionJobs(snapshot));
  const readiness = readinessBySession.get(getPollerSessionKey(snapshot.sessionFile, snapshot.cwd))?.readiness ?? "loaded";
  const statusText = buildOracleStatusText(counts, readiness);
  if (counts.active > 0) {
    snapshot.ui.setStatus("oracle", snapshot.ui.theme.fg("success", statusText));
  } else if (readiness === "auth_needed" || readiness === "browser_unavailable" || readiness === "config_error") {
    snapshot.ui.setStatus("oracle", snapshot.ui.theme.fg("error", statusText));
  } else {
    snapshot.ui.setStatus("oracle", statusText);
  }
}

export function refreshOracleStatus(ctx: ExtensionContext): void {
  refreshOracleStatusSnapshot(snapshotPollerContext(ctx));
}

export function setOracleReadiness(ctx: ExtensionContext, readiness: OracleReadinessStatus): void {
  const snapshot = snapshotPollerContext(ctx);
  if (snapshot.sessionFile) readinessBySession.set(getPollerSessionKey(snapshot.sessionFile, snapshot.cwd), { readiness });
  refreshOracleStatusSnapshot(snapshot);
}

function applyReadinessCheck(snapshot: OraclePollerContextSnapshot, sessionKey: string, result: OracleReadinessCheckResult, sessionJobs?: OraclePollerJob[]): void {
  const previous = readinessBySession.get(sessionKey);
  readinessBySession.set(sessionKey, result);
  // The footer names the state; warn once per distinct cause so a lasting outage is not repeated every poll.
  // Auth-needed stays quiet: its label already names the fix (/oracle-auth).
  const warn = result.readiness === "browser_unavailable" || result.readiness === "config_error";
  if (warn && snapshot.hasUI && result.message && (previous?.readiness !== result.readiness || previous.message !== result.message)) {
    snapshot.ui.notify(result.message, "warning");
  }
  refreshOracleStatusSnapshot(snapshot, sessionJobs);
}

function requestWakeupTurn(pi: ExtensionAPI, jobs: OraclePollerJob[]): void {
  const entries = jobs.map((job) => ({ job, options: {
    responsePath: job.responsePath,
    responseAvailable: Boolean(job.responsePath && existsSync(job.responsePath)),
    artifactsPath: `${getJobDir(job.id)}/artifacts`,
  } }));
  pi.sendMessage(
    {
      customType: ORACLE_WAKEUP_REMINDER_CUSTOM_TYPE,
      display: false,
      content: entries.length === 1 ? buildOracleWakeupNotificationContent(entries[0].job, entries[0].options) : buildOracleWakeupBatchNotificationContent(entries),
      details: jobs.length === 1 ? { jobId: jobs[0].id, status: jobs[0].status } : { jobs: jobs.map((job) => ({ jobId: job.id, status: job.status })) },
    },
    { triggerTurn: true, deliverAs: "followUp" },
  );
}

async function releaseWakeupLeaseIfInactive(leaseKey: string, lifecycle: OraclePollerLifecycle): Promise<boolean> {
  if (lifecycle.isActive?.() === false) {
    await releaseLease(WAKEUP_TARGET_LEASE_KIND, leaseKey).catch(() => undefined);
    return true;
  }
  return false;
}

async function scan(
  pi: ExtensionAPI,
  snapshot: OraclePollerContextSnapshot,
  workerPath: string,
  hooks: OraclePollerHooks = {},
  lifecycle: OraclePollerLifecycle = {},
): Promise<void> {
  if (lifecycle.isActive?.() === false) return;
  await primeProcessStartedAt([process.pid]);
  const currentSessionFile = snapshot.sessionFile;
  const pollerKey = getPollerSessionKey(currentSessionFile, snapshot.cwd);
  const notificationClaimant = `${pollerKey}:${process.pid}`;

  const projectId = getProjectId(snapshot.cwd);
  const sessionId = getSessionId(currentSessionFile, projectId);
  const processStartedAt = readLegacyProcessStartedAt(process.pid);
  const wakeupTargetLeaseKey = getWakeupTargetLeaseKey(pollerKey, process.pid, processStartedAt || "unknown");
  const resolveLiveWakeupTargets = hooks.collectLiveWakeupTargets ?? collectLiveWakeupTargets;
  await writeLeaseMetadata(WAKEUP_TARGET_LEASE_KIND, wakeupTargetLeaseKey, {
    leaseKey: wakeupTargetLeaseKey,
    projectId,
    sessionId,
    processPid: process.pid,
    processStartedAt,
    processIdentity: { pid: process.pid, legacyStartedAt: processStartedAt, startedAt: readProcessStartedAt(process.pid) },
    updatedAt: new Date().toISOString(),
  }).catch(() => undefined);
  if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
  await releaseDeadWakeupTargetLeases();

  try {
    await withGlobalReconcileLock(
      { processPid: process.pid, cwd: snapshot.cwd, sessionFile: currentSessionFile, source: "poller" },
      async () => {
        await reconcileStaleOracleJobs();
      },
      { timeoutMs: POLLER_LOCK_TIMEOUT_MS },
    );
  } catch (error) {
    if (!isLockTimeoutError(error, "reconcile", "global")) throw error;
  }
  if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;

  try {
    await promoteQueuedJobs({ workerPath, source: "poller", lockTimeoutMs: POLLER_LOCK_TIMEOUT_MS });
  } catch (error) {
    if (!isLockTimeoutError(error, "admission", "global")) throw error;
  }
  if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;

  if (!canDeliverWakeup(snapshot, lifecycle)) return;

  const terminalJobs = listOracleJobDirs()
    .map((jobDir) => readJob(jobDir))
    .filter((job): job is NonNullable<typeof job> => Boolean(job))
    .filter((job) => job.status === "complete" || job.status === "failed" || job.status === "cancelled");

  const now = Date.now();
  // One project identity decides the whole pass, so the empty target set below stands in only where no decision reads it.
  const candidateProjectId = getProjectId(snapshot.cwd);
  const pendingJobs = terminalJobs.filter((job) => !job.notifiedAt && !shouldPruneTerminalJob(job, now) && shouldRequestWakeup(job, now));
  // Reading other sessions' process identities costs a process-table read; only a job this session does not own can fall back to it.
  const needsLiveWakeupTargets = pendingJobs.some((job) => hasPersistedOriginSession(job) && job.projectId === candidateProjectId
    && !jobMatchesContext(job, currentSessionFile, snapshot.cwd, candidateProjectId));
  const liveWakeupTargets = needsLiveWakeupTargets ? await resolveLiveWakeupTargets() : new Set<string>();
  if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
  // A project that changed identity during the lookup (a new AGENTS.md, say) is decided by the next poll, before any claim.
  if (getProjectId(snapshot.cwd) !== candidateProjectId) return;
  const candidateJobIds = pendingJobs
    .filter((job) => jobCanNotifyContext(job, currentSessionFile, snapshot.cwd, liveWakeupTargets, candidateProjectId))
    .map((job) => job.id);

  const claimedJobIds = new Set<string>();
  const deliverables: OraclePollerJob[] = [];
  const releaseClaim = async (jobId: string) => {
    claimedJobIds.delete(jobId);
    await releaseNotificationClaim(jobId, notificationClaimant).catch(() => undefined);
  };
  try {
    for (const jobId of candidateJobIds) {
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      if (!canDeliverWakeup(snapshot, lifecycle)) return;
      await hooks.beforeNotificationClaim?.(jobId);
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      if (!canDeliverWakeup(snapshot, lifecycle)) return;
      const claimed = await tryClaimNotification(jobId, notificationClaimant);
      if (!claimed) continue;
      claimedJobIds.add(jobId);

      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      await hooks.afterNotificationClaim?.(claimed);
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      const preNotifyLiveWakeupTargets = await resolveLiveWakeupTargets();
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      if (!jobCanNotifyContext(claimed, currentSessionFile, snapshot.cwd, preNotifyLiveWakeupTargets)) {
        await releaseClaim(jobId);
        continue;
      }

      if (currentSessionFile) {
        await recordNotificationTarget(jobId, notificationClaimant, {
          notificationSessionKey: pollerKey,
          notificationSessionFile: currentSessionFile,
        });
      }
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      await hooks.beforeNotificationPersist?.(claimed);
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      const preWakeupLiveWakeupTargets = await resolveLiveWakeupTargets();
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      if (!jobCanNotifyContext(claimed, currentSessionFile, snapshot.cwd, preWakeupLiveWakeupTargets)) {
        await releaseClaim(jobId);
        continue;
      }
      const deliverable = readJob(jobId);
      if (!deliverable || shouldPruneTerminalJob(deliverable, Date.now()) || !shouldRequestWakeup(deliverable)) {
        await releaseClaim(jobId);
        continue;
      }
      if (!canDeliverWakeup(snapshot, lifecycle)) return;
      await hooks.beforeMarkJobNotified?.(deliverable);
      if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
      deliverables.push(deliverable);
    }

    if (deliverables.length === 0 || !canDeliverWakeup(snapshot, lifecycle)) return;
    const batchLiveWakeupTargets = await resolveLiveWakeupTargets();
    if (await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle)) return;
    const finalDeliverables: OraclePollerJob[] = [];
    for (const candidate of deliverables) {
      const jobId = candidate.id;
      const deliverable = readJob(jobId);
      if (!deliverable || deliverable.notifyClaimedBy !== notificationClaimant || shouldPruneTerminalJob(deliverable, Date.now()) || !shouldRequestWakeup(deliverable) || !jobCanNotifyContext(deliverable, currentSessionFile, snapshot.cwd, batchLiveWakeupTargets)) {
        await releaseClaim(jobId);
        continue;
      }
      finalDeliverables.push(deliverable);
    }
    if (finalDeliverables.length === 0 || !canDeliverWakeup(snapshot, lifecycle)) return;

    // Once a job is marked, always request the follow-up turn, even if this session becomes busy
    // or its poller stops during the commit. Nothing below may abandon the marked batch.
    const delivered: OraclePollerJob[] = [];
    for (const deliverable of finalDeliverables) {
      const jobId = deliverable.id;
      try {
        if (!(await noteWakeupRequested(jobId))) {
          await releaseClaim(jobId);
          continue;
        }
        const at = new Date().toISOString();
        const marked = await markJobNotified(jobId, notificationClaimant, {
          at,
          notificationSessionKey: pollerKey,
          notificationSessionFile: currentSessionFile,
        });
        if (marked.notifiedAt !== at) continue;
        delivered.push(marked);
        await hooks.afterWakeupCommitted?.(marked);
      } catch (error) {
        await releaseClaim(jobId);
        console.error(`Oracle poller wake-up commit failed (${jobId}):`, error);
      }
    }
    if (delivered.length > 0) {
      try {
        requestWakeupTurn(pi, delivered);
      } catch (error) {
        console.error(`Oracle poller wake-up request failed (${delivered.map((job) => job.id).join(", ")}):`, error);
      }
      if (lifecycle.isActive?.() !== false && snapshot.hasUI) {
        snapshot.ui.notify(delivered.length === 1
          ? "Oracle job " + delivered[0].id + " is " + delivered[0].status + "."
          : "Oracle jobs have finished: " + delivered.map((job) => job.id + " (" + job.status + ")").join(", ") + ".", "info");
      }
    }
    await releaseWakeupLeaseIfInactive(wakeupTargetLeaseKey, lifecycle);
  } finally {
    for (const jobId of claimedJobIds) await releaseClaim(jobId);
  }
}

export async function scanOracleJobsOnce(pi: ExtensionAPI, ctx: ExtensionContext, workerPath: string, options: OraclePollerOptions = {}): Promise<void> {
  await scan(pi, snapshotPollerContext(ctx), workerPath, options.hooks);
}

export function startPoller(pi: ExtensionAPI, ctx: ExtensionContext, intervalMs: number, workerPath: string, options: OraclePollerOptions = {}): void {
  const snapshot = snapshotPollerContext(ctx);
  const sessionKey = getPollerSessionKey(snapshot.sessionFile, snapshot.cwd);
  const existing = activePollers.get(sessionKey);
  if (existing) {
    existing.active = false;
    if (existing.timer) clearInterval(existing.timer);
  }

  const handle: OracleActivePoller = {
    active: true,
    sessionKey,
  };
  activePollers.set(sessionKey, handle);

  const isCurrentPollerActive = () => handle.active && activePollers.get(sessionKey) === handle;

  const runScan = async () => {
    if (!isCurrentPollerActive()) return;
    if (scansInFlight.has(sessionKey)) return;
    scansInFlight.add(sessionKey);
    try {
      await scan(pi, snapshot, workerPath, options.hooks, { isActive: isCurrentPollerActive });
    } catch (error) {
      if (isCurrentPollerActive()) {
        console.error(`Oracle poller scan failed (${sessionKey}):`, error);
      }
    } finally {
      try {
        if (isCurrentPollerActive()) {
          const sessionJobs = await primeStatusPids(snapshot);
          if (isCurrentPollerActive()) refreshOracleStatusSnapshot(snapshot, sessionJobs);
        }
      } finally {
        scansInFlight.delete(sessionKey);
      }
    }
  };

  const runReadinessCheck = async () => {
    const { checkReadiness } = options;
    if (!checkReadiness || !isCurrentPollerActive() || readinessChecksInFlight.has(sessionKey)) return;
    readinessChecksInFlight.add(sessionKey);
    try {
      const result = await checkReadiness();
      const sessionJobs = await primeStatusPids(snapshot);
      if (isCurrentPollerActive()) applyReadinessCheck(snapshot, sessionKey, result, sessionJobs);
    } catch (error) {
      if (isCurrentPollerActive()) {
        console.error(`Oracle readiness check failed (${sessionKey}):`, error);
      }
    } finally {
      readinessChecksInFlight.delete(sessionKey);
    }
  };

  refreshOracleStatusSnapshot(snapshot);
  void runScan();
  void runReadinessCheck();
  const timer = setInterval(() => {
    void runScan();
    void runReadinessCheck();
  }, intervalMs);
  handle.timer = timer;
}

export function stopPollerForSession(sessionFile: string | undefined, cwd: string): void {
  const sessionKey = getPollerSessionKey(sessionFile, cwd);
  const handle = activePollers.get(sessionKey);
  if (handle) {
    handle.active = false;
    if (handle.timer) clearInterval(handle.timer);
    activePollers.delete(sessionKey);
  }
  readinessBySession.delete(sessionKey);
  const wakeupTargetLeaseKey = getWakeupTargetLeaseKey(sessionKey);
  void releaseLease(WAKEUP_TARGET_LEASE_KIND, wakeupTargetLeaseKey).catch(() => undefined);
}

export async function stopAllPollers(): Promise<void> {
  const handles = [...activePollers.values()];
  for (const handle of handles) {
    handle.active = false;
    if (handle.timer) clearInterval(handle.timer);
  }
  activePollers.clear();
  readinessBySession.clear();
  await Promise.all(handles.map(async (handle) => {
    const wakeupTargetLeaseKey = getWakeupTargetLeaseKey(handle.sessionKey);
    await releaseLease(WAKEUP_TARGET_LEASE_KIND, wakeupTargetLeaseKey).catch(() => undefined);
  }));
}

export async function waitForAllPollersToQuiesce(timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (scansInFlight.size > 0 || readinessChecksInFlight.size > 0) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for oracle pollers to quiesce after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export function stopPoller(ctx: ExtensionContext): void {
  const sessionFile = getSessionFile(ctx);
  if (!sessionFile) return;
  stopPollerForSession(sessionFile, ctx.cwd);
}
