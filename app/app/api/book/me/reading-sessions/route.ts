import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import {
  bookErr,
  bookOk,
  requireBodyObject,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { IDEMPOTENCY_HEADER, runIdempotent } from "@/app/app/api/book/_lib/idempotency-core";
import { createDynamoIdempotencyStore } from "@/app/app/api/book/_lib/idempotency-repo";
import { getBookTableName, getBookAnalyticsTableName } from "@/app/app/api/book/_lib/env";
import {
  addReadingDayActivity,
  getUserProgress,
  getUserSettingsItem,
  upsertUserProgress,
} from "@/app/app/api/book/_lib/repo";
import {
  analyticsTrackReadingSession,
  analyticsSetUserLocale,
} from "@/app/app/api/book/_lib/analytics-repo";
import { getUserAgentFromRequest } from "@/app/app/api/book/_lib/user-agent";
import { resolveLocation } from "@/app/app/api/book/_lib/location";
import { nowIso } from "@/app/app/api/book/_lib/keys";
import { readStreakSnapshot } from "@/app/app/api/book/_lib/streak-repo";
import { isValidDayKey, resolveReadingDayKey } from "@/app/app/api/book/_lib/day-key-core";
import { sanitizeLastOpenedAt } from "@/app/app/api/book/_lib/progress-write-core";
import {
  parseReadingSessionBody,
  planReadingSessionDay,
  resolveIanaZone,
} from "@/app/app/api/book/_lib/reading-day-core";
import { logger } from "@/lib/logging/logger";

export const runtime = "nodejs";

/**
 * The reader's stored zone (the streak row's `lastActiveTimezone`, the zone
 * streak updates use), read with the no-create snapshot read. A failed read
 * is not an error for this route: the minutes are filed under the fallback
 * zone and the response reports it (W2-BE-READING-DAY invariant 3).
 */
async function readStoredTimezone(tableName: string, userId: string): Promise<string | null> {
  try {
    const streak = await readStreakSnapshot(tableName, userId);
    return streak?.lastActiveTimezone ?? null;
  } catch (err) {
    logger.warn("reading_sessions_stored_timezone_read_failed", { err });
    return null;
  }
}

export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    let bodyRaw: unknown;
    try {
      bodyRaw = await req.json();
    } catch {
      bodyRaw = {};
    }

    const serverNow = nowIso();
    // A body that is not a JSON object is 400 invalid_json with the reader
    // wording (main #639). The other validation errors are the base ones;
    // `timezone` and `localDay` never add one.
    const body = requireBodyObject(bodyRaw);
    const { bookId, deltaMs, timezone } = parseReadingSessionBody(body, serverNow);
    // Unparseable or future timestamps fall back to the server time, so they
    // can't land raw in lastActiveAt or file reading under an arbitrary day (main #630).
    const occurredAt = sanitizeLastOpenedAt(body.occurredAt, serverNow);
    const occurredInstant = new Date(occurredAt);
    const localDay = body.localDay;

    // Idempotent write: a retried reading-session POST carrying the same
    // client mutation id (Idempotency-Key) replays the first response instead
    // of accumulating the delta twice (double-counting reading time). All
    // durable writes below run INSIDE the idempotent block so a replay skips them.
    const idempotencyKey = req.headers.get(IDEMPOTENCY_HEADER);
    const store = createDynamoIdempotencyStore(tableName, "reading-sessions.post");
    const outcome = await runIdempotent({
      store,
      accountId: user.sub,
      key: idempotencyKey,
      execute: async () => {
        // Which day the minutes belong to (OD-29), in this order:
        //   1. a valid IANA request `timezone` (the iOS app): the local date of
        //      `occurredAt` there;
        //   2. else an accepted `localDay` (YYYY-MM-DD within one day of the
        //      server's UTC date; the web client, main #630): that day, with no
        //      zone reported or stored, and the same day for analytics;
        //   3. else the local date of `occurredAt` in the stored streak zone,
        //      else UTC.
        // Resolved inside the idempotent block, so a same-key retry (even with a
        // different zone) replays the first attempt's day.
        const requestZoneValid = resolveIanaZone(timezone) !== null;
        let dayKey: string;
        let readingDayTimezone: string | null;
        let analyticsDayKey: string;
        if (
          !requestZoneValid &&
          isValidDayKey(localDay) &&
          resolveReadingDayKey({ clientLocalDay: localDay, occurredAt, serverNow }) === localDay
        ) {
          dayKey = localDay;
          readingDayTimezone = null;
          analyticsDayKey = localDay;
        } else {
          const storedTimezone = requestZoneValid
            ? null
            : await readStoredTimezone(tableName, user.sub);
          ({ dayKey, readingDayTimezone, analyticsDayKey } = planReadingSessionDay({
            occurredInstant,
            requestTimezone: timezone,
            storedTimezone,
          }));
        }

        // Check the user's privacy preferences (server-side enforcement).
        // Reading progress (current chapter, lastActiveAt) is always updated since it's
        // essential for "continue reading". Reading-history records are gated behind
        // "Save Reading History"; usage analytics + approximate location are gated
        // behind "Share Usage Analytics" (opt-in: off unless the user enabled it).
        const settingsItem = await getUserSettingsItem(tableName, user.sub);
        const privacy = settingsItem?.settings?.privacy as
          | { saveReadingHistory?: boolean; analyticsParticipation?: boolean }
          | undefined;
        const saveReadingHistory = privacy?.saveReadingHistory ?? true;
        const analyticsParticipation = privacy?.analyticsParticipation ?? false;

        let readingDay = { totalActiveMs: 0 };

        if (saveReadingHistory) {
          const day = await addReadingDayActivity(tableName, {
            userId: user.sub,
            dayKey,
            deltaMs,
            occurredAt,
            ...(readingDayTimezone !== null ? { timezone: readingDayTimezone } : {}),
          });
          readingDay = day;
        }

        // Always update progress timestamps — this is app state, not history
        const progress = await getUserProgress(tableName, user.sub, bookId);
        if (progress) {
          await upsertUserProgress(tableName, {
            ...progress,
            lastActiveAt: occurredAt,
            updatedAt: occurredAt,
          });
        }

        // Usage analytics (session stats + approximate location) — fire-and-forget,
        // and only when the user has opted in to "Share Usage Analytics". When opted
        // out we never resolve location or write to the analytics table.
        if (analyticsParticipation) {
          const ua = getUserAgentFromRequest(req);
          const acceptLanguage = req.headers.get("accept-language") ?? undefined;
          // Freeze the request headers for async use — Request.headers can't be
          // accessed after the handler returns if the stream has closed.
          const headersSnapshot = new Headers(req.headers);

          getBookAnalyticsTableName().then(async (analyticsTable) => {
            if (!analyticsTable) return;

            // Fire the session tracker immediately (non-blocking for geo).
            analyticsTrackReadingSession(analyticsTable, {
              userId: user.sub,
              bookId,
              deltaMs,
              // The admin analytics key space stays the UTC date (invariant 9),
              // except an accepted web localDay, which keeps its day (main #630).
              dayKey: analyticsDayKey,
              deviceType: ua.deviceType,
              browserName: ua.browserName,
              osName: ua.osName,
            }).catch(() => {});

            // Resolve location from headers (free) or IP lookup (external, cached)
            const loc = await resolveLocation(headersSnapshot).catch(() => null);
            if (loc) {
              await analyticsSetUserLocale(analyticsTable, {
                userId: user.sub,
                countryCode: loc.countryCode ?? undefined,
                countryName: loc.countryName ?? undefined,
                regionCode: loc.regionCode ?? undefined,
                regionName: loc.regionName ?? undefined,
                city: loc.city ?? undefined,
                viewerTimezone:
                  loc.timezone ??
                  headersSnapshot.get("cloudfront-viewer-time-zone") ??
                  undefined,
                // loc.latitude/longitude are already coarsened to ~city level in
                // location.ts. Do NOT fall back to the raw cloudfront-viewer-*
                // headers — those are precise and would defeat the coarsening.
                latitude: loc.latitude ?? undefined,
                longitude: loc.longitude ?? undefined,
                acceptLanguage,
              }).catch(() => {});
            }
          }).catch(() => {});
        }
        return {
          status: 200,
          body: {
            readingDay,
            // Deployed meaning: floor minutes of the row this delivery was
            // filed under (`dayKey`), which is not necessarily today.
            trackedMinutesToday: Math.floor(readingDay.totalActiveMs / 60000),
            dayKey,
            // Absent when the session was filed under an accepted localDay.
            ...(readingDayTimezone !== null ? { readingDayTimezone } : {}),
          },
        };
      },
    });

    if (outcome.kind === "in_progress") {
      return bookErr(
        req,
        409,
        "idempotency_in_progress",
        "A prior identical request is still being processed. Please retry shortly.",
      );
    }
    return bookOk(outcome.body, outcome.status);
  });
}
