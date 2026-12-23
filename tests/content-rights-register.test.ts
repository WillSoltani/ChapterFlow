// Content-rights register (W2-BE-WEB-LEGAL, NL-app-store-submission-13, OD-22).
//
// docs/legal/CONTENT-RIGHTS.md must hold exactly one row per title in the repo
// catalog sources it names (lib/books-catalog.metadata.json ids and
// book-packages/*.v21.json ids), each with a legal-basis status from a closed
// set (default UNRESOLVED), an evidence reference and a cover source that tells
// the truth about the repo's cover files. The register claims nothing about a
// title's rights beyond its status.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getBookCoverCandidates } from "../lib/book-covers";
import { installRouteHarness } from "./_lib/route-harness";

// library-catalog.ts is server-only; only its list of cleared covers is read here.
const harness = installRouteHarness({ "./repo": {}, "./storage": {}, "./content-service": {} });
let CLEARED_COVER_BOOK_IDS: readonly string[];
before(async () => {
  ({ CLEARED_COVER_BOOK_IDS } = await import("../app/app/api/book/_lib/library-catalog"));
});
after(() => harness.restore());

const ROOT = process.cwd();
const REGISTER = join(ROOT, "docs/legal/CONTENT-RIGHTS.md");

/** The closed status set. UNRESOLVED is the default until the owner supplies evidence. */
const STATUSES = ["UNRESOLVED", "LICENSED", "LEGAL_REVIEW_CLEARED", "PUBLIC_DOMAIN", "WITHDRAWN"] as const;
const NO_EVIDENCE = "none";
/** The statuses that say the rights to a title are on file. */
const CLEARED_STATUSES = ["LICENSED", "LEGAL_REVIEW_CLEARED", "PUBLIC_DOMAIN"];

function catalogIds(): { metadata: Set<string>; packages: Set<string>; union: string[] } {
  const metadataList = JSON.parse(readFileSync(join(ROOT, "lib/books-catalog.metadata.json"), "utf8")) as Array<{ id: string }>;
  const metadata = new Set(metadataList.map((book) => book.id));
  assert.equal(metadata.size, metadataList.length, "catalog metadata ids must be unique");
  const packages = new Set(
    readdirSync(join(ROOT, "book-packages"))
      .filter((file) => file.endsWith(".v21.json"))
      .map((file) => file.slice(0, -".v21.json".length)),
  );
  return { metadata, packages, union: [...new Set([...metadata, ...packages])].sort() };
}

type Row = Record<string, string>;

function registerRows(): { header: string; rows: Row[] } {
  assert.ok(existsSync(REGISTER), "docs/legal/CONTENT-RIGHTS.md must exist");
  const doc = readFileSync(REGISTER, "utf8");
  const lines = doc.split("\n");
  const tableStart = lines.findIndex((line) => /^\|\s*book id\s*\|/i.test(line.trim()));
  assert.ok(tableStart >= 0, "register must have a table whose first column is `book id`");
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
  const names = cells(lines[tableStart] ?? "").map((h) => h.toLowerCase());
  assert.deepEqual(names, ["book id", "title", "legal-basis status", "evidence reference", "cover source"]);
  const rows: Row[] = [];
  for (const line of lines.slice(tableStart + 2)) {
    if (!line.trim().startsWith("|")) break;
    const values = cells(line);
    assert.equal(values.length, names.length, `row has ${values.length} cells: ${line}`);
    rows.push(Object.fromEntries(names.map((n, i) => [n, values[i] ?? ""])));
  }
  return { header: lines.slice(0, tableStart).join("\n"), rows };
}

const unticked = (cell: string) => /^`([^`]+)`$/.exec(cell)?.[1] ?? cell;

test("content-rights register lists exactly the repo catalog titles with a recognised status", () => {
  const { union } = catalogIds();
  const { rows } = registerRows();
  const ids = rows.map((row) => unticked(row["book id"] ?? ""));
  assert.equal(new Set(ids).size, ids.length, "one row per title (no duplicates)");
  assert.deepEqual([...ids].sort(), union, "the row set must equal the union of the catalog sources");
  for (const row of rows) {
    const id = unticked(row["book id"] ?? "");
    const status = unticked(row["legal-basis status"] ?? "");
    assert.ok((STATUSES as readonly string[]).includes(status), `${id}: unknown status ${JSON.stringify(status)}`);
    const evidence = row["evidence reference"] ?? "";
    assert.ok(evidence.length > 0, `${id}: evidence reference cell must not be blank`);
    // A status other than UNRESOLVED is a rights claim and needs evidence on file.
    if (status !== "UNRESOLVED") {
      assert.notEqual(evidence, NO_EVIDENCE, `${id}: ${status} needs an evidence reference`);
    }
  }
});

test("content-rights register header names both sources, the closed status set, and the offline S3 limit", () => {
  const { header } = registerRows();
  assert.match(header, /lib\/books-catalog\.metadata\.json/);
  assert.match(header, /book-packages\/\*\.v21\.json/);
  assert.match(header, /S3/);
  assert.match(header, /not enumerable offline/i);
  for (const status of STATUSES) assert.match(header, new RegExp("`" + status + "`"), `header must define ${status}`);
  assert.match(header, /default[^\n]*`UNRESOLVED`|`UNRESOLVED`[^\n]*default/i, "header must name UNRESOLVED as the default");
});

test("content-rights register cover sources match the repo's cover files", () => {
  // The cover-source cell names exactly the repo files the UI's cover chain
  // (lib/book-covers.ts getBookCoverCandidates) finds for the title, or says
  // there is none. It records which file ships, not where it came from.
  const { rows } = registerRows();
  for (const row of rows) {
    const id = unticked(row["book id"] ?? "");
    const cell = row["cover source"] ?? "";
    const existing = getBookCoverCandidates(id)
      .filter((candidate) => existsSync(join(ROOT, "public", candidate)))
      .map((candidate) => `public${candidate}`);
    if (existing.length > 0) {
      const named = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      assert.deepEqual(named, existing, `${id}: cover source must name exactly the repo cover files`);
    } else {
      assert.match(cell, /^no repo cover file/, `${id}: no cover file exists, so the cell must say so, got ${JSON.stringify(cell)}`);
    }
  }
});

/** Why `id` may not be on the cleared-cover list, or null when it may. */
function coverProblem(id: string, rows: Row[]): string | null {
  const row = rows.find((candidate) => unticked(candidate["book id"] ?? "") === id);
  if (!row) return `${id}: no row in the register`;
  const status = unticked(row["legal-basis status"] ?? "");
  if (!CLEARED_STATUSES.includes(status)) return `${id}: status is ${status}`;
  const evidence = row["evidence reference"] ?? "";
  return !evidence || evidence === NO_EVIDENCE ? `${id}: no evidence named` : null;
}

test("the API sends a cover only for a title the register clears, with evidence", () => {
  const { rows } = registerRows();
  assert.equal(new Set(CLEARED_COVER_BOOK_IDS).size, CLEARED_COVER_BOOK_IDS.length, "no id twice");
  assert.deepEqual(CLEARED_COVER_BOOK_IDS.map((id) => coverProblem(id, rows)).filter(Boolean), []);

  // The rule itself, on made-up rows, so it is checked while the list is empty.
  const row = (status: string, evidence: string): Row[] => [
    { "book id": "`a-book`", "legal-basis status": `\`${status}\``, "evidence reference": evidence },
  ];
  assert.equal(coverProblem("a-book", row("LICENSED", "licence-1")), null);
  assert.match(coverProblem("a-book", row("LICENSED", "none")) ?? "", /no evidence/);
  assert.match(coverProblem("a-book", row("UNRESOLVED", "note-1")) ?? "", /UNRESOLVED/);
  assert.match(coverProblem("a-book", row("WITHDRAWN", "note-1")) ?? "", /WITHDRAWN/);
  assert.match(coverProblem("other", row("LICENSED", "licence-1")) ?? "", /no row/);
});
