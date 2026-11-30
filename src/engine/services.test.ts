import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describe, it } from "node:test";

import { startServices, tcpOpen, type ServiceChild, type ServiceRuntime } from "./services.ts";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

const listener = (port: number) => `node -e 'require("net").createServer().listen(${port},"127.0.0.1");setInterval(()=>{},1e3)'`;
const context = { cwd: process.cwd(), env: { PATH: process.env.PATH } as NodeJS.ProcessEnv };

describe("services", () => {
  it("starts what is down, keeps it, and stops only what it started", async () => {
    const port = await freePort();
    const check = { host: "127.0.0.1", port };
    assert.equal(await tcpOpen(check), false);
    const running = await startServices([{ name: "db", check, start: listener(port), startTimeoutMs: 10_000 }], context);
    assert.deepEqual(running.started, ["db"]);
    assert.equal(await tcpOpen(check), true);
    await running.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await tcpOpen(check), false, "what the call started is stopped, with the process group");

    const external = createServer().listen(port, "127.0.0.1");
    await new Promise((resolve) => external.once("listening", resolve));
    try {
      const reused = await startServices([{ name: "db", check, start: "exit 9" }], context);
      assert.deepEqual(reused.started, []);
      await reused.stop();
      assert.equal(await tcpOpen(check), true, "a service somebody else started is never stopped");
    } finally {
      await new Promise((resolve) => external.close(resolve));
    }
  });

  it("fails before anything runs, says why, and leaves nothing running", async () => {
    const port = await freePort();
    const check = { host: "127.0.0.1", port };
    await assert.rejects(
      startServices([{ name: "db", check, start: "echo 'session expired' >&2; exit 1", startTimeoutMs: 5000 }], context),
      /service db exited before it came up: .*session expired/s,
    );
    await assert.rejects(startServices([{ name: "db", check }], context), /down and has no start command/);
    await assert.rejects(
      startServices([{ name: "slow", check, start: "sleep 30", startTimeoutMs: 600 }], context),
      /service slow did not come up/,
    );
  });

  it("keeps a service warm on its interval and stops doing so when stopped", async () => {
    const touched: string[] = [];
    const runtime: Partial<ServiceRuntime> = {
      open: async (check) => {
        touched.push(`${check.port}`);
        return true;
      },
    };
    const running = await startServices([{ name: "db", check: { host: "h", port: 1 }, keepaliveMs: 20 }], { ...context, runtime });
    await new Promise((resolve) => setTimeout(resolve, 110));
    await running.stop();
    const seen = touched.length;
    assert.ok(seen >= 3, `the service was touched repeatedly (${seen})`);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(touched.length, seen, "no keepalive after stop");
  });

  it("starts services in order and stops the ones already started when a later one fails", async () => {
    const stopped: number[] = [];
    let next = 100;
    const up = new Set<number>();
    const runtime: Partial<ServiceRuntime> = {
      open: async (check) => up.has(check.port),
      logDirectory: () => "/tmp",
      spawn: (_command, _options): ServiceChild => {
        const pid = next++;
        return { pid, once: () => undefined };
      },
      stop: (child) => void stopped.push(child.pid ?? -1),
      wait: async () => undefined,
    };
    await assert.rejects(
      startServices(
        [
          { name: "a", check: { host: "h", port: 1 }, start: "start-a", startTimeoutMs: 1 },
          { name: "b", check: { host: "h", port: 2 }, start: "start-b", startTimeoutMs: 1 },
        ],
        { ...context, runtime },
      ),
      /service a did not come up/,
    );
    assert.deepEqual(stopped, [100], "the child that was started is stopped when startup fails");
    up.add(1);
    next = 200;
    stopped.length = 0;
    await assert.rejects(
      startServices(
        [
          { name: "a", check: { host: "h", port: 1 }, start: "start-a" },
          { name: "b", check: { host: "h", port: 2 }, start: "start-b", startTimeoutMs: 1 },
        ],
        { ...context, runtime },
      ),
      /service b did not come up/,
    );
    assert.deepEqual(stopped, [200], "a already-up service is not stopped, the failed one is");
  });
});
