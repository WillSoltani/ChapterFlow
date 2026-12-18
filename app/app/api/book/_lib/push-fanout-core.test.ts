import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decidePush,
  fanOutPush,
  isDefinitivelyGone,
  isInQuietHours,
  readPushPrefs,
  resolvePushTimeZone,
  PUSH_DEVICE_SETTLE_BOUND_MS,
  type PushFanOutDeps,
  type PushTransportResult,
} from "./push-fanout-core";
import { MAX_PUSH_FANOUT } from "./device-cap-core";
import type { PushMessage } from "./push-payload-core";

// W1-BE-INFRA-IAP — the ONE shared push decision (invariant 3), used by
// createNotification and (Stage 3) every cron sub-handler.
//
// Settings fixtures use the exact stored key strings W1-BE-PROFILE-PREFS pins
// in its `settings.get` fixture: `settings.notifications.{channels.push,
// marketingPush, quietHoursEnabled, quietHoursStart, quietHoursEnd,
// reminderTimezone}`.
//
// Fixed clock: 2026-09-30 is in EDT, so America/Toronto = UTC-4.

type Notifications = Record<string, unknown>;

function stored(notifications: Notifications): unknown {
  // The shape of the stored `settings` attribute (what getUserSettingsItem
  // returns under `.settings`, and what the cron's Scan projects as `settings`).
  return { notifications };
}

const PUSH_ON = { channels: { push: true, email: false, inApp: true } };
const IOS_DEVICE = { SK: "DEVICE#ios-a", platform: "ios", apnsToken: "a".repeat(64), lastSeenAt: "2026-09-01T00:00:00.000Z" };
const WEB_DEVICE = {
  SK: "DEVICE#web-b",
  platform: "web",
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  keys: { p256dh: "p256", auth: "auth" },
  lastSeenAt: "2026-09-01T00:00:00.000Z",
};
const REMINDER = { type: "badge_earned" };

function decide(
  notifications: Notifications,
  nowIso: string,
  overrides: Partial<Parameters<typeof decidePush>[0]> = {},
) {
  return decidePush({
    settings: stored(notifications),
    device: IOS_DEVICE,
    notification: REMINDER,
    now: new Date(nowIso),
    inAppRowWritten: true,
    ...overrides,
  });
}

// ─── Channel gate (invariant 4) ──────────────────────────────────────────────

test("push is sent only when settings.notifications.channels.push === true", () => {
  assert.equal(decide(PUSH_ON, "2026-09-30T12:00:00Z").send, true);
  for (const push of [false, undefined, "true", 1, null]) {
    const d = decide({ channels: { push } }, "2026-09-30T12:00:00Z");
    assert.deepEqual(d, { send: false, reason: "push_channel_off" }, `channels.push=${String(push)}`);
  }
  assert.deepEqual(decide({}, "2026-09-30T12:00:00Z"), { send: false, reason: "push_channel_off" });
  for (const junk of [undefined, null, "settings", 42, { notifications: "x" }]) {
    assert.deepEqual(
      decidePush({ settings: junk, device: IOS_DEVICE, notification: REMINDER, now: new Date(), inAppRowWritten: true }),
      { send: false, reason: "push_channel_off" },
      "an unparseable stored settings item is not an opt-in",
    );
  }
});

test("push is not attempted when the in-app row was not written in the same pass", () => {
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z", { inAppRowWritten: false }), {
    send: false,
    reason: "in_app_row_not_written",
  });
});

// ─── Promotional gate (invariant 8, target I) ────────────────────────────────

test("I: admin segment push is sent only when marketingPush === true; absent or false sends no push", () => {
  const promo = { type: "weekly_digest", promotional: true };
  assert.equal(decide({ ...PUSH_ON, marketingPush: true }, "2026-09-30T12:00:00Z", { notification: promo }).send, true);
  for (const marketingPush of [undefined, false, "true", 1, null]) {
    const prefs: Notifications = { ...PUSH_ON };
    if (marketingPush !== undefined) prefs.marketingPush = marketingPush;
    assert.deepEqual(
      decide(prefs, "2026-09-30T12:00:00Z", { notification: promo }),
      { send: false, reason: "promotional_not_opted_in" },
      `marketingPush=${String(marketingPush)}`,
    );
  }
  // A non-promotional notification ignores the promotional opt-in entirely.
  assert.equal(decide({ ...PUSH_ON, marketingPush: false }, "2026-09-30T12:00:00Z").send, true);
});

// ─── Quiet hours (invariant 7, target J) ─────────────────────────────────────

const QH = (start: unknown, end: unknown, extra: Notifications = {}): Notifications => ({
  ...PUSH_ON,
  quietHoursEnabled: true,
  quietHoursStart: start,
  quietHoursEnd: end,
  reminderTimezone: "America/Toronto",
  ...extra,
});

test("J1: push inside [start,end) in reminderTimezone is suppressed", () => {
  // Toronto 14:30 == 18:30Z. In UTC 18:30 is OUTSIDE 13:00-15:00, so only a
  // zone-aware check suppresses it.
  assert.deepEqual(decide(QH("13:00", "15:00"), "2026-09-30T18:30:00Z"), { send: false, reason: "quiet_hours" });
  // start is inclusive, end is exclusive.
  assert.deepEqual(decide(QH("13:00", "15:00"), "2026-09-30T17:00:00Z"), { send: false, reason: "quiet_hours" });
  assert.equal(decide(QH("13:00", "15:00"), "2026-09-30T19:00:00Z").send, true);
  assert.equal(decide(QH("13:00", "15:00"), "2026-09-30T16:59:00Z").send, true);
  // Suppression touches the push only: the device-independent decision is the
  // same for every device of that user.
  assert.deepEqual(decide(QH("13:00", "15:00"), "2026-09-30T18:30:00Z", { device: WEB_DEVICE }), {
    send: false,
    reason: "quiet_hours",
  });
});

test("J2: overnight 22:00-07:00 wraps midnight", () => {
  const w = QH("22:00", "07:00");
  assert.deepEqual(decide(w, "2026-10-01T03:30:00Z"), { send: false, reason: "quiet_hours" }); // 23:30 local
  assert.deepEqual(decide(w, "2026-09-30T02:00:00Z"), { send: false, reason: "quiet_hours" }); // 22:00 local
  assert.deepEqual(decide(w, "2026-09-30T10:59:00Z"), { send: false, reason: "quiet_hours" }); // 06:59 local
  assert.deepEqual(decide(w, "2026-09-30T04:00:00Z"), { send: false, reason: "quiet_hours" }); // 00:00 local
  assert.equal(decide(w, "2026-09-30T11:00:00Z").send, true); // 07:00 local (end exclusive)
  assert.equal(decide(w, "2026-09-30T01:59:00Z").send, true); // 21:59 local
  assert.equal(decide(w, "2026-09-30T16:00:00Z").send, true); // 12:00 local
});

test("J3: quietHoursEnabled false never suppresses", () => {
  assert.equal(decide(QH("13:00", "15:00", { quietHoursEnabled: false }), "2026-09-30T18:30:00Z").send, true);
  assert.equal(decide(QH("22:00", "07:00", { quietHoursEnabled: false }), "2026-10-01T03:30:00Z").send, true);
});

test("J4: absent flag with valid stored times never suppresses", () => {
  const noFlag = QH("13:00", "15:00");
  delete noFlag.quietHoursEnabled;
  assert.equal(decide(noFlag, "2026-09-30T18:30:00Z").send, true);
  // The web's unchosen defaults (22:00-07:00, useBookPreferences.ts) with no flag.
  const webDefaults = QH("22:00", "07:00");
  delete webDefaults.quietHoursEnabled;
  assert.equal(decide(webDefaults, "2026-10-01T03:30:00Z").send, true);
  // Only the boolean true enables it.
  for (const flag of ["true", 1, null]) {
    assert.equal(decide(QH("13:00", "15:00", { quietHoursEnabled: flag }), "2026-09-30T18:30:00Z").send, true);
  }
});

test("J5: invalid zone falls back to UTC", () => {
  assert.equal(resolvePushTimeZone("Mars/Olympus_Mons"), "UTC");
  assert.equal(resolvePushTimeZone(undefined), "UTC");
  assert.equal(resolvePushTimeZone(42), "UTC");
  assert.equal(resolvePushTimeZone(""), "UTC");
  assert.equal(resolvePushTimeZone("America/Toronto"), "America/Toronto");
  // 18:30Z is inside 18:00-19:00 UTC (and outside it in Toronto, 14:30).
  for (const zone of ["Mars/Olympus_Mons", undefined, 42]) {
    assert.deepEqual(
      decide(QH("18:00", "19:00", { reminderTimezone: zone }), "2026-09-30T18:30:00Z"),
      { send: false, reason: "quiet_hours" },
      `zone=${String(zone)}`,
    );
  }
  assert.equal(decide(QH("18:00", "19:00", { reminderTimezone: "Mars/Olympus_Mons" }), "2026-09-30T19:30:00Z").send, true);
});

test("J6: malformed times never suppress", () => {
  const cases: Array<[unknown, unknown]> = [
    ["7:00", "23:00"],
    ["00:00", "24:00"],
    ["22:00:00", "07:00"],
    [2200, "07:00"],
    ["", "07:00"],
    ["22:60", "07:00"],
    [undefined, "23:59"],
    ["00:00", null],
    [" 00:00", "23:59"],
  ];
  for (const [start, end] of cases) {
    // 12:00 local is inside every window these would describe if parsed loosely.
    assert.equal(
      decide(QH(start, end), "2026-09-30T16:00:00Z").send,
      true,
      `start=${JSON.stringify(start)} end=${JSON.stringify(end)}`,
    );
  }
  // An empty window (start === end) suppresses nothing.
  assert.equal(decide(QH("12:00", "12:00"), "2026-09-30T16:00:00Z").send, true);
});

test("isInQuietHours / readPushPrefs agree with the decision on the parsed window", () => {
  const prefs = readPushPrefs(stored(QH("22:00", "07:00")));
  assert.ok(prefs.quietHours, "a well-formed enabled window parses");
  assert.equal(isInQuietHours(prefs.quietHours, new Date("2026-10-01T03:30:00Z")), true);
  assert.equal(isInQuietHours(prefs.quietHours, new Date("2026-09-30T16:00:00Z")), false);
  assert.equal(readPushPrefs(stored({ ...QH("22:00", "07:00"), quietHoursEnabled: false })).quietHours, null);
});

// ─── Device level and the per-platform local-type slot ───────────────────────

test("device routing: iOS rows go to APNs, other rows to web-push, and rows without an address are skipped", () => {
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z"), {
    send: true,
    transport: "apns",
    apnsToken: IOS_DEVICE.apnsToken,
  });
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z", { device: WEB_DEVICE }), {
    send: true,
    transport: "web_push",
    subscription: { endpoint: WEB_DEVICE.endpoint, keys: WEB_DEVICE.keys },
  });
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z", { device: { ...IOS_DEVICE, apnsToken: "" } }), {
    send: false,
    reason: "missing_device_address",
  });
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z", { device: { ...WEB_DEVICE, keys: { p256dh: "x" } } }), {
    send: false,
    reason: "missing_device_address",
  });
});

test("the per-platform local-type exclusion slot skips only that platform's rows; nothing is excluded by default", () => {
  const exclusions = { ios: new Set(["reading_reminder"]) };
  const reminder = { type: "reading_reminder" };
  assert.deepEqual(decide(PUSH_ON, "2026-09-30T12:00:00Z", { notification: reminder, localTypeExclusions: exclusions }), {
    send: false,
    reason: "local_type_excluded",
  });
  assert.equal(
    decide(PUSH_ON, "2026-09-30T12:00:00Z", { notification: reminder, localTypeExclusions: exclusions, device: WEB_DEVICE }).send,
    true,
  );
  assert.equal(decide(PUSH_ON, "2026-09-30T12:00:00Z", { notification: reminder }).send, true);
});

// ─── Pruning decisions (invariant 10, target H) ──────────────────────────────

test("H: only APNs 410 and web-push 404/410 are definitive 'gone' answers", () => {
  assert.equal(isDefinitivelyGone("apns", { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" }), true);
  assert.equal(isDefinitivelyGone("web_push", { sent: false, status: 404, error: "web_push_gone" }), true);
  assert.equal(isDefinitivelyGone("web_push", { sent: false, status: 410, error: "web_push_gone" }), true);
  const never: Array<["apns" | "web_push", PushTransportResult]> = [
    ["apns", { sent: false, status: 400, reason: "BadDeviceToken", error: "BadDeviceToken" }],
    ["apns", { sent: false, status: 400, reason: "DeviceTokenNotForTopic", error: "DeviceTokenNotForTopic" }],
    ["apns", { sent: false, error: "apns_timeout" }],
    ["apns", { sent: false, error: "apns_not_configured" }],
    ["apns", { sent: false, status: 403, reason: "ExpiredProviderToken", error: "ExpiredProviderToken" }],
    ["apns", { sent: false, status: 404, reason: "BadPath", error: "BadPath" }],
    ["web_push", { sent: false, status: 500, error: "boom" }],
    ["web_push", { sent: false, error: "endpoint_not_allowed" }],
    ["apns", { sent: true, status: 200 }],
    ["web_push", { sent: true, status: 410 }],
  ];
  for (const [transport, result] of never) {
    assert.equal(isDefinitivelyGone(transport, result), false, `${transport} ${JSON.stringify(result)}`);
  }
});

type Row = Record<string, unknown> & { SK: string };

function fakeDeps(
  devices: Row[],
  resultFor: (row: Row) => PushTransportResult | Promise<PushTransportResult>,
  extra: Partial<PushFanOutDeps> = {},
) {
  const byToken = new Map<string, Row>();
  const byEndpoint = new Map<string, Row>();
  for (const d of devices) {
    if (typeof d.apnsToken === "string") byToken.set(d.apnsToken, d);
    if (typeof d.endpoint === "string") byEndpoint.set(d.endpoint, d);
  }
  const sentTo: string[] = [];
  const pruned: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  let loadCalls = 0;
  const message: PushMessage = { type: "badge_earned", title: "t", body: "b" };
  const deps: PushFanOutDeps = {
    loadDevices: async () => {
      loadCalls += 1;
      return devices;
    },
    buildMessage: async () => message,
    sendApns: async (token) => {
      const row = byToken.get(token);
      assert.ok(row, "APNs send must target a listed device");
      sentTo.push(row.SK);
      return resultFor(row);
    },
    sendWebPush: async (subscription) => {
      const row = byEndpoint.get(subscription.endpoint);
      assert.ok(row, "web-push send must target a listed device");
      sentTo.push(row.SK);
      return resultFor(row);
    },
    pruneDevice: async (row) => {
      pruned.push(String(row.SK));
      return true;
    },
    log: (event, fields) => logs.push({ event, fields }),
    ...extra,
  };
  return { deps, sentTo, pruned, logs, loadCalls: () => loadCalls };
}

const ios = (id: string): Row => ({ SK: `DEVICE#${id}`, platform: "ios", apnsToken: `${id}-token`, lastSeenAt: "t0" });
const web = (id: string): Row => ({
  SK: `DEVICE#${id}`,
  platform: "web",
  endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
  keys: { p256dh: "p", auth: "a" },
  lastSeenAt: "t0",
});

const NOW = new Date("2026-09-30T12:00:00Z");

test("H: APNs 410 Unregistered and web-push 404/410 delete exactly that device row", async () => {
  const devices = [ios("apns-410"), ios("apns-ok"), web("web-404"), web("web-410"), web("web-ok")];
  const results: Record<string, PushTransportResult> = {
    "DEVICE#apns-410": { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" },
    "DEVICE#apns-ok": { sent: true, status: 200 },
    "DEVICE#web-404": { sent: false, status: 404, error: "web_push_gone" },
    "DEVICE#web-410": { sent: false, status: 410, error: "web_push_gone" },
    "DEVICE#web-ok": { sent: true },
  };
  const f = fakeDeps(devices, (row) => results[row.SK] ?? { sent: false, error: "unexpected" });
  const summary = await fanOutPush(
    { settings: stored(PUSH_ON), notification: REMINDER, now: NOW, inAppRowWritten: true },
    f.deps,
  );
  assert.deepEqual(f.pruned.sort(), ["DEVICE#apns-410", "DEVICE#web-404", "DEVICE#web-410"]);
  assert.equal(summary.sent, 2);
  assert.equal(summary.pruned, 3);
});

test("H: BadDeviceToken, DeviceTokenNotForTopic, timeout and apns_not_configured never delete, and are logged and counted", async () => {
  const devices = [ios("bad"), ios("topic"), ios("timeout"), ios("unconfigured"), web("web-500")];
  const results: Record<string, PushTransportResult> = {
    "DEVICE#bad": { sent: false, status: 400, reason: "BadDeviceToken", error: "BadDeviceToken" },
    "DEVICE#topic": { sent: false, status: 400, reason: "DeviceTokenNotForTopic", error: "DeviceTokenNotForTopic" },
    "DEVICE#timeout": { sent: false, error: "apns_timeout" },
    "DEVICE#unconfigured": { sent: false, error: "apns_not_configured" },
    "DEVICE#web-500": { sent: false, status: 500, error: "web_push_failed" },
  };
  const f = fakeDeps(devices, (row) => results[row.SK] ?? { sent: false, error: "unexpected" });
  const summary = await fanOutPush(
    { settings: stored(PUSH_ON), notification: REMINDER, now: NOW, inAppRowWritten: true },
    f.deps,
  );
  assert.deepEqual(f.pruned, [], "no definitive 'gone' answer, so nothing may be pruned");
  assert.equal(summary.pruned, 0);
  assert.equal(summary.sent, 0);
  assert.deepEqual(summary.failed, {
    BadDeviceToken: 1,
    DeviceTokenNotForTopic: 1,
    apns_timeout: 1,
    apns_not_configured: 1,
    web_push_failed: 1,
  });
  const failureLogs = f.logs.filter((l) => l.event === "push_send_failed").map((l) => l.fields.failure);
  assert.deepEqual(
    failureLogs.sort(),
    ["BadDeviceToken", "DeviceTokenNotForTopic", "apns_not_configured", "apns_timeout", "web_push_failed"],
  );
});

test("a failed prune is counted, never thrown, and never stops the other devices", async () => {
  const devices = [ios("gone-1"), ios("ok-1")];
  const f = fakeDeps(
    devices,
    (row) => (row.SK === "DEVICE#gone-1" ? { sent: false, status: 410, reason: "Unregistered" } : { sent: true, status: 200 }),
    {
      pruneDevice: async () => {
        throw new Error("ddb down");
      },
    },
  );
  const summary = await fanOutPush({ settings: stored(PUSH_ON), notification: REMINDER, now: NOW, inAppRowWritten: true }, f.deps);
  assert.equal(summary.sent, 1);
  assert.equal(summary.pruned, 0);
  assert.equal(summary.pruneFailed, 1);
});

// ─── The fan-out driver ──────────────────────────────────────────────────────

test("a suppressed user never loads devices or builds a message", async () => {
  const f = fakeDeps([ios("x")], () => ({ sent: true }));
  const summary = await fanOutPush(
    { settings: stored(QH("13:00", "15:00")), notification: REMINDER, now: new Date("2026-09-30T18:30:00Z"), inAppRowWritten: true },
    f.deps,
  );
  assert.equal(summary.userSkip, "quiet_hours");
  assert.equal(f.loadCalls(), 0);
  assert.deepEqual(f.sentTo, []);
});

test("I: a promotional push without the opt-in sends nothing; with it, every device is reached", async () => {
  const promo = { type: "weekly_digest", promotional: true };
  const off = fakeDeps([ios("p1"), web("p2")], () => ({ sent: true }));
  const offSummary = await fanOutPush({ settings: stored(PUSH_ON), notification: promo, now: NOW, inAppRowWritten: true }, off.deps);
  assert.equal(offSummary.userSkip, "promotional_not_opted_in");
  assert.deepEqual(off.sentTo, []);

  const on = fakeDeps([ios("p1"), web("p2")], () => ({ sent: true }));
  const onSummary = await fanOutPush(
    { settings: stored({ ...PUSH_ON, marketingPush: true }), notification: promo, now: NOW, inAppRowWritten: true },
    on.deps,
  );
  assert.equal(onSummary.sent, 2);
  assert.deepEqual(on.sentTo.sort(), ["DEVICE#p1", "DEVICE#p2"]);
});

test("the fan-out is capped at MAX_PUSH_FANOUT devices", async () => {
  const devices = Array.from({ length: MAX_PUSH_FANOUT + 5 }, (_, i) => ios(`cap-${i}`));
  const f = fakeDeps(devices, () => ({ sent: true }));
  const summary = await fanOutPush({ settings: stored(PUSH_ON), notification: REMINDER, now: NOW, inAppRowWritten: true }, f.deps);
  assert.equal(f.sentTo.length, MAX_PUSH_FANOUT);
  assert.equal(summary.attempted, MAX_PUSH_FANOUT);
});

test("one stalled device settles at the bound and never blocks the others", { timeout: 5_000 }, async () => {
  assert.ok(PUSH_DEVICE_SETTLE_BOUND_MS <= 10_000, "the per-device settle bound is at most 10 s");
  const devices = [ios("stalled"), ios("fast")];
  let fastSentAt = 0;
  const started = Date.now();
  const f = fakeDeps(devices, (row) => {
    if (row.SK === "DEVICE#stalled") return new Promise<PushTransportResult>(() => {});
    fastSentAt = Date.now();
    return { sent: true, status: 200 };
  });
  const summary = await fanOutPush(
    { settings: stored(PUSH_ON), notification: REMINDER, now: NOW, inAppRowWritten: true },
    { ...f.deps, settleBoundMs: 200 },
  );
  const elapsed = Date.now() - started;
  assert.ok(fastSentAt - started < 150, "the healthy device was sent to without waiting for the stalled one");
  assert.ok(elapsed >= 190 && elapsed < 2_000, `settled at the bound (took ${elapsed} ms)`);
  assert.equal(summary.sent, 1);
  assert.deepEqual(summary.failed, { push_send_timeout: 1 });
  assert.deepEqual(f.pruned, [], "a timeout never prunes");
});
