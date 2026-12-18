// idempotency-core.ts — storage-agnostic request deduplication (WP-IDEMPOTENCY-01).
//
// The iOS client stamps every retryable durable write with a stable mutation
// identity (`PendingMutation.mutationId`, minted once at journal enqueue and
// reused verbatim on retry) in the `Idempotency-Key` header. This module turns
// that key into server-side dedupe: the FIRST request for a given
// (account, key) executes and its outcome is stored; any REPEAT of the same
// (account, key) replays that stored outcome WITHOUT re-executing, so a retry
// can never double-apply.
//
// This file is intentionally pure (no `server-only`, no DynamoDB, no Request):
// the decision logic is unit-tested against an in-memory store. The DynamoDB
// implementation of `IdempotencyStore` lives in idempotency-repo.ts.

import { BookApiError } from "./errors";
import { logger } from "@/lib/logging/logger";

/** The HTTP header the iOS client uses to carry its stable mutation identity. */
export const IDEMPOTENCY_HEADER = "idempotency-key";

/**
 * How old an `in_progress` reservation must be before a retry may take it over
 * (CR1-backend-deployability-04). A reservation stays `in_progress` when its
 * executor crashed or timed out before storing an outcome; without a takeover
 * every retry would answer 409 until the record's 24 h TTL.
 *
 * 120 s. It must exceed the longest server-function timeout, 45 s for both
 * ServerFn and AdminFn (`infra/lib/chapterflow-frontend-stack.ts`,
 * `timeout: cdk.Duration.seconds(45)`), so a reservation whose executor can
 * still be running is never taken over; the margin covers clock skew between
 * Lambda instances. Clients should treat 409 `idempotency_in_progress` as
 * retryable with backoff for at least this long.
 *
 * Residual (at-least-once): if an executor applied its write and then died, or
 * could not record the outcome, before `complete()` stored it, a retry after
 * this window re-executes the write.
 */
export const IDEMPOTENCY_STALE_RESERVATION_MS = 120_000;

/**
 * Longest accepted `Idempotency-Key`, in UTF-8 bytes. The key is embedded in the
 * record's sort key (`IDEMPOTENCY#<routeKey>#<key>`) and DynamoDB caps a sort
 * key at 1024 bytes; 512 leaves room for the prefix and is more than twice the
 * longest key family the iOS client mints (`review-grade.<acct>.<card>.<instance>.<seq>`).
 */
export const IDEMPOTENCY_KEY_MAX_BYTES = 512;

/** `complete()` attempts after the write already applied: the first try plus one bounded retry. */
const COMPLETE_ATTEMPTS = 2;

// Any whitespace (including Unicode spaces) or a C0/C1 control character.
const INVALID_KEY_CHARACTER = /[\s\p{Cc}]/u;

const utf8 = new TextEncoder();

/**
 * Rejects a non-blank key the server will not store: longer than
 * {@link IDEMPOTENCY_KEY_MAX_BYTES} UTF-8 bytes, or containing whitespace or a
 * control character. Throws 400 `invalid_idempotency_key` (the standard error
 * envelope) before anything is reserved or executed.
 */
export function validateIdempotencyKey(key: string): void {
  if (utf8.encode(key).length > IDEMPOTENCY_KEY_MAX_BYTES) {
    throw new BookApiError(
      400,
      "invalid_idempotency_key",
      `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX_BYTES} bytes.`,
    );
  }
  if (INVALID_KEY_CHARACTER.test(key)) {
    throw new BookApiError(
      400,
      "invalid_idempotency_key",
      "Idempotency-Key must not contain whitespace or control characters.",
    );
  }
}

/** A serialized, replayable outcome of a completed durable write. */
export interface StoredIdempotentOutcome {
  /** HTTP status the first execution returned. */
  status: number;
  /** JSON-serialized response body the first execution returned. */
  bodyJson: string;
}

/** Result of attempting to reserve a key for execution. */
export type ReserveResult =
  | { kind: "reserved" }
  | { kind: "replay"; outcome: StoredIdempotentOutcome }
  | { kind: "in_progress" };

/**
 * Persistence seam for idempotency records, scoped per (accountId, key). An
 * implementation MUST make `reserve` atomic: exactly one concurrent caller may
 * receive `{ kind: "reserved" }` for a not-yet-seen (accountId, key), and exactly
 * one may take over an `in_progress` reservation older than
 * {@link IDEMPOTENCY_STALE_RESERVATION_MS}. A completed record is never taken over.
 */
export interface IdempotencyStore {
  /**
   * Atomically claim (accountId, key) for execution.
   * - `reserved`    — caller now owns execution and must `complete` or `release`
   *                   (a first reservation, or the single-winner takeover of a stale one).
   * - `replay`      — a completed outcome already exists; return it, do not execute.
   * - `in_progress` — another caller reserved it inside the stale window and has not completed yet.
   */
  reserve(accountId: string, key: string): Promise<ReserveResult>;
  /** Persist the outcome so future reserves of the same key replay it. */
  complete(accountId: string, key: string, outcome: StoredIdempotentOutcome): Promise<void>;
  /** Free a reservation that failed to produce a stored outcome, so it can retry. */
  release(accountId: string, key: string): Promise<void>;
}

/** The concrete work a route performs when it owns execution of a key. */
export interface IdempotentExecuteResult {
  status: number;
  body: unknown;
}

/** Outcome of {@link runIdempotent}. */
export type RunIdempotentResult =
  | { kind: "applied"; status: number; body: unknown }
  | { kind: "replayed"; status: number; body: unknown }
  | { kind: "in_progress" };

/**
 * Runs `execute` at most once per (accountId, key) and replays the stored
 * outcome on every repeat.
 *
 * - No/empty key → executes every time (the header is optional; a client that
 *   omits it, or a route reached without one, behaves exactly as before dedupe).
 * - A malformed key ({@link validateIdempotencyKey}) → 400
 *   `invalid_idempotency_key`; nothing is reserved or executed.
 * - `execute` throws → the reservation is released and the error rethrown, so a
 *   transient/validation failure never poisons the key (the client may retry).
 * - Only successful executions are stored and later replayed.
 * - `execute` succeeded but its outcome could not be stored (after one retry) →
 *   the applied result is still returned, never a 5xx for a write that applied,
 *   and `idempotency_complete_failed` is logged. The reservation is left in
 *   place (a release would let a retry re-apply the write at once), so a
 *   same-key retry answers 409 until the stale window passes.
 */
export async function runIdempotent(args: {
  store: IdempotencyStore;
  accountId: string;
  key: string | null | undefined;
  execute: () => Promise<IdempotentExecuteResult>;
}): Promise<RunIdempotentResult> {
  const { store, accountId, key, execute } = args;
  const trimmed = typeof key === "string" ? key.trim() : "";

  if (!trimmed) {
    const result = await execute();
    return { kind: "applied", status: result.status, body: result.body };
  }

  validateIdempotencyKey(trimmed);

  const reservation = await store.reserve(accountId, trimmed);

  if (reservation.kind === "replay") {
    return {
      kind: "replayed",
      status: reservation.outcome.status,
      body: JSON.parse(reservation.outcome.bodyJson),
    };
  }

  if (reservation.kind === "in_progress") {
    return { kind: "in_progress" };
  }

  // We hold the reservation and are the sole executor for this key.
  let result: IdempotentExecuteResult;
  try {
    result = await execute();
  } catch (error) {
    await store.release(accountId, trimmed);
    throw error;
  }

  const outcome: StoredIdempotentOutcome = {
    status: result.status,
    bodyJson: JSON.stringify(result.body ?? null),
  };
  for (let attempt = 1; attempt <= COMPLETE_ATTEMPTS; attempt += 1) {
    try {
      await store.complete(accountId, trimmed, outcome);
      break;
    } catch (error) {
      if (attempt === COMPLETE_ATTEMPTS) {
        logger.error("idempotency_complete_failed", {
          userId: accountId,
          attempts: COMPLETE_ATTEMPTS,
          status: result.status,
          err: error,
        });
      }
    }
  }
  return { kind: "applied", status: result.status, body: result.body };
}

/**
 * In-memory {@link IdempotencyStore} for unit tests. NOT for production use —
 * it is process-local and unbounded. The DynamoDB store in idempotency-repo.ts
 * provides the durable, cross-instance, atomic implementation. `now` is an
 * injectable clock (epoch ms) so tests can age a reservation past the stale window.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<
    string,
    { status: "in_progress" | "completed"; createdAtMs: number; outcome?: StoredIdempotentOutcome }
  >();

  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  private id(accountId: string, key: string): string {
    // Length-prefix the account id so it cannot bleed into the key across the
    // composite map key (account ids and keys are otherwise opaque strings).
    return `${accountId.length}:${accountId}:${key}`;
  }

  async reserve(accountId: string, key: string): Promise<ReserveResult> {
    const id = this.id(accountId, key);
    const now = this.now();
    const existing = this.records.get(id);
    if (!existing) {
      this.records.set(id, { status: "in_progress", createdAtMs: now });
      return { kind: "reserved" };
    }
    if (existing.status === "completed" && existing.outcome) {
      return { kind: "replay", outcome: existing.outcome };
    }
    if (
      existing.status === "in_progress" &&
      existing.createdAtMs < now - IDEMPOTENCY_STALE_RESERVATION_MS
    ) {
      // Takeover. This check-and-set has no await in between, so a concurrent
      // caller sees the refreshed reservation and gets in_progress.
      existing.createdAtMs = now;
      return { kind: "reserved" };
    }
    return { kind: "in_progress" };
  }

  async complete(accountId: string, key: string, outcome: StoredIdempotentOutcome): Promise<void> {
    const id = this.id(accountId, key);
    this.records.set(id, {
      status: "completed",
      createdAtMs: this.records.get(id)?.createdAtMs ?? this.now(),
      outcome,
    });
  }

  async release(accountId: string, key: string): Promise<void> {
    const id = this.id(accountId, key);
    if (this.records.get(id)?.status === "in_progress") {
      this.records.delete(id);
    }
  }
}
