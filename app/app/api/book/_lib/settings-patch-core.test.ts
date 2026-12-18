/**
 * W1-BE-PROFILE-PREFS stage 1 — decisions behind `PATCH /book/me/settings`.
 *
 * The route (`me/settings/route.ts`) calls `validateSettingsPatch` from this
 * core, and so does the registry-conformance test below, so a native fixture
 * can never pass a copy of the validator that the route does not run
 * (invariant 5).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   A. notification allowlist additions (quietHoursEnabled, marketingPush)
 *   B. typed quiet-hours / timezone validation
 *   C. every settings.patch registry fixture passes the real validator
 *   D. privacy.publicProfile validation
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "./errors";
import {
  ALLOWED_SETTINGS_KEYS,
  NATIVE_NOTIFICATION_PREFERENCE_ADDITIONS,
  PUBLIC_PROFILE_PRIVACY_KEYS,
  VALID_NOTIFICATION_KEYS,
  settingsPatchFromBody,
  validateNotificationPreferences,
  validatePrivacySettings,
  validateSettingsPatch,
} from "./settings-patch-core";
import { nativeContractOperationDefinitions } from "../_contracts/native-contract-registry";
import type { NativeContractRequestFixture } from "../_contracts/native-contract-types";
import { defaultBookPreferencesState } from "@/app/book/hooks/useBookPreferences";
import {
  buildReadingReminderTogglePatch,
  buildReminderSchedulePatch,
} from "@/app/book/settings/lib/reminder-consent-core";

type Code = "invalid_notification_prefs" | "invalid_privacy_settings" | "invalid_settings_key";

function assertRejected(run: () => void, code: Code, label: string): void {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof BookApiError && error.status === 400 && error.code === code,
    `${label} must be rejected with 400 ${code}`,
  );
}

// The canonical native notifications block (brief Contracts, settings.get).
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

// The allowlist at the wave base (settings/route.ts:44-53 at 3cd307a6a).
const BASE_NOTIFICATION_KEYS = [
  "channels", "readingReminderEnabled", "reminderTimeLocal", "reminderTimezone",
  "streakReminderEnabled", "badgeCelebrationEnabled", "achievementAlertsEnabled",
  "weeklyDigestEnabled", "welcomeBackEnabled",
  "notificationsEnabled", "reminderSchedule", "customReminderDays",
  "quietHoursStart", "quietHoursEnd", "chapterUnlockedNotification",
  "reminderToneStyle", "productUpdates", "promotionalEmail",
];

// ─── Target A ───────────────────────────────────────────────────────────────

test("validateNotificationPreferences accepts quietHoursEnabled and marketingPush", () => {
  assert.doesNotThrow(() => validateNotificationPreferences({ quietHoursEnabled: true }));
  assert.doesNotThrow(() => validateNotificationPreferences({ quietHoursEnabled: false }));
  assert.doesNotThrow(() => validateNotificationPreferences({ marketingPush: true }));
  assert.doesNotThrow(() => validateNotificationPreferences({ marketingPush: false }));
  assert.doesNotThrow(() => validateNotificationPreferences(CANONICAL_NOTIFICATIONS));
  assert.doesNotThrow(() =>
    validateSettingsPatch(settingsPatchFromBody({ notifications: CANONICAL_NOTIFICATIONS })),
  );
});

test("the notification allowlist is exactly the base keys plus quietHoursEnabled and marketingPush", () => {
  assert.deepEqual([...NATIVE_NOTIFICATION_PREFERENCE_ADDITIONS].sort(), [
    "marketingPush",
    "quietHoursEnabled",
  ]);
  assert.deepEqual(
    [...VALID_NOTIFICATION_KEYS].sort(),
    [...BASE_NOTIFICATION_KEYS, "quietHoursEnabled", "marketingPush"].sort(),
  );
});

test("unknown notification keys, including iOS-only aliases, still return invalid_notification_prefs", () => {
  // OD-14: no iOS-only aliases; the legacy registry sample keys stay rejected.
  for (const key of [
    "readingReminderTime",
    "badgeAlertsEnabled",
    "reviewReminderEnabled",
    "enabled",
    "reminderHour",
    "reminderMinute",
    "quietHours",
  ]) {
    assertRejected(
      () => validateNotificationPreferences({ [key]: true }),
      "invalid_notification_prefs",
      `notifications.${key}`,
    );
  }
});

// ─── Target B ───────────────────────────────────────────────────────────────

test("rejects malformed quietHoursStart, non-boolean quietHoursEnabled and an unknown reminderTimezone", () => {
  const rejected: Array<[string, unknown]> = [
    ["quietHoursStart", "25:99"],
    ["quietHoursStart", "24:00"],
    ["quietHoursStart", "7:00"],
    ["quietHoursStart", "22:00:00"],
    ["quietHoursStart", " 22:00"],
    ["quietHoursStart", ""],
    ["quietHoursStart", null],
    ["quietHoursStart", 2200],
    ["quietHoursEnd", "08:60"],
    ["quietHoursEnd", "8am"],
    ["quietHoursEnd", false],
    ["quietHoursEnabled", "yes"],
    ["quietHoursEnabled", 1],
    ["quietHoursEnabled", null],
    ["marketingPush", "false"],
    ["marketingPush", 0],
    ["marketingPush", null],
    ["reminderTimezone", "Mars/Olympus"],
    ["reminderTimezone", "Not A Zone"],
    ["reminderTimezone", ""],
    ["reminderTimezone", 5],
    ["reminderTimezone", null],
  ];
  for (const [key, value] of rejected) {
    assertRejected(
      () => validateNotificationPreferences({ ...CANONICAL_NOTIFICATIONS, [key]: value }),
      "invalid_notification_prefs",
      `notifications.${key}=${JSON.stringify(value)}`,
    );
  }
});

test("accepts every well-formed quiet-hours time and IANA reminderTimezone", () => {
  for (const time of ["00:00", "07:00", "09:59", "12:30", "19:05", "22:00", "23:59"]) {
    assert.doesNotThrow(() =>
      validateNotificationPreferences({ quietHoursStart: time, quietHoursEnd: time }),
    );
  }
  for (const zone of ["UTC", "America/Toronto", "Europe/London", "Asia/Kolkata", "Australia/Adelaide"]) {
    assert.doesNotThrow(() => validateNotificationPreferences({ reminderTimezone: zone }));
  }
});

// ─── Target D ───────────────────────────────────────────────────────────────

test("privacy.publicProfile stores showStreak/showBooksFinished and rejects unknown keys", () => {
  assert.deepEqual([...PUBLIC_PROFILE_PRIVACY_KEYS].sort(), ["showBooksFinished", "showStreak"]);

  for (const publicProfile of [
    { showStreak: true, showBooksFinished: false },
    { showStreak: false },
    { showBooksFinished: true },
    {},
  ]) {
    assert.doesNotThrow(() => validatePrivacySettings({ publicProfile }));
    assert.doesNotThrow(() => validateSettingsPatch({ privacy: { publicProfile } }));
  }

  // OD-30: the four toggles and avatarEmoji that no server surface consumes
  // are never stored.
  for (const key of [
    "leaderboardOptIn",
    "discoverabilityOptIn",
    "showProgress",
    "useDisplayName",
    "avatarEmoji",
  ]) {
    assertRejected(
      () => validateSettingsPatch({ privacy: { publicProfile: { [key]: true } } }),
      "invalid_privacy_settings",
      `privacy.publicProfile.${key}`,
    );
  }
  for (const value of ["yes", 1, null, "true"]) {
    assertRejected(
      () => validatePrivacySettings({ publicProfile: { showStreak: value } }),
      "invalid_privacy_settings",
      `showStreak=${JSON.stringify(value)}`,
    );
    assertRejected(
      () => validatePrivacySettings({ publicProfile: { showBooksFinished: value } }),
      "invalid_privacy_settings",
      `showBooksFinished=${JSON.stringify(value)}`,
    );
  }
  for (const publicProfile of [null, true, "on", [], ["showStreak"]]) {
    assertRejected(
      () => validatePrivacySettings({ publicProfile }),
      "invalid_privacy_settings",
      `publicProfile=${JSON.stringify(publicProfile)}`,
    );
  }
});

test("other privacy keys behave exactly as at the base", () => {
  // The base route never looked inside `privacy`; only publicProfile is typed.
  for (const privacy of [
    { analyticsParticipation: false },
    { analyticsParticipation: true, personalizedRecommendations: false, saveReadingHistory: true },
    { saveReadingHistory: false, publicProfile: { showStreak: true } },
    { someFutureKey: "kept" },
    "not-an-object",
    null,
  ]) {
    assert.doesNotThrow(() => validatePrivacySettings(privacy));
    assert.doesNotThrow(() => validateSettingsPatch({ privacy }));
  }
});

// ─── Invariant 4: nested reading prefs pass; the flat shape stays 400 ─────

test("nested settings.reading prefs pass and the flat native body stays invalid_settings_key", () => {
  const reading = { defaultDepth: "medium", readingTone: "direct", fontScale: 1.0, audioSpeed: 1.0 };
  assert.doesNotThrow(() => validateSettingsPatch(settingsPatchFromBody({ settings: { reading } })));
  assertRejected(
    () => validateSettingsPatch(settingsPatchFromBody({ settings: reading })),
    "invalid_settings_key",
    "flat reading prefs",
  );
  // The iOS social body shipping today is not a settings body.
  assertRejected(
    () =>
      validateSettingsPatch(
        settingsPatchFromBody({
          displayName: "Reader",
          avatarEmoji: "x",
          privacySettings: { showStreak: true },
        }),
      ),
    "invalid_settings_key",
    "UpdateSettingsBody",
  );
});

test("the top-level settings allowlist is unchanged from the base", () => {
  assert.deepEqual([...ALLOWED_SETTINGS_KEYS].sort(), [
    "accessibility",
    "appearance",
    "extended",
    "goals",
    "learning",
    "learningMode",
    "library",
    "notifications",
    "privacy",
    "reading",
    "whatsNewSeenAt",
  ]);
});

test("settingsPatchFromBody unwraps {settings} and passes a bare object through", () => {
  const inner = { privacy: { analyticsParticipation: false } };
  assert.equal(settingsPatchFromBody({ settings: inner }), inner);
  const bare = { notifications: { marketingPush: true } };
  assert.equal(settingsPatchFromBody(bare), bare);
  // A non-object `settings` value is not an envelope (base route :106-109).
  const odd = { settings: "x" };
  assert.equal(settingsPatchFromBody(odd), odd);
  const arr = { settings: [1] };
  assert.equal(settingsPatchFromBody(arr), arr);
});

// ─── Existing web bodies still pass (invariant 2 / 6) ──────────────────────

test("the web full-state save of useBookPreferences passes the validator", () => {
  // app/book/hooks/useBookPreferences.ts:1063-1068 sends {settings: state}.
  const body = JSON.parse(JSON.stringify({ settings: defaultBookPreferencesState })) as Record<
    string,
    unknown
  >;
  assert.doesNotThrow(() => validateSettingsPatch(settingsPatchFromBody(body)));
});

test("the web reminder-time patches pass, including the UTC fallback zone", () => {
  // BookSettingsClient.tsx detectReminderTimezone falls back to "UTC".
  let browserZone = "UTC";
  try {
    browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    browserZone = "UTC";
  }
  for (const zone of ["UTC", browserZone, "America/Toronto"]) {
    for (const time of ["09:00", "20:30"]) {
      const body = JSON.parse(JSON.stringify(buildReminderSchedulePatch(time, zone))) as Record<
        string,
        unknown
      >;
      assert.doesNotThrow(() => validateSettingsPatch(settingsPatchFromBody(body)), `${time} ${zone}`);
    }
    const toggle = buildReadingReminderTogglePatch(true, zone);
    assert.ok(toggle);
    const toggleBody = JSON.parse(JSON.stringify(toggle)) as Record<string, unknown>;
    assert.doesNotThrow(() => validateSettingsPatch(settingsPatchFromBody(toggleBody)));
  }
});

// ─── Target C: registry conformance ────────────────────────────────────────

function settingsPatchFixtures(): NativeContractRequestFixture[] {
  const operations = nativeContractOperationDefinitions.filter(
    (operation) =>
      operation.id === "settings.patch" ||
      (operation.method === "PATCH" && operation.routeTemplate === "/book/me/settings"),
  );
  assert.equal(operations.length, 1, "exactly one settings.patch operation is registered");
  const fixtures: NativeContractRequestFixture[] = [];
  for (const operation of operations) {
    fixtures.push(...operation.nativeRequestFixtures);
    if (operation.fixtures?.request) fixtures.push(operation.fixtures.request);
    fixtures.push(...(operation.fixtures?.requestVariants ?? []));
  }
  return fixtures;
}

test("every settings.patch request fixture passes the settings validator", () => {
  const fixtures = settingsPatchFixtures();
  const variants = new Set(fixtures.map((fixture) => fixture.operationVariantId));
  // Non-vacuous: both native producers are covered.
  assert.deepEqual([...variants].sort(), [
    "settings.patch:patchnotificationsettings",
    "settings.patch:updatesettings",
  ]);
  for (const fixture of fixtures) {
    assert.equal(fixture.body.kind, "json", `${fixture.operationVariantId} carries a JSON body`);
    if (fixture.body.kind !== "json") continue;
    const value = fixture.body.value;
    assert.ok(
      value !== null && typeof value === "object" && !Array.isArray(value),
      `${fixture.operationVariantId} body is a JSON object`,
    );
    const settings = settingsPatchFromBody(value as Record<string, unknown>);
    assert.doesNotThrow(
      () => validateSettingsPatch(settings),
      `${fixture.operationVariantId} fixture is rejected by the settings validator`,
    );
  }
});

test("settings.patch fixtures are the canonical notifications and privacy.publicProfile bodies", () => {
  const byVariant = new Map(
    settingsPatchFixtures().map((fixture) => [fixture.operationVariantId, fixture]),
  );
  const notifications = byVariant.get("settings.patch:patchnotificationsettings");
  const privacy = byVariant.get("settings.patch:updatesettings");
  assert.ok(notifications?.body.kind === "json");
  assert.ok(privacy?.body.kind === "json");
  const notificationsSettings = settingsPatchFromBody(
    notifications.body.value as Record<string, unknown>,
  );
  assert.deepEqual(notificationsSettings, { notifications: CANONICAL_NOTIFICATIONS });
  const privacySettings = settingsPatchFromBody(privacy.body.value as Record<string, unknown>);
  assert.deepEqual(privacySettings, {
    privacy: { publicProfile: { showStreak: false, showBooksFinished: false } },
  });
});

test("the settings.get fixture is a stored shape the PATCH validator accepts", () => {
  const operation = nativeContractOperationDefinitions.find((candidate) => candidate.id === "settings.get");
  const payload = operation?.fixtures?.success.payload;
  assert.ok(payload?.kind === "json");
  const value = payload.value as { settings: Record<string, unknown> | null; updatedAt: string | null };
  assert.ok(value.settings, "settings.get fixture is a realistic non-null body");
  assert.equal(typeof value.updatedAt, "string");
  assert.doesNotThrow(() => validateSettingsPatch(value.settings as Record<string, unknown>));
  assert.deepEqual(value.settings.notifications, CANONICAL_NOTIFICATIONS);
});
