import assert from "node:assert/strict";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkerResult } from "./types.ts";

export type WorkerReceipt = Omit<WorkerResult, "status" | "text" | "failure"> & { status: "finished"; textHash: string };
export const WORKER_JOURNAL_MAX_OUTPUT_BYTES = 1024 * 1024;
// The stored output is a JSON string, so the outer record may escape it again.
const MAX_RECORD_BYTES = 2 * WORKER_JOURNAL_MAX_OUTPUT_BYTES + 64 * 1024;
export const WORKER_JOURNAL_MAX_TERMINAL_BYTES = 64 * 1024;
type JournalRecord = {
  version: 1;
  fingerprint: string;
  remoteId: string | null;
  binding?: string;
  receipt?: WorkerReceipt;
  /** Canonical JSON for a finalized handoff, bounded and private like a receipt. */
  output?: string;
  /** A confirmed terminal failure is replayed instead of becoming uncertain. */
  terminal?: string;
};
export type Reservation = { state: "new" | "unknown" } | { state: "bound"; remoteId: string };

function parseReceipt(value: unknown, stored: boolean): WorkerReceipt {
  assert(value && typeof value === "object" && !Array.isArray(value), "Invalid worker receipt");
  const row = value as Record<string, unknown>;
  assert(Object.keys(row).every((key) => ["status", "failure", stored ? "textHash" : "text", "branch", "head", "branches", "model"].includes(key)) &&
    row.status === "finished" && row.failure === undefined &&
    (stored ? typeof row.textHash === "string" && /^[a-f0-9]{64}$/.test(row.textHash)
      : typeof row.text === "string" && Buffer.byteLength(row.text) <= 128 * 1024),
    "Invalid worker receipt");
  const optional = (field: unknown, max: number) => {
    assert(field === undefined || (typeof field === "string" && field.length > 0 && Buffer.byteLength(field) <= max && !/[\0\r\n]/.test(field)),
      "Invalid worker receipt field");
    return field;
  };
  const branch = optional(row.branch, 512);
  const head = optional(row.head, 256);
  const model = optional(row.model, 512);
  let branches: WorkerResult["branches"];
  if (row.branches !== undefined) {
    assert(Array.isArray(row.branches) && row.branches.length <= 64, "Invalid worker receipt branches");
    branches = row.branches.map((item: unknown) => {
      assert(item && typeof item === "object" && !Array.isArray(item), "Invalid worker receipt branch");
      const entry = item as Record<string, unknown>;
      assert(Object.keys(entry).every((key) => key === "repoUrl" || key === "branch"), "Invalid worker receipt branch");
      const repoUrl = optional(entry.repoUrl, 2048);
      const name = optional(entry.branch, 512);
      assert(typeof repoUrl === "string" && typeof name === "string", "Invalid worker receipt branch");
      return { repoUrl, branch: name };
    });
  }
  const textHash = stored && typeof row.textHash === "string" ? row.textHash
    : createHash("sha256").update(typeof row.text === "string" ? row.text : "").digest("hex");
  return { status: "finished", textHash,
    ...(typeof branch === "string" ? { branch } : {}), ...(typeof head === "string" ? { head } : {}),
    ...(typeof model === "string" ? { model } : {}), ...(branches ? { branches } : {}) };
}

/** A private runner-owned journal. Unknown reservations are never dispatched again. */
export function workerJournal(directory: string) {
  assert(isAbsolute(directory), "Worker journal directory must be absolute");
  assert(typeof constants.O_NOFOLLOW === "number", "Worker journal requires no-follow file access");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  assert(info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o077) === 0,
    "Worker journal directory must be private and not a symlink");
  assert.equal(realpathSync(directory), resolve(directory), "Worker journal path must be canonical");
  if (process.getuid) assert.equal(info.uid, process.getuid(), "Worker journal owner differs");

  const pathFor = (id: string) => {
    assert(/^[A-Za-z0-9_-]{1,100}$/.test(id), "Invalid worker operation ID");
    return join(directory, `${id}.json`);
  };
  const syncDirectory = () => {
    const fd = openSync(directory, constants.O_RDONLY);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  const read = (path: string): JournalRecord => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const file = fstatSync(fd);
      assert(file.isFile() && (file.mode & 0o077) === 0 && file.size <= MAX_RECORD_BYTES,
        "Worker journal record is not private or is too large");
      if (process.getuid) assert.equal(file.uid, process.getuid(), "Worker journal owner differs");
      let value: unknown;
      try { value = JSON.parse(readFileSync(fd, "utf8")); }
      catch { throw new Error("Invalid worker journal record"); }
      const row = value && typeof value === "object" ? value as Record<string, unknown> : null;
      const hasOutput = Boolean(row && "output" in row);
      const hasTerminal = Boolean(row && "terminal" in row);
      assert(value && typeof value === "object" && !Array.isArray(value) &&
        "version" in value && value.version === 1 &&
        "fingerprint" in value && typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint) &&
        "remoteId" in value && (value.remoteId === null || (typeof value.remoteId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value.remoteId))) &&
        (!("binding" in value) || (typeof value.binding === "string" && value.binding.length > 0 && Buffer.byteLength(value.binding) <= 4096)) &&
        (!hasOutput || (typeof row?.output === "string" && Buffer.byteLength(row.output) <= WORKER_JOURNAL_MAX_OUTPUT_BYTES)) &&
        (!hasTerminal || (typeof row?.terminal === "string" && Buffer.byteLength(row.terminal) <= WORKER_JOURNAL_MAX_TERMINAL_BYTES)),
        "Invalid worker journal record");
      const receipt = "receipt" in value ? parseReceipt(value.receipt, true) : undefined;
      const output = hasOutput && typeof row?.output === "string" ? row.output : undefined;
      const terminal = hasTerminal && typeof row?.terminal === "string" ? row.terminal : undefined;
      assert(receipt || output !== undefined || terminal !== undefined ? value.remoteId !== null : file.size <= 8192,
        "Invalid worker journal record size or receipt");
      return { version: 1, fingerprint: value.fingerprint, remoteId: value.remoteId,
        ...("binding" in value && typeof value.binding === "string" ? { binding: value.binding } : {}),
        ...(receipt ? { receipt } : {}), ...(output !== undefined ? { output } : {}),
        ...(terminal !== undefined ? { terminal } : {}) };
    } finally { closeSync(fd); }
  };
  const write = (path: string, value: JournalRecord) => {
    const body = JSON.stringify(value);
    const large = value.receipt !== undefined || value.output !== undefined || value.terminal !== undefined;
    assert(Buffer.byteLength(body) <= (large ? MAX_RECORD_BYTES : 8192), "Worker journal record is too large");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
  };
  return {
    lookup(id: string): { state: "unknown"; binding?: string } | {
      state: "bound";
      remoteId: string;
      binding?: string;
      receipt?: WorkerReceipt;
      output?: string;
      terminal?: string;
    } {
      const saved = read(pathFor(id));
      const binding = saved.binding ? { binding: saved.binding } : {};
      return saved.remoteId
        ? { state: "bound", remoteId: saved.remoteId, ...binding,
          ...(saved.receipt ? { receipt: saved.receipt } : {}),
          ...(saved.output !== undefined ? { output: saved.output } : {}),
          ...(saved.terminal !== undefined ? { terminal: saved.terminal } : {}) }
        : { state: "unknown", ...binding };
    },
    reserve(id: string, fingerprint: string, binding?: string): Reservation {
      assert(/^[a-f0-9]{64}$/.test(fingerprint), "Invalid worker request fingerprint");
      assert(binding === undefined || (binding.length > 0 && Buffer.byteLength(binding) <= 4096), "Invalid worker operation binding");
      assert(Buffer.byteLength(JSON.stringify({ version: 1, fingerprint, remoteId: "x".repeat(200), ...(binding ? { binding } : {}) })) <= 8192,
        "Worker journal record is too large");
      const path = pathFor(id);
      try {
        write(path, { version: 1, fingerprint, remoteId: null, ...(binding ? { binding } : {}) });
        syncDirectory();
        return { state: "new" };
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      const saved = read(path);
      assert.equal(saved.fingerprint, fingerprint, "Worker operation was already reserved for another request");
      assert.equal(saved.binding, binding, "Worker operation binding changed");
      return saved.remoteId ? { state: "bound", remoteId: saved.remoteId } : { state: "unknown" };
    },
    bind(id: string, fingerprint: string, remoteId: string, receipt?: WorkerResult): void {
      assert(/^[A-Za-z0-9_-]{1,200}$/.test(remoteId), "Invalid remote worker ID");
      const verifiedReceipt = receipt === undefined ? undefined : parseReceipt(receipt, false);
      const path = pathFor(id);
      const lock = join(directory, `${id}.lock`);
      const lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const temporary = join(directory, `.${id}.${randomUUID()}.tmp`);
      try {
        const saved = read(path);
        assert.equal(saved.fingerprint, fingerprint, "Worker operation fingerprint changed");
        assert(saved.remoteId === null || saved.remoteId === remoteId, "Worker operation already names another session");
        if (saved.remoteId === remoteId) {
          assert.deepEqual(saved.receipt, verifiedReceipt, "Worker operation receipt changed");
          return;
        }
        write(temporary, { ...saved, remoteId, ...(verifiedReceipt ? { receipt: verifiedReceipt } : {}) });
        renameSync(temporary, path);
        syncDirectory();
      } finally {
        closeSync(lockFd);
        if (existsSync(temporary)) unlinkSync(temporary);
        unlinkSync(lock);
      }
    },
    /** Persist a finalized handoff once; a different output can never replace it. */
    bindOutput(id: string, fingerprint: string, remoteId: string, output: string): void {
      assert(/^[a-f0-9]{64}$/.test(fingerprint), "Invalid worker request fingerprint");
      assert(/^[A-Za-z0-9_-]{1,200}$/.test(remoteId), "Invalid remote worker ID");
      assert(typeof output === "string" && Buffer.byteLength(output) <= WORKER_JOURNAL_MAX_OUTPUT_BYTES,
        "Invalid worker finalization output");
      let parsed: unknown;
      try { parsed = JSON.parse(output); } catch { throw new Error("Invalid worker finalization output"); }
      assert(parsed && typeof parsed === "object" && !Array.isArray(parsed),
        "Invalid worker finalization output");
      const path = pathFor(id);
      const lock = join(directory, `${id}.lock`);
      const lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const temporary = join(directory, `.${id}.${randomUUID()}.tmp`);
      try {
        const saved = read(path);
        assert.equal(saved.fingerprint, fingerprint, "Worker operation fingerprint changed");
        assert(saved.remoteId === null || saved.remoteId === remoteId, "Worker operation already names another session");
        if (saved.remoteId === remoteId) {
          assert.equal(saved.output, output, "Worker finalization output changed");
          return;
        }
        assert(saved.output === undefined, "Worker operation already has finalization output");
        write(temporary, { ...saved, remoteId, output });
        renameSync(temporary, path);
        syncDirectory();
      } finally {
        closeSync(lockFd);
        if (existsSync(temporary)) unlinkSync(temporary);
        unlinkSync(lock);
      }
    },
    /** Persist a confirmed terminal failure so a restart replays it instead of becoming uncertain. */
    bindTerminal(id: string, fingerprint: string, remoteId: string, text: string): void {
      assert(/^[a-f0-9]{64}$/.test(fingerprint), "Invalid worker request fingerprint");
      assert(/^[A-Za-z0-9_-]{1,200}$/.test(remoteId), "Invalid remote worker ID");
      assert(typeof text === "string" && Buffer.byteLength(text) <= WORKER_JOURNAL_MAX_TERMINAL_BYTES,
        "Invalid worker terminal result");
      const path = pathFor(id);
      const lock = join(directory, `${id}.lock`);
      const lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      const temporary = join(directory, `.${id}.${randomUUID()}.tmp`);
      try {
        const saved = read(path);
        assert.equal(saved.fingerprint, fingerprint, "Worker operation fingerprint changed");
        assert(saved.remoteId === null || saved.remoteId === remoteId, "Worker operation already names another session");
        if (saved.remoteId === remoteId) {
          assert.equal(saved.terminal, text, "Worker terminal result changed");
          return;
        }
        assert(saved.terminal === undefined && saved.receipt === undefined && saved.output === undefined,
          "Worker operation already has a result");
        write(temporary, { ...saved, remoteId, terminal: text });
        renameSync(temporary, path);
        syncDirectory();
      } finally {
        closeSync(lockFd);
        if (existsSync(temporary)) unlinkSync(temporary);
        unlinkSync(lock);
      }
    },
    matchesReceipt(receipt: WorkerReceipt, result: WorkerResult): boolean {
      try { return isDeepStrictEqual(parseReceipt(receipt, true), parseReceipt(result, false)); }
      catch { return false; }
    },
  };
}
