import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requireModelConnector } from "./model-connector.ts";
import type {
  AuthorAdapter,
  ModelConnector,
  WorkerAdapter,
  WorkerPhase,
} from "../adapters/types.ts";

function worker(): WorkerAdapter {
  return {
    kind: "test-worker",
    contractFor: () => ({ lease: "none", publication: "worker", scope: "test" }),
    start: async () => ({ runId: "run-1" }),
    join: async () => ({ status: "finished", text: "done" }),
  };
}

function author(): AuthorAdapter {
  return {
    kind: "test-author",
    start: async () => ({
      id: "author-1",
      reply: async () => "{}",
      close: async () => {},
    }),
  };
}

function connector(phases: readonly WorkerPhase[], withAuthor = true): ModelConnector {
  return {
    kind: "test-connector",
    phases,
    worker: worker(),
    ...(withAuthor ? { author: author() } : {}),
  };
}

describe("model connector conformance", () => {
  it("accepts one connector that covers every model-driven phase", () => {
    const selected = connector(["ground", "build", "repair", "owner-heal"]);
    assert.equal(requireModelConnector(selected), selected);
  });

  it("fails closed instead of falling back for a missing worker phase", () => {
    assert.throws(
      () => requireModelConnector(connector(["ground", "build"])),
      /cannot run repair; refusing fallback/,
    );
  });

  it("fails closed instead of falling back for acceptance authoring", () => {
    assert.throws(
      () =>
        requireModelConnector(
          connector(["ground", "build", "repair", "owner-heal"], false),
        ),
      /cannot author acceptance; refusing fallback/,
    );
  });
});