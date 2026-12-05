import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ghaDispatchFields,
  planDeliveryInvocation,
} from "./delivery-runtime.ts";

describe("planDeliveryInvocation", () => {
  it("defaults sweep to GHA outside Actions so chat VMs are not the parent", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "sweep",
      argv: ["--project", "Payments"],
    });
    assert.equal(plan.runtime, "gha");
    assert.equal(plan.project, "Payments");
    assert.deepEqual(ghaDispatchFields(plan), {
      mode: "sweep",
      project: "Payments",
    });
  });

  it("defaults ground/build/land to local so they cannot cancel a live sweep", () => {
    for (const mode of ["ground", "build", "land"] as const) {
      const plan = planDeliveryInvocation({
        insideHostedRunner: false,
        mode,
        argv: ["APP-1"],
      });
      assert.equal(plan.runtime, "local", mode);
    }
  });

  it("defaults pipeline to GHA like sweep", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "pipeline",
      argv: ["APP-713"],
    });
    assert.equal(plan.runtime, "gha");
  });

  it("stays local inside the hosted runner even if env asks for gha", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: true,
      envRuntime: "gha",
      mode: "sweep",
      argv: ["--runtime=gha", "--project", "Payments"],
    });
    assert.equal(plan.runtime, "local");
    assert.match(plan.reason, /already inside the hosted runner/);
  });

  it("honors --local for debug on a laptop or cloud VM", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "pipeline",
      argv: ["--local", "APP-713"],
    });
    assert.equal(plan.runtime, "local");
    assert.equal(plan.issue, "APP-713");
    assert.deepEqual(plan.localArgs, ["--issue", "APP-713"]);
  });

  it("rebuilds sweep localArgs from --project so --local still works", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "sweep",
      argv: ["--local", "--project", "Payments"],
    });
    assert.equal(plan.runtime, "local");
    assert.deepEqual(plan.localArgs, ["--project", "Payments"]);
  });

  it("honors DELIVERY_LOOP_RUNTIME=local", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      envRuntime: "local",
      mode: "sweep",
      argv: [],
    });
    assert.equal(plan.runtime, "local");
  });

  it("maps --no-fill-graph and --surface onto GHA fields", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "sweep",
      argv: ["--surface", "api,web", "--no-fill-graph"],
    });
    assert.deepEqual(ghaDispatchFields(plan), {
      mode: "sweep",
      surface: "api,web",
      no_fill_graph: "true",
    });
  });

  it("maps --fill-graph onto GHA fields", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "sweep",
      argv: ["--project", "Payments", "--fill-graph"],
    });
    assert.equal(plan.fillGraph, true);
    assert.deepEqual(ghaDispatchFields(plan), {
      mode: "sweep",
      project: "Payments",
      fill_graph: "true",
    });
  });

  it("accepts --runtime=local as a flag", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "ground",
      argv: ["--runtime", "local", "--issue", "app-1"],
    });
    assert.equal(plan.runtime, "local");
    assert.equal(plan.issue, "APP-1");
  });
  it("dispatches audit to the runner by default", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "audit",
      argv: ["--project", "Payments"],
    });
    assert.equal(plan.runtime, "gha");
    assert.deepEqual(ghaDispatchFields(plan), { mode: "audit", project: "Payments" });
  });

  it("names one ticket, several tickets, or the whole trunk", () => {
    const one = planDeliveryInvocation({
      insideHostedRunner: true,
      mode: "ship",
      argv: ["QUI-1"],
      shipAction: "ship",
    });
    assert.deepEqual(one.issues, ["QUI-1"]);
    assert.equal(one.shipAll, false);
    assert.equal(ghaDispatchFields(one).issue, "QUI-1");
    const many = planDeliveryInvocation({
      insideHostedRunner: true,
      mode: "ship",
      argv: ["QUI-1", "qui-2"],
      shipAction: "ship",
    });
    assert.deepEqual(many.issues, ["QUI-1", "QUI-2"]);
    assert.equal(ghaDispatchFields(many).issue, "QUI-1 QUI-2");
    const all = planDeliveryInvocation({
      insideHostedRunner: true,
      mode: "ship",
      argv: ["all"],
      shipAction: "ship",
    });
    assert.equal(all.shipAll, true);
    assert.deepEqual(all.issues, []);
    assert.equal(ghaDispatchFields(all).issue, "all");
  });

  it("serializes ship continuation separately from the ship mode", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "ship",
      argv: ["SKL-22"],
      shipAction: "continue",
    });
    assert.equal(plan.runtime, "gha");
    assert.deepEqual(ghaDispatchFields(plan), {
      mode: "ship",
      issue: "SKL-22",
      ship_action: "continue",
    });
  });

  it("runs audit locally inside the workflow or when requested", () => {
    const plan = planDeliveryInvocation({
      insideHostedRunner: true,
      mode: "audit",
      argv: ["--project", "Payments"],
    });
    assert.equal(plan.runtime, "local");
    assert.deepEqual(plan.localArgs, ["--project", "Payments"]);
    const requested = planDeliveryInvocation({
      insideHostedRunner: false,
      mode: "audit",
      argv: ["--local", "--project", "Payments"],
    });
    assert.equal(requested.runtime, "local");
    assert.deepEqual(requested.localArgs, ["--project", "Payments"]);
  });

});
