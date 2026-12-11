import type { ChildProcess, SpawnOptions } from "node:child_process";

export interface OracleTrackedProcessOptions {
  termGraceMs?: number;
  killGraceMs?: number;
  observedAt?: string;
}

export interface OracleDetachedProcessHandle {
  pid: number;
  startedAt?: string;
  legacyStartedAt?: string;
  observedAt: string;
}

export interface OracleRunCommandOptions extends SpawnOptions {
  /** Terminate the process tree after this long; unset or 0 means no deadline. */
  timeoutMs?: number;
  /** Force-kill this long after the termination request (default 2000). */
  killGraceMs?: number;
  /** Written to stdin, which is closed either way. */
  input?: string | Buffer;
  /** Resolve with the exit code instead of rejecting on non-zero exit or timeout. */
  allowFailure?: boolean;
}

export interface OracleRunCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export declare function resolveNodeExecutable(): string;
export declare function resolveAgentBrowserBinary(env?: Record<string, string | undefined>): string;
export declare function resolveAgentBrowserSocketDir(env?: NodeJS.ProcessEnv, options?: { platform?: string; homedir?: () => string; tmpdir?: () => string }): string;
export declare function removeAgentBrowserSessionSidecars(sessionName: string, env?: NodeJS.ProcessEnv): Promise<string[]>;
export declare class CommandTimeoutError extends Error {
  code: string;
  command: string;
  args: string[];
  timeoutMs: number;
  stdout: string;
  stderr: string;
  constructor(command: string, args: string[], timeoutMs: number, stdout: string, stderr: string);
}
export declare function closeAgentBrowserSession(
  binary: string,
  sessionArgs: string[],
  sessionName: string,
  options: { timeoutMs: number; killGraceMs?: number },
): Promise<boolean>;
export declare function killProcessTree(child: ChildProcess): void;
export declare function killProcess(child: ChildProcess): void;
export declare function runCommand(command: string, args: string[], options?: OracleRunCommandOptions): Promise<OracleRunCommandResult>;
export type TrackedProcessState = "alive" | "dead" | "unknown";
export declare function readProcessStartedAt(pid: number | undefined): string | undefined;
export declare function readLegacyProcessStartedAt(pid: number | undefined): string | undefined;
export declare function readProcessStartedAtMillis(pid: number | undefined): number;
export declare function readProcessStartedAtFresh(pid: number | undefined): string | undefined;
export declare function primeProcessStartedAt(pids: Iterable<number | undefined>): Promise<void>;
export declare function isProcessAlive(pid: number | undefined): boolean;
export declare function trackedProcessState(pid: number | undefined, startedAt?: unknown, fresh?: boolean, observedAt?: string): TrackedProcessState;
export declare function waitForProcessStartedAt(pid: number | undefined, timeoutMs?: number): Promise<string | undefined>;
export declare function terminateTrackedProcess(
  pid: number | undefined,
  startedAt?: unknown,
  options?: OracleTrackedProcessOptions,
): Promise<boolean>;
export declare function spawnDetachedNodeProcess(scriptPath: string, args?: string[]): Promise<OracleDetachedProcessHandle>;
