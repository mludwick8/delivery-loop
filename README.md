# delivery-loop

Delivery Loop v2 is an agent-assisted delivery engine for Linear, GitHub, and Jira. Clients pin a package tag and provide project policy, acceptance criteria, and deployment commands in their own repository.

The v2 pack uses `schemaVersion: 2` and requires explicit eligibility, landing strategy, promotion stages, and completion status. The engine supports pull-request or fast-forward landing, runs promotion stages, and records stage-verification receipts in tracker state. Independent stages verify together. `dependsOn` orders stages in the same authorization, and deliver stages still finish before ship stages. A blocked receipt goes to the heal path with its reason and evidence. A stage applies only to the repos that stage lists and the ticket landed. An empty intersection is recorded as not-applicable. A criterion names the stages or repos it applies to; an empty cell applies it to every stage and every landed repo. Each receipt covers exactly those criteria and does not reuse another stage's evidence. Optional `verify.timeoutMs`, `promote.timeoutMs`, and `continue.timeoutMs` stop that command and block the stage; an omitted timeout does not copy another command's value. A verifier imports `validateStageReceipt`, `StageVerifyInput`, and `StageVerificationReceipt` from this package and checks its receipt before printing it. `audit` evaluates eligibility without delivery writes; `sweep` starts ready tickets together when their recorded land repos are disjoint and they share no contract edge, and a ticket with no recorded repos runs alone. It is not a scheduled job. See [METHODOLOGY.md](METHODOLOGY.md) for the index and [the master v2 procedure](conduct/methodology/SKILL.md) for behavior.

## Install

```bash
npm install -g github:<owner>/<repo>#vX.Y.Z
delivery-loop init --tracker github --eligibility none
delivery-loop update
```

`init` requires an explicit `--eligibility none` or `--eligibility command --eligibility-command <command>` choice; a bare `delivery-loop init` is invalid. For Jira, use `--tracker jira` and explicitly provide `--jira-api-base-url`, `--jira-auth-header-env`, `--jira-intake-jql`, and `--jira-approval-field-id`. The API URL must be HTTPS; credentials stay in the named environment variable.

`init` writes the v2 project pack and installs the canonical `.agents/skills/delivery-loop` and `.agents/skills/delivery-loop-conduct` skills. Cursor and Claude skill entries are symlinks to those canonical directories. The Cursor rule body is the practice section of the conduct skill. `update` refreshes generated skills, that rule, and the runner workflow without changing `delivery-loop.yaml` or the invariants file.

Use `delivery-loop audit` for a read-only eligibility review, `delivery-loop deliver <id>` for one ticket, and `delivery-loop sweep` for an explicitly dispatched intake run. `delivery-loop ship <id>` runs ship-authorized stages; `delivery-loop ship continue` resumes the active ship stage; `delivery-loop ship sweep` runs due ship retries. See the [v1-to-v2 migration guide](conduct/methodology/MIGRATION-V1-TO-V2.md) before upgrading a v1 client; v2 has no v1 pack or run-state compatibility path.

A worker receipt is written after each ground, build, fix, or heal worker finishes. `trace.kind: none` drops it. `trace.kind: http` posts it to the URL named by `trace.urlEnv`. `trace.kind: s3` puts it in the bucket named by `trace.bucketEnv`. The ticket loop does not read it. Optional run events are written by `scripts/run-event.sh` and posted only when `DELIVERY_LOOP_EVENT_URL` is set. Credential logs record the slot, endpoint class, and status, never tokens, headers, or request URLs.

## Connector model

The engine consumes capability contracts, not provider names. `tracker`, `worker`, `forge`, and `runtime` are independent selections: a tracker never substitutes for a forge, and a cloud/runtime connector never supplies model work. `adaptersFor(pack, step, connectors)` accepts client-supplied adapters when a provider needs client policy; unknown or incomplete selections fail closed. `runtimeFor(kind, factories)` resolves cloud/runtime connectors, and a runtime declares its own credential environment plus an optional session preflight.

A model connector is one `ModelConnector` with a worker adapter, optional author adapter, and the worker phases it can execute. `requireModelConnector` checks acceptance authoring, ground, build, repair, and owner-heal up front. It never routes a missing phase to another provider. `@delivery-loop/cli/connectors/model` exposes the conformance helper, and `@delivery-loop/cli/adapters/runtime` exposes the runtime registry. Provider-specific construction stays in adapter/config wiring; engine core sees only the neutral contracts.

Cursor credentials use `workerKeys.primary` and `workerKeys.fallback` (defaulting to `CURSOR_API_KEY` and `CURSOR_API_KEY_FALLBACK`); `workerModel` is optional. UI projects can configure `design.figmaTokenEnv`; the Figma token stays in the environment, not the pack.

Licensed under Apache-2.0. See `LICENSE`.

## HTTP worker

`worker: http` posts the start request below to `workerHttp.startUrl`. The loop generates `id`. Without `statusStore`, it reads `workerHttp.statusUrl`. With `statusStore`, the loop writes a pending file through the forge before start and reads the same file afterward. When `runner.identity` is mint, the credential is only the minted token. Otherwise it is the minted token, or the forge token when the mint command is unset. A missing `branch` is created from the default branch. A non-2xx seed fails the worker and does not start. `request` replaces `startUrl`: after the seed the loop opens one forge issue, then assigns it. The runner records the run ID before dispatch. A failed or lost dispatch response is uncertain and does not trigger a replacement; reconcile the recorded run first. Start POSTs are not automatically retried, including after an HTTP 401.

`pollMs` defaults to 15000. `maxWaitMs` defaults to 3600000 and stays inside the hosted job budget of 360 minutes. Join sleeps `pollMs` between reads. `pending` and `running` stay open. `finished` and `failed` stop the wait. A spent `maxWaitMs` cannot establish that the worker stopped: the runner retains the lease and reports `worker-uncertain`.

Header maps name an env var, or `mint` or `gh-token`. `mint` is the minted installation token. `gh-token` is the forge token, and under `runner.identity: mint` that source is also the minted token. No secret is stored in the pack. An http start logs `endpoint=worker-http-start`. A status read logs `endpoint=worker-http-status`. A seed logs `endpoint=worker-http-seed`. An issue create logs `endpoint=worker-request-issue`. An assign logs `endpoint=worker-request-assign`. The request URL and the header values are not written.

`model` is `{ id }` from `workerModel`. An absent `workerModel` omits it. A status URL body that is a base64 document (`encoding` of `base64` and `content`) is decoded as the result. A forge file read is the record itself.

The runner supplies `phase` as `ground`, `build`, `owner-heal`, or `repair`. A relay can use it to select the appropriate security boundary without interpreting untrusted prompt text. Older or direct callers may omit it; a relay that needs the role must refuse an absent value rather than guess.

For an expired worker lease, an HTTP status can include `failure: "terminal"` only when the relay has confirmed that the prior worker can no longer act. `failure: "uncertain"` or an omitted failure value cannot authorize a replacement. Status errors and timeouts are not proof that a worker stopped. New leases bind the worker kind and its optional non-secret scope: a changed backend cannot rejoin or replace the previous run. Leases written before this identity was recorded retain legacy recovery behavior.

```yaml
worker: http
workerModel: <model-id>
workerHttp:
  startUrl: https://<host>/start
  statusUrl: https://<host>/status/{id}
  pollMs: 15000
  maxWaitMs: 3600000
  startHeaders:
    Authorization: <start-token-env>
  statusHeaders:
    Authorization: mint
  statusStore:
    kind: forge
    repo: <owner/name>
    branch: <branch>
    path: worker-results/{id}.json
  request:
    kind: forge-issue
    repo: <owner/name>
    assignee: <login>
    labels:
      - <label>
    trustedRequesters:
      - <login>
```

`request` replaces `startUrl` and requires `statusStore`. The issue title is `worker-request <id>`. The body is a fenced JSON block of the start record plus `requestedBy`. When `trustedRequesters` is set, that list is written next to `requestedBy`. Each entry is a GitHub user login or an app bot login `<slug>[bot]`. A relay accepts `requestedBy` only when it equals one entry. The comparison is the whole login. When that block is longer than 65536 characters, the full JSON is written at `worker-results/<id>.request.json` and the issue body is only that path.

`statusUrl` stays the read path when `statusStore` is absent. `path` must contain `{id}`. The start body sends `statusStore` with that path filled in. The file written before the POST is `{"status":"pending","id","repoUrl","baseRef","requestedAt"}`, plus `phase` when supplied. The relay updates that file. `pending` and `running` stay open. `finished` and `failed` stop the wait.

Start request:

```json
{
  "id": "<request-id>",
  "prompt": "<prompt>",
  "repoUrl": "<repo-url>",
  "baseRef": "<base-ref>",
  "phase": "ground",
  "model": { "id": "<workerModel>" },
  "statusStore": { "repo": "<owner/name>", "branch": "<branch>", "path": "worker-results/<request-id>.json" }
}
```

`statusStore` is present only when that key is set. `path` is the template with `{id}` replaced. Any 2xx is success. The body is ignored. `statusUrl` replaces `{id}`. Without `{id}`, the id is the last path segment. A query string needs `{id}`.

Status response, HTTP 200:

```json
{
  "status": "pending",
  "branch": "<branch>",
  "head": "<sha>",
  "branches": [{ "repoUrl": "<repo-url>", "branch": "<branch>" }],
  "text": "<text>"
}
```

`branch`, `head`, and `branches` may be absent until `finished`. `text` may be empty. A non-2xx status read fails the worker.

## Worker transport building blocks

`@delivery-loop/cli/adapters/devin-api` provides scoped Devin session create and read calls. It does not retry a create: a failed or malformed create response has an unknown outcome and must be reconciled by the caller before another attempt. Devin's reported mode is not a verified model identity.

`@delivery-loop/cli/adapters/devin-sdk` provides the native ACP turn transport used for finality. It attaches to the bound session and runs one finality turn without an output schema. `end_turn` is required; a REST `finished` or `waiting_for_user` status is not completion. The turn's final message and any provider-required structured-output call are ignored, so the client's acceptance callback remains the handoff validator. The transport closes its connection after the turn without cancelling the settled turn.

`devinApi().createOnce` uses `@delivery-loop/cli/adapters/worker-journal` to reserve a private operation before dispatch and bind the returned session ID. Repeated matching calls reuse a bound ID; an unresolved reservation stops instead of creating a second session. The worker rejoins using that bound ID. The caller supplies a binding that identifies its actor, base, requirement revision and phase, and owns reconciliation of uncertain records. The journal must reside on durable, private runner storage; it is not a distributed lock or evidence that a session stopped.

`@delivery-loop/cli/adapters/devin-worker` connects that transport to the worker contract. Its client-supplied admission must provide an exact base SHA, bounded deadline, security profile, optional session ACU cap, and revision-bound operation. The worker snapshots provider-validated structured output before finality; missing or invalid output fails closed. Its required `turns` and `finalize` options then run one bounded native finality turn with no output schema. Only after `end_turn` is the earlier snapshot journaled and passed to the client's acceptance callback. The finalization reservation is bound to the operation, session, snapshot, and finality prompt. A non-`end_turn`, invalid output, lost outcome, or unresolved restart stays uncertain and is not replayed. A restart reuses the stored snapshot without another turn or provider read, even if the session exits or clears its REST projection. There is no SDK-to-REST recovery or alternate completion path. The required acceptance callback must then independently validate session containment, the handoff, the candidate, and any model-identity policy the client requires before reporting a finished result. Missing or nonempty child-session information and a missing or mismatched reported profile stop acceptance; they do not prove child work was prevented or that the profile is effectively enforced. A Devin mode, REST detail, or structured output is not that proof. An expired deadline stops new acceptance but does not itself terminate the remote session; an already-saved receipt may still undergo read-only recovery. The adapter is not enabled by a transport selector such as `worker: http`; a client binds it as its configured worker connector and must not weaken its own gates.

The Devin adapter requires `withTicketLock`, a runner-provided atomic lock that excludes every other runner for that ticket until the protected operation finishes. The ordinary delivery-state lease and the local journal are not atomic distributed locks. Without the lock the engine returns a policy error before dispatch. A process-local test mutex is not evidence of a production lock or of fencing after lock loss.

Build acceptance reserves a durable operation before the client can stage or publish anything. After success it stores bounded candidate metadata and a hash of the handoff, not its text. A confirmed terminal failure is stored with bounded UTF-8 diagnostic text and replayed as terminal after restart, not downgraded to uncertain. A client can recover a finished receipt only by independently revalidating the candidate and reconstructing a result that exactly matches the receipt. An outcome lost before the receipt was durably saved remains uncertain and is never replayed. Journal reservations require durable runner-owned storage and are not a distributed lock.

`sendRepairOnce` reserves each numbered message before posting, with a maximum of three and a fixed per-operation cap. An unknown message blocks later attempts. The client must authorize each attempt with `assertReady` against the actual prior failure and repair state. A successful post only acknowledges the message; it does not prove the worker processed it or that subsequent structured output is fresh. The client must establish that separately before accepting another candidate.

`terminateOnce` targets only a session already bound in the runner's journal. It records intent before DELETE and does not repeat an uncertain request. A confirmed parent termination is not proof that child sessions were prevented or terminated; the caller owns that reconciliation.

`@delivery-loop/cli/adapters/worker-patch` validates an untrusted patch against an exact base and a caller-owned path policy in a separate Git index and object store, then stages it only in a clean runner-owned checkout. It rejects symlinks and submodules. The caller must own and isolate that checkout and independently run quality and acceptance checks.

These are building blocks, not a configured Devin worker. A caller still needs durable request/session state, a safe handoff, model accountability, verification, and the existing DL controller before any delivery.

## Contribute

Clone this repo, branch from `main`, and open a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance. Adapter changes belong in `src/adapters` with tests. The versioned procedure and code-conduct sources are `conduct/methodology/SKILL.md` and `conduct/conduct/SKILL.md`; clients keep project-specific policy and deployment instructions in their overlays.
