import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  classifyDashboardReads,
  type DashboardSource,
} from "@/app/app/api/book/me/dashboard/dashboard-partial";
import { getAppBaseUrl, getBookContentBucket, getBookTableName } from "@/app/app/api/book/_lib/env";
import { listPublishedLibraryCatalog } from "@/app/app/api/book/_lib/library-catalog";
import {
  getUserEntitlement,
  getUserProfileItem,
  getUserSettingsItem,
  listAllUserBookStates,
  listAllUserProgress,
  listBadgeAwards,
  listReadingDays,
  listSavedBooks,
  listUserChapterStates,
} from "@/app/app/api/book/_lib/repo";
import { getUserFlowPointsState } from "@/app/app/api/book/_lib/flow-points-repo";
import { readStreakSnapshot } from "@/app/app/api/book/_lib/streak-repo";
import {
  localDayKey,
  readingMinutesOnDay,
  resolveIanaZone,
  resolveReadingDayZone,
} from "@/app/app/api/book/_lib/reading-day-core";

export const runtime = "nodejs";

export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const [tableName, contentBucket, appBaseUrl] = await Promise.all([
      getBookTableName(),
      getBookContentBucket(),
      getAppBaseUrl(req.url),
    ]);

    // The reader's zone (W2-BE-READING-DAY, OD-29): the query `timezone`, then
    // the stored zone (the streak row's `lastActiveTimezone`, read with the
    // no-create snapshot read, and only when the query names no valid zone),
    // then UTC. An invalid zone on either side is absent, never a 4xx or 5xx.
    const requestTimezone = new URL(req.url).searchParams.get("timezone");
    const needsStoredTimezone = resolveIanaZone(requestTimezone) === null;

    // Fan out every read, but split CRITICAL from OPTIONAL (#2). Critical reads
    // (catalog, entitlement, progress, bookStates, chapterStates) are NOT
    // .catch'd to defaults — a failure must NOT masquerade as an empty catalog or
    // a false-FREE entitlement; instead the whole route fails loud with a 503 so
    // the client shows a retryable error (never collapses to FREE). Optional reads
    // still degrade to a default, but each failure is recorded in `warnings` and
    // flips `partial:true` so the client can say "couldn't load everything".
    const [
      catalogR,
      entitlementR,
      progressR,
      bookStatesR,
      chapterStatesR,
      profileR,
      settingsR,
      savedR,
      readingDaysR,
      badgeAwardsR,
      flowPointsStateR,
      storedStreakR,
    ] = await Promise.allSettled([
      listPublishedLibraryCatalog({ tableName, contentBucket, appBaseUrl }),
      getUserEntitlement(tableName, user.sub),
      listAllUserProgress(tableName, user.sub),
      listAllUserBookStates(tableName, user.sub),
      listUserChapterStates(tableName, user.sub),
      getUserProfileItem(tableName, user.sub),
      getUserSettingsItem(tableName, user.sub),
      listSavedBooks(tableName, user.sub),
      listReadingDays(tableName, user.sub),
      listBadgeAwards(tableName, user.sub),
      getUserFlowPointsState(tableName, user.sub),
      needsStoredTimezone ? readStreakSnapshot(tableName, user.sub) : Promise.resolve(null),
    ]);

    // Typed as the EXHAUSTIVE record (not the Partial alias) so tsc REQUIRES
    // exactly the full set of sources here — a dropped/renamed/extra key against
    // the CRITICAL/OPTIONAL constants in dashboard-partial.ts is a typecheck
    // error rather than a silent always-failed classification.
    const outcomes: Record<DashboardSource, boolean> = {
      catalog: catalogR.status === "fulfilled",
      entitlement: entitlementR.status === "fulfilled",
      progress: progressR.status === "fulfilled",
      bookStates: bookStatesR.status === "fulfilled",
      chapterStates: chapterStatesR.status === "fulfilled",
      profile: profileR.status === "fulfilled",
      settings: settingsR.status === "fulfilled",
      saved: savedR.status === "fulfilled",
      readingDays: readingDaysR.status === "fulfilled",
      badgeAwards: badgeAwardsR.status === "fulfilled",
      insightPoints: flowPointsStateR.status === "fulfilled",
      // A failed stored-zone lookup is not an error: today is computed in UTC
      // and reported as "UTC", and the response says it is partial.
      storedTimezone: storedStreakR.status === "fulfilled",
    };

    const decision = classifyDashboardReads(outcomes);
    if (
      !decision.ok ||
      catalogR.status !== "fulfilled" ||
      entitlementR.status !== "fulfilled" ||
      progressR.status !== "fulfilled" ||
      bookStatesR.status !== "fulfilled" ||
      chapterStatesR.status !== "fulfilled"
    ) {
      // At least one critical read failed — fail loud, never serve a partial-but-
      // plausible dashboard that the client would misread as authoritative. (The
      // per-result status checks are redundant with `decision.ok` but also narrow
      // the `PromiseSettledResult` union so the values below are typed.)
      throw new BookApiError(
        503,
        "dashboard_unavailable",
        "We couldn't load your dashboard right now. Please try again.",
        { failedSources: decision.failedCritical },
      );
    }

    // Critical reads all succeeded — safe to read their values.
    const catalog = catalogR.value;
    const entitlement = entitlementR.value;
    const progress = progressR.value;
    const bookStates = bookStatesR.value;
    const chapterStates = chapterStatesR.value;

    // Optional reads degrade to a default when they failed.
    const profile = profileR.status === "fulfilled" ? profileR.value : null;
    const settings = settingsR.status === "fulfilled" ? settingsR.value : null;
    const saved = savedR.status === "fulfilled" ? savedR.value : [];
    const readingDays = readingDaysR.status === "fulfilled" ? readingDaysR.value : [];
    const badgeAwards = badgeAwardsR.status === "fulfilled" ? badgeAwardsR.value : [];
    const insightPointsBalance =
      flowPointsStateR.status === "fulfilled" ? flowPointsStateR.value.points : 0;

    // Respect the user's "Save Reading History" preference — if opted out,
    // return an empty readingDays array so the heatmap shows nothing.
    const privacy = settings?.settings?.privacy as
      | { saveReadingHistory?: boolean }
      | undefined;
    const saveReadingHistory = privacy?.saveReadingHistory ?? true;

    // Today's reading minutes in the reader's own day (W2-BE-READING-DAY
    // invariant 12). The date and the minutes rule are reading-day-core's, the
    // same helpers the streak heatmap's last entry uses, so the two routes agree
    // for the same zone and instant. `null` means unknown, never 0: history is
    // off (no rows are recorded), the readingDays read failed, or the settings
    // read failed (the base still defaults `saveReadingHistory` to true for
    // `readingDays` then, but whether rows are being recorded is unknown, so a
    // missing row cannot be vouched for as 0).
    const zone = resolveReadingDayZone(
      requestTimezone,
      storedStreakR.status === "fulfilled" ? storedStreakR.value?.lastActiveTimezone : null,
    );
    const readingDayToday = localDayKey(new Date(), zone.timezone);
    const todayReadingMinutes =
      settingsR.status === "fulfilled" &&
      readingDaysR.status === "fulfilled" &&
      saveReadingHistory
        ? readingMinutesOnDay(readingDayToday, readingDays)
        : null;

    return bookOk({
      catalog,
      entitlement,
      profile: profile?.profile ?? null,
      settings: settings?.settings ?? null,
      progress,
      bookStates,
      chapterStates,
      saved,
      readingDays: saveReadingHistory ? readingDays : [],
      badgeAwards,
      insightPointsBalance,
      readingDayTimezone: zone.timezone,
      readingDayToday,
      todayReadingMinutes,
      // Additive: tells the client some OPTIONAL data couldn't be loaded so it can
      // show a non-blocking "couldn't load everything" banner. Absent/false on a
      // fully-healthy response.
      partial: decision.partial,
      warnings: decision.warnings,
    });
  });
}
