import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import {
  bookOk,
  requireBodyObject,
  withBookApiErrors,
  assertWithinSizeLimits,
  assertWithinTotalSize,
  SETTINGS_VALUE_MAX_CHARS,
  SETTINGS_TOTAL_MAX_CHARS,
} from "@/app/app/api/book/_lib/http";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { isValidLearningMode } from "@/app/app/api/book/_lib/learning-mode";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  getUserSettingsItem,
  updateUserSettingsItem,
} from "@/app/app/api/book/_lib/repo";
import {
  isRecord,
  settingsPatchFromBody,
  validateSettingsPatch,
} from "@/app/app/api/book/_lib/settings-patch-core";

export const runtime = "nodejs";

function mergeSettings(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };

  for (const [key, value] of Object.entries(incoming)) {
    if (isRecord(value) && isRecord(existing[key])) {
      next[key] = mergeSettings(existing[key] as Record<string, unknown>, value);
      continue;
    }
    next[key] = value;
  }

  return next;
}

export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const item = await getUserSettingsItem(tableName, user.sub);
    return bookOk({
      settings: item?.settings ?? null,
      updatedAt: item?.updatedAt ?? null,
    });
  });
}

export async function PATCH(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    let bodyRaw: unknown;
    try {
      bodyRaw = await req.json();
    } catch {
      bodyRaw = {};
    }

    const body = requireBodyObject(bodyRaw);
    const settings = settingsPatchFromBody(body);

    // Key allowlists and typed values (top-level keys, notifications incl. the
    // native quiet-hours/marketing-push additions, privacy.publicProfile). The
    // same function runs every registered settings.patch fixture in
    // settings-patch-core.test.ts. It throws before any write.
    validateSettingsPatch(settings);

    // Cap every string VALUE anywhere in the settings tree. The key allowlist
    // above bounds the shape but not the size — without this, a caller could
    // Put an arbitrarily large string under a legitimate key (e.g.
    // reading.* / appearance.*) and blow the DynamoDB item. (#8)
    assertWithinSizeLimits(settings, SETTINGS_VALUE_MAX_CHARS, "settings");

    // SET-1: learningMode drives the Insight-Point economy (CHAPTER_FP /
    // LOOP_COMPLETE_IP) and the quiz depth/threshold, read server-side from
    // canonical top-level settings.learningMode. The reader/settings UI persist
    // it under settings.extended.learningMode (the client's source of truth), so
    // mirror extended → top-level on every save so a non-Standard reader is paid
    // and graded on the mode they actually picked. See docs/audit-fixes/SET-1.md.
    const incomingExtended = isRecord(settings.extended) ? settings.extended : undefined;
    const extendedMode = incomingExtended?.learningMode;
    if (isValidLearningMode(extendedMode)) {
      settings.learningMode = extendedMode;
    }
    if (settings.learningMode !== undefined && !isValidLearningMode(settings.learningMode)) {
      throw new BookApiError(
        400,
        "invalid_learning_mode",
        `Unknown learning mode: ${String(settings.learningMode)}`,
      );
    }

    // Read-modify-write under optimistic concurrency so a concurrent write
    // (e.g. a one-click email unsubscribe) cannot be silently clobbered. The
    // per-string cap above bounds each value but not the key count or aggregate
    // size; since the merge is additive (deep-merges, never deletes), bound the
    // MERGED item here so it can't grow across requests past DynamoDB's 400KB
    // item ceiling (a >400KB Put 500s the user out of their own settings). (#8)
    const saved = await updateUserSettingsItem(tableName, user.sub, (current) => {
      const merged = mergeSettings(current, settings);
      // Growth-only: reject only a write that BOTH breaches the cap AND grows the
      // item, so a user whose stored settings already exceed it isn't locked out
      // of saving/reducing. (Passing the current item's serialized length.)
      assertWithinTotalSize(
        merged,
        SETTINGS_TOTAL_MAX_CHARS,
        "settings",
        JSON.stringify(current).length,
      );
      return merged;
    });

    return bookOk({
      settings: saved.settings,
      updatedAt: saved.updatedAt,
    });
  });
}
