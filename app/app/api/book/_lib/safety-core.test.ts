import { test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "./errors";
import {
  BLOCK_REFUSAL_CODE,
  BLOCK_REFUSAL_MESSAGE,
  DAILY_REPORT_LIMIT,
  KNOWN_REPORT_CONTENT_TYPES,
  KNOWN_REPORT_REASONS,
  MAX_BLOCKED_USERS,
  REPORT_CONTENT_ID_MAX_LENGTH,
  REPORT_CONTENT_TYPE_MAX_LENGTH,
  REPORT_DETAILS_MAX_LENGTH,
  REPORT_REASON_MAX_LENGTH,
  SAFETY_USER_ID_MAX_LENGTH,
  blockRefusalError,
  parseBlockTargetUserId,
  parseModerationReportInput,
} from "./safety-core";

function expectBookApiError(fn: () => unknown, status: number, code: string): BookApiError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BookApiError, `expected BookApiError, got ${String(error)}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return error;
  }
  throw new assert.AssertionError({ message: `expected a ${status}/${code} BookApiError to be thrown` });
}

// ─── Block target parsing ────────────────────────────────────────────────────

test("parseBlockTargetUserId trims and returns a well-formed target", () => {
  assert.equal(parseBlockTargetUserId("  partner-1  ", "actor-1"), "partner-1");
});

test("parseBlockTargetUserId rejects a non-string / empty / missing userId", () => {
  expectBookApiError(() => parseBlockTargetUserId(undefined, "actor-1"), 400, "invalid_input");
  expectBookApiError(() => parseBlockTargetUserId(42, "actor-1"), 400, "invalid_input");
  expectBookApiError(() => parseBlockTargetUserId("   ", "actor-1"), 400, "invalid_input");
});

test("parseBlockTargetUserId rejects a self-block", () => {
  expectBookApiError(() => parseBlockTargetUserId("actor-1", "actor-1"), 400, "invalid_input");
  // Whitespace must not be a bypass for the self-target guard.
  expectBookApiError(() => parseBlockTargetUserId("  actor-1 ", "actor-1"), 400, "invalid_input");
});

test("parseBlockTargetUserId bounds the id length (invariant 7: unverifiable ids stay bounded)", () => {
  const atCap = "u".repeat(SAFETY_USER_ID_MAX_LENGTH);
  assert.equal(parseBlockTargetUserId(atCap, "actor-1"), atCap);
  expectBookApiError(
    () => parseBlockTargetUserId("u".repeat(SAFETY_USER_ID_MAX_LENGTH + 1), "actor-1"),
    400,
    "invalid_input",
  );
});

test("MAX_BLOCKED_USERS is the documented 500-row ceiling", () => {
  assert.equal(MAX_BLOCKED_USERS, 500);
});

// ─── Block refusal envelope ──────────────────────────────────────────────────

test("blockRefusalError is one 403 code reused at every enforcement point", () => {
  const error = blockRefusalError();
  assert.ok(error instanceof BookApiError);
  assert.equal(error.status, 403);
  assert.equal(error.code, BLOCK_REFUSAL_CODE);
  assert.equal(error.code, "blocked");
  assert.equal(error.message, BLOCK_REFUSAL_MESSAGE);
});

// ─── Moderation report parsing ───────────────────────────────────────────────

test("parseModerationReportInput accepts a fully specified report", () => {
  const parsed = parseModerationReportInput(
    {
      targetUserId: " user-2 ",
      contentId: " gift-code ",
      contentType: " gift ",
      reason: " harassment ",
      details: " they said a thing ",
    },
    "user-1",
  );
  assert.deepEqual(parsed, {
    targetUserId: "user-2",
    contentId: "gift-code",
    contentType: "gift",
    reason: "harassment",
    details: "they said a thing",
  });
});

test("parseModerationReportInput accepts a target-only and a content-only report", () => {
  assert.deepEqual(
    parseModerationReportInput({ targetUserId: "user-2", reason: "spam" }, "user-1"),
    { targetUserId: "user-2", contentId: null, contentType: null, reason: "spam", details: null },
  );
  assert.deepEqual(
    parseModerationReportInput({ contentId: "content-9", reason: "spam" }, "user-1"),
    { targetUserId: null, contentId: "content-9", contentType: null, reason: "spam", details: null },
  );
});

test("parseModerationReportInput rejects a report that names nobody", () => {
  expectBookApiError(() => parseModerationReportInput({ reason: "spam" }, "user-1"), 400, "invalid_input");
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: null, contentId: null, reason: "spam" }, "user-1"),
    400,
    "invalid_input",
  );
  // Whitespace-only identities name nobody either.
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "  ", contentId: "  ", reason: "spam" }, "user-1"),
    400,
    "invalid_input",
  );
});

test("parseModerationReportInput rejects a self-target", () => {
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "user-1", reason: "spam" }, "user-1"),
    400,
    "invalid_input",
  );
});

test("parseModerationReportInput requires a non-empty, bounded reason", () => {
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "user-2", reason: "" }, "user-1"),
    400,
    "invalid_input",
  );
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "user-2" }, "user-1"),
    400,
    "invalid_input",
  );
  const atCap = "r".repeat(REPORT_REASON_MAX_LENGTH);
  assert.equal(
    parseModerationReportInput({ targetUserId: "user-2", reason: atCap }, "user-1").reason,
    atCap,
  );
  expectBookApiError(
    () =>
      parseModerationReportInput(
        { targetUserId: "user-2", reason: "r".repeat(REPORT_REASON_MAX_LENGTH + 1) },
        "user-1",
      ),
    400,
    "invalid_input",
  );
});

test("every wire ReportReason the shipped client can send is accepted, and so is an unknown one", () => {
  // Wire strings from ReportReason.rawValue in the iOS SafetyModels.swift, plus
  // the `.unknown(String)` fallback that enum carries by design.
  assert.deepEqual([...KNOWN_REPORT_REASONS], [
    "harassment",
    "spam",
    "inappropriate_content",
    "impersonation",
    "other",
  ]);
  for (const reason of KNOWN_REPORT_REASONS) {
    assert.equal(
      parseModerationReportInput({ targetUserId: "user-2", reason }, "user-1").reason,
      reason,
    );
  }
  assert.equal(
    parseModerationReportInput(
      { targetUserId: "user-2", reason: "a_reason_added_after_this_build" },
      "user-1",
    ).reason,
    "a_reason_added_after_this_build",
  );
});

test("the documented contentType set is accepted and any other bounded tag is stored verbatim", () => {
  assert.deepEqual([...KNOWN_REPORT_CONTENT_TYPES], ["public_profile", "reading_pair", "gift"]);
  for (const contentType of KNOWN_REPORT_CONTENT_TYPES) {
    assert.equal(
      parseModerationReportInput(
        { contentId: "c-1", contentType, reason: "spam" },
        "user-1",
      ).contentType,
      contentType,
    );
  }
  assert.equal(
    parseModerationReportInput(
      { contentId: "c-1", contentType: "surface_shipped_later", reason: "spam" },
      "user-1",
    ).contentType,
    "surface_shipped_later",
  );
  expectBookApiError(
    () =>
      parseModerationReportInput(
        { contentId: "c-1", contentType: "t".repeat(REPORT_CONTENT_TYPE_MAX_LENGTH + 1), reason: "spam" },
        "user-1",
      ),
    400,
    "invalid_input",
  );
});

test("parseModerationReportInput REJECTS over-long details rather than silently truncating", () => {
  const atCap = "d".repeat(REPORT_DETAILS_MAX_LENGTH);
  assert.equal(
    parseModerationReportInput({ targetUserId: "user-2", reason: "spam", details: atCap }, "user-1")
      .details,
    atCap,
  );
  expectBookApiError(
    () =>
      parseModerationReportInput(
        { targetUserId: "user-2", reason: "spam", details: "d".repeat(REPORT_DETAILS_MAX_LENGTH + 1) },
        "user-1",
      ),
    400,
    "invalid_input",
  );
  assert.equal(REPORT_DETAILS_MAX_LENGTH, 2000);
});

test("parseModerationReportInput bounds contentId and targetUserId", () => {
  expectBookApiError(
    () =>
      parseModerationReportInput(
        { contentId: "c".repeat(REPORT_CONTENT_ID_MAX_LENGTH + 1), reason: "spam" },
        "user-1",
      ),
    400,
    "invalid_input",
  );
  expectBookApiError(
    () =>
      parseModerationReportInput(
        { targetUserId: "u".repeat(SAFETY_USER_ID_MAX_LENGTH + 1), reason: "spam" },
        "user-1",
      ),
    400,
    "invalid_input",
  );
});

test("parseModerationReportInput rejects non-string fields instead of coercing them", () => {
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: 7, reason: "spam" }, "user-1"),
    400,
    "invalid_input",
  );
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "user-2", reason: ["spam"] }, "user-1"),
    400,
    "invalid_input",
  );
  expectBookApiError(
    () => parseModerationReportInput({ targetUserId: "user-2", reason: "spam", details: 9 }, "user-1"),
    400,
    "invalid_input",
  );
});

test("DAILY_REPORT_LIMIT is the documented 20/day cap", () => {
  assert.equal(DAILY_REPORT_LIMIT, 20);
});
