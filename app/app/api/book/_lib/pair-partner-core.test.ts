/**
 * W2-BE-WEB-LEGAL stage 4 — the reading-partner summary for GET /book/me/pairs
 * (V1-02, V1-03; OD-33 and the orchestrator's shared V1-02/V1-05 contract).
 *
 * The partner's own `settings.privacy.publicProfile` toggles decide what the
 * viewer sees. A hidden value is null with its flag false and is never read. A
 * visible value whose read failed is null with its flag true. Neither case is
 * ever a fabricated 0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPairPartnerSummary,
  isBookInProgress,
  type PairPartnerReaders,
} from "./pair-partner-core";
import type { BookUserProgress } from "./types";

function progress(bookId: string, completed: number, currentChapterNumber: number): BookUserProgress {
  return {
    bookId,
    completedChapters: Array.from({ length: completed }, (_, i) => i + 1),
    currentChapterNumber,
  } as unknown as BookUserProgress;
}

type Calls = { settings: number; displayName: number; streak: number; progress: number; catalog: number };

function readers(
  overrides: Partial<PairPartnerReaders> & { settings?: Record<string, unknown> | null } = {},
): { readers: PairPartnerReaders; calls: Calls } {
  const calls: Calls = { settings: 0, displayName: 0, streak: 0, progress: 0, catalog: 0 };
  const { settings, ...rest } = overrides;
  const base: PairPartnerReaders = {
    readSettings: async () => (settings === undefined ? null : settings),
    readDisplayName: async () => "Sam",
    readStreak: async () => ({ currentStreak: 7, lastActiveDate: "2026-09-30" }),
    listProgress: async () => [
      progress("in-progress", 2, 3),
      progress("finished", 5, 6),
      progress("opened-only", 0, 1),
    ],
    loadChapterCounts: async () => new Map([["in-progress", 10], ["finished", 5]]),
  };
  const merged = { ...base, ...rest };
  return {
    calls,
    readers: {
      readSettings: () => {
        calls.settings += 1;
        return merged.readSettings();
      },
      readDisplayName: () => {
        calls.displayName += 1;
        return merged.readDisplayName();
      },
      readStreak: () => {
        calls.streak += 1;
        return merged.readStreak();
      },
      listProgress: () => {
        calls.progress += 1;
        return merged.listProgress();
      },
      loadChapterCounts: () => {
        calls.catalog += 1;
        return merged.loadChapterCounts();
      },
    },
  };
}

const BOTH_ON = { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } };
const BOTH_OFF = { privacy: { publicProfile: { showStreak: false, showBooksFinished: false } } };

const fail = async (): Promise<never> => {
  throw new Error("read failed");
};

test("toggles on: the partner's streak, last-active day and books in progress are shown, flags true", async () => {
  const { readers: r, calls } = readers({ settings: BOTH_ON });
  const summary = await buildPairPartnerSummary(r);
  assert.deepEqual(summary, {
    displayName: "Sam",
    currentStreak: 7,
    booksInProgress: 1,
    lastActiveDate: "2026-09-30",
    visibility: { showStreak: true, showBooksFinished: true },
  });
  assert.equal(calls.settings, 1);
  assert.equal(calls.streak, 1);
  assert.equal(calls.progress, 1);
});

test("a confirmed zero stays zero when visible (0 is only ever a measured value)", async () => {
  const { readers: r } = readers({
    settings: BOTH_ON,
    readStreak: async () => ({ currentStreak: 0, lastActiveDate: null }),
    listProgress: async () => [],
  });
  const summary = await buildPairPartnerSummary(r);
  assert.equal(summary.currentStreak, 0);
  assert.equal(summary.booksInProgress, 0);
  assert.equal(summary.lastActiveDate, null);
  assert.deepEqual(summary.visibility, { showStreak: true, showBooksFinished: true });
});

test("toggles off: hidden values are null with flags false, never 0, and are never read", async () => {
  const { readers: r, calls } = readers({ settings: BOTH_OFF });
  const summary = await buildPairPartnerSummary(r);
  assert.deepEqual(summary, {
    displayName: "Sam",
    currentStreak: null,
    booksInProgress: null,
    lastActiveDate: null,
    visibility: { showStreak: false, showBooksFinished: false },
  });
  assert.equal(calls.streak, 0, "a hidden streak is not read at all");
  assert.equal(calls.progress, 0, "hidden books are not read at all");
  assert.equal(calls.catalog, 0, "hidden books need no catalog read");
});

test("default (no settings item, no privacy block, malformed toggles): everything hidden, nothing read", async () => {
  for (const settings of [
    null,
    {},
    { privacy: {} },
    { privacy: { publicProfile: { showStreak: "true", showBooksFinished: 1 } } },
  ]) {
    const { readers: r, calls } = readers({ settings });
    const summary = await buildPairPartnerSummary(r);
    assert.equal(summary.currentStreak, null);
    assert.equal(summary.booksInProgress, null);
    assert.equal(summary.lastActiveDate, null);
    assert.deepEqual(summary.visibility, { showStreak: false, showBooksFinished: false });
    assert.equal(calls.streak + calls.progress + calls.catalog, 0);
  }
});

test("each toggle is independent; lastActiveDate follows showStreak", async () => {
  const streakOnly = readers({
    settings: { privacy: { publicProfile: { showStreak: true, showBooksFinished: false } } },
  });
  const a = await buildPairPartnerSummary(streakOnly.readers);
  assert.equal(a.currentStreak, 7);
  assert.equal(a.lastActiveDate, "2026-09-30");
  assert.equal(a.booksInProgress, null);
  assert.deepEqual(a.visibility, { showStreak: true, showBooksFinished: false });
  assert.equal(streakOnly.calls.progress, 0);

  const booksOnly = readers({
    settings: { privacy: { publicProfile: { showStreak: false, showBooksFinished: true } } },
  });
  const b = await buildPairPartnerSummary(booksOnly.readers);
  assert.equal(b.currentStreak, null);
  assert.equal(b.lastActiveDate, null, "the last-active day is a streak signal and hides with it");
  assert.equal(b.booksInProgress, 1);
  assert.deepEqual(b.visibility, { showStreak: false, showBooksFinished: true });
  assert.equal(booksOnly.calls.streak, 0);
});

test("a failed streak read is unknown (null, flag true), never a confirmed 0", async () => {
  const { readers: r } = readers({ settings: BOTH_ON, readStreak: fail });
  const summary = await buildPairPartnerSummary(r);
  assert.equal(summary.currentStreak, null);
  assert.equal(summary.lastActiveDate, null);
  assert.equal(summary.visibility.showStreak, true);
  assert.equal(summary.booksInProgress, 1, "the other field is unaffected");
});

test("a failed progress read is unknown (null, flag true), never 0", async () => {
  const { readers: r } = readers({ settings: BOTH_ON, listProgress: fail });
  const summary = await buildPairPartnerSummary(r);
  assert.equal(summary.booksInProgress, null);
  assert.equal(summary.visibility.showBooksFinished, true);
  assert.equal(summary.currentStreak, 7, "the other field is unaffected");
});

test("a failed catalog read keeps the per-record heuristic instead of failing the count", async () => {
  const { readers: r } = readers({
    settings: BOTH_ON,
    loadChapterCounts: fail,
    // Heuristic: in progress when currentChapterNumber > completed.
    listProgress: async () => [progress("a", 2, 3), progress("b", 3, 3), progress("c", 0, 1)],
  });
  const summary = await buildPairPartnerSummary(r);
  assert.equal(summary.booksInProgress, 1);
});

test("a failed settings read is unknown: values null with flags true, and no value is read or exposed", async () => {
  const { readers: r, calls } = readers({ readSettings: fail });
  const summary = await buildPairPartnerSummary(r);
  assert.deepEqual(summary, {
    displayName: "Sam",
    currentStreak: null,
    booksInProgress: null,
    lastActiveDate: null,
    // Not "hidden by your partner" (flags false): the server does not know.
    visibility: { showStreak: true, showBooksFinished: true },
  });
  assert.equal(calls.streak + calls.progress + calls.catalog, 0, "nothing private is read without the toggles");
});

test("a failed display-name read degrades to null without failing the summary", async () => {
  const { readers: r } = readers({ settings: BOTH_ON, readDisplayName: fail });
  const summary = await buildPairPartnerSummary(r);
  assert.equal(summary.displayName, null);
  assert.equal(summary.currentStreak, 7);
});

test("isBookInProgress: exact with a chapter count, heuristic without", () => {
  assert.equal(isBookInProgress(progress("x", 2, 3), 10), true);
  assert.equal(isBookInProgress(progress("x", 10, 11), 10), false);
  assert.equal(isBookInProgress(progress("x", 0, 1), 10), false);
  assert.equal(isBookInProgress(progress("x", 2, 3), undefined), true);
  assert.equal(isBookInProgress(progress("x", 3, 3), undefined), false);
});
