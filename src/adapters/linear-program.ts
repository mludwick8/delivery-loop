import {
  compareProgramMilestones,
  mergeProgramParks,
  parksFromMilestoneCopy,
  parseParkLabels,
  shouldSkipProgramMilestone,
  sliceIdFromMilestone,
  slugifyProgramId,
} from "../engine/policy.ts";
import type {
  CompileProgramResult,
  ParkMilestoneRule,
  ProgramIssueSnapshot,
  ProgramMilestoneSnapshot,
  ProgramSlice,
  ProgramSnapshot,
} from "./types.ts";

export type LinearProgramMilestoneSnapshot = ProgramMilestoneSnapshot;
export type LinearProgramIssueSnapshot = ProgramIssueSnapshot;
export type LinearProgramSnapshot = ProgramSnapshot;

/** Compile a tracker project snapshot into the engine's neutral program model. */
export function compileDeliveryProgramFromLinear(
  snap: ProgramSnapshot,
  parkRules: readonly ParkMilestoneRule[] = [],
): CompileProgramResult {
  const warnings: string[] = [];
  const ordered = [...snap.milestones].sort(compareProgramMilestones);
  const skipped = ordered.filter((m) => shouldSkipProgramMilestone(m.name));
  const kept = ordered.filter((m) => !shouldSkipProgramMilestone(m.name));
  const keptIds = new Set(kept.map((m) => m.id));
  const skippedIds = new Set(skipped.map((m) => m.id));

  for (const m of skipped) {
    const n = snap.issues.filter((i) => i.milestoneId === m.id).length;
    warnings.push(
      `Skipped milestone "${m.name}" (${n} issue${n === 1 ? "" : "s"})`,
    );
  }

  const unscheduled = snap.issues.filter(
    (i) => !i.milestoneId || (!keptIds.has(i.milestoneId) && !skippedIds.has(i.milestoneId)),
  );
  const skippedIssues = snap.issues.filter(
    (i) => i.milestoneId !== null && skippedIds.has(i.milestoneId),
  );
  if (unscheduled.length) {
    warnings.push(
      `${unscheduled.length} issue(s) have no project milestone — excluded from AFK`,
    );
  }

  const usedIds = new Set<string>();
  const slices: ProgramSlice[] = kept.map((m) => {
    const issues = snap.issues
      .filter((i) => i.milestoneId === m.id)
      .map((i) => {
        const blockedBy = i.blockedBy.map((b) => b.identifier.toUpperCase());
        const blockedByRelations = i.blockedBy
          .filter((b) => (b.relationId ?? "").trim())
          .map((b) => ({
            blocker: b.identifier.toUpperCase(),
            relationId: (b.relationId ?? "").trim(),
          }));
        return {
          id: i.identifier.toUpperCase(),
          blockedBy,
          ...(blockedByRelations.length ? { blockedByRelations } : {}),
        };
      });
    const issueParks = mergeProgramParks(
      ...snap.issues
        .filter((i) => i.milestoneId === m.id)
        .map((i) => parseParkLabels(i.labels)),
    );
    const park = mergeProgramParks(
      parksFromMilestoneCopy(m.name, m.description, parkRules),
      issueParks,
    );
    const intakePark = park.some((p) => p.before === "intake");
    return {
      id: sliceIdFromMilestone(m.name, m.id, usedIds),
      title: m.name,
      afkTo: intakePark ? "none" : "complete",
      intake: intakePark ? "park" : "auto",
      park,
      issues,
    };
  });

  const states: Record<string, string> = {};
  for (const i of snap.issues) {
    states[i.identifier.toUpperCase()] = i.stateName;
    for (const b of i.blockedBy) {
      const id = b.identifier.toUpperCase();
      if (!states[id]) states[id] = b.stateName;
    }
  }

  if (kept.length === 0) {
    warnings.push(
      `Project "${snap.projectName}" has no usable milestones (legacy/do-not-use skipped, ${skippedIssues.length} parked there)`,
    );
  }

  return {
    program: {
      id: slugifyProgramId(snap.projectName),
      spec: snap.projectUrl,
      projectName: snap.projectName,
      slices,
    },
    states,
    warnings,
  };
}