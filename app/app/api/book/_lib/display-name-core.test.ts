/**
 * W1-BE-PROFILE-PREFS stage 4 — the server-side display-name filter (OD-20,
 * server half of NL-app-store-submission-09; invariant 28, target O).
 *
 * The objectionable entries are taken from the exported list, never written
 * here: test names and messages refer to them only as `<blocked-token>`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BookApiError } from "./errors";
import {
  BLOCKED_DISPLAY_NAME_TOKENS,
  DISPLAY_NAME_REJECTED_CODE,
  DISPLAY_NAME_REJECTED_MESSAGE,
  OBJECTIONABLE_DISPLAY_NAME_TOKENS,
  RESERVED_DISPLAY_NAME_TOKENS,
  assertDisplayNameAllowed,
  displayNameTokenVariants,
  isDisplayNameAllowed,
} from "./display-name-core";

const LEET: Record<string, string> = { o: "0", e: "3", a: "@", s: "$", i: "1", t: "7" };

function leet(token: string): string {
  return token.replace(/[oeasit]/g, (ch) => LEET[ch] ?? ch);
}

function rejection(name: string): BookApiError {
  try {
    assertDisplayNameAllowed(name);
  } catch (error) {
    assert.ok(error instanceof BookApiError, "the rejection is a BookApiError");
    return error;
  }
  assert.fail("expected <name> to be rejected");
}

test("the blocked list is reviewable data: non-empty, lowercase, unique, and the union of both parts", () => {
  assert.ok(RESERVED_DISPLAY_NAME_TOKENS.length > 0);
  assert.ok(OBJECTIONABLE_DISPLAY_NAME_TOKENS.length > 0);
  assert.deepEqual(
    [...BLOCKED_DISPLAY_NAME_TOKENS].sort(),
    [...new Set([...RESERVED_DISPLAY_NAME_TOKENS, ...OBJECTIONABLE_DISPLAY_NAME_TOKENS])].sort(),
  );
  assert.equal(new Set(BLOCKED_DISPLAY_NAME_TOKENS).size, BLOCKED_DISPLAY_NAME_TOKENS.length);
  for (const token of BLOCKED_DISPLAY_NAME_TOKENS) {
    assert.match(token, /^[a-z]+$/, "entries are bare lowercase letters (normalised form)");
  }
});

test("a reserved or objectionable display name returns 400 display_name_rejected and writes nothing", () => {
  for (const name of ["ChapterFlow Admin", "Moderator", "ADMIN", "  support  ", "Official Staff"]) {
    const error = rejection(name);
    assert.equal(error.status, 400);
    assert.equal(error.code, DISPLAY_NAME_REJECTED_CODE);
    assert.equal(error.code, "display_name_rejected");
    assert.equal(error.message, DISPLAY_NAME_REJECTED_MESSAGE);
  }
  // Every entry of both lists is rejected alone, with surrounding words, and
  // regardless of case (placeholder: <blocked-token>).
  BLOCKED_DISPLAY_NAME_TOKENS.forEach((token, index) => {
    const label = `<blocked-token #${index}>`;
    for (const name of [
      token,
      token.toUpperCase(),
      `The ${token} Reader`,
      `reader_${token}`,
      `${token}-42`,
    ]) {
      assert.equal(isDisplayNameAllowed(name), false, `${label} in a name is rejected`);
    }
  });
});

test("the generic message never echoes the name or says which token matched", () => {
  const message = DISPLAY_NAME_REJECTED_MESSAGE.toLowerCase();
  for (const token of BLOCKED_DISPLAY_NAME_TOKENS) {
    assert.ok(!new RegExp(`\\b${token}\\b`).test(message), "message names no blocked token");
  }
});

test("normalisation: common character substitutions, spacing, invisible characters and accents", () => {
  BLOCKED_DISPLAY_NAME_TOKENS.forEach((token, index) => {
    const label = `<blocked-token #${index}>`;
    assert.equal(isDisplayNameAllowed(leet(token)), false, `${label} with digit/symbol substitutions`);
    assert.equal(isDisplayNameAllowed(token.split("").join(" ")), false, `${label} spelled out with spaces`);
    assert.equal(isDisplayNameAllowed(token.split("").join(".")), false, `${label} spelled out with dots`);
    assert.equal(
      isDisplayNameAllowed(token.split("").join("​")),
      false,
      `${label} with zero-width characters`,
    );
    const stretched = token.replace(/([a-z])$/, "$1$1$1$1");
    assert.equal(isDisplayNameAllowed(stretched), false, `${label} with a stretched last letter`);
  });
  assert.equal(isDisplayNameAllowed("Ädmïn"), false, "accents are stripped");
  assert.equal(isDisplayNameAllowed("ＡＤＭＩＮ"), false, "full-width letters are folded");
  assert.equal(isDisplayNameAllowed("ChapterFlowAdmin"), false, "camel-case words are split");
  assert.equal(isDisplayNameAllowed("Chapter Flow"), false, "adjacent words are joined");
  assert.equal(isDisplayNameAllowed("m0d3rat0r"), false);
  assert.equal(isDisplayNameAllowed("@dm1n"), false);
});

test("a normal name containing a blocked substring is accepted", () => {
  for (const name of [
    "Badminton Fan",
    "Scunthorpe United",
    "Supportive Sam",
    "Cockburn",
    "Hancock",
    "Sussex Reader",
    "Essex",
    "Penistone",
    "Clitheroe",
    "Matsushita",
    "Shitake Lover",
    "Assunta",
    "Dickens",
    "Pakistan Reads",
    "Adminah",
    "Bassist",
  ]) {
    assert.equal(isDisplayNameAllowed(name), true, `${name} is accepted`);
    assert.doesNotThrow(() => assertDisplayNameAllowed(name));
  }
  // Every blocked token embedded inside a longer word passes (whole tokens only).
  BLOCKED_DISPLAY_NAME_TOKENS.forEach((token, index) => {
    assert.equal(isDisplayNameAllowed(`qz${token}qz`), true, `<blocked-token #${index}> as a substring`);
  });
});

test("ordinary names pass unchanged", () => {
  for (const name of ["Reader Two", "José Álvarez", "李小龍", "Ana-María O'Neil", "Agent 007", "R2"]) {
    assert.equal(isDisplayNameAllowed(name), true, `${name} is accepted`);
  }
});

test("token variants are lowercase letter runs", () => {
  const variants = displayNameTokenVariants("ChapterFlow  Admin_1");
  assert.ok(variants.length >= 1);
  for (const tokens of variants) {
    for (const token of tokens) assert.match(token, /^[\p{L}\p{N}]+$/u);
  }
  assert.ok(variants.some((tokens) => tokens.includes("admin")));
});

// W2-BE-WEB-LEGAL stage 4 (V1-04; OWNER_DECISIONS §F "Display-name block list:
// ... removed"). The two entries that are also a common surname (Dyke) and a
// common Spanish nickname for Enrique (Kike) are no longer blocked. The rest of
// the list is pinned by digest (sorted, newline-joined) so this test never
// spells the remaining entries out, and any other edit to the list fails here.
function listDigest(list: readonly string[]): string {
  return createHash("sha256").update([...list].sort().join("\n")).digest("hex");
}

test("the surname and nickname removed by the owner decision are accepted as display names", () => {
  for (const name of ["Dyke", "Greg Dyke", "DYKE", "Kike", "Kike Hernández", "kike_reads"]) {
    assert.equal(isDisplayNameAllowed(name), true, `${name} is accepted`);
    assert.doesNotThrow(() => assertDisplayNameAllowed(name));
  }
});

test("every other block-list entry is kept: the lists are otherwise unchanged", () => {
  assert.equal(OBJECTIONABLE_DISPLAY_NAME_TOKENS.length, 34);
  assert.equal(
    listDigest(OBJECTIONABLE_DISPLAY_NAME_TOKENS),
    "6a2b67f5fbf1af9b366737cfa6eec0f2aaa9e922cfc9e2a70aa6454a2b92fb34",
  );
  assert.equal(RESERVED_DISPLAY_NAME_TOKENS.length, 10);
  assert.equal(
    listDigest(RESERVED_DISPLAY_NAME_TOKENS),
    "54eacec5eed1e64b6cbf286f5faeb49c036b7eeca4494bb828036e117751b403",
  );
});
