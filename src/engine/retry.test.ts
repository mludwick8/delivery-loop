import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { retryKey } from "./retry.ts";

describe("retry layer", () => {
  it("keys a design failure apart from a quality failure", () => {
    assert.equal(retryKey("design", "web", "design-check"), "heal:design:web:design-check");
    assert.notEqual(retryKey("design", "web", "design-check"), retryKey("quality", "web", "design-check"));
  });
});
