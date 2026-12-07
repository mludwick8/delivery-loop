import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runSweepLoop } from "./sweep-loop.ts";

describe("sweep loop host", () => {
  it("captures a completed controller result and its log", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sweep-loop-host-"));
    try {
      const rows = [{ identifier: "T-1", outcome: "landed", detail: "branch" }];
      const result = await runSweepLoop({
        command: {
          program: process.execPath,
          args: [
            "-e",
            `console.log("controller log"); console.log(${JSON.stringify(`\n[\n${JSON.stringify(rows, null, 2)}\n`)})`,
          ],
        },
        cwd: directory,
        env: process.env,
        stateDirectory: join(directory, "state"),
        pauseMs: 1,
      });
      assert.equal(result.status, "completed");
      assert.equal(result.nextPage, false);
      assert.deepEqual(result.attempts[0]?.results, rows);
      const runtime = join(directory, "state-runtime");
      const log = await readFile(join(runtime, "runner-logs", "sweep-01.log"), "utf8");
      assert.match(log, /controller log/);
      const saved = JSON.parse(await readFile(join(runtime, "runner-result.json"), "utf8"));
      assert.equal(saved.status, "completed");
      assert.deepEqual(await readdir(join(directory, "state")), []);
      assert.equal(result.resultFile, join(runtime, "runner-result.json"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses the next sweep to resolve a designed land pause", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sweep-loop-host-"));
    try {
      const script = join(directory, "controller.cjs");
      const count = join(directory, "count");
      await writeFile(
        script,
        `const fs = require("node:fs");
const count = ${JSON.stringify(count)};
const attempt = fs.existsSync(count) ? Number(fs.readFileSync(count, "utf8")) + 1 : 1;
fs.writeFileSync(count, String(attempt));
const outcome = attempt === 1 ? "land-blocked" : "landed";
console.log("\\n[\\n" + JSON.stringify([{ identifier: "T-1", outcome }], null, 2) + "\\n");
`,
      );
      const result = await runSweepLoop({
        command: { program: process.execPath, args: [script] },
        cwd: directory,
        env: process.env,
        stateDirectory: join(directory, "state"),
        pauseMs: 1,
      });
      assert.equal(result.status, "completed");
      assert.equal(result.nextPage, false);
      assert.deepEqual(
        result.attempts.map((attempt) => attempt.results?.[0]?.outcome),
        ["land-blocked", "landed"],
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("marks a designed page pause for continuation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sweep-loop-host-"));
    try {
      const rows = [{ identifier: "T-1", outcome: "skipped-page" }];
      const result = await runSweepLoop({
        command: {
          program: process.execPath,
          args: [
            "-e",
            `console.log(${JSON.stringify(`\n[\n${JSON.stringify(rows, null, 2)}\n`)})`,
          ],
        },
        cwd: directory,
        env: process.env,
        stateDirectory: join(directory, "state"),
        maxSweeps: 1,
        pauseMs: 1,
      });
      assert.equal(result.status, "blocked");
      assert.equal(result.nextPage, true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a quality failure nonzero while requesting the next page", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sweep-loop-host-"));
    try {
      const rows = [{ identifier: "T-1", outcome: "quality-failed" }];
      const result = await runSweepLoop({
        command: {
          program: process.execPath,
          args: [
            "-e",
            `console.log(${JSON.stringify(`\n[\n${JSON.stringify(rows, null, 2)}\n`)})`,
          ],
        },
        cwd: directory,
        env: process.env,
        stateDirectory: join(directory, "state"),
        maxSweeps: 1,
        pauseMs: 1,
      });
      assert.equal(result.status, "failed");
      assert.equal(result.nextPage, true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("records command failure without inventing a result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sweep-loop-host-"));
    try {
      const result = await runSweepLoop({
        command: { program: process.execPath, args: ["-e", "process.exit(3)"] },
        cwd: directory,
        env: process.env,
        stateDirectory: join(directory, "state"),
        pauseMs: 1,
      });
      assert.equal(result.status, "failed");
      assert.equal(result.nextPage, false);
      assert.match(result.attempts[0]?.error ?? "", /exited 3/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
