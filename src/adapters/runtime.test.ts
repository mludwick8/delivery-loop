import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runtimeFor } from "./runtime.ts";

describe("runtime connector registry", () => {
  it("leaves runtime behavior off when no connector is selected", () => {
    assert.equal(runtimeFor(undefined), undefined);
  });

  it("resolves built-in and custom connectors without naming a provider in the engine", () => {
    assert.equal(runtimeFor("aws")?.kind, "aws");
    const custom = {
      kind: "custom-runtime",
      credentialEnvironment: { deploymentPrefixes: ["CUSTOM_CLOUD_"] },
    };
    assert.equal(
      runtimeFor("custom-runtime", { "custom-runtime": () => custom }),
      custom,
    );
  });

  it("fails closed for an unknown runtime connector", () => {
    assert.throws(() => runtimeFor("missing"), /not registered/);
    assert.throws(() => runtimeFor("constructor"), /not registered/);
  });
});