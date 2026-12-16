import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { DeliveryState, Ticket } from "../adapters/types.ts";
import type { ProjectPack } from "../schema/pack.ts";
import { landOwnerRepair, type LoopDeps } from "./loop.ts";

it("owns exact-SHA cold quality, landing and native release handoff for different clients", async () => {
  for (const client of ["alpha-api", "beta-web"])
    for (const mode of [
      "passed",
      "already-landed",
      "quality-fails",
      "dirty-quality",
      "trunk-moved",
      "requirements-moved",
      "policy-denied",
      "candidate-moved",
      "deadline",
      "no-change",
      "foreign-repo",
      "pull-request",
      "pull-request-behind",
      "pull-request-resolved-head",
      "pull-request-already-merged",
      "pull-request-quality-fails",
      "pull-request-branch-missing",
    ]) {
      const directory = mkdtempSync(join(tmpdir(), "owner-repair-contract-"));
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: directory,
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      try {
        git("init", "-b", "main");
        git("config", "user.email", "test@example.invalid");
        git("config", "user.name", "Test");
        writeFileSync(join(directory, "owner.txt"), "before\n");
        writeFileSync(join(directory, ".gitignore"), "node_modules/\n");
        git("add", ".");
        git("commit", "-m", "Base owner");
        const base = git("rev-parse", "HEAD");
        git("checkout", "-b", "owner-repair");
        writeFileSync(join(directory, "owner.txt"), "after\n");
        git("add", "owner.txt");
        git("commit", "-m", "Repair owner");
        const head = git("rev-parse", "HEAD");
        if (mode === "pull-request-resolved-head") {
          writeFileSync(join(directory, "owner.txt"), "after a branch update\n");
          git("add", "owner.txt");
          git("commit", "-m", "Move the repair branch");
        }
        const resolvedHead = git("rev-parse", "HEAD");
        git("checkout", "main");
        if (mode === "already-landed") git("merge", "--ff-only", "owner-repair");
        mkdirSync(join(directory, "node_modules"));
        writeFileSync(join(directory, "node_modules", "keep"), "shared dependencies\n");
        const repo = { name: client, url: `https://github.com/agnostic/${client}`, trunk: "main" };
        const pack: ProjectPack = {
          schemaVersion: 2,
          tracker: "github",
          worker: "http",
          repos: [repo],
          agent: { url: repo.url, trunk: repo.trunk },
          qualityCommand: "quality",
          qualityWorkflow: "quality",
          invariantsFile: "invariants.md",
          eligibility: { mode: "none" },
          landingStrategy: "fast-forward",
          promotionStages: [],
          status: { intake: "Todo", complete: "Dev Complete", hold: "Shaping" },
          connectors: [],
        };
        const ticket: Ticket = {
          id: "1",
          identifier: "TEST-1",
          title: "Repair",
          body: "",
          stateName: "Todo",
          labels: [],
          issueType: null,
          assigneeId: null,
          fieldValues: {},
          attachments: [],
          criteriaRevision: "a".repeat(64),
          blockedBy: [],
          comments: [],
        };
        const rows = [
          { repo: client, sha: base },
          { repo: "untouched-dependency", sha: "b".repeat(40) },
        ];
        const createdAt = new Date(0).toISOString();
        let state: DeliveryState = {
          schemaVersion: 2,
          markers: [
            { kind: "landed-commits", body: JSON.stringify(rows), createdAt },
            {
              kind: "land-resume",
              body: JSON.stringify({
                kind: "wait",
                hold: false,
                rows,
                declared: "Original acceptance",
                receipt: "Original receipt",
              }),
              createdAt,
            },
            { kind: "owner-repair-pending", body: "{}", createdAt },
            {
              kind: "owner-heal",
              body: JSON.stringify({ type: "promote-failed", attempt: "reserved" }),
              createdAt,
            },
          ],
          stageReceipts: [
            {
              stageId: "dev",
              target: "dev",
              outcome: "passed",
              reason: "Historical evidence",
              criteriaRevision: ticket.criteriaRevision,
              deployed: [rows[0]],
              criteria: [],
            },
          ],
        };
        let quality = 0,
          lands = 0,
          pulls = 0,
          merges = 0,
          updates = 0,
          lists = 0,
          mergeChecks = 0,
          writes = 0;
        const mergeSha = "f".repeat(40);
        const updatedHead = "1".repeat(40);
        const pullRequestRoute =
          mode === "pull-request" ||
          mode === "pull-request-behind" ||
          mode === "pull-request-resolved-head" ||
          mode === "pull-request-already-merged" ||
          mode === "pull-request-quality-fails" ||
          mode === "pull-request-branch-missing";
        let trunk =
          mode === "already-landed" ? head : mode === "trunk-moved" ? "c".repeat(40) : base;
        let branchHead = mode === "pull-request-resolved-head" ? resolvedHead : head;
        const originalState = structuredClone(state);
        const deps: LoopDeps = {
          pack,
          cwd: directory,
          report() {},
          ...(mode === "pull-request-quality-fails" ? { ciFixMax: 0 } : {}),
          async sleep() {},
          tracker: {
            kind: "github",
            async listIntake() {
              return [ticket];
            },
            async get() {
              return {
                ...ticket,
                criteriaRevision:
                  mode === "requirements-moved" ? "d".repeat(64) : ticket.criteriaRevision,
              };
            },
            async comment() {},
            async setState() {
              assert.fail("Landing is not completion");
            },
            async addLabel() {},
            async removeLabel() {},
            stateStore: {
              async readDeliveryState() {
                return structuredClone(state);
              },
              async writeDeliveryState(_id, value) {
                writes++;
                state = structuredClone(value);
              },
            },
          },
          worker: {
            kind: "http",
            contractFor: () => ({
              lease: "none",
              publication: mode === "pull-request-quality-fails" ? "runner" : "worker",
              scope: "test",
            }),
            async start() {
              assert.fail("Landing must not start another model");
            },
            async join() {
              assert.fail("Landing must not start another model");
            },
          },
          forge: {
            async compare() {
              assert.equal(quality, 1);
              return "ahead";
            },
            async directLand(input) {
              assert(!pullRequestRoute, "Pull-request landing must not fast-forward");
              assert.equal(quality, 1);
              assert.equal(input.expectedHeadSha, head);
              assert.equal(input.expectedBaseSha, base);
              lands++;
              git("update-ref", "refs/heads/main", head, base);
              trunk = head;
              return head;
            },
            async openPullRequest(input) {
              assert(pullRequestRoute, "Only the pull-request route opens a repair pull request");
              assert.notEqual(
                mode,
                "pull-request-already-merged",
                "An already merged repair must not open another pull request",
              );
              assert.equal(input.repoUrl, repo.url);
              assert.equal(input.title, "TEST-1: owner repair");
              assert.equal(input.body, "Owner repair for TEST-1 on `owner-repair`.");
              assert.equal(input.head, "owner-repair");
              assert.equal(input.base, "main");
              pulls++;
              return {
                number: 7,
                url: `${repo.url}/pull/7`,
                headSha: branchHead,
                branch: "owner-repair",
                created: true,
              };
            },
            async quality(input) {
              assert(pullRequestRoute, "Only the pull-request route reads a pull-request check");
              assert.equal(quality, 1, "Cold quality runs before the pull-request check");
              assert.equal(pulls, 1, "The check is read after the pull request opens");
              assert.equal(input.repoUrl, repo.url);
              const allowedHeads =
                mode === "pull-request-behind" ? [head, updatedHead] : [branchHead];
              assert(
                allowedHeads.includes(input.headSha),
                "The check is read on the resolved branch head",
              );
              assert.equal(input.workflow, pack.qualityWorkflow);
              return mode === "pull-request-quality-fails"
                ? { state: "failure" as const, detail: "owner repair check returned no" }
                : { state: "success" as const, detail: "owner repair check" };
            },
            async requestQualityRun() {
              assert.fail("A known pull-request check must not request another run");
            },
            async listPullRequests(input) {
              assert(pullRequestRoute, "Only the pull-request route lists repair pull requests");
              assert.equal(input.repoUrl, repo.url);
              assert.equal(input.head, "owner-repair");
              assert.equal(input.base, "main");
              lists++;
              return mode === "pull-request-already-merged"
                ? [
                    {
                      number: 7,
                      url: `${repo.url}/pull/7`,
                      headSha: head,
                      branch: "owner-repair",
                      base: "main",
                      state: "merged" as const,
                      mergedSha: mergeSha,
                    },
                  ]
                : [];
            },
            async mergeability(input) {
              assert(pullRequestRoute, "Only the pull-request route reads mergeability");
              assert.equal(input.repoUrl, repo.url);
              assert.equal(input.number, 7);
              mergeChecks++;
              if (mode === "pull-request-behind" && branchHead === head) {
                return { state: "behind" as const, headSha: head };
              }
              return { state: "clean" as const, headSha: branchHead };
            },
            async updateBranch(input) {
              assert.equal(mode, "pull-request-behind");
              assert.equal(input.repoUrl, repo.url);
              assert.equal(input.number, 7);
              assert.equal(input.expectedHeadSha, head);
              updates++;
              branchHead = updatedHead;
            },
            async squashMerge(input) {
              assert(pullRequestRoute, "Only the pull-request route merges a repair pull request");
              assert.notEqual(
                mode,
                "pull-request-already-merged",
                "An already merged repair must not merge again",
              );
              assert.equal(input.repoUrl, repo.url);
              assert.equal(input.number, 7);
              assert.equal(input.branch, "owner-repair");
              assert.equal(input.base, "main");
              assert.equal(input.headSha, branchHead, "The merge is pinned to the pull request head");
              merges++;
              trunk = mergeSha;
              return mergeSha;
            },
            async dispatch() {},
          },
          lookupHead(_url, branch) {
            if (branch === "main") return trunk;
            if (mode === "pull-request-branch-missing") return null;
            return mode === "candidate-moved" ? "e".repeat(40) : branchHead;
          },
          async validateOwnerRepair(input) {
            if (pullRequestRoute) assert.equal(input.candidate.head, branchHead);
            if (mode === "policy-denied") throw Error("Client policy denied repair");
          },
          runCommand(_command, cwd, env, timeout) {
            quality++;
            assert(cwd !== directory);
            assert(
              !existsSync(join(cwd, "node_modules")),
              "Quality must not inherit shared dependencies",
            );
            assert.equal(env?.CI, "true");
            assert(timeout && timeout <= 600_000);
            assert.equal(
              spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim(),
              branchHead,
            );
            if (mode === "dirty-quality") writeFileSync(join(cwd, "uncommitted.txt"), "unsafe");
            return { status: mode === "quality-fails" ? 1 : 0, stdout: "", stderr: "" };
          },
        };
        if (pullRequestRoute) pack.landingStrategy = "pull-request";
        const candidate = {
          repoUrl: mode === "foreign-repo" ? "https://github.com/other/repo" : repo.url,
          branch: "owner-repair",
          head: mode === "no-change" ? base : head,
        };
        const run = () =>
          landOwnerRepair(
            deps,
            ticket,
            candidate,
            base,
            Date.now() + (mode === "deadline" ? -1 : 60_000),
            "quality returned no",
          );
        const success =
          mode === "passed" ||
          mode === "already-landed" ||
          mode === "pull-request" ||
          mode === "pull-request-behind" ||
          mode === "pull-request-resolved-head" ||
          mode === "pull-request-already-merged";
        if (success) {
          await run();
          assert.equal(quality, mode === "pull-request-already-merged" ? 0 : 1);
          assert.equal(lands, mode === "passed" ? 1 : 0);
          assert.equal(
            pulls,
            mode === "pull-request" ||
              mode === "pull-request-behind" ||
              mode === "pull-request-resolved-head"
              ? 1
              : 0,
          );
          assert.equal(
            merges,
            mode === "pull-request" ||
              mode === "pull-request-behind" ||
              mode === "pull-request-resolved-head"
              ? 1
              : 0,
          );
          assert.equal(updates, mode === "pull-request-behind" ? 1 : 0);
          assert.equal(lists, pullRequestRoute ? 1 : 0);
          assert.equal(
            mergeChecks,
            mode === "pull-request-behind"
              ? 3
              : mode === "pull-request" || mode === "pull-request-resolved-head" ? 1 : 0,
          );
          assert.equal(writes, 1);
          const landed = JSON.parse(
            state.markers.find((marker) => marker.kind === "landed-commits")!.body,
          );
          const resume = JSON.parse(
            state.markers.find((marker) => marker.kind === "land-resume")!.body,
          );
          const landedSha =
            mode === "pull-request" ||
            mode === "pull-request-behind" ||
            mode === "pull-request-resolved-head" ||
            mode === "pull-request-already-merged"
              ? mergeSha
              : head;
          assert.deepEqual(landed, [{ repo: client, sha: landedSha }, rows[1]]);
          assert.deepEqual(resume.rows, landed);
          assert.equal(resume.kind, "wait");
          assert.equal(resume.declared, "Original acceptance");
          assert.equal(resume.receipt, "Original receipt");
          assert(!state.markers.some((marker) => marker.kind === "owner-repair-pending"));
          assert.deepEqual(state.stageReceipts, originalState.stageReceipts);
          assert.deepEqual(
            state.markers.find((marker) => marker.kind === "owner-heal"),
            originalState.markers.find((marker) => marker.kind === "owner-heal"),
          );
        } else {
          if (mode === "pull-request-branch-missing") {
            await assert.rejects(run, /Owner repair branch `owner-repair` is missing from/);
          } else {
            await assert.rejects(run);
          }
          assert.equal(lands, 0);
          assert.equal(merges, 0);
          assert.equal(updates, 0);
          assert.equal(mergeChecks, 0);
          assert.equal(lists, mode === "pull-request-quality-fails" ? 1 : 0);
          assert.equal(pulls, mode === "pull-request-quality-fails" ? 1 : 0);
          assert.equal(
            quality,
            mode === "quality-fails" ||
              mode === "dirty-quality" ||
              mode === "pull-request-quality-fails"
              ? 1
              : 0,
          );
          assert.equal(writes, 0);
          assert.deepEqual(state, originalState);
        }
        assert(
          existsSync(join(directory, "node_modules", "keep")),
          "Shared dependencies must remain untouched",
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
});
