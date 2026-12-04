import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** Stage an untrusted worker patch only in a clean, runner-owned checkout. */
export function stageWorkerPatch(input: {
  directory: string;
  base: string;
  patch: string;
  allowsPath: (path: string) => boolean;
  maxBytes: number;
}): { paths: string[] } {
  assert(/^[a-f0-9]{40}$/.test(input.base), "Expected a full base commit SHA");
  assert(
    Number.isSafeInteger(input.maxBytes) && input.maxBytes > 0 && input.maxBytes <= 16 * 1024 * 1024,
    "Expected a patch size limit between 1 byte and 16 MiB",
  );
  assert(
    typeof input.patch === "string" &&
      input.patch.length > 0 &&
      !input.patch.includes("\0") &&
      Buffer.byteLength(input.patch) <= input.maxBytes,
    "Worker patch is empty, invalid, or exceeds its size limit",
  );
  assert(typeof input.allowsPath === "function", "Expected a path policy");

  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  const git = (args: string[], options: { index?: string; objects?: string; alternate?: string; stdin?: string } = {}) => {
    const result = spawnSync("git", ["--literal-pathspecs", ...args], {
      cwd: input.directory,
      env: {
        ...environment,
        ...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
        ...(options.objects ? { GIT_OBJECT_DIRECTORY: options.objects } : {}),
        ...(options.alternate ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: options.alternate } : {}),
      },
      input: options.stdin,
      maxBuffer: Math.max(input.maxBytes * 2, 1024 * 1024),
      timeout: 30_000,
    });
    assert.equal(result.status, 0, `Git ${args[0]} failed while checking worker patch`);
    return result.stdout;
  };
  const unchanged = () => {
    assert.equal(git(["rev-parse", "--verify", "HEAD^{commit}"]).toString().trim(), input.base,
      "Worker patch base no longer matches the checkout");
    assert.equal(git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).length, 0,
      "Worker patch requires a clean checkout");
  };

  unchanged();
  const originalObjects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"])
    .toString("utf8").trim();
  assert(originalObjects && !originalObjects.includes(delimiter), "Cannot safely resolve the checkout's object directory");
  const temporary = mkdtempSync(join(tmpdir(), "delivery-loop-patch-index-"));
  const index = join(temporary, "index");
  const objects = join(temporary, "objects");
  try {
    // Validate in a separate index and object store before touching the checkout.
    mkdirSync(objects);
    const temporaryGit = { index, objects, alternate: originalObjects };
    git(["read-tree", input.base], temporaryGit);
    git(["apply", "--cached", "--check", "--", "-"], { ...temporaryGit, stdin: input.patch });
    git(["apply", "--cached", "--", "-"], { ...temporaryGit, stdin: input.patch });
    const names = git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", input.base], temporaryGit);
    const paths = names.toString("utf8").split("\0").filter(Boolean);
    assert(paths.length > 0 && paths.length <= 256, "Worker patch must change 1 to 256 paths");
    assert(
      paths.every((path) => !path.includes("\uFFFD") && input.allowsPath(path) === true),
      "Worker patch changes an unauthorized path",
    );
    const entries = git(["ls-files", "--stage", "-z", "--", ...paths], temporaryGit)
      .toString("utf8")
      .split("\0")
      .filter(Boolean);
    assert(
      entries.every((entry) => /^100(644|755) [a-f0-9]{40} 0\t/.test(entry)),
      "Worker patch may not introduce symlinks, submodules, or unmerged files",
    );
    const expectedTree = git(["write-tree"], temporaryGit).toString("utf8").trim();
    unchanged();
    git(["apply", "--check", "--index", "--", "-"], { stdin: input.patch });
    git(["apply", "--index", "--", "-"], { stdin: input.patch });
    assert.equal(git(["write-tree"]).toString("utf8").trim(), expectedTree,
      "Worker patch staged a different tree than the validated tree");
    return { paths };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
