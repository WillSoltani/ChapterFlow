/**
 * Route seams for `GET|PATCH /book/me/settings` (W1-BE-PROFILE-PREFS stage 1).
 *
 * Decisions live in `_lib/settings-patch-core.ts` (+ its test). Here we assert
 * the seams: the guard runs, a parsed body reaches the repo write (or, when
 * validation fails, nothing is written), and a BookApiError maps to the
 * envelope. The repo is an in-memory stub whose `updateUserSettingsItem`
 * applies the route's merge callback, so a stored value can be read back
 * through GET.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  guardStub,
  installRouteHarness,
  makeSpy,
} from "@/tests/_lib/route-harness";
import { nativeContractOperationDefinitions } from "@/app/app/api/book/_contracts/native-contract-registry";
import { defaultBookPreferencesState } from "@/app/book/hooks/useBookPreferences";
import { buildReminderSchedulePatch } from "@/app/book/settings/lib/reminder-consent-core";

const guard = guardStub();

// http.ts (loaded real) does `error instanceof AuthError` — provide a class.
class StubAuthError extends Error {}

type Stored = { settings: Record<string, unknown>; createdAt: string; updatedAt: string } | null;
let stored: Stored = null;
let clock = 0;

const getUserSettingsItem = makeSpy(async (_table: string, userId: string) =>
  stored ? { userId, ...structuredClone(stored) } : null,
);
const updateUserSettingsItem = makeSpy(
  async (
    _table: string,
    userId: string,
    apply: (current: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const next = apply(structuredClone(stored?.settings ?? {}));
    clock += 1;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString();
    stored = { settings: structuredClone(next), createdAt: stored?.createdAt ?? updatedAt, updatedAt };
    return { userId, ...structuredClone(stored) };
  },
);

const envStub = {
  getBookTableName: async () => "book-table-test",
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guard.requireActiveBookUser,
  },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/repo": { getUserSettingsItem, updateUserSettingsItem },
});

let GET: typeof import("./route").GET;
let PATCH: typeof import("./route").PATCH;

before(async () => {
  ({ GET, PATCH } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  stored = null;
  clock = 0;
  getUserSettingsItem.calls.length = 0;
  updateUserSettingsItem.calls.length = 0;
});

after(() => {
  harness.restore();
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";
const URL_SETTINGS = "https://app.chapterflow.ca/app/api/book/me/settings";

function patchRequest(body: unknown): Request {
  return new Request(URL_SETTINGS, {
    method: "PATCH",
    headers: { authorization: `Bearer ${FAKE_JWT}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function getRequest(): Request {
  return new Request(URL_SETTINGS, {
    method: "GET",
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

type SettingsResponse = { settings: Record<string, unknown> | null; updatedAt: string | null };
type ErrorResponse = { error?: { code?: string; message?: string; requestId?: string } };

async function expectRejected(body: unknown, status: number, code: string, label: string) {
  const writesBefore = updateUserSettingsItem.calls.length;
  const storedBefore = structuredClone(stored);
  const res = await PATCH(patchRequest(body));
  assert.equal(res.status, status, `${label}: status`);
  const payload = (await res.json()) as ErrorResponse;
  assert.equal(payload.error?.code, code, `${label}: code`);
  assert.equal(typeof payload.error?.requestId, "string", `${label}: requestId`);
  assert.equal(updateUserSettingsItem.calls.length, writesBefore, `${label}: nothing is written`);
  assert.deepEqual(stored, storedBefore, `${label}: stored settings unchanged`);
}

const CANONICAL_NOTIFICATIONS = {
  channels: { push: true, email: false },
  readingReminderEnabled: true,
  reminderTimeLocal: "20:00",
  reminderTimezone: "America/Toronto",
  streakReminderEnabled: true,
  badgeCelebrationEnabled: true,
  weeklyDigestEnabled: false,
  quietHoursEnabled: true,
  quietHoursStart: "22:00",
  quietHoursEnd: "08:00",
  marketingPush: false,
};

test("settings PATCH accepts the reconciled native notification body", async () => {
  const res = await PATCH(patchRequest({ notifications: CANONICAL_NOTIFICATIONS }));
  assert.equal(res.status, 200);
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  assert.equal(updateUserSettingsItem.calls.length, 1, "one settings write");
  assert.equal(updateUserSettingsItem.calls[0]?.[1], "user-1", "write is scoped to the guard's user");
  const payload = (await res.json()) as SettingsResponse;
  assert.deepEqual(payload.settings?.notifications, CANONICAL_NOTIFICATIONS);
  assert.deepEqual(stored?.settings.notifications, CANONICAL_NOTIFICATIONS);
  assert.equal(payload.updatedAt, stored?.updatedAt);
});

test("a malformed notification or privacy value returns 400 and writes nothing", async () => {
  stored = {
    settings: { notifications: { quietHoursStart: "22:00" }, privacy: { analyticsParticipation: true } },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  await expectRejected(
    { notifications: { quietHoursStart: "25:99" } },
    400,
    "invalid_notification_prefs",
    "quietHoursStart 25:99",
  );
  await expectRejected(
    { settings: { notifications: { quietHoursEnabled: "yes" } } },
    400,
    "invalid_notification_prefs",
    "quietHoursEnabled yes",
  );
  await expectRejected(
    { notifications: { reminderTimezone: "Mars/Olympus" } },
    400,
    "invalid_notification_prefs",
    "reminderTimezone Mars/Olympus",
  );
  await expectRejected(
    { notifications: { marketingPush: "true" } },
    400,
    "invalid_notification_prefs",
    "marketingPush string",
  );
  // A valid block alongside an invalid one still writes nothing (no partial write).
  await expectRejected(
    {
      settings: {
        appearance: { theme: "dark" },
        notifications: { quietHoursEnabled: true, quietHoursEnd: "7:00" },
      },
    },
    400,
    "invalid_notification_prefs",
    "valid sibling with invalid quietHoursEnd",
  );
  await expectRejected(
    { notifications: { enabled: true, reminderHour: 9, reminderMinute: 0 } },
    400,
    "invalid_notification_prefs",
    "legacy registry sample",
  );
});

test("privacy.publicProfile stores showStreak/showBooksFinished and rejects unknown keys", async () => {
  stored = {
    settings: { privacy: { analyticsParticipation: false, saveReadingHistory: true } },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const ok = await PATCH(
    patchRequest({ settings: { privacy: { publicProfile: { showStreak: true, showBooksFinished: false } } } }),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(stored?.settings.privacy, {
    analyticsParticipation: false,
    saveReadingHistory: true,
    publicProfile: { showStreak: true, showBooksFinished: false },
  });

  await expectRejected(
    { settings: { privacy: { publicProfile: { leaderboardOptIn: true } } } },
    400,
    "invalid_privacy_settings",
    "leaderboardOptIn",
  );
  await expectRejected(
    { settings: { privacy: { publicProfile: { showStreak: "yes" } } } },
    400,
    "invalid_privacy_settings",
    "showStreak yes",
  );
  await expectRejected(
    { settings: { privacy: { analyticsParticipation: true, publicProfile: null } } },
    400,
    "invalid_privacy_settings",
    "publicProfile null",
  );
  assert.deepEqual(stored?.settings.privacy, {
    analyticsParticipation: false,
    saveReadingHistory: true,
    publicProfile: { showStreak: true, showBooksFinished: false },
  });
});

test("nested settings.reading round-trips through PATCH and GET; the flat body stays 400 invalid_settings_key", async () => {
  const reading = { defaultDepth: "medium", readingTone: "direct", fontScale: 1.25, audioSpeed: 1.5 };
  const res = await PATCH(patchRequest({ settings: { reading } }));
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as SettingsResponse).settings?.reading, reading);

  const read = await GET(getRequest());
  assert.equal(read.status, 200);
  const payload = (await read.json()) as SettingsResponse;
  assert.deepEqual(payload.settings?.reading, reading, "reading prefs come back unchanged and nested");
  assert.equal(payload.updatedAt, stored?.updatedAt);

  await expectRejected({ settings: reading }, 400, "invalid_settings_key", "flat reading prefs");
  await expectRejected(reading, 400, "invalid_settings_key", "bare flat reading prefs");
});

test("every settings.patch registry fixture is accepted by the route and written", async () => {
  const operation = nativeContractOperationDefinitions.find((candidate) => candidate.id === "settings.patch");
  const fixtures = operation?.nativeRequestFixtures ?? [];
  assert.equal(fixtures.length, 2, "both native producers carry a fixture");
  for (const fixture of fixtures) {
    assert.equal(fixture.body.kind, "json");
    if (fixture.body.kind !== "json") continue;
    const writesBefore = updateUserSettingsItem.calls.length;
    const res = await PATCH(patchRequest(fixture.body.value));
    const detail = res.status === 200 ? "" : JSON.stringify(await res.clone().json());
    assert.equal(res.status, 200, `${fixture.operationVariantId} ${detail}`);
    assert.equal(updateUserSettingsItem.calls.length, writesBefore + 1);
  }
});

test("existing web bodies still pass: full-state save and reminder-time patch with UTC fallback", async () => {
  const fullState = await PATCH(patchRequest({ settings: defaultBookPreferencesState }));
  assert.equal(fullState.status, 200, "useBookPreferences full-state save");
  const reminder = await PATCH(patchRequest(buildReminderSchedulePatch("20:00", "UTC")));
  assert.equal(reminder.status, 200, "buildReminderSchedulePatch UTC fallback");
  const zoned = await PATCH(patchRequest(buildReminderSchedulePatch("07:30", "America/Toronto")));
  assert.equal(zoned.status, 200, "buildReminderSchedulePatch with a device zone");
  const notifications = stored?.settings.notifications as Record<string, unknown>;
  assert.equal(notifications.reminderTimeLocal, "07:30");
  assert.equal(notifications.reminderTimezone, "America/Toronto");
  assert.equal(notifications.quietHoursStart, defaultBookPreferencesState.notifications.quietHoursStart);
});

test("the learningMode mirror is unchanged: extended.learningMode is copied to the top level", async () => {
  const res = await PATCH(patchRequest({ settings: { extended: { learningMode: "challenge" } } }));
  assert.equal(res.status, 200);
  assert.equal(stored?.settings.learningMode, "challenge");
  await expectRejected({ settings: { learningMode: "turbo" } }, 400, "invalid_learning_mode", "bad learningMode");
});

test("a guard failure maps to the auth envelope and writes nothing", async () => {
  guard.setError(new BookApiError(401, "unauthenticated", "Authentication is required."));
  await expectRejected({ notifications: { marketingPush: true } }, 401, "unauthenticated", "guard 401");
});
