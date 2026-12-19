/**
 * Validation for `PATCH /book/me/settings` (W1-BE-PROFILE-PREFS).
 *
 * Kept free of `server-only` and AWS imports so the route and the native
 * contract conformance test (`settings-patch-core.test.ts`, which runs every
 * registered `settings.patch` request fixture) call the same function.
 *
 * The route keeps everything that is not a key/type decision: the per-string
 * and total size caps, the SET-1 learningMode mirror, the deep merge and the
 * optimistic-concurrency write. `validateSettingsPatch` runs before any write,
 * so a body that fails it writes nothing.
 */
import { BookApiError } from "./errors";
import type { NotificationPreferences } from "./types";

/** Top-level keys a settings PATCH may carry (unchanged from the base route). */
export const ALLOWED_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "reading",
  "learning",
  "goals",
  "notifications",
  "library",
  "appearance",
  "accessibility",
  "privacy",
  "extended",
  "whatsNewSeenAt",
  // SET-1: canonical top-level mirror of settings.extended.learningMode. The
  // IP-economy reads (quiz/check/submit/audio) read this key; the PATCH handler
  // mirrors extended.learningMode → here on every save. See docs/audit-fixes/SET-1.md.
  "learningMode",
]);

/**
 * Notification keys the native app adds (OD-14): the quiet-hours enable flag
 * and the separate promotional-push opt-in. Absent `marketingPush` means not
 * opted in. What an absent `quietHoursEnabled` means at send time is decided
 * by the push sender (W1-BE-INFRA-IAP), not here.
 */
export const NATIVE_NOTIFICATION_PREFERENCE_ADDITIONS = [
  "quietHoursEnabled",
  "marketingPush",
] as const;

export type NativeNotificationPreferenceAdditions = {
  quietHoursEnabled?: boolean;
  marketingPush?: boolean;
};

/** The stored notifications block as the server reads it, native additions included. */
export type StoredNotificationPreferences = Partial<NotificationPreferences> &
  NativeNotificationPreferenceAdditions;

export const VALID_NOTIFICATION_KEYS: ReadonlySet<string> = new Set([
  // Server-canonical keys (read by Lambda nudge handlers)
  "channels", "readingReminderEnabled", "reminderTimeLocal", "reminderTimezone",
  "streakReminderEnabled", "badgeCelebrationEnabled", "achievementAlertsEnabled",
  "weeklyDigestEnabled", "welcomeBackEnabled",
  // Client preference keys (not read by Lambda, but legitimate user prefs)
  "notificationsEnabled", "reminderSchedule", "customReminderDays",
  "quietHoursStart", "quietHoursEnd", "chapterUnlockedNotification",
  "reminderToneStyle", "productUpdates", "promotionalEmail",
  // Native additions (OD-14)
  ...NATIVE_NOTIFICATION_PREFERENCE_ADDITIONS,
]);

/** 24-hour `HH:MM`, the shape the web defaults (`"22:00"`) and native both send. */
export const QUIET_HOURS_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const NOTIFICATION_BOOLEAN_KEYS = ["quietHoursEnabled", "marketingPush"] as const;
const NOTIFICATION_TIME_KEYS = ["quietHoursStart", "quietHoursEnd"] as const;

/** The only keys `settings.privacy.publicProfile` may hold (OD-30). */
export const PUBLIC_PROFILE_PRIVACY_KEYS = ["showStreak", "showBooksFinished"] as const;

export type PublicProfilePrivacySettings = {
  showStreak?: boolean;
  showBooksFinished?: boolean;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * The route accepts `{"settings": {...}}` or the bare settings object. A
 * `settings` value that is not an object is not an envelope, so the whole body
 * is the patch (and fails the top-level allowlist on the `settings` key).
 */
export function settingsPatchFromBody(body: Record<string, unknown>): Record<string, unknown> {
  return isRecord(body.settings) ? body.settings : body;
}

function notificationError(message: string): BookApiError {
  return new BookApiError(400, "invalid_notification_prefs", message);
}

function isAcceptedTimeZone(value: string): boolean {
  if (value.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function validateNotificationPreferences(value: unknown): void {
  // Unchanged from the base: a non-object notifications value is not inspected.
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (!VALID_NOTIFICATION_KEYS.has(key)) {
      throw notificationError(`Unknown notification preference key: ${key}`);
    }
  }
  for (const key of NOTIFICATION_BOOLEAN_KEYS) {
    if (hasOwn(value, key) && typeof value[key] !== "boolean") {
      throw notificationError(`Notification preference ${key} must be a boolean.`);
    }
  }
  for (const key of NOTIFICATION_TIME_KEYS) {
    if (!hasOwn(value, key)) continue;
    const time = value[key];
    if (typeof time !== "string" || !QUIET_HOURS_TIME_PATTERN.test(time)) {
      throw notificationError(`Notification preference ${key} must be a 24-hour HH:MM time.`);
    }
  }
  if (hasOwn(value, "reminderTimezone")) {
    const zone = value.reminderTimezone;
    if (typeof zone !== "string" || !isAcceptedTimeZone(zone)) {
      throw notificationError("Notification preference reminderTimezone must be an IANA time zone.");
    }
  }
}

function privacyError(message: string): BookApiError {
  return new BookApiError(400, "invalid_privacy_settings", message);
}

export function validatePrivacySettings(value: unknown): void {
  // Other privacy.* keys behave exactly as at the base: not inspected.
  if (!isRecord(value) || !hasOwn(value, "publicProfile")) return;
  const publicProfile = value.publicProfile;
  if (!isRecord(publicProfile)) {
    throw privacyError("privacy.publicProfile must be an object.");
  }
  const allowed: ReadonlySet<string> = new Set(PUBLIC_PROFILE_PRIVACY_KEYS);
  for (const [key, flag] of Object.entries(publicProfile)) {
    if (!allowed.has(key)) {
      throw privacyError(`Unknown public profile privacy key: ${key}`);
    }
    if (typeof flag !== "boolean") {
      throw privacyError(`privacy.publicProfile.${key} must be a boolean.`);
    }
  }
}

/**
 * The single validation entry point the route calls before any write.
 * Throws a 400 `BookApiError` (`invalid_settings_key`,
 * `invalid_notification_prefs` or `invalid_privacy_settings`).
 */
export function validateSettingsPatch(settings: Record<string, unknown>): void {
  // Reject unknown top-level keys to prevent arbitrary data injection
  for (const key of Object.keys(settings)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      throw new BookApiError(400, "invalid_settings_key", `Unknown settings key: ${key}`);
    }
  }
  if (settings.notifications !== undefined) {
    validateNotificationPreferences(settings.notifications);
  }
  if (settings.privacy !== undefined) {
    validatePrivacySettings(settings.privacy);
  }
}
