import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { githubForge } from "../adapters/forge-github.ts";
import { linearTracker } from "../adapters/trackers.ts";
import type { DeliveryState, ForgeAdapter, Ticket, TrackerAdapter, WorkerAdapter } from "../adapters/types.ts";
import type { ProjectPack } from "../schema/pack.ts";
import { figmaUrlsFromText, interpretDesignChecks, parseFigmaTarget, readFigmaFrame } from "./design-gate.ts";
import { retryKey } from "./retry.ts";
import { runTicket } from "./loop.ts";
import { handoffText } from "./packet.ts";

const FRAME = "https://www.figma.com/design/ABC123/Home?node-id=1-2";
const HEAD = "a".repeat(40);
const TOKEN_FILE = "src/tokens.scss";
const UI_CHECK = "npm run check:ui-primitives";

const pack: ProjectPack = {
  schemaVersion: 2,
  tracker: "linear",
  worker: "http",
  repos: [{ name: "admin-web", url: "https://github.com/acme/admin-web", trunk: "development" }],
  qualityCommand: "npm test",
  qualityWorkflow: "quality",
  invariantsFile: "invariants.md",
  eligibility: { mode: "none" },
  landingStrategy: "pull-request",
  promotionStages: [],
  status: { intake: "Todo", complete: "Dev Complete" },
  connectors: ["figma"],
  design: {
    figmaTokenEnv: "FIGMA_ACCESS_TOKEN",
    repos: [
      {
        name: "admin-web",
        check: UI_CHECK,
        checkName: "ui-primitives",
        tokenFile: TOKEN_FILE,
      },
    ],
  },
};

const invariants = "## charges-are-idempotent\n";

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "1",
    identifier: "QUI-1",
    title: "Home screen",
    body: "Lay out the home screen.",
    stateName: "Todo",
    labels: [],
    issueType: null,
    assigneeId: null,
    fieldValues: {},
    attachments: [],
    criteriaRevision: "a".repeat(64),
    blockedBy: [],
    comments: [],
    ...overrides,
  };
}

function order(extra: { designSource?: string; validation?: string[] } = {}): string {
  return handoffText((draft) => {
    draft.workOrder!.repos = ["admin-web"];
    draft.workOrder!.allowlist = ["admin-web/src/home.tsx"];
    draft.workOrder!.decision = "Compose the home screen from the existing primitives.";
    draft.workOrder!.symbols = ["admin-web/src/home.tsx#Home"];
    draft.workOrder!.stop = "One home screen remains.";
    draft.workOrder!.criteria = [
      { id: "home-screen", text: "Compose the home screen from existing primitives.", source: "Product acceptance" },
    ];
    if (extra.designSource) draft.designSource = extra.designSource;
    if (extra.validation) draft.workOrder!.validation.push(...extra.validation);
  });
}

function harness(text: string) {
  const comments: string[] = [];
  const prompts: string[] = [];
  let starts = 0;
  let merged = false;
  let deliveryState: DeliveryState = { schemaVersion: 2, markers: [], stageReceipts: [] };
  const tracker: TrackerAdapter = {
    kind: "linear",
    async listIntake() {
      return [ticket()];
    },
    async get(id) {
      return ticket({ identifier: id, comments: comments.map((body) => ({ body })) });
    },
    async comment(_id, body) {
      comments.push(body);
    },
    async setState() {},
    async addLabel() {},
    async removeLabel() {},
    stateStore: {
      async readDeliveryState() {
        return deliveryState;
      },
      async writeDeliveryState(_id, next) {
        deliveryState = next;
      },
    },
  };
  const worker: WorkerAdapter = {
    kind: "http",
    contractFor: () => ({ lease: "none", publication: "worker", scope: "test" }),
    async start(input) {
      starts += 1;
      prompts.push(input.prompt);
      return { runId: `run-${starts}` };
    },
    async join() {
      return { status: "finished", branch: "delivery/qui-1", head: "abc", text };
    },
  };
  const forge: ForgeAdapter = {
    async openPullRequest() {
      return {
        number: 4,
        url: "https://github.com/acme/admin-web/pull/4",
        headSha: HEAD,
        branch: "delivery/qui-1",
        created: true,
      };
    },
    async quality() {
      return { state: "success", detail: "quality success" };
    },
    async requestQualityRun() {
      return null;
    },
    async mergeability() {
      return { state: "clean", headSha: HEAD };
    },
    async updateBranch() {},
    async directLand({ expectedHeadSha }) { return expectedHeadSha; },
    async compare() {
      return "ahead";
    },
    async squashMerge() {
      merged = true;
      return "trunk";
    },
    async dispatch() {},
    async designCheck() {
      return { state: "success", detail: "ui-primitives success", headSha: "abc" };
    },
  };
  return {
    comments,
    prompts,
    starts: () => starts,
    merged: () => merged,
    deliveryState: () => deliveryState,
    deps: {
      pack,
      tracker,
      worker,
      forge,
      invariantsMarkdown: invariants,
      maxQualityPolls: 1,
      sleep: async () => {},
      report() {},
    },
  };
}

describe("design gate", () => {
  it("captures a Figma link that exists only on a Linear attachment", async () => {
    const attachment = "https://www.figma.com/design/FILEKEY/Settings?node-id=9-4";
    const comment = "https://www.figma.com/design/OTHER/Notes?node-id=2-2";
    let sawAttachments = false;
    const linear = linearTracker({
      apiKey: "k",
      team: "QUI",
      intakeState: "Todo",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string };
        sawAttachments = body.query.includes("attachments");
        return Response.json({
          data: {
            issues: {
              nodes: [
                {
                  id: "uuid",
                  identifier: "QUI-9",
                  title: "Settings",
                  description: "No frame in the description.",
                  state: { name: "Todo" },
                  labels: { nodes: [] },
                  comments: { nodes: [{ body: `frame ${comment}`, createdAt: "2026-01-02T00:00:00.000Z" }] },
                  inverseRelations: { nodes: [] },
                  attachments: { nodes: [{ url: attachment, title: "Settings" }] },
                },
              ],
            },
          },
        });
      },
    });
    const [found] = await linear.listIntake();
    assert.equal(sawAttachments, true);
    assert.ok(found.figmaUrls?.includes(attachment));
    assert.ok(found.figmaUrls?.includes(comment));
  });

  it("stops a ticket that names a Figma frame and omits Design source", async () => {
    const env = harness(order());
    env.deps.figmaToken = "fixture-token";
    env.deps.figmaFetch = async () =>
      Response.json({ nodes: { "1:2": { document: { id: "1:2", name: "Home frame", type: "FRAME" } } } });
    const result = await runTicket(env.deps, ticket({ body: `Use ${FRAME}` }));
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "design-source");
    assert.equal(env.starts(), 1);
    assert.equal(env.merged(), false);
  });

  it("stops a UI repo whose work order omits the UI check", async () => {
    const env = harness(order());
    const result = await runTicket(env.deps, ticket());
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "design-check");
    assert.match(env.comments.join("\n"), new RegExp(UI_CHECK));
    assert.equal(env.starts(), 1);
    assert.equal(env.merged(), false);
  });

  it("does not merge when the UI check on the pull request head is red", async () => {
    const root = mkdtempSync(join(tmpdir(), "design-token-"));
    mkdirSync(join(root, "admin-web/src"), { recursive: true });
    writeFileSync(join(root, "admin-web", TOKEN_FILE), "$brand: #ff6600;\n");
    const env = harness(order({ validation: [UI_CHECK] }));
    env.deps.cwd = root;
    env.deps.forge.designCheck = async () => ({
      state: "failure",
      detail: "ui-primitives failure",
      headSha: HEAD,
    });
    const healPrompts: string[] = [];
    env.deps.ownerHeal = async (input) => {
      healPrompts.push(input.prompt);
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(env.merged(), false);
    assert.notEqual(result.outcome, "landed");
    assert.match(healPrompts.join("\n"), /ui-primitives failure/);
    assert.match(healPrompts.join("\n"), /\$brand: #ff6600/);
    assert.match(healPrompts.join("\n"), new RegExp(TOKEN_FILE));
    const heal = env.deliveryState().markers.find((marker) => marker.kind === "owner-heal");
    const body = JSON.parse(heal?.body ?? "{}") as { key?: string };
    assert.equal(body.key, retryKey("design", "admin-web", "design-check"));
  });

  it("ignores a green UI check recorded on a different sha", async () => {
    const env = harness(order({ validation: [UI_CHECK] }));
    let merged = false;
    const forge = githubForge({
      token: "t",
      fetch: async (url, init) => {
        const href = String(url);
        if (href.includes(`/commits/${HEAD}/check-runs`)) {
          return Response.json({
            check_runs: [
              {
                name: "ui-primitives",
                status: "completed",
                conclusion: "success",
                head_sha: "b".repeat(40),
              },
            ],
          });
        }
        if (href.endsWith("/pulls") && init?.method === "POST") {
          return Response.json({
            number: 4,
            html_url: "https://github.com/acme/admin-web/pull/4",
            head: { sha: HEAD, ref: "delivery/qui-1" },
          });
        }
        if (href.includes("/actions/runs")) {
          return Response.json({
            workflow_runs: [
              {
                name: "quality",
                status: "completed",
                conclusion: "success",
                head_sha: HEAD,
                html_url: "https://example.test/run",
                created_at: "2026-01-01T00:00:00Z",
                path: ".github/workflows/quality.yml",
              },
            ],
          });
        }
        if (href.includes("/contents/.github/workflows/quality.yml")) {
          return Response.json({
            encoding: "base64",
            content: Buffer.from("name: quality\njobs:\n  quality:\n    steps:\n      - run: npm test\n").toString("base64"),
          });
        }
        if (href.includes("/compare/")) return Response.json({ status: "ahead" });
        if (href.endsWith("/pulls/4") && (init?.method ?? "GET") === "GET") {
          return Response.json({ mergeable_state: "clean", mergeable: true, head: { sha: HEAD } });
        }
        if (href.endsWith("/pulls/4/merge")) {
          merged = true;
          return Response.json({ sha: "c".repeat(40) });
        }
        return Response.json({});
      },
    });
    env.deps.forge = forge;
    const healPrompts: string[] = [];
    env.deps.ownerHeal = async (input) => {
      healPrompts.push(input.prompt);
      return '{"heal":"wait"}';
    };
    const result = await runTicket(env.deps, ticket());
    assert.equal(merged, false);
    assert.notEqual(result.outcome, "landed");
    assert.match(healPrompts.join("\n"), /stale design check ui-primitives/);
  });

  it("treats a design check on another sha as missing", () => {
    const probe = interpretDesignChecks(
      [{ name: "ui-primitives", status: "completed", conclusion: "success", headSha: "b".repeat(40) }],
      HEAD,
      "ui-primitives",
    );
    assert.equal(probe.state, "missing");
    assert.match(probe.detail, /stale design check ui-primitives/);
    assert.equal(probe.headSha, null);
  });

  it("stops before ground when a Figma frame is present and the token is absent", async () => {
    const previous = process.env.FIGMA_ACCESS_TOKEN;
    delete process.env.FIGMA_ACCESS_TOKEN;
    try {
      const env = harness(order({ designSource: FRAME }));
      env.deps.figmaToken = null;
      const result = await runTicket(env.deps, ticket({ body: `Use ${FRAME}` }));
      assert.equal(result.outcome, "missing-credential");
      assert.equal(result.detail, "figma");
      assert.match(env.comments.join("\n"), /missing-credential: figma/);
      assert.equal(env.starts(), 0);
    } finally {
      if (previous === undefined) delete process.env.FIGMA_ACCESS_TOKEN;
      else process.env.FIGMA_ACCESS_TOKEN = previous;
    }
  });

  it("stops before ground when the Figma file read is refused", async () => {
    const env = harness(order({ designSource: FRAME }));
    env.deps.figmaToken = "fixture-token";
    env.deps.figmaFetch = async () => new Response("forbidden", { status: 403 });
    const result = await runTicket(env.deps, ticket({ body: `Use ${FRAME}` }));
    assert.equal(result.outcome, "missing-credential");
    assert.equal(result.detail, "figma");
    assert.match(env.comments.join("\n"), /figma read failed: 403/);
    assert.match(env.comments.join("\n"), /Share the file with the account that owns FIGMA_ACCESS_TOKEN/);
    assert.equal(env.starts(), 0);
    assert.equal(env.merged(), false);
  });

  it("stops before ground when the Figma file is missing", async () => {
    const env = harness(order({ designSource: FRAME }));
    env.deps.figmaToken = "fixture-token";
    env.deps.figmaFetch = async () => Response.json({ message: "Not found" }, { status: 404 });
    const result = await runTicket(env.deps, ticket({ body: `Use ${FRAME}` }));
    assert.equal(result.outcome, "missing-credential");
    assert.equal(result.detail, "figma");
    assert.match(env.comments.join("\n"), /figma read failed: 404 Not found/);
    assert.match(env.comments.join("\n"), /Share the file with the account that owns FIGMA_ACCESS_TOKEN/);
    assert.equal(env.starts(), 0);
  });

  it("reports a Figma 400 as a rejected request and keeps the API reason", async () => {
    const env = harness(order({ designSource: FRAME }));
    env.deps.figmaToken = "fixture-token";
    env.deps.figmaFetch = async () => Response.json({ err: "Node id is invalid" }, { status: 400 });
    const result = await runTicket(env.deps, ticket({ body: `Use ${FRAME}` }));
    assert.equal(result.outcome, "invalid-packet");
    assert.equal(result.detail, "figma-request");
    assert.match(env.comments.join("\n"), /figma read failed: 400 Node id is invalid/);
    assert.equal(/Share the file/.test(env.comments.join("\n")), false);
    assert.equal(env.starts(), 0);
  });

  it("reads a markdown Figma link as node id 49:11", async () => {
    const frame = "https://www.figma.com/design/FILEKEY/Onboarding?node-id=49-11";
    const linked = `[${frame}](<${frame}>)`;
    const leaked = `${frame}](`;
    assert.deepEqual(figmaUrlsFromText(`${linked}\n${leaked}`), [frame]);
    assert.equal(parseFigmaTarget(linked)?.nodeId, "49:11");
    assert.equal(parseFigmaTarget(leaked)?.nodeId, "49:11");
    const urls: string[] = [];
    await readFigmaFrame(figmaUrlsFromText(linked)[0] ?? "", "fixture-token", async (url) => {
      urls.push(String(url));
      return Response.json({
        nodes: { "49:11": { document: { id: "49:11", name: "image 37", type: "RECTANGLE" } } },
      });
    });
    assert.deepEqual(urls, ["https://api.figma.com/v1/files/FILEKEY/nodes?ids=49%3A11"]);
  });

  it("reads an angle-bracket Figma link as node id 1:2", () => {
    const frame = "https://www.figma.com/design/FILEKEY/Home?node-id=1-2";
    const wrapped = `<${frame}>`;
    assert.deepEqual(figmaUrlsFromText(wrapped), [frame]);
    assert.equal(parseFigmaTarget(wrapped)?.nodeId, "1:2");
  });

  it("drops trailing punctuation and reads node-id 1-2 as 1:2", () => {
    const frame = "https://www.figma.com/design/FILEKEY/Home?node-id=1-2";
    for (const suffix of [")", "]", ">", ".", ",", ";", '"', "'", ").", "];", "]("]) {
      assert.deepEqual(figmaUrlsFromText(`See ${frame}${suffix} next`), [frame], suffix);
      assert.equal(parseFigmaTarget(`${frame}${suffix}`)?.nodeId, "1:2", suffix);
    }
  });

  it("puts the Figma frame and the read output in the repair prompt", async () => {
    const env = harness(order({ designSource: FRAME, validation: [UI_CHECK] }));
    env.deps.figmaToken = "fixture-token";
    env.deps.figmaFetch = async () =>
      Response.json({
        nodes: { "1:2": { document: { id: "1:2", name: "Home frame", type: "FRAME" } } },
      });
    env.deps.forge.quality = async () => ({ state: "failure", detail: "quality failure" });
    const result = await runTicket(env.deps, ticket({ figmaUrls: [FRAME], body: "No link in the body." }));
    assert.notEqual(result.outcome, "landed");
    const repair = env.prompts.filter((prompt) => prompt.includes("Fix that owner")).join("\n");
    assert.match(repair, /figma\.com\/design\/ABC123\/Home/);
    assert.match(repair, /Home frame/);
    assert.equal(repair.includes("fixture-token"), false);
  });
});
