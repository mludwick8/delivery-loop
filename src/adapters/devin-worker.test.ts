import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { devinApi } from "./devin-api.ts";
import { devinWorker } from "./devin-worker.ts";
import { workerJournal } from "./worker-journal.ts";

const finality = (_output: () => unknown, stopReason = "end_turn") => ({
  turns: { run: async () => ({ stopReason }) },
  finalize: "Finalize the existing handoff",
});

it("uses the worker contract, persists binding before restart, and requires client acceptance", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-worker-")));
  const calls: string[] = [];
  let detail = "working";
  let children: string[] | undefined = [];
  let profile: { selection: string; profile_id: string } | undefined = { selection: "profile", profile_id: "read-only" };
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => {
      calls.push(init?.method ?? "GET");
      return Response.json({ session_id: "devin-1", status: "running", status_detail: detail,
        acus_consumed: 0.1, child_session_ids: children, security_profile: profile, devin_mode: "normal", structured_output: { text: "handoff" } });
    } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const, criteriaRevision: "revision-1", identifier: "TEST-1" };
  const binding = { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40),
    revision: "revision-1", identifier: input.identifier, phase: input.phase, actor: "runner-1", deadline: Date.now() + 60_000,
    profileId: "read-only", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 };
  let accepted = 0;
  const create = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "operation-1", maxRuntimeMs: 120_000,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "read-only", maxAcu: 1, schema: { type: "object" } }, binding }),
    accept: async (result) => {
      accepted++;
      assert.deepEqual(result.binding, binding);
      assert.equal(result.session.id, "devin-1");
      assert.equal(result.session.structuredOutput?.text, "handoff");
      return { status: "finished", text: "independently validated" };
    },
  });
  try {
    assert.equal(create().contractFor(input).publication, "runner");
    assert.equal(create().contractFor(input).lease, "atomic");
    await assert.rejects(create().start(input), /durable dispatch lease/);
    assert.deepEqual(calls, []);
    const started = await create().start({ ...input, onDispatch: async (id) => {
      assert.equal(id, "operation-1");
      assert.deepEqual(calls, []);
    } });
    assert.equal(started.runId, "operation-1");
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier })).status, "running");
    assert.equal(accepted, 0);
    children = undefined;
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier })).failure, "uncertain");
    children = ["devin-child"];
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier })).failure, "uncertain");
    assert.equal(accepted, 0);
    children = [];
    profile = undefined;
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier })).failure, "uncertain");
    profile = { selection: "profile", profile_id: "other" };
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier })).failure, "uncertain");
    profile = { selection: "profile", profile_id: "read-only" };
    detail = "waiting_for_user";
    assert.deepEqual(await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier }), { status: "finished", text: "independently validated" });
    assert.equal(accepted, 1);
    detail = "finished";
    assert.equal((await create().join(started.runId, { criteriaRevision: "changed" })).failure, "uncertain");
    assert.equal((await create().join(started.runId, { criteriaRevision: binding.revision, identifier: "TEST-2" })).failure, "uncertain");
    assert.equal(accepted, 1);
    assert.deepEqual(await create().join(started.runId, { criteriaRevision: binding.revision, identifier: binding.identifier }), { status: "finished", text: "independently validated" });
    assert.equal(accepted, 2);
    assert.deepEqual(calls, ["POST", "GET", "GET", "GET", "GET", "GET", "GET"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("never repeats a lost create or admits a mismatched binding", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-worker-")));
  let calls = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => { calls++; throw new Error("lost"); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const, criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const binding = { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: "r1", identifier: input.identifier, phase: input.phase, actor: "runner", deadline: Date.now() + 60_000,
    profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 };
  const make = (baseSha: string) => devinWorker({ api, journal: workerJournal(directory), newId: () => "one", maxRuntimeMs: 120_000,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} }, binding: { ...binding, baseSha } }),
    accept: async () => { throw new Error("must not accept"); },
  });
  try {
    await assert.rejects(make("bad").start(input), /binding/);
    assert.equal(calls, 0);
    let dispatched = false;
    const mismatch = devinWorker({ api, journal: workerJournal(directory), maxRuntimeMs: 120_000,
      ...finality(() => ({ text: "handoff" })),
      prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "other", maxAcu: 1, schema: {} }, binding }),
      accept: async () => { throw new Error("must not accept"); },
    });
    await assert.rejects(mismatch.start({ ...input, onDispatch: async () => { dispatched = true; } }), /binding/);
    assert.equal(dispatched, false);
    assert.equal(calls, 0);
    await assert.rejects(make(binding.baseSha).start(input), /outcome unknown/);
    assert.equal((await make(binding.baseSha).join("one")).failure, "uncertain");
    await assert.rejects(make(binding.baseSha).start(input), /reconcile before continuing/);
    assert.equal(calls, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("rejects invalid requests before writing the dispatch lease", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-worker-preflight-")));
  let dispatched = 0;
  let calls = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => { calls++; return Response.json({}); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => { dispatched++; } };
  const binding = { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: "r1",
    identifier: input.identifier, phase: input.phase, actor: "runner", deadline: Date.now() + 60_000,
    profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 120_000 };
  const make = (request: { prompt: string; repo: string; profileId: string; schema: Record<string, unknown> }, actualBinding = binding) =>
    devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
      ...finality(() => ({ text: "handoff" })),
      prepare: async () => ({ request, binding: actualBinding }), accept: async () => ({ status: "finished", text: "ok" }) });
  try {
    await assert.rejects(make({ prompt: "", repo: "acme/repo", profileId: "p", schema: {} }).start(input), /session request/);
    await assert.rejects(make({ prompt: "ground", repo: "acme/repo", profileId: "p", schema: {} }, { ...binding, actor: "x".repeat(5000) }).start(input), /binding/);
    assert.equal(dispatched, 0);
    assert.equal(calls, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("validates completed work even when cumulative usage exceeds the requested session limit", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-cumulative-usage-")));
  const calls: string[] = [];
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => {
      calls.push(init?.method ?? "GET");
      return Response.json({ session_id: "session-1", status: "running", status_detail: "finished",
        acus_consumed: 2.706, child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" }, structured_output: { text: "handoff" } });
    } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const binding = { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: "r1", identifier: "TEST-1",
    phase: input.phase, actor: "runner", deadline: Date.now() + 60_000, profileId: "p", providerRepo: "acme/repo", maxAcu: 2, maxRuntimeMs: 120_000 };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 2, schema: {} }, binding }),
    accept: async () => ({ status: "finished", text: "validated" }) });
  try {
    const run = await worker.start(input);
    assert.deepEqual(await worker.join(run.runId, { criteriaRevision: "r1", identifier: "TEST-1" }),
      { status: "finished", text: "validated" });
    assert.deepEqual(calls, ["POST", "GET"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("starts and joins a worker without an artificial ACU limit", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-no-acu-limit-")));
  let createBody: Record<string, unknown> | undefined;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => {
      if (init?.method === "POST") createBody = JSON.parse(String(init.body));
      return Response.json({ session_id: "session-1", status: "running", status_detail: "finished",
        acus_consumed: 0.1, child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" }, structured_output: { text: "handoff" } });
    } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const binding = { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: "r1", identifier: "TEST-1",
    phase: input.phase, actor: "runner", deadline: Date.now() + 60_000, profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 120_000 };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} }, binding }),
    accept: async () => ({ status: "finished", text: "validated" }) });
  try {
    const run = await worker.start(input);
    assert(createBody);
    assert.equal("max_acu_limit" in createBody, false);
    assert.deepEqual(await worker.join(run.runId, { criteriaRevision: "r1", identifier: "TEST-1" }),
      { status: "finished", text: "validated" });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("recovers a durably accepted build without repeating it and stops on a lost outcome", async () => {
  for (const mode of ["success", "lost"]) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-accept-once-")));
    let attempts = 0;
    let revalidations = 0;
    let candidateCurrent = true;
    let output = "candidate";
    let recoveredText = "candidate accepted";
    const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
      fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished",
        child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: output } }) });
    const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
      criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
    const deadline = Date.now() + 60_000;
    const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
      ...finality(() => ({ text: output })),
      prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
        binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
          identifier: input.identifier, phase: input.phase, actor: "runner", deadline,
          profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 } }),
      accept: async () => { attempts++; if (mode === "lost") throw new Error("response lost after candidate processing");
        return { status: "finished", text: "candidate accepted", branch: "work/one", head: "b".repeat(40) }; },
      recoverAccepted: async ({ receipt }) => {
        revalidations++;
        assert.equal(receipt.head, "b".repeat(40));
        if (!candidateCurrent) throw new Error("candidate moved");
        return { status: "finished", text: recoveredText, branch: "work/one", head: "b".repeat(40) };
      },
    });
    try {
      const run = await make().start(input);
      const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
      if (mode === "lost") {
        await assert.rejects(make().join(run.runId, context), /response lost/);
        assert.equal((await make().join(run.runId, context)).failure, "uncertain");
        assert.equal(revalidations, 0);
      } else {
        const first = await make().join(run.runId, context);
        assert.equal(first.status, "finished");
        assert.deepEqual(await make().join(run.runId, context), first);
        assert.equal(revalidations, 1);
        recoveredText = "different handoff";
        assert.equal((await make().join(run.runId, context)).failure, "uncertain");
        recoveredText = "candidate accepted";
        output = "changed after acceptance";
        assert.deepEqual(await make().join(run.runId, context), first);
        assert.equal(revalidations, 3);
        output = "candidate";
        candidateCurrent = false;
        await assert.rejects(make().join(run.runId, context), /candidate moved/);
        assert.equal(attempts, 1);
      }
      assert.equal(attempts, 1, mode);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});

it("replays a confirmed terminal build failure after restart", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-terminal-restart-")));
  let turns = 0;
  let accepted = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "candidate" } }) });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn", output: { text: "candidate" } }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "failed", failure: "terminal", text: "client policy rejected the handoff" }; },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const expected = { status: "failed", failure: "terminal", text: "client policy rejected the handoff" };
    assert.deepEqual(await make().join(run.runId, context), expected);
    assert.deepEqual(await make().join(run.runId, context), expected);
    assert.equal(turns, 1);
    assert.equal(accepted, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("bounds a large terminal failure before journaling it", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-terminal-large-")));
  let accepted = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "candidate" } }) });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => ({ stopReason: "end_turn", output: { text: "candidate" } }) },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => {
      accepted++;
      return {
        status: "failed",
        failure: "terminal",
        text: `${"a".repeat(65533)}😀${"z".repeat(100)}`,
      };
    },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const first = await make().join(run.runId, context);
    assert.equal(first.status, "failed");
    assert.equal(first.failure, "terminal");
    assert.equal(first.text, "a".repeat(65533));
    assert.equal(Buffer.byteLength(first.text), 65533);
    assert.deepEqual(await make().join(run.runId, context), first);
    assert.equal(accepted, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("reserves build acceptance before another runner can enter it", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-accept-race-")));
  let entered: () => void = () => {};
  let release: () => void = () => {};
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished",
      child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "candidate" } }) });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const deadline = Date.now() + 60_000;
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 120_000,
    ...finality(() => ({ text: "candidate" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline,
        profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 } }),
    accept: async () => { attempts++; entered(); await waiting; return { status: "finished", text: "accepted" }; },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const first = make().join(run.runId, context);
    await enteredPromise;
    assert.equal((await make().join(run.runId, context)).failure, "uncertain");
    release();
    assert.equal((await first).status, "finished");
    assert.equal(attempts, 1);
    assert.equal((await make().join(run.runId, context)).failure, "uncertain");
    assert.equal(attempts, 1);
  } finally { release(); rmSync(directory, { recursive: true, force: true }); }
});

it("preserves the deadline across restart and does not accept an expired session", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-deadline-")));
  let now = 1000;
  const calls: string[] = [];
  let accepted = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => { calls.push(init?.method ?? "GET");
      return Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" },
        acus_consumed: 0.1, structured_output: { text: "candidate" } }); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = (deadline: number) => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1",
    maxRuntimeMs: 1000, nowMs: () => now, ...finality(() => ({ text: "candidate" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline,
        profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "candidate" }; },
  });
  try {
    await assert.rejects(make(2001).start(input), /deadline/);
    const run = await make(2000).start(input);
    now = 2000;
    const result = await make(2000).join(run.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier });
    assert.equal(result.failure, "uncertain");
    assert.match(result.text, /deadline expired/);
    assert.deepEqual(calls, ["POST"]);
    assert.equal(accepted, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("propagates a terminal grounding failure that arrives at the deadline", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-ground-terminal-")));
  let now = 1000;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => now,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { now = 2000; return { status: "failed", failure: "terminal", text: "cancelled" }; } });
  try {
    const run = await worker.start(input);
    assert.deepEqual(await worker.join(run.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier }),
      { status: "failed", failure: "terminal", text: "cancelled" });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("recovers a saved receipt after the session exits or sleeps and the deadline passes", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finished-recovery-")));
  let now = 1000;
  let state = "running";
  let detail = "finished";
  let output = "handoff";
  let accepts = 0;
  let recoveries = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: state, status_detail: detail, child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: output } }) });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => now,
    ...finality(() => ({ text: output })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 1000 } }),
    accept: async () => { accepts++; return { status: "finished", text: "handoff", head: "b".repeat(40) }; },
    recoverAccepted: async ({ receipt }) => { recoveries++; return { status: "finished", text: "handoff", head: receipt.head }; },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    state = "suspended";
    detail = "inactivity";
    assert.equal((await make().join(run.runId, context)).status, "finished");
    assert.equal(accepts, 1);
    state = "running";
    detail = "finished";
    const first = await make().join(run.runId, context);
    assert.equal(first.status, "finished");
    now = 2500;
    state = "exit";
    assert.deepEqual(await make().join(run.runId, context), first);
    state = "suspended";
    detail = "inactivity";
    assert.deepEqual(await make().join(run.runId, context), first);
    output = "changed while suspended";
    assert.deepEqual(await make().join(run.runId, context), first);
    output = "handoff";
    detail = "usage_limit_exceeded";
    assert.deepEqual(await make().join(run.runId, context), first);
    assert.equal(accepts, 1);
    assert.equal(recoveries, 5);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("does not accept a candidate when finalization exceeds the deadline", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finalize-deadline-")));
  let now = 1000;
  let accepts = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }) });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => now,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 1000 } }),
    accept: async () => { accepts++; now = 2000; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    assert.equal((await make().join(run.runId, context)).failure, "uncertain");
    assert.equal((await make().join(run.runId, context)).failure, "uncertain");
    assert.equal(accepts, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("does not use grounding that finishes after its deadline", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-ground-deadline-")));
  let now = 1000;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => now,
    ...finality(() => ({ text: "handoff" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 1000 } }),
    accept: async () => { now = 2000; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    assert.equal((await worker.join(run.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier })).failure, "uncertain");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("keeps a running session with no progress detail in flight", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-running-no-detail-")));
  let turns = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: null, child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0, structured_output: null }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn", output: {} }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { throw new Error("must not accept"); },
  });
  try {
    const run = await worker.start(input);
    assert.deepEqual(await worker.join(run.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier }),
      { status: "running", text: "" });
    assert.equal(turns, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("fails closed without pre-finality structured output and never starts a native turn", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-no-rest-")));
  let turns = 0;
  let accepted = 0;
  let reads = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => { if (init?.method !== "POST") reads++; return Response.json({ session_id: "session-1", status: "running", status_detail: "waiting_for_user", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: null }); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn" }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "unexpected" }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const result = await worker.join(run.runId, context);
    assert.equal(result.failure, "uncertain");
    assert.match(result.text, /missing or invalid/);
    assert.equal(turns, 0);
    assert.equal(accepted, 0);
    assert.equal(reads, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("rejects a pre-snapshot finalization journal instead of reusing it", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-legacy-finality-")));
  let turns = 0;
  let accepted = 0;
  let reads = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => { if (init?.method !== "POST") reads++; return Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const journal = workerJournal(directory);
  const worker = devinWorker({ api, journal, newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn" }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    const saved = journal.lookup(run.runId);
    assert.equal(saved.state, "bound");
    journal.reserve(`${run.runId}-final`, "a".repeat(64), saved.binding);
    const result = await worker.join(run.runId, { criteriaRevision: input.criteriaRevision, identifier: input.identifier });
    assert.equal(result.failure, "uncertain");
    assert.match(result.text, /legacy finalization requires reconciliation/);
    assert.equal(turns, 0);
    assert.equal(reads, 0);
    assert.equal(accepted, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("does not retry a failed native finality turn through another transport", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-sdk-error-")));
  let turns = 0;
  let accepted = 0;
  let reads = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => { if (init?.method !== "POST") reads++; return Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; throw new Error("native transport unavailable"); } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    await assert.rejects(worker.join(run.runId, context), /native transport unavailable/);
    assert.equal(turns, 1);
    assert.equal(reads, 1);
    assert.equal(accepted, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("holds REST output until a native turn ends and never replays a non-final turn", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-required-")));
  let turns = 0;
  let accepted = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "waiting_for_user", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "cancelled", output: undefined }; } },
    finalize: ({ binding, session }) => {
      assert.equal(binding.identifier, "TEST-1");
      assert.equal(session.id, "session-1");
      return "Return the handoff without doing more work";
    },
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const first = await worker.join(run.runId, context);
    assert.equal(first.failure, "uncertain");
    assert.match(first.text, /cancelled/);
    assert.equal(accepted, 0);
    const second = await worker.join(run.runId, context);
    assert.equal(second.failure, "uncertain");
    assert.match(second.text, /outcome is unknown/);
    assert.equal(turns, 1);
    assert.equal(accepted, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("recovers a finalized ground handoff after the session exits", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-exit-")));
  let turns = 0;
  let accepted = 0;
  let state = "running";
  let detail: string | null = "finished";
  let output: Record<string, unknown> | null = { text: "handoff" };
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: state, status_detail: detail, child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: output }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn", output: { text: "handoff" } }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async ({ session }) => {
      accepted++;
      if (accepted === 1) throw new Error("response lost after finalization");
      return { status: "finished", text: String(session.structuredOutput?.text) };
    },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    await assert.rejects(worker.join(run.runId, context), /response lost/);
    state = "exit";
    detail = null;
    output = null;
    assert.deepEqual(await worker.join(run.runId, context), { status: "finished", text: "handoff" });
    assert.equal(turns, 1);
    assert.equal(accepted, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("bounds a finalization runner that ignores its abort signal", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-timeout-")));
  let turns = 0;
  let accepted = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: () => { turns++; return new Promise(() => {}); } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 1050,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    await assert.rejects(worker.join(run.runId, context), /timed out/);
    assert.equal((await worker.join(run.runId, context)).failure, "uncertain");
    assert.equal(turns, 1);
    assert.equal(accepted, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("ignores final-turn output and journals the pre-finality snapshot", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-output-")));
  let turns = 0;
  let accepted = 0;
  let reads = 0;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (_url, init) => { if (init?.method !== "POST") reads++; return Response.json({ session_id: "session-1", status: "running", status_detail: "finished", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: "handoff" } }); } });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn", output: { text: "different" } }; } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async ({ session }) => { accepted++; return { status: "finished", text: String(session.structuredOutput?.text) }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    assert.deepEqual(await worker.join(run.runId, context), { status: "finished", text: "handoff" });
    assert.deepEqual(await worker.join(run.runId, context), { status: "finished", text: "handoff" });
    assert.equal(turns, 1);
    assert.equal(accepted, 2);
    assert.equal(reads, 1, "finality and journal reuse must not re-read the session");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("reuses a stored finalization without re-evaluating a dynamic finalize callback", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-callback-")));
  let turns = 0;
  let accepted = 0;
  let finalizations = 0;
  let restOutput = "handoff";
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "waiting_for_user", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1, structured_output: { text: restOutput } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const worker = devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async () => { turns++; return { stopReason: "end_turn", output: { text: "handoff" } }; } },
    finalize: ({ session }) => {
      finalizations++;
      return `Finalize ${String(session.structuredOutput?.text)}`;
    },
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await worker.start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    assert.deepEqual(await worker.join(run.runId, context), { status: "finished", text: "handoff" });
    restOutput = "changed";
    assert.deepEqual(await worker.join(run.runId, context), { status: "finished", text: "handoff" });
    assert.equal(finalizations, 1);
    assert.equal(turns, 1);
    assert.equal(accepted, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("reuses a journaled end_turn finalization after restart", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-finality-restart-")));
  let turns = 0;
  let accepted = 0;
  let restOutput: string | null = "handoff";
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async () => Response.json({ session_id: "session-1", status: "running", status_detail: "waiting_for_user", child_session_ids: [],
      security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1,
      structured_output: restOutput === null ? null : { text: restOutput } }) });
  const input = { prompt: "ground", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "ground" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1", maxRuntimeMs: 1000, nowMs: () => 1000,
    turns: { run: async (request) => {
      turns++;
      assert.equal(request.sessionId, "session-1");
      assert.equal(request.prompt, "Finalize the existing handoff");
      assert.equal("schema" in request, false);
      assert(request.signal instanceof AbortSignal);
      return { stopReason: "end_turn", output: { text: "handoff" } };
    } },
    finalize: "Finalize the existing handoff",
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40), revision: input.criteriaRevision,
        identifier: input.identifier, phase: input.phase, actor: "runner", deadline: 2000,
        profileId: "p", providerRepo: "acme/repo", maxRuntimeMs: 1000 } }),
    accept: async () => { accepted++; return { status: "finished", text: "handoff" }; },
  });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    assert.deepEqual(await make().join(run.runId, context), { status: "finished", text: "handoff" });
    restOutput = null;
    assert.deepEqual(await make().join(run.runId, context), { status: "finished", text: "handoff" });
    assert.equal(turns, 1);
    assert.equal(accepted, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("repairs a rejected candidate once and accepts the changed output", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-repair-")));
  let repairs = 0;
  const acceptances: string[] = [];
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (url, init) => {
      if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/messages")) {
        repairs++;
        assert.deepEqual(JSON.parse(String(init?.body)).message, "fix the failing check");
        return Response.json({ session_id: "session-1", status: "running", status_detail: "working",
          child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" },
          acus_consumed: 0.1, structured_output: { text: "candidate" } });
      }
      return Response.json({ session_id: "session-1", status: "running", status_detail: "finished",
        child_session_ids: [], security_profile: { selection: "profile", profile_id: "p" },
        acus_consumed: 0.1, structured_output: { text: "candidate", repair: repairs } });
    } });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const deadline = Date.now() + 60_000;
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1",
    maxRuntimeMs: 120_000, maxCandidateRepairs: 1, ...finality(() => ({ text: "candidate" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40),
        revision: input.criteriaRevision, identifier: input.identifier, phase: input.phase,
        actor: "runner", deadline, profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 } }),
    accept: async ({ session }) => {
      acceptances.push(JSON.stringify(session.structuredOutput));
      if (acceptances.length === 1)
        return { status: "failed", failure: "repair", text: "Candidate quality failed with exit 2.",
          repair: "fix the failing check" };
      return { status: "finished", text: "accepted" };
    } });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    const first = await make().join(run.runId, context);
    assert.equal(first.status, "running");
    assert.equal(repairs, 1);
    const second = await make().join(run.runId, context);
    assert.equal(second.status, "finished");
    assert.equal(acceptances.length, 2);
    assert.notEqual(acceptances[0], acceptances[1], "the repaired output is a new acceptance");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("fails a repair that finishes without a changed output after it was seen working", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-repair-stale-")));
  let messages = 0;
  let detail = "finished";
  let acceptances = 0;
  const session = (statusDetail: string) => Response.json({ session_id: "session-1", status: "running",
    status_detail: statusDetail, child_session_ids: [],
    security_profile: { selection: "profile", profile_id: "p" }, acus_consumed: 0.1,
    structured_output: { text: "candidate" } });
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test", timeoutMs: 1000,
    fetch: async (url, init) => {
      if ((init?.method ?? "GET") === "POST" && String(url).endsWith("/messages")) {
        messages++;
        return session("working");
      }
      return session(detail);
    } });
  const input = { prompt: "build", repoUrl: "https://github.com/acme/repo", baseRef: "main", phase: "build" as const,
    criteriaRevision: "r1", identifier: "TEST-1", onDispatch: async () => {} };
  const deadline = Date.now() + 60_000;
  const make = () => devinWorker({ api, journal: workerJournal(directory), newId: () => "op-1",
    maxRuntimeMs: 120_000, maxCandidateRepairs: 1, ...finality(() => ({ text: "candidate" })),
    prepare: async () => ({ request: { prompt: input.prompt, repo: "acme/repo", profileId: "p", maxAcu: 1, schema: {} },
      binding: { repoUrl: input.repoUrl, baseRef: input.baseRef, baseSha: "a".repeat(40),
        revision: input.criteriaRevision, identifier: input.identifier, phase: input.phase,
        actor: "runner", deadline, profileId: "p", providerRepo: "acme/repo", maxAcu: 1, maxRuntimeMs: 120_000 } }),
    accept: async () => {
      acceptances++;
      return { status: "failed", failure: "repair", text: "Candidate quality failed with exit 2.",
        repair: "fix the failing check" };
    } });
  try {
    const run = await make().start(input);
    const context = { criteriaRevision: input.criteriaRevision, identifier: input.identifier };
    assert.equal((await make().join(run.runId, context)).status, "running");
    assert.equal(messages, 1);
    detail = "working";
    assert.equal((await make().join(run.runId, context)).status, "running");
    detail = "finished";
    const finished = await make().join(run.runId, context);
    assert.equal(finished.status, "failed");
    assert.equal(finished.failure, "terminal");
    assert.match(finished.text, /without changing its structured output/);
    assert.equal(acceptances, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
