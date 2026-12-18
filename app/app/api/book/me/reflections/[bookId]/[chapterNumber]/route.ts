import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import {
  getBookAnalyticsTableName,
  getBookContentBucket,
  getBookTableName,
} from "@/app/app/api/book/_lib/env";
import {
  applyStartDeviceCookie,
  ensureUserBookStarted,
} from "@/app/app/api/book/_lib/ensure-book-started";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { bookOk, requireBodyObject, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getCachedChapterValidation } from "@/app/app/api/book/_lib/chapter-validation-cache";
import { awardFlowPoints } from "@/app/app/api/book/_lib/flow-points-repo";
import { analyticsTrackFlowPointsTransaction } from "@/app/app/api/book/_lib/analytics-repo";
import { nowIso, reflectionFeedbackSk } from "@/app/app/api/book/_lib/keys";
import {
  buildChapterReflectionsResponse,
  parseReflectionRouteParams,
  parseReflectionSubmitInput,
  reflectionItemToChapterReflection,
} from "@/app/app/api/book/_lib/reflection-core";
import { getReflectionFeedbackCache } from "@/app/app/api/book/_lib/reflection-feedback-repo";
import {
  listChapterReflectionFeedbackRows,
  listChapterReflectionItems,
  upsertReflection,
} from "@/app/app/api/book/_lib/reflection-repo";
import { INSIGHT_POINTS_AMOUNTS } from "@/app/book/_lib/flow-points-economy";

export const runtime = "nodejs";

type Params = { params: Promise<{ bookId: string; chapterNumber: string }> };

/**
 * GET /book/me/reflections/{bookId}/{chapterNumber}
 *
 * The account's stored reflections for one chapter (W1-BE-NOTEBOOK; CL-065,
 * OD-11), `{ reflections: [...] }` sorted by `createdAt`. Side-effect-free: it
 * never calls `ensureUserBookStarted` and writes nothing. A failed read is a
 * 5xx, never an empty list; `[]` means the account has no stored reflection
 * for the chapter.
 */
export async function GET(req: Request, { params }: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const { bookId, chapterNumber } = parseReflectionRouteParams(await params);
    const tableName = await getBookTableName();

    const [items, feedbackRows] = await Promise.all([
      listChapterReflectionItems(tableName, user.sub, bookId, chapterNumber),
      listChapterReflectionFeedbackRows(tableName, user.sub, bookId, chapterNumber),
    ]);

    return bookOk(buildChapterReflectionsResponse(items, feedbackRows), {
      headers: { "Cache-Control": "private, no-store" },
    });
  });
}

/**
 * POST /book/me/reflections/{bookId}/{chapterNumber}  body `{ exampleId, reflectionText }`
 *
 * Stores the reflection text (one row per example; latest text wins,
 * `createdAt` kept) BEFORE awarding the once-per-example flow points, and
 * returns the stored item under `reflection` next to the existing award keys.
 * A 2xx therefore means the next GET returns that text.
 */
export async function POST(req: Request, { params }: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const { bookId, chapterNumber: chapterNumberInt } = parseReflectionRouteParams(await params);

    let bodyRaw: unknown;
    try {
      bodyRaw = await req.json();
    } catch {
      throw new BookApiError(400, "invalid_json", "We couldn't read that request. Please try again.");
    }
    const body = requireBodyObject(bodyRaw);

    // The actual reflection text is the source of truth for "did the user
    // write something", never a client-supplied length. The 20-character
    // minimum mirrors the AI-feedback route so the two stay consistent.
    const { exampleId, text: reflectionText } = parseReflectionSubmitInput(body);

    const tableName = await getBookTableName();
    const contentBucket = await getBookContentBucket();

    const started = await ensureUserBookStarted({
      req,
      user,
      tableName,
      contentBucket,
      bookId,
      interactionChapterNumber: chapterNumberInt,
    });

    // Chapter-level access check using the progress already loaded by
    // ensureUserBookStarted — saves a redundant DDB read.
    if (chapterNumberInt > started.progress.unlockedThroughChapterNumber) {
      throw new BookApiError(403, "chapter_locked", "This chapter is locked.");
    }

    // Cached lookup: example IDs + book title (10 min TTL, in-process LRU).
    // Skips 3 round-trips on cache hit (catalog, version, chapter S3).
    const { exampleIds, bookTitle } = await getCachedChapterValidation({
      tableName,
      contentBucket,
      userId: user.sub,
      bookId,
      chapterNumber: chapterNumberInt,
    });

    if (!exampleIds.has(exampleId)) {
      throw new BookApiError(400, "invalid_example_id", "exampleId not found in chapter.");
    }

    // Read before any reflection write so a failed read changes nothing; the
    // projection attaches the cached feedback only if it was generated for
    // exactly the text stored below.
    const feedbackRow = await getReflectionFeedbackCache(
      tableName,
      user.sub,
      reflectionFeedbackSk(bookId, chapterNumberInt, exampleId),
    );

    // Persist BEFORE awarding: a reflection that earned points is always stored.
    const stored = await upsertReflection(tableName, {
      userId: user.sub,
      bookId,
      chapterNumber: chapterNumberInt,
      exampleId,
      text: reflectionText,
      now: nowIso(),
    });

    const result = await awardFlowPoints(tableName, {
      userId: user.sub,
      amount: INSIGHT_POINTS_AMOUNTS.reflectionSubmitted,
      sourceType: "reflection_submitted",
      sourceId: `${bookId}:${chapterNumberInt}:${exampleId}`,
      metadata: {
        bookId,
        chapterNumber: chapterNumberInt,
        exampleId,
        bookTitle,
        chapterLabel: `Chapter ${chapterNumberInt}`,
      },
    });

    // Fire-and-forget analytics — never block the user.
    if (result.awarded) {
      getBookAnalyticsTableName()
        .then((analyticsTable) => {
          if (!analyticsTable) return;
          return analyticsTrackFlowPointsTransaction(analyticsTable, {
            userId: user.sub,
            deltaPoints: INSIGHT_POINTS_AMOUNTS.reflectionSubmitted,
            direction: "earn",
            sourceType: "reflection_submitted",
            sourceId: `${bookId}:${chapterNumberInt}:${exampleId}`,
            metadata: {
              bookId,
              chapterNumber: chapterNumberInt,
              exampleId,
              bookTitle,
              chapterLabel: `Chapter ${chapterNumberInt}`,
            },
          });
        })
        .catch(() => {});
    }

    const response = bookOk({
      awarded: result.awarded,
      amount: result.awarded ? INSIGHT_POINTS_AMOUNTS.reflectionSubmitted : 0,
      alreadyClaimed: result.reason === "duplicate",
      reason: result.reason,
      balance: result.state.points,
      reflection: reflectionItemToChapterReflection(stored, feedbackRow),
    });
    return applyStartDeviceCookie(response, started);
  });
}
