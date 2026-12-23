// Cron push (W1-BE-INFRA-IAP Stage 3, CR1-backend-deployability-03).
//
// The hourly cron writes an in-app row for five nudges; these tests pin that it
// now also PUSHES each one to the user's devices, through the shared gate
// (app/app/api/book/_lib/push-fanout-core.ts) and the shared payload builder
// (push-payload-core.ts), never APNs for the types the iOS app schedules
// locally, and that its APNs/VAPID config comes from SSM under its prefix.
//
// Everything is faked: DynamoDB and SSM through aws-sdk-client-mock (as
// weekly-digest.test.ts does), the two transports through the pusher's
// injectable senders, and, for the payload-parity test, a local HTTP/2 server
// on 127.0.0.1 reached by the REAL APNs transport. Nothing reaches AWS, APNs or
// a browser push service.

import { test, before, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import * as http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  buildApnsPayload,
  buildWebPushPayload,
  routeSpecFor,
  type PushMessage,
} from "../../../app/app/api/book/_lib/push-payload-core";
import type { PushTransportResult } from "../../../app/app/api/book/_lib/push-fanout-core";
import {
  CRON_PUSH_SSM_PARAMETER_NAMES,
  IOS_LOCALLY_SCHEDULED_NOTIFICATION_TYPES,
  type CronPushTransports,
} from "./cron-push";

const TABLE = "ChapterFlowAppTest";
const PREFIX = "/chapterflow/test";
process.env.BOOK_TABLE_NAME = TABLE;
process.env.SSM_PARAMETER_PREFIX = PREFIX;
process.env.BOOK_ENABLE_COMMITMENT_FOLLOWUP = "true";

const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESv2Client);
const ssmMock = mockClient(SSMClient);

type CronModule = typeof import("../reading-reminder-cron");
let cron: CronModule;

before(async () => {
  cron = await import("../reading-reminder-cron");
});

// ── Clock: Sunday 2024-01-07 20:30 UTC ─────────────────────────────────────
// Sunday so the weekly digest runs; 20:xx so a "20:00" UTC reminder is due and
// a UTC streak is inside its last 8 hours (4 h left).
const RealDate = Date;
function pinDate(iso: string) {
  const fixedMs = RealDate.parse(iso);
  class FixedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(fixedMs);
      } else {
        // @ts-expect-error forward ctor args to the real Date
        super(...args);
      }
    }
    static now() {
      return fixedMs;
    }
  }
  global.Date = FixedDate as unknown as DateConstructor;
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const APNS_AUTH_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

type ParamMap = Record<string, string>;
const FULL_PUSH_CONFIG: ParamMap = {
  APNS_KEY_ID: "KEYID12345",
  APNS_TEAM_ID: "TEAMID1234",
  APNS_AUTH_KEY: APNS_AUTH_KEY_PEM,
  APNS_BUNDLE_ID: "ca.chapterflow.app",
  VAPID_PUBLIC_KEY: "BPublicVapidKeyForTests",
  VAPID_PRIVATE_KEY: "privateVapidKeyForTests",
};

function mockSsm(params: ParamMap) {
  ssmMock.on(GetParametersCommand).callsFake(async (input: { Names?: string[] }) => {
    const names = input.Names ?? [];
    return {
      Parameters: names
        .filter((n) => n.startsWith(`${PREFIX}/`) && params[n.slice(PREFIX.length + 1)] !== undefined)
        .map((n) => ({ Name: n, Value: params[n.slice(PREFIX.length + 1)] })),
      InvalidParameters: names.filter(
        (n) => !(n.startsWith(`${PREFIX}/`) && params[n.slice(PREFIX.length + 1)] !== undefined),
      ),
    };
  });
}

const IOS_DEVICE = {
  SK: "DEVICE#ios-1",
  platform: "ios",
  apnsToken: "a1b2c3ios",
  lastSeenAt: "2024-01-01T00:00:00.000Z",
};
const WEB_DEVICE = {
  SK: "DEVICE#web-1",
  platform: "web",
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
  keys: { p256dh: "p256dh-key", auth: "auth-key" },
  lastSeenAt: "2024-01-02T00:00:00.000Z",
};

/** Every nudge off; each test turns on exactly the one it exercises. */
function settingsWith(overrides: Record<string, unknown>) {
  return {
    notifications: {
      channels: { push: true, email: false },
      readingReminderEnabled: false,
      streakReminderEnabled: false,
      weeklyDigestEnabled: false,
      welcomeBackEnabled: false,
      ...overrides,
    },
  };
}

type World = {
  userId: string;
  settings: Record<string, unknown>;
  streak?: Record<string, unknown>;
  devices?: Array<Record<string, unknown>>;
  commitments?: Array<Record<string, unknown>>;
  failNotifWrite?: boolean;
  /** The stored account status; absent means an active account. */
  accountStatus?: string;
};

type Recorded = {
  /** Every row written, whatever its kind. */
  writes: number;
  notifWrites: Array<Record<string, unknown>>;
  deviceQueries: string[];
  deletes: Array<Record<string, unknown>>;
};

function mockWorld(world: World): Recorded {
  const pk = `BOOKUSER#${world.userId}`;
  const rec: Recorded = { writes: 0, notifWrites: [], deviceQueries: [], deletes: [] };
  ddbMock.on(ScanCommand).resolves({
    Items: [{ PK: pk, userId: world.userId, settings: world.settings }],
  });
  ddbMock.on(BatchGetCommand).resolves({
    Responses: { [TABLE]: [{ PK: pk, SK: "PROFILE", displayName: "Ada" }] },
  });
  ddbMock.on(GetCommand).callsFake(async (input: { Key: { SK: string } }) => {
    const sk = input.Key.SK;
    if (sk === "STREAK") return { Item: world.streak };
    if (sk === "PROFILE") return { Item: { displayName: "Ada" } };
    if (sk === "ENGAGEMENT") return { Item: { points: 5 } };
    if (sk === "ACCOUNT_STATUS" && world.accountStatus) return { Item: { status: world.accountStatus } };
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(async (input: { ExpressionAttributeValues: Record<string, string> }) => {
    const prefix = input.ExpressionAttributeValues[":prefix"];
    if (prefix === "DEVICE#") {
      rec.deviceQueries.push(input.ExpressionAttributeValues[":pk"] ?? "");
      return { Items: (world.devices ?? []).map((d) => ({ PK: pk, ...d })) };
    }
    if (prefix === "COMMITMENT#") return { Items: world.commitments ?? [] };
    return { Items: [] };
  });
  const recordNotif = async (item: Record<string, unknown>) => {
    if (world.failNotifWrite) throw new Error("ddb down");
    rec.notifWrites.push(item);
    return {};
  };
  ddbMock.on(PutCommand).callsFake(async (input: { Item: Record<string, unknown> }) => {
    rec.writes += 1;
    if (String(input.Item.SK).startsWith("NOTIF#")) return recordNotif(input.Item);
    return {};
  });
  ddbMock.on(UpdateCommand).callsFake(
    async (input: { Key: { SK: string }; ExpressionAttributeValues: Record<string, unknown> }) => {
      rec.writes += 1;
      if (String(input.Key.SK).startsWith("NOTIF#")) {
        const v = input.ExpressionAttributeValues;
        return recordNotif({ SK: input.Key.SK, type: v[":type"], title: v[":title"], body: v[":body"] });
      }
      return {};
    },
  );
  ddbMock.on(DeleteCommand).callsFake(async (input: Record<string, unknown>) => {
    rec.deletes.push(input);
    return {};
  });
  return rec;
}

type ApnsCall = { apnsToken: string; message: PushMessage };
type WebCall = { endpoint: string; payload: string; options: Record<string, unknown> };

function fakeTransports(opts: {
  apnsResult?: PushTransportResult;
  webError?: { statusCode: number };
} = {}) {
  const apns: ApnsCall[] = [];
  const web: WebCall[] = [];
  const transports: CronPushTransports = {
    sendApns: async (_config, apnsToken, message) => {
      apns.push({ apnsToken, message });
      return opts.apnsResult ?? { sent: true, status: 200 };
    },
    webPushSend: async (subscription, payload, options) => {
      web.push({ endpoint: subscription.endpoint, payload: String(payload), options: { ...(options ?? {}) } });
      if (opts.webError) throw Object.assign(new Error("push service said no"), opts.webError);
      return { statusCode: 201, body: "", headers: {} };
    },
  };
  return { apns, web, transports };
}

beforeEach(() => {
  ddbMock.reset();
  sesMock.reset();
  ssmMock.reset();
  pinDate("2024-01-07T20:30:00.000Z");
});

afterEach(() => {
  global.Date = RealDate;
});

// One scenario per nudge, each driven through the cron's handler entry so the
// handler → sub-handler → pusher wiring is what is under test.
const NUDGES = {
  reading_reminder: (): World => ({
    userId: "u-reminder",
    settings: settingsWith({ readingReminderEnabled: true, reminderTimeLocal: "20:00", reminderTimezone: "UTC" }),
  }),
  streak_at_risk: (): World => ({
    userId: "u-streak",
    settings: settingsWith({ streakReminderEnabled: true }),
    streak: { currentStreak: 5, lastActiveDate: "2024-01-06", lastActiveTimezone: "UTC" },
  }),
  weekly_digest: (): World => ({
    userId: "u-digest",
    settings: settingsWith({ weeklyDigestEnabled: true }),
  }),
  welcome_back_nudge: (): World => ({
    userId: "u-welcome",
    settings: settingsWith({ welcomeBackEnabled: true }),
    streak: { currentStreak: 0, lastActiveDate: "2023-12-20" },
  }),
  commitment_followup: (): World => ({
    userId: "u-commit",
    settings: settingsWith({}),
    commitments: [
      {
        commitmentId: "c-1",
        bookId: "book-1",
        chapterNumber: 2,
        ifThenPlan: "If I open my laptop, then I read one page first",
        status: "active",
        followUpDate: "2024-01-05T09:00:00.000Z",
        notificationSentAt: null,
      },
    ],
  }),
} as const;

type NudgeType = keyof typeof NUDGES;
const NUDGE_TYPES = Object.keys(NUDGES) as NudgeType[];
const IOS_LOCAL = new Set<string>(["reading_reminder", "streak_at_risk", "commitment_followup"]);

async function runNudge(type: NudgeType, extra: Partial<World> = {}, transportOpts = {}) {
  const world = { ...NUDGES[type](), devices: [IOS_DEVICE, WEB_DEVICE], ...extra };
  const rec = mockWorld(world);
  mockSsm(FULL_PUSH_CONFIG);
  const t = fakeTransports(transportOpts);
  const result = await cron.runReminderCron({ pushTransports: t.transports });
  return { world, rec, t, result };
}

// ── C: every sub-handler pushes ─────────────────────────────────────────────

for (const type of NUDGE_TYPES) {
  test(`C: ${type} pushes to a push-enabled user's devices`, async () => {
    const { world, rec, t } = await runNudge(type);
    const inApp = rec.notifWrites.filter((w) => w.type === type);
    assert.equal(inApp.length, 1, `the cron wrote exactly one ${type} in-app row`);
    assert.deepEqual(rec.deviceQueries, [`BOOKUSER#${world.userId}`], "the push read this user's DEVICE# rows");

    const webForType = t.web.filter((c) => JSON.parse(c.payload).type === type);
    assert.equal(webForType.length, 1, `${type} was pushed to the web device`);
    assert.equal(webForType[0]?.endpoint, WEB_DEVICE.endpoint);
    const webBody = JSON.parse(webForType[0]?.payload ?? "{}");
    assert.equal(webBody.title, inApp[0]?.title, "the push carries the in-app row's title");
    assert.equal(webBody.body, inApp[0]?.body, "the push carries the in-app row's body");

    if (!IOS_LOCAL.has(type)) {
      const apnsForType = t.apns.filter((c) => c.message.type === type);
      assert.equal(apnsForType.length, 1, `${type} was pushed to the iOS device`);
      assert.equal(apnsForType[0]?.apnsToken, IOS_DEVICE.apnsToken);
      assert.equal(apnsForType[0]?.message.title, inApp[0]?.title);
    }
  });
}

// The run reads its list of readers first and works through it for minutes. An
// account that is deleted meanwhile must get nothing: no row, no push, no email.
for (const type of NUDGE_TYPES) {
  test(`C: ${type} writes and sends nothing for an account that was deleted`, async () => {
    const { rec, t } = await runNudge(type, { accountStatus: "deleted" });
    assert.equal(rec.writes, 0, "no in-app row and no marker in the erased account");
    assert.equal(t.apns.length + t.web.length, 0);
    assert.equal(sesMock.calls().length, 0);
  });
}

test("C: a push is attempted only after the in-app row was written (a failed write pushes nothing)", async () => {
  const { t, rec } = await runNudge("weekly_digest", { failNotifWrite: true });
  assert.equal(rec.notifWrites.length, 0);
  assert.equal(t.apns.length + t.web.length, 0, "no push without the in-app row");
  assert.equal(rec.deviceQueries.length, 0, "no device read either");
});

test("C: push channel off → the in-app row is written, nothing is pushed", async () => {
  const world = NUDGES.weekly_digest();
  const settings = settingsWith({ weeklyDigestEnabled: true, channels: { push: false, email: false } });
  const { t, rec } = await runNudge("weekly_digest", { settings, userId: world.userId });
  assert.equal(rec.notifWrites.length, 1, "the in-app row is unchanged");
  assert.equal(t.apns.length + t.web.length, 0);
});

test("C: quiet hours in the user's zone suppress the cron push but not the in-app row", async () => {
  const settings = settingsWith({
    weeklyDigestEnabled: true,
    quietHoursEnabled: true,
    quietHoursStart: "20:00",
    quietHoursEnd: "08:00",
    reminderTimezone: "UTC",
  });
  const { t, rec, result } = await runNudge("weekly_digest", { settings });
  assert.equal(rec.notifWrites.length, 1, "the in-app row is still written");
  assert.equal(t.apns.length + t.web.length, 0, "20:30 UTC is inside 20:00-08:00");
  assert.equal(result.push.userSkips.quiet_hours, 1, "counted as a quiet-hours skip");
});

// ── D: the iOS local-type exclusion ─────────────────────────────────────────

test("D: the iOS locally scheduled set is exactly reading_reminder, streak_at_risk, commitment_followup", () => {
  assert.deepEqual(
    [...IOS_LOCALLY_SCHEDULED_NOTIFICATION_TYPES].sort(),
    ["commitment_followup", "reading_reminder", "streak_at_risk"],
  );
});

for (const type of ["reading_reminder", "streak_at_risk", "commitment_followup"] as const) {
  test(`D: cron never sends APNs for ${type}, and still sends it to web rows`, async () => {
    const { t, result } = await runNudge(type);
    assert.equal(
      t.apns.filter((c) => c.message.type === type).length,
      0,
      `${type} is scheduled locally by the iOS app, so the cron must not APNs it`,
    );
    assert.equal(
      t.web.filter((c) => JSON.parse(c.payload).type === type).length,
      1,
      `${type} still reaches the web device`,
    );
    assert.equal(result.push.deviceSkips.local_type_excluded, 1, "the excluded iOS row is counted");
  });
}

for (const type of ["weekly_digest", "welcome_back_nudge"] as const) {
  test(`D: ${type} is not locally scheduled on iOS, so it still goes to APNs`, async () => {
    const { t } = await runNudge(type);
    assert.equal(t.apns.filter((c) => c.message.type === type).length, 1);
  });
}

// ── E: payload parity with push-payload-core ────────────────────────────────

type CapturedApns = { headers: http2.IncomingHttpHeaders; body: string; path: string };

async function localApnsServer(): Promise<{ authority: string; captured: CapturedApns[]; close: () => Promise<void> }> {
  const captured: CapturedApns[] = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      captured.push({ headers, body, path: String(headers[":path"]) });
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    authority: `http://127.0.0.1:${port}`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let apnsServer: Awaited<ReturnType<typeof localApnsServer>> | undefined;
after(async () => {
  await apnsServer?.close();
});

test("E: cron APNs and web-push bodies equal buildApnsPayload/buildWebPushPayload for the same message", async () => {
  apnsServer = await localApnsServer();
  const world = { ...NUDGES.commitment_followup(), devices: [IOS_DEVICE, WEB_DEVICE] };
  // commitment_followup is iOS-local, so use the digest for the APNs half and the
  // follow-up (metadata-bearing route) for the web half, in one run.
  const digest = NUDGES.weekly_digest();
  world.settings = settingsWith({ weeklyDigestEnabled: true });
  world.userId = digest.userId;
  const rec = mockWorld(world);
  mockSsm(FULL_PUSH_CONFIG);
  const web: WebCall[] = [];
  await cron.runReminderCron({
    pushTransports: {
      // The REAL APNs transport (signing, headers, body), pointed at 127.0.0.1.
      apnsAuthority: apnsServer.authority,
      webPushSend: async (subscription, payload, options) => {
        web.push({ endpoint: subscription.endpoint, payload: String(payload), options: { ...(options ?? {}) } });
        return { statusCode: 201, body: "", headers: {} };
      },
    },
  });

  const messageFor = (type: string): PushMessage => {
    const row = rec.notifWrites.find((w) => w.type === type);
    assert.ok(row, `an in-app ${type} row was written`);
    return {
      type,
      title: String(row.title),
      body: String(row.body),
      metadata: row.metadata as Record<string, unknown> | undefined,
    };
  };

  // APNs: the exact bytes on the wire.
  assert.equal(apnsServer.captured.length, 1, "one APNs request (the digest; the follow-up is iOS-local)");
  const sent = apnsServer.captured[0]!;
  const digestMsg = messageFor("weekly_digest");
  assert.equal(sent.body, JSON.stringify(buildApnsPayload(digestMsg)));
  assert.equal(sent.path, `/3/device/${IOS_DEVICE.apnsToken}`);
  assert.equal(sent.headers["apns-topic"], FULL_PUSH_CONFIG.APNS_BUNDLE_ID);
  assert.equal(sent.headers["apns-push-type"], "alert");
  assert.match(String(sent.headers.authorization), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);

  // Web-push: the exact plaintext handed to web-push, and its Topic.
  for (const type of ["weekly_digest", "commitment_followup"]) {
    const msg = messageFor(type);
    const call = web.find((c) => JSON.parse(c.payload).type === type);
    assert.ok(call, `${type} went to web-push`);
    assert.equal(call.payload, JSON.stringify(buildWebPushPayload(msg)));
    assert.equal(call.options.topic, routeSpecFor(msg.type, msg.metadata).collapseId);
    const vapid = call.options.vapidDetails as Record<string, string> | undefined;
    assert.equal(vapid?.publicKey, FULL_PUSH_CONFIG.VAPID_PUBLIC_KEY);
    assert.equal(vapid?.privateKey, FULL_PUSH_CONFIG.VAPID_PRIVATE_KEY);
    assert.equal(typeof call.options.timeout, "number", "the web-push socket is bounded");
  }
  const followup = JSON.parse(web.find((c) => JSON.parse(c.payload).type === "commitment_followup")!.payload);
  assert.equal(followup.route, "chapterflow://commitments/c-1", "metadata reaches the shared route builder");
});

// ── Config (invariant 12) ───────────────────────────────────────────────────

test("config: the cron reads exactly the push-service APNS_* and VAPID_* names under its SSM prefix, once per run, decrypted", async () => {
  await runNudge("weekly_digest");
  const calls = ssmMock.commandCalls(GetParametersCommand);
  assert.equal(calls.length, 1, "one SSM read per run, never per user");
  const input = calls[0]!.args[0].input;
  assert.equal(input.WithDecryption, true);
  assert.deepEqual(
    [...(input.Names ?? [])].sort(),
    [...CRON_PUSH_SSM_PARAMETER_NAMES].map((n) => `${PREFIX}/${n}`).sort(),
  );
  assert.deepEqual([...CRON_PUSH_SSM_PARAMETER_NAMES].sort(), [
    "APNS_AUTH_KEY",
    "APNS_BUNDLE_ID",
    "APNS_HOST",
    "APNS_KEY_ID",
    "APNS_TEAM_ID",
    "VAPID_PRIVATE_KEY",
    "VAPID_PUBLIC_KEY",
  ]);
});

test("config: with no APNs or VAPID config the cron writes the in-app row as before, sends nothing, and counts the skip", async () => {
  const world = { ...NUDGES.weekly_digest(), devices: [IOS_DEVICE, WEB_DEVICE] };
  const rec = mockWorld(world);
  mockSsm({});
  const t = fakeTransports();
  const result = await cron.runReminderCron({ pushTransports: t.transports });
  assert.equal(rec.notifWrites.length, 1, "in-app unchanged");
  assert.equal(t.apns.length + t.web.length, 0);
  assert.equal(rec.deviceQueries.length, 0, "no device read when no channel is configured");
  assert.equal(result.push.channelsUnconfigured, 1, "the skipped push is counted");
  assert.equal(ssmMock.commandCalls(GetParametersCommand).length, 1, "config is read once, never retried");
});

test("config: APNs configured, VAPID missing → iOS rows are sent, web rows are counted web_push_not_configured", async () => {
  const world = { ...NUDGES.weekly_digest(), devices: [IOS_DEVICE, WEB_DEVICE] };
  const rec = mockWorld(world);
  const apnsOnly = { ...FULL_PUSH_CONFIG };
  delete apnsOnly.VAPID_PUBLIC_KEY;
  delete apnsOnly.VAPID_PRIVATE_KEY;
  mockSsm(apnsOnly);
  const t = fakeTransports();
  const result = await cron.runReminderCron({ pushTransports: t.transports });
  assert.equal(t.apns.length, 1);
  assert.equal(t.web.length, 0);
  assert.equal(result.push.failed.web_push_not_configured, 1);
  assert.equal(rec.deletes.length, 0, "an unconfigured channel never prunes");
});

test("config: an SSM read failure is unknown, not empty: nothing is pushed and it is counted as unavailable", async () => {
  const world = { ...NUDGES.weekly_digest(), devices: [IOS_DEVICE, WEB_DEVICE] };
  const rec = mockWorld(world);
  ssmMock.on(GetParametersCommand).rejects(new Error("ssm throttled"));
  const t = fakeTransports();
  const result = await cron.runReminderCron({ pushTransports: t.transports });
  assert.equal(rec.notifWrites.length, 1, "in-app unchanged");
  assert.equal(t.apns.length + t.web.length, 0);
  assert.equal(result.push.config.apns, "unavailable");
  assert.equal(result.push.config.webPush, "unavailable");
});

// ── Pruning (invariant 10, same rule as the app path) ───────────────────────

test("H(cron): APNs 410 Unregistered deletes exactly that device row, conditional on the lastSeenAt read", async () => {
  const { rec } = await runNudge("weekly_digest", {}, {
    apnsResult: { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" },
  });
  assert.equal(rec.deletes.length, 1);
  const del = rec.deletes[0] as { Key: Record<string, string>; ConditionExpression: string; ExpressionAttributeValues: Record<string, string> };
  assert.deepEqual(del.Key, { PK: "BOOKUSER#u-digest", SK: IOS_DEVICE.SK });
  assert.equal(del.ConditionExpression, "lastSeenAt = :seen");
  assert.equal(del.ExpressionAttributeValues[":seen"], IOS_DEVICE.lastSeenAt);
});

test("H(cron): web-push 410 deletes exactly the web row", async () => {
  const { rec } = await runNudge("weekly_digest", {}, { webError: { statusCode: 410 } });
  assert.equal(rec.deletes.length, 1);
  assert.deepEqual((rec.deletes[0] as { Key: unknown }).Key, { PK: "BOOKUSER#u-digest", SK: WEB_DEVICE.SK });
});

test("H(cron): BadDeviceToken and DeviceTokenNotForTopic never delete", async () => {
  for (const reason of ["BadDeviceToken", "DeviceTokenNotForTopic"]) {
    ddbMock.reset();
    const { rec, result } = await runNudge("weekly_digest", {}, {
      apnsResult: { sent: false, status: 400, reason, error: reason },
    });
    assert.equal(rec.deletes.length, 0, `${reason} must not prune`);
    assert.equal(result.push.failed[reason], 1, `${reason} is counted`);
  }
});

test("web-push: an endpoint outside the push-service allowlist is refused (SSRF guard, same as the app path)", async () => {
  const evil = { ...WEB_DEVICE, endpoint: "http://169.254.169.254/latest/meta-data" };
  const { t, result } = await runNudge("weekly_digest", { devices: [evil] });
  assert.equal(t.web.length, 0);
  assert.equal(result.push.failed.endpoint_not_allowed, 1);
});
