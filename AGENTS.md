# Agents

## Harness rules

An engineering bot or cloud agent reads this repo's harness rules before each task: [AGENTS.md](AGENTS.md), [METHODOLOGY.md](METHODOLOGY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [.cursor/rules](.cursor/rules). It also reads the client repo's own rules. Agents it launches get the same instruction. Where a brief or memory disagrees with the repo, the repo wins and the conflict gets reported.

## This package

This repository is the Delivery Loop v2 engine. The versioned master procedure is [conduct/methodology/SKILL.md](conduct/methodology/SKILL.md); its companion code-conduct source is [conduct/conduct/SKILL.md](conduct/conduct/SKILL.md). The practice section of that conduct file is the always-on law. The ticket section is the handoff. Installs expose them as `.agents/skills/delivery-loop` and `.agents/skills/delivery-loop-conduct`, with Cursor and Claude links to those canonical targets. The installed Cursor rule copies the practice section. Clients pin a tag and keep policy/deploy instructions in overlays. See the [v1-to-v2 migration guide](conduct/methodology/MIGRATION-V1-TO-V2.md) before upgrading.

The orchestrator talks to the owner. The engineering bot owns the code and runs the loop: it dispatches sweeps, launches cloud agents, and merges, or leaves the merge to the lander or the engine-heal workflow. Any actor may squash-merge an ordinary pull request once quality is green on the head; engine-heal pull requests are merged by their workflow. Updating a branch with trunk is part of that path. GitHub is the record.

An edit of this package lands through a pull request. Routine engine heals use branch `engine-heal/<ticket>`, the `engine-heal` label, and the next patch after the highest `v*` tag; `engineHealBumpVersion` remains patch-only. The planned v2.0.0 release is an explicitly authorized greater-version bump over main's current package version, not output from the routine helper. The `pull_request` `quality` check gates the head; only the engine-heal workflow squash-merges and writes the tag and GitHub release. A pull request without a greater version gets a comment and stops. A client pins the tag when it needs the change.

Commit subjects are one plain sentence. The body explains the change. See [CONTRIBUTING.md](CONTRIBUTING.md).

Token and secret values are never printed or stored.

## Source-comment policy

Code, schemas, types, and tests define current implementation behavior. Product
requirements and the versioned methodology define intended behavior; comments
are not a competing specification.

- JSDoc documents consumer-facing contracts where useful. Ordinary comments
  explain intent, invariants, external constraints, rejected alternatives,
  security reasoning, or non-obvious failure modes.
- Do not narrate control flow, restate names or types, duplicate another
  source, leave commented-out code, or invent an unverified rationale.
- Update or delete an affected comment in the same change as its behavior.
  A known-wrong comment is worse than no comment.
- Time-sensitive wording needs an explicit condition or expiry. External
  contract notes identify their source and, when discovered by introspection,
  the date they were verified.
- References provide context, not a competing source of truth. Jira, Linear,
  design documents, and commit history are not silently treated as the current
  implementation.
- Engine-core comments use provider-neutral contracts. Provider-specific
  comments belong in the adapter or configuration layer that owns the external
  behavior. Tests may contain provider-specific fixtures because they verify
  adapter contracts.
- There is no comment coverage quota or reward for deleting accurate
  constraints. Optimize for accuracy and signal.

This repository uses JSDoc-first declaration and field documentation, with
sparse local comments for implementation invariants. Every source comment is
reviewed as keep, rewrite, move, or delete; there is no deletion target.
