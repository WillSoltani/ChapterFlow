import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookContentBucket, getBookTableName } from "@/app/app/api/book/_lib/env";
import { isBlockedEitherWay } from "@/app/app/api/book/_lib/block-repo";
import { getUserActivePair } from "@/app/app/api/book/_lib/pair-repo";
import { getAccountStatus } from "@/app/app/api/book/_lib/account-repo";
import { getUserProfileItem } from "@/app/app/api/book/_lib/user-profile-repo";
import { getUserSettingsItem } from "@/app/app/api/book/_lib/user-settings-repo";
import { readStreakSnapshot } from "@/app/app/api/book/_lib/streak-repo";
import { getCurrentTierName } from "@/app/app/api/book/_lib/tier-repo";
import { listBadgeAwards } from "@/app/app/api/book/_lib/book-metrics-repo";
import {
  listAllUserProgress,
  summarizeProgress,
} from "@/app/app/api/book/_lib/progress-repo";
import { readPinnedChapterCounts } from "@/app/app/api/book/_lib/content-service";
import {
  PUBLIC_PROFILE_CACHE_CONTROL,
  assertPublicProfileAccess,
  buildPublicProfile,
  parsePublicProfileUserId,
  readPublicProfileVisibility,
} from "@/app/app/api/book/_lib/public-profile-core";

export const runtime = "nodejs";

type Params = { params: Promise<{ userId: string }> };

/**
 * The target's `summary.booksCompleted`, computed exactly as
 * `GET /book/me/progress` computes it for its own caller: the same stored rows,
 * the same pinned chapter counts, the same `summarizeProgress` rule.
 */
async function booksCompletedFor(
  tableName: string,
  contentBucket: string,
  userId: string
): Promise<number> {
  const progress = await listAllUserProgress(tableName, userId);
  const chapterCounts = await readPinnedChapterCounts({
    contentBucket,
    entries: progress.map((entry) => ({ bookId: entry.bookId, manifestKey: entry.manifestKey })),
  });
  return summarizeProgress(progress, null, chapterCounts).booksCompleted;
}

/**
 * `GET /app/api/book/users/{userId}/profile` — the privacy-filtered profile of
 * the caller or their active reading partner (OD-11).
 *
 * Access and projection are decided in `public-profile-core.ts`. This handler
 * only reads: it never creates a streak, tier, profile or settings row for
 * either user (read-only helpers only), and it reads the owner-gated numbers
 * only when the owner's toggle allows showing them.
 */
export async function GET(req: Request, ctx: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const { userId } = await ctx.params;
    const targetId = parsePublicProfileUserId(userId);
    const tableName = await getBookTableName();
    const isSelf = targetId === user.sub;

    const [blockedEitherWay, activePair, accountStatus, profileItem] = await Promise.all([
      isBlockedEitherWay(tableName, user.sub, targetId),
      isSelf ? Promise.resolve(null) : getUserActivePair(tableName, user.sub),
      getAccountStatus(tableName, targetId),
      getUserProfileItem(tableName, targetId),
    ]);

    assertPublicProfileAccess({
      viewerId: user.sub,
      targetId,
      blockedEitherWay,
      activePartnerId: activePair?.partnerId ?? null,
      targetAccountStatus: accountStatus?.status ?? null,
      targetProfileExists: profileItem !== null,
    });
    // assertPublicProfileAccess refuses a missing profile item.
    if (!profileItem) throw new Error("public profile: access allowed without a profile item");

    const settingsItem = await getUserSettingsItem(tableName, targetId);
    const visibility = readPublicProfileVisibility(settingsItem?.settings);

    const [tier, badgeAwards, streak, booksCompleted] = await Promise.all([
      getCurrentTierName(tableName, targetId),
      listBadgeAwards(tableName, targetId),
      visibility.showStreak ? readStreakSnapshot(tableName, targetId) : Promise.resolve(null),
      visibility.showBooksFinished
        ? getBookContentBucket().then((bucket) => booksCompletedFor(tableName, bucket, targetId))
        : Promise.resolve(null),
    ]);

    const response = bookOk(
      buildPublicProfile({
        targetId,
        profileItem,
        visibility,
        tier,
        currentStreak: streak?.currentStreak ?? null,
        booksCompleted,
        badgeCount: badgeAwards.length,
      })
    );
    response.headers.set("Cache-Control", PUBLIC_PROFILE_CACHE_CONTROL);
    return response;
  });
}
