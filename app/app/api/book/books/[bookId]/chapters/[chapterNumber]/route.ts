import "server-only";
import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookContentBucket, getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  getUserAccessibleChapter,
  selectVariantFromQuery,
} from "@/app/app/api/book/_lib/content-service";
import {
  applyStartDeviceCookie,
  assertReadOnlyBookAccess,
  ensureUserBookStarted,
} from "@/app/app/api/book/_lib/ensure-book-started";
import { parsePrefetchMode } from "@/app/app/api/book/_lib/ensure-book-started-core";
import { BookApiError } from "@/app/app/api/book/_lib/errors";

export const runtime = "nodejs";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ bookId: string; chapterNumber: string }> }
) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const { bookId, chapterNumber } = await params;
    const chapterNum = Number(chapterNumber);
    if (!bookId || !Number.isFinite(chapterNum) || chapterNum < 1) {
      throw new BookApiError(400, "invalid_chapter", "Invalid chapter number.");
    }

    // `?prefetch=1` (background prefetch, offline download) reads without
    // recording reading: no ensureUserBookStarted, so no cursor move, no
    // lastOpenedAt/lastActiveAt, no free-slot reservation, no points and no
    // device cookie. The default mode below is unchanged. W1-BE-NOTEBOOK.
    const prefetch = parsePrefetchMode(new URL(req.url).searchParams.getAll("prefetch"));

    const tableName = await getBookTableName();
    const contentBucket = await getBookContentBucket();
    const started = prefetch
      ? null
      : await ensureUserBookStarted({
          req,
          user,
          tableName,
          contentBucket,
          bookId,
          interactionChapterNumber: Math.floor(chapterNum),
        });
    if (prefetch) {
      await assertReadOnlyBookAccess({
        tableName,
        userId: user.sub,
        bookId,
        chapterNumber: Math.floor(chapterNum),
      });
    }
    const { progress, chapter } = await getUserAccessibleChapter({
      tableName,
      contentBucket,
      userId: user.sub,
      bookId,
      chapterNumber: Math.floor(chapterNum),
    });

    const url = new URL(req.url);
    const requestedVariant = selectVariantFromQuery(url.searchParams.get("mode"));
    const defaultVariant = progress.preferredVariant;
    const activeVariant =
      (requestedVariant && chapter.contentVariants[requestedVariant] && requestedVariant) ||
      (defaultVariant && chapter.contentVariants[defaultVariant] && defaultVariant) ||
      Object.keys(chapter.contentVariants)[0];

    if (!activeVariant) {
      throw new BookApiError(500, "variant_missing", "No chapter variants are available.");
    }

    const response = bookOk({
      chapter: {
        chapterId: chapter.chapterId,
        number: chapter.number,
        title: chapter.title,
        readingTimeMinutes: chapter.readingTimeMinutes,
        activeVariant,
        availableVariants: Object.keys(chapter.contentVariants),
        // `content` is the active variant only (kept for back-compat); the
        // reader uses the full `contentVariants` map to switch reading depth
        // client-side without refetching.
        content: chapter.contentVariants[activeVariant as keyof typeof chapter.contentVariants],
        contentVariants: chapter.contentVariants,
        examples: chapter.examples,
        implementationPlan: chapter.implementationPlan,
        reviewCards: chapter.reviewCards,
        keyTakeawayCard: chapter.keyTakeawayCard,
        v21Extras: chapter.v21Extras,
      },
      progress: {
        currentChapterNumber: progress.currentChapterNumber,
        unlockedThroughChapterNumber: progress.unlockedThroughChapterNumber,
        completedChapters: progress.completedChapters,
      },
    });

    // Chapter content is version-pinned and immutable per version.
    // Private cache (user-specific due to progress data) with 5-min max-age.
    response.headers.set(
      "Cache-Control",
      "private, max-age=300, stale-while-revalidate=600"
    );

    return started ? applyStartDeviceCookie(response, started) : response;
  });
}
