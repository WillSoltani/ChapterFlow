/**
 * display-name-core.ts — the server-side display-name filter (OD-20: "Display
 * names pass a server-side filter"; server half of NL-app-store-submission-09).
 *
 * Pure: no `server-only`, no storage. `PATCH /book/me/profile` calls
 * {@link assertDisplayNameAllowed} on every incoming `displayName` before it
 * writes anything, for web and native clients alike.
 *
 * Matching is by WHOLE TOKEN after normalisation, so a legitimate name that
 * merely contains a blocked sequence of letters (a town, a surname, a sport) is
 * accepted. Normalisation folds:
 *   - Unicode compatibility forms (full-width letters) and accents;
 *   - case;
 *   - invisible format characters (zero-width spaces and joiners);
 *   - common character substitutions (0→o, 1→i or l, 3→e, 4→a, 5→s, 7→t, 8→b,
 *     @→a, $→s, !→i);
 *   - letters stretched by repetition (three or more of the same letter);
 *   - camel-case run-ons ("ChapterFlowAdmin" → chapter, flow, admin);
 *   - words split apart by spaces or punctuation: each pair of adjacent tokens
 *     and the whole name joined are checked as tokens too ("a d m i n").
 *
 * The rejection is deliberately generic: it never echoes the name or says which
 * token matched, so the filter is not a probe for its own list.
 *
 * The list below is reviewable data. Reserved tokens stop staff or brand
 * impersonation; objectionable tokens are profanity and slurs. Names that are
 * also ordinary given names or surnames are left out on purpose, because the
 * filter cannot tell them apart from the insult (OWNER_DECISIONS §F removed the
 * two that were a common surname and a common nickname; moderation reports
 * handle those cases).
 */
import { BookApiError } from "./errors";

export const DISPLAY_NAME_REJECTED_CODE = "display_name_rejected";
export const DISPLAY_NAME_REJECTED_MESSAGE =
  "That display name isn't available. Please choose a different one.";

/** Staff and brand impersonation. */
export const RESERVED_DISPLAY_NAME_TOKENS: readonly string[] = [
  "admin",
  "administrator",
  "chapterflow",
  "helpdesk",
  "moderator",
  "official",
  "staff",
  "superuser",
  "support",
  "sysadmin",
];

/** Profanity and slurs, in normalised form (lowercase letters only). */
export const OBJECTIONABLE_DISPLAY_NAME_TOKENS: readonly string[] = [
  "asshole",
  "bastard",
  "beaner",
  "bitch",
  "bullshit",
  "chink",
  "cocksucker",
  "cunt",
  "fag",
  "faggot",
  "fuck",
  "fucker",
  "fucking",
  "gook",
  "hitler",
  "motherfucker",
  "nazi",
  "nigga",
  "nigger",
  "paki",
  "porn",
  "porno",
  "pussy",
  "rape",
  "rapist",
  "raghead",
  "retard",
  "shit",
  "slut",
  "spic",
  "towelhead",
  "tranny",
  "wetback",
  "whore",
];

/** Every blocked token (the union of both lists). */
export const BLOCKED_DISPLAY_NAME_TOKENS: readonly string[] = [
  ...new Set([...RESERVED_DISPLAY_NAME_TOKENS, ...OBJECTIONABLE_DISPLAY_NAME_TOKENS]),
];

const BLOCKED = new Set(BLOCKED_DISPLAY_NAME_TOKENS);

// Substitutions applied before tokenising. `1` is ambiguous (i or l), so each
// name is normalised once per reading of it.
const SUBSTITUTIONS_I: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
  "@": "a",
  $: "s",
  "!": "i",
};
const SUBSTITUTIONS_L: Record<string, string> = { ...SUBSTITUTIONS_I, "1": "l" };

function substitute(value: string, table: Record<string, string>): string {
  let out = "";
  for (const ch of value) out += table[ch] ?? ch;
  return out;
}

function tokenize(value: string): string[] {
  return value.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
}

/**
 * The token lists a name is checked as: one per substitution reading and
 * per stretched-letter collapse. Exported for tests.
 */
export function displayNameTokenVariants(name: string): string[][] {
  const folded = name
    .normalize("NFKC")
    // Split camel-case run-ons before case is folded away.
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\p{Cf}+/gu, "")
    .toLowerCase();
  const variants = new Map<string, string[]>();
  for (const table of [SUBSTITUTIONS_I, SUBSTITUTIONS_L]) {
    const tokens = tokenize(substitute(folded, table));
    for (const collapse of [null, "$1", "$1$1"] as const) {
      const next =
        collapse === null ? tokens : tokens.map((token) => token.replace(/(.)\1{2,}/gu, collapse));
      variants.set(next.join(" "), next);
    }
  }
  return [...variants.values()];
}

function candidates(tokens: string[]): string[] {
  const out = [...tokens];
  for (let i = 0; i + 1 < tokens.length; i += 1) out.push(tokens[i]! + tokens[i + 1]!);
  if (tokens.length > 2) out.push(tokens.join(""));
  return out;
}

/** True when no whole token of the normalised name is on the blocked list. */
export function isDisplayNameAllowed(name: string): boolean {
  for (const tokens of displayNameTokenVariants(name)) {
    for (const candidate of candidates(tokens)) {
      if (BLOCKED.has(candidate)) return false;
    }
  }
  return true;
}

/** Throws 400 `display_name_rejected` (generic message) for a blocked name. */
export function assertDisplayNameAllowed(name: string): void {
  if (!isDisplayNameAllowed(name)) {
    throw new BookApiError(400, DISPLAY_NAME_REJECTED_CODE, DISPLAY_NAME_REJECTED_MESSAGE);
  }
}
