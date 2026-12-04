import { CloudDevin, type StandardSchema } from "@cognition-ai/sdk";

export type DevinTurnRequest = {
  sessionId: string;
  prompt: string;
  schema: Record<string, unknown>;
  signal: AbortSignal;
};

export type DevinTurnOutcome = {
  stopReason: string;
  output: unknown;
};

export type DevinTurnRunner = (request: DevinTurnRequest) => Promise<DevinTurnOutcome>;

export type DevinSdkTurns = {
  apiKey: string;
  orgId: string;
  baseUrl: string;
  /** Bounds each SDK connection and attach operation, independently of the turn. */
  timeoutMs?: number;
};

const passthrough: StandardSchema<unknown> = {
  "~standard": {
    version: 1,
    vendor: "delivery-loop",
    // The client's acceptance callback owns validation. The SDK still needs a
    // Standard Schema so it can append the explicit JSON Schema instruction.
    validate: (value) => ({ value }),
  },
};

function bounded<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("Devin SDK operation timed out"));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function configuration(options: DevinSdkTurns): { apiKey: string; orgId: string; baseUrl: string; timeoutMs: number } {
  let url: URL;
  try { url = new URL(options.baseUrl); } catch { throw new Error("Invalid Devin SDK configuration"); }
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      !/^[A-Za-z0-9_-]+$/.test(options.orgId) || !options.apiKey.trim() ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error("Invalid Devin SDK configuration");
  }
  return { apiKey: options.apiKey, orgId: options.orgId, baseUrl: url.origin, timeoutMs };
}

/** Native ACP turns are the completion authority; REST status is only a hint. */
export function devinSdkTurns(options: DevinSdkTurns): DevinTurnRunner {
  const config = configuration(options);
  return async ({ sessionId, prompt, schema, signal }) => {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId) || !prompt.trim() ||
        !schema || typeof schema !== "object" || Array.isArray(schema) ||
        !signal || typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") {
      throw new Error("Invalid Devin finalization turn");
    }
    const attachId = sessionId.startsWith("devin-") ? sessionId : `devin-${sessionId}`;
    let cloud: CloudDevin | undefined;
    try {
      const connecting = CloudDevin.connect({
        apiKey: config.apiKey,
        orgId: config.orgId,
        baseUrl: config.baseUrl,
      });
      cloud = await bounded(connecting, config.timeoutMs, () => {
        void connecting.then((late) => late.close()).catch(() => {});
      });
      const session = await bounded(cloud.attach(attachId), config.timeoutMs, () => cloud?.close());
      const turn = session.run(prompt, {
        output: passthrough,
        jsonSchema: schema,
        signal,
      });
      await turn.accepted;
      const outcome = await turn;
      if (outcome.stopReason !== "end_turn") {
        return { stopReason: outcome.stopReason, output: undefined };
      }
      return { stopReason: outcome.stopReason, output: outcome.output };
    } finally {
      // close() only closes the transport. closeSession() would cancel our turn.
      // A transport close failure must not discard an already-settled end_turn.
      try { cloud?.close(); } catch { /* the turn outcome is already decided */ }
    }
  };
}