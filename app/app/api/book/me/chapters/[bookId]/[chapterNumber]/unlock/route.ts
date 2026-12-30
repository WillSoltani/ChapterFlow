import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  bookOk,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { getLoopRecord, getUserQuizState } from "@/app/app/api/book/_lib/repo";
import { awardFlowPoints } from "@/app/app/api/book/_lib/flow-points-repo";
import { resolveLoopCompleteGrant } from "@/app/app/api/book/_lib/quiz-submit-core";

export const runtime = "nodejs";

// §1.1 — Claims the loop-complete portion of Insight Points for a chapter.
// Quiz submit now pays it together with the quiz-pass portion, so this claim
// normally finds it already granted. It still pays a chapter that was passed
// before that change, or whose grant failed at submit.
//
// Idempotent: awardFlowPoints deduplicates via sourceType+sourceId grant key.
// Double calls return { awarded: false, alreadyClaimed: true, amount: 0 }.

export async function POST(
  req: Request,
  { params }: { params: Promise<{ bookId: string; chapterNumber: string }> }
) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const { bookId, chapterNumber: chapterNumberStr } = await params;
    const chapterNumber = parseInt(chapterNumberStr, 10);
    if (!Number.isFinite(chapterNumber) || chapterNumber < 1) {
      throw new BookApiError(400, "invalid_chapter", "Invalid chapter number.");
    }

    const tableName = await getBookTableName();

    // The quiz must have been passed for this chapter.
    const quizState = await getUserQuizState(
      tableName,
      user.sub,
      bookId,
      chapterNumber
    );
    if (!quizState?.passed) {
      throw new BookApiError(
        400,
        "not_eligible",
        "Quiz has not been passed for this chapter."
      );
    }

    // The LOOP record says what the pass earned.
    const grant = resolveLoopCompleteGrant(
      await getLoopRecord(tableName, user.sub, bookId, chapterNumber)
    );
    if (!grant) {
      throw new BookApiError(
        400,
        "no_loop_record",
        "No loop completion record found for this chapter."
      );
    }

    const { amount, learningMode, isFirstAttempt } = grant;

    const result = await awardFlowPoints(tableName, {
      userId: user.sub,
      amount,
      sourceType: "loop_complete",
      sourceId: `${bookId}:${chapterNumber}`,
      metadata: {
        bookId,
        chapterNumber,
        learningMode,
        isFirstAttempt,
      },
    });

    return bookOk({
      awarded: result.awarded,
      amount: result.awarded ? amount : 0,
      alreadyClaimed: !result.awarded && result.reason === "duplicate",
      balance: result.state.points,
    });
  });
}
