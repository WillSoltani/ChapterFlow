// This module was split out of repo.ts (WS3-004). Code moved verbatim.
// Shared with the book pipeline's TypeScript build. A change to this file needs an approval
// record in scripts/ci/ws7-shared-repair-approvals.json, added in the same pull request.

import {
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import { BookApiError } from "./errors";
import {
  bookUserPk,
  nowIso,
  profileSk,
} from "./keys";
import type { BookUserProfileItem } from "./types";
import {
  isConditionalCheckFailed,
  parseRecord,
  readStr,
} from "./repo-shared";
import { CONSENT_PROFILE_KEYS, type StoredConsent } from "./terms-consent-core";

export async function getUserProfileItem(
  tableName: string,
  userId: string,
  options?: { consistentRead?: boolean }
): Promise<BookUserProfileItem | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: bookUserPk(userId),
        SK: profileSk(),
      },
      ...(options?.consistentRead ? { ConsistentRead: true } : {}),
    })
  );
  const item = res.Item;
  if (!item) return null;
  return {
    userId,
    profile: parseRecord(item.profile),
    createdAt: readStr(item.createdAt) || "",
    updatedAt: readStr(item.updatedAt) || "",
  };
}

export async function putUserProfileItem(
  tableName: string,
  params: {
    userId: string;
    profile: Record<string, unknown>;
    createdAt?: string | undefined;
    /**
     * Optimistic-concurrency guard (same rule as putUserSettingsItem): when
     * provided, the write succeeds only if the stored `updatedAt` still equals
     * it, or, for `""`, only if no profile row exists yet.
     */
    expectedUpdatedAt?: string | undefined;
  }
): Promise<BookUserProfileItem> {
  const now = nowIso();
  const createdAt = params.createdAt || now;
  const put = new PutCommand({
    TableName: tableName,
    Item: {
      PK: bookUserPk(params.userId),
      SK: profileSk(),
      entity: "BOOK_USER_PROFILE",
      userId: params.userId,
      profile: params.profile,
      createdAt,
      updatedAt: now,
    },
  });
  if (params.expectedUpdatedAt !== undefined) {
    if (params.expectedUpdatedAt === "") {
      put.input.ConditionExpression = "attribute_not_exists(PK)";
    } else {
      put.input.ConditionExpression = "updatedAt = :expected";
      put.input.ExpressionAttributeValues = { ":expected": params.expectedUpdatedAt };
    }
  }
  await ddbDoc.send(put);
  return {
    userId: params.userId,
    profile: params.profile,
    createdAt,
    updatedAt: now,
  };
}

/**
 * Read-modify-write a user's profile under optimistic concurrency, mirroring
 * updateUserSettingsItem. `apply` receives the latest stored profile (`{}`
 * when none exists) and returns the next full profile, or `null` to leave the
 * row untouched. It runs again after a concurrent write, so callers must keep
 * it free of side effects; the last call is the one that was saved.
 */
export async function updateUserProfileItem(
  tableName: string,
  userId: string,
  apply: (current: Record<string, unknown>) => Record<string, unknown>,
  maxAttempts?: number
): Promise<BookUserProfileItem>;
export async function updateUserProfileItem(
  tableName: string,
  userId: string,
  apply: (current: Record<string, unknown>) => Record<string, unknown> | null,
  maxAttempts?: number
): Promise<BookUserProfileItem | null>;
export async function updateUserProfileItem(
  tableName: string,
  userId: string,
  apply: (current: Record<string, unknown>) => Record<string, unknown> | null,
  maxAttempts = 4
): Promise<BookUserProfileItem | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    // Read the latest row, so a save right after this reader's own previous
    // save is not mistaken for a conflict.
    const existing = await getUserProfileItem(tableName, userId, { consistentRead: true });
    const nextProfile = apply(existing?.profile ?? {});
    if (nextProfile === null) return existing;
    try {
      return await putUserProfileItem(tableName, {
        userId,
        profile: nextProfile,
        createdAt: existing?.createdAt,
        expectedUpdatedAt: existing?.updatedAt ?? "",
      });
    } catch (error: unknown) {
      if (!isConditionalCheckFailed(error)) throw error;
      // A concurrent writer won the race; loop to re-read and re-apply.
    }
  }
  throw new BookApiError(
    409,
    "profile_write_conflict",
    "Your profile changed somewhere else at the same time. Please try again."
  );
}

/**
 * Records Terms / Code of Conduct consent by writing ONLY the consent
 * attributes inside the `profile` map (plus the item's `updatedAt`), never the
 * rest of the profile, so a consent write cannot clobber a concurrent edit of
 * other profile fields. (The profile PATCH saves through updateUserProfileItem,
 * a whole-profile write conditional on the same updatedAt that carries consent
 * forward from the row it read, so neither writer clobbers the other.)
 *
 * `decide` receives the stored profile (`{}` when there is no item) and returns
 * the consent attributes to set, or `null` for no write. Only the four consent
 * keys are ever written; any other key it returns is ignored.
 *
 * Optimistic concurrency: the update is conditional on the item's `updatedAt`
 * being the one that was read (a missing item is created with
 * `attribute_not_exists(PK)`). On a lost race it re-reads and re-decides, so a
 * decision such as "keep the original acceptedAt" is always taken against the
 * stored state it writes over. Returns the item as stored after the write, the
 * item as read when `decide` returned `null` (or `null` when no item exists).
 */
export async function updateUserProfileConsent(
  tableName: string,
  userId: string,
  decide: (storedProfile: Record<string, unknown>) => StoredConsent | null,
  maxAttempts = 4
): Promise<BookUserProfileItem | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await getUserProfileItem(tableName, userId);
    const decided = decide(existing?.profile ?? {});
    const fields: StoredConsent = {};
    for (const key of CONSENT_PROFILE_KEYS) {
      const value = decided?.[key];
      if (typeof value === "string") fields[key] = value;
    }
    const keys = Object.keys(fields) as Array<keyof StoredConsent>;
    if (keys.length === 0) return existing;

    const now = nowIso();
    try {
      if (!existing) {
        await ddbDoc.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              PK: bookUserPk(userId),
              SK: profileSk(),
              entity: "BOOK_USER_PROFILE",
              userId,
              profile: fields,
              createdAt: now,
              updatedAt: now,
            },
            ConditionExpression: "attribute_not_exists(PK)",
          })
        );
        return { userId, profile: { ...fields }, createdAt: now, updatedAt: now };
      }

      const names: Record<string, string> = { "#profile": "profile", "#updatedAt": "updatedAt" };
      const values: Record<string, unknown> = { ":now": now };
      const sets = keys.map((key, index) => {
        names[`#c${index}`] = key;
        values[`:c${index}`] = fields[key];
        return `#profile.#c${index} = :c${index}`;
      });
      let condition = "attribute_exists(PK) AND attribute_not_exists(#updatedAt)";
      if (existing.updatedAt) {
        condition = "attribute_exists(PK) AND #updatedAt = :expectedUpdatedAt";
        values[":expectedUpdatedAt"] = existing.updatedAt;
      }
      const res = await ddbDoc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: bookUserPk(userId), SK: profileSk() },
          UpdateExpression: `SET ${sets.join(", ")}, #updatedAt = :now`,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        })
      );
      const attrs = (res.Attributes ?? {}) as Record<string, unknown>;
      return {
        userId,
        profile: parseRecord(attrs.profile),
        createdAt: readStr(attrs.createdAt) || existing.createdAt,
        updatedAt: readStr(attrs.updatedAt) || now,
      };
    } catch (error: unknown) {
      if (!isConditionalCheckFailed(error)) throw error;
      // A concurrent writer won the race; loop to re-read and re-decide.
    }
  }
  throw new BookApiError(
    409,
    "profile_write_conflict",
    "Your profile changed somewhere else at the same time. Please try again."
  );
}
