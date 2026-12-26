import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type DesignCatalog = {
  tokenFile: string;
  roots: string[];
  extensions: string[];
  allowPathFragments: string[];
  forbidden: { kind: string; pattern: string }[];
  primitives: { name: string; file: string }[];
  baselineFile: string;
  flagAnyRawColor: boolean;
};

export type DesignHit = {
  file: string;
  line: number;
  kind: string;
  value: string;
  text: string;
};

const COLOR = /#(?:[0-9a-fA-F]{3,8})\b|0x[0-9a-fA-F]{6,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/g;

export function readCatalog(path: string): DesignCatalog {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DesignCatalog>;
  if (!raw.tokenFile || !Array.isArray(raw.roots) || !Array.isArray(raw.extensions) || !raw.baselineFile) {
    throw new Error(`${path} needs tokenFile, roots, extensions, and baselineFile`);
  }
  return {
    tokenFile: raw.tokenFile,
    roots: raw.roots,
    extensions: raw.extensions,
    allowPathFragments: raw.allowPathFragments ?? [],
    forbidden: raw.forbidden ?? [],
    primitives: raw.primitives ?? [],
    baselineFile: raw.baselineFile,
    flagAnyRawColor: raw.flagAnyRawColor === true,
  };
}

function walk(dir: string, root: string, extensions: string[], acc: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const next = join(dir, name);
    const stat = statSync(next);
    if (stat.isDirectory()) walk(next, root, extensions, acc);
    else if (extensions.some((ext) => name.endsWith(ext)) && !name.includes(".test.") && !name.includes(".spec.")) {
      acc.push(relative(root, next).replaceAll("\\", "/"));
    }
  }
}

function allowed(file: string, catalog: DesignCatalog): boolean {
  if (file === catalog.tokenFile) return true;
  return catalog.allowPathFragments.some((fragment) => file.includes(fragment));
}

function tokenColors(tokenText: string): Set<string> {
  return new Set((tokenText.match(COLOR) ?? []).map((value) => value.toLowerCase()));
}

export function designHits(root: string, catalog: DesignCatalog): DesignHit[] {
  const tokenPath = join(root, catalog.tokenFile);
  if (!existsSync(tokenPath)) throw new Error(`token file missing: ${catalog.tokenFile}`);
  const tokens = tokenColors(readFileSync(tokenPath, "utf8"));
  const files: string[] = [];
  for (const sourceRoot of catalog.roots) walk(join(root, sourceRoot), root, catalog.extensions, files);
  const hits: DesignHit[] = [];
  for (const file of files) {
    if (allowed(file, catalog)) continue;
    const lines = readFileSync(join(root, file), "utf8").split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      for (const color of line.match(COLOR) ?? []) {
        if (catalog.flagAnyRawColor || tokens.has(color.toLowerCase())) {
          hits.push({ file, line: index + 1, kind: "color", value: color, text: line.trim() });
        }
      }
      for (const rule of catalog.forbidden) {
        const match = line.match(new RegExp(rule.pattern));
        if (match) hits.push({ file, line: index + 1, kind: rule.kind, value: match[0], text: line.trim() });
      }
      for (const primitive of catalog.primitives) {
        if (file === primitive.file) continue;
        const declared = new RegExp(`(?:function|class|const)\\s+${primitive.name}\\b`);
        if (declared.test(line)) hits.push({ file, line: index + 1, kind: "primitive", value: primitive.name, text: line.trim() });
      }
    }
  }
  return hits;
}

export function hitsOutsideBaseline(hits: DesignHit[], baselineText: string): DesignHit[] {
  const baseline = new Set(
    baselineText.split("\n").map((line) => line.trim()).filter(Boolean),
  );
  return hits.filter((hit) => !baseline.has(`${hit.file}\t${hit.kind}\t${hit.value.toLowerCase()}\t${hit.text}`) && !baseline.has(`${hit.file}\t${hit.kind}\t${hit.value}\t${hit.text}`));
}

export function runDesignCheck(root: string, catalogPath: string): DesignHit[] {
  const catalog = readCatalog(catalogPath);
  const baselinePath = join(root, catalog.baselineFile);
  if (!existsSync(baselinePath)) throw new Error(`baseline missing: ${catalog.baselineFile}`);
  return hitsOutsideBaseline(designHits(root, catalog), readFileSync(baselinePath, "utf8"));
}
