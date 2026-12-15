import { createHash } from "node:crypto";
import type { workerJournal } from "./worker-journal.ts";

type DevinStatus = "new" | "claimed" | "running" | "suspended" | "resuming" | "exit" | "error";

export type DevinSession = {
  id: string;
  status: DevinStatus;
  detail: string | null;
  mode: string | null;
  structuredOutput: Record<string, unknown> | null;
  acusConsumed: number;
  /** Null means the provider did not establish whether children exist. */
  childSessionIds: string[] | null;
  /** The provider's reported binding is evidence to check, not an enforcement guarantee. */
  securityProfile: { selection: "inherit" | "none" | "profile"; profileId: string | null } | null;
};

export type DevinCreateRequest = {
  prompt: string;
  repo: string;
  profileId: string;
  maxAcu?: number;
  schema: Record<string, unknown>;
  /** Runner-uploaded attachment URLs; never worker-supplied URLs. */
  attachmentUrls?: string[];
};

export type DevinAttachment = {
  id: string;
  name: string;
  url: string;
};

export class DevinApiError extends Error {
  /** A create request may have been accepted even when no usable response arrived. */
  readonly outcomeUnknown: boolean;

  constructor(
    readonly operation: "create" | "get" | "message" | "terminate" | "upload",
    readonly status: number | null,
  ) {
    super(`Devin ${operation} ${status === null ? "outcome unknown" : `failed (HTTP ${status})`}`);
    this.outcomeUnknown = operation !== "get";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function status(value: unknown): DevinStatus {
  switch (value) {
    case "new": case "claimed": case "running": case "suspended":
    case "resuming": case "exit": case "error": return value;
    default: throw new Error("Devin returned an unknown session status");
  }
}

function session(value: unknown): DevinSession {
  if (!record(value) || typeof value.session_id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value.session_id) ||
      typeof value.acus_consumed !== "number" || !Number.isFinite(value.acus_consumed) || value.acus_consumed < 0 ||
      (value.status_detail != null && typeof value.status_detail !== "string") ||
      (value.devin_mode != null && typeof value.devin_mode !== "string") ||
      (value.child_session_ids != null && (!Array.isArray(value.child_session_ids) ||
        !value.child_session_ids.every((id: unknown) => typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id)))) ||
      (value.structured_output != null && !record(value.structured_output))) {
    throw new Error("Devin returned an invalid session");
  }
  let securityProfile: DevinSession["securityProfile"] = null;
  if (value.security_profile != null) {
    const profile = value.security_profile;
    if (!record(profile) ||
        (profile.profile_id != null && (typeof profile.profile_id !== "string" || !profile.profile_id))) {
      throw new Error("Devin returned an invalid security profile");
    }
    if (profile.selection !== "inherit" && profile.selection !== "none" && profile.selection !== "profile") {
      throw new Error("Devin returned an invalid security profile");
    }
    securityProfile = { selection: profile.selection, profileId: profile.profile_id ?? null };
  }
  return {
    id: value.session_id,
    status: status(value.status),
    detail: value.status_detail ?? null,
    mode: value.devin_mode ?? null,
    structuredOutput: value.structured_output ?? null,
    acusConsumed: value.acus_consumed,
    childSessionIds: value.child_session_ids ?? null,
    securityProfile,
  };
}

function validAttachmentUrls(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 32 && value.every((url) =>
    typeof url === "string" && url.length > 0 && url.length <= 4096 && !/[\0\r\n]/.test(url));
}

function attachment(value: unknown): DevinAttachment {
  if (!record(value) ||
      typeof value.attachment_id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value.attachment_id) ||
      typeof value.name !== "string" || !value.name.trim() || value.name.length > 512 || /[\0\r\n]/.test(value.name) ||
      typeof value.url !== "string" || !value.url.trim() || value.url.length > 4096 || /[\0\r\n]/.test(value.url)) {
    throw new Error("Devin returned an invalid attachment");
  }
  return { id: value.attachment_id, name: value.name, url: value.url };
}

export function validateDevinCreate(options: DevinCreateRequest): void {
  if (!options || typeof options !== "object" ||
      typeof options.prompt !== "string" || !options.prompt.trim() ||
      typeof options.repo !== "string" || !options.repo.trim() ||
      typeof options.profileId !== "string" || !options.profileId.trim() ||
      (options.maxAcu !== undefined && (!Number.isSafeInteger(options.maxAcu) || options.maxAcu <= 0)) ||
      (options.attachmentUrls !== undefined && !validAttachmentUrls(options.attachmentUrls)) ||
      !record(options.schema) || Buffer.byteLength(JSON.stringify(options.schema)) > 64 * 1024) {
    throw new Error("Invalid Devin session request");
  }
}

/** Transport only: the caller owns durable intent, reconciliation, and proof. */
export function devinApi(input: {
  baseUrl: string;
  organization: string;
  token: string;
  timeoutMs: number;
  fetch?: typeof fetch;
}) {
  let origin: URL;
  try {
    origin = new URL(input.baseUrl);
  } catch {
    throw new Error("Invalid Devin API configuration");
  }
  if (origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash ||
      !/^[A-Za-z0-9_-]+$/.test(input.organization) || !input.token.trim() ||
      !Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 120_000) {
    throw new Error("Invalid Devin API configuration");
  }
  const endpoint = `${origin.origin}/v3/organizations/${input.organization}/sessions`;
  const attachmentEndpoint = `${origin.origin}/v3/organizations/${input.organization}/attachments`;
  const operationTag = (id: string) => {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error("Invalid Devin operation ID");
    return `delivery-loop-${createHash("sha256").update(JSON.stringify([endpoint, id])).digest("hex")}`;
  };
  const readResponse = async (
    operation: "create" | "get" | "message" | "terminate" | "upload",
    response: Response,
  ): Promise<unknown> => {
    if (!response.ok) throw new DevinApiError(operation, response.status);
    try {
      if (!response.body) throw new Error("Missing response body");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1024 * 1024) {
          void reader.cancel().catch(() => {});
          throw new Error("Response exceeds limit");
        }
        chunks.push(chunk.value);
      }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      // A successful POST with a lost or malformed response is also uncertain.
      throw new DevinApiError(operation, null);
    }
  };
  const request = async (operation: "create" | "get" | "message" | "terminate", url: string, body?: unknown): Promise<DevinSession> => {
    let response: Response;
    try {
      response = await (input.fetch ?? fetch)(url, {
        method: operation === "get" ? "GET" : operation === "terminate" ? "DELETE" : "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-cog-org-id": input.organization,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(input.timeoutMs),
      });
    } catch {
      // A failed POST may already have created a session. Never retry it here.
      throw new DevinApiError(operation, null);
    }
    try {
      return session(await readResponse(operation, response));
    } catch (error) {
      if (error instanceof DevinApiError) throw error;
      throw new DevinApiError(operation, null);
    }
  };
  const create = async (options: DevinCreateRequest, tag: string): Promise<DevinSession> => {
    validateDevinCreate(options);
    return request("create", endpoint, {
      prompt: options.prompt,
      repos: [options.repo],
      ...(options.maxAcu === undefined ? {} : { max_acu_limit: options.maxAcu }),
      ...(options.attachmentUrls?.length ? { attachment_urls: options.attachmentUrls } : {}),
      memory_enabled: false,
      secret_ids: [],
      knowledge_ids: [],
      security_profile: { profile_id: options.profileId },
      structured_output_required: true,
      structured_output_schema: options.schema,
      tags: [tag],
    });
  };
  const get = async (id: string): Promise<DevinSession> => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid Devin session ID");
    const result = await request("get", `${endpoint}/${id}`);
    if (result.id !== id) throw new Error("Devin returned a different session");
    return result;
  };
  return {
    leaseScope: createHash("sha256").update(endpoint).digest("hex"),
    /** Search hint only: a tag does not prove a session's identity or completion. */
    operationTag,
    /** Reserve before dispatch; an uncertain create can never be repeated automatically. */
    async createOnce(options: DevinCreateRequest, context: {
      id: string;
      binding: string;
      journal: ReturnType<typeof workerJournal>;
    }): Promise<{ sessionId: string; created: boolean }> {
      if (!context.binding.trim() || Buffer.byteLength(context.binding) > 4096) throw new Error("Invalid Devin operation binding");
      validateDevinCreate(options);
      const fingerprint = createHash("sha256").update(JSON.stringify({ endpoint, binding: context.binding, options })).digest("hex");
      const reservation = context.journal.reserve(context.id, fingerprint, context.binding);
      if (reservation.state === "bound") return { sessionId: reservation.remoteId, created: false };
      if (reservation.state === "unknown") throw new Error("Devin session creation outcome is unknown; reconcile before continuing");
      const created = await create(options, operationTag(context.id));
      context.journal.bind(context.id, fingerprint, created.id);
      return { sessionId: created.id, created: true };
    },
    get,
    /**
     * Upload runner-checked evidence bytes. The returned URL is a capability
     * for this organization; callers must treat it as sensitive and bind it
     * to the session request rather than a prompt.
     */
    async uploadAttachment(upload: {
      name: string;
      bytes: Uint8Array;
      contentType?: string;
    }): Promise<DevinAttachment> {
      if (!upload || typeof upload.name !== "string" || !upload.name.trim() ||
          upload.name.length > 512 || /[\0\r\n]/.test(upload.name) ||
          !(upload.bytes instanceof Uint8Array) || upload.bytes.byteLength === 0 ||
          upload.bytes.byteLength > 25 * 1024 * 1024 ||
          (upload.contentType !== undefined &&
            (typeof upload.contentType !== "string" || !upload.contentType.trim() ||
              upload.contentType.length > 200 || /[\0\r\n]/.test(upload.contentType)))) {
        throw new Error("Invalid Devin attachment upload");
      }
      const body = new FormData();
      body.append(
        "file",
        new Blob([upload.bytes], {
          type: upload.contentType ?? "application/octet-stream",
        }),
        upload.name,
      );
      let response: Response;
      try {
        response = await (input.fetch ?? fetch)(attachmentEndpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${input.token}`,
            Accept: "application/json",
            "x-cog-org-id": input.organization,
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(input.timeoutMs),
        });
      } catch {
        throw new DevinApiError("upload", null);
      }
      const value = await readResponse("upload", response);
      try {
        return attachment(value);
      } catch {
        throw new DevinApiError("upload", null);
      }
    },
    /** Terminate only a session bound to this runner; never replay an uncertain request. */
    async terminateOnce(input: { operationId: string; binding: string; journal: ReturnType<typeof workerJournal> }):
      Promise<{ status: "terminated" | "already-terminated" }> {
      if (!/^[A-Za-z0-9_-]{1,90}$/.test(input.operationId)) throw new Error("Invalid Devin operation ID");
      const parent = input.journal.lookup(input.operationId);
      if (parent.state !== "bound" || !parent.binding || parent.binding !== input.binding) {
        throw new Error("Devin termination does not match a bound operation");
      }
      const id = `${input.operationId}-terminate`;
      const fingerprint = createHash("sha256").update(JSON.stringify({ endpoint, session: parent.remoteId, binding: input.binding, operation: "terminate" })).digest("hex");
      const reserved = input.journal.reserve(id, fingerprint, input.binding);
      if (reserved.state === "bound") return { status: "already-terminated" };
      if (reserved.state === "unknown") throw new Error("Devin termination outcome is unknown; reconcile before continuing");
      const terminated = await request("terminate", `${endpoint}/${parent.remoteId}`);
      if (terminated.id !== parent.remoteId || terminated.status !== "exit") {
        throw new Error("Devin termination could not be confirmed");
      }
      input.journal.bind(id, fingerprint, parent.remoteId);
      return { status: "terminated" };
    },
    /** One numbered repair message per operation; a lost response is never replayed. */
    async sendRepairOnce(input: { operationId: string; binding: string; message: string; attempt: number; maxAttempts: number;
      journal: ReturnType<typeof workerJournal>; assertReady: () => Promise<void> }): Promise<{ sent: boolean }> {
      // The v3 message endpoint accepts 1-2083 characters; bound before reserving.
      if (!/^[A-Za-z0-9_-]{1,90}$/.test(input.operationId) || !input.message.trim() ||
          [...input.message].length > 2083 || !Number.isInteger(input.maxAttempts) ||
          input.maxAttempts < 1 || input.maxAttempts > 3 || !Number.isInteger(input.attempt) ||
          input.attempt < 1 || input.attempt > input.maxAttempts || typeof input.assertReady !== "function") {
        throw new Error("Invalid Devin repair request");
      }
      const parent = input.journal.lookup(input.operationId);
      if (parent.state !== "bound" || !parent.binding || parent.binding !== input.binding) {
        throw new Error("Devin repair does not match a bound operation");
      }
      const repairBinding = JSON.stringify({ binding: input.binding, maxAttempts: input.maxAttempts });
      for (let attempt = 1; attempt < input.attempt; attempt++) {
        let previous;
        try { previous = input.journal.lookup(`${input.operationId}-repair-${attempt}`); }
        catch { throw new Error("Previous Devin repair is not reconciled"); }
        if (previous.state !== "bound" || previous.remoteId !== parent.remoteId || previous.binding !== repairBinding) {
          throw new Error("Previous Devin repair is not reconciled");
        }
      }
      // The client checks the prior result and authorizes this exact failure before another paid turn.
      await input.assertReady();
      const id = `${input.operationId}-repair-${input.attempt}`;
      const fingerprint = createHash("sha256").update(JSON.stringify({ endpoint, session: parent.remoteId,
        binding: input.binding, message: input.message, attempt: input.attempt, maxAttempts: input.maxAttempts })).digest("hex");
      const reserved = input.journal.reserve(id, fingerprint, repairBinding);
      if (reserved.state === "bound") return { sent: false };
      if (reserved.state === "unknown") throw new Error("Devin repair message outcome is unknown; reconcile before continuing");
      const sent = await request("message", `${endpoint}/${parent.remoteId}/messages`, { message: input.message });
      if (sent.id !== parent.remoteId) throw new Error("Devin returned a different session");
      input.journal.bind(id, fingerprint, parent.remoteId);
      return { sent: true };
    },
  };
}
