/** Ask the Book questions a reader may ask per UTC day (enforced by ask/route.ts). */
export const ASK_QUESTIONS_PER_DAY = { free: 5, pro: 20 } as const;

/**
 * What Pro gives, as shown on every paywall that asks the server (the iOS app
 * shows these lines as they are). Each line is true today and enforced by a
 * route: `reserveBookEntitlement`, the chapter audio route and the Ask route.
 * The number of free books is configurable, so it is not named here.
 */
export const PRO_BENEFITS: readonly string[] = [
  "Read every book, with no free-book limit",
  "Listen to narrated chapters",
  `Ask up to ${ASK_QUESTIONS_PER_DAY.pro} questions a day instead of ${ASK_QUESTIONS_PER_DAY.free}`,
];
