/**
 * safety-core.ts — pure user-safety decisions (WP-BE-MODERATION-01).
 *
 * Blocks and moderation reports are the backend half of the shipped iOS safety
 * feature (`Packages/Networking/Sources/Networking/Endpoint+Safety.swift`).
 * Everything in this file is storage- and framework-agnostic: no `server-only`,
 * no DynamoDB, no `Request` — so the validation rules are unit-tested directly
 * (the `server-only` test trap in app/app/api/CLAUDE.md). The DynamoDB halves
 * live in block-repo.ts and moderation-repo.ts.
 */
import { BookApiError } from "./errors";

// ─── Shared bounds ───────────────────────────────────────────────────────────

/**
 * Upper bound on any user identifier this feature accepts from a client.
 *
 * A block target is an opaque Cognito `sub` that the server deliberately does
 * NOT verify: the client cannot verify it either, and a block against a
 * non-existent (or later-erased) id is accepted so the safety action never
 * fails for a reason the user can't act on (invariant 7). "Unverified" must
 * still mean "bounded", so the id is length-capped before it can be written as
 * part of a sort key.
 */
export const SAFETY_USER_ID_MAX_LENGTH = 200;

/**
 * Hard ceiling on how many users one account may block. Blocks are rows in the
 * blocker's own partition, so an unbounded list is an unbounded partition; 500
 * is far above any plausible legitimate use and keeps `listBlocks` a bounded
 * Query. Exceeding it is a 4xx with its own code, never a silent drop.
 */
export const MAX_BLOCKED_USERS = 500;

// ─── Block refusal ───────────────────────────────────────────────────────────

/**
 * The ONE error code every blocked-relationship refusal uses — nudge, pair
 * invite accept, and gift claim alike. The iOS client renders the standard
 * error envelope generically, so a single code keeps the user-visible behavior
 * identical wherever the refusal originates, and makes the enforcement points
 * greppable.
 */
export const BLOCK_REFUSAL_CODE = "blocked";

/**
 * Deliberately symmetric wording. The refusal fires when EITHER party blocked
 * the other, and the message must not disclose which direction — telling A that
 * B blocked them is exactly the disclosure a block is meant to avoid.
 */
export const BLOCK_REFUSAL_MESSAGE = "This action isn't available between these accounts.";

/** Build the shared 403 refusal for a blocked relationship. */
export function blockRefusalError(): BookApiError {
  return new BookApiError(403, BLOCK_REFUSAL_CODE, BLOCK_REFUSAL_MESSAGE);
}

// ─── Report bounds and vocabularies ──────────────────────────────────────────

/** Reports one account may file per UTC day (enforced with `enforceDailyUserLimit`). */
export const DAILY_REPORT_LIMIT = 20;

export const REPORT_REASON_MAX_LENGTH = 64;
export const REPORT_CONTENT_TYPE_MAX_LENGTH = 64;
export const REPORT_CONTENT_ID_MAX_LENGTH = 256;
/** Free-text cap. Over-long details are REJECTED, not truncated (see below). */
export const REPORT_DETAILS_MAX_LENGTH = 2000;

/**
 * The `reason` wire strings the shipped client can send, transcribed from
 * `ReportReason.rawValue` in
 * `Packages/SocialFeature/Sources/SocialFeature/Models/SafetyModels.swift`
 * (the ENCODING, not the Swift case names).
 *
 * This list is documentation and admin-filter vocabulary — NOT an allowlist.
 * `ReportReason` carries a `.unknown(String)` case by design so a server-added
 * code never crashes an older build; rejecting unknown reasons here would make
 * that tolerance one-way and lose a real report. Any bounded string is stored
 * verbatim.
 */
export const KNOWN_REPORT_REASONS = [
  "harassment",
  "spam",
  "inappropriate_content",
  "impersonation",
  "other",
] as const;

/**
 * Every `contentType` surface tag the shipped client sends, exhaustively:
 * `public_profile` (PublicProfileModel.swift), `reading_pair` (PairsModel.swift)
 * and `gift` (GiftModel.swift, where `contentId` is the gift code). Like the
 * reasons above this is a documented vocabulary, not an allowlist: a tag added
 * on a new client surface must still reach a moderator, so any bounded string
 * is accepted and stored. A new shipped tag belongs in this list.
 */
export const KNOWN_REPORT_CONTENT_TYPES = ["public_profile", "reading_pair", "gift"] as const;

// ─── Parsing ─────────────────────────────────────────────────────────────────

function invalid(message: string): BookApiError {
  return new BookApiError(400, "invalid_input", message);
}

/**
 * Read an optional string field: absent/null → null, non-string → 400, and a
 * trimmed value that bounds-checks. Whitespace-only collapses to null so a
 * blank identity cannot masquerade as "names somebody".
 */
function optionalTrimmed(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalid(`${field} must be a string or null.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw invalid(`${field} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

/**
 * Validate the `{ "userId": "<string>" }` body of `POST /book/me/blocks` (and
 * the `{userId}` path segment of the DELETE) against the acting account.
 */
export function parseBlockTargetUserId(value: unknown, actorUserId: string): string {
  if (typeof value !== "string") throw invalid("userId must be a string.");
  const trimmed = value.trim();
  if (!trimmed) throw invalid("userId is required.");
  if (trimmed.length > SAFETY_USER_ID_MAX_LENGTH) {
    throw invalid(`userId must be at most ${SAFETY_USER_ID_MAX_LENGTH} characters.`);
  }
  // Compare AFTER trimming so padded whitespace is not a self-block bypass.
  if (trimmed === actorUserId.trim()) throw invalid("You cannot block your own account.");
  return trimmed;
}

/** A validated moderation report, ready to persist. */
export type ModerationReportInput = {
  targetUserId: string | null;
  contentId: string | null;
  contentType: string | null;
  reason: string;
  details: string | null;
};

/**
 * Validate the `POST /book/moderation/reports` body.
 *
 * Rejections (all 400 `invalid_input`):
 *  - names nobody — neither `targetUserId` nor `contentId` (the client already
 *    refuses this before transport; the server must not depend on that);
 *  - a self-target;
 *  - a missing/empty/over-long `reason`;
 *  - `details` over {@link REPORT_DETAILS_MAX_LENGTH}. Deliberately a REJECTION
 *    and not a silent truncation: a moderator reading a quietly clipped report
 *    would be reading evidence the reporter never agreed to send, and the
 *    client can surface a real limit.
 */
export function parseModerationReportInput(
  body: Record<string, unknown>,
  reporterUserId: string,
): ModerationReportInput {
  const targetUserId = optionalTrimmed(body.targetUserId, "targetUserId", SAFETY_USER_ID_MAX_LENGTH);
  const contentId = optionalTrimmed(body.contentId, "contentId", REPORT_CONTENT_ID_MAX_LENGTH);
  const contentType = optionalTrimmed(body.contentType, "contentType", REPORT_CONTENT_TYPE_MAX_LENGTH);
  const details = optionalTrimmed(body.details, "details", REPORT_DETAILS_MAX_LENGTH);

  if (typeof body.reason !== "string") throw invalid("reason must be a string.");
  const reason = body.reason.trim();
  if (!reason) throw invalid("reason is required.");
  if (reason.length > REPORT_REASON_MAX_LENGTH) {
    throw invalid(`reason must be at most ${REPORT_REASON_MAX_LENGTH} characters.`);
  }

  if (!targetUserId && !contentId) {
    throw invalid("A report must name a targetUserId or a contentId.");
  }
  if (targetUserId && targetUserId === reporterUserId.trim()) {
    throw invalid("You cannot report your own account.");
  }

  return { targetUserId, contentId, contentType, reason, details };
}

// ─── Admin moderation-report id / cursor bounds ─────────────────────────────
//
// Both values below are used to BUILD a DynamoDB key or decode work before any
// repo call runs (`moderationReportLookupPk(reportId)` in moderation-repo.ts;
// `Buffer.from(cursor, "base64url")` + `JSON.parse` in listModerationReports).
// Neither the admin route nor the repo bounded them before this: an
// arbitrarily long reportId concatenated straight into a partition key, or an
// arbitrarily long cursor decoded/parsed before any validation, is bounded
// here FIRST so a malformed or hostile value never reaches a key builder.

/**
 * reportIds are always `crypto.randomUUID()` (36 chars, hex + hyphens). This
 * is a generous bound around that shape — not a strict UUID-format check —
 * so a legitimate id is nowhere near the limit and an attacker-controlled
 * path segment can never grow a DynamoDB key unboundedly.
 */
export const MODERATION_REPORT_ID_MAX_LENGTH = 128;
const MODERATION_REPORT_ID_PATTERN = /^[A-Za-z0-9-]+$/;

/** Validate the `{reportId}` path segment of `PATCH /admin/moderation/reports/{reportId}`. */
export function parseModerationReportId(value: unknown): string {
  if (typeof value !== "string") {
    throw new BookApiError(400, "invalid_report_id", "reportId must be a string.");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new BookApiError(400, "invalid_report_id", "reportId is required.");
  }
  if (trimmed.length > MODERATION_REPORT_ID_MAX_LENGTH) {
    throw new BookApiError(
      400,
      "invalid_report_id",
      `reportId must be at most ${MODERATION_REPORT_ID_MAX_LENGTH} characters.`,
    );
  }
  if (!MODERATION_REPORT_ID_PATTERN.test(trimmed)) {
    throw new BookApiError(
      400,
      "invalid_report_id",
      "reportId contains characters outside the expected id charset.",
    );
  }
  return trimmed;
}

/**
 * The DynamoDB `LastEvaluatedKey` a legitimate cursor encodes is a couple of
 * short key fields, base64url-encoded — nowhere near this bound. An
 * over-long or off-charset cursor is rejected HERE, before
 * `Buffer.from(..., "base64url")` + `JSON.parse` ever run on it.
 */
export const MODERATION_CURSOR_MAX_LENGTH = 2000;
const MODERATION_CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Validate the `?cursor=` query param of `GET /admin/moderation/reports`. `null` passes through untouched. */
export function parseModerationCursor(value: string | null): string | null {
  if (value === null || value === "") return null;
  if (value.length > MODERATION_CURSOR_MAX_LENGTH) {
    throw new BookApiError(
      400,
      "invalid_cursor",
      `cursor must be at most ${MODERATION_CURSOR_MAX_LENGTH} characters.`,
    );
  }
  if (!MODERATION_CURSOR_PATTERN.test(value)) {
    throw new BookApiError(
      400,
      "invalid_cursor",
      "cursor contains characters outside the expected base64url charset.",
    );
  }
  return value;
}
