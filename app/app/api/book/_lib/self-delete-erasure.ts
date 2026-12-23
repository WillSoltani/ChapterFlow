import "server-only";

import { eraseUserData } from "./account-erasure";
import type { AppleRevokeOutcome } from "./apple-auth-core";
import { getBookAnalyticsTableName } from "./env";
import { closeAccountErase, failAccountErase, openAccountErase } from "./ops-failure-repo";
import { logger } from "@/lib/logging/logger";

/**
 * Time limits of a self-service deletion, counted from the start of the request.
 * The server function is stopped after 45 seconds and the iOS client gives up
 * after 60, so the erasure starts no new delete after 30 and the reply is sent
 * after 40 at the latest.
 */
export const SELF_DELETE_STOP_AFTER_MS = 30_000;
export const SELF_DELETE_REPLY_AFTER_MS = 40_000;

export type SelfDeleteErasureInput = {
  tableName: string;
  userId: string;
  /** When the request started, epoch milliseconds. */
  startedAtMs: number;
  /**
   * The steps that must run before the erasure, because they read rows it
   * removes. Returns the outcome of the Apple token revoke.
   */
  before: () => Promise<{ appleRevoke: AppleRevokeOutcome["status"] }>;
  /** Tests only. */
  replyAfterMs?: number;
};

/**
 * Erase the data of an account its owner has just closed.
 *
 * Never throws and never waits past the reply limit: the account is closed
 * already, so whatever happens here must not turn the reply into an error. An
 * erasure that fails, runs out of time or is cut off with the whole function
 * leaves one `account_erase` row in the admin Ops dashboard, and repeating it
 * (by the same user or by an admin) continues where it stopped.
 */
export async function eraseAfterSelfDelete(input: SelfDeleteErasureInput): Promise<void> {
  const { tableName, userId, startedAtMs } = input;
  const ref = await openAccountErase(tableName, userId);

  const erase = async (): Promise<string | null> => {
    try {
      const { appleRevoke } = await input.before();
      const result = await eraseUserData(
        tableName,
        await getBookAnalyticsTableName(),
        userId,
        "self",
        { deadlineAtMs: startedAtMs + SELF_DELETE_STOP_AFTER_MS, appleRevoke }
      );
      return result.partial ? `The erasure is incomplete: ${result.residualWarnings.join(" ")}` : null;
    } catch (error) {
      logger.error("self_delete_erasure_failed", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return `The erasure failed (${error instanceof Error ? error.name : "unknown"}).`;
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const replyBy = startedAtMs + (input.replyAfterMs ?? SELF_DELETE_REPLY_AFTER_MS);
  const timeLimit = new Promise<string>((resolve) => {
    timer = setTimeout(
      () => resolve("The erasure did not finish within the time limit."),
      Math.max(0, replyBy - Date.now())
    );
  });
  const problem = await Promise.race([erase(), timeLimit]);
  clearTimeout(timer);

  if (problem) await failAccountErase(tableName, ref, userId, problem);
  else await closeAccountErase(tableName, ref, userId);
}
