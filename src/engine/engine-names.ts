import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SKIP_DIR = new Set(["node_modules", ".git", "dist"]);
const SCAN = /\.(ts|mjs|js|md|yml|yaml|json|sh|mdc)$/;

/** Files outside tests, CODEOWNERS, and the changelog that still name a client or a person. */
export function engineNameHits(root: string): string[] {
  const hits: string[] = [];
  function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIR.has(name)) continue;
      const path = join(dir, name);
      const info = statSync(path);
      if (info.isDirectory()) {
        walk(path);
        continue;
      }
      const rel = relative(root, path);
      if (rel.includes(".test.") || rel.endsWith("CODEOWNERS") || /changelog/i.test(rel)) continue;
      if (!SCAN.test(rel)) continue;
      const text = readFileSync(path, "utf8");
      const forbidden = String.fromCharCode(109, 97, 100, 109, 97, 120, 109, 101);
      if (text.toLowerCase().includes(forbidden)) hits.push(rel);
    }
  }
  walk(root);
  return hits;
}
