import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { devinApi, DevinApiError, type DevinCreateRequest } from "./devin-api.ts";
import { workerJournal } from "./worker-journal.ts";

const response = {
  session_id: "session-1", status: "running", status_detail: "waiting_for_user",
  devin_mode: "normal", structured_output: { base_sha: "a".repeat(40), patch: "candidate" }, acus_consumed: 0.5,
  security_profile: { selection: "profile", profile_id: "read-only" },
};
const request = { prompt: "Investigate", repo: "example/repo", profileId: "read-only", maxAcu: 1, schema: { type: "object" } };

async function createWithJournal(api: ReturnType<typeof devinApi>, options: DevinCreateRequest) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-api-create-")));
  try {
    return await api.createOnce(options, { id: "test-operation", binding: "test-binding", journal: workerJournal(directory) });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it("creates and reads a scoped session without claiming model identity or proof", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const api = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(response);
    },
  });
  assert.equal("create" in api, false);
  const created = await createWithJournal(api, request);
  const rotated = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "other", timeoutMs: 1000 });
  const different = devinApi({ baseUrl: "https://devin.example", organization: "org-2", token: "test-token", timeoutMs: 1000 });
  assert.equal(api.leaseScope, rotated.leaseScope);
  assert.notEqual(api.leaseScope, different.leaseScope);
  const tag = api.operationTag("test-operation");
  assert.match(tag, /^delivery-loop-[a-f0-9]{64}$/);
  assert.equal(tag, rotated.operationTag("test-operation"));
  assert.notEqual(tag, different.operationTag("test-operation"));
  assert.notEqual(tag, api.operationTag("another-operation"));
  assert.throws(() => api.operationTag("../bad"), /operation ID/);
  assert.equal(created.sessionId, "session-1");
  const loaded = await api.get(created.sessionId);
  assert.equal(loaded.id, created.sessionId);
  assert.equal(loaded.mode, "normal");
  assert.equal(loaded.childSessionIds, null);
  assert.deepEqual(loaded.securityProfile, { selection: "profile", profileId: "read-only" });
  assert.equal(loaded.detail, "waiting_for_user");
  assert.deepEqual(loaded.structuredOutput, response.structured_output);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://devin.example/v3/organizations/org-1/sessions");
  assert.equal(calls[0].init?.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    prompt: "Investigate", repos: ["example/repo"], max_acu_limit: 1, memory_enabled: false,
    secret_ids: [], knowledge_ids: [],
    security_profile: { profile_id: "read-only" }, structured_output_required: true,
    structured_output_schema: { type: "object" }, tags: [tag],
  });
});

it("uploads runner evidence bytes and binds the attachment URL to the session", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const api = devinApi({
    baseUrl: "https://devin.example",
    organization: "org-1",
    token: "test-token",
    timeoutMs: 1000,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/attachments")) {
        assert.equal(init?.method, "POST");
        assert(init?.body instanceof FormData);
        const file = init.body.get("file");
        assert(file instanceof Blob);
        assert.equal(file.size, 5);
        return Response.json({
          attachment_id: "attachment-1",
          name: "evidence.txt",
          url: "https://devin.example/attachments/attachment-1/evidence.txt",
        });
      }
      return Response.json(response);
    },
  });
  const uploaded = await api.uploadAttachment({
    name: "evidence.txt",
    bytes: new TextEncoder().encode("hello"),
    contentType: "text/plain",
  });
  assert.deepEqual(uploaded, {
    id: "attachment-1",
    name: "evidence.txt",
    url: "https://devin.example/attachments/attachment-1/evidence.txt",
  });
  await createWithJournal(api, { ...request, attachmentUrls: [uploaded.url] });
  const create = calls.find((call) => call.url.endsWith("/sessions"));
  assert(create);
  assert.deepEqual(JSON.parse(String(create.init?.body)).attachment_urls, [uploaded.url]);
  await assert.rejects(
    api.uploadAttachment({ name: "empty", bytes: new Uint8Array() }),
    /Invalid Devin attachment upload/,
  );
  await assert.rejects(
    createWithJournal(api, { ...request, attachmentUrls: ["bad\nurl"] }),
    /session request/,
  );
});

it("omits the ACU limit when none is configured", async () => {
  let sent: Record<string, unknown> | undefined;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async (_url, init) => { sent = JSON.parse(String(init?.body)); return Response.json(response); } });
  const { maxAcu: _limit, ...uncapped } = request;
  await createWithJournal(api, uncapped);
  assert(sent);
  assert.equal("max_acu_limit" in sent, false);
});

it("never retries an uncertain create and never exposes response or credential text", async () => {
  let calls = 0;
  const api = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => { calls++; throw new Error("test-token in transport error"); },
  });
  await assert.rejects(createWithJournal(api, request), (error: unknown) =>
    error instanceof DevinApiError && error.operation === "create" && error.status === null && error.outcomeUnknown && !error.message.includes("test-token"));
  assert.equal(calls, 1);
});

it("bounds response bytes and treats failed create responses as uncertain", async () => {
  let calls = 0;
  const api = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => { calls++; return new Response("x".repeat(1024 * 1024 + 1)); },
  });
  await assert.rejects(createWithJournal(api, request), (error: unknown) => error instanceof DevinApiError && error.outcomeUnknown);
  assert.equal(calls, 1);
  const rejected = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => new Response("test-token", { status: 500 }),
  });
  await assert.rejects(createWithJournal(rejected, request), (error: unknown) =>
    error instanceof DevinApiError && error.status === 500 && error.outcomeUnknown && !error.message.includes("test-token"));
});

it("rejects invalid configuration, mismatched sessions, and unrecognized states", async () => {
  assert.throws(() => devinApi({ baseUrl: "http://devin.example", organization: "org-1", token: "x", timeoutMs: 1000 }), /configuration/);
  const api = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => Response.json(response),
  });
  await assert.rejects(createWithJournal(api, { ...request, maxAcu: 0 }), /session request/);
  await assert.rejects(api.get("other"), /different session/);
  await assert.rejects(api.get("../session"), /session ID/);
  const invalid = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => Response.json({ ...response, status: "invented" }),
  });
  await assert.rejects(invalid.get("session-1"), (error: unknown) => error instanceof DevinApiError && error.status === null);
});

it("recovers a bound session and refuses duplicate or uncertain creates", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-create-once-")));
  let calls = 0;
  let release: (value: Response) => void = () => assert.fail("fetch not started");
  const api = devinApi({
    baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async () => {
      calls++;
      return new Promise<Response>((resolve) => { release = resolve; });
    },
  });
  try {
    const journal = workerJournal(directory);
    const context = { id: "operation-1", binding: "repo base revision phase actor", journal };
    await assert.rejects(api.createOnce({ ...request, maxAcu: 0 }, context), /session request/);
    assert.deepEqual(readdirSync(directory), []);
    const first = api.createOnce(request, context);
    await assert.rejects(api.createOnce(request, context), /outcome is unknown/);
    assert.equal(calls, 1);
    release(Response.json(response));
    assert.deepEqual(await first, { sessionId: "session-1", created: true });
    assert.deepEqual(await api.createOnce(request, { ...context, journal: workerJournal(directory) }), {
      sessionId: "session-1", created: false,
    });
    await assert.rejects(api.createOnce({ ...request, prompt: "changed" }, context), /another request/);
    await assert.rejects(api.createOnce(request, { ...context, binding: "changed revision" }), /another request/);
    assert.equal(calls, 1);

    const failing = devinApi({
      baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
      fetch: async () => { calls++; throw new Error("response lost"); },
    });
    const uncertain = { ...context, id: "operation-2" };
    await assert.rejects(failing.createOnce(request, uncertain), /outcome unknown/);
    await assert.rejects(failing.createOnce(request, uncertain), /reconcile before continuing/);
    assert.equal(calls, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("sends bounded, revision-bound repairs once and never skips an uncertain message", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-repair-once-")));
  const calls: string[] = [];
  let loseMessage = false;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async (url, init) => {
      calls.push(String(url));
      if (String(url).endsWith("/messages")) {
        assert.deepEqual(JSON.parse(String(init?.body)), { message: "Fix the failing test" });
        if (loseMessage) throw new Error("lost response with test-token");
      }
      return Response.json(response);
    } });
  const binding = "repo base revision phase actor";
  try {
    const journal = workerJournal(directory);
    await api.createOnce(request, { id: "operation-1", binding, journal });
    const repair = { operationId: "operation-1", binding, message: "Fix the failing test", attempt: 1, maxAttempts: 2, journal, assertReady: async () => {} };
    await assert.rejects(api.sendRepairOnce({ ...repair, binding: "other" }), /bound operation/);
    await assert.rejects(api.sendRepairOnce({ ...repair, maxAttempts: 4 }), /repair request/);
    await assert.rejects(api.sendRepairOnce({ ...repair, attempt: 2 }), /Previous Devin repair/);
    await assert.rejects(api.sendRepairOnce({ ...repair, assertReady: async () => { throw new Error("prior repair not proven"); } }), /not proven/);
    assert.deepEqual(readdirSync(directory), ["operation-1.json"]);
    assert.deepEqual(await api.sendRepairOnce(repair), { sent: true });
    assert.deepEqual(await api.sendRepairOnce(repair), { sent: false });
    await assert.rejects(api.sendRepairOnce({ ...repair, attempt: 2, maxAttempts: 3 }), /Previous Devin repair/);
    loseMessage = true;
    const second = { ...repair, attempt: 2 };
    await assert.rejects(api.sendRepairOnce(second), (error: unknown) =>
      error instanceof DevinApiError && error.operation === "message" && error.outcomeUnknown && !error.message.includes("test-token"));
    await assert.rejects(api.sendRepairOnce(second), /outcome is unknown/);
    await assert.rejects(api.sendRepairOnce({ ...repair, attempt: 3, maxAttempts: 3 }), /Previous Devin repair/);
    assert.deepEqual(calls, [
      "https://devin.example/v3/organizations/org-1/sessions",
      "https://devin.example/v3/organizations/org-1/sessions/session-1/messages",
      "https://devin.example/v3/organizations/org-1/sessions/session-1/messages",
    ]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("terminates only a bound session and never repeats an uncertain termination", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "devin-terminate-")));
  const calls: string[] = [];
  let lose = false;
  const api = devinApi({ baseUrl: "https://devin.example", organization: "org-1", token: "test-token", timeoutMs: 1000,
    fetch: async (_url, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "DELETE" && lose) throw new Error("lost response with test-token");
      return Response.json({ ...response, status: init?.method === "DELETE" ? "exit" : "running" });
    } });
  const binding = "repo base revision phase actor";
  try {
    const journal = workerJournal(directory);
    await api.createOnce(request, { id: "operation-1", binding, journal });
    const target = { operationId: "operation-1", binding, journal };
    await assert.rejects(api.terminateOnce({ ...target, binding: "other" }), /bound operation/);
    assert.deepEqual(await api.terminateOnce(target), { status: "terminated" });
    assert.deepEqual(await api.terminateOnce(target), { status: "already-terminated" });
    await api.createOnce(request, { id: "operation-2", binding, journal });
    lose = true;
    const uncertain = { ...target, operationId: "operation-2" };
    await assert.rejects(api.terminateOnce(uncertain), (error: unknown) =>
      error instanceof DevinApiError && error.operation === "terminate" && error.outcomeUnknown && !error.message.includes("test-token"));
    await assert.rejects(api.terminateOnce(uncertain), /outcome is unknown/);
    assert.deepEqual(calls, ["POST", "DELETE", "POST", "DELETE"]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
