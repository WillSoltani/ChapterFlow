/**
 * `GET /book/me/export` route seams (W1-BE-NOTEBOOK; Invariant 15, CL-047, CL-100,
 * CL-065).
 *
 * Red-team target Q: the export's "all your data" claim holds only if it carries
 * the notebook (highlights plus first-class notes, bookmarks and captures) and
 * the stored reflections. Each is read through `ExportSourceTracker`, so the
 * manifest lists `notebookEntries` and `reflections` with their counts, and a
 * rejecting read marks that source `complete: false` instead of passing an
 * empty list off as the whole truth. Reverting the sources removes them from the
 * body and the manifest; swallowing a read failure reports it complete.
 *
 * Every repo is stubbed; `http.ts` loads for real except the DynamoDB-backed
 * daily limit. Every `assert.ok` carries a message: a message-less failing
 * `assert.ok` hangs `tsx --test`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import type { NotebookEntry } from "@/app/app/api/book/_lib/types";
import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "user-1";
const TABLE = "book-table-test";

class StubAuthError extends Error {}

const requireUser = makeSpy(async () => ({ sub: USER, email: "user@test", authTime: 0 }));
const requireRecentAuth = makeSpy((_user: unknown, _minutes: number) => undefined);
const enforceDailyUserLimit = makeSpy(async (_params: Record<string, unknown>) => undefined);

const NOTE: NotebookEntry = {
  id: "note:6f1c2a4e-2b1d-4c0e-9d7a-1f2e3d4c5b6a",
  type: "note",
  bookId: "atomic-habits",
  bookTitle: "Atomic Habits",
  chapterNumber: null,
  chapterTitle: null,
  content: "A book-level note about cues.",
  tags: ["ai-answer"],
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
  mutable: true,
};
const HIGHLIGHT: NotebookEntry = {
  id: "highlight:a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  type: "highlight",
  bookId: "atomic-habits",
  bookTitle: "Atomic Habits",
  chapterNumber: 3,
  chapterTitle: "The Habit Loop",
  content: "The cue triggers the brain",
  tags: [],
  createdAt: "2026-09-30T12:00:00.000Z",
  snippet: "The cue triggers the brain",
  color: "yellow",
  mutable: true,
};
const CAPTURE: NotebookEntry = {
  id: "capture:3c2b1a09-8f7e-4d6c-8b5a-493827161504",
  type: "capture",
  bookId: null,
  bookTitle: null,
  chapterNumber: null,
  chapterTitle: null,
  content: "An unanchored shared quote.",
  tags: [],
  createdAt: "2026-10-02T12:00:00.000Z",
  updatedAt: "2026-10-02T12:00:00.000Z",
  kind: "text",
  capturedAt: "2026-10-02T11:58:00.000Z",
  mutable: true,
};
const REFLECTION = {
  userId: USER,
  bookId: "atomic-habits",
  chapterNumber: 3,
  exampleId: "ex-cue-2",
  text: "I stack the cue onto brushing my teeth.",
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-02T08:00:00.000Z",
};

let notebookError: Error | null = null;
let reflectionsError: Error | null = null;
let notebookEntries: NotebookEntry[] = [];
let reflectionItems: (typeof REFLECTION)[] = [];

const exportAllNotebookEntries = makeSpy(async (_table: string, _userId: string) => {
  if (notebookError) throw notebookError;
  return notebookEntries;
});
const exportAllReflectionItems = makeSpy(async (_table: string, _userId: string) => {
  if (reflectionsError) throw reflectionsError;
  return reflectionItems;
});

const envStub = {
  getBookTableName: async () => TABLE,
  getBookAnalyticsTableName: async () => null,
};
const httpStub: Record<string, unknown> = {};

const harness = installRouteHarness({
  "@/app/app/api/_lib/auth": { requireUser, requireRecentAuth, AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/http": httpStub,
  "@/app/app/api/book/_lib/admin-metrics": {
    getUserSnapshot: async () => null,
    getAllUserEvents: async () => [],
  },
  "@/app/app/api/book/_lib/repo": {
    getUserEntitlement: async () => null,
    getUserProfileItem: async () => null,
    getUserSettingsItem: async () => null,
  },
  "@/app/app/api/book/_lib/export-repo": {
    exportAllBadgeAwards: async () => [],
    exportAllBookStates: async () => [],
    exportAllChapterStates: async () => [],
    exportAllProgress: async () => [],
    exportAllReadingDays: async () => [],
    exportAllSavedBooks: async () => [],
  },
  "@/app/app/api/book/_lib/flow-points-repo": {
    getUserFlowPointsState: async () => ({ points: 0 }),
    listAllFlowPointsLedger: async () => [],
  },
  "@/app/app/api/book/_lib/notebook-entry-repo": { exportAllNotebookEntries },
  "@/app/app/api/book/_lib/reflection-repo": { exportAllReflectionItems },
});

let GET: (req: Request) => Promise<Response>;

before(async () => {
  // Loaded through a RELATIVE specifier so the alias stub above does not
  // intercept this one import and hand back the (still empty) stub object.
  const realHttp = await import("../../_lib/http");
  Object.assign(httpStub, realHttp, { enforceDailyUserLimit });
  ({ GET } = (await import("./route")) as unknown as { GET: typeof GET });
});

after(() => harness.restore());

beforeEach(() => {
  notebookError = null;
  reflectionsError = null;
  notebookEntries = [HIGHLIGHT, NOTE, CAPTURE];
  reflectionItems = [REFLECTION];
  for (const spy of [requireUser, requireRecentAuth, enforceDailyUserLimit, exportAllNotebookEntries, exportAllReflectionItems]) {
    spy.calls.length = 0;
  }
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

async function exportAs(format: "json" | "csv" | "markdown"): Promise<Response> {
  return GET(
    new Request(`https://app.chapterflow.ca/app/api/book/me/export?format=${format}`, {
      method: "GET",
      headers: { authorization: `Bearer ${FAKE_JWT}` },
    }),
  );
}

type Manifest = {
  complete: boolean;
  counts: Record<string, number>;
  partialSources: string[];
  sources: { name: string; count: number; complete: boolean; reason?: string }[];
};
type ExportBody = {
  notebookEntries?: Record<string, unknown>[];
  reflections?: Record<string, unknown>[];
  manifest: Manifest;
};

async function exportJson(): Promise<ExportBody> {
  const response = await exportAs("json");
  const text = await response.text();
  assert.equal(response.status, 200, `export status ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as ExportBody;
}

function source(manifest: Manifest, name: string) {
  const found = manifest.sources.find((s) => s.name === name);
  assert.ok(found, `the manifest must list the ${name} source (sources ${JSON.stringify(manifest.sources.map((s) => s.name))})`);
  return found;
}

// ── Target Q ──────────────────────────────────────────────────────────────────

test("export manifest lists notebookEntries and reflections sources with their counts; a rejecting notebook-entry read marks notebookEntries complete:false", async () => {
  const body = await exportJson();
  assert.equal(exportAllNotebookEntries.calls.length, 1, "the notebook source is read once");
  assert.deepEqual(exportAllNotebookEntries.calls[0], [TABLE, USER], "for this account");
  assert.deepEqual(exportAllReflectionItems.calls[0], [TABLE, USER], "reflections are read for this account");
  assert.deepEqual(source(body.manifest, "notebookEntries"), { name: "notebookEntries", count: 3, complete: true });
  assert.deepEqual(source(body.manifest, "reflections"), { name: "reflections", count: 1, complete: true });
  assert.equal(body.manifest.counts.notebookEntries, 3);
  assert.equal(body.manifest.counts.reflections, 1);
  assert.equal(body.manifest.complete, true, "every source read in full");
  assert.deepEqual(
    body.notebookEntries?.map((e) => e.id),
    [HIGHLIGHT.id, NOTE.id, CAPTURE.id],
    "highlights, first-class notes and captures are all exported",
  );
  assert.deepEqual(body.reflections, [
    {
      reflectionId: "atomic-habits:3:ex-cue-2",
      bookId: "atomic-habits",
      chapterNumber: 3,
      exampleId: "ex-cue-2",
      text: REFLECTION.text,
      createdAt: REFLECTION.createdAt,
      updatedAt: REFLECTION.updatedAt,
    },
  ]);

  notebookError = new Error("DynamoDB unavailable");
  const partial = await exportJson();
  assert.deepEqual(source(partial.manifest, "notebookEntries"), {
    name: "notebookEntries",
    count: 0,
    complete: false,
    reason: "read_failed",
  });
  assert.equal(partial.manifest.complete, false, "a failed notebook read makes the export incomplete");
  assert.ok(partial.manifest.partialSources.includes("notebookEntries"), "notebookEntries is listed as partial");
  assert.deepEqual(partial.notebookEntries, [], "no invented entries");
  assert.equal(source(partial.manifest, "reflections").complete, true, "the other sources are unaffected");
});

test("a rejecting reflections read marks reflections complete:false", async () => {
  reflectionsError = new Error("DynamoDB unavailable");
  const body = await exportJson();
  assert.deepEqual(source(body.manifest, "reflections"), {
    name: "reflections",
    count: 0,
    complete: false,
    reason: "read_failed",
  });
  assert.equal(body.manifest.complete, false);
  assert.ok(body.manifest.partialSources.includes("reflections"), "reflections is listed as partial");
});

test("an account with no notebook entries or reflections exports empty, complete sources", async () => {
  notebookEntries = [];
  reflectionItems = [];
  const body = await exportJson();
  assert.deepEqual(source(body.manifest, "notebookEntries"), { name: "notebookEntries", count: 0, complete: true });
  assert.deepEqual(source(body.manifest, "reflections"), { name: "reflections", count: 0, complete: true });
  assert.deepEqual(body.notebookEntries, []);
  assert.deepEqual(body.reflections, []);
});

test("the CSV and Markdown exports carry the notebook entries and reflections too", async () => {
  const csv = await (await exportAs("csv")).text();
  const markdown = await (await exportAs("markdown")).text();
  for (const [label, text] of [["csv", csv], ["markdown", markdown]] as const) {
    assert.ok(text.includes(NOTE.content), `${label} carries the book-level note`);
    assert.ok(text.includes(HIGHLIGHT.content), `${label} carries the highlight`);
    assert.ok(text.includes(CAPTURE.content), `${label} carries the capture`);
    assert.ok(text.includes(REFLECTION.text), `${label} carries the reflection`);
    assert.ok(!text.includes("Chapter null"), `${label} never prints "Chapter null"`);
  }
});
