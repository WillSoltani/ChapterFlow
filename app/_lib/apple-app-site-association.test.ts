// AASA core (W2-BE-WEB-LEGAL): CL-056, CR2-unaudited-surfaces-and-residual-contract-03,
// NL-backend-deploy-gap-08.
//
// F: the document builds only for a real Team ID and a well-formed bundle id;
//    anything else resolves to null (the route then serves 404 no-store).
// G: a valid Team ID yields the exact appID everywhere it appears.
// H: the claimed paths are exactly the canonical list, gift/referral links are
//    unclaimed, and no claimed pattern (under Apple's wildcard semantics) matches
//    a URL the iOS app opens in Safari.
// I: every claimed pattern has a web fallback page in this repo.
// K: docs/ios/UNIVERSAL-LINKS.md claims exactly the served path list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
// Namespace import: an export missing at an older revision is `undefined`
// (its test fails on its own) instead of failing the whole file at link time.
import * as aasa from "./apple-app-site-association";
import {
  LEGAL_REDIRECTS,
  PUBLIC_WEB_URLS,
  listAppEntryFiles,
  pagesServingPath,
  sampleUrlsForEntryFile,
} from "../../lib/legal-urls";
import { BILLING_VIEW_PATH } from "../book/billing/billing-view-core";

const ROOT = process.cwd();
const APP_DIR = join(ROOT, "app");
const readDir = (dir: string) =>
  readdirSync(dir, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
  }));
const ENTRY_FILES = listAppEntryFiles(APP_DIR, readDir);

/** The list the iOS parser at the wave-2 IOS base handles AND the web serves (OD-11 keeps). */
const CANONICAL_CLAIMED_PATHS = ["/pair/accept/*", "/review"];

const VALID_TEAM_ID = "ABCDE12345";

// --- F: fail closed --------------------------------------------------------

const REJECTED_ENVS: Array<[string, Record<string, string | undefined>]> = [
  ["unset Team ID", {}],
  ["empty Team ID", { IOS_APP_TEAM_ID: "" }],
  ["whitespace Team ID", { IOS_APP_TEAM_ID: "   " }],
  ["the TEAMID placeholder", { IOS_APP_TEAM_ID: "TEAMID" }],
  ["a 10-char placeholder-looking lowercase id", { IOS_APP_TEAM_ID: "teamid1234" }],
  ["a short Team ID", { IOS_APP_TEAM_ID: "ABCDE1234" }],
  ["a long Team ID", { IOS_APP_TEAM_ID: "ABCDE123456" }],
  ["a lowercase Team ID", { IOS_APP_TEAM_ID: "abcde12345" }],
  ["a Team ID with punctuation", { IOS_APP_TEAM_ID: "ABCDE-1234" }],
  ["a Team ID with an inner space", { IOS_APP_TEAM_ID: "ABCDE 1234" }],
  ["a malformed bundle id (one label)", { IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "chapterflow" }],
  ["a malformed bundle id (empty label)", { IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "com..chapterflow" }],
  ["a malformed bundle id (trailing dot)", { IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "com.chapterflow." }],
  ["a malformed bundle id (bad characters)", { IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "com.chapter_flow/ios" }],
  ["a malformed bundle id (inner space)", { IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "com.chapter flow.ios" }],
];

test("unset, placeholder, short or lowercase Team ID and a malformed bundle id serve 404 no-store without applinks (core: resolution is null)", () => {
  for (const [label, env] of REJECTED_ENVS) {
    assert.equal(aasa.resolveAppleAppId(env), null, `${label}: resolveAppleAppId must be null`);
  }
  assert.equal(typeof aasa.resolveAppleAppSiteAssociation, "function", "resolveAppleAppSiteAssociation must be exported");
  for (const [label, env] of REJECTED_ENVS) {
    assert.equal(aasa.resolveAppleAppSiteAssociation(env), null, `${label}: no document may be built`);
  }
});

test("no code path yields a document carrying a placeholder or malformed appID", () => {
  // The builder itself refuses an appID whose Team ID or bundle id is invalid,
  // so a caller that skips resolution still cannot serve a placeholder.
  for (const appId of [
    "TEAMID.com.chapterflow.ios",
    "teamid1234.com.chapterflow.ios",
    "ABCDE1234.com.chapterflow.ios",
    "ABCDE12345.chapterflow",
    "ABCDE12345",
    "",
  ]) {
    assert.equal(aasa.buildAppleAppSiteAssociation(appId), null, `builder must refuse ${JSON.stringify(appId)}`);
  }
  assert.equal("IOS_TEAM_ID_PLACEHOLDER" in aasa, false, "the placeholder Team ID export must be gone");
  const source = readFileSync(join(ROOT, "app/_lib/apple-app-site-association.ts"), "utf8");
  assert.doesNotMatch(source, /["'`]TEAMID["'`]/, "the core module must not carry a TEAMID literal");
});

test("Team ID and bundle id validators accept exactly the documented forms", () => {
  assert.equal(aasa.isValidAppleTeamId(VALID_TEAM_ID), true);
  assert.equal(aasa.isValidAppleTeamId("0123456789"), true);
  for (const bad of ["TEAMID", "abcde12345", "ABCDE1234", "ABCDE123456", " ABCDE12345", "ABCDE1234\n"]) {
    assert.equal(aasa.isValidAppleTeamId(bad), false, `team id ${JSON.stringify(bad)}`);
  }
  for (const good of ["com.chapterflow.ios", "com.example.custom", "ca.chapter-flow.app2", "io.x"]) {
    assert.equal(aasa.isValidIosBundleId(good), true, `bundle ${good}`);
  }
  for (const bad of ["chapterflow", "com..x", ".com.x", "com.x.", "com.-x", "com.x-", "com.x/y", "com.x y", ""]) {
    assert.equal(aasa.isValidIosBundleId(bad), false, `bundle ${JSON.stringify(bad)}`);
  }
});

// --- G: valid Team ID -------------------------------------------------------

test("a valid Team ID yields the exact appID in applinks, appIDs and webcredentials", () => {
  const cases: Array<[Record<string, string | undefined>, string]> = [
    [{ IOS_APP_TEAM_ID: VALID_TEAM_ID }, `${VALID_TEAM_ID}.com.chapterflow.ios`],
    [{ IOS_APP_TEAM_ID: ` ${VALID_TEAM_ID}\n` }, `${VALID_TEAM_ID}.com.chapterflow.ios`],
    [{ IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "" }, `${VALID_TEAM_ID}.com.chapterflow.ios`],
    [{ IOS_APP_TEAM_ID: VALID_TEAM_ID, IOS_APP_BUNDLE_ID: "com.example.custom" }, `${VALID_TEAM_ID}.com.example.custom`],
  ];
  assert.equal(aasa.DEFAULT_IOS_BUNDLE_ID, "com.chapterflow.ios");
  for (const [env, appId] of cases) {
    assert.equal(aasa.resolveAppleAppId(env), appId);
    const doc = aasa.resolveAppleAppSiteAssociation(env);
    assert.ok(doc, `document for ${JSON.stringify(env)}`);
    assert.deepEqual(doc, {
      applinks: {
        apps: [],
        details: [{ appID: appId, appIDs: [appId], paths: CANONICAL_CLAIMED_PATHS }],
      },
      webcredentials: { apps: [appId] },
    });
  }
});

// --- H: claimed paths -------------------------------------------------------

test("claimed paths equal the canonical list exactly", () => {
  assert.deepEqual([...aasa.IOS_UNIVERSAL_LINK_PATHS], CANONICAL_CLAIMED_PATHS);
});

test("gift and referral paths are not claimed", () => {
  for (const pattern of aasa.IOS_UNIVERSAL_LINK_PATHS) {
    assert.ok(!/^\/(gift|ref)(\/|$|\*)/.test(pattern), `${pattern} claims a gift/referral path (OD-11)`);
  }
  assert.equal(typeof aasa.aasaPathMatches, "function", "aasaPathMatches must be exported");
  for (const path of ["/gift/GIFT-ABC123", "/gift/x", "/ref/REF-ABC", "/ref/x/y", "/book/gift/GIFT-ABC123"]) {
    const claimedBy = aasa.IOS_UNIVERSAL_LINK_PATHS.filter((pattern) => aasa.aasaPathMatches(pattern, path));
    assert.deepEqual(claimedBy, [], `${path} must not be claimed`);
  }
});

test("AASA wildcard matcher follows Apple semantics: * spans any run including /, ? is one character", () => {
  const m = aasa.aasaPathMatches;
  assert.equal(typeof m, "function");
  assert.equal(m("/book/*", "/book/billing"), true);
  assert.equal(m("/book/*", "/book/admin/users/7"), true, "* crosses /");
  assert.equal(m("/book/*", "/book/"), true, "* matches the empty run");
  assert.equal(m("/book/*", "/book"), false);
  assert.equal(m("/book/*", "/books/x"), false);
  assert.equal(m("/pair/accept/*", "/pair/accept/ABC123"), true);
  assert.equal(m("/pair/accept/*", "/pair/ABC123"), false);
  assert.equal(m("/review", "/review"), true);
  assert.equal(m("/review", "/review/"), false);
  assert.equal(m("/review", "/reviews"), false);
  assert.equal(m("/r?view", "/review"), true);
  assert.equal(m("/r?view", "/rview"), false, "? is exactly one character");
  assert.equal(m("/r?view", "/r/view"), true, "? also matches /");
  assert.equal(m("/a.b", "/aXb"), false, "regex metacharacters are literal");
  assert.equal(m("/Review", "/review"), false, "matching is case-sensitive");
  assert.throws(() => m("NOT /book/*", "/book/x"), /NOT/, "exclusions are not modelled and must not be silently ignored");
});

/** Concrete URLs the iOS app (or a web page it links to) opens in Safari. */
function safariUrls(): string[] {
  const urls = new Set<string>();
  for (const row of PUBLIC_WEB_URLS) {
    urls.add(row.path);
    if (row.redirectTo) urls.add(row.redirectTo);
  }
  for (const redirect of LEGAL_REDIRECTS) {
    // Destinations with params: substitute word and digit samples.
    for (const sample of ["sample", "7"]) {
      urls.add(redirect.destination.replace(/:[A-Za-z_][A-Za-z0-9_]*\*?/g, sample));
    }
  }
  urls.add(BILLING_VIEW_PATH);
  for (const file of ENTRY_FILES.filter((f) => f.startsWith("legal/") && /\/page\.(tsx|ts|jsx|js)$/.test(f))) {
    for (const url of sampleUrlsForEntryFile(file)) urls.add(url);
  }
  return [...urls].sort();
}

test("no claimed pattern matches a URL the iOS app opens in Safari", () => {
  const urls = safariUrls();
  // The candidate set must really contain what the invariant names.
  for (const required of ["/terms", "/privacy", "/support", "/account/billing", "/account", "/book/billing", "/legal/terms", "/legal/privacy", "/legal/refund", "/legal/data-rights", "/contact"]) {
    assert.ok(urls.includes(required), `candidate Safari URLs must include ${required}`);
  }
  assert.ok(urls.some((u) => u.startsWith("/book/library/")), "the Handoff redirect destination must be a candidate");
  assert.ok(urls.filter((u) => u.startsWith("/legal/")).length >= 4, "every /legal/* page must be a candidate");
  const collisions: string[] = [];
  for (const pattern of aasa.IOS_UNIVERSAL_LINK_PATHS) {
    for (const url of urls) {
      if (aasa.aasaPathMatches(pattern, url)) collisions.push(`${pattern} claims ${url}`);
    }
  }
  assert.deepEqual(collisions, [], "a claimed match would bounce a Safari link back into an app that cannot show it");
});

// --- I: fallback pages ------------------------------------------------------

/** The web fallback page for each claimed pattern (the interstitial a user without the app sees). */
const FALLBACK_PAGES: Record<string, string> = {
  "/pair/accept/*": "pair/accept/[code]/page.tsx",
  "/review": "review/page.tsx",
};

/** One concrete URL the pattern claims: `*` → a code-like run, `?` → one character. */
function sampleForPattern(pattern: string): string {
  return pattern.replace(/\*/g, "SAMPLE123").replace(/\?/g, "x");
}

test("every claimed pattern has an existing web fallback page", () => {
  for (const pattern of aasa.IOS_UNIVERSAL_LINK_PATHS) {
    const page = FALLBACK_PAGES[pattern];
    assert.ok(page, `${pattern} has no declared web fallback page`);
    assert.ok(existsSync(join(APP_DIR, page)), `fallback app/${page} for ${pattern} does not exist`);
    const sample = sampleForPattern(pattern);
    assert.ok(aasa.aasaPathMatches(pattern, sample), `sample ${sample} must be claimed by ${pattern}`);
    assert.deepEqual(pagesServingPath(sample, ENTRY_FILES), [page], `${sample} must be served by app/${page}`);
  }
});

// --- K: canonical table -----------------------------------------------------

type TableRow = Record<string, string>;

/** The single markdown table in docs/ios/UNIVERSAL-LINKS.md, keyed by lowercase header. */
function universalLinksTable(): TableRow[] {
  const doc = readFileSync(join(ROOT, "docs/ios/UNIVERSAL-LINKS.md"), "utf8");
  const lines = doc.split("\n");
  const tables: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.trim().startsWith("|")) {
      if (!current) tables.push((current = []));
      current.push(line.trim());
    } else {
      current = null;
    }
  }
  assert.equal(tables.length, 1, "docs/ios/UNIVERSAL-LINKS.md must hold exactly one table");
  const [header, divider, ...body] = tables[0] ?? [];
  const cells = (row: string) => row.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
  assert.ok(header && divider && /^\|[\s:|-]+\|$/.test(divider), "table must have a header and divider");
  const names = cells(header).map((h) => h.toLowerCase());
  assert.deepEqual(names, [
    "web path",
    "minted by",
    "web fallback",
    "ios deeplink case at base fcb766b",
    "claimed",
  ]);
  return body.map((row) => {
    const values = cells(row);
    assert.equal(values.length, names.length, `row has ${values.length} cells: ${row}`);
    return Object.fromEntries(names.map((n, i) => [n, values[i] ?? ""]));
  });
}

test("docs/ios/UNIVERSAL-LINKS.md claimed rows equal the served path list", () => {
  const rows = universalLinksTable();
  const claimed: string[] = [];
  for (const row of rows) {
    const cell = row["claimed"] ?? "";
    const yes = /^yes: `([^`]+)`$/.exec(cell);
    assert.ok(yes || cell === "no", `claimed cell must be "no" or "yes: \`<pattern>\`", got ${JSON.stringify(cell)}`);
    if (!yes) continue;
    const pattern = yes[1] ?? "";
    claimed.push(pattern);
    // The row's web path (placeholders like {code}) must be what the pattern claims.
    const webPath = /^`([^`]+)`$/.exec(row["web path"] ?? "")?.[1] ?? "";
    const concrete = webPath.replace(/\{[^}]+\}/g, "SAMPLE123");
    assert.ok(aasa.aasaPathMatches(pattern, concrete), `${webPath} is not claimed by ${pattern}`);
  }
  assert.deepEqual([...claimed].sort(), [...aasa.IOS_UNIVERSAL_LINK_PATHS].sort());
  assert.equal(new Set(claimed).size, claimed.length, "a pattern may be claimed by one row only");
});

test("docs/ios/UNIVERSAL-LINKS.md lists the book-library and server invite paths as NOT claimed", () => {
  const rows = universalLinksTable();
  for (const webPath of ["`/book/library/{bookId}[/chapter/{idOrNumber}]`", "`/pair/{code}`"]) {
    const row = rows.find((r) => r["web path"] === webPath);
    assert.ok(row, `${webPath} must have a row`);
    assert.equal(row["claimed"], "no", `${webPath} must not be claimed until iOS parses it`);
  }
});
