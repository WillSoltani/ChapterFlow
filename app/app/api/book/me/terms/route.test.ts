/**
 * Route seams for `GET|POST /book/me/terms` (W1-BE-PROFILE-PREFS stage 4,
 * CR1-thin-feature-correctness-11; OD-20).
 *
 * Red-team target N (brief `W1-BE-PROFILE-PREFS.md`):
 *   POST terms records only the named documents
 *   a stale version returns 409 terms_version_mismatch and writes nothing
 *   re-accepting keeps the original acceptedAt
 * Invariants 25 and 27. Decisions live in `_lib/terms-consent-core.ts`.
 *
 * The registry ids `terms.get` / `terms.post` are reserved and NOT registered
 * (no iOS producer exists yet). The contract fixtures below are therefore
 * route-produced here: each is asserted equal to what the route returns, so
 * W8-CONTRACT-REPIN can register them from this file.
 *
 * The REAL `user-profile-repo` runs against an in-memory DynamoDB (the AWS
 * client module is stubbed), so the consent-only write is observed as the
 * commands it sends, not as a spy call.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { bookUserPk, profileSk } from "@/app/app/api/book/_lib/keys";
import { guardStub, installRouteHarness } from "@/tests/_lib/route-harness";
import { LEGAL_TERMS_VERSION } from "@/lib/legal-entity";

const guard = guardStub();

class StubAuthError extends Error {}

// ─── In-memory DynamoDB (profile item only) ─────────────────────────────────

type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };
type FakeItem = Record<string, unknown>;

const table = new Map<string, FakeItem>();
const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
/** Runs once before the next write command (simulates a concurrent writer). */
let beforeNextWrite: (() => void) | null = null;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function keyOf(key: { PK: unknown; SK: unknown }): string {
  return `${String(key.PK)}|${String(key.SK)}`;
}

function conditionFailed(): Error {
  const error = new Error("The conditional request failed");
  error.name = "ConditionalCheckFailedException";
  return error;
}

function resolvePath(path: string, names: Record<string, string>): string[] {
  return path.split(".").map((part) => (part.startsWith("#") ? names[part]! : part));
}

function readPath(item: FakeItem | undefined, path: string[]): unknown {
  let cursor: unknown = item;
  for (const part of path) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function evaluateCondition(
  item: FakeItem | undefined,
  expression: string | undefined,
  names: Record<string, string>,
  values: Record<string, unknown>,
): boolean {
  if (!expression) return true;
  return expression.split(" AND ").every((clause) => {
    const exists = /^attribute_exists\(([^)]+)\)$/.exec(clause);
    if (exists) return readPath(item, resolvePath(exists[1]!, names)) !== undefined;
    const notExists = /^attribute_not_exists\(([^)]+)\)$/.exec(clause);
    if (notExists) return readPath(item, resolvePath(notExists[1]!, names)) === undefined;
    const equals = /^(\S+) = (:\w+)$/.exec(clause);
    if (equals) return readPath(item, resolvePath(equals[1]!, names)) === values[equals[2]!];
    throw new Error(`fake DynamoDB: unsupported condition clause ${clause}`);
  });
}

const fakeDdb = {
  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    sent.push({ name, input: clone(input) });
    if (name === "GetCommand") {
      return { Item: clone(table.get(keyOf(input.Key as { PK: string; SK: string }))) };
    }
    if (beforeNextWrite) {
      const hook = beforeNextWrite;
      beforeNextWrite = null;
      hook();
    }
    const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
    if (name === "PutCommand") {
      const item = input.Item as FakeItem;
      const current = table.get(keyOf(item as { PK: string; SK: string }));
      if (!evaluateCondition(current, input.ConditionExpression as string | undefined, names, values)) {
        throw conditionFailed();
      }
      table.set(keyOf(item as { PK: string; SK: string }), clone(item));
      return {};
    }
    if (name === "UpdateCommand") {
      const key = keyOf(input.Key as { PK: string; SK: string });
      const current = table.get(key);
      if (!evaluateCondition(current, input.ConditionExpression as string | undefined, names, values)) {
        throw conditionFailed();
      }
      const next = clone(current ?? { ...(input.Key as FakeItem) });
      const expression = String(input.UpdateExpression);
      assert.ok(expression.startsWith("SET "), "fake DynamoDB: only SET updates");
      for (const assignment of expression.slice(4).split(", ")) {
        const [lhs, rhs] = assignment.split(" = ") as [string, string];
        const path = resolvePath(lhs, names);
        let cursor = next as Record<string, unknown>;
        for (const part of path.slice(0, -1)) {
          const child = cursor[part];
          if (!child || typeof child !== "object") {
            throw new Error("fake DynamoDB: document path invalid for update");
          }
          cursor = child as Record<string, unknown>;
        }
        cursor[path[path.length - 1]!] = clone(values[rhs]);
      }
      table.set(key, next);
      return input.ReturnValues === "ALL_NEW" ? { Attributes: clone(next) } : {};
    }
    throw new Error(`fake DynamoDB: unsupported command ${name}`);
  },
};

const envStub = {
  getBookTableName: async () => "book-table-test",
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guard.requireActiveBookUser,
  },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDdb },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
});

let GET: typeof import("./route").GET;
let POST: typeof import("./route").POST;

before(async () => {
  ({ GET, POST } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  table.clear();
  sent.length = 0;
  beforeNextWrite = null;
});

after(() => {
  harness.restore();
});

// ─── Helpers ────────────────────────────────────────────────────────────────

const URL_TERMS = "https://app.chapterflow.ca/app/api/book/me/terms";
const PROFILE_KEY = keyOf({ PK: bookUserPk("user-1"), SK: profileSk() });

function seedProfile(profile: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  table.set(PROFILE_KEY, {
    PK: bookUserPk("user-1"),
    SK: profileSk(),
    entity: "BOOK_USER_PROFILE",
    userId: "user-1",
    profile: clone(profile),
    createdAt: "2026-06-12T09:00:00.000Z",
    updatedAt: "2026-06-12T09:00:00.000Z",
    ...extra,
  });
}

function storedProfile(): Record<string, unknown> | undefined {
  return table.get(PROFILE_KEY)?.profile as Record<string, unknown> | undefined;
}

function writes(): Array<{ name: string; input: Record<string, unknown> }> {
  return sent.filter((command) => command.name !== "GetCommand");
}

function getRequest(): Request {
  return new Request(URL_TERMS, { method: "GET", headers: { authorization: "Bearer x" } });
}

function postBearer(body: unknown): Request {
  return new Request(URL_TERMS, {
    method: "POST",
    headers: { authorization: "Bearer x", "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function postCookie(body: unknown): Request {
  return new Request(URL_TERMS, {
    method: "POST",
    headers: {
      cookie: "id_token=x",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

type ErrorResponse = {
  error?: { code?: string; message?: string; requestId?: string; details?: unknown };
};

// ─── Route-produced contract fixtures (reserved ids terms.get / terms.post) ─
//
// At LEGAL_TERMS_VERSION "2026-06-10" these are byte-for-byte the brief's
// Contracts bodies.

const TERMS_GET_FIXTURE = {
  currentTermsVersion: LEGAL_TERMS_VERSION,
  terms: { acceptedAt: "2026-06-12T09:00:00.000Z", version: LEGAL_TERMS_VERSION },
  conduct: { acceptedAt: null, version: null },
  requiresTermsAcceptance: false,
  requiresConductAcceptance: true,
};

const TERMS_POST_REQUEST_FIXTURE = { version: LEGAL_TERMS_VERSION, documents: ["terms", "conduct"] };

test("GET returns the recorded acceptance and what still needs accepting (terms.get fixture)", async () => {
  seedProfile({
    displayName: "Web Reader",
    termsAcceptedAt: "2026-06-12T09:00:00.000Z",
    termsVersion: LEGAL_TERMS_VERSION,
  });
  const res = await GET(getRequest());
  assert.equal(res.status, 200);
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  assert.deepEqual(await res.json(), TERMS_GET_FIXTURE);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(writes().length, 0, "GET writes nothing");
});

test("GET for a user with no profile item requires both documents", async () => {
  const res = await GET(getRequest());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    currentTermsVersion: LEGAL_TERMS_VERSION,
    terms: { acceptedAt: null, version: null },
    conduct: { acceptedAt: null, version: null },
    requiresTermsAcceptance: true,
    requiresConductAcceptance: true,
  });
  assert.equal(writes().length, 0);
});

test("GET requires re-acceptance when the stored version differs from the current one", async () => {
  seedProfile({
    termsAcceptedAt: "2026-01-01T00:00:00.000Z",
    termsVersion: "2026-01-01",
    conductAcceptedAt: "2026-01-01T00:00:00.000Z",
    conductVersion: "2026-01-01",
  });
  const payload = (await (await GET(getRequest())).json()) as Record<string, unknown>;
  assert.equal(payload.requiresTermsAcceptance, true);
  assert.equal(payload.requiresConductAcceptance, true);
  assert.deepEqual(payload.terms, { acceptedAt: "2026-01-01T00:00:00.000Z", version: "2026-01-01" });
});

test("POST terms records only the named documents", async () => {
  // Terms were accepted at an OLDER version, so they still need acceptance:
  // naming only conduct must leave them exactly as stored.
  seedProfile({
    displayName: "Web Reader",
    avatarAccent: "sky",
    termsAcceptedAt: "2026-01-02T09:00:00.000Z",
    termsVersion: "2026-01-01",
  });
  const res = await POST(postBearer({ version: LEGAL_TERMS_VERSION, documents: ["conduct"] }));
  assert.equal(res.status, 200);
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  const payload = (await res.json()) as {
    terms: { acceptedAt: string | null; version: string | null };
    conduct: { acceptedAt: string | null; version: string | null };
    requiresTermsAcceptance: boolean;
    requiresConductAcceptance: boolean;
  };
  const profile = storedProfile()!;
  assert.equal(typeof profile.conductAcceptedAt, "string", "conduct recorded");
  assert.equal(profile.conductVersion, LEGAL_TERMS_VERSION);
  assert.equal(profile.termsAcceptedAt, "2026-01-02T09:00:00.000Z", "terms untouched");
  assert.equal(profile.termsVersion, "2026-01-01", "terms version untouched");
  assert.equal(profile.displayName, "Web Reader", "unrelated profile fields survive");
  assert.equal(profile.avatarAccent, "sky");
  // The response is the GET shape built from the stored state.
  assert.deepEqual(payload.conduct, {
    acceptedAt: profile.conductAcceptedAt,
    version: LEGAL_TERMS_VERSION,
  });
  assert.equal(payload.requiresConductAcceptance, false);
  assert.equal(payload.requiresTermsAcceptance, true, "terms were not named, so still required");

  // The one write sets only consent attributes (and updatedAt), nothing else.
  const [write] = writes();
  assert.equal(writes().length, 1);
  assert.equal(write!.name, "UpdateCommand");
  const names = write!.input.ExpressionAttributeNames as Record<string, string>;
  const assigned = String(write!.input.UpdateExpression)
    .slice(4)
    .split(", ")
    .map((assignment) => resolvePath(assignment.split(" = ")[0]!, names).join("."));
  assert.deepEqual(assigned.sort(), ["profile.conductAcceptedAt", "profile.conductVersion", "updatedAt"]);
});

test("POST with both documents returns the GET shape (terms.post fixture)", async () => {
  const res = await POST(postCookie(TERMS_POST_REQUEST_FIXTURE));
  assert.equal(res.status, 200);
  const payload = (await res.json()) as Record<string, unknown>;
  const profile = storedProfile()!;
  assert.deepEqual(payload, {
    currentTermsVersion: LEGAL_TERMS_VERSION,
    terms: { acceptedAt: profile.termsAcceptedAt, version: LEGAL_TERMS_VERSION },
    conduct: { acceptedAt: profile.conductAcceptedAt, version: LEGAL_TERMS_VERSION },
    requiresTermsAcceptance: false,
    requiresConductAcceptance: false,
  });
  assert.equal(profile.termsAcceptedAt, profile.conductAcceptedAt, "one acceptance instant");
  assert.ok(!Number.isNaN(Date.parse(String(profile.termsAcceptedAt))));
  // No profile item existed: it is created with the consent attributes only.
  const [write] = writes();
  assert.equal(write!.name, "PutCommand");
  assert.equal(write!.input.ConditionExpression, "attribute_not_exists(PK)");
  assert.deepEqual(Object.keys(profile).sort(), [
    "conductAcceptedAt",
    "conductVersion",
    "termsAcceptedAt",
    "termsVersion",
  ]);
});

test("a stale version returns 409 terms_version_mismatch and writes nothing", async () => {
  seedProfile({ displayName: "Reader" });
  const before = clone(table.get(PROFILE_KEY));
  for (const version of ["2026-01-01", "2099-01-01"]) {
    const res = await POST(postBearer({ version, documents: ["terms", "conduct"] }));
    assert.equal(res.status, 409);
    const payload = (await res.json()) as ErrorResponse;
    assert.equal(payload.error?.code, "terms_version_mismatch");
    assert.deepEqual(payload.error?.details, { currentTermsVersion: LEGAL_TERMS_VERSION });
    assert.equal(typeof payload.error?.requestId, "string");
  }
  assert.equal(writes().length, 0, "nothing is written");
  assert.deepEqual(table.get(PROFILE_KEY), before);
});

test("re-accepting keeps the original acceptedAt", async () => {
  seedProfile({
    termsAcceptedAt: "2026-06-12T09:00:00.000Z",
    termsVersion: LEGAL_TERMS_VERSION,
    conductAcceptedAt: "2026-09-01T10:00:00.000Z",
    conductVersion: LEGAL_TERMS_VERSION,
  });
  const res = await POST(postBearer(TERMS_POST_REQUEST_FIXTURE));
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    terms: { acceptedAt: string };
    conduct: { acceptedAt: string };
  };
  assert.equal(payload.terms.acceptedAt, "2026-06-12T09:00:00.000Z");
  assert.equal(payload.conduct.acceptedAt, "2026-09-01T10:00:00.000Z");
  assert.equal(storedProfile()!.termsAcceptedAt, "2026-06-12T09:00:00.000Z");
  assert.equal(storedProfile()!.conductAcceptedAt, "2026-09-01T10:00:00.000Z");
  assert.equal(writes().length, 0, "nothing to write");
});

test("an acceptance recorded concurrently is kept: the lost race re-reads and does not overwrite", async () => {
  seedProfile({ displayName: "Reader" });
  // Between the route's read and its write, another request records conduct.
  beforeNextWrite = () => {
    const item = table.get(PROFILE_KEY)!;
    (item.profile as Record<string, unknown>).conductAcceptedAt = "2026-09-29T08:00:00.000Z";
    (item.profile as Record<string, unknown>).conductVersion = LEGAL_TERMS_VERSION;
    item.updatedAt = "2026-09-29T08:00:00.000Z";
  };
  const res = await POST(postBearer({ version: LEGAL_TERMS_VERSION, documents: ["conduct"] }));
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { conduct: { acceptedAt: string } };
  assert.equal(payload.conduct.acceptedAt, "2026-09-29T08:00:00.000Z", "the first acceptance wins");
  assert.equal(storedProfile()!.conductAcceptedAt, "2026-09-29T08:00:00.000Z");
  assert.equal(storedProfile()!.displayName, "Reader");
  assert.equal(writes().length, 1, "only the losing attempt was sent");
});

test("a concurrent profile edit is not clobbered by the consent write", async () => {
  seedProfile({ displayName: "Reader" });
  beforeNextWrite = () => {
    const item = table.get(PROFILE_KEY)!;
    (item.profile as Record<string, unknown>).displayName = "Renamed Meanwhile";
    item.updatedAt = "2026-09-29T08:00:00.000Z";
  };
  const res = await POST(postBearer({ version: LEGAL_TERMS_VERSION, documents: ["terms"] }));
  assert.equal(res.status, 200);
  const profile = storedProfile()!;
  assert.equal(profile.displayName, "Renamed Meanwhile");
  assert.equal(profile.termsVersion, LEGAL_TERMS_VERSION);
  assert.equal(writes().length, 2, "lost race, re-read, one successful retry");
});

test("bad documents or a missing version return 400 invalid_input and write nothing", async () => {
  seedProfile({ displayName: "Reader" });
  const bodies: unknown[] = [
    { documents: ["terms"] },
    { version: "", documents: ["terms"] },
    { version: 20260610, documents: ["terms"] },
    { version: LEGAL_TERMS_VERSION },
    { version: LEGAL_TERMS_VERSION, documents: [] },
    { version: LEGAL_TERMS_VERSION, documents: "terms" },
    { version: LEGAL_TERMS_VERSION, documents: ["terms", "terms"] },
    { version: LEGAL_TERMS_VERSION, documents: ["privacy"] },
    { version: LEGAL_TERMS_VERSION, documents: ["terms", 1] },
    [TERMS_POST_REQUEST_FIXTURE],
    "not json",
  ];
  for (const body of bodies) {
    const res = await POST(postBearer(body));
    assert.equal(res.status, 400, `${JSON.stringify(body)}: status`);
    const payload = (await res.json()) as ErrorResponse;
    assert.equal(payload.error?.code, "invalid_input", `${JSON.stringify(body)}: code`);
  }
  assert.equal(writes().length, 0);
});

test("client-supplied acceptance times are ignored", async () => {
  const res = await POST(
    postBearer({
      version: LEGAL_TERMS_VERSION,
      documents: ["terms"],
      acceptedAt: "2001-01-01T00:00:00.000Z",
      termsAcceptedAt: "2001-01-01T00:00:00.000Z",
      conductAcceptedAt: "2001-01-01T00:00:00.000Z",
    }),
  );
  assert.equal(res.status, 200);
  const profile = storedProfile()!;
  assert.notEqual(profile.termsAcceptedAt, "2001-01-01T00:00:00.000Z");
  assert.equal(profile.conductAcceptedAt, undefined, "conduct not named, not recorded");
});

test("a guard BookApiError maps to its envelope and nothing is read or written", async () => {
  guard.setError(new BookApiError(401, "unauthorized", "Sign in required."));
  const res = await POST(postBearer(TERMS_POST_REQUEST_FIXTURE));
  assert.equal(res.status, 401);
  const payload = (await res.json()) as ErrorResponse;
  assert.equal(payload.error?.code, "unauthorized");
  const resGet = await GET(getRequest());
  assert.equal(resGet.status, 401);
  assert.equal(sent.length, 0);
});
