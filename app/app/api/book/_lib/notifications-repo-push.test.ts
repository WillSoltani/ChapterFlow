import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";

import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

// W1-BE-INFRA-IAP — target B (and the repo half of H and I):
// `createNotification`'s push branch delegates to the shared push decision
// (push-fanout-core.ts) instead of its own inline loop, and prunes exactly the
// device row a transport reported definitively gone.
//
// Route-harness style: `server-only`, the doc client, the settings repo and the
// email path are stubbed before a dynamic import; the push senders are stubbed
// by pre-seeding the require cache, because notifications-repo.ts loads
// push-service.ts with a genuine dynamic `import()` (the same technique and
// reason as notification-actor-callsites.test.ts, `stubDynamicImportTarget`).
// The fake doc client evaluates the device-prune ConditionExpression strictly:
// an expression it does not know throws.

type Row = Record<string, unknown> & { PK: string; SK: string };
type Sent = { name: string; input: Record<string, unknown> };

let table: Row[] = [];
const sent: Sent[] = [];

class ConditionalCheckFailed extends Error {
  constructor() {
    super("The conditional request failed");
    this.name = "ConditionalCheckFailedException";
  }
}

function deleteConditionHolds(row: Row | undefined, input: Record<string, unknown>): boolean {
  const expr = input.ConditionExpression as string | undefined;
  const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
  if (expr === undefined) return true;
  if (expr === "lastSeenAt = :seen") return row !== undefined && row.lastSeenAt === values[":seen"];
  if (expr === "attribute_exists(SK) AND attribute_not_exists(lastSeenAt)") {
    return row !== undefined && row.lastSeenAt === undefined;
  }
  throw new Error(`fake doc client: unsupported delete condition "${expr}"`);
}

const fakeDdb = {
  async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
    const name = cmd.constructor.name;
    sent.push({ name, input: cmd.input });
    if (name === "PutCommand") {
      const item = cmd.input.Item as Row;
      table = table.filter((r) => !(r.PK === item.PK && r.SK === item.SK));
      table.push(item);
      return {};
    }
    if (name === "DeleteCommand") {
      const key = cmd.input.Key as { PK: string; SK: string };
      const row = table.find((r) => r.PK === key.PK && r.SK === key.SK);
      if (!deleteConditionHolds(row, cmd.input)) throw new ConditionalCheckFailed();
      table = table.filter((r) => r !== row);
      return {};
    }
    if (name === "QueryCommand") {
      const vals = (cmd.input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
      let items = table.filter((r) => r.PK === vals[":pk"] && String(r.SK).startsWith(String(vals[":prefix"])));
      if (cmd.input.FilterExpression === "attribute_not_exists(readAt) OR readAt = :null") {
        items = items.filter((r) => r.readAt === undefined || r.readAt === null);
      }
      if (cmd.input.Select === "COUNT") return { Count: items.length };
      const limit = cmd.input.Limit as number | undefined;
      // DynamoDB returns copies, never live references to the stored rows.
      const page = limit === undefined ? items : items.slice(0, limit);
      return { Items: page.map((r) => structuredClone(r)) };
    }
    throw new Error(`fake doc client: unexpected ${name}`);
  },
};

let notifications: Record<string, unknown> = {};
const getUserSettingsItem = makeSpy(async (_t: string, _u: string) => ({ settings: { notifications } }));

type Result = { sent: boolean; status?: number; reason?: string; error?: string };
let apnsResults = new Map<string, Result>();
let webResults = new Map<string, Result>();
/** Runs inside a sender, before it answers — lets a test re-register a device mid-send. */
let duringSend: ((id: string) => void) | null = null;

const sendApnsNotification = makeSpy(async (token: string, _message: unknown): Promise<Result> => {
  duringSend?.(token);
  return apnsResults.get(token) ?? { sent: true, status: 200 };
});
const sendPushNotification = makeSpy(
  async (subscription: { endpoint: string }, _message: unknown): Promise<Result> => {
    duringSend?.(subscription.endpoint);
    return webResults.get(subscription.endpoint) ?? { sent: true };
  },
);

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDdb },
  "@/app/app/api/book/_lib/repo": { getUserSettingsItem, isEmailSuppressed: async () => false },
  "@/app/app/api/book/_lib/email-service": { sendEmail: async () => ({ sent: false }) },
  "@/app/app/api/book/_lib/email-compliance": {
    buildUnsubscribeUrl: () => "",
    canSendCommercialEmail: () => false,
    emailFooter: () => ({ text: "", html: "" }),
    getEmailComplianceConfig: async () => ({}),
    isEmailCategoryEnabled: () => false,
    reasonLineForCategory: () => "",
    signUnsubscribeToken: () => "",
    unsubscribeHeaders: () => ({}),
  },
});

const requireCjs = createRequire(import.meta.url);
function stubDynamicImportTarget(fileName: string, exportsObj: Record<string, unknown>): void {
  const absolutePath = path.resolve(import.meta.dirname, fileName);
  const NodeModule = requireCjs("node:module") as unknown as {
    new (id: string, parent: unknown): { filename: string; loaded: boolean; exports: unknown };
    _cache: Record<string, unknown>;
  };
  const fake = new NodeModule(absolutePath, null);
  fake.filename = absolutePath;
  fake.loaded = true;
  fake.exports = { __esModule: true, ...exportsObj };
  NodeModule._cache[absolutePath] = fake;
}
stubDynamicImportTarget("push-service.ts", { sendApnsNotification, sendPushNotification });

let createNotification: typeof import("./notifications-repo").createNotification;

before(async () => {
  ({ createNotification } = await import("./notifications-repo"));
});

after(() => {
  harness.restore();
  mock.timers.reset();
});

const TABLE = "book-table-test";
const USER = "user-push";
const PK = `BOOKUSER#${USER}`;

function iosRow(id: string, lastSeenAt = "2026-09-01T00:00:00.000Z"): Row {
  return { PK, SK: `DEVICE#${id}`, entity: "BOOK_USER_DEVICE_TOKEN", platform: "ios", apnsToken: id, lastSeenAt };
}
function webRow(id: string): Row {
  return {
    PK,
    SK: `DEVICE#${id}`,
    entity: "BOOK_USER_DEVICE_TOKEN",
    platform: "web",
    endpoint: id,
    keys: { p256dh: "p", auth: "a" },
    lastSeenAt: "2026-09-01T00:00:00.000Z",
  };
}

const devices = () => table.filter((r) => String(r.SK).startsWith("DEVICE#")).map((r) => r.SK).sort();
const inAppRows = () => table.filter((r) => r.entity === "BOOK_USER_NOTIFICATION");
const pushCount = () => sendApnsNotification.calls.length + sendPushNotification.calls.length;

beforeEach(() => {
  table = [];
  sent.length = 0;
  apnsResults = new Map();
  webResults = new Map();
  duringSend = null;
  notifications = { channels: { inApp: true, email: false, push: true } };
  getUserSettingsItem.calls.length = 0;
  sendApnsNotification.calls.length = 0;
  sendPushNotification.calls.length = 0;
  // 2026-09-30T18:30Z == 14:30 in America/Toronto (EDT).
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-30T18:30:00Z") });
});

function params(overrides: Record<string, unknown> = {}) {
  return {
    userId: USER,
    type: "badge_earned" as const,
    title: "Nice work",
    body: "You earned a badge.",
    ...overrides,
  } as Parameters<typeof createNotification>[1];
}

test("B: createNotification push branch delegates to the shared push decision — the normal case sends once", async () => {
  table.push(iosRow("tok-1"));
  const result = await createNotification(TABLE, params());
  assert.equal(result.created, true);
  assert.equal(result.pushSent, true);
  assert.equal(sendApnsNotification.calls.length, 1);
  assert.equal(sendApnsNotification.calls[0]?.[0], "tok-1");
  assert.equal(inAppRows().length, 1);
});

test("B: createNotification push branch delegates to the shared push decision — inside quiet hours it sends nothing", async () => {
  notifications = {
    channels: { inApp: true, email: false, push: true },
    quietHoursEnabled: true,
    quietHoursStart: "13:00",
    quietHoursEnd: "15:00",
    reminderTimezone: "America/Toronto",
  };
  table.push(iosRow("tok-1"), webRow("https://fcm.googleapis.com/fcm/send/w1"));
  const result = await createNotification(TABLE, params());
  assert.equal(pushCount(), 0, "no push inside the user's quiet hours");
  assert.equal(result.pushSent, false);
  assert.equal(result.created, true, "quiet hours touch the push only: the in-app row is still written");
  assert.equal(inAppRows().length, 1);
});

test("B/I: createNotification push branch delegates to the shared push decision — a non-opted-in segment send pushes nothing", async () => {
  table.push(iosRow("tok-1"));
  for (const marketingPush of [undefined, false]) {
    notifications = { channels: { inApp: true, email: false, push: true } };
    if (marketingPush !== undefined) notifications.marketingPush = marketingPush;
    sendApnsNotification.calls.length = 0;
    const before = inAppRows().length;
    const result = await createNotification(
      TABLE,
      params({ type: "weekly_digest", promotional: true, metadata: { source: "admin_segment" } }),
    );
    assert.equal(sendApnsNotification.calls.length, 0, `marketingPush=${String(marketingPush)} must not push`);
    assert.equal(result.pushSent, false);
    assert.equal(result.created, true);
    assert.equal(inAppRows().length, before + 1, "the in-app row is still written");
  }

  notifications = { channels: { inApp: true, email: false, push: true }, marketingPush: true };
  sendApnsNotification.calls.length = 0;
  const optedIn = await createNotification(TABLE, params({ type: "weekly_digest", promotional: true }));
  assert.equal(sendApnsNotification.calls.length, 1, "an opted-in user receives the promotional push");
  assert.equal(optedIn.pushSent, true);
});

test("H: APNs 410 Unregistered and web-push 404/410 delete exactly that device row", async () => {
  table.push(
    iosRow("ios-gone"),
    iosRow("ios-ok"),
    webRow("https://fcm.googleapis.com/fcm/send/w404"),
    webRow("https://fcm.googleapis.com/fcm/send/w410"),
    webRow("https://fcm.googleapis.com/fcm/send/wok"),
  );
  apnsResults.set("ios-gone", { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" });
  webResults.set("https://fcm.googleapis.com/fcm/send/w404", { sent: false, status: 404, error: "web_push_gone" });
  webResults.set("https://fcm.googleapis.com/fcm/send/w410", { sent: false, status: 410, error: "web_push_gone" });

  const result = await createNotification(TABLE, params());
  assert.equal(result.pushSent, true);

  const deletes = sent.filter((c) => c.name === "DeleteCommand");
  assert.deepEqual(
    deletes.map((d) => (d.input.Key as { SK: string }).SK).sort(),
    [
      "DEVICE#https://fcm.googleapis.com/fcm/send/w404",
      "DEVICE#https://fcm.googleapis.com/fcm/send/w410",
      "DEVICE#ios-gone",
    ],
  );
  for (const d of deletes) {
    assert.deepEqual(d.input.Key, { PK, SK: (d.input.Key as { SK: string }).SK });
    assert.equal(d.input.ConditionExpression, "lastSeenAt = :seen", "the delete is conditional on the row read");
    assert.deepEqual(d.input.ExpressionAttributeValues, { ":seen": "2026-09-01T00:00:00.000Z" });
  }
  assert.deepEqual(devices(), ["DEVICE#https://fcm.googleapis.com/fcm/send/wok", "DEVICE#ios-ok"]);
});

test("H: BadDeviceToken, DeviceTokenNotForTopic, timeout and apns_not_configured never delete", async () => {
  table.push(iosRow("bad"), iosRow("topic"), iosRow("timeout"), iosRow("unconfigured"));
  apnsResults.set("bad", { sent: false, status: 400, reason: "BadDeviceToken", error: "BadDeviceToken" });
  apnsResults.set("topic", { sent: false, status: 400, reason: "DeviceTokenNotForTopic", error: "DeviceTokenNotForTopic" });
  apnsResults.set("timeout", { sent: false, error: "apns_timeout" });
  apnsResults.set("unconfigured", { sent: false, error: "apns_not_configured" });

  const result = await createNotification(TABLE, params());
  assert.equal(result.pushSent, false);
  assert.equal(sendApnsNotification.calls.length, 4);
  assert.equal(sent.filter((c) => c.name === "DeleteCommand").length, 0, "no device row may be deleted");
  assert.deepEqual(devices(), ["DEVICE#bad", "DEVICE#timeout", "DEVICE#topic", "DEVICE#unconfigured"]);
});

test("H: a device re-registered between the failed send and the prune survives (conditional delete)", async () => {
  table.push(iosRow("rereg"));
  apnsResults.set("rereg", { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" });
  duringSend = (id) => {
    // The app re-registers the same token (same SK: deviceTokenSk hashes it)
    // while the 410 is in flight: register rewrites the row with a new lastSeenAt.
    const row = table.find((r) => r.SK === `DEVICE#${id}`);
    if (row) {
      table = table.filter((r) => r !== row);
      table.push({ ...row, lastSeenAt: "2026-09-30T18:30:00.500Z" });
    }
  };
  await createNotification(TABLE, params());
  assert.equal(sent.filter((c) => c.name === "DeleteCommand").length, 1, "the prune was attempted");
  assert.deepEqual(devices(), ["DEVICE#rereg"], "the fresh registration was not deleted");
});

test("push stays off unless channels.push === true, and no device is even read", async () => {
  table.push(iosRow("tok-1"));
  notifications = { channels: { inApp: true, email: false } };
  const result = await createNotification(TABLE, params());
  assert.equal(pushCount(), 0);
  assert.equal(result.pushSent, false);
  assert.equal(
    sent.filter((c) => c.name === "QueryCommand" && (c.input.ExpressionAttributeValues as Record<string, unknown>)[":prefix"] === "DEVICE#").length,
    0,
  );
});
