// This module was split out of repo.ts (WS3-004). Code moved verbatim.

import {
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import {
  bookUserPk,
  nowIso,
  profileSk,
} from "./keys";
import type { BookUserProfileItem } from "./types";
import { BookApiError } from "./errors";
import {
  isConditionalCheckFailed,
  parseRecord,
  readStr,
} from "./repo-shared";
import { CONSENT_PROFILE_KEYS, type StoredConsent } from "./terms-consent-core";

export async function getUserProfileItem(
  tableName: string,
  userId: string
): Promise<BookUserProfileItem | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: bookUserPk(userId),
        SK: profileSk(),
      },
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
  }
): Promise<BookUserProfileItem> {
  const now = nowIso();
  const createdAt = params.createdAt || now;
  await ddbDoc.send(
    new PutCommand({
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
    })
  );
  return {
    userId: params.userId,
    profile: params.profile,
    createdAt,
    updatedAt: now,
  };
}

/**
 * Records Terms / Code of Conduct consent by writing ONLY the consent
 * attributes inside the `profile` map (plus the item's `updatedAt`), never the
 * rest of the profile, so a consent write cannot clobber a concurrent edit of
 * other profile fields. (The reverse race, a profile PATCH's blind put that read
 * the profile before this write, is the PATCH's; it carries consent forward
 * from what it read.)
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
    "Your profile was updated at the same time. Please retry."
  );
}
