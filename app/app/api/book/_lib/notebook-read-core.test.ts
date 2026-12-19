import { test } from "node:test";
import assert from "node:assert/strict";

import { loadNotebookReads } from "./notebook-read-core";

/**
 * WS4-009: the Notebook GET handler issued its three reads (chapter states,
 * commitments, highlights) as three sequential `await`s — each one paying
 * the full round-trip latency of the last before the next even starts. This
 * proves the fan-out dispatches all three thunks BEFORE any of them
 * resolves, so they run concurrently regardless of the order the caller
 * later awaits their results in.
 */
test("loadNotebookReads dispatches all three reads before any resolves", async () => {
  const invokedBeforeAnyResolved: string[] = [];
  const resolvedOrder: string[] = [];

  function deferred<T>(label: string, value: T) {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => {
      resolve = r;
    });
    const thunk = () => {
      invokedBeforeAnyResolved.push(label);
      return gate.then(() => {
        resolvedOrder.push(label);
        return value;
      });
    };
    return { thunk, resolve };
  }

  const chapterStates = deferred("chapterStates", [{ a: 1 }]);
  const commitments = deferred("commitments", [{ b: 2 }]);
  const highlights = deferred("highlights", [{ c: 3 }]);
  const notebookEntries = deferred("notebookEntries", [{ d: 4 }]);

  const promise = loadNotebookReads({
    chapterStates: chapterStates.thunk,
    commitments: commitments.thunk,
    highlights: highlights.thunk,
    notebookEntries: notebookEntries.thunk,
  });

  // All three thunks must have been invoked synchronously, before ANY of
  // them has resolved — proving they run concurrently, not serially.
  assert.deepEqual(
    invokedBeforeAnyResolved.sort(),
    ["chapterStates", "commitments", "highlights", "notebookEntries"],
    "all three reads must be dispatched before any resolves",
  );
  assert.deepEqual(resolvedOrder, [], "nothing should have resolved yet");

  // Resolve out of declared order to prove there is no serial dependency.
  commitments.resolve();
  highlights.resolve();
  chapterStates.resolve();
  notebookEntries.resolve();

  const result = await promise;
  assert.deepEqual(result.chapterStates, [{ a: 1 }]);
  assert.deepEqual(result.commitments, [{ b: 2 }]);
  assert.deepEqual(result.highlights, [{ c: 3 }]);
  assert.deepEqual(result.notebookEntries, [{ d: 4 }]);
});

/**
 * W1-BE-NOTEBOOK (Invariant 10): the first-class notebook-entry read is the
 * fourth source of the SAME fail-together fan-out. If it fails, the whole read
 * fails: a list missing every note, bookmark and capture must never be served
 * as if it were complete (unknown is not empty).
 */
test("loadNotebookReads rejects when the first-class notebook-entry read fails, even if the other three succeed", async () => {
  const failure = new Error("notebook entry query failed");
  await assert.rejects(
    loadNotebookReads({
      chapterStates: async () => [{ a: 1 }],
      commitments: async () => [{ b: 2 }],
      highlights: async () => [{ c: 3 }],
      notebookEntries: async () => {
        throw failure;
      },
    }),
    (err: unknown) => err === failure,
  );
});

test("loadNotebookReads dispatches the notebook-entry read before any other read resolves", async () => {
  const dispatched: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const promise = loadNotebookReads({
    chapterStates: () => (dispatched.push("chapterStates"), gate.then(() => [])),
    commitments: () => (dispatched.push("commitments"), gate.then(() => [])),
    highlights: () => (dispatched.push("highlights"), gate.then(() => [])),
    notebookEntries: () => (dispatched.push("notebookEntries"), gate.then(() => ["n"])),
  });
  assert.ok(dispatched.includes("notebookEntries"), "the fourth read is dispatched synchronously");
  release();
  assert.deepEqual((await promise).notebookEntries, ["n"]);
});
