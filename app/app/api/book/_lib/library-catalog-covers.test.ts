import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";
import { clearedCoverImage } from "./cleared-covers";

// The catalog sends a cover only for a title whose cover rights are on file.
// Everything else about the title is unchanged.

const item = (bookId: string) => ({
  bookId,
  title: `Title of ${bookId}`,
  author: "An Author",
  categories: ["Focus"],
  tags: [],
  status: "PUBLISHED",
  variantFamily: "EMH",
  latestVersion: 1,
  currentPublishedVersion: 1,
});
const books = ["deep-work", "only-in-the-stored-catalog"];

const harness = installRouteHarness({
  "./repo": {
    listPublishedCatalogItems: async () => books.map(item),
    getCatalogBook: async (_table: string, bookId: string) => item(bookId),
  },
  "./storage": {
    readJsonFromS3: async () => ({
      books: books.map((bookId) => ({ bookId, coverAssetKey: `book-content/covers/${bookId}.jpg`, icon: "X" })),
    }),
  },
  "./content-service": {
    getPublishedBookManifest: async () => ({ version: 1, manifest: { chapterCount: 0, chapters: [] } }),
  },
});

let catalog: typeof import("./library-catalog");
before(async () => {
  catalog = await import("./library-catalog");
});
after(() => harness.restore());

const from = { tableName: "t", contentBucket: "b", appBaseUrl: "https://app.chapterflow.ca" };

test("the list and the detail carry no cover for a title that is not cleared", async () => {
  const list = await catalog.listPublishedLibraryCatalog(from);
  assert.deepEqual(list.map((book) => book.id).sort(), books);
  assert.deepEqual(list.map((book) => book.icon), ["X", "X"], "the stored catalog entry was read");
  for (const book of list) assert.equal(book.coverImage, undefined, book.id);

  const detail = await catalog.getPublishedLibraryBookDetail({ ...from, bookId: "deep-work" });
  assert.equal(detail.coverImage, undefined);
  assert.equal("coverImage" in JSON.parse(JSON.stringify(detail)), false, "the field is left out of the answer");
});

test("a cleared title keeps its cover, and only that title", () => {
  const url = "https://app.chapterflow.ca/cover.jpg";
  assert.equal(clearedCoverImage("deep-work", url, ["deep-work"]), url);
  assert.equal(clearedCoverImage("deep", url, ["deep-work"]), undefined);
  assert.equal(clearedCoverImage("deep-work", undefined, ["deep-work"]), undefined);
});
