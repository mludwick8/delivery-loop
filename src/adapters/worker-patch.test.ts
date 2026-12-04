import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { stageWorkerPatch } from "./worker-patch.ts";

const patch = `diff --git a/.dl-handoff-probe.txt b/.dl-handoff-probe.txt
new file mode 100644
index 0000000..8c00b50
--- /dev/null
+++ b/.dl-handoff-probe.txt
@@ -0,0 +1 @@
+handoff probe
`;

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "delivery-loop-worker-patch-"));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(directory, "existing.txt"), "before\n");
  git("add", "existing.txt");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  return { directory, base, git };
}

it("stages the live-probe patch at the exact base for multiple clients", () => {
  for (const client of ["alpha", "beta"]) {
    const repo = repository();
    try {
      const result = stageWorkerPatch({
        ...repo,
        patch,
        maxBytes: 4096,
        allowsPath: (path) => path === ".dl-handoff-probe.txt",
      });
      assert.deepEqual(result.paths, [".dl-handoff-probe.txt"], client);
      assert.equal(readFileSync(join(repo.directory, result.paths[0]), "utf8"), "handoff probe\n");
      assert.equal(repo.git("diff", "--cached", "--name-only"), ".dl-handoff-probe.txt");
      assert.equal(repo.git("rev-parse", "HEAD"), repo.base);
    } finally {
      rmSync(repo.directory, { recursive: true, force: true });
    }
  }
});

it("rejects unsafe or stale patches without changing the checkout", () => {
  const repo = repository();
  try {
    const input = { ...repo, patch, maxBytes: 4096, allowsPath: () => true };
    const objectsBefore = repo.git("count-objects", "-v");
    assert.throws(() => stageWorkerPatch({ ...input, base: "a".repeat(40) }), /base/);
    assert.throws(() => stageWorkerPatch({ ...input, maxBytes: 1 }), /size/);
    assert.throws(() => stageWorkerPatch({ ...input, allowsPath: () => false }), /unauthorized/);
    assert.throws(() => stageWorkerPatch({ ...input, patch: "not a patch" }), /Git apply/);
    assert.throws(
      () => stageWorkerPatch({ ...input, patch: patch.replace("new file mode 100644", "new file mode 120000") }),
      /symlinks/,
    );
    assert.throws(
      () => stageWorkerPatch({ ...input, patch: patch.replaceAll(".dl-handoff-probe.txt", "../outside.txt") }),
      /Git apply/,
    );
    assert.equal(repo.git("status", "--porcelain"), "");
    assert.equal(repo.git("count-objects", "-v"), objectsBefore);
    writeFileSync(join(repo.directory, "unrelated.txt"), "keep\n");
    assert.throws(() => stageWorkerPatch(input), /clean checkout/);
    assert.equal(readFileSync(join(repo.directory, "unrelated.txt"), "utf8"), "keep\n");
  } finally {
    rmSync(repo.directory, { recursive: true, force: true });
  }
});

it("checks both sides of a rename against the client path policy", () => {
  const repo = repository();
  const rename = `diff --git a/existing.txt b/renamed.txt
similarity index 100%
rename from existing.txt
rename to renamed.txt
`;
  try {
    const input = { ...repo, patch: rename, maxBytes: 4096 };
    assert.throws(
      () => stageWorkerPatch({ ...input, allowsPath: (path) => path === "renamed.txt" }),
      /unauthorized/,
    );
    assert.equal(repo.git("status", "--porcelain"), "");
    const result = stageWorkerPatch({ ...input, allowsPath: () => true });
    assert.deepEqual(result.paths.sort(), ["existing.txt", "renamed.txt"]);
    assert.equal(readFileSync(join(repo.directory, "renamed.txt"), "utf8"), "before\n");
  } finally {
    rmSync(repo.directory, { recursive: true, force: true });
  }
});
