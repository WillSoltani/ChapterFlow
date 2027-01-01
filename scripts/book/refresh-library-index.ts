/**
 * Refresh the entries of just-registered books in the live presentation index
 * (book-content/library/catalog.json), which the book list reads for chapter
 * count, minutes, synopsis, icon and cover.
 *
 * Throws when the index cannot be read or written. The caller must report that:
 * a book without an entry is listed as "1 chapter" with a canned synopsis.
 */
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  mergeRegisteredBookIntoIndex,
  type LibraryCatalogIndex,
  type RegisteredBook,
} from "@/app/app/api/book/_lib/library-catalog-index-core";
import type { BookDifficulty } from "@/app/book/_lib/library-data";
// Imported, not read by path, so that moving the file fails the typecheck.
import catalogMetadata from "@/lib/books-catalog.metadata.json";

const INDEX_KEY = "book-content/library/catalog.json";
const MAX_ATTEMPTS = 5;

function isWriteConflict(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return status === 412 || status === 409;
}

export async function refreshLibraryIndex(
  s3: Pick<S3Client, "send">,
  bucket: string,
  registered: readonly RegisteredBook[],
): Promise<{ added: number; updated: number; total: number; withoutSynopsis: string[] }> {
  const covers = new Map<string, string>();
  for (const { bookId } of registered) {
    const key = `book-content/library/covers/${bookId}.webp`;
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      covers.set(bookId, key);
    } catch {
      /* no cover asset */
    }
  }

  // Another publish can write the index between our read and our write, so the
  // write is conditional on the version we read, and a conflict starts over.
  for (let attempt = 1; ; attempt += 1) {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: INDEX_KEY }));
    const index = JSON.parse((await object.Body?.transformToString()) ?? "") as LibraryCatalogIndex;
    if (!Array.isArray(index?.books)) throw new Error(`${INDEX_KEY} has no books array`);
    if (!object.ETag) throw new Error(`${INDEX_KEY} was read without an ETag`);

    const counts = { added: 0, updated: 0, unchanged: 0 };
    for (const book of registered) {
      const row = catalogMetadata.find((candidate) => candidate.id === book.bookId);
      counts[
        mergeRegisteredBookIntoIndex(index.books, book, {
          icon: row?.icon,
          difficulty: row?.difficulty as BookDifficulty | undefined,
          synopsis: row?.synopsis,
          coverAssetKey: covers.get(book.bookId),
        })
      ] += 1;
    }

    const ids = new Set(registered.map((book) => book.bookId));
    const result = {
      added: counts.added,
      updated: counts.updated,
      total: index.books.length,
      withoutSynopsis: index.books
        .filter((entry) => ids.has(entry.bookId) && !entry.synopsis?.trim())
        .map((entry) => entry.bookId),
    };
    if (counts.added + counts.updated === 0) return result;

    index.generatedAt = new Date().toISOString();
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: INDEX_KEY,
          Body: JSON.stringify(index, null, 2),
          ContentType: "application/json; charset=utf-8",
          CacheControl: "public, max-age=300",
          IfMatch: object.ETag,
        }),
      );
      return result;
    } catch (error: unknown) {
      if (!isWriteConflict(error) || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}
