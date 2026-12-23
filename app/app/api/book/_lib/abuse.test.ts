import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { installServerOnlyShim } from "@/tests/_lib/server-only-shim";

type AbuseModule = typeof import("./abuse");
type AwsModule = typeof import("@/app/app/api/_lib/aws");

const DEVICE_ID = "3f0c1c5e-7b1d-4b0f-9a55-6a2b7f0e9d11";

let abuse: AbuseModule;
let aws: AwsModule;
let originalSend: AwsModule["ddbDoc"]["send"];

before(async () => {
  const restore = installServerOnlyShim();
  aws = await import("@/app/app/api/_lib/aws");
  abuse = await import("./abuse");
  restore();
  originalSend = aws.ddbDoc.send.bind(aws.ddbDoc);
});

after(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (aws.ddbDoc as any).send = originalSend;
});

type Written = { TransactItems: Array<{ Put: { Item: Record<string, unknown> } }> };

/** Records one event from a reader on a known device and network. */
async function writtenItems(options?: { deviceId?: string }): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (aws.ddbDoc as any).send = async (command: { input: Written }) => {
    for (const entry of command.input.TransactItems) items.push(entry.Put.Item);
    return {};
  };
  const request = new Request("https://example.test/app/api/book/me/onboarding/complete", {
    headers: {
      cookie: `cf_device=${DEVICE_ID}`,
      "user-agent": "ChapterFlow/1.0",
      "x-forwarded-for": "203.0.113.7",
    },
  });
  const result = await abuse.recordRiskSignals(
    "table",
    request,
    { sub: "user-1", emailVerified: true } as Parameters<AbuseModule["recordRiskSignals"]>[2],
    "onboarding_completed",
    options,
  );
  assert.equal(result.deviceId, DEVICE_ID, "the caller still gets the identifier for the cookie");
  return items;
}

test("the device identifier is stored only as a hash", async () => {
  for (const options of [undefined, { deviceId: DEVICE_ID }]) {
    const items = await writtenItems(options);
    assert.ok(items.length >= 2, "at least one event and its erasure pointer were written");
    assert.ok(
      !JSON.stringify(items).includes(DEVICE_ID),
      "no stored row holds the identifier itself",
    );
  }
});

test("a device event is still found by the hash of the identifier", async () => {
  const items = await writtenItems();
  const events = items.filter((item) => item.entity === "BOOK_RISK_EVENT");
  const device = events.find((item) => item.scope === "device");
  assert.equal(
    device?.fingerprint,
    createHash("sha256").update(`device:${DEVICE_ID}`).digest("base64url"),
  );
  assert.equal(device?.userId, "user-1");
});
