/**
 * Parse a delivery invocation and choose local or hosted execution.
 * Hosted-runner detection belongs to CLI configuration; this module receives
 * it as an explicit input.
 */

export type ShipAction = "ship" | "continue" | "sweep";
export type DeliveryRuntime = "gha" | "local";
export type DeliveryMode = "ground" | "build" | "land" | "pipeline" | "sweep" | "audit" | "ship";

export type DeliveryPlan = {
  runtime: DeliveryRuntime;
  mode: DeliveryMode;
  shipAction?: ShipAction;
  issue: string | null;
  /** Ticket ids named on a ship command, in the order given. */
  issues: string[];
  /** `ship all` promotes each ship repo's trunk. */
  shipAll: boolean;
  project: string | null;
  surface: string | null;
  noFillGraph: boolean;
  fillGraph: boolean;
  noPruneStaleGraph: boolean;
  /** Args to pass through when runtime is local. */
  localArgs: string[];
  reason: string;
};

const MODES = new Set<DeliveryMode>([
  "ground",
  "build",
  "land",
  "pipeline",
  "sweep",
  "audit",
  "ship",
]);

function takeValue(
  args: string[],
  i: number,
): { value: string | null; next: number } {
  const next = args[i + 1];
  if (!next || next.startsWith("--")) return { value: null, next: i };
  return { value: next, next: i + 1 };
}

export function planDeliveryInvocation(input: {
  insideHostedRunner: boolean;
  envRuntime?: string;
  mode: string;
  argv: string[];
  shipAction?: ShipAction;
}): DeliveryPlan {
  if (!MODES.has(input.mode as DeliveryMode)) {
    throw new Error(`Unknown mode: ${input.mode}`);
  }
  const mode = input.mode as DeliveryMode;

  let envRuntime = (input.envRuntime ?? "").trim().toLowerCase();
  if (envRuntime !== "gha" && envRuntime !== "local") envRuntime = "";

  let flagRuntime: DeliveryRuntime | null = null;
  const rest: string[] = [];
  for (let i = 0; i < input.argv.length; i++) {
    const a = input.argv[i];
    if (a === "--local") {
      flagRuntime = "local";
      continue;
    }
    if (a === "--runtime" || a.startsWith("--runtime=")) {
      const raw = a.includes("=")
        ? a.slice("--runtime=".length)
        : takeValue(input.argv, i).value;
      if (!a.includes("=")) i += 1;
      if (raw === "local" || raw === "gha") flagRuntime = raw;
      else throw new Error(`Unknown --runtime: ${raw ?? "(missing)"}`);
      continue;
    }
    rest.push(a);
  }

  let issue: string | null = null;
  const issues: string[] = [];
  let shipAll = false;
  let projectParts: string[] = [];
  let surface: string | null = null;
  let noFillGraph = false;
  let fillGraph = false;
  let noPruneStaleGraph = false;
  const extras: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--issue") {
      const { value, next } = takeValue(rest, i);
      issue = value ? value.toUpperCase() : null;
      if (issue && !issues.includes(issue)) issues.push(issue);
      i = next;
      continue;
    }
    if (a === "--project" || a === "--program") {
      projectParts = [];
      let j = i + 1;
      for (; j < rest.length; j++) {
        if (rest[j].startsWith("--")) break;
        projectParts.push(rest[j]);
      }
      i = j - 1;
      continue;
    }
    if (a === "--surface") {
      const { value, next } = takeValue(rest, i);
      surface = value;
      i = next;
      continue;
    }
    if (a === "--no-fill-graph") {
      noFillGraph = true;
      continue;
    }
    if (a === "--fill-graph") {
      fillGraph = true;
      continue;
    }
    if (a === "--no-prune-stale-graph") {
      noPruneStaleGraph = true;
      continue;
    }
    if (mode === "ship" && a.toLowerCase() === "all") {
      shipAll = true;
      continue;
    }
    if (mode !== "sweep" && mode !== "audit" && /^[A-Z][A-Z0-9]*-\d+$/i.test(a)) {
      const id = a.toUpperCase();
      if (!issues.includes(id)) issues.push(id);
      if (!issue) issue = id;
      continue;
    }
    extras.push(a);
  }

  const project = projectParts.length ? projectParts.join(" ") : null;
  const localArgs: string[] = [];
  if (mode === "sweep" || mode === "audit") {
    if (project) localArgs.push("--project", project);
    if (surface) localArgs.push("--surface", surface);
    if (noFillGraph) localArgs.push("--no-fill-graph");
    if (fillGraph && !noFillGraph) localArgs.push("--fill-graph");
    if (noPruneStaleGraph) localArgs.push("--no-prune-stale-graph");
  } else if (issue) {
    localArgs.push("--issue", issue);
    if (surface) localArgs.push("--surface", surface);
  }
  localArgs.push(...extras);

  const lever = mode === "sweep" || mode === "pipeline" || mode === "audit" || mode === "ship";
  let runtime: DeliveryRuntime = lever ? "gha" : "local";
  let reason = lever
    ? "default: the hosted runner is the durable parent (chat VMs hibernate between turns)"
    : "ground/build/land stay in-process so they cannot cancel a live sweep";

  if (input.insideHostedRunner) {
    runtime = "local";
    reason = "already inside the hosted runner — run in-process (do not re-dispatch)";
  } else if (flagRuntime === "local" || envRuntime === "local") {
    runtime = "local";
    reason = flagRuntime === "local"
      ? "--local / --runtime=local requested"
      : "DELIVERY_LOOP_RUNTIME=local";
  } else if (flagRuntime === "gha" || envRuntime === "gha") {
    runtime = "gha";
    reason = "explicit GHA runtime";
  }

  return {
    runtime,
    mode,
    issue,
    issues,
    shipAll,
    project,
    surface,
    noFillGraph,
    fillGraph,
    noPruneStaleGraph,
    localArgs,
    reason,
    shipAction: mode === "ship" ? input.shipAction ?? "ship" : undefined,
  };
}

export function ghaDispatchFields(plan: DeliveryPlan): Record<string, string> {
  const fields: Record<string, string> = { mode: plan.mode };
  if (plan.shipAll) fields.issue = "all";
  else if (plan.issues.length > 0) fields.issue = plan.issues.join(" ");
  else if (plan.issue) fields.issue = plan.issue;
  if (plan.project) fields.project = plan.project;
  if (plan.surface) fields.surface = plan.surface;
  if (plan.noFillGraph) fields.no_fill_graph = "true";
  if (plan.fillGraph && !plan.noFillGraph) fields.fill_graph = "true";
  if (plan.shipAction) fields.ship_action = plan.shipAction;
  return fields;
}


function isMainModule(): boolean {
  const entry = process.argv[1] ?? "";
  return entry.endsWith("delivery-runtime.ts");
}

if (isMainModule()) {
  const mode = process.argv[2];
  if (!mode) {
    console.error("Usage: tsx delivery-runtime.ts <mode> [args]");
    process.exit(1);
  }
  const plan = planDeliveryInvocation({
    insideHostedRunner: process.env.GITHUB_ACTIONS === "true",
    envRuntime: process.env.DELIVERY_LOOP_RUNTIME,
    mode,
    argv: process.argv.slice(3),
  });
  process.stdout.write(`${JSON.stringify(plan)}\n`);
}
