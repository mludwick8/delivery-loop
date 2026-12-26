import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { hitsOutsideBaseline, runDesignCheck } from "./check.ts";

describe("design check", () => {
  it("fails a raw token color and passes the same color inside the token file", () => {
    const root = mkdtempSync(join(tmpdir(), "design-check-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "tokens.css"), ":root { --brand: #112233; }\n");
    writeFileSync(join(root, "src", "screen.css"), ".hero { color: #112233; }\n");
    writeFileSync(join(root, "baseline.txt"), "");
    const catalog = join(root, "catalog.json");
    writeFileSync(catalog, JSON.stringify({
      tokenFile: "tokens.css",
      roots: ["src"],
      extensions: [".css"],
      allowPathFragments: [],
      forbidden: [],
      primitives: [],
      baselineFile: "baseline.txt",
    }));
    const hits = runDesignCheck(root, catalog);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.file, "src/screen.css");
  });

  it("excuses a baseline line once, so a copy of it still fails", () => {
    const hit = { file: "src/a.tsx", line: 1, kind: "raw-control", value: "<button", text: "<button" };
    const copy = { ...hit, line: 9 };
    const listed = "src/a.tsx\traw-control\t<button\t<button\n";
    assert.deepEqual(hitsOutsideBaseline([hit, copy], listed), [copy]);
    assert.deepEqual(hitsOutsideBaseline([hit, copy], listed + listed), []);
  });

  it("fails when the catalog is missing", () => {
    assert.throws(() => runDesignCheck("/tmp", "/tmp/missing-design-catalog.json"));
  });

  it("passes a hit that the baseline already names and fails a forbidden pattern", () => {
    const root = mkdtempSync(join(tmpdir(), "design-check-base-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "tokens.css"), ":root { --brand: #112233; }\n");
    writeFileSync(join(root, "src", "screen.css"), ".hero { color: #112233; }\n.icon { color: Colors.red; }\n");
    writeFileSync(join(root, "baseline.txt"), "src/screen.css\tcolor\t#112233\t.hero { color: #112233; }\n");
    const catalog = join(root, "catalog.json");
    writeFileSync(catalog, JSON.stringify({
      tokenFile: "tokens.css",
      roots: ["src"],
      extensions: [".css"],
      allowPathFragments: [],
      forbidden: [{ kind: "material", pattern: "Colors\\.[A-Za-z]+" }],
      primitives: [],
      baselineFile: "baseline.txt",
    }));
    const hits = runDesignCheck(root, catalog);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.kind, "material");
    assert.equal(hits[0]?.value, "Colors.red");
  });
});
