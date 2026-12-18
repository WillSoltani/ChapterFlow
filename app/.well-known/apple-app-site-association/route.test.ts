import { test } from "node:test";
import assert from "node:assert/strict";
import { GET } from "./route";
import {
  DEFAULT_IOS_BUNDLE_ID,
  IOS_UNIVERSAL_LINK_PATHS,
} from "@/app/_lib/apple-app-site-association";

// A real route-handler test: invokes the Next.js GET handler in-process and
// asserts the AASA contract Apple depends on — JSON shape, content-type, and
// that the response is a direct 200 (never a redirect).
//
// W2-BE-WEB-LEGAL (CL-056): the route now fails closed. It serves the document
// only for a valid 10-character Team ID and a well-formed bundle id; otherwise
// it is a 404 with `cache-control: no-store`. The tests that exercise the 200
// path therefore set a valid Team ID (saved and restored like the env test at
// the bottom) instead of relying on the ambient env, which has none.

const VALID_TEAM_ID = "ABCDE12345";

async function withAppleEnv<T>(
  teamId: string | undefined,
  bundleId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const savedTeam = process.env.IOS_APP_TEAM_ID;
  const savedBundle = process.env.IOS_APP_BUNDLE_ID;
  if (teamId === undefined) delete process.env.IOS_APP_TEAM_ID;
  else process.env.IOS_APP_TEAM_ID = teamId;
  if (bundleId === undefined) delete process.env.IOS_APP_BUNDLE_ID;
  else process.env.IOS_APP_BUNDLE_ID = bundleId;
  try {
    return await run();
  } finally {
    if (savedTeam === undefined) delete process.env.IOS_APP_TEAM_ID;
    else process.env.IOS_APP_TEAM_ID = savedTeam;
    if (savedBundle === undefined) delete process.env.IOS_APP_BUNDLE_ID;
    else process.env.IOS_APP_BUNDLE_ID = savedBundle;
  }
}

test("GET /.well-known/apple-app-site-association is a direct 200 (no redirect)", async () => {
  await withAppleEnv(VALID_TEAM_ID, undefined, async () => {
    const res = await GET();
    assert.equal(res.status, 200);
    assert.ok(res.status < 300 || res.status >= 400, "must not be a 3xx redirect");
    assert.equal(res.headers.get("location"), null); // no redirect target
  });
});

test("serves application/json with a cache-control header", async () => {
  await withAppleEnv(VALID_TEAM_ID, undefined, async () => {
    const res = await GET();
    const contentType = res.headers.get("content-type") ?? "";
    assert.ok(
      contentType.includes("application/json"),
      `expected application/json, got "${contentType}"`,
    );
    assert.ok(
      (res.headers.get("cache-control") ?? "").includes("max-age"),
      "AASA should be cacheable",
    );
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600, s-maxage=3600");
  });
});

// Intended behaviour change (CL-056): the base test here pinned a 200 document
// carrying the placeholder Team ID `TEAMID`. A placeholder document claims links
// no signed app can handle, so the route now refuses to serve one.
const REJECTED: Array<[string, string | undefined, string | undefined]> = [
  ["unset Team ID", undefined, undefined],
  ["empty Team ID", "", undefined],
  ["the TEAMID placeholder", "TEAMID", undefined],
  ["a short Team ID", "ABCDE1234", undefined],
  ["a lowercase Team ID", "abcde12345", undefined],
  ["a malformed bundle id", VALID_TEAM_ID, "chapterflow"],
  ["a malformed bundle id with bad characters", VALID_TEAM_ID, "com.chapter_flow/ios"],
];

test("unset, placeholder, short or lowercase Team ID and a malformed bundle id serve 404 no-store without applinks", async () => {
  for (const [label, teamId, bundleId] of REJECTED) {
    await withAppleEnv(teamId, bundleId, async () => {
      const res = await GET();
      assert.equal(res.status, 404, `${label}: status`);
      assert.equal(res.headers.get("location"), null, `${label}: no redirect`);
      assert.equal(res.headers.get("cache-control"), "no-store", `${label}: cache-control`);
      const text = await res.text();
      assert.doesNotMatch(text, /applinks/, `${label}: body must not carry applinks`);
      assert.doesNotMatch(text, /webcredentials/, `${label}: body must not carry webcredentials`);
      assert.doesNotMatch(text, /TEAMID/, `${label}: body must not carry the placeholder`);
    });
  }
});

test("body has the applinks + webcredentials shape with matching appID and paths", async () => {
  await withAppleEnv(VALID_TEAM_ID, undefined, async () => {
    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    const expectedAppId = `${VALID_TEAM_ID}.${DEFAULT_IOS_BUNDLE_ID}`;

    // applinks
    assert.deepEqual(body.applinks.apps, []);
    assert.equal(body.applinks.details.length, 1);
    const detail = body.applinks.details[0];
    assert.equal(detail.appID, expectedAppId);
    assert.deepEqual(detail.appIDs, [expectedAppId]);
    assert.deepEqual(detail.paths, [...IOS_UNIVERSAL_LINK_PATHS]);
    // the exact paths the iOS parser handles and the web serves (CR2-03, OD-11)
    assert.deepEqual(detail.paths, ["/pair/accept/*", "/review"]);

    // webcredentials — same appID, enables iOS password autofill
    assert.deepEqual(body.webcredentials.apps, [expectedAppId]);
    assert.deepEqual(Object.keys(body).sort(), ["applinks", "webcredentials"]);
  });
});

test("appID reflects IOS_APP_TEAM_ID / IOS_APP_BUNDLE_ID when set", async () => {
  const savedTeam = process.env.IOS_APP_TEAM_ID;
  const savedBundle = process.env.IOS_APP_BUNDLE_ID;
  process.env.IOS_APP_TEAM_ID = "ABCDE12345";
  process.env.IOS_APP_BUNDLE_ID = "com.example.custom";
  try {
    const res = await GET();
    const body = await res.json();
    assert.equal(body.applinks.details[0].appID, "ABCDE12345.com.example.custom");
    assert.deepEqual(body.applinks.details[0].appIDs, ["ABCDE12345.com.example.custom"]);
    assert.deepEqual(body.webcredentials.apps, ["ABCDE12345.com.example.custom"]);
  } finally {
    if (savedTeam === undefined) delete process.env.IOS_APP_TEAM_ID;
    else process.env.IOS_APP_TEAM_ID = savedTeam;
    if (savedBundle === undefined) delete process.env.IOS_APP_BUNDLE_ID;
    else process.env.IOS_APP_BUNDLE_ID = savedBundle;
  }
});
