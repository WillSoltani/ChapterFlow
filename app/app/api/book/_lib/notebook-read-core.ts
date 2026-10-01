/**
 * WS4-009: pure fan-out core for the Notebook GET handler's reads (chapter
 * states, commitments, highlights and, since W1-BE-NOTEBOOK, first-class
 * notebook entries: notes, bookmarks and captures). No `server-only` import —
 * the repo calls are injected as thunks so this stays testable without a
 * DynamoDB client, and the route wires the real repo fns at the call site.
 *
 * Invoking every thunk synchronously (before awaiting any of them) then
 * `Promise.all`-ing the results dispatches the DynamoDB reads concurrently
 * instead of paying each one's full round-trip serially.
 *
 * All four sources fail together (Invariant 10): if any read rejects, the whole
 * load rejects and the request answers 5xx. A list missing one source is never
 * returned as if it were complete, because unknown is not the same as empty.
 */
export interface NotebookReads<
  TChapterStates,
  TCommitments,
  THighlights,
  TNotebookEntries,
> {
  chapterStates: () => Promise<TChapterStates>;
  commitments: () => Promise<TCommitments>;
  highlights: () => Promise<THighlights>;
  notebookEntries: () => Promise<TNotebookEntries>;
}

export interface NotebookReadResult<
  TChapterStates,
  TCommitments,
  THighlights,
  TNotebookEntries,
> {
  chapterStates: TChapterStates;
  commitments: TCommitments;
  highlights: THighlights;
  notebookEntries: TNotebookEntries;
}

export async function loadNotebookReads<
  TChapterStates,
  TCommitments,
  THighlights,
  TNotebookEntries,
>(
  reads: NotebookReads<TChapterStates, TCommitments, THighlights, TNotebookEntries>,
): Promise<NotebookReadResult<TChapterStates, TCommitments, THighlights, TNotebookEntries>> {
  const chapterStatesPromise = reads.chapterStates();
  const commitmentsPromise = reads.commitments();
  const highlightsPromise = reads.highlights();
  const notebookEntriesPromise = reads.notebookEntries();

  const [chapterStates, commitments, highlights, notebookEntries] = await Promise.all([
    chapterStatesPromise,
    commitmentsPromise,
    highlightsPromise,
    notebookEntriesPromise,
  ]);

  return { chapterStates, commitments, highlights, notebookEntries };
}
