import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { it } from "node:test";

const engineRoot = join(import.meta.dirname, "..");
const provider = /\b(?:linear|cursor|jira|github|devin|gha)\b/i;
const providerBranch = /(?:===|!==)\s*["'](?:devin|cursor|linear|jira|github|gha)["']/;

function engineSources(directory = join(engineRoot, "engine")): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return engineSources(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

function comments(source: string): string[] {
  return [...source.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g)].map((match) => match[0]);
}

it("keeps provider-specific behavior and commentary out of engine core", () => {
  for (const path of engineSources()) {
    const source = readFileSync(path, "utf8");
    const rel = relative(engineRoot, path);
    assert.doesNotMatch(source, providerBranch, `${rel} branches on a provider name`);
    for (const comment of comments(source)) {
      assert.doesNotMatch(comment, provider, `${rel} contains a provider-specific engine comment`);
    }
  }
});

it("keeps removed protocol terminology out of affected engine sources", () => {
  for (const name of ["devin-sdk.ts", "devin-worker.ts"]) {
    const source = readFileSync(join(engineRoot, "adapters", name), "utf8");
    assert.doesNotMatch(source, /jsonSchema|JSON Schema instruction/i, `${name} sends an output schema`);
    assert.doesNotMatch(source, /legacy recoverable|recoverable branch/i, `${name} retains legacy recovery`);
    assert.doesNotMatch(source, /SDK-to-REST|REST fallback/i, `${name} retains a REST fallback`);
  }
});