// Purpose: Provide shared oracle job observability formatting for UI messages, tool responses, and wake-up notifications.
// Responsibilities: Format job summaries, lifecycle breadcrumbs, submit responses, wake-up notification content, and session status text consistently across channels.
// Scope: Presentation helpers only; lifecycle mutation, persistence, and browser execution remain in lifecycle/job modules.
// Usage: Imported by commands, tools, poller, and extension startup/status code to keep detached-oracle messaging consistent.
// Invariants/Assumptions: Job summaries read from durable job state, and lifecycle event trails are bounded and already normalized by shared lifecycle helpers.

import { getLatestOracleJobLifecycleEvent, getLatestOracleTerminalLifecycleEvent } from "./job-lifecycle-helpers.mjs";
import { parseTimestamp } from "./time-helpers.mjs";

/** @typedef {import("./job-observability-helpers.d.mts").OracleJobSummaryLike} OracleJobSummaryLike */
/** @typedef {import("./job-observability-helpers.d.mts").OracleJobSummaryOptions} OracleJobSummaryOptions */
/** @typedef {import("./job-observability-helpers.d.mts").OracleStatusCounts} OracleStatusCounts */
/** @typedef {import("./job-observability-helpers.d.mts").OracleSubmitResponseOptions} OracleSubmitResponseOptions */
/** @typedef {import("./job-lifecycle-helpers.d.mts").OracleJobLifecycleEvent} OracleJobLifecycleEvent */

/**
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * @param {OracleJobLifecycleEvent | undefined} event
 * @returns {string | undefined}
 */
export function formatOracleLifecycleEvent(event) {
  if (!event) return undefined;
  return `${event.at} [${event.source}] ${event.message}`;
}

/**
 * @param {Array<{ relativePath: string; bytes: number }>} autoPrunedPrefixes
 * @returns {string | undefined}
 */
function formatAutoPrunedArchiveMessage(autoPrunedPrefixes) {
  if (autoPrunedPrefixes.length === 0) return undefined;
  return `Archive auto-pruned generic generated-output-name dirs to fit size limit: ${autoPrunedPrefixes.map((entry) => `${entry.relativePath}/ (${formatBytes(entry.bytes)})`).join(", ")}`;
}

/**
 * @param {OracleJobSummaryLike["selection"]} selection
 * @returns {string | undefined}
 */
function formatOracleSelection(selection) {
  if (!selection?.modelFamily) return undefined;
  const details = [
    selection.provider ? `provider=${selection.provider}` : undefined,
    `family=${selection.modelFamily}`,
    selection.mode ? `mode=${selection.mode}` : undefined,
    selection.effort ? `effort=${selection.effort}` : undefined,
    selection.autoSwitchToThinking === true ? "auto-switch-to-thinking=true" : undefined,
  ].filter(Boolean).join(", ");
  if (selection.preset) return `Model preset: ${selection.preset}${details ? ` (${details})` : ""}`;
  if (selection.provider === "grok") return `Provider model: Grok${selection.mode ? ` ${selection.mode}` : ""}${details ? ` (${details})` : ""}`;
  return `Model selection: ${details}`;
}

const ACTIVE_SUMMARY_STATUSES = new Set(["preparing", "submitted", "waiting"]);
const DEFAULT_ORACLE_HEARTBEAT_STALE_MS = 3 * 60 * 1000;
const DEFAULT_ACTIVE_JOB_POLL_HINT_SECONDS = 15;

/** @param {string} error @returns {string} */
function formatOracleError(error) {
  const unique = [...new Set(error.split(/\r?\n/))].join("\n");
  if (unique.length <= 2000) return unique;
  const prefix = unique.slice(0, 2000 - `\n[${unique.length} characters omitted]`.length);
  return `${prefix}\n[${unique.length - prefix.length} characters omitted]`;
}

/** @param {OracleJobSummaryLike} job @returns {string | undefined} */
function promptSendAdvice(job) {
  if (job.status !== "failed" && job.status !== "cancelled") return undefined;
  if (job.promptSendState === "not_sent") return "No prompt was sent; resubmitting is safe.";
  if (job.promptSendState === "attempted") return "The prompt may have been sent before the failure; check the conversation before resubmitting.";
  return undefined;
}

/**
 * @param {number} elapsedMs
 * @returns {string}
 */
function formatElapsed(elapsedMs) {
  const totalSeconds = Math.max(0, Math.round(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

/**
 * @param {OracleJobSummaryLike} job
 * @param {OracleJobSummaryOptions} [options]
 * @returns {string | undefined}
 */
function formatHeartbeatFreshness(job, options = {}) {
  if (!ACTIVE_SUMMARY_STATUSES.has(job.status)) return undefined;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleMs = Number.isFinite(options.heartbeatStaleMs) ? options.heartbeatStaleMs : DEFAULT_ORACLE_HEARTBEAT_STALE_MS;
  const heartbeatMs = parseTimestamp(job.heartbeatAt);
  if (heartbeatMs !== undefined) {
    const elapsedMs = Math.max(0, nowMs - heartbeatMs);
    return `heartbeat: ${elapsedMs > staleMs ? "likely stale" : "fresh"} (${formatElapsed(elapsedMs)} ago)`;
  }

  const submittedMs = parseTimestamp(job.submittedAt);
  const createdMs = parseTimestamp(job.createdAt);
  const baselineMs = submittedMs ?? createdMs;
  if (baselineMs === undefined) return "heartbeat: unavailable";

  const elapsedMs = Math.max(0, nowMs - baselineMs);
  const freshness = elapsedMs > staleMs ? "waiting for first worker update; likely stale" : "waiting for first worker update";
  return `heartbeat: ${freshness} (${formatElapsed(elapsedMs)} ${submittedMs !== undefined ? "since submit" : "since create"})`;
}

/**
 * @param {OracleJobSummaryLike} job
 * @param {OracleJobSummaryOptions} [options]
 * @returns {string[]}
 */
function formatActiveProgressLines(job, options = {}) {
  if (!ACTIVE_SUMMARY_STATUSES.has(job.status)) return [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const submittedMs = parseTimestamp(job.submittedAt);
  const createdMs = parseTimestamp(job.createdAt);
  const phaseMs = parseTimestamp(job.phaseAt);
  const baselineMs = submittedMs ?? createdMs;
  const elapsedLine = baselineMs === undefined
    ? undefined
    : `elapsed: ${formatElapsed(nowMs - baselineMs)} ${submittedMs !== undefined ? "since submit" : "since create"}`;
  const phaseElapsedLine = phaseMs === undefined
    ? undefined
    : `phase-elapsed: ${formatElapsed(nowMs - phaseMs)} in ${job.phase}`;
  const pollHintSeconds = Number.isFinite(options.suggestedPollAfterSeconds)
    ? Math.max(1, Math.round(options.suggestedPollAfterSeconds))
    : DEFAULT_ACTIVE_JOB_POLL_HINT_SECONDS;
  const pollHint = `poll-hint: wait about ${pollHintSeconds}s before checking again, or stop and wait for the one-time completion wake-up`;
  return [elapsedLine, phaseElapsedLine, pollHint].filter(Boolean);
}

/**
 * @param {{ id: string; status: string; cancelRequestedAt?: string }} job
 * @returns {string}
 */
export function formatOracleCancelOutcome(job) {
  if (job.status === "cancelled") return `Cancelled oracle job ${job.id}.`;
  if (job.status === "failed") return `Oracle job ${job.id} failed during cancellation.`;
  if (job.cancelRequestedAt) {
    return `Cancellation requested for oracle job ${job.id}, but its worker cannot be checked from this session, so nothing was stopped. ` +
      "A running worker stops itself at its next heartbeat. If the job is still active in 3 minutes, cancel it again to release it.";
  }
  return `Oracle job ${job.id} finished as ${job.status} before cancellation completed.`;
}

/**
 * @param {OracleJobSummaryLike} job
 * @param {OracleJobSummaryOptions} [options]
 * @returns {string}
 */
export function formatOracleJobSummary(job, options = {}) {
  const latestEventRaw = options.includeLatestEvent === false ? undefined : getLatestOracleJobLifecycleEvent(job);
  const terminalEventRaw = getLatestOracleTerminalLifecycleEvent(job);
  const latestEvent = formatOracleLifecycleEvent(latestEventRaw);
  const terminalEvent = formatOracleLifecycleEvent(terminalEventRaw);
  const sameEvent = Boolean(
    latestEventRaw && terminalEventRaw &&
    latestEventRaw.at === terminalEventRaw.at &&
    latestEventRaw.source === terminalEventRaw.source &&
    latestEventRaw.kind === terminalEventRaw.kind &&
    latestEventRaw.message === terminalEventRaw.message,
  );
  const responseLine = options.responseAvailable === true
    ? job.responsePath ? `response: ${job.responsePath}` : undefined
    : job.responsePath ? "response: unavailable yet" : undefined;
  const responseFormatLine = options.responseAvailable === true && job.responseFormat ? `response-format: ${job.responseFormat}` : undefined;
  const latestEventLabel = latestEventRaw?.kind === "wakeup" ? "wakeup-event" : "last-event";
  return [
    `job: ${job.id}`,
    `status: ${job.status}`,
    `phase: ${job.phase}`,
    `created: ${job.createdAt}`,
    job.queuedAt ? `queued: ${job.queuedAt}` : undefined,
    job.submittedAt ? `submitted: ${job.submittedAt}` : undefined,
    options.queuePosition ? `queue-position: ${options.queuePosition.position} of ${options.queuePosition.depth} global` : undefined,
    `project: ${job.projectId}`,
    `session: ${job.sessionId}`,
    formatHeartbeatFreshness(job, options),
    ...formatActiveProgressLines(job, options),
    job.completedAt ? `completed: ${job.completedAt}` : undefined,
    job.followUpToJobId ? `follow-up-to: ${job.followUpToJobId}` : undefined,
    job.chatUrl ? `chat: ${job.chatUrl}` : undefined,
    job.conversationId ? `conversation: ${job.conversationId}` : undefined,
    responseLine,
    responseFormatLine,
    job.generationStatus ? `generation-status: ${job.generationStatus}` : undefined,
    job.collectionStatus ? `collection-status: ${job.collectionStatus}` : undefined,
    job.collectionBinding ? `collection-binding: turn ${job.collectionBinding.responseIndex}${job.collectionBinding.messageId ? ` message ${job.collectionBinding.messageId}`
      : job.collectionBinding.turnSha256 ? " (index and content hash)" : " (index only; recollection finds the turn through the job's archive)"}${job.collectionBinding.frameId ? ` report-frame ${job.collectionBinding.frameId}` : ""}` : undefined,
    job.responseCapturePath ? `response-capture: ${job.responseCapturePath}` : undefined,
    job.collectionRequiredMissing?.length ? `collection-required-missing: ${job.collectionRequiredMissing.join(" | ")}` : undefined,
    job.collectionOptionalMissing?.length ? `collection-optional-missing: ${job.collectionOptionalMissing.join(" | ")}` : undefined,
    job.recollectionError ? `recollection-error: ${job.recollectionError}` : undefined,
    job.recollectionNeeded ? `recollection-needed: the bound turn was not captured; run oracle_read({ jobId: "${job.id}", action: "recollect" }) instead of resubmitting` : undefined,
    job.promptSendState ? `prompt-send-state: ${job.promptSendState}` : undefined,
    promptSendAdvice(job),
    job.observedSelection?.product ? `observed-product: ${job.observedSelection.product}` : undefined,
    job.observedSelection ? `observed-model: ${[job.observedSelection.modelLabel, job.observedSelection.effortLabel, job.observedSelection.at].filter(Boolean).join(" | ")}` : undefined,
    job.observedSelection?.deepResearchVerified === true ? "deep-research-verified: true" : undefined,
    job.observedSelection?.deepResearchIframeTitle ? `deep-research-iframe-title: ${job.observedSelection.deepResearchIframeTitle}` : undefined,
    job.observedTurn ? `turn-duration: ${[job.observedTurn.durationLabel, typeof job.observedTurn.durationSeconds === "number" ? `${job.observedTurn.durationSeconds}s` : undefined].filter(Boolean).join(" | ")}` : undefined,
    options.artifactsPath ? `artifacts: ${options.artifactsPath}` : undefined,
    typeof job.artifactFailureCount === "number" ? `artifact-failures: ${job.artifactFailureCount}` : undefined,
    options.includeWorkerLogPath === false ? undefined : job.workerLogPath ? `worker-log: ${job.workerLogPath}` : undefined,
    job.lastCleanupAt ? `last-cleanup: ${job.lastCleanupAt}` : undefined,
    job.cleanupWarnings?.length ? `cleanup-warnings: ${job.cleanupWarnings.join(" | ")}` : undefined,
    terminalEvent ? `terminal-event: ${terminalEvent}` : undefined,
    latestEvent && !sameEvent ? `${latestEventLabel}: ${latestEvent}` : undefined,
    job.error ? `error: ${formatOracleError(job.error)}` : undefined,
    options.responsePreview ? `\nresponse-preview${(options.responseLength ?? 0) > options.responsePreview.length
      ? ` (first ${options.responsePreview.length} of ${options.responseLength} characters; the response file holds the rest)` : ""}:` : undefined,
    options.responsePreview,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * @param {OracleJobSummaryLike} job
 * @param {{ responsePath?: string; responseAvailable?: boolean; artifactsPath?: string }} [options]
 * @returns {string[]}
 */
function buildOracleWakeupNotificationLines(job, options = {}) {
  const responseLine = options.responseAvailable === false
    ? "Response file: unavailable yet"
    : `Response file: ${options.responsePath ?? job.responsePath ?? `response unavailable for ${job.id}`}`;
  const artifactsPath = options.artifactsPath ?? `artifacts unavailable for ${job.id}`;
  return [
    `Oracle job ${job.id} is ${job.status}.`,
    ORACLE_WAKEUP_SAFETY_SENTENCE,
    `Use /oracle-read ${job.id} to inspect the saved response preview. /oracle-status ${job.id} still shows saved job metadata. Agent callers can use oracle_read({ jobId: "${job.id}" }) once if they need tool output in the current turn.`,
    responseLine,
    `Artifacts: ${artifactsPath}`,
    job.recollectionNeeded ? `Response not collected: the bound turn could not be captured. Recollect with oracle_read({ jobId: "${job.id}", action: "recollect" }); do not resubmit.` : undefined,
    promptSendAdvice(job),
    formatOracleLifecycleEvent(getLatestOracleJobLifecycleEvent(job)) ? `Last event: ${formatOracleLifecycleEvent(getLatestOracleJobLifecycleEvent(job))}` : undefined,
    job.error ? `Error: ${formatOracleError(job.error)}` : "After opening the saved result, continue from the oracle output.",
  ].filter((line) => typeof line === "string");
}

const ORACLE_WAKEUP_SAFETY_SENTENCE = "This is a one-time completion wake-up, not a retry instruction. Do not call oracle_auth, oracle_submit, or oracle_cancel automatically from this wake-up.";

/** @param {OracleJobSummaryLike} job @param {{ responsePath?: string; responseAvailable?: boolean; artifactsPath?: string }} [options] @returns {string} */
export function buildOracleWakeupNotificationContent(job, options = {}) {
  return buildOracleWakeupNotificationLines(job, options).join("\n");
}

/** @param {Array<{ job: OracleJobSummaryLike; options?: { responsePath?: string; responseAvailable?: boolean; artifactsPath?: string } }>} jobs @returns {string} */
export function buildOracleWakeupBatchNotificationContent(jobs) {
  if (jobs.length === 1) return buildOracleWakeupNotificationContent(jobs[0].job, jobs[0].options);
  return [
    `Oracle jobs have finished.\n${ORACLE_WAKEUP_SAFETY_SENTENCE}`,
    ...jobs.map(({ job, options }) => {
      const lines = buildOracleWakeupNotificationLines(job, options);
      return [lines[0], ...lines.slice(2)].join("\n");
    }),
  ].join("\n\n");
}

/**
 * @param {OracleJobSummaryLike & { promptPath: string; archivePath: string }} job
 * @param {OracleSubmitResponseOptions} options
 * @returns {string}
 */
export function formatOracleSubmitResponse(job, options) {
  return [
    `${options.queued ? "Oracle job queued" : "Oracle job dispatched"}: ${job.id}`,
    options.queued && options.queuePosition && options.queueDepth ? `Queue position: ${options.queuePosition} of ${options.queueDepth}` : undefined,
    job.followUpToJobId ? `Follow-up to: ${job.followUpToJobId}` : undefined,
    formatOracleSelection(job.selection),
    `Prompt: ${job.promptPath}`,
    `Archive: ${job.archivePath}`,
    formatAutoPrunedArchiveMessage(options.autoPrunedPrefixes),
    `Response will be written to: ${job.responsePath}`,
    formatOracleLifecycleEvent(getLatestOracleJobLifecycleEvent(job)) ? `Last event: ${formatOracleLifecycleEvent(getLatestOracleJobLifecycleEvent(job))}` : undefined,
    options.queued ? "The job will start automatically when capacity is available." : undefined,
    `Do not poll; the one-time completion wake-up arrives in this session. If the user asks for status before then, call oracle_read with jobId "${job.id}".`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * @param {OracleStatusCounts} counts
 * @param {"unavailable" | "loaded" | "auth_needed" | "browser_unavailable" | "config_error" | "ready"} [readiness]
 * @returns {string}
 */
export function buildOracleStatusText(counts, readiness = "loaded") {
  const readinessText = {
    unavailable: "unavailable",
    loaded: "loaded",
    auth_needed: "auth needed",
    browser_unavailable: "browser unavailable",
    config_error: "config error",
    ready: "ready",
  }[readiness] ?? "loaded";
  const readinessSuffix = readiness === "ready" ? "" : `, ${readinessText}`;
  if (counts.active > 0 && counts.queued > 0) {
    return `oracle: running (${counts.active}), queued (${counts.queued})${readinessSuffix}`;
  }
  if (counts.active > 0) {
    const suffix = counts.active > 1 ? ` (${counts.active})` : "";
    return `oracle: running${suffix}${readinessSuffix}`;
  }
  if (counts.queued > 0) {
    const suffix = counts.queued > 1 ? ` (${counts.queued})` : "";
    return `oracle: queued${suffix}${readinessSuffix}`;
  }
  return `oracle: ${readinessText}`;
}
