/**
 * Route provenance of the native-contract success fixtures W8-CONTRACT-REPIN
 * registered or un-blocked (its invariant 6): terms.get, terms.post,
 * own-profile.patch, shop-purchase.post, notebook.patch and notebook.delete.
 *
 * Each test sends the REGISTERED request fixture (path, query items and body)
 * to the real route handler through tests/_lib/route-harness.ts and deep-equals
 * the body the route answers with the REGISTERED success fixture, so a fixture
 * can neither be written by hand nor drift from its route unnoticed.
 *
 * Only data access is replaced: an in-memory DynamoDB document client under the
 * REAL user-profile repository (profile items only), and in-memory stand-ins for
 * the Insight Points, tier and notebook-entry repositories. The guard returns a
 * synthetic user with no email (bundle data stays redacted), the clock is the
 * fixture instant, and analytics, risk and device-cookie side effects are
 * stubbed because they never reach the response body. The route code, the pure
 * cores it calls (terms-consent-core, identity, display-name-core,
 * notebook-entries-core, the personalization catalog) and the response
 * envelopes are the production modules.
 */
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";
import {
  applyNoteUpdate,
  buildNotebookEntryItem,
  parseNoteCreateInput,
  type ParsedNoteUpdate,
} from "../_lib/notebook-entries-core";
import { bookUserPk, profileSk } from "../_lib/keys";
import { nativeContractOperationDefinitions } from "./native-contract-registry";
import type { NativeContractOperationDefinition } from "./native-contract-types";

const USER = "user-synthetic";
const TABLE = "book-table-fixtures";
const ORIGIN = "https://app.chapterflow.ca/app/api";
/** The registry's BUILDER_FIXTURE_NOW: the instant every fixture write happens at. */
const FIXTURE_NOW = "2026-10-01T12:00:00.000Z";

class StubAuthError extends Error {}

// ─── Registered fixtures ───────────────────────────────────────────────────

function operation(id: string): NativeContractOperationDefinition {
  const found = nativeContractOperationDefinitions.find((candidate) => candidate.id === id);
  assert.ok(found, `${id} is registered`);
  return found;
}

function registeredSuccess(id: string): { status: number; body: unknown } {
  const fixtures = operation(id).fixtures;
  assert.ok(fixtures, `${id} carries fixtures`);
  assert.ok(fixtures.success.payload.kind === "json", `${id} has a JSON success fixture`);
  return { status: fixtures.success.status, body: fixtures.success.payload.value };
}

/** The registered request fixture turned into the Request the native client sends. */
function registeredRequest(id: string): Request {
  const definition = operation(id);
  const fixture = definition.nativeRequestFixtures[0];
  assert.ok(fixture, `${id} has a request fixture`);
  let route = definition.routeTemplate;
  for (const [name, value] of Object.entries(fixture.pathParameters)) {
    route = route.replace(`{${name}}`, encodeURIComponent(String(value)));
  }
  const url = new URL(`${ORIGIN}${route}`);
  for (const item of fixture.queryItems) url.searchParams.append(item.name, String(item.value));
  const headers: Record<string, string> = { authorization: "Bearer synthetic" };
  let body: string | undefined;
  if (fixture.body.kind === "json") {
    headers["content-type"] = "application/json";
    body = JSON.stringify(fixture.body.value);
  }
  return new Request(url, { method: definition.method, headers, ...(body ? { body } : {}) });
}

function jsonRequestBody(id: string): Record<string, unknown> {
  const body = operation(id).nativeRequestFixtures[0]?.body;
  assert.ok(body?.kind === "json", `${id} has a JSON request body`);
  return body.value as Record<string, unknown>;
}

// ─── In-memory DynamoDB (user-profile items only) ──────────────────────────

type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };
const table = new Map<string, Record<string, unknown>>();

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function keyOf(key: { PK?: unknown; SK?: unknown }): string {
  return `${String(key.PK)}|${String(key.SK)}`;
}

const fakeDdb = {
  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    if (name === "GetCommand") {
      return { Item: clone(table.get(keyOf(input.Key as { PK: string; SK: string }))) };
    }
    if (name === "PutCommand") {
      const item = input.Item as Record<string, unknown>;
      const key = keyOf(item);
      if (input.ConditionExpression === "attribute_not_exists(PK)" && table.has(key)) {
        const error = new Error("The conditional request failed");
        error.name = "ConditionalCheckFailedException";
        throw error;
      }
      if (input.ConditionExpression && input.ConditionExpression !== "attribute_not_exists(PK)") {
        throw new Error(`fake DynamoDB: unexpected condition ${String(input.ConditionExpression)}`);
      }
      table.set(key, clone(item));
      return {};
    }
    throw new Error(`fake DynamoDB: unexpected command ${name}`);
  },
};

function seedProfile(profile: Record<string, unknown>): void {
  table.set(keyOf({ PK: bookUserPk(USER), SK: profileSk() }), {
    PK: bookUserPk(USER),
    SK: profileSk(),
    entity: "BOOK_USER_PROFILE",
    userId: USER,
    profile: clone(profile),
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
  });
}

// ─── Repository stand-ins ──────────────────────────────────────────────────

function unexpected(name: string) {
  return async () => {
    throw new Error(`${name} must not be reached by this fixture`);
  };
}

/** Insight Points left after the purchase (the balance the route reads back). */
const POINTS_AFTER_PURCHASE = 100;
const purchasePersonalizationItem = makeSpy(async (_table: string, _params: Record<string, unknown>) => {});
const hasInventoryItem = makeSpy(async () => false);

// The note notebook.patch and notebook.delete address is the notebook.post
// fixture's note, stored at FIXTURE_NOW. updateNotebookNote mirrors
// notebook-entry-repo.ts :246-271: read the note, applyNoteUpdate with nowIso(),
// return what it stored.
let storedNote: ReturnType<typeof buildNotebookEntryItem> | null = null;
const updateNotebookNote = makeSpy(
  async (_table: string, userId: string, entryId: string, patch: ParsedNoteUpdate) => {
    assert.equal(userId, USER);
    assert.ok(storedNote && storedNote.entryId === entryId, "the addressed note exists");
    storedNote = applyNoteUpdate(storedNote, patch, new Date().toISOString());
    return storedNote;
  },
);
const deleteNotebookEntry = makeSpy(
  async (_table: string, userId: string, entryType: string, entryId: string) => {
    assert.equal(userId, USER);
    assert.equal(entryType, "note");
    assert.ok(storedNote && storedNote.entryId === entryId, "the addressed note exists");
    storedNote = null;
  },
);

const requireActiveBookUser = makeSpy(async () => ({ sub: USER }));
const envStub = {
  getBookTableName: async () => TABLE,
  getBookAnalyticsTableName: async () => null,
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDdb },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/analytics-repo": {
    analyticsSetUserLocale: async () => undefined,
    analyticsTrackFlowPointsTransaction: async () => undefined,
    analyticsTrackOnboarding: async () => undefined,
    analyticsTrackReferral: async () => undefined,
  },
  "@/app/app/api/book/_lib/abuse": {
    applyDeviceIdCookie: (response: unknown) => response,
    getOrCreateDeviceId: () => ({ deviceId: "device-synthetic", issued: false }),
    recordRiskSignals: async () => null,
  },
  "@/app/auth/_lib/auth-cookie": { getAuthCookieBase: () => ({ path: "/" }) },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints: unexpected("awardFlowPoints"),
    createReferralClaimFromCode: unexpected("createReferralClaimFromCode"),
    getUserFlowPointsState: async () => ({ points: POINTS_AFTER_PURCHASE }),
    hasInventoryItem,
    purchaseGiftAFriend: unexpected("purchaseGiftAFriend"),
    purchasePersonalizationItem,
  },
  "@/app/app/api/book/_lib/tier-repo": { getCurrentTierName: unexpected("getCurrentTierName") },
  "@/app/app/api/book/_lib/notebook-entry-repo": {
    createNotebookEntryStore: unexpected("createNotebookEntryStore"),
    listNotebookEntryItems: unexpected("listNotebookEntryItems"),
    updateNotebookNote,
    deleteNotebookEntry,
  },
});

type Handler = (req: Request) => Promise<Response>;
let termsRoute: { GET: Handler; POST: Handler };
let profileRoute: { PATCH: Handler };
let shopRoute: { POST: Handler };
let notebookRoute: { PATCH: Handler; DELETE: Handler };

before(async () => {
  termsRoute = await import("../me/terms/route");
  profileRoute = await import("../me/profile/route");
  shopRoute = await import("../me/shop/route");
  notebookRoute = await import("../me/notebook/route");
});

beforeEach(() => {
  table.clear();
  storedNote = buildNotebookEntryItem(USER, parseNoteCreateInput(jsonRequestBody("notebook.post")), {
    entryId: "6f1c2a4e-2b1d-4c0e-9d7a-1f2e3d4c5b6a",
    now: FIXTURE_NOW,
  });
  requireActiveBookUser.calls.length = 0;
  purchasePersonalizationItem.calls.length = 0;
  hasInventoryItem.calls.length = 0;
  updateNotebookNote.calls.length = 0;
  deleteNotebookEntry.calls.length = 0;
  mock.timers.enable({ apis: ["Date"], now: Date.parse(FIXTURE_NOW) });
});

afterEach(() => {
  mock.timers.reset();
});

after(() => {
  harness.restore();
});

async function assertRouteProducesFixture(id: string, handler: Handler): Promise<Response> {
  const response = await handler(registeredRequest(id));
  const expected = registeredSuccess(id);
  assert.equal(response.status, expected.status, `${id} status`);
  assert.deepEqual(await response.clone().json(), expected.body, `${id} body`);
  assert.equal(requireActiveBookUser.calls.length, 1, `${id} runs the active-user guard`);
  return response;
}

// ─── terms.get / terms.post (me/terms/route.ts GET :27-36, POST :46-65) ────

test("terms.get: GET /book/me/terms answers the registered fixture for a reader who accepted only the Terms", async () => {
  seedProfile({
    displayName: "Synthetic Reader",
    termsAcceptedAt: "2026-10-01T09:00:00.000Z",
    termsVersion: (registeredSuccess("terms.get").body as { currentTermsVersion: string })
      .currentTermsVersion,
  });
  const response = await assertRouteProducesFixture("terms.get", termsRoute.GET);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("terms.post: POST /book/me/terms with the registered body answers the registered fixture", async () => {
  const response = await assertRouteProducesFixture("terms.post", termsRoute.POST);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const stored = table.get(keyOf({ PK: bookUserPk(USER), SK: profileSk() }));
  assert.deepEqual(stored?.profile, {
    termsAcceptedAt: FIXTURE_NOW,
    termsVersion: jsonRequestBody("terms.post").version,
    conductAcceptedAt: FIXTURE_NOW,
    conductVersion: jsonRequestBody("terms.post").version,
  });
});

// ─── own-profile.patch (me/profile/route.ts PATCH :311-518) ───────────────

test("own-profile.patch: PATCH /book/me/profile with the native display-name body answers the registered fixture", async () => {
  await assertRouteProducesFixture("own-profile.patch", profileRoute.PATCH);
  const stored = table.get(keyOf({ PK: bookUserPk(USER), SK: profileSk() }));
  assert.deepEqual(stored?.profile, { displayName: "Synthetic Reader" });
});

// ─── shop-purchase.post (me/shop/route.ts POST :97-221) ────────────────────

test("shop-purchase.post: POST /book/me/shop with the registered item answers the registered fixture", async () => {
  await assertRouteProducesFixture("shop-purchase.post", shopRoute.POST);
  assert.equal(purchasePersonalizationItem.calls.length, 1, "the purchase is written once");
  const [, params] = purchasePersonalizationItem.calls[0]!;
  assert.equal(params.itemId, jsonRequestBody("shop-purchase.post").itemId);
  assert.equal(params.now, FIXTURE_NOW);
});

// ─── notebook.patch / notebook.delete (me/notebook/route.ts :318-387) ──────

test("notebook.patch: PATCH /book/me/notebook with the registered note body answers the registered fixture", async () => {
  mock.timers.setTime(Date.parse("2026-10-01T12:05:00.000Z"));
  await assertRouteProducesFixture("notebook.patch", notebookRoute.PATCH);
  assert.equal(updateNotebookNote.calls.length, 1, "the note repo is updated once");
});

test("notebook.delete: DELETE /book/me/notebook?id= with the registered query answers the registered fixture", async () => {
  await assertRouteProducesFixture("notebook.delete", notebookRoute.DELETE);
  assert.equal(deleteNotebookEntry.calls.length, 1, "the note row is deleted once");
  assert.equal(storedNote, null);
});
