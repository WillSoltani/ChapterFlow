import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ASK_QUESTIONS_PER_DAY, PRO_BENEFITS } from "./pro-benefits";

// A paywall may only promise what a Pro account gets today. Each line below is
// tied to the route that enforces it, so neither can change alone.
const source = (path: string) => readFileSync(join(process.cwd(), "app/app/api/book", path), "utf8");

test("three short benefits: books, narration, questions", () => {
  assert.deepEqual([...PRO_BENEFITS], [
    "Read every book, with no free-book limit",
    "Listen to narrated chapters",
    `Ask up to ${ASK_QUESTIONS_PER_DAY.pro} questions a day instead of ${ASK_QUESTIONS_PER_DAY.free}`,
  ]);
  assert.ok(ASK_QUESTIONS_PER_DAY.pro > ASK_QUESTIONS_PER_DAY.free);
  for (const line of PRO_BENEFITS) {
    assert.ok(line.length <= 60, `too long: ${line}`);
    assert.doesNotMatch(line, /soon|future|as they ship|advanced|will /i, `promises something later: ${line}`);
  }
});

test("each benefit is enforced by the server", () => {
  const start = source("_lib/ensure-book-started.ts");
  assert.match(start, /reserveBookEntitlement\(/);
  assert.match(start, /"paywall_book_limit"/);
  assert.match(source("books/[bookId]/chapters/[chapterNumber]/audio/route.ts"), /plan !== "PRO"[\s\S]{0,60}"pro_required"/);
  assert.match(
    source("books/[bookId]/ask/route.ts"),
    /const limit = isPro \? ASK_QUESTIONS_PER_DAY\.pro : ASK_QUESTIONS_PER_DAY\.free;/,
  );
});

test("both paywall answers send this list and no other", () => {
  for (const path of ["_lib/ensure-book-started.ts", "me/entitlements/route.ts"]) {
    const lists = source(path).match(/benefits:[^\n]*/g) ?? [];
    assert.deepEqual(lists, ["benefits: PRO_BENEFITS,"], path);
  }
});
