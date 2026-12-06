/** One credential call. The line carries the slot, the endpoint class, and the status. */

export type CredentialNote = {
  slot: string;
  endpoint: string;
  status: number;
  /** Set when the mint ran again because the previous token was near expiry. */
  refresh?: boolean;
  /** Short API reason. A token, a header, or a URL is not a reason. */
  detail?: string;
};

export type CredentialNoteFn = (call: CredentialNote) => void;

const LABEL = /^[a-z][a-z0-9-]{0,39}$/;
const SLOTS = new Set<string>();
const ENDPOINTS = new Set<string>();

/**
 * Register connector-owned credential labels. Built-ins register from the
 * adapter layer; a new connector can register its own vocabulary without
 * editing engine core. Strict labels keep secrets out of logs.
 */
export function registerCredentialVocabulary(input: {
  slots?: readonly string[];
  endpoints?: readonly string[];
}): void {
  for (const [kind, values, target] of [
    ["slot", input.slots ?? [], SLOTS],
    ["endpoint", input.endpoints ?? [], ENDPOINTS],
  ] as const) {
    for (const value of values) {
      if (!LABEL.test(value)) {
        throw new Error(`Invalid credential ${kind} vocabulary`);
      }
      target.add(value);
    }
  }
}

type CountKey = { slot: string; endpoint: string; status: number; count: number };

const counts = new Map<string, CountKey>();

function cleanToken(value: string, allowed: ReadonlySet<string>): string {
  return allowed.has(value) ? value : "unknown";
}

function cleanStatus(status: number): number {
  if (!Number.isInteger(status) || status < 0 || status > 599) return 0;
  return status;
}

function cleanDetail(detail: string | undefined): string {
  if (!detail) return "";
  const clean = detail.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!clean || /https?:\/\//i.test(clean) || /bearer\s/i.test(clean)) return "";
  return clean;
}

export function formatCredentialLine(call: CredentialNote): string {
  const slot = cleanToken(call.slot, SLOTS);
  const endpoint = cleanToken(call.endpoint, ENDPOINTS);
  const status = cleanStatus(call.status);
  const refresh = call.refresh ? " refresh=1" : "";
  const detail = cleanDetail(call.detail);
  const suffix = detail ? ` detail=${detail}` : "";
  return `credential slot=${slot} endpoint=${endpoint} status=${status}${refresh}${suffix}`;
}

export function formatCredentialSummary(row: CountKey): string {
  return `credential summary slot=${row.slot} endpoint=${row.endpoint} status=${row.status} count=${row.count}`;
}

/** The run log prefixes every credential line. */
export function credentialLogText(line: string): string {
  return `[delivery-loop] ${line}`;
}

function remember(call: CredentialNote, bucket: Map<string, CountKey>): void {
  const slot = cleanToken(call.slot, SLOTS);
  const endpoint = cleanToken(call.endpoint, ENDPOINTS);
  const status = cleanStatus(call.status);
  const key = `${slot}\0${endpoint}\0${status}`;
  const row = bucket.get(key);
  if (row) row.count += 1;
  else bucket.set(key, { slot, endpoint, status, count: 1 });
}

export function summaryLines(bucket: Map<string, CountKey>): string[] {
  return [...bucket.values()]
    .sort((a, b) =>
      a.slot === b.slot
        ? a.endpoint === b.endpoint
          ? a.status - b.status
          : a.endpoint < b.endpoint
            ? -1
            : 1
        : a.slot < b.slot
          ? -1
          : 1,
    )
    .map(formatCredentialSummary);
}

function defaultWrite(line: string): void {
  process.stderr.write(`${credentialLogText(line)}\n`);
}

/** Record one call. `write` receives the line without the run-log prefix. */
export function noteCredential(call: CredentialNote, write?: (line: string) => void): void {
  const line = formatCredentialLine(call);
  (write ?? defaultWrite)(line);
  remember(call, counts);
}

export function credentialSummaryLines(): string[] {
  return summaryLines(counts);
}

/** One line per slot, endpoint class, and status. Nothing is written when no call was recorded. */
export function writeCredentialSummary(): void {
  for (const line of credentialSummaryLines()) defaultWrite(line);
}

export function mintCallStatus(exitStatus: number | null, ok: boolean): number {
  if (ok) return 200;
  if (typeof exitStatus === "number" && exitStatus > 0 && exitStatus <= 599) return exitStatus;
  return 0;
}

export function noteMint(input: {
  exitStatus: number | null;
  ok: boolean;
  refresh?: boolean;
  note?: CredentialNoteFn;
}): void {
  const note = input.note ?? noteCredential;
  note({
    slot: "mint",
    endpoint: "mint",
    status: mintCallStatus(input.exitStatus, input.ok),
    refresh: input.refresh,
  });
}

/** Runs once after HTTP 401. True means the next attempt must send a new credential. */
export type CredentialReacquire = () => boolean | Promise<boolean>;

/**
 * One authenticated call.
 *
 * HTTP 401 is an invalid credential (RFC 6750 `invalid_token`): expired,
 * revoked, or malformed. An expired installation token and a rejected app
 * token are both 401, and either can happen before the stated expiry. When
 * `reacquire` is set it runs once and the call runs once more.
 * The request closure must read the credential when it runs. A second 401
 * is returned. HTTP 403 is a scope or permission denial, not a new
 * credential, and is not retried. A static secret passes no `reacquire`.
 */
export async function credentialFetch(
  slot: string,
  endpoint: string,
  run: () => Promise<Response>,
  note: CredentialNoteFn = noteCredential,
  detailOf?: (response: Response) => Promise<string | undefined>,
  reacquire?: CredentialReacquire,
): Promise<Response> {
  const once = async (refresh: boolean): Promise<Response> => {
    let response: Response;
    try {
      response = await run();
    } catch (error) {
      note({ slot, endpoint, status: 0 });
      throw error;
    }
    let detail: string | undefined;
    if (!response.ok && detailOf) {
      try {
        detail = await detailOf(response.clone());
      } catch {
        detail = undefined;
      }
    }
    note({ slot, endpoint, status: response.status, detail, ...(refresh ? { refresh: true } : {}) });
    return response;
  };
  const response = await once(false);
  if (response.status !== 401 || !reacquire) return response;
  if (!(await reacquire())) return response;
  return once(true);
}

/** Isolated recorder for tests. It does not write to the process log. */
export function createCredentialRecorder(): {
  note: CredentialNoteFn;
  lines: () => string[];
  summaryLines: () => string[];
} {
  const lines: string[] = [];
  const bucket = new Map<string, CountKey>();
  return {
    note(call) {
      lines.push(formatCredentialLine(call));
      remember(call, bucket);
    },
    lines: () => [...lines],
    summaryLines: () => summaryLines(bucket),
  };
}
