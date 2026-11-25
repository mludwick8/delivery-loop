import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectsProblem, writeCriteria } from "./effects.ts";

const criterion = (id: string, extra: object = {}) => ({ id, text: "Text.", source: "Issue", ...extra });
const stage = (id: string, extra: object = {}) => ({ id, authorization: "deliver", ...extra });

describe("effects", () => {
  it("finds only the criteria that declare writes", () => {
    assert.deepEqual(
      writeCriteria([criterion("a"), criterion("b", { effects: "read" }), criterion("c", { effects: "write" })]).map((row) => row.id),
      ["c"],
    );
  });

  it("accepts a write only where every stage it applies to cleans up after it", () => {
    const write = criterion("upload", { effects: "write" });
    assert.equal(effectsProblem([criterion("a")], [stage("dev")]), null);
    assert.equal(effectsProblem([write], [stage("dev", { fixtureCommand: "fixture" })]), null);
    assert.match(effectsProblem([write], [stage("dev")]) ?? "", /upload declare writes/);
    assert.match(
      effectsProblem([write], [stage("dev", { fixtureCommand: "fixture" }), stage("qa")]) ?? "",
      /upload/,
      "a second deliver stage with no cleanup is unsafe",
    );
    assert.equal(
      effectsProblem([criterion("upload", { effects: "write", stages: ["dev"] })], [stage("dev", { fixtureCommand: "fixture" }), stage("qa")]),
      null,
      "a criterion that names its stage is safe where that stage cleans up",
    );
    assert.match(effectsProblem([write], []) ?? "", /upload/, "no deliver stage at all means nothing cleans up");
    assert.match(
      effectsProblem([write], [{ id: "ship", authorization: "ship", fixtureCommand: "x" }]) ?? "",
      /upload/,
    );
  });
});
