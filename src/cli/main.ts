import { spawnSync } from "node:child_process";
import "../adapters/credential-vocabulary.ts";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

import { gitForge } from "../adapters/forge-git.js";
import { githubForge } from "../adapters/forge-github.js";
import { githubIssuesTracker, jiraTracker, linearTracker } from "../adapters/trackers.js";
import {
  claudeWorker,
  codexWorker,
  copilotWorker,
  cursorKeySlots,
  cursorWorker,
  httpWorker,
  type WorkerHttpFiles,
  type WorkerHttpIssueClient,
  type WorkerHttpToken,
} from "../adapters/workers.js";
import { createInstallationToken } from "../adapters/github-mint.js";
import { githubRepoFromUrl } from "../adapters/types.js";
import type { ForgeAdapter, LinearProgramTracker, RuntimeConnector, TrackerAdapter, WorkerAdapter } from "../adapters/types.js";
import { findConnector } from "../connectors/catalog.js";
import { runtimeFor, type RuntimeConnectorFactories } from "../adapters/runtime.js";
import { writeCredentialSummary } from "../engine/credential-log.js";
import { assertReferencedCredentials, credentialAuditFailed, formatCredentialAudit, inspectCredentials } from "../engine/credentials.js";
import { providerCredentialProbe } from "../adapters/credential-probes.js";
import { auditEligibility, deliver, deliveryExitCode, needsNextPage, repoCheckoutDir, ship, shipSweep, sweep, type TicketResult } from "../engine/loop.js";
export { validateStageReceipt, type StageVerifyInput } from "../engine/loop.js";
export type { StageVerificationReceipt } from "../adapters/types.js";
import { shipInvocationDeps } from "./ship-deps.js";
import { ghaDispatchFields, planDeliveryInvocation } from "./delivery-runtime.js";
import { defaultStatus, loadPack, workerKeyNames, type ProjectPack } from "../schema/pack.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function arg(name: string, argv: string[]): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function packPath(cwd: string): string {
  return resolve(cwd, "delivery-loop.yaml");
}

const managedSkillMarker = "delivery-loop-managed-skill:v2\n";
const canonicalSkills = [
  { name: "delivery-loop", source: "conduct/methodology" },
  { name: "delivery-loop-conduct", source: "conduct/conduct" },
  { name: "delivery-loop-design", source: "conduct/design" },
] as const;
// The v1 installer had no ownership marker; only its exact copied files may be removed safely.
const legacySkillHashes = {
  conduct: "07254da786e41e496ebf2a0d2415e1246bced801918d38d9b0beb79d3e6f30a0",
  methodology: "d77c523d30ea5a34c7d8ba51dc51d068b9d2b451ddd64eea5e4aecbb89f9eb3b",
} as const;

function lstatIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertDirectory(path: string): void {
  const info = lstatIfPresent(path);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) {
    throw new Error(`installer collision: ${path} must be a real directory`);
  }
}

function sourceFiles(source: string): string[] {
  return readdirSync(source).map((name) => {
    const path = resolve(source, name);
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`package skill source must contain regular files only: ${path}`);
    }
    return name;
  });
}

function assertSkillInstallable(target: string, source: string): void {
  const info = lstatIfPresent(target);
  if (info) {
    const marker = resolve(target, ".delivery-loop-managed");
    const markerInfo = lstatIfPresent(marker);
    if (!info.isDirectory() || info.isSymbolicLink() || !markerInfo?.isFile() ||
      markerInfo.isSymbolicLink() || readFileSync(marker, "utf8") !== managedSkillMarker) {
      throw new Error(`installer collision: refusing to replace unowned skill ${target}`);
    }
  }
  for (const name of sourceFiles(source)) {
    const destination = resolve(target, name);
    const destinationInfo = lstatIfPresent(destination);
    if (destinationInfo && (!destinationInfo.isFile() || destinationInfo.isSymbolicLink())) {
      throw new Error(`installer collision: refusing to replace unowned file ${destination}`);
    }
  }
}

function assertGeneratedSkillInstallable(target: string): void {
  const info = lstatIfPresent(target);
  if (!info) return;
  const marker = resolve(target, ".delivery-loop-managed");
  const markerInfo = lstatIfPresent(marker);
  if (!info.isDirectory() || info.isSymbolicLink() || !markerInfo?.isFile() ||
    markerInfo.isSymbolicLink() || readFileSync(marker, "utf8") !== managedSkillMarker) {
    throw new Error(`installer collision: refusing to replace unowned skill ${target}`);
  }
  const skill = lstatIfPresent(resolve(target, "SKILL.md"));
  if (skill && (!skill.isFile() || skill.isSymbolicLink())) {
    throw new Error(`installer collision: refusing to replace unowned file ${resolve(target, "SKILL.md")}`);
  }
}

function assertNativeSkillLink(path: string, target: string): void {
  const info = lstatIfPresent(path);
  if (!info) return;
  if (!info.isSymbolicLink() || resolve(dirname(path), readlinkSync(path)) !== target) {
    throw new Error(`installer collision: refusing to replace unowned skill path ${path}`);
  }
}

function assertLegacyAliasRemovable(path: string, hash: string): void {
  const info = lstatIfPresent(path);
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`installer collision: refusing to remove unowned legacy skill ${path}`);
  }
  const entries = readdirSync(path);
  const skill = resolve(path, "SKILL.md");
  const skillInfo = lstatIfPresent(skill);
  const actualHash = skillInfo?.isFile() && !skillInfo.isSymbolicLink()
    ? createHash("sha256").update(readFileSync(skill)).digest("hex")
    : "";
  if (entries.length !== 1 || entries[0] !== "SKILL.md" || actualHash !== hash) {
    throw new Error(`installer collision: refusing to remove unowned legacy skill ${path}`);
  }
}

function assertHarnessInstallable(dir: string): void {
  const directories = [
    ".agents", ".agents/skills", ".cursor", ".cursor/skills", ".cursor/rules",
    ".claude", ".claude/skills", ".github", ".github/workflows",
  ];
  for (const path of directories) assertDirectory(resolve(dir, path));

  for (const skill of canonicalSkills) {
    const source = resolve(packageRoot, skill.source);
    const target = resolve(dir, ".agents/skills", skill.name);
    assertSkillInstallable(target, source);
    for (const client of [".cursor", ".claude"]) {
      assertNativeSkillLink(resolve(dir, client, "skills", skill.name), target);
    }
  }
  assertLegacyAliasRemovable(resolve(dir, ".cursor/skills/conduct"), legacySkillHashes.conduct);
  assertLegacyAliasRemovable(resolve(dir, ".cursor/skills/methodology"), legacySkillHashes.methodology);
}

function installSkill(dir: string, name: string, source: string): void {
  const target = resolve(dir, ".agents/skills", name);
  mkdirSync(target, { recursive: true });
  for (const file of sourceFiles(source)) {
    copyFileSync(resolve(source, file), resolve(target, file));
  }
  writeFileSync(resolve(target, ".delivery-loop-managed"), managedSkillMarker);
}

function installNativeSkillLink(dir: string, client: string, name: string): void {
  const target = resolve(dir, ".agents/skills", name);
  const link = resolve(dir, client, "skills", name);
  if (lstatIfPresent(link)) return;
  const linkTarget = process.platform === "win32" ? target : relative(dirname(link), target);
  symlinkSync(linkTarget, link, process.platform === "win32" ? "junction" : "dir");
}

/** The runner installs the tag of the package that wrote the workflow. Clients do not install main. */
export function runnerWorkflowText(): string {
  const version = (JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as { version: string }).version;
  return readFileSync(resolve(packageRoot, "templates/runner.yml"), "utf8").replaceAll(
    "__DELIVERY_LOOP_REF__",
    `v${version}`,
  );
}

export function failForPolicyErrors(results: readonly { outcome: string }[]): void {
  if (results.some((result) => deliveryExitCode(result) !== 0)) process.exitCode = 1;
}

const PRACTICE_HEADING = "## Practice\n";
const TICKET_HEADING = "\n## Ticket\n";

/** The practice section of conduct. The always-on rule copies this text. */
export function practiceSection(conduct: string): string {
  const start = conduct.indexOf(PRACTICE_HEADING);
  const end = conduct.indexOf(TICKET_HEADING);
  if (start < 0 || end < start) throw new Error("conduct practice section missing");
  return conduct.slice(start + PRACTICE_HEADING.length, end).trim();
}

/** Cursor rule installed into a client. The body is the practice section. */
export function deliveryLoopRuleText(conduct: string): string {
  return [
    "---",
    "description: Delivery Loop v2 practice laws, copied from conduct. The engine owns orchestration and status writes.",
    "alwaysApply: true",
    "---",
    "",
    "# Delivery loop",
    "",
    practiceSection(conduct),
    "",
    "Follow the pinned v2 methodology and the client's own overlay. The client owns eligibility, product acceptance meaning, tracker settings, and deployment instructions. The engine is the only status writer. `audit` is read-only. `deliver` and intake `sweep` are explicit commands, not scheduled triggers. `ship`, `ship continue`, and `ship sweep` take the carried set from the stage plan and check approval before promote or continue. `ship sweep` is the hourly schedule and the `ship-continue` repository dispatch.",
    "",
    "Methodology is `conduct/methodology/SKILL.md`, installed as `.agents/skills/delivery-loop/SKILL.md`. This law is `conduct/conduct/SKILL.md`, installed as `.agents/skills/delivery-loop-conduct/SKILL.md`.",
    "",
  ].join("\n");
}

/** The runner reads `chain=true` and starts the page that loads this trunk. */
export function recordPageChain(results: readonly TicketResult[], output = process.env.GITHUB_OUTPUT): void {
  if (!output || !needsNextPage([...results])) return;
  appendFileSync(output, "chain=true\n");
}

function installHarnessFiles(dir: string): void {
  assertHarnessInstallable(dir);
  mkdirSync(resolve(dir, ".agents/skills"), { recursive: true });
  mkdirSync(resolve(dir, ".cursor/skills"), { recursive: true });
  mkdirSync(resolve(dir, ".claude/skills"), { recursive: true });
  for (const skill of canonicalSkills) {
    installSkill(dir, skill.name, resolve(packageRoot, skill.source));
    installNativeSkillLink(dir, ".cursor", skill.name);
    installNativeSkillLink(dir, ".claude", skill.name);
  }
  rmSync(resolve(dir, ".cursor/skills/conduct"), { recursive: true, force: true });
  rmSync(resolve(dir, ".cursor/skills/methodology"), { recursive: true, force: true });
  mkdirSync(resolve(dir, ".cursor/rules"), { recursive: true });
  writeFileSync(
    resolve(dir, ".cursor/rules/delivery-loop.mdc"),
    deliveryLoopRuleText(readFileSync(resolve(packageRoot, "conduct/conduct/SKILL.md"), "utf8")),
  );
  mkdirSync(resolve(dir, ".github/workflows"), { recursive: true });
  writeFileSync(resolve(dir, ".github/workflows/delivery-loop.yml"), runnerWorkflowText());
}

export function writeProject(dir: string, pack: ProjectPack): void {
  assertHarnessInstallable(dir);
  if (lstatIfPresent(packPath(dir))) {
    throw new Error(`installer collision: refusing to overwrite ${packPath(dir)}; use update`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "delivery-loop.yaml"), stringify(pack));
  const invariants = resolve(dir, pack.invariantsFile);
  if (!existsSync(invariants)) {
    mkdirSync(dirname(invariants), { recursive: true });
    writeFileSync(
      invariants,
      "# Invariants\n\n## example-rule\n\nA rule that must still be true after a change.\n",
    );
  }
  installHarnessFiles(dir);
}

export function installConnector(dir: string, name: string): void {
  const connector = findConnector(name);
  if (!connector) throw new Error(`Unknown connector: ${name}`);
  const path = packPath(dir);
  const packText = readFileSync(path, "utf8");
  const pack = loadPack(path);
  const skillDir = resolve(dir, ".agents/skills", name);
  for (const directory of [
    ".agents", ".agents/skills", ".cursor", ".cursor/skills", ".claude", ".claude/skills",
  ]) assertDirectory(resolve(dir, directory));
  assertGeneratedSkillInstallable(skillDir);
  for (const client of [".cursor", ".claude"]) {
    assertNativeSkillLink(resolve(dir, client, "skills", name), skillDir);
  }

  const mcpPath = resolve(dir, ".cursor/mcp.json");
  const mcpInfo = lstatIfPresent(mcpPath);
  if (mcpInfo && (!mcpInfo.isFile() || mcpInfo.isSymbolicLink())) {
    throw new Error(`installer collision: refusing to replace unowned MCP config ${mcpPath}`);
  }
  const mcp = mcpInfo
    ? JSON.parse(readFileSync(mcpPath, "utf8")) as Record<string, unknown>
    : {};
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) {
    throw new Error(`invalid MCP config: ${mcpPath}`);
  }
  const configuredServers = mcp.mcpServers;
  if (configuredServers !== undefined &&
    (!configuredServers || typeof configuredServers !== "object" || Array.isArray(configuredServers))) {
    throw new Error(`invalid MCP servers in ${mcpPath}`);
  }
  const servers = (configuredServers ?? {}) as Record<string, unknown>;
  const existingServer = servers[name];
  if (existingServer !== undefined) {
    if (!existingServer || typeof existingServer !== "object" || Array.isArray(existingServer) ||
      !Object.entries(connector.mcp).every(([key, value]) =>
        (existingServer as Record<string, unknown>)[key] === value)) {
      throw new Error(`installer collision: refusing to replace existing MCP server ${name}`);
    }
  }

  mkdirSync(skillDir, { recursive: true });
  writeFileSync(resolve(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${connector.summary}\n---\n\n${connector.skill}\n`);
  writeFileSync(resolve(skillDir, ".delivery-loop-managed"), managedSkillMarker);
  for (const client of [".cursor", ".claude"]) installNativeSkillLink(dir, client, name);
  if (existingServer === undefined) {
    mcp.mcpServers = { ...servers, [name]: connector.mcp };
    writeFileSync(mcpPath, `${JSON.stringify(mcp, null, 2)}\n`);
  }
  if (!pack.connectors.includes(name)) {
    const rawPack = parse(packText) as Record<string, unknown>;
    rawPack.connectors = [...pack.connectors, name];
    writeFileSync(path, stringify(rawPack));
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** Named owners come from the fetched trunk file. The working copy is not the allowlist. */
export function commitActorsFromTrustedRef(pack: ProjectPack): ProjectPack["commitActors"] {
  const trunk = pack.agent?.trunk ?? "main";
  const ref = `origin/${trunk}:delivery-loop.yaml`;
  const shown = spawnSync("git", ["show", ref], { cwd: process.cwd(), encoding: "utf8" });
  if (shown.status !== 0 || !shown.stdout?.trim()) {
    throw new Error(`commitActors must be read from ${ref}, not the working tree`);
  }
  const parsed = parse(shown.stdout) as { commitActors?: ProjectPack["commitActors"] };
  return parsed.commitActors ?? [];
}

function trackerFor(
  pack: ProjectPack,
  github?: { token: string; slot: "mint" | "gh-token" },
  installation?: ReturnType<typeof createInstallationToken>,
): TrackerAdapter & Partial<LinearProgramTracker> {
  if (pack.tracker === "linear") {
    return linearTracker({
      apiKey: requireEnv("LINEAR_API_KEY"),
      team: pack.linearTeam ?? "",
      intakeState: pack.status.intake,
    });
  }
  if (pack.tracker === "github") {
    const auth = github ?? { token: requireEnv("GH_TOKEN"), slot: "gh-token" as const };
    const minted = pack.identity === "mint" && installation;
    return githubIssuesTracker({
      token: auth.token,
      slot: auth.slot,
      repo: pack.githubRepo ?? "",
      intakeLabel: pack.status.intake,
      ...(minted
        ? {
            tokenNow: async () => (await installation.get()).token,
            reacquire: async () => {
              installation.invalidate();
              await installation.get();
              return true;
            },
          }
        : {}),
    });
  }
  if (!pack.jira) throw new Error("Jira tracker configuration is missing");
  return jiraTracker(pack.jira);
}

function openForge(pack: ProjectPack, withActors: boolean, step: string): {
  forge: ForgeAdapter;
  tokens: WorkerHttpToken;
  installation: ReturnType<typeof createInstallationToken>;
} {
  const checkoutDir = (repoUrl: string) => {
    const spec = pack.repos.find((repo) => repo.url === repoUrl);
    if (!spec) throw new Error(`No repository is configured for ${repoUrl}`);
    return repoCheckoutDir(process.cwd(), spec, pack);
  };
  // The generic Git forge relies on caller-configured remote auth; Actions credentials are not persisted in the checkout.
  const forgeToken = pack.forge === "git" || pack.identity === "mint" ? "" : requireEnv("GH_TOKEN");
  const installation = createInstallationToken({
    command: () => process.env.DELIVERY_LOOP_GITHUB_MINT?.trim() ?? "",
    fallbackToken: forgeToken,
    requireMint: pack.identity === "mint",
    step,
  });
  const forge =
    pack.forge === "git"
      ? gitForge({ cwd: process.cwd(), checkoutDir })
      : githubForge({
          token: forgeToken,
          installation,
          identity: pack.identity,
          step,
          repo: pack.githubRepo ?? `${githubRepoFromUrl(pack.repos[0].url).owner}/${githubRepoFromUrl(pack.repos[0].url).repo}`,
          ...(withActors ? { commitActors: commitActorsFromTrustedRef(pack) } : {}),
        });
  return {
    forge,
    installation,
    tokens: {
      mint: () => installation.get(),
      forge: () => pack.identity === "mint" ? installation.get() : { token: forgeToken, slot: "gh-token" },
      invalidate: () => installation.invalidate(),
    },
  };
}

export type AdapterConnectors = {
  /** A configured worker implementation, for connector kinds the CLI cannot build. */
  worker?: (pack: ProjectPack) => WorkerAdapter;
  /** A configured cloud/runtime implementation. */
  runtime?: RuntimeConnector;
  /** Additional runtime connector ids, keyed by the pack's runtime selection. */
  runtimeFactories?: RuntimeConnectorFactories;
};

export async function adaptersFor(
  pack: ProjectPack,
  step: string,
  connectors: AdapterConnectors = {},
): Promise<{
  tracker: TrackerAdapter & Partial<LinearProgramTracker>;
  worker: WorkerAdapter;
  forge: ForgeAdapter;
  runtime?: RuntimeConnector;
}> {
  assertReferencedCredentials(pack);
  const runtime =
    connectors.runtime ?? runtimeFor(pack.runtime, connectors.runtimeFactories);
  const { forge, tokens, installation } = openForge(pack, true, step);
  const github = pack.identity === "mint" ? await tokens.mint() : undefined;
  const tracker = trackerFor(pack, github, installation);
  const worker = workerFor(pack, tokens, forge, connectors.worker);
  return { tracker, worker, forge, ...(runtime ? { runtime } : {}) };
}

function httpTokens(explicit?: WorkerHttpToken): WorkerHttpToken {
  if (explicit) return explicit;
  const token = process.env.GH_TOKEN ?? "";
  const installation = createInstallationToken({
    command: () => process.env.DELIVERY_LOOP_GITHUB_MINT?.trim() ?? "",
    fallbackToken: token,
  });
  return {
    mint: () => installation.get(),
    forge: () => ({ token, slot: "gh-token" }),
    invalidate: () => installation.invalidate(),
  };
}

function issuesFromForge(forge: ForgeAdapter | undefined): WorkerHttpIssueClient | undefined {
  if (!forge?.createIssue || !forge.assignIssue || !forge.actorLogin) return undefined;
  const createIssue = forge.createIssue.bind(forge);
  const assignIssue = forge.assignIssue.bind(forge);
  const actorLogin = forge.actorLogin.bind(forge);
  return {
    open(input) {
      return createIssue({ ...input, endpoint: "worker-request-issue" });
    },
    assign(input) {
      return assignIssue({ ...input, endpoint: "worker-request-assign" });
    },
    actor() {
      return actorLogin();
    },
  };
}

function filesFromForge(forge: ForgeAdapter | undefined): WorkerHttpFiles | undefined {
  if (!forge?.writeTextFile || !forge.readTextFile) return undefined;
  const writeTextFile = forge.writeTextFile.bind(forge);
  const readTextFile = forge.readTextFile.bind(forge);
  return {
    write(input) {
      return writeTextFile({
        repo: input.repo,
        branch: input.branch,
        path: input.path,
        text: input.text,
        message: input.message ?? "record a pending worker result",
        endpoint: "worker-http-seed",
      });
    },
    read(input) {
      return readTextFile({ ...input, endpoint: "worker-http-status" });
    },
  };
}

function workerFor(
  pack: ProjectPack,
  tokens?: WorkerHttpToken,
  forge?: ForgeAdapter,
  connector?: (pack: ProjectPack) => WorkerAdapter,
): WorkerAdapter {
  if (connector) return connector(pack);
  if (pack.worker === "cursor") {
    const names = workerKeyNames(pack);
    const primary = process.env[names.primary];
    if (!primary?.trim()) throw new Error(`${names.primary} is required`);
    return cursorWorker({
      slots: cursorKeySlots(primary, process.env[names.fallback]),
      model: pack.workerModel,
      credentialEnvNames: [names.primary, names.fallback],
    });
  }
  if (pack.worker === "claude") return claudeWorker({ apiKey: requireEnv("ANTHROPIC_API_KEY") });
  if (pack.worker === "codex") return codexWorker({ apiKey: requireEnv("OPENAI_API_KEY") });
  if (pack.worker === "copilot") {
    const repo = pack.githubRepo ?? "";
    const [owner, name] = repo.split("/");
    return copilotWorker({ token: requireEnv("GH_TOKEN"), owner, repo: name });
  }
  if (pack.worker === "http") {
    return httpWorker({
      startUrl: pack.workerHttp?.startUrl ?? "",
      statusUrl: pack.workerHttp?.statusUrl ?? "",
      model: pack.workerModel,
      requireModelEcho: pack.workerHttp?.requireModelEcho,
      pollMs: pack.workerHttp?.pollMs,
      maxWaitMs: pack.workerHttp?.maxWaitMs,
      startHeaders: pack.workerHttp?.startHeaders,
      statusHeaders: pack.workerHttp?.statusHeaders,
      statusStore: pack.workerHttp?.statusStore,
      request: pack.workerHttp?.request,
      files: filesFromForge(forge),
      issues: issuesFromForge(forge),
      token: process.env.WORKER_HTTP_TOKEN,
      tokens: httpTokens(tokens),
    });
  }
  if (pack.worker === "devin") {
    throw new Error("worker devin needs a configured connector factory");
  }
  throw new Error(`worker ${pack.worker} is not a launcher`);
}

function dispatchOrRun(mode: string, argv: string[]): void {
  if (mode === "ship") {
    const packRunner = existsSync(packPath(process.cwd()))
      ? loadPack(packPath(process.cwd())).runner
      : undefined;
    const sweepMode = argv.includes("sweep");
    const continueMode = argv.includes("continue");
    const rest = argv.filter((item) => item !== "continue" && item !== "sweep");
    const shipAction = sweepMode ? "sweep" : continueMode ? "continue" : "ship";
    const plan = planDeliveryInvocation({
      insideHostedRunner: process.env.GITHUB_ACTIONS === "true",
      envRuntime: packRunner === "local" ? "local" : process.env.DELIVERY_LOOP_RUNTIME,
      mode: "ship",
      argv: rest,
      shipAction,
    });
    if (plan.runtime === "gha") {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!repo) throw new Error("GITHUB_REPOSITORY is required to dispatch the runner");
      const fields = ghaDispatchFields(plan);
      const result = spawnSync(
        "gh",
        ["workflow", "run", "delivery-loop.yml", "--repo", repo, ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`])],
        { stdio: "inherit" },
      );
      if (result.status !== 0) process.exit(result.status ?? 1);
      return;
    }
    const pack = loadPack(packPath(process.cwd()));
    const issue = plan.issue;
    const action = plan.shipAction ?? "ship";
    if (action === "ship" && !plan.shipAll && plan.issues.length === 0) throw new Error("ship needs a ticket id");
    const step = action === "sweep" ? "ship sweep" : "ship";
    const runShip = async () => {
    const runtime = runtimeFor(pack.runtime);
    await runtime?.refreshEnvironment?.(process.env);
    assertReferencedCredentials(pack);
    const opened = openForge(pack, false, step);
    const github = pack.identity === "mint" ? await opened.tokens.mint() : undefined;
    const deps = shipInvocationDeps(pack, process.cwd(), github, runtime);
    deps.ownerHeal = async (input) => {
      const side = pack.workerHttp?.statusStore ? openForge(pack, false, "ship") : undefined;
      const worker = workerFor(pack, side?.tokens, side?.forge);
      const started = await worker.start(input);
      const joined = await worker.join(started.runId);
      return { ...joined, runId: started.runId };
    };
    const run = action === "sweep"
      ? shipSweep(deps)
      : plan.shipAll
        ? ship(deps, undefined, action === "continue" ? "continue" : "ship", { mode: "all" })
        : (async () => {
            const ids = plan.issues.length > 0 ? plan.issues : issue ? [issue] : [];
            const lines: string[] = [];
            let exitCode = 0;
            let parked = false;
            let shipped = true;
            for (const id of ids) {
              const result = await ship(
                deps,
                id,
                action === "continue" ? "continue" : "ship",
                { mode: "ids", ids: action === "continue" ? ids : [id] },
              );
              lines.push(...result.lines);
              if (result.exitCode !== 0) exitCode = result.exitCode;
              if (result.parked) parked = true;
              if (result.shipped === false) shipped = false;
              if (exitCode !== 0) break;
            }
            return { exitCode, lines, parked, shipped: shipped && exitCode === 0 };
          })();
    return run.then(
      (result) => {
        for (const line of result.lines) console.log(line);
        if (result.exitCode !== 0) process.exitCode = result.exitCode;
        else if (result.parked) console.log("ship parked");
        else if (result.shipped !== false) console.log("shipped");
      },
      (err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      },
    ).finally(() => {
      writeCredentialSummary();
    });
    };
    runShip().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
    return;
  }
  const packRunner = existsSync(packPath(process.cwd()))
    ? loadPack(packPath(process.cwd())).runner
    : undefined;
  const plan = planDeliveryInvocation({
    insideHostedRunner: process.env.GITHUB_ACTIONS === "true",
    envRuntime: packRunner === "local" ? "local" : process.env.DELIVERY_LOOP_RUNTIME,
    mode,
    argv,
  });
  if (plan.runtime === "gha") {
    const repo = process.env.GITHUB_REPOSITORY;
    if (!repo) throw new Error("GITHUB_REPOSITORY is required to dispatch the runner");
    const fields = ghaDispatchFields(plan);
    const result = spawnSync(
      "gh",
      [
        "workflow",
        "run",
        "delivery-loop.yml",
        "--repo",
        repo,
        "--ref",
        process.env.DELIVERY_LOOP_GHA_REF ?? "main",
        ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) process.exit(result.status ?? 1);
    console.error(`[delivery-loop] runtime=gha (${plan.reason})`);
    return;
  }
  const pack = loadPack(packPath(process.cwd()));
  if (mode === "audit") {
    const runAudit = async () => {
      assertReferencedCredentials(pack);
      const credentials = await inspectCredentials({ pack, probe: providerCredentialProbe });
      const credentialText = formatCredentialAudit(credentials);
      if (credentialText) console.log(credentialText);
      if (credentialAuditFailed(credentials)) process.exitCode = 1;
      const github = pack.identity === "mint"
        ? await openForge(pack, false, "audit").tokens.mint()
        : undefined;
      const results = await auditEligibility({
        pack,
        tracker: trackerFor(pack, github),
        cwd: process.cwd(),
        project: plan.project,
      });
      console.log(JSON.stringify(results, null, 2));
      failForPolicyErrors(results);
    };
    runAudit()
      .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
    return;
  }
  const started = Number(
    process.env.DELIVERY_LOOP_PAGE_STARTED_MS || "",
  );
  const runLocal = async () => {
  const runtime = runtimeFor(pack.runtime);
  await runtime?.refreshEnvironment?.(process.env);
  const deps = {
    pack,
    ...(await adaptersFor(
      pack,
      mode === "sweep" ? "sweep" : "deliver",
      runtime ? { runtime } : {},
    )),
    cwd: process.cwd(),
    project: plan.project,
    pageStartedAtMs: Number.isFinite(started) && started > 0 ? started : null,
  };
  if (mode === "sweep") {
    return sweep(deps)
      .then((results) => {
        console.log(JSON.stringify(results, null, 2));
        recordPageChain(results);
        failForPolicyErrors(results);
      })
      .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      })
      .finally(() => {
        writeCredentialSummary();
      });
  }
  const issue = plan.issue;
  if (!issue) throw new Error("deliver needs a ticket id");
  const until = mode === "ground" ? "ground" : undefined;
  return deliver(deps, issue, until ? { until } : undefined)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      recordPageChain([result]);
      failForPolicyErrors([result]);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(() => {
      writeCredentialSummary();
    });
  };
  runLocal().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

function requiredArg(name: string, argv: string[]): string {
  const value = arg(name, argv)?.trim();
  if (!value) throw new Error(`init requires ${name}`);
  return value;
}

function jiraConfigFromArgs(argv: string[]): NonNullable<ProjectPack["jira"]> {
  const apiBaseUrl = requiredArg("--jira-api-base-url", argv);
  const authHeaderEnv = requiredArg("--jira-auth-header-env", argv);
  const intakeJql = requiredArg("--jira-intake-jql", argv);
  const approvalFieldId = requiredArg("--jira-approval-field-id", argv);
  let base: URL;
  try {
    base = new URL(apiBaseUrl);
  } catch {
    throw new Error("init requires --jira-api-base-url to be an HTTPS URL");
  }
  if (base.protocol !== "https:" || !base.host || base.username || base.password || base.search || base.hash) {
    throw new Error("init requires --jira-api-base-url to be HTTPS without credentials, query, or fragment");
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(authHeaderEnv)) {
    throw new Error("init requires --jira-auth-header-env to name an environment variable");
  }
  if (!intakeJql) throw new Error("init requires non-empty --jira-intake-jql");
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(approvalFieldId)) {
    throw new Error("init requires --jira-approval-field-id to be a Jira field ID");
  }
  return {
    apiBaseUrl: base.toString().replace(/\/$/, ""),
    authHeaderEnv,
    intakeJql,
    approvalFieldId,
  };
}

export function init(argv: string[]): void {
  const dir = arg("--dir", argv) ?? process.cwd();
  const trackerName = arg("--tracker", argv) ?? "github";
  if (!["linear", "github", "jira"].includes(trackerName)) {
    throw new Error("init --tracker must be linear, github, or jira");
  }
  const tracker = trackerName as ProjectPack["tracker"];
  const workerName = arg("--worker", argv) ?? "cursor";
  if (!["cursor", "claude", "codex", "copilot", "http"].includes(workerName)) {
    throw new Error("init --worker must be cursor, claude, codex, copilot, or http");
  }
  const worker = workerName as ProjectPack["worker"];
  const eligibilityMode = arg("--eligibility", argv);
  if (eligibilityMode !== "none" && eligibilityMode !== "command") {
    throw new Error("init requires --eligibility none or command");
  }
  const eligibility: ProjectPack["eligibility"] = eligibilityMode === "none"
    ? { mode: "none" }
    : { mode: "command", command: requiredArg("--eligibility-command", argv) };
  const jira = tracker === "jira" ? jiraConfigFromArgs(argv) : undefined;
  const repo = arg("--github-repo", argv) ?? "owner/repo";
  const trunk = arg("--trunk", argv) ?? "main";
  const url = arg("--repo-url", argv) ?? `https://github.com/${repo}`;
  const name = arg("--repo-name", argv) ?? repo.split("/").pop() ?? "app";
  const pack: ProjectPack = {
    schemaVersion: 2,
    tracker,
    worker,
    githubRepo: tracker === "github" ? repo : undefined,
    jira,
    linearTeam: arg("--linear-team", argv),
    repos: [{ name, url, trunk, packages: arg("--packages", argv)?.split(",") }],
    forge: "github",
    check: "workflow",
    runner: "gha",
    qualityCommand: arg("--quality", argv) ?? "npm test",
    qualityWorkflow: arg("--quality-workflow", argv) ?? "quality",
    invariantsFile: "invariants.md",
    eligibility,
    landingStrategy: "pull-request",
    promotionStages: [],
    status: {
      ...defaultStatus(),
      intake: tracker === "github" ? "todo" : "Todo",
      complete: "Complete",
    },
    connectors: [],
    workerHttp:
      worker === "http"
        ? {
            startUrl: arg("--worker-start", argv) ?? "http://127.0.0.1:9/start",
            statusUrl: arg("--worker-status", argv) ?? "http://127.0.0.1:9/status",
          }
        : undefined,
  };
  writeProject(dir, pack);
  console.log(`Installed delivery-loop in ${dir}`);
}

export function update(argv: string[]): void {
  const dir = arg("--dir", argv) ?? process.cwd();
  const yaml = readFileSync(packPath(dir), "utf8");
  const invariantsPath = resolve(dir, (parse(yaml) as ProjectPack).invariantsFile);
  const invariants = existsSync(invariantsPath) ? readFileSync(invariantsPath, "utf8") : "";
  installHarnessFiles(dir);
  if (readFileSync(packPath(dir), "utf8") !== yaml) {
    throw new Error("update changed delivery-loop.yaml");
  }
  if (invariants && readFileSync(invariantsPath, "utf8") !== invariants) {
    throw new Error("update changed invariants");
  }
  console.log("Updated skills and runner. Project file and invariants were left in place.");
}

const argv = process.argv.slice(2);
const command = argv[0];

const isCli = (process.argv[1] ?? "").endsWith("main.ts") || (process.argv[1] ?? "").endsWith("delivery-loop.js");
if (isCli) {
  // CLI configuration maps the hosted runner's identity into the neutral
  // engine variable. The engine never inspects provider-specific env names.
  if (!process.env.DELIVERY_LOOP_RUN_ID?.trim() && process.env.GITHUB_ACTIONS === "true") {
    const hostedRun = process.env.GITHUB_RUN_ID?.trim();
    if (hostedRun) process.env.DELIVERY_LOOP_RUN_ID = hostedRun;
  }
  if (command === "init") init(argv.slice(1));
  else if (command === "update") update(argv.slice(1));
  else if (command === "connector" && argv[1] === "add") {
    installConnector(arg("--dir", argv) ?? process.cwd(), argv[2]);
    console.log(`Added connector ${argv[2]}`);
  }   else if (command === "claim-emit") {
    const adapter = arg("--adapter", argv);
    const repo = arg("--repo", argv);
    const route = arg("--route", argv) ?? "/";
    const locator = arg("--locator", argv) ?? "";
    const out = arg("--out", argv);
    if (!adapter || !repo || !out || !["frame", "text", "packet", "primitives"].includes(adapter)) {
      console.error("Usage: delivery-loop claim-emit --adapter frame|text|packet|primitives --repo <repo> --out <file> [--route <route>] [--locator <id>] [--catalog <file>] [--source <file>] [--frame <file>]");
      process.exit(1);
    }
    const { emitClaims, writeClaimDocument } = await import("../quality/claim-emit.ts");
    const framePath = arg("--frame", argv);
    const frameLocator = locator || arg("--source", argv) || "";
    let frame: unknown = framePath ? JSON.parse(readFileSync(framePath, "utf8")) : undefined;
    if (adapter === "frame" && frame === undefined && /figma\.com\//i.test(frameLocator)) {
      const { fetchFigmaFrameJson } = await import("../quality/claim-adapters.ts");
      frame = await fetchFigmaFrameJson(frameLocator, process.env.FIGMA_ACCESS_TOKEN ?? "");
    }
    const document = emitClaims({
      adapter: adapter as "frame" | "text" | "packet" | "primitives",
      repo,
      route,
      locator: locator || arg("--source", argv) || arg("--catalog", argv) || repo,
      catalogPath: arg("--catalog", argv),
      sourcePath: arg("--source", argv),
      frame,
    });
    writeFileSync(out, writeClaimDocument(document));
    console.log(`claim-emit ${document.claims.length}`);
  } else if (command === "design-compare") {
    const repo = arg("--repo", argv);
    const sha = arg("--sha", argv);
    const claims = arg("--claims", argv);
    const captures = arg("--captures", argv);
    const traceOut = arg("--trace", argv);
    if (!repo || !sha || !claims || !captures || !traceOut) {
      console.error("Usage: delivery-loop design-compare --repo <repo> --sha <sha> --claims <file> --captures <file> --trace <file>");
      process.exit(1);
    }
    const { runDesignCompare } = await import("../quality/design-compare.ts");
    const captureRows = JSON.parse(readFileSync(captures, "utf8")) as { route: string; png: string; sha: string; painted: boolean; verdict?: "ok" | "fail"; saw?: string; text?: string }[];
    const sourceAdapter = arg("--adapter", argv);
    const sourcePath = arg("--source", argv);
    const catalogPath = arg("--catalog", argv);
    if (sourceAdapter && ["frame", "text", "packet", "primitives"].includes(sourceAdapter)) {
      const { emitClaims, emitDrift } = await import("../quality/claim-emit.ts");
      const { writeFailureTrace, failureTrace } = await import("../quality/failure-trace.ts");
      try {
        const locator = arg("--locator", argv) ?? sourcePath ?? catalogPath ?? repo;
        let frame: unknown;
        if (sourceAdapter === "frame") {
          if (sourcePath) frame = JSON.parse(readFileSync(sourcePath, "utf8"));
          else if (/figma\.com\//i.test(locator)) {
            const { fetchFigmaFrameJson } = await import("../quality/claim-adapters.ts");
            frame = await fetchFigmaFrameJson(locator, process.env.FIGMA_ACCESS_TOKEN ?? "");
          }
        }
        const regenerated = emitClaims({
          adapter: sourceAdapter as "frame" | "text" | "packet" | "primitives",
          repo,
          route: arg("--route", argv) ?? "/",
          locator,
          catalogPath,
          sourcePath: sourceAdapter === "frame" ? undefined : sourcePath,
          frame,
        });
        if (emitDrift(claims, regenerated)) {
          const trace = [failureTrace("design-compare", sourceAdapter as "frame" | "text" | "packet" | "primitives", "contract-drift", "design-claims", "committed emit", "regenerated emit", sha, repo)];
          writeFileSync(traceOut, writeFailureTrace(trace));
          console.error("contract-drift design-claims");
          process.exit(1);
        }
      } catch (error) {
        const trace = [failureTrace("design-compare", sourceAdapter as "frame" | "text" | "packet" | "primitives", "source-unreadable", "design-claims", "claim source", error instanceof Error ? error.message : "unreadable", sha, repo)];
        writeFileSync(traceOut, writeFailureTrace(trace));
        console.error(error instanceof Error ? error.message : "claim source unreadable");
        process.exit(1);
      }
    }
    const result = runDesignCompare({ repo, sha, claimsPath: claims, captures: captureRows });
    writeFileSync(traceOut, result.text);
    if (!result.ok) {
      for (const row of result.trace) console.error(`${row.reasonCode} ${row.claim}: expected ${row.expected}; actual ${row.actual}`);
      process.exit(1);
    }
    console.log("design-compare ok");
  } else if (command === "quality-trace") {
    const file = arg("--file", argv);
    if (!file) {
      console.error("Usage: delivery-loop quality-trace --file <file> [--empty] [--write --gate <gate> --adapter <adapter> --reason <code> --claim <claim> --expected <text> --actual <text> --sha <sha> --repo <repo>]");
      process.exit(1);
    }
    const { failureTrace, parseFailureTraceText, writeFailureTrace } = await import("../quality/failure-trace.ts");
    if (argv.includes("--empty")) {
      writeFileSync(file, writeFailureTrace([]));
      console.log("[]");
    } else if (argv.includes("--write")) {
      const record = failureTrace(
        arg("--gate", argv) as "openapi-drift",
        arg("--adapter", argv) as "openapi-emit",
        arg("--reason", argv) as "contract-drift",
        arg("--claim", argv) ?? "",
        arg("--expected", argv) ?? "",
        arg("--actual", argv) ?? "",
        arg("--sha", argv) ?? "",
        arg("--repo", argv) ?? "",
      );
      writeFileSync(file, writeFailureTrace([record]));
      console.log(JSON.stringify([record]));
    } else {
      const records = parseFailureTraceText(readFileSync(file, "utf8"));
      console.log(JSON.stringify(records));
    }
  } else if (command === "design-check") {
    const catalog = arg("--catalog", argv);
    const root = arg("--dir", argv) ?? process.cwd();
    if (!catalog) {
      console.error("Usage: delivery-loop design-check --catalog <file> [--dir <repo>]");
      process.exit(1);
    }
    const { runDesignCheck } = await import("../design/check.ts");
    const hits = runDesignCheck(root, catalog.startsWith("/") ? catalog : `${root}/${catalog}`);
    const traceOut = arg("--trace", argv);
    if (traceOut) {
      const { failureTrace, writeFailureTrace } = await import("../quality/failure-trace.ts");
      const sha = arg("--sha", argv) ?? "";
      const repo = arg("--repo", argv) ?? "";
      const records = hits.map((hit) => failureTrace("ui-primitives", "design-catalog", "claim-mismatch", `${hit.file}:${hit.line}`, "catalog", `${hit.kind} ${hit.value}`, sha, repo));
      writeFileSync(traceOut, writeFailureTrace(records));
    }
    if (hits.length) {
      for (const hit of hits) console.error(`${hit.file}:${hit.line}: ${hit.kind} ${hit.value}`);
      process.exit(1);
    }
    console.log("design-check ok");
  } else if (command === "sweep" || command === "audit" || command === "deliver" || command === "ground" || command === "ship") {
    dispatchOrRun(command === "deliver" ? "pipeline" : command, argv.slice(1));
  } else {
    console.error(
      "Usage: delivery-loop init|update|connector add <name>|design-check --catalog <file>|claim-emit|design-compare|quality-trace|audit|sweep|deliver <id>|ground <id>|ship [continue] <id>|ship sweep",
    );
    process.exit(command ? 1 : 0);
  }
}
