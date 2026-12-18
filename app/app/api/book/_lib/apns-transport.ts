/**
 * APNs transport — the bounded HTTP/2 POST and ES256 provider-token signing,
 * shared by the app's push-service.ts and (Stage 3) the hourly cron.
 *
 * Dependency-free on purpose: only `node:*` and relative dependency-free cores.
 * push-service.ts imports `server-only`, `web-push`, `jose` and `@/` aliases,
 * so it can be neither unit-tested under `tsx --test` nor bundled into the
 * cron (which builds with only `infra/` dependencies installed). This module
 * is both.
 *
 * Bound (CR1-backend-deployability-05, invariant 11): every call settles within
 * APNS_REQUEST_BOUND_MS — one timer covering connect, the response headers and
 * the body — as `{ sent: false, error: "apns_timeout" }`, and the HTTP/2
 * session is destroyed. The base's `apnsPost` had no timer, so a stalled APNs
 * connection held the request (and every later device in the loop) until the
 * server-function timeout.
 *
 * Classification keeps APNs's raw HTTP status and JSON `reason`. Whether a
 * failure means "prune this device" is push-fanout-core's decision
 * (`isDefinitivelyGone`: HTTP 410 only), not this module's.
 */

import * as http2 from "node:http2";
import { createPrivateKey, sign as signDigest } from "node:crypto";

import {
  apnsJwtClaims,
  apnsRequestHeaders,
  buildApnsPayload,
  routeSpecFor,
  type PushMessage,
} from "./push-payload-core";
import type { PushTransportResult } from "./push-fanout-core";

export const APNS_DEFAULT_HOST = "api.push.apple.com";

/** Hard bound on one APNs request: connect + headers + body. At most 10 s. */
export const APNS_REQUEST_BOUND_MS = 8_000;

/**
 * Apple rejects provider tokens older than 1 h and throttles re-issuing faster
 * than ~20 min, so one token is cached and refreshed at ~50 min.
 */
export const APNS_PROVIDER_TOKEN_REFRESH_SECONDS = 50 * 60;

export type ApnsConfig = {
  /** The .p8 key's Key ID (10 chars). */
  keyId: string;
  /** Apple Developer Team ID (10 chars). */
  teamId: string;
  /** The .p8 private key PEM (PKCS#8); literal `\n` escapes are allowed. */
  authKey: string;
  /** App bundle id → `apns-topic`. */
  bundleId: string;
  /** APNs host, e.g. api.push.apple.com or api.sandbox.push.apple.com. */
  host: string;
};

/** Opens an HTTP/2 client session to `authority` (injectable for tests). */
export type ApnsConnect = (authority: string) => http2.ClientHttp2Session;

const defaultConnect: ApnsConnect = (authority) => http2.connect(authority);

/** Normalize a PEM whose newlines were escaped as literal `\n` in SSM/env. */
export function normalizePem(pem: string): string {
  return pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Sign an APNs provider token: a compact ES256 JWS over the claims from
 * push-payload-core's `apnsJwtClaims` (`{alg, kid}` / `{iss, iat}`). JOSE ES256
 * signatures are the raw 64-byte r||s form, hence `dsaEncoding: "ieee-p1363"`
 * (node:crypto's default is DER, which APNs rejects).
 */
export function signApnsProviderToken(params: {
  keyId: string;
  teamId: string;
  authKey: string;
  iatSeconds: number;
}): string {
  const claims = apnsJwtClaims({ keyId: params.keyId, teamId: params.teamId, iatSeconds: params.iatSeconds });
  const signingInput = `${base64UrlJson(claims.header)}.${base64UrlJson(claims.payload)}`;
  const key = createPrivateKey(normalizePem(params.authKey));
  const signature = signDigest("sha256", Buffer.from(signingInput, "utf8"), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

let cachedProviderToken: { token: string; iat: number; keyId: string; teamId: string; authKey: string } | null = null;

/** The cached provider token for this key, re-signed at the refresh interval. */
export function getApnsProviderToken(config: ApnsConfig, nowSeconds: number): string {
  const cached = cachedProviderToken;
  if (
    cached &&
    cached.keyId === config.keyId &&
    cached.teamId === config.teamId &&
    cached.authKey === config.authKey &&
    nowSeconds - cached.iat < APNS_PROVIDER_TOKEN_REFRESH_SECONDS
  ) {
    return cached.token;
  }
  const iat = Math.floor(nowSeconds);
  const token = signApnsProviderToken({ keyId: config.keyId, teamId: config.teamId, authKey: config.authKey, iatSeconds: iat });
  cachedProviderToken = { token, iat, keyId: config.keyId, teamId: config.teamId, authKey: config.authKey };
  return token;
}

export type ApnsPostOutcome =
  | { kind: "response"; status: number; body: string }
  | { kind: "timeout" }
  | { kind: "error"; message: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One bounded HTTP/2 POST. Never rejects: it settles exactly once, as the
 * response, a timeout (session destroyed) or a transport error (session
 * destroyed).
 */
export function apnsPost(params: {
  authority: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  boundMs?: number | undefined;
  connect?: ApnsConnect | undefined;
}): Promise<ApnsPostOutcome> {
  const boundMs = params.boundMs ?? APNS_REQUEST_BOUND_MS;
  const connect = params.connect ?? defaultConnect;
  return new Promise<ApnsPostOutcome>((resolve) => {
    let settled = false;
    let session: http2.ClientHttp2Session | undefined;

    // One timer for the whole exchange, started before connect.
    const timer = setTimeout(() => finish({ kind: "timeout" }), boundMs);

    const finish = (outcome: ApnsPostOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (session) {
        try {
          if (outcome.kind === "response") session.close();
          else session.destroy();
        } catch {
          /* already closed */
        }
      }
      resolve(outcome);
    };

    try {
      session = connect(params.authority);
    } catch (err) {
      finish({ kind: "error", message: errorMessage(err) });
      return;
    }
    session.on("error", (err) => finish({ kind: "error", message: errorMessage(err) }));

    let request: http2.ClientHttp2Stream;
    try {
      request = session.request({ ":method": "POST", ":path": params.path, ...params.headers });
    } catch (err) {
      finish({ kind: "error", message: errorMessage(err) });
      return;
    }
    let status = 0;
    let data = "";
    request.setEncoding("utf8");
    request.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });
    request.on("data", (chunk: string) => {
      data += chunk;
    });
    request.on("end", () => finish({ kind: "response", status, body: data }));
    request.on("error", (err) => finish({ kind: "error", message: errorMessage(err) }));
    request.end(params.body);
  });
}

/** Map an APNs HTTP answer to a transport result, keeping status and reason. */
export function classifyApnsResponse(status: number, bodyText: string): PushTransportResult {
  if (status === 200) return { sent: true, status };
  let reason = "";
  try {
    reason = String((JSON.parse(bodyText) as { reason?: unknown } | null)?.reason ?? "");
  } catch {
    /* non-JSON body */
  }
  return reason
    ? { sent: false, status, reason, error: reason }
    : { sent: false, status, error: `apns_status_${status}` };
}

/**
 * Send one APNs alert: payload and headers from push-payload-core (the
 * documented contract, unchanged), a bearer provider token, one bounded POST.
 * Never throws.
 */
export async function sendApns(params: {
  config: ApnsConfig;
  apnsToken: string;
  message: PushMessage;
  /** Defaults to `https://<config.host>`; tests point it at a local server. */
  authority?: string | undefined;
  boundMs?: number | undefined;
  connect?: ApnsConnect | undefined;
  nowSeconds?: number | undefined;
}): Promise<PushTransportResult> {
  const { config, message } = params;
  let bearer: string;
  try {
    bearer = getApnsProviderToken(config, params.nowSeconds ?? Math.floor(Date.now() / 1000));
  } catch {
    return { sent: false, error: "apns_provider_token_failed" };
  }
  const spec = routeSpecFor(message.type, message.metadata);
  const headers = apnsRequestHeaders({ bundleId: config.bundleId, spec });
  headers["authorization"] = `bearer ${bearer}`;
  const outcome = await apnsPost({
    authority: params.authority ?? `https://${config.host}`,
    path: `/3/device/${params.apnsToken}`,
    headers,
    body: JSON.stringify(buildApnsPayload(message)),
    boundMs: params.boundMs,
    connect: params.connect,
  });
  if (outcome.kind === "timeout") return { sent: false, error: "apns_timeout" };
  if (outcome.kind === "error") return { sent: false, error: "apns_transport_error" };
  return classifyApnsResponse(outcome.status, outcome.body);
}
