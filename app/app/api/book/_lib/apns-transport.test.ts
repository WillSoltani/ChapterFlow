import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as http2 from "node:http2";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, verify as cryptoVerify } from "node:crypto";

import {
  APNS_REQUEST_BOUND_MS,
  apnsPost,
  classifyApnsResponse,
  sendApns,
  signApnsProviderToken,
  type ApnsConfig,
} from "./apns-transport";
import { apnsRequestHeaders, buildApnsPayload, routeSpecFor, type PushMessage } from "./push-payload-core";

// W1-BE-INFRA-IAP, CR1-backend-deployability-05 (invariant 11, target G).
//
// Every server here is a LOCAL HTTP/2 (h2c) or TCP server on 127.0.0.1,
// reached through the transport's injectable `connect`. Nothing reaches APNs.
// Each stall test sets its own node:test `timeout`, so a transport without a
// bound FAILS at that timeout instead of hanging the run, and `after()` tears
// every client session and server down so the process can always exit.

const clientSessions: http2.ClientHttp2Session[] = [];
const closers: Array<() => void> = [];

after(() => {
  for (const session of clientSessions) {
    if (!session.destroyed) session.destroy();
  }
  for (const close of closers) close();
});

function trackingConnect(authority: string) {
  const session = http2.connect(authority);
  // A stalled test server may reset the stream on teardown; never crash on it.
  session.on("error", () => {});
  clientSessions.push(session);
  return session;
}

type StreamHandler = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders, body: string) => void;

/** h2c server on 127.0.0.1; `onStream` receives the fully-read request. */
async function h2Server(onStream: StreamHandler): Promise<string> {
  const server = http2.createServer();
  const serverSessions = new Set<http2.ServerHttp2Session>();
  server.on("session", (s) => {
    serverSessions.add(s);
    s.on("close", () => serverSessions.delete(s));
    s.on("error", () => {});
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (c: string) => {
      body += c;
    });
    stream.on("end", () => onStream(stream, headers, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    for (const s of serverSessions) s.destroy();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** Plain TCP server that accepts and never speaks HTTP/2 (a stalled connect/handshake). */
async function silentTcpServer(): Promise<string> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function config(): ApnsConfig {
  return { keyId: "KEYID12345", teamId: "TEAMID1234", authKey: PEM, bundleId: "ca.chapterflow.ios", host: "unused.invalid" };
}

const MESSAGE: PushMessage = {
  type: "commitment_followup",
  title: "Your commitment",
  body: "How did it go?",
  metadata: { commitmentId: "c-1", bookId: "b-1" },
  badge: 3,
};

test("the APNs bound is at most 10 seconds", () => {
  assert.ok(APNS_REQUEST_BOUND_MS > 0 && APNS_REQUEST_BOUND_MS <= 10_000, `bound=${APNS_REQUEST_BOUND_MS}`);
});

test("G: a stalled APNs stream settles as apns_timeout within the bound and destroys the session", { timeout: 5_000 }, async () => {
  // Accepts the request and never answers: no headers, no body.
  const authority = await h2Server(() => {});
  let used: http2.ClientHttp2Session | undefined;
  const started = Date.now();
  const result = await sendApns({
    config: config(),
    apnsToken: "ab".repeat(32),
    message: MESSAGE,
    authority,
    boundMs: 300,
    connect: (a) => (used = trackingConnect(a)),
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { sent: false, error: "apns_timeout" });
  assert.ok(elapsed >= 280 && elapsed < 2_000, `settled at the bound (took ${elapsed} ms)`);
  assert.ok(used, "the injected connect was used");
  assert.equal(used.destroyed, true, "the HTTP/2 session is destroyed on timeout");
});

test("G: headers sent but the body never ends still settles as apns_timeout", { timeout: 5_000 }, async () => {
  const authority = await h2Server((stream) => {
    stream.respond({ ":status": 200 });
    stream.write("{");
  });
  let used: http2.ClientHttp2Session | undefined;
  const result = await apnsPost({
    authority,
    path: "/3/device/x",
    headers: {},
    body: "{}",
    boundMs: 300,
    connect: (a) => (used = trackingConnect(a)),
  });
  assert.deepEqual(result, { kind: "timeout" });
  assert.equal(used?.destroyed, true);
});

test("G: a peer that never completes the HTTP/2 handshake settles as a timeout (the bound covers connect)", { timeout: 5_000 }, async () => {
  const authority = await silentTcpServer();
  let used: http2.ClientHttp2Session | undefined;
  const result = await apnsPost({
    authority,
    path: "/3/device/x",
    headers: {},
    body: "{}",
    boundMs: 300,
    connect: (a) => (used = trackingConnect(a)),
  });
  assert.deepEqual(result, { kind: "timeout" });
  assert.equal(used?.destroyed, true);
});

test("a normal 200 answer is sent, with the push-payload-core body and headers and a bearer provider token", { timeout: 5_000 }, async () => {
  let seen: { headers: http2.IncomingHttpHeaders; body: string } | undefined;
  const authority = await h2Server((stream, headers, body) => {
    seen = { headers, body };
    stream.respond({ ":status": 200 });
    stream.end();
  });
  const token = "cd".repeat(32);
  const result = await sendApns({ config: config(), apnsToken: token, message: MESSAGE, authority, connect: trackingConnect });
  assert.deepEqual(result, { sent: true, status: 200 });
  assert.ok(seen);
  assert.equal(seen.headers[":method"], "POST");
  assert.equal(seen.headers[":path"], `/3/device/${token}`);
  assert.deepEqual(JSON.parse(seen.body), buildApnsPayload(MESSAGE), "payload is exactly buildApnsPayload's");
  const expectedHeaders = apnsRequestHeaders({ bundleId: "ca.chapterflow.ios", spec: routeSpecFor(MESSAGE.type, MESSAGE.metadata) });
  for (const [name, value] of Object.entries(expectedHeaders)) {
    assert.equal(seen.headers[name], value, `header ${name}`);
  }
  assert.match(String(seen.headers.authorization), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
});

test("APNs 410 Unregistered and 400 BadDeviceToken are reported with status and reason", { timeout: 5_000 }, async () => {
  const answers: Array<[number, string]> = [
    [410, JSON.stringify({ reason: "Unregistered", timestamp: 1 })],
    [400, JSON.stringify({ reason: "BadDeviceToken" })],
  ];
  const authority = await h2Server((stream) => {
    const [status, body] = answers.shift() ?? [500, ""];
    stream.respond({ ":status": status });
    stream.end(body);
  });
  const gone = await sendApns({ config: config(), apnsToken: "ef".repeat(32), message: MESSAGE, authority, connect: trackingConnect });
  assert.deepEqual(gone, { sent: false, status: 410, reason: "Unregistered", error: "Unregistered" });
  const bad = await sendApns({ config: config(), apnsToken: "ef".repeat(32), message: MESSAGE, authority, connect: trackingConnect });
  assert.deepEqual(bad, { sent: false, status: 400, reason: "BadDeviceToken", error: "BadDeviceToken" });
});

test("classifyApnsResponse keeps the raw status and reason and never folds BadDeviceToken into 'gone'", () => {
  assert.deepEqual(classifyApnsResponse(200, ""), { sent: true, status: 200 });
  assert.deepEqual(classifyApnsResponse(400, JSON.stringify({ reason: "DeviceTokenNotForTopic" })), {
    sent: false,
    status: 400,
    reason: "DeviceTokenNotForTopic",
    error: "DeviceTokenNotForTopic",
  });
  assert.deepEqual(classifyApnsResponse(503, "not json"), { sent: false, status: 503, error: "apns_status_503" });
  const bad = classifyApnsResponse(400, JSON.stringify({ reason: "BadDeviceToken" })) as Record<string, unknown>;
  assert.equal("expired" in bad, false, "no transport-level 'expired' verdict: pruning is push-fanout-core's decision");
});

test("a connection error settles without throwing", { timeout: 5_000 }, async () => {
  // Port 1 on loopback refuses immediately.
  const result = await sendApns({
    config: config(),
    apnsToken: "ab".repeat(32),
    message: MESSAGE,
    authority: "http://127.0.0.1:1",
    connect: trackingConnect,
  });
  assert.equal(result.sent, false);
  assert.equal(result.error, "apns_transport_error");
});

test("an unusable signing key settles as apns_provider_token_failed without a network call", async () => {
  let connected = false;
  const result = await sendApns({
    config: { ...config(), keyId: "OTHERKEY01", authKey: "not a pem" },
    apnsToken: "ab".repeat(32),
    message: MESSAGE,
    connect: (a) => {
      connected = true;
      return trackingConnect(a);
    },
  });
  assert.deepEqual(result, { sent: false, error: "apns_provider_token_failed" });
  assert.equal(connected, false);
});

// ─── ES256 provider token via node:crypto ────────────────────────────────────

test("signApnsProviderToken emits an ES256 JWT (kid, iss, iat) whose raw P-1363 signature verifies", async () => {
  const jwt = signApnsProviderToken({ keyId: "KEYID12345", teamId: "TEAMID1234", authKey: PEM, iatSeconds: 1_790_000_000 });
  const [h = "", p = "", s = ""] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString("utf8")), { alg: "ES256", kid: "KEYID12345" });
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url").toString("utf8")), { iss: "TEAMID1234", iat: 1_790_000_000 });
  const signature = Buffer.from(s, "base64url");
  assert.equal(signature.length, 64, "ES256 JWS signatures are the 64-byte r||s form, not DER");
  assert.ok(
    cryptoVerify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature),
    "the signature verifies against the public key",
  );
  // Cross-check with the JOSE library the app used before this module existed.
  const { importSPKI, jwtVerify } = await import("jose");
  const spki = publicKey.export({ type: "spki", format: "pem" }).toString();
  const verified = await jwtVerify(jwt, await importSPKI(spki, "ES256"), { currentDate: new Date(1_790_000_000 * 1000) });
  assert.equal(verified.payload.iss, "TEAMID1234");
});

test("signApnsProviderToken accepts a PEM whose newlines were escaped as literal \\n (SSM)", () => {
  const escaped = PEM.replace(/\n/g, "\\n");
  const jwt = signApnsProviderToken({ keyId: "K", teamId: "T", authKey: escaped, iatSeconds: 1 });
  assert.equal(jwt.split(".").length, 3);
});
