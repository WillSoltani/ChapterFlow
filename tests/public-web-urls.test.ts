// Public web URL table (W2-BE-WEB-LEGAL): CL-003, CL-147, CR2-03.
//
// Evaluates the REAL nextConfig.redirects() (as tests/security-headers.test.ts
// evaluates headers()) and follows it with the shared resolver in
// lib/legal-urls.ts, then checks the app router really has a page at the end.
// The resolver's matcher is cross-checked against Next's own path matcher so a
// pass here means what Next will do at runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import nextConfig from "../next.config";
import {
  HANDOFF_CHAPTER_REDIRECT,
  LEGAL_REDIRECTS,
  PUBLIC_WEB_URLS,
  isSameOriginDestination,
  listAppEntryFiles,
  matchRedirectSource,
  pagesServingPath,
  resolvePublicPath,
  sampleUrlsForEntryFile,
} from "../lib/legal-urls";

const ROOT = process.cwd();
const APP_DIR = join(ROOT, "app");

const readDir = (dir: string) =>
  readdirSync(dir, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
  }));

const ENTRY_FILES = listAppEntryFiles(APP_DIR, readDir);

type ConfigRedirect = {
  source: string;
  destination: string;
  permanent?: boolean;
  statusCode?: number;
  has?: unknown;
  missing?: unknown;
  basePath?: unknown;
  locale?: unknown;
};

async function configRedirects(): Promise<ConfigRedirect[]> {
  assert.ok(nextConfig.redirects, "next.config must define redirects()");
  return (await nextConfig.redirects()) as ConfigRedirect[];
}

/** The middleware's protected prefixes, read from its source (middleware.ts is not importable under tsx). */
function middlewareProtectedPrefixes(): string[] {
  const source = readFileSync(join(ROOT, "middleware.ts"), "utf8");
  const block = /const protectedSurface =([\s\S]*?);/.exec(source);
  assert.ok(block, "middleware.ts must declare `const protectedSurface = ...;`");
  const prefixes = [...(block[1] ?? "").matchAll(/pathname\.startsWith\("([^"]+)"\)/g)].flatMap((m) =>
    m[1] ? [m[1]] : [],
  );
  assert.ok(prefixes.length > 0, "protectedSurface must list at least one prefix");
  return prefixes;
}

function isProtected(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathname.startsWith(prefix));
}

/**
 * Resolve `pathname` through the real config redirects and assert invariant 1:
 * at most one same-origin 307 hop, ending on a page.tsx that exists.
 */
async function assertResolves(pathname: string, expectedFinal: string) {
  const redirects = await configRedirects();
  const resolution = resolvePublicPath(pathname, redirects);
  assert.equal(resolution.finalPath, expectedFinal, `${pathname} must reach ${expectedFinal}`);
  assert.ok(resolution.hops.length <= 1, `${pathname} must take at most one redirect hop`);
  for (const hop of resolution.hops) {
    const rule = redirects.find((r) => r.source === hop.source);
    assert.ok(rule);
    assert.equal(rule.permanent, false, `${rule.source} must be a 307 (permanent: false)`);
    assert.equal(rule.statusCode, undefined, `${rule.source} must not override the status code`);
    assert.ok(isSameOriginDestination(rule.destination), `${rule.source} must stay same-origin`);
    assert.equal(rule.has, undefined, `${rule.source} must not be host- or header-conditional`);
    assert.equal(rule.missing, undefined, `${rule.source} must not be host- or header-conditional`);
  }
  const pages = pagesServingPath(resolution.finalPath, ENTRY_FILES);
  assert.ok(pages.length > 0, `${resolution.finalPath} (from ${pathname}) must be served by an app/**/page.tsx`);
  return resolution;
}

// --- matcher fidelity -------------------------------------------------------

test("the shared matcher agrees with Next's own redirect matcher on every source and probe", async () => {
  // Next compiles redirect sources with path-to-regexp {strict: true, sensitive: false}
  // (next/dist/lib/build-custom-route.js); getPathMatch is the same compiler.
  const require = createRequire(join(ROOT, "package.json"));
  const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match") as {
    getPathMatch: (
      path: string,
      options: { strict: boolean; sensitive: boolean },
    ) => (pathname: string) => false | Record<string, unknown>;
  };
  const redirects = await configRedirects();
  const probes = new Set<string>([
    "/terms", "/privacy", "/support", "/account", "/account/billing", "/account/billing/x",
    "/Terms", "/terms/", "/book/workspace", "/book/workspace/a/b", "/book/home",
    "/book/abc/chapter/3", "/book/abc/chapter/03", "/book/abc/chapter/x3", "/book/abc/chapter/3/x",
    "/book/library/chapter/3", "/book/a/b/chapter/3", "/book/abc/chapter/",
    ...ENTRY_FILES.flatMap(sampleUrlsForEntryFile),
  ]);
  let compared = 0;
  for (const rule of redirects) {
    const nextMatch = getPathMatch(rule.source, { strict: true, sensitive: false });
    for (const probe of probes) {
      const ours = matchRedirectSource(rule.source, probe) !== null;
      const theirs = nextMatch(probe) !== false;
      assert.equal(ours, theirs, `matcher disagreement for source ${rule.source} on ${probe}`);
      compared += 1;
    }
  }
  assert.ok(compared > 100, `vacuous fidelity check (${compared} comparisons)`);
});

// --- A: CL-003 --------------------------------------------------------------

test("terms and privacy resolve to the legal pages", async () => {
  await assertResolves("/terms", "/legal/terms");
  await assertResolves("/privacy", "/legal/privacy");
  const prefixes = middlewareProtectedPrefixes();
  for (const path of ["/terms", "/privacy", "/legal/terms", "/legal/privacy"]) {
    assert.ok(!isProtected(path, prefixes), `${path} must not require sign-in`);
  }
});

// --- B: CL-147 --------------------------------------------------------------

test("support resolves to the contact page", async () => {
  await assertResolves("/support", "/contact");
  const prefixes = middlewareProtectedPrefixes();
  for (const path of ["/support", "/contact"]) {
    assert.ok(!isProtected(path, prefixes), `${path} must not require sign-in`);
  }
});

// --- C: CL-147 --------------------------------------------------------------

test("account billing paths resolve to the signed-in billing view under a protected prefix", async () => {
  const prefixes = middlewareProtectedPrefixes();
  assert.ok(prefixes.includes("/book"), "middleware must protect /book (returnTo is preserved there)");
  for (const path of ["/account/billing", "/account"]) {
    const resolution = await assertResolves(path, "/book/billing");
    assert.equal(resolution.hops.length, 1);
    assert.ok(
      resolution.finalPath.startsWith("/book/") && isProtected(resolution.finalPath, prefixes),
      `${path} must land under the protected /book/ prefix`,
    );
  }
  // The source paths themselves are not protected, so a signed-out visitor is
  // redirected first and middleware then carries /book/billing as the returnTo.
  assert.ok(!isProtected("/account/billing", prefixes));
});

// --- J: CR2-03 --------------------------------------------------------------

test("the Handoff chapter URL redirects to the web reader and non-digit chapters are not redirected", async () => {
  await assertResolves("/book/abc-123/chapter/3", "/book/library/abc-123/chapter/3");
  await assertResolves("/book/the-effective-executive/chapter/12", "/book/library/the-effective-executive/chapter/12");
  const redirects = await configRedirects();
  for (const path of [
    "/book/abc/chapter/intro",
    "/book/abc/chapter/3a",
    "/book/abc/chapter/3/extra",
    "/book/abc/chapters/3",
    "/book/abc",
  ]) {
    assert.deepEqual(resolvePublicPath(path, redirects).hops, [], `${path} must not be redirected`);
  }
});

// --- invariants 1-4 over the whole table ------------------------------------

test("every public URL table row resolves per the table (invariant 1)", async () => {
  assert.ok(PUBLIC_WEB_URLS.length >= 5, "the public URL table must list the iOS and App Store Connect paths");
  const prefixes = middlewareProtectedPrefixes();
  for (const row of PUBLIC_WEB_URLS) {
    const resolution = await assertResolves(row.path, row.redirectTo ?? row.path);
    assert.equal(resolution.hops.length, row.redirectTo === null ? 0 : 1, `${row.path} hop count`);
    assert.equal(
      isProtected(resolution.finalPath, prefixes),
      row.requiresSignIn,
      `${row.path} requiresSignIn must match the middleware`,
    );
  }
});

test("every redirect destination is same-origin, 307 and has a page (invariants 1-2)", async () => {
  const redirects = await configRedirects();
  for (const ours of LEGAL_REDIRECTS) {
    const rule = redirects.find((r) => r.source === ours.source);
    assert.ok(rule, `next.config redirects() must include ${ours.source}`);
    assert.equal(rule.has, undefined);
    assert.equal(rule.missing, undefined);
    assert.equal(rule.permanent, false);
    assert.ok(isSameOriginDestination(rule.destination), `${rule.source} → ${rule.destination}`);
    assert.deepEqual(rule, ours, `${ours.source} must be served exactly as lib/legal-urls.ts builds it`);
    // Destination with params substituted by a sample value must be a page.
    const concrete = rule.destination.replace(/:([A-Za-z_]\w*)/g, (_m, name: string) =>
      name === "n" ? "4" : "sample-book",
    );
    assert.ok(pagesServingPath(concrete, ENTRY_FILES).length > 0, `${rule.destination} must have a page`);
  }
});

test("no new redirect source shadows an existing page or route (invariant 3)", () => {
  const probes = ENTRY_FILES.flatMap((file) =>
    sampleUrlsForEntryFile(file).map((url) => ({ file, url })),
  );
  assert.ok(probes.length > 50, `vacuous: only ${probes.length} page/route probes`);
  for (const named of ["/book/library", "/book/settings", "/book/saved"]) {
    assert.ok(pagesServingPath(named, ENTRY_FILES).length > 0, `${named} is a real page`);
    probes.push({ file: "(named)", url: named });
  }
  for (const rule of LEGAL_REDIRECTS) {
    assert.ok(!/^\/book\/:[A-Za-z_]\w*$/.test(rule.source), `${rule.source} is a /book/:x catch-all`);
    for (const probe of probes) {
      assert.equal(
        matchRedirectSource(rule.source, probe.url),
        null,
        `${rule.source} would hijack ${probe.url} (served by app/${probe.file})`,
      );
    }
  }
});

test("the three legacy /book redirects are unchanged (invariant 3)", async () => {
  const redirects = await configRedirects();
  assert.deepEqual(redirects.slice(0, 3), [
    { source: "/book/workspace", destination: "/dashboard", permanent: false },
    { source: "/book/workspace/:path*", destination: "/dashboard", permanent: false },
    { source: "/book/home", destination: "/dashboard", permanent: false },
  ]);
  assert.equal(redirects.length, 3 + LEGAL_REDIRECTS.length, "redirects() is the legacy three plus the table");
});

test("the Handoff source is exactly four segments with an all-digit chapter (invariant 4)", () => {
  assert.ok(HANDOFF_CHAPTER_REDIRECT, "the Handoff redirect must be declared");
  assert.equal(HANDOFF_CHAPTER_REDIRECT.source, "/book/:bookId/chapter/:n(\\d+)");
  assert.equal(HANDOFF_CHAPTER_REDIRECT.destination, "/book/library/:bookId/chapter/:n");
  assert.equal(HANDOFF_CHAPTER_REDIRECT.permanent, false);
});
