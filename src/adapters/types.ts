export type ProgramMilestoneSnapshot = {
  id: string;
  name: string;
  description: string | null;
  sortOrder: number;
};

export type ProgramIssueSnapshot = {
  identifier: string;
  stateName: string;
  labels: string[];
  milestoneId: string | null;
  blockedBy: { identifier: string; stateName: string; relationId?: string }[];
};

export type ProgramSnapshot = {
  projectId: string;
  projectName: string;
  projectUrl: string;
  milestones: ProgramMilestoneSnapshot[];
  issues: ProgramIssueSnapshot[];
};

/** Opaque gate — not a harness enum of product domains. */
export type ProgramPark = {
  kind: string;
  before: "ship" | "intake";
};

export type ProgramBlockedByEdge = {
  blocker: string;
  relationId: string;
};

export type ProgramIssue = {
  id: string;
  blockedBy: string[];
  /** Relation ids for the compiled `blockedBy` edges, when the tracker supplies them. */
  blockedByRelations?: ProgramBlockedByEdge[];
};

export type ProgramSlice = {
  id: string;
  title: string;
  /** How far the factory may go unattended for this slice. */
  afkTo: "complete" | "none";
  intake: "auto" | "park";
  park: ProgramPark[];
  issues: ProgramIssue[];
};

export type DeliveryProgram = {
  id: string;
  spec: string;
  projectName: string | null;
  slices: ProgramSlice[];
};

export type CompileProgramResult = {
  program: DeliveryProgram;
  states: Record<string, string>;
  warnings: string[];
};

export type ParkMilestoneRule = {
  match: string;
  kind: string;
  where?: "name" | "text";
};

export type ProgramTracker = {
  projectSnapshot(name: string): Promise<ProgramSnapshot | null>;
  compileProgram(snapshot: ProgramSnapshot, rules: readonly ParkMilestoneRule[]): CompileProgramResult;
};

export type TicketComment = {
  body: string;
  createdAt?: string;
};

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type TicketAttachment = {
  /** Jira attachment ID. */
  id: string;
  filename: string;
  mimeType: string;
  sourceUrl: string;
};

export type DeliveryStateMarker = { kind: string; body: string; createdAt: string };

export type StageVerificationReceipt = {
  stageId: string;
  target: string;
  outcome: "passed" | "blocked" | "parked" | "not-applicable";
  reason: string;
  criteriaRevision: string;
  deployed: Array<{ repo: string; sha: string }>;
  criteria: Array<{ id: string; outcome: "verified" | "blocked"; evidence: string[] }>;
};

export type DeliveryState = {
  schemaVersion: 2;
  markers: DeliveryStateMarker[];
  stageReceipts: StageVerificationReceipt[];
};

export type TrackerStateStore = {
  readDeliveryState(identifier: string): Promise<DeliveryState>;
  writeDeliveryState(identifier: string, state: DeliveryState): Promise<void>;
};

export type LinearProgramTracker = {
  projectSnapshot(name: string): Promise<ProgramSnapshot | null>;
};

export type Ticket = {
  id: string;
  identifier: string;
  title: string;
  body: string;
  stateName: string;
  labels: string[];
  issueType: string | null;
  assigneeId: string | null;
  fieldValues: Record<string, JsonValue>;
  attachments: TicketAttachment[];
  criteriaRevision: string;
  /** Set when the tracker groups tickets into a project. */
  projectName?: string;
  blockedBy: { identifier: string; stateName: string }[];
  comments: TicketComment[];
  /**
   * Figma URLs from the description, comments, and tracker attachments.
   * The engine also reads URLs still sitting in the text.
   */
  figmaUrls?: string[];
};

/**
 * Environment names a connector owns. The engine uses this metadata to keep
 * connector credentials out of unrelated commands without naming providers.
 */
export type ConnectorEnvironment = {
  /** Names always withheld from command environments. */
  excludeNames?: readonly string[];
  /** Prefixes always withheld from command environments. */
  excludePrefixes?: readonly string[];
  /** Names withheld unless deployment credentials are explicitly allowed. */
  deploymentNames?: readonly string[];
  /** Prefixes withheld unless deployment credentials are explicitly allowed. */
  deploymentPrefixes?: readonly string[];
  /** Names inside a deployment prefix that are configuration, not credentials. */
  deploymentConfigNames?: readonly string[];
};

export type TrackerAdapter = {
  kind: string;
  /** Credentials this tracker needs, expressed without naming the tracker. */
  credentialEnvironment?: ConnectorEnvironment;
  /** False when the tracker must not receive routine grounding handoffs. */
  groundingComment?: boolean;
  /** Optional tracker-native program discovery and compilation capability. */
  program?: ProgramTracker;
  listIntake(opts?: { project?: string }): Promise<Ticket[]>;
  get(identifier: string): Promise<Ticket>;
  comment(identifier: string, body: string): Promise<void>;
  setState(identifier: string, state: string, expectedCriteriaRevision: string): Promise<void>;
  addLabel(identifier: string, label: string): Promise<void>;
  removeLabel(identifier: string, label: string): Promise<void>;
  stateStore: TrackerStateStore;
};

export const WORKER_PHASES = ["ground", "build", "repair", "owner-heal"] as const;
export type WorkerPhase = (typeof WORKER_PHASES)[number];
export const MODEL_PHASES = ["author", ...WORKER_PHASES] as const;
export type ModelPhase = (typeof MODEL_PHASES)[number];

/** One model-driven acceptance-authoring session. */
export type AuthorSession = {
  id: string;
  reply(prompt: string, deadline: number): Promise<string>;
  close(): Promise<void>;
};

/** Inputs the runner binds to an acceptance-author session. */
export type AuthorStart = {
  prompt: string;
  deadline: number;
  /** Client-owned repository/context data; the engine does not interpret it. */
  directory?: string;
  context?: unknown;
  artifacts?: unknown;
};

/** A connector's acceptance-authoring capability. */
export type AuthorAdapter = {
  kind: string;
  start(input: AuthorStart): Promise<AuthorSession>;
};

/**
 * One configured model connector. The same connector supplies every required
 * model-driven phase; an omitted capability fails closed before dispatch.
 */
export type ModelConnector = {
  kind: string;
  phases: readonly WorkerPhase[];
  worker: WorkerAdapter;
  author?: AuthorAdapter;
};

/** Cloud/runtime concerns that must run before a stage command. */
export type RuntimeConnector = {
  kind: string;
  credentialEnvironment?: ConnectorEnvironment;
  refreshEnvironment?(env: NodeJS.ProcessEnv): Promise<void>;
};

export type WorkerStart = {
  prompt: string;
  repoUrl: string;
  baseRef: string;
  /** Trusted lifecycle role, supplied by the runner rather than inferred from prompt text. */
  phase?: WorkerPhase;
  /** Runner-owned requirement revision for restart and result admission. */
  criteriaRevision?: string;
  /** Runner-owned ticket identity; never infer it from prompt text. */
  identifier?: string;
  /**
   * Branch a repair continues. The runner resolves its exact head and owns
   * publication; the worker must not infer this from prompt text.
   */
  targetBranch?: string;
  /** Persist the stable run ID before a dispatch that could create remote work. */
  onDispatch?: (runId: string) => Promise<void>;
};

export type WorkerResult = {
  status: "running" | "finished" | "failed";
  /** Terminal only when the adapter confirmed the previous worker can no longer act. */
  failure?: "terminal" | "uncertain";
  branch?: string;
  head?: string;
  /** Every repo the agent pushed. Land matches these to the work order. */
  branches?: { repoUrl: string; branch: string }[];
  /** The model the run actually used, when the worker reports it. */
  model?: string;
  /** Worker-reported vendor, such as `cursor`. Absent when the status file omits it. */
  vendor?: string;
  /** Vendor run id, such as a Cursor `bc-` id. Absent when the status file omits it. */
  vendorRunId?: string;
  text: string;
};

/** Provider-neutral execution semantics declared by each worker adapter. */
export type WorkerRuntimeContract = {
  /** Whether dispatch and recovery require a runner-owned atomic ticket lock. */
  lease: "none" | "atomic";
  /** Who publishes the validated candidate: the worker or the runner. */
  publication: "worker" | "runner";
  /** Stable, non-secret, adapter-owned identity for the worker backend. */
  scope: string;
};

export type WorkerAdapter = {
  kind: string;
  /** Credentials this worker needs, expressed without naming the worker. */
  credentialEnvironment?: ConnectorEnvironment;
  /**
   * Resolve execution semantics without exposing provider identity to the
   * engine. Implementations may use the phase/repository input but must not
   * inspect prompt contents.
   */
  contractFor(input: WorkerStart): WorkerRuntimeContract;
  start(input: WorkerStart): Promise<{ runId: string }>;
  join(runId: string, context?: { criteriaRevision: string; identifier?: string }): Promise<WorkerResult>;
  /** Rebuild a join token from a persisted lease identifier when the adapter needs one. Null means the local route is gone. */
  resumeRun?(leaseId: string): string | null;
};


export type PullRequest = {
  number: number;
  url: string;
  headSha: string;
  branch: string;
  /** False when this call adopted a pull request that was already open. */
  created: boolean;
};

export type QualityProbe = {
  state: "success" | "failure" | "pending";
  detail: string;
  /** Present when no quality run exists for the SHA. */
  committedAt?: string;
};

/** A named check on one commit. `headSha` null means no run for that commit. */
export type DesignCheckProbe = {
  state: "success" | "failure" | "pending" | "missing";
  detail: string;
  headSha: string | null;
};

/** What the forge knows before a merge. `unknown` means the host has not computed it yet. */
export type Mergeability = "clean" | "behind" | "conflict" | "blocked" | "unknown";

/**
 * `base...head` from the forge.
 * `identical` and `behind` have nothing of their own to merge.
 * `unknown` means the host did not answer; the lander still tries.
 */
export type CompareStatus = "ahead" | "behind" | "identical" | "diverged" | "unknown";

export type PullMerge = {
  state: Mergeability;
  headSha: string;
};

/** One pull request on a head branch. `merged` carries the squash commit. */
export type ListedPull = {
  number: number;
  url: string;
  headSha: string;
  branch: string;
  base: string;
  state: "open" | "merged" | "closed";
  mergedSha: string | null;
};

export type ForgeAdapter = {
  /** Credentials this forge needs, expressed without naming the forge. */
  credentialEnvironment?: ConnectorEnvironment;
  openPullRequest(input: {
    repoUrl: string;
    title: string;
    body: string;
    head: string;
    base: string;
  }): Promise<PullRequest>;
  quality(input: { repoUrl: string; headSha: string; workflow: string }): Promise<QualityProbe>;
  /** Whether a hosted CI run still owns a delivery lease. Null means unknown. */
  hostedRunActive?(runId: string): boolean | null;
  /**
   * One check run on `headSha`. A run recorded on another sha is not a result.
   * Forges that have no check API omit this.
   */
  designCheck?(input: { repoUrl: string; headSha: string; name: string }): Promise<DesignCheckProbe>;
  /**
   * One startup probe of the forge credential. A forge with nothing to probe
   * omits this. Non-mint failures are logged; a mint failure stops the run.
   */
  probeCredentials?(): Promise<void>;
  /**
   * One empty commit on an existing head so a pull_request workflow can start.
   * Returns the new SHA, or null when this head already requested that run.
   */
  requestQualityRun(input: {
    repoUrl: string;
    branch: string;
    headSha: string;
    message: string;
  }): Promise<string | null>;
  /** Read whether this pull request can merge. A git forge with no pull request reports `clean`. */
  mergeability(input: { repoUrl: string; number: number }): Promise<PullMerge>;
  /** Compare trunk (`base`) to the branch or commit (`head`). */
  compare(input: { repoUrl: string; base: string; head: string }): Promise<CompareStatus>;
  /** Atomically advance `base` from expectedBaseSha to the verified source head. */
  directLand(input: {
    repoUrl: string;
    branch: string;
    base: string;
    expectedHeadSha: string;
    expectedBaseSha: string;
  }): Promise<string>;
  /**
   * Delete a branch the engine has landed. The delete is conditional: it happens only while the
   * remote branch still points at `expectedSha`, so a branch that moved since the landing is
   * never lost. An already absent branch is not an error. Forges that cannot delete a branch omit
   * this. The engine never asks to delete a repo's trunk.
   */
  deleteBranch?(input: {
    repoUrl: string;
    branch: string;
    expectedSha: string;
  }): Promise<"deleted" | "absent">;
  /**
   * Pull requests for one head branch. Forges without a pull-request list omit this.
   */
  listPullRequests?(input: {
    repoUrl: string;
    head: string;
    base: string;
  }): Promise<ListedPull[]>;
  /**
   * Put the trunk commits onto the branch. A git forge has nothing to update
   * until `squashMerge`. An already up-to-date branch resolves.
   */
  updateBranch(input: { repoUrl: string; number: number; expectedHeadSha?: string }): Promise<void>;
  squashMerge(input: {
    repoUrl: string;
    number: number;
    /** Set for a git merge. GitHub squash uses `number`. */
    branch?: string;
    base?: string;
    /** Current pull request head. GitHub rejects the merge when it moved. */
    headSha?: string;
  }): Promise<string>;
  dispatch(input: { workflow: string; ref: string; inputs: Record<string, string> }): Promise<void>;
  /**
   * Read one text file on a branch. The credential line uses `endpoint`.
   * Absent when this forge has no file API.
   */
  readTextFile?(input: {
    repo: string;
    branch: string;
    path: string;
    endpoint: string;
  }): Promise<{ status: number; text: string }>;
  /**
   * Write one text file on a branch, creating the branch from the default
   * branch when it is missing. Returns the write status. The credential
   * line uses `endpoint`.
   */
  writeTextFile?(input: {
    repo: string;
    branch: string;
    path: string;
    text: string;
    message: string;
    endpoint: string;
  }): Promise<{ status: number; actor: string }>;
  /** Open one issue. The credential line uses `endpoint`. Returns the issue number on 2xx. */
  createIssue?(input: {
    repo: string;
    title: string;
    body: string;
    labels?: string[];
    endpoint: string;
  }): Promise<{ status: number; number: number }>;
  /** Assign one issue. A separate call so the forge emits an assignment event. */
  assignIssue?(input: {
    repo: string;
    number: number;
    assignee: string;
    endpoint: string;
  }): Promise<number>;
  /** Login for the credential that writes issues. Empty when the credential has no user. */
  actorLogin?(): Promise<string>;
};

export type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export function githubRepoFromUrl(url: string): { owner: string; repo: string } {
  const match = url.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/i);
  if (!match) throw new Error(`Not a GitHub repo URL: ${url}`);
  return { owner: match[1], repo: match[2] };
}
