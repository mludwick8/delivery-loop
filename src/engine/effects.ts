import type { AcceptanceCriterion } from "./packet.ts";

/**
 * What a criterion's check may do to the system it verifies. `read` is the default: the check
 * only observes. `write` says the check changes data, for example it uploads a file or creates a
 * record, and so it needs data it owns and a cleanup that runs however the check ends.
 * The engine cannot know what a write is on a given system. It owns three things: the
 * declaration, the rule that a write is never accepted without a cleanup lifecycle, and handing
 * the declaration to the verifier, which enforces the boundary on its own system.
 */
export type CriterionEffects = "read" | "write";

export function writeCriteria(criteria: readonly AcceptanceCriterion[]): AcceptanceCriterion[] {
  return criteria.filter((criterion) => criterion.effects === "write");
}

type StageLike = { id: string; authorization: string; fixtureCommand?: string };

/**
 * A write criterion must run in every deliver stage it applies to, and each of those stages
 * must set `fixtureCommand`. That command is the one place the engine runs with `prepare`
 * before verification and `cleanup` after it whatever verification returned, and a failed
 * cleanup fails the stage. Without it nothing guarantees that a write is undone.
 */
export function effectsProblem(
  criteria: readonly AcceptanceCriterion[],
  stages: readonly StageLike[],
): string | null {
  const deliver = stages.filter((stage) => stage.authorization === "deliver");
  const unsafe: string[] = [];
  for (const criterion of writeCriteria(criteria)) {
    const applicable = deliver.filter((stage) => !criterion.stages?.length || criterion.stages.includes(stage.id));
    if (applicable.length === 0 || applicable.some((stage) => !stage.fixtureCommand)) unsafe.push(criterion.id);
  }
  return unsafe.length === 0
    ? null
    : `criteria ${unsafe.join(", ")} declare writes but a stage they apply to has no fixtureCommand to clean up after them`;
}
