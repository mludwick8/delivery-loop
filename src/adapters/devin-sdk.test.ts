import assert from "node:assert/strict";
import { it } from "node:test";
import { devinSdkTurns } from "./devin-sdk.ts";

it("validates native SDK connection and turn configuration before connecting", async () => {
  assert.throws(() => devinSdkTurns({ apiKey: "key", orgId: "org", baseUrl: "http://devin.example" }), /configuration/);
  assert.throws(() => devinSdkTurns({ apiKey: "key", orgId: "bad org", baseUrl: "https://devin.example" }), /configuration/);
  assert.throws(() => devinSdkTurns({ apiKey: " ", orgId: "org", baseUrl: "https://devin.example" }), /configuration/);
  assert.throws(() => devinSdkTurns({ apiKey: "key", orgId: "org", baseUrl: "https://devin.example", timeoutMs: 0 }), /configuration/);
  const turns = devinSdkTurns({ apiKey: "key", orgId: "org", baseUrl: "https://devin.example", timeoutMs: 1000 });
  const signal = new AbortController().signal;
  await assert.rejects(turns({ sessionId: "bad session", prompt: "finalize", schema: {}, signal }), /Invalid Devin finalization turn/);
  await assert.rejects(turns({ sessionId: "session-1", prompt: " ", schema: {}, signal }), /Invalid Devin finalization turn/);
  await assert.rejects(turns({ sessionId: "session-1", prompt: "finalize", schema: [] as unknown as Record<string, unknown>, signal }), /Invalid Devin finalization turn/);
  await assert.rejects(turns({ sessionId: "session-1", prompt: "finalize", schema: {}, signal: {} as AbortSignal }), /Invalid Devin finalization turn/);
});