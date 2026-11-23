---
name: delivery-loop
description: Delivery Loop v2 orchestration policy. Defines explicit eligibility, ordered promotion stages, exact-SHA verification, state persistence, audit, and ship continuation. Clients pin a tag and add policy overlays.
---

# Delivery Loop v2

This is the versioned, client-neutral orchestration procedure. A client pins one package tag and keeps its product policy, Jira configuration, acceptance meaning, deployment commands, and environment-specific instructions in its own repository. Never infer those values from another client or from a target name.

The companion `delivery-loop-conduct` skill supplies code-conduct rules. A cited query does not make a ticket buildable. Conduct owns the investigation rule, and the runner rejects a buildable handoff that cites a query without a killed alternative and its `probe:`. The engine owns tracker state transitions and delivery state; workers do not call tracker, forge, deployment, or status APIs directly.

## Required client choices

`delivery-loop.yaml` is schema version 2. It explicitly declares `schemaVersion: 2`, `eligibility`, `landingStrategy`, `promotionStages` (including an empty list), and `status.complete`. The loader rejects missing required v2 choices and v1 promotion fields; it does not translate or default them. `status.shipped` is required when a ship-authorized stage is allowed to write it.

Eligibility is either `{ mode: command, command: <client policy> }` or `{ mode: none }`. `none` is an explicit client decision, not a default. A command receives one normalized ticket as JSON on stdin and must exit successfully with one valid JSON result: `eligible`, `blocked`, or `already-complete`, with a reason code and reason. A failed command or invalid result is a policy error and does not start a worker or perform tracker, Git, forge, promotion, or deployment writes.

`landingStrategy` is `pull-request` or `fast-forward`. `promotionStages` is an ordered list whose `id` and `target` are opaque strings. IDs and targets are unique; all `deliver` stages precede all `ship` stages. An empty list is an explicit local-only plan. The engine does not branch on names such as `dev`, `qa`, or `prod`.

## Commands and authority

- `audit` lists the configured intake and evaluates eligibility only. It does not start workers or call tracker state/comment/label writes, Git writes, forge writes, promotion, or ship operations.
- `deliver <id>` runs one eligible ticket through grounding, build, landing, and every delivery-authorized stage in configured order.
- `sweep` is the intake delivery command. It is not scheduled. Do not schedule intake delivery. A ready ticket starts beside tickets already running when its work order names land repos, those repos share no repo with an in-flight ticket, and the tickets do not form a contract edge. A contract edge is `contractEdges` on the pack: one side includes the producer and the other includes a consumer. Two consumers with different repos may run together. A ticket with no recorded repos runs alone. The in-flight count stays under 2. A page stop starts nothing further and waits for the in-flight tickets to release their leases. Tickets that name the same repo do not run together, so one trunk still receives one merge at a time.
- `ship <id>` runs only ship-authorized stages. Eligibility comes only from current passed receipts for every delivery stage. `status.complete` and `status.shipped` are written after receipts pass and are not read as proof. `ship continue <id>` resumes the active ship stage with its configured `continueCommand`; `ship continue` without an id resumes each active ship stage. Neither restarts delivery or chooses a stage by target name. `ship sweep` reads due `ship-retry` markers and parked ship stages and runs each as a fresh `ship` or `ship continue`. The runner schedules `ship sweep` every hour and uses that same command for a `ship-continue` repository dispatch. Intake `sweep` stays unscheduled.

The engine writes `status.complete` only after delivery receipts pass and recorded journey proof is present. It writes `status.shipped` only after all ship stages pass and only when a stage has `writeStatus: true`. A blocked or parked receipt does not complete delivery. A parked ship stage exits successfully only when that stage sets `parkSuccess: true`; it never writes `status.shipped`.

## Landing and stage verification

For `pull-request`, the lander verifies the required quality check and lands the candidate through the configured forge path. For `fast-forward`, quality runs on the candidate branch before a non-force fast-forward land; the expected branch head and base SHA are checked so a stale candidate or concurrent trunk update is not overwritten. Promotion begins only from the exact landed commit set.

A stage applies to the intersection of its repos and the repos this ticket landed. Promotion and verification see only that intersection. A stage whose intersection is empty is recorded as `not-applicable`. That outcome is not passed and not blocked, and its command does not run. When every stage in the authorization has an empty intersection, the run fails closed.

For each landed repository in the stage, `promoteCommand` receives one JSON input containing the ticket ID, stage ID, opaque target, repository name, and source SHA. After promotion, `verifyCommand` receives one JSON input containing the ticket ID, stage ID, target, current criteria revision, that stage's landed SHAs, and the acceptance criteria. It must print exactly one JSON `StageVerificationReceipt` with `stageId`, `target`, `outcome`, `reason`, `criteriaRevision`, `deployed`, and `criteria`. `deployed` lists only that stage's landed repos and SHAs. The package entry exports `validateStageReceipt`, `StageVerifyInput`, and `StageVerificationReceipt` so the verifier can reject its own receipt before printing it. A stage that needs test data sets `fixtureCommand`. It runs with `phase: "prepare"` before verification and with `phase: "cleanup"` after it, whatever verification returned. Prepare output that is JSON reaches the verifier and the cleanup as `fixture`. A failed prepare skips verification, and a failed cleanup fails the stage. The engine never learns what the data is or where it lives. A stage whose environment can run out, such as a login, sets `preflightCommand`. It runs with `phase: "preflight"` before promotion. A failed or timed-out preflight blocks the stage as a missing prerequisite. It does not promote, does not start an owner heal, and does not spend a heal attempt. The next run tries again.

The engine removes credential environment names before promote, verify, and continue. The deployment names that command is allowed to receive stay. A verifier obtains any other credential inside its own command, for example by exchanging a workload identity with a secret store. The engine does not pass a removed credential value into the verifier.

`verify.timeoutMs`, `promote.timeoutMs`, and `continue.timeoutMs` are optional positive integers on the stage. The named command stops when that many milliseconds pass, and the stage is blocked with that reason. An omitted timeout does not impose one, and it does not copy another command's value.

A criterion may name `Stages`, `Repos`, or both in the acceptance table. An empty cell applies it to every stage, or to every repo that stage landed. That is the default. A passing receipt identifies the exact stage and target, the current criteria revision, the stage's landed commit set, and exactly the criterion IDs that apply to that stage, in work-order order, each with its own verified evidence. A receipt does not reuse evidence from another stage. The authorization is complete when every applicable stage has passed and every criterion that applies to it has verified evidence on a passed receipt for an applicable stage. A criterion that names a missing stage, or only stages that did not land, is not covered. A blocked or parked receipt needs a reason. Invalid, incomplete, stale, or mismatched receipts fail closed. `dependsOn` is an optional list of stage ids in the same authorization. Those stages must pass, or be recorded not-applicable, before the stage starts. An omitted `dependsOn` waits for no sibling stage. Stages that do not depend on each other verify together. Deliver stages still finish before any ship stage. A blocked receipt is sent to the heal path with its reason and evidence, including a deliver stage whose receipt is parked. A ship stage command prints one JSON object `{ outcome, reason, step? }` with `outcome` `passed`, `parked`, `transient`, `waiting`, `needs-step`, or `broken`. Only `broken` opens a heal. `waiting` and `needs-step` write a `ship-retry` marker and end the run. After a ship heal returns edit or wait, the run writes that marker and exits. The marker records the ticket, the stage, the reason, and `notBefore`. The next fresh run reads the merged code. A `ship-lock` marker holds the run id and an expiry of one hour. The run id is `DELIVERY_LOOP_RUN_ID`, or `GITHUB_RUN_ID` when `runner` is `gha`. The same run may retake the lock. Another live run gets `waiting`. An expired lock is taken. Every ship stage requires `approval`: `{ source: selection }`, `{ source: list, issues: [ids] }`, or `{ source: label, label: <name> }`. `selection` approves the tickets named on the command. `ship`, `ship continue`, and `ship sweep` check it before promote or continue, including a repository dispatch. The trigger does not matter. Before a ship stage runs promote or continue, the engine calls that command once with `{ phase: "plan" }` on stdin. The command returns `{ carries, untracked }` for the exact SHA it will promote. Every carried ticket must pass that stage's approval, or the ship blocks with `approval-missing` and nothing is promoted. Untracked commits are listed in the ship log and the release summary. They do not block. Plan, promote, verify, and continue each receive `releaseSet` and the stage target. Ship eligibility comes only from current delivery receipts. A list approval names tickets that are no longer in intake. There is no automated production ship without approval. A ship stage parked receipt stays parked. The next run verifies only stages that do not have a passed receipt.

The worker's acceptance matrix is grounded once as ordered criteria with stable IDs, text, and source. Build and stage verification reuse those IDs and text; clients own the product meaning of each criterion. Do not replace criterion-level proof with a health check or a general claim that the deployment succeeded.

### Delivery lease

A run stamps its delivery lease with the host and process id that hold it. A later run on the same host signals that process. A lease whose process is gone is released at once and does not wait for its two-hour expiry. A lease from another host, or one written without an owner, still holds until it expires or its Actions run ends.

## State and criteria changes

### Owner repairs

Owner landing honors the install's declared landing route. A pull-request-only
owner cannot be directly fast-forwarded by the repair hook. Its review and release
workflow remains required; an open pull request is not an edit checkpoint.

The engine reserves a durable, capped owner-heal attempt before dispatch. Empty, unknown, conflicting, or interrupted replies do not bypass that budget. A reply must name exactly one `edit`, `wait`, or `login`; there is no default edit. Plain and bold named verdicts share the same validated contract. Wait and login cannot carry changed owner code.

An edit requires a finished worker's exact repository, published branch, and full committed SHA. The worker proposes that candidate; it does not land the owner trunk. The engine validates current criteria, unchanged candidate and base heads, any client policy hook, and uncached quality in its own clean exact-SHA checkout before an expected-head/base fast-forward. An optional native `ownerHeal` hook returns the candidate, not an assertion that it landed. Clients may veto through `validateOwnerRepair`; they do not replace landing or patch the engine's cached state.

Only verified trunk landing produces an edited-owner checkpoint. The engine rebinds its own cached landed and resume markers to that exact owner SHA, preserving unrelated repositories, receipt text, history, and stage receipts. Preserved receipts are not proof for the changed release: promotion and every applicable acceptance check must pass again at the new identity. A durable `owner-repair-pending` candidate can be reused without another model dispatch; it is retired only after the checked landing and state handoff. The existing heal cap is never reset by installing a new version.

Every tracker adapter provides a v2 `stateStore` for `DeliveryState { schemaVersion: 2, markers, stageReceipts }`. Linear and GitHub persist it as a hidden `delivery-loop-state:v2` base64url JSON comment; Jira uses the `delivery-loop.state.v2` issue property. V1 run-state comments and markers are not read or migrated by the engine. Drain or explicitly abandon active v1 runs before upgrading.

The state store holds resumable work markers, the active promotion stage, landed SHAs, and stage receipts. Receipts are valid only for the current ticket `criteriaRevision`; when criteria change, stale work-order state and receipts are invalidated before continuing. A Jira status transition re-reads the issue and refuses to write if its criteria revision changed. Jira comments remain for user-visible blocker or product-decision messages, not Delivery Loop's run-state store.

When `**Journey evidence:** recorded` or `blocked` lacks proof after landing, the run opens one heal. The build walk is the verification. A commit the handoff cites in backticks counts as that ticket's landed commit when it is already on the named trunk and no commit message names the ticket. A later run does not start a second worker to paste a sentence. A validated recording is stored in the `proof-receipt` marker. The journey command prints a JSON list of `{ repo, path, sha }`. Each repo is one of `repos[].name`, each path matches `journeySpec`, and each sha is the landed commit. The engine does not parse free text as that list. A landed ticket whose proof is missing or unavailable opens one heal with the evidence, and the run exits non-zero. The landed work stays off `status.complete`. A path mentioned only in task text is not a miss when the command's list is valid. A journey-spec route test on the landed commit that names the ticket is that proof when the command names a path that is not on the commit. The ticket id in the file matches regardless of case. An existing validated `proof-receipt` marker may be reused only when bound to the current criteria revision and exact landed SHAs. Route-test proof is checked on the exact landed commit and configured delivery-stage refs only after the corresponding current stage receipts pass. Do not write journey run state to Jira comments.


## Install and client overlays

`delivery-loop init` writes a complete v2 pack and installs the canonical `delivery-loop` and `delivery-loop-conduct` skills under `.agents/skills`. Cursor and Claude skill entries are symlinks to those canonical directories. `delivery-loop update` refreshes generated skills, the Cursor rule, and runner workflow; it never edits `delivery-loop.yaml` or the invariants file. An unowned path collision is an error, not permission to overwrite client files.

Client overlays provide project eligibility, ticket authority, acceptance meaning, tracker settings, deployment and environment procedure, and any product-specific restrictions. They may add policy, but do not replace this skill, weaken the explicit audit/authorization gates, or create another orchestration implementation.

See [MIGRATION-V1-TO-V2.md](MIGRATION-V1-TO-V2.md) before upgrading a v1 client.

A Figma frame URL is the `figma.com` address. Surrounding markdown and a trailing `)` `]` `>` `.` `,` `;` or quote are not part of it. `node-id=1-2` is read as `1:2`. A 400 includes Figma's `err` or `message` and stops as a rejected request. A 403 or 404 stops as access and names `design.figmaTokenEnv`. The token, the headers, and a URL that contains a token are not written.

Each credential call logs its slot, endpoint class, and status, success included. A re-mint near expiry adds `refresh=1`. The run ends with a count by slot, endpoint class, and status. The token, the headers, and the request URL are not written. A worker launch that succeeds logs `status=200`. A launch that fails without an HTTP status logs `status=0`. `workerModel` is the cursor model id. The launch passes `{ id }` and the credential line names that id. An absent `workerModel` omits the model and logs that the account default is in use. A 5xx on a cursor launch waits one second and retries that slot once. A second 5xx uses the fallback slot. A recorded proof that passes, a promote or ship command that exits 0, and a squash that returns a commit each write one success line.

`worker: http` posts that same prompt to `workerHttp.startUrl` with an id the loop generates, and `model: { id }` when `workerModel` is set. Without `workerHttp.statusStore`, it reads `workerHttp.statusUrl`, replacing `{id}`, every `workerHttp.pollMs` until the status is `finished` or `failed`, or `workerHttp.maxWaitMs` passes. With `statusStore`, the loop writes `{"status":"pending","id","repoUrl","baseRef","requestedAt"}` through the forge before start, creating `branch` from the default branch when it is missing, and reads that file the same way. When `runner.identity` is mint, the credential is only the minted token. Otherwise it is the minted token, or the forge token when the mint command is unset. `trustedRequesters` is copied onto the issue record next to `requestedBy` when the pack sets it. Each entry is a GitHub user login or an app bot login `<slug>[bot]`. A relay accepts `requestedBy` only when the whole login equals one entry. A non-2xx seed fails the worker and does not start. `workerHttp.request` replaces `startUrl`: the loop opens one forge issue titled `worker-request <id>` whose body is a fenced JSON block of the start record plus `requestedBy`, then assigns `assignee`. A block longer than 65536 characters is stored beside the pending file and the issue body is only that path. A non-2xx issue create or assign fails the worker and does not start another launcher. Those calls log `endpoint=worker-request-issue` and `endpoint=worker-request-assign`. The defaults are 15000 and 3600000. `maxWaitMs` stays inside the hosted job budget of 360 minutes. `pending` and `running` are not terminal. A non-2xx start fails the worker and does not start another launcher. Header maps name an env var, or the source `mint` or `gh-token`. Start logs `endpoint=worker-http-start`. Status logs `endpoint=worker-http-status`. A seed logs `endpoint=worker-http-seed`. A spent wait fails the worker with detail `http worker join exceeded maxWaitMs`.

## Promote and ship

`deliver` and `sweep` run the configured delivery-authorized stages. Independent stages verify together, and `dependsOn` keeps a stage behind the stages it names. A stage with no landed repo in its list is not applicable and does not block an independent stage. `ship <id>` and `ship continue <id>` run only ship-authorized stages after delivery completion and current receipts for every applicable delivery stage. Each verifier returns a complete receipt bound to its exact stage, target, criteria revision, that stage's landed SHAs, and acceptance IDs. A blocked or parked receipt prevents completion; a parked ship stage succeeds only when `parkSuccess: true` and never writes `status.shipped`. Exit 75 or a non-zero result with `delivery-loop transient <reason>` retries the stage's promote, verify, or active continue command within `transient.maxAttempts` (default 3) and `transient.maxWaitMs` (default 60000), using one-second waits that double. Exhausting that budget on a deliver stage reports the failure to the heal flow. A ship stage opens a heal only for outcome `broken`.

## Self-heal

A ship stage opens a heal only when its command returns outcome `broken`. `parked`, `waiting`, `needs-step`, and `transient` do not. A note or a side watcher is not the fix.

When the owner is this package, the edit opens a pull request on `engine-heal/<ticket>` with the `engine-heal` label. Routine heals use the next patch after the highest `v*` tag; `engineHealBumpVersion` remains patch-only. The planned v2.0.0 release is the separately authorized greater-version bump over main's current package version, not output from the routine helper. The opener commits `package.json` and `package-lock.json` and pushes with the commit-actor token. The `pull_request` quality check gates that head. Only the engine-heal workflow squash-merges and writes the tag and GitHub release. A pull request without a greater version gets a comment and stops. Clients pin the tag when they need the change.

Each failure type has a cap. The default is 3. `heal.maxAttempts` changes the default. `heal.caps.<type>` overrides one type. The count is the `OWNER_HEAL` comments of that type on the ticket, so it survives the next run. At the cap the engine writes the labels and the exhausted comment and stops. A failed write of the `OWNER_HEAL` comment fails the heal. The attempt is not counted, so the cap cannot be skipped by ignoring that error.

```yaml
heal:
  maxAttempts: 3
  caps:
    quality-red: 3
    merge-conflict: 3
    promote-failed: 3
    ship-failed: 3
    quality-pending: 3
    quality-unscheduled: 3
    runner-blocked: 3
```

## What a client adds

The client keeps `delivery-loop.yaml`, the invariants file, and its prompt files. `delivery-loop init` and `delivery-loop update` refresh skills, the Cursor rule, and the runner workflow from a pinned tag. They leave the project file and the invariants file alone. An overlay may add a rule. It does not replace this skill or the conduct skill.
