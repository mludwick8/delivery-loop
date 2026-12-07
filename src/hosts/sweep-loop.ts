import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  parseSweepResults,
  sweepNeedsAnotherPass,
  sweepStatus,
  type SweepStatus,
  type SweepTicketResult,
} from "../engine/sweep-result.ts";

export type SweepCommand = {
  program: string;
  args: readonly string[];
};

export type SweepAttempt = {
  attempt: number;
  results?: SweepTicketResult[];
  error?: string;
};

export type SweepLoopResult = {
  status: SweepStatus;
  attempts: SweepAttempt[];
  stateDirectory: string;
  resultFile: string;
};

export type SweepLoopOptions = {
  command: SweepCommand;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stateDirectory: string;
  logDirectory?: string;
  resultFile?: string;
  maxSweeps?: number;
  deadlineMs?: number;
  pauseMs?: number;
  commandTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

async function runSweepCommand(
  options: SweepLoopOptions,
): Promise<string> {
  return new Promise((resolveSweep, rejectSweep) => {
    const child = spawn(options.command.program, [...options.command.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      rejectSweep(new Error("Sweep exceeded its command budget"));
    }, options.commandTimeoutMs ?? 90 * 60 * 1000);
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectSweep(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectSweep(
          new Error(`sweep exited ${code ?? signal}: ${stderr.slice(-4000)}`),
        );
      } else {
        resolveSweep(stdout);
      }
    });
  });
}

/**
 * Run the controller's normal sweep command until it settles. The controller
 * owns delivery; this loop only supplies process bounds and durable logs.
 */
export async function runSweepLoop(
  options: SweepLoopOptions,
): Promise<SweepLoopResult> {
  // Logs and the terminal result are runtime artifacts. Keep them out of the
  // controller's durable directory so a restore never sees them as drift.
  const runtimeDirectory = join(
    dirname(options.stateDirectory),
    `${basename(options.stateDirectory)}-runtime`,
  );
  const logDirectory =
    options.logDirectory ?? join(runtimeDirectory, "runner-logs");
  const resultFile =
    options.resultFile ?? join(runtimeDirectory, "runner-result.json");
  const maxSweeps = options.maxSweeps ?? 40;
  const deadlineMs = options.deadlineMs ?? 4 * 60 * 60 * 1000;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const deadline = now() + deadlineMs;
  await mkdir(logDirectory, { recursive: true, mode: 0o700 });
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });

  const attempts: SweepAttempt[] = [];
  let status: SweepStatus = "failed";
  try {
    for (let attempt = 1; attempt <= maxSweeps; attempt += 1) {
      if (now() >= deadline) throw new Error("Runner time budget exhausted");
      const stdout = await runSweepCommand(options);
      await writeFile(
        join(logDirectory, `sweep-${String(attempt).padStart(2, "0")}.log`),
        stdout,
        { mode: 0o600 },
      );
      const results = parseSweepResults(stdout);
      if (!results) {
        attempts.push({ attempt });
        status = "failed";
        break;
      }
      attempts.push({ attempt, results });
      if (sweepNeedsAnotherPass(results)) {
        await wait(options.pauseMs ?? 60_000);
        continue;
      }
      status = sweepStatus(results);
      break;
    }
  } catch (error) {
    attempts.push({
      attempt: attempts.length + 1,
      error: error instanceof Error ? error.message : String(error),
    });
    status = "failed";
  }

  const result: SweepLoopResult = {
    status,
    attempts,
    stateDirectory: options.stateDirectory,
    resultFile,
  };
  await writeFile(resultFile, JSON.stringify(result, null, 2), { mode: 0o600 });
  return result;
}
