import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { ReadCubeError } from "./readcube.js";

type Attempt = { itemId: string; before: unknown; expected: unknown; outcome?: unknown };
type Checkpoint = { itemId: string; key: string; value: unknown };
export type JournalSnapshot = {
  planToken: string;
  intent: unknown;
  attempts: Attempt[];
  checkpoints: Checkpoint[];
  receipt?: unknown;
  incompleteTail: boolean;
  retryAllowed: false;
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function need(value: unknown, message: string): asserts value {
  if (!value) throw new ReadCubeError(message);
}
async function privateDirectory(directory: string) {
  need(isAbsolute(directory), "journal_directory_must_be_absolute_nonsymlink");
  const stat = await lstat(directory);
  need(
    stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(),
    "journal_directory_must_be_private_owned",
  );
}

/** Append-only private write-ahead receipt. Existing journals can ONLY be read;
 * an interrupted reservation is never reopened for dispatch. All callers must
 * use one canonical private directory: alternate directories are not a recovery
 * bypass. Crashes, uncertain acknowledgements, and partial lock acquisition keep
 * their locks. Read-only reconciliation never unlocks or replays them; resolving
 * retained locks requires separately authorized, exact-target manual review. */
export class DurableJournal {
  #previous = "";
  #sequence = 0;
  #closed = false;
  #finished = false;
  #attempts = new Set<string>();
  #outcomes = new Set<string>();
  #checkpoints = new Set<string>();
  #verified = new Set<string>();
  #locks: string[] = [];
  #pending: Promise<void> = Promise.resolve();
  private constructor(
    readonly path: string,
    private readonly file: FileHandle,
  ) {}
  static async reserve(directory: string, planToken: string, intent: unknown) {
    need(/^[a-zA-Z0-9_-]{1,128}$/.test(planToken), "journal_invalid_token");
    const immutableIntent = structuredClone(intent);
    await privateDirectory(directory);
    const path = join(directory, `${planToken}.jsonl`);
    const file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const journal = new DurableJournal(path, file);
    try {
      await journal.#append({ kind: "intent", planToken, intent: immutableIntent });
      if (
        immutableIntent !== null &&
        typeof immutableIntent === "object" &&
        "scopeKey" in immutableIntent &&
        "targetKeys" in immutableIntent
      ) {
        const { scopeKey, targetKeys } = immutableIntent;
        need(
          typeof scopeKey === "string" && Array.isArray(targetKeys) && targetKeys.every((k) => typeof k === "string"),
          "journal_invalid_target_scope",
        );
        for (const target of [...new Set(targetKeys)].sort()) {
          const lockPath = DurableJournal.#lockPath(directory, scopeKey, target);
          const lock = await open(
            lockPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
          try {
            await lock.writeFile(JSON.stringify({ planToken, journalPath: path }));
            await lock.sync();
          } finally {
            await lock.close();
          }
          journal.#locks.push(lockPath);
        }
      }
      const dir = await open(directory, constants.O_RDONLY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return journal;
    } catch (error) {
      await journal.close();
      throw error;
    }
  }
  #append(event: Record<string, unknown>) {
    const immutableEvent = JSON.stringify(event);
    const operation = this.#pending.then(async () => {
      need(!this.#closed, "journal_closed");
      const payload = JSON.stringify({
        sequence: this.#sequence,
        previous: this.#previous,
        event: JSON.parse(immutableEvent),
      });
      const checksum = digest(payload);
      await this.file.writeFile(JSON.stringify({ payload, checksum }) + "\n");
      await this.file.sync();
      this.#previous = checksum;
      this.#sequence++;
    });
    this.#pending = operation;
    return operation;
  }
  async markAttempt(itemId: string, before: unknown, expected: unknown) {
    need(
      itemId.length > 0 && !this.#finished && !this.#attempts.has(itemId),
      "journal_attempt_already_reserved_or_finished",
    );
    this.#attempts.add(itemId);
    await this.#append({ kind: "attempt", itemId, before, expected });
  }
  async recordOutcome(itemId: string, outcome: unknown) {
    need(!this.#finished && this.#attempts.has(itemId) && !this.#outcomes.has(itemId), "journal_invalid_outcome");
    this.#outcomes.add(itemId);
    const immutableOutcome = structuredClone(outcome);
    await this.#append({ kind: "outcome", itemId, outcome: immutableOutcome });
    if (
      immutableOutcome !== null &&
      typeof immutableOutcome === "object" &&
      "status" in immutableOutcome &&
      immutableOutcome.status === "verified" &&
      !("writeResponseFailed" in immutableOutcome && immutableOutcome.writeResponseFailed === true) &&
      !(
        "writeFailureReason" in immutableOutcome &&
        immutableOutcome.writeFailureReason !== null &&
        immutableOutcome.writeFailureReason !== undefined
      )
    )
      this.#verified.add(itemId);
  }
  /** Records exact acknowledged identities before readback. A checkpoint is
   * evidence only, never a success outcome, dispatch permission, or retry. */
  async recordCheckpoint(itemId: string, key: string, value: unknown) {
    const identity = JSON.stringify([itemId, key]);
    need(
      key.length > 0 &&
        value !== undefined &&
        !this.#finished &&
        this.#attempts.has(itemId) &&
        !this.#outcomes.has(itemId) &&
        !this.#checkpoints.has(identity),
      "journal_invalid_checkpoint",
    );
    this.#checkpoints.add(identity);
    await this.#append({ kind: "checkpoint", itemId, key, value });
  }
  async finish(receipt: unknown) {
    need(!this.#finished, "journal_already_finished");
    this.#finished = true;
    await this.#append({ kind: "finish", receipt });
    if (this.#verified.size === this.#attempts.size) {
      for (const path of this.#locks) await unlink(path);
      const directory = await open(dirname(this.path), constants.O_RDONLY);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }
  async close() {
    if (!this.#closed) {
      try {
        await this.#pending;
      } catch {
        /* leave failed durable reservation intact */
      }
      this.#closed = true;
      await this.file.close();
    }
  }
  static async read(path: string): Promise<JournalSnapshot> {
    await privateDirectory(dirname(path));
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text: string;
    try {
      const stat = await file.stat();
      need(
        stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(),
        "journal_file_must_be_private_owned",
      );
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
    const incompleteTail = !text.endsWith("\n");
    const lines = text.split("\n");
    lines.pop();
    let previous = "";
    let result: JournalSnapshot | undefined;
    let finished = false;
    for (let index = 0; index < lines.length; index++) {
      const envelope = JSON.parse(lines[index]!);
      need(
        typeof envelope.payload === "string" && digest(envelope.payload) === envelope.checksum,
        "journal_checksum_mismatch",
      );
      const row = JSON.parse(envelope.payload);
      need(row.sequence === index && row.previous === previous && !finished, "journal_chain_invalid");
      previous = envelope.checksum;
      const event = row.event;
      if (index === 0) {
        need(
          event.kind === "intent" && typeof event.planToken === "string" && Object.hasOwn(event, "intent"),
          "journal_missing_intent",
        );
        result = {
          planToken: event.planToken,
          intent: event.intent,
          attempts: [],
          checkpoints: [],
          incompleteTail,
          retryAllowed: false,
        };
      } else if (event.kind === "attempt") {
        need(
          typeof event.itemId === "string" && !result!.attempts.some((a) => a.itemId === event.itemId),
          "journal_duplicate_attempt",
        );
        result!.attempts.push({ itemId: event.itemId, before: event.before, expected: event.expected });
      } else if (event.kind === "outcome") {
        const attempt = result!.attempts.find((a) => a.itemId === event.itemId);
        need(attempt && !Object.hasOwn(attempt, "outcome"), "journal_invalid_outcome");
        attempt.outcome = event.outcome;
      } else if (event.kind === "checkpoint") {
        const attempt = result!.attempts.find((a) => a.itemId === event.itemId);
        need(
          attempt &&
            !Object.hasOwn(attempt, "outcome") &&
            typeof event.key === "string" &&
            event.key.length > 0 &&
            Object.hasOwn(event, "value") &&
            !result!.checkpoints.some((c) => c.itemId === event.itemId && c.key === event.key),
          "journal_invalid_checkpoint",
        );
        result!.checkpoints.push({ itemId: event.itemId, key: event.key, value: event.value });
      } else if (event.kind === "finish") {
        result!.receipt = event.receipt;
        finished = true;
      } else throw new ReadCubeError("journal_unknown_event");
    }
    need(result, "journal_missing_intent");
    return result;
  }
  static #lockPath(directory: string, scopeKey: string, targetKey: string) {
    return join(directory, `target-${digest(JSON.stringify([scopeKey, targetKey]))}.lock`);
  }
  static async assertTargetsAvailable(directory: string, scopeKey: string, targetKeys: string[]) {
    await privateDirectory(directory);
    for (const target of targetKeys) {
      try {
        await lstat(DurableJournal.#lockPath(directory, scopeKey, target));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new ReadCubeError("journal_target_requires_reconciliation");
    }
  }
}
