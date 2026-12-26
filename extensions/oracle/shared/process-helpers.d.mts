import type { ChildProcess, SpawnOptions } from "node:child_process";

/** What a worker records about the processes its PID can be looked up among. */
export interface OracleWorkerPidView {
  id: string;
  pid: number;
  startedAt?: string;
}

export interface OracleWorkerRegistration {
  workerPid: number;
  workerStartedAt: string | undefined;
  workerPidView: OracleWorkerPidView;
}

/** The part of a job that identifies its worker. */
export interface OracleWorkerProcess {
  id: string;
  workerPid?: number;
  workerStartedAt?: string;
  workerPidView?: OracleWorkerPidView;
}

export type OracleWorkerState = "alive" | "dead" | "unknown";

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
export declare function readProcessStartMs(pid: number | undefined): number | undefined;
export declare function readPidView(): string | undefined;
export declare function describeOwnWorker(): OracleWorkerRegistration;
export declare function primeProcessCommands(pids: Iterable<number | undefined>): Promise<void>;
export declare function isProcessAlive(pid: number | undefined): boolean;
export declare function readWorkerState(worker: OracleWorkerProcess, options?: { fresh?: boolean }): OracleWorkerState;
export declare function stopWorkerProcess(
  worker: OracleWorkerProcess,
  options?: { termGraceMs?: number; killGraceMs?: number },
): Promise<"stopped" | "running" | "unknown">;
export declare function spawnDetachedNodeProcess(scriptPath: string, args?: string[]): Promise<number | undefined>;
