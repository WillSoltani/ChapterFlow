"use client";

import { useMemo, useState } from "react";
import { getBookCoverCandidates } from "@/lib/book-covers";

function isExternalSrc(src: string): boolean {
  return /^https?:\/\//i.test(src);
}

/** next/image custom loader that returns an external source untouched. */
function externalImageLoader({ src }: { src: string }): string {
  return src;
}

// These catalog entries intentionally have no git-tracked raster. Skipping the
// otherwise-useful extension fallback chain prevents several known 404 requests
// (and a blank cover box while they resolve) before the authored title fallback
// appears. Keep this list narrow and remove an id when its AVIF/WebP pair lands.
const FALLBACK_ONLY_BOOK_COVERS = new Set([
  "100m-offers",
  "12-rules-for-life",
  "a-guide-to-the-good-life",
  "a-random-walk-down-wall-street",
  "adult-children-of-emotionally-immature-parents",
  "algorithms-to-live-by",
  "all-about-love",
  "bargaining-for-advantage",
  "behave",
  "boundaries",
  "breath",
  "building-a-second-brain",
  "burnout",
  "buy-back-your-time",
  "captivate",
  "chatter",
  "courage-is-calling",
  "creativity-inc",
  "cues",
  "decisive",
  "die-with-zero",
  "discipline-is-destiny",
  "discourses-and-enchiridion",
  "do-hard-things",
  "effortless",
  "emotional-agility",
  "everything-is-fcked",
  "exercised",
  "feel-good-productivity",
  "feeling-good",
  "fight-right",
  "first-things-first",
  "four-thousand-weeks",
  "getting-past-no",
  "getting-the-love-you-want",
  "getting-to-yes",
  "give-and-take",
  "good-habits-bad-habits",
  "good-inside",
  "hold-me-tight",
  "how-minds-change",
  "how-to-change",
  "how-to-know-a-person",
  "how-to-lie-with-statistics",
  "how-to-read-a-book",
  "how-to-talk-so-kids-will-listen",
  "how-to-think-like-a-roman-emperor",
  "just-listen",
  "learned-optimism",
  "letters-from-a-stoic",
  "magic-words",
  "mastery",
  "mating-in-captivity",
  "misbehaving",
  "multipliers",
  "nicomachean-ethics",
  "on-writing-well",
  "one-up-on-wall-street",
  "option-b",
  "outlive",
  "platonic",
  "poor-charlies-almanack",
  "positioning",
  "presence",
  "principles",
  "quit",
  "range",
  "rework",
  "same-as-ever",
  "self-compassion",
  "set-boundaries-find-peace",
  "slow-productivity",
  "smart-brevity",
  "sources-of-power",
  "spark",
  "spin-selling",
  "talking-to-strangers",
  "tao-te-ching",
  "ted-talks",
  "thanks-for-the-feedback",
  "the-5-love-languages",
  "the-art-of-loving",
  "the-art-of-strategy",
  "the-art-of-thinking-clearly",
  "the-body-keeps-the-score",
  "the-catalyst",
  "the-comfort-crisis",
  "the-demon-haunted-world",
  "the-fine-art-of-small-talk",
  "the-first-90-days",
  "the-four-agreements",
  "the-happiness-trap",
  "the-making-of-a-manager",
  "the-mountain-is-you",
  "the-next-conversation",
  "the-now-habit",
  "the-power-of-now",
  "the-practice",
  "the-procrastination-equation",
  "the-road-less-traveled",
  "the-scout-mindset",
  "the-seven-principles-for-making-marriage-work",
  "the-signal-and-the-noise",
  "the-simple-path-to-wealth",
  "the-subtle-art-of-not-giving-a-fck",
  "the-upside-of-stress",
  "the-whole-brain-child",
  "think-again",
  "thinking-in-systems",
  "turn-the-ship-around",
  "verbal-judo",
  "when",
  "why-has-nobody-told-me-this-before",
  "why-we-sleep",
  "why-zebras-dont-get-ulcers",
  "wired-for-love",
  "youre-not-listening",
]);

/**
 * Keep local cover rasters on Next's default optimizer while preserving the
 * existing passthrough behavior for remote S3 fallbacks. Omitting both props
 * for local sources is intentional: `unoptimized={false}` would work at
 * runtime, but omission makes the optimizer contract explicit at each render.
 */
export function getBookCoverImageProps(src?: string) {
  return src && isExternalSrc(src)
    ? { loader: externalImageLoader, unoptimized: true as const }
    : {};
}

/** Ordered local candidates followed by the optional remote fallback once. */
export function getBookCoverSourceCandidates(bookId: string, coverImage?: string): string[] {
  if (FALLBACK_ONLY_BOOK_COVERS.has(bookId)) {
    return coverImage && isExternalSrc(coverImage) ? [coverImage] : [];
  }
  const local = getBookCoverCandidates(bookId);
  return coverImage && !local.includes(coverImage) ? [...local, coverImage] : local;
}

/**
 * Single source of truth for resolving a book's cover image across the AVIF →
 * WebP local-raster candidate chain (lib/book-covers), with the optional remote
 * (S3) cover URL tried as a LAST resort after local rasters. Walks to the next
 * candidate on each load error; once every candidate fails, `exhausted` is true
 * and the caller renders its own gradient/icon fallback.
 *
 * Shared by both BookCover presentations (app/book/components/BookCover — the
 * standalone hover tile — and components/library/BookCover — the embedded
 * fill/fixed cover) so the resolution logic can never drift again. Previously
 * the two implementations diverged: different candidate ordering and only the
 * library one reset the fallback cursor when an un-keyed instance swapped books.
 */
export function useBookCoverSource(bookId: string, coverImage?: string) {
  const candidates = useMemo(
    () => getBookCoverSourceCandidates(bookId, coverImage),
    [bookId, coverImage],
  );

  const [index, setIndex] = useState(0);
  // Reset the fallback cursor when the candidate set changes (e.g. an un-keyed
  // BookCover swaps to a different book on a dashboard refetch) so a previously
  // exhausted cover doesn't show the wrong candidate / fallback. React's
  // "adjust state during render" pattern (track the key in state) — no ref.
  const key = `${bookId}\u0000${coverImage ?? ""}`;
  const [seenKey, setSeenKey] = useState(key);
  if (seenKey !== key) {
    setSeenKey(key);
    setIndex(0);
  }

  const src = candidates[index] as string | undefined;
  const imageProps = getBookCoverImageProps(src);
  return {
    /** Current candidate URL, or undefined once all candidates are exhausted. */
    src,
    /** True when every candidate has failed — render the fallback. */
    exhausted: index >= candidates.length,
    /** Advance to the next candidate on <Image onError>. */
    onError: () => setIndex((i) => i + 1),
    /** Backward-compatible loader for direct hook consumers. */
    loader: imageProps.loader,
    /** Props that bypass optimization only for an external fallback. */
    imageProps,
  };
}
