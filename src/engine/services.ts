import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Something a run needs before its first ticket and that may go away while it idles, such as a
 * tunnel to a database. The engine does not know what a service is. It knows how to ask whether
 * one is up, how to start it, and that it must be kept warm.
 */
export type ServiceSpec = {
  name: string;
  /** A TCP endpoint that accepts connections while the service is up. */
  check: { host: string; port: number };
  /** Command that brings the service up. Absent means the service must already be running. */
  start?: string;
  /** How long to wait for `check` after starting. Default one minute. */
  startTimeoutMs?: number;
  /** Connect to `check` this often so an idle service is not closed. Absent means never. */
  keepaliveMs?: number;
};

export type ServiceChild = {
  pid?: number;
  once(event: "exit", listener: () => void): unknown;
  unref?(): void;
};

export type ServiceRuntime = {
  open: (check: ServiceSpec["check"]) => Promise<boolean>;
  spawn: (command: string, options: { cwd: string; env: NodeJS.ProcessEnv; logFile: string }) => ServiceChild;
  wait: (ms: number) => Promise<void>;
  /** Directory for the start commands' logs. */
  logDirectory: () => string;
  /** Stop a started service and everything it started. */
  stop: (child: ServiceChild) => void;
};

export function tcpOpen(check: ServiceSpec["check"], timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: check.host, port: check.port });
    const done = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("error", () => done(false));
    socket.once("connect", () => done(true));
  });
}

const defaultRuntime: ServiceRuntime = {
  open: (check) => tcpOpen(check),
  spawn(command, { cwd, env, logFile }) {
    const fd = openSync(logFile, "a", 0o600);
    try {
      // Its own process group, so stopping it also stops what the command started.
      return nodeSpawn("sh", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
  },
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logDirectory: () => mkdtempSync(join(tmpdir(), "delivery-loop-services-")),
  stop(child) {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch { /* the child already exited */ }
  },
};

function tail(file: string): string {
  try {
    return readFileSync(file, "utf8").slice(-600);
  } catch {
    return "";
  }
}

/**
 * Bring up every service that is down, keep each one warm, and return a handle that stops only
 * what this call started. A service somebody else started is never stopped. A service that is
 * down and cannot be started fails the call with the tail of its log, before any ticket is
 * touched, and leaves nothing running.
 */
export async function startServices(
  services: readonly ServiceSpec[],
  context: { cwd: string; env: NodeJS.ProcessEnv; runtime?: Partial<ServiceRuntime> },
): Promise<{ started: string[]; stop: () => Promise<void> }> {
  const runtime: ServiceRuntime = { ...defaultRuntime, ...context.runtime };
  const owned: ServiceChild[] = [];
  const started: string[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];
  const stop = async (): Promise<void> => {
    for (const timer of timers) clearInterval(timer);
    for (const child of owned) runtime.stop(child);
  };
  try {
    const logs = services.some((service) => service.start) ? runtime.logDirectory() : "";
    for (const service of services) {
      if (!(await runtime.open(service.check))) {
        if (!service.start) throw new Error(`service ${service.name} is down and has no start command`);
        const logFile = join(logs, `${service.name}.log`);
        const child = runtime.spawn(service.start, { cwd: context.cwd, env: context.env, logFile });
        let exited = false;
        child.once("exit", () => {
          exited = true;
        });
        child.unref?.();
        owned.push(child);
        started.push(service.name);
        const deadline = Date.now() + (service.startTimeoutMs ?? 60_000);
        while (!(await runtime.open(service.check))) {
          if (exited) throw new Error(`service ${service.name} exited before it came up: ${tail(logFile)}`);
          if (Date.now() >= deadline) throw new Error(`service ${service.name} did not come up: ${tail(logFile)}`);
          await runtime.wait(500);
        }
      }
      if (service.keepaliveMs) {
        const timer = setInterval(() => void runtime.open(service.check), service.keepaliveMs);
        timer.unref();
        timers.push(timer);
      }
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { started, stop };
}
