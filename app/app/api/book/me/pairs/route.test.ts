/**
 * W2-BE-WEB-LEGAL stage 4 — GET /book/me/pairs route seam (V1-02, V1-03).
 *
 * The route and the REAL pair-repo run against an in-memory DynamoDB (pair and
 * streak rows) and stubbed readers for settings, profile, progress and catalog.
 * This pins the wiring: getActivePairWithPartner must read the PARTNER's
 * `settings.privacy.publicProfile` toggles, never read a hidden value, and send
 * null (never 0) for a hidden or failed value, with the visibility flags of the
 * orchestrator's shared V1-02/V1-05 contract.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
// keys.ts is pure: imported REAL so the fake table uses pair-repo's own keys.
import { bookUserPk, pairActiveSk, streakSk } from "@/app/app/api/book/_lib/keys";

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = Module._load;

const VIEWER = "user-1";
const PARTNER = "partner-9";

type Calls = { settings: string[]; progress: string[]; catalog: number; streakGets: number };
const calls: Calls = { settings: [], progress: [], catalog: 0, streakGets: 0 };

let partnerSettings: Record<string, unknown> | null = null;
let settingsFails = false;
let streakFails = false;
let progressFails = false;

const table = new Map<string, Record<string, unknown>>();

const fakeDdb = {
  async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
    const name = command.constructor.name;
    if (name !== "GetCommand") throw new Error(`pairs GET must only read; got ${name}`);
    const key = command.input.Key as { PK: string; SK: string };
    if (key.SK === streakSk()) {
      calls.streakGets += 1;
      if (streakFails) throw new Error("streak read failed");
    }
    return { Item: table.get(`${key.PK}|${key.SK}`) };
  },
};

const repoStub = {
  getUserSettingsItem: async (_table: string, userId: string) => {
    calls.settings.push(userId);
    if (settingsFails) throw new Error("settings read failed");
    return partnerSettings === null
      ? null
      : { userId, settings: partnerSettings, createdAt: "", updatedAt: "" };
  },
  getUserProfileItem: async (_table: string, userId: string) => ({
    userId,
    profile: { displayName: "  Sam  " },
    createdAt: "",
    updatedAt: "",
  }),
  listAllUserProgress: async (_table: string, userId: string) => {
    calls.progress.push(userId);
    if (progressFails) throw new Error("progress read failed");
    return [
      { bookId: "b1", completedChapters: [1, 2], currentChapterNumber: 3 },
      { bookId: "b2", completedChapters: [1, 2, 3], currentChapterNumber: 4 },
    ];
  },
};

Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "server-only") return {};
  if (request === "@/app/app/api/book/_lib/account-guard") {
    return { requireActiveBookUser: async () => ({ sub: VIEWER, email: "user@test" }) };
  }
  if (request === "@/app/app/api/book/_lib/env" || request === "./env") {
    return {
      getBookTableName: async () => "book-table-test",
      getBookContentBucket: async () => "content-bucket-test",
      getAppBaseUrl: async () => "https://app.chapterflow.ca",
    };
  }
  if (request === "@/app/app/api/_lib/aws") return { ddbDoc: fakeDdb };
  if (request === "./repo" || request === "@/app/app/api/book/_lib/repo") return repoStub;
  if (request === "./library-catalog") {
    return {
      listPublishedLibraryCatalog: async () => {
        calls.catalog += 1;
        return [
          { id: "b1", chapterCount: 10 },
          { id: "b2", chapterCount: 3 },
        ];
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let GET: typeof import("./route").GET;

before(async () => {
  ({ GET } = await import("./route"));
});

after(() => {
  Module._load = originalLoad;
});

beforeEach(() => {
  calls.settings = [];
  calls.progress = [];
  calls.catalog = 0;
  calls.streakGets = 0;
  partnerSettings = null;
  settingsFails = false;
  streakFails = false;
  progressFails = false;
  table.clear();
  table.set(`${bookUserPk(VIEWER)}|${pairActiveSk()}`, {
    PK: bookUserPk(VIEWER),
    SK: pairActiveSk(),
    userId: VIEWER,
    partnerId: PARTNER,
    pairedAt: "2026-09-01T00:00:00.000Z",
    status: "active",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  });
  table.set(`${bookUserPk(PARTNER)}|${streakSk()}`, {
    PK: bookUserPk(PARTNER),
    SK: streakSk(),
    currentStreak: 12,
    lastActiveDate: "2026-09-30",
  });
});

async function getPartner(): Promise<Record<string, unknown>> {
  const res = await GET(new Request("https://app.chapterflow.ca/app/api/book/me/pairs"));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { pair: { partnerId: string } | null; partner: Record<string, unknown> };
  assert.equal(body.pair?.partnerId, PARTNER, "the bare pair is still returned");
  return body.partner;
}

test("toggles on: the partner's figures are returned with visibility flags true", async () => {
  partnerSettings = { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } };
  const partner = await getPartner();
  assert.deepEqual(partner, {
    displayName: "Sam",
    currentStreak: 12,
    booksInProgress: 1,
    lastActiveDate: "2026-09-30",
    visibility: { showStreak: true, showBooksFinished: true },
  });
  assert.deepEqual(calls.settings, [PARTNER], "the PARTNER's settings decide, not the viewer's");
});

test("toggles off: hidden figures are null with flags false and are never read", async () => {
  partnerSettings = { privacy: { publicProfile: { showStreak: false, showBooksFinished: false } } };
  const partner = await getPartner();
  assert.deepEqual(partner, {
    displayName: "Sam",
    currentStreak: null,
    booksInProgress: null,
    lastActiveDate: null,
    visibility: { showStreak: false, showBooksFinished: false },
  });
  assert.equal(calls.streakGets, 0, "no streak read for a hidden streak");
  assert.deepEqual(calls.progress, [], "no progress read for hidden books");
  assert.equal(calls.catalog, 0);
});

test("default (partner never set the toggles): everything hidden", async () => {
  partnerSettings = null;
  const partner = await getPartner();
  assert.equal(partner.currentStreak, null);
  assert.equal(partner.booksInProgress, null);
  assert.equal(partner.lastActiveDate, null);
  assert.deepEqual(partner.visibility, { showStreak: false, showBooksFinished: false });
  assert.equal(calls.streakGets, 0);
  assert.deepEqual(calls.progress, []);
});

test("failed streak and progress reads are null with flags true, never 0", async () => {
  partnerSettings = { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } };
  streakFails = true;
  progressFails = true;
  const partner = await getPartner();
  assert.equal(partner.currentStreak, null);
  assert.equal(partner.lastActiveDate, null);
  assert.equal(partner.booksInProgress, null);
  assert.deepEqual(partner.visibility, { showStreak: true, showBooksFinished: true });
});

test("a failed settings read is unknown (flags true, values null) and reads nothing private", async () => {
  settingsFails = true;
  const partner = await getPartner();
  assert.equal(partner.currentStreak, null);
  assert.equal(partner.booksInProgress, null);
  assert.equal(partner.lastActiveDate, null);
  assert.deepEqual(partner.visibility, { showStreak: true, showBooksFinished: true });
  assert.equal(calls.streakGets, 0);
  assert.deepEqual(calls.progress, []);
});

test("no active pair: pair and partner are null and no partner data is read", async () => {
  table.clear();
  const res = await GET(new Request("https://app.chapterflow.ca/app/api/book/me/pairs"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { pair: null, partner: null });
  assert.deepEqual(calls.settings, []);
});
