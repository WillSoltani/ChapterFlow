// Legal copy contract (W2-BE-WEB-LEGAL): NL-app-store-submission-08.
//
// L  the Privacy Policy names every processor in lib/privacy-processors.ts, and
//    that inventory is exhaustive over what the code calls (re-derived here
//    from source markers, outbound hosts, runtime dependencies, server fetch
//    and raw-socket sites, and the browser CSP).
// M  the Privacy Policy states the location, AI, storage, billing, push and
//    analytics facts the code makes true, and never says billing is Stripe-only.
// N  the Terms cover App Store billing, Apple's standard EULA and the
//    objectionable-content rule (linking the Code of Conduct, claiming only what
//    docs/MODERATION.md does); the Refund policy and Contact page cover the App
//    Store; /legal/conduct exists and is listed.
// O  the effective date on Terms, Privacy, Conduct and Refund derives from
//    LEGAL_TERMS_VERSION.
// Q  every text that describes account deletion says what the code does: what is
//    deleted at once, what stays, why, and for how long.
// P  those four pages say, directly under the date, which version covers which
//    accounts before the date arrives; no other legal page says it.
//
// Pages are rendered with react-dom/server, so assertions read what a visitor
// sees. Modules that did not exist at the wave base are imported dynamically,
// so each test fails on its own reason rather than the whole file failing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RETENTION_DAYS_18_MONTHS, RETENTION_DAYS_MODERATION_REPORT } from "../app/app/api/book/_lib/keys";
import { LEGAL_TERMS_VERSION, SUPPORT_EMAIL } from "../lib/legal-entity";
import { formatLegalEffectiveDate } from "../lib/legal-urls";
import { buildCspBaseDirectives } from "../lib/csp";
import { ANNUAL_TOTAL_AMOUNT, PRICING, formatAmount } from "../lib/pricing";
import type { PrivacyProcessor, PrivacyProcessorId } from "../lib/privacy-processors";

const ROOT = process.cwd();

// --- rendering helpers ------------------------------------------------------

async function loadInventory(): Promise<readonly PrivacyProcessor[]> {
  const mod = (await import("../lib/privacy-processors")) as {
    PRIVACY_PROCESSORS: readonly PrivacyProcessor[];
  };
  return mod.PRIVACY_PROCESSORS;
}

async function renderPage(relPath: string): Promise<string> {
  const mod = (await import(pathToFileURL(join(ROOT, relPath)).href)) as { default: ComponentType };
  return renderToStaticMarkup(createElement(mod.default));
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
  "&apos;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
};

function toText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:amp|quot|#x27|#39|apos|lt|gt|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

/** Paragraph- and list-item-level text blocks of a rendered page. */
function toBlocks(html: string): string[] {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/<\/?(?:li|p|h1|h2|h3|ul|ol|section|div|article)\b[^>]*>/)
    .map(toText)
    .filter((block) => block.length > 0);
}

function assertBlock(blocks: string[], patterns: RegExp[], label: string) {
  const hit = blocks.find((block) => patterns.every((pattern) => pattern.test(block)));
  assert.ok(hit, `${label}: no paragraph or list item matches all of ${patterns.map(String).join(" ")}`);
  return hit;
}

// --- source scan (L) ---------------------------------------------------------

/**
 * Runtime source roots: the Next.js app and API, shared libs, components and
 * the infra Lambdas that run in production. Excluded: tests, build output, and
 * offline tooling (scripts/, the CDK app in infra/lib), which never handles a
 * user's data at request time.
 */
const SCAN_ROOTS = ["app", "lib", "components", "hooks", "types", "infra/lambda", "middleware.ts"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".next", "__tests__", "fixtures", "__fixtures__"]);
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /\.(test|itest|spec)\.[cm]?[jt]sx?$/;

function listSourceFiles(): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(abs, entry.name));
      } else if (SOURCE_EXT.test(entry.name) && !TEST_FILE.test(entry.name)) {
        out.push(relative(ROOT, join(abs, entry.name)));
      }
    }
  };
  for (const root of SCAN_ROOTS) {
    const abs = join(ROOT, root);
    if (!existsSync(abs)) continue;
    if (SOURCE_EXT.test(root)) out.push(root);
    else walk(abs);
  }
  return out.sort();
}

type Marker = {
  processor: PrivacyProcessorId;
  label: string;
  pattern: RegExp;
  /** Files the marker must be found in, so a marker can never pass vacuously. */
  expectIn: string[];
};

/** How the code reaches each processor. Re-derived at the wave base. */
const MARKERS: Marker[] = [
  {
    processor: "aws",
    label: "@aws-sdk/* import",
    pattern: /from\s+["']@aws-sdk\/[\w-]+["']/,
    expectIn: ["app/app/api/_lib/aws.ts"],
  },
  {
    processor: "aws",
    label: "aws-xray-sdk-core",
    pattern: /["']aws-xray-sdk-core["']/,
    expectIn: ["app/app/api/_lib/aws.ts"],
  },
  {
    processor: "aws",
    label: "Cognito JWKS and hosted-UI token endpoint",
    pattern: /https:\/\/cognito-idp\.|createRemoteJWKSet\(/,
    expectIn: ["app/app/api/_lib/auth.ts"],
  },
  {
    processor: "anthropic",
    label: "@anthropic-ai/sdk import",
    pattern: /["']@anthropic-ai\/sdk["']/,
    expectIn: ["app/app/api/book/_lib/ai-config.ts"],
  },
  {
    processor: "ipwho",
    label: "ipwho.is lookup",
    pattern: /https:\/\/ipwho\.is\b/,
    expectIn: ["app/app/api/book/_lib/location.ts"],
  },
  {
    processor: "ip-api",
    label: "pro.ip-api.com lookup",
    pattern: /https:\/\/pro\.ip-api\.com\b/,
    expectIn: ["app/app/api/book/_lib/location.ts"],
  },
  {
    processor: "elevenlabs",
    label: "ElevenLabs text-to-speech",
    pattern: /https:\/\/api\.elevenlabs\.io\b/,
    expectIn: ["app/app/api/book/books/[bookId]/chapters/[chapterNumber]/audio/route.ts"],
  },
  {
    processor: "apns",
    label: "APNs host",
    pattern: /api\.push\.apple\.com/,
    expectIn: ["app/app/api/book/_lib/apns-transport.ts", "app/app/api/book/_lib/push-service.ts"],
  },
  {
    processor: "web-push",
    label: "web-push import or browser push-service host",
    pattern: /from\s+["']web-push["']|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com/,
    expectIn: ["app/app/api/book/_lib/push-service.ts", "app/app/api/book/_lib/push-endpoint-allowlist.ts"],
  },
  {
    processor: "app-store",
    label: "App Store Server library",
    pattern: /["']@apple\/app-store-server-library["']/,
    expectIn: ["app/app/api/book/_lib/apple-jws-verify-core.ts"],
  },
  {
    processor: "sign-in-with-apple",
    label: "Sign in with Apple",
    pattern: /https:\/\/appleid\.apple\.com\b|"SignInWithApple"/,
    expectIn: ["app/app/api/book/_lib/apple-auth-core.ts", "app/auth/login/route.ts"],
  },
  {
    processor: "google-sign-in",
    label: "Google identity provider",
    pattern: /ALLOWED_IDPS\s*=\s*new Set\(\[[^\]]*"Google"/,
    expectIn: ["app/auth/login/route.ts"],
  },
  {
    processor: "stripe",
    label: "stripe import",
    pattern: /from\s+["']stripe["']/,
    expectIn: ["app/app/api/book/_lib/stripe-service.ts"],
  },
  {
    processor: "cloudflare-turnstile",
    label: "Turnstile siteverify",
    pattern: /https:\/\/challenges\.cloudflare\.com\b/,
    expectIn: ["app/api/book-requests/route.ts"],
  },
];

/** URL hosts that belong to a processor (the marker above proves the call). */
const PROCESSOR_HOSTS: Record<string, PrivacyProcessorId> = {
  "cognito-idp.": "aws",
  "ipwho.is": "ipwho",
  "pro.ip-api.com": "ip-api",
  "api.elevenlabs.io": "elevenlabs",
  "appleid.apple.com": "sign-in-with-apple",
  "challenges.cloudflare.com": "cloudflare-turnstile",
};

/** URL hosts in runtime source that receive no user data from our code. */
const NON_PROCESSOR_HOSTS: Record<string, string> = {
  "app.chapterflow.ca": "our own domain",
  "chapterflow.ca": "our own domain",
  "www.w3.org": "XML/SVG namespace identifier, never fetched",
  "schema.org": "JSON-LD vocabulary identifier, never fetched",
  "apps.apple.com": "App Store link the user opens; App Store processing is the app-store entry",
  "www.apple.com": "link to Apple's standard EULA the user opens",
  "aws.amazon.com": "documentation link in a comment",
  "github.com": "documentation or citation link",
  "doi.org": "citation link on the landing page",
  "archive.org": "citation link on the landing page",
  "react.dev": "documentation link in a comment",
  "cdn.jsdelivr.net":
    "CSP font-src allowance only; OpenDyslexic is self-hosted (tests/open-dyslexic-font.contract.test.ts), nothing loads from it",
  localhost: "local development",
  "127.0.0.1": "local development",
  "example.invalid": "placeholder host in a comment or example",
  "refresh.invalid": "placeholder base for parsing a relative returnTo path (app/auth/refresh/refresh-core.ts), never fetched",
  "evil.com": "placeholder host in a comment or example",
  evil: "placeholder host in a comment or example",
};

/** Runtime dependencies (package.json "dependencies"): processor SDKs, or why a package sends nothing. */
const DEPENDENCY_CLASSIFICATION: Record<string, PrivacyProcessorId | `none: ${string}`> = {
  "@anthropic-ai/sdk": "anthropic",
  "@apple/app-store-server-library": "app-store",
  "@aws-sdk/*": "aws",
  "aws-xray-sdk-core": "aws",
  stripe: "stripe",
  "web-push": "web-push",
  jose: "none: JWT library; its only network use (createRemoteJWKSet) fetches AWS Cognito keys, the aws marker",
  next: "none: framework",
  react: "none: UI library",
  "react-dom": "none: UI library",
  "server-only": "none: build-time guard",
  "@radix-ui/react-slot": "none: UI primitive",
  "@tailwindcss/typography": "none: CSS plugin",
  "class-variance-authority": "none: CSS class helper",
  clsx: "none: CSS class helper",
  "tailwind-merge": "none: CSS class helper",
  lightningcss: "none: CSS compiler",
  "framer-motion": "none: animation library",
  geist: "none: self-hosted font files",
  "lucide-react": "none: icon components",
  recharts: "none: chart components",
  "web-vitals": "none: measures in the browser; reports go to our own beacon (CSP connect-src 'self')",
};

/** Server-side files that call fetch(): every one is classified. */
const SERVER_FETCH_SITES: Record<string, PrivacyProcessorId[]> = {
  "app/api/book-requests/route.ts": ["cloudflare-turnstile"],
  "app/app/api/book/_lib/apple-auth.ts": ["sign-in-with-apple"],
  "app/app/api/book/_lib/location.ts": ["ipwho", "ip-api"],
  "app/app/api/book/books/[bookId]/chapters/[chapterNumber]/audio/route.ts": ["elevenlabs"],
  "app/auth/callback/route.ts": ["aws"],
  // main #629 moved the refresh token exchange (Cognito /oauth2/token) out of
  // app/auth/refresh/route.ts into this module.
  "app/auth/refresh/refresh-exchange.ts": ["aws"],
  // main #640: a "use client" module whose fetch() posts to our own
  // /app/api/book/me/analytics/beacon (same origin); it reaches no processor.
  "app/_lib/analytics-beacon.ts": [],
  // main #594: "fetch()" appears only in a comment about the browser frame
  // cache; csp.ts builds header strings and calls nothing.
  "lib/csp.ts": [],
};

/** Server-side files that open raw sockets (node:http, https, http2, net, tls, undici). */
const RAW_NETWORK_SITES: Record<string, PrivacyProcessorId> = {
  "app/app/api/book/_lib/apns-transport.ts": "apns",
};

const SERVER_ROOTS = /^(app\/app\/api\/|app\/api\/|app\/auth\/|app\/_lib\/|lib\/(?!client\/)|infra\/lambda\/|middleware\.ts$)/;

function scanCalledProcessors() {
  const files = listSourceFiles();
  assert.ok(files.length > 300, `vacuous scan: only ${files.length} runtime source files`);
  const sources = new Map(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
  const called = new Map<PrivacyProcessorId, Set<string>>();
  const note = (id: PrivacyProcessorId, where: string) => {
    if (!called.has(id)) called.set(id, new Set());
    called.get(id)!.add(where);
  };
  const problems: string[] = [];

  for (const marker of MARKERS) {
    const hits = files.filter((file) => marker.pattern.test(sources.get(file)!));
    for (const file of hits) note(marker.processor, `${marker.label} @ ${file}`);
    for (const expected of marker.expectIn) {
      if (!hits.includes(expected)) problems.push(`marker "${marker.label}" not found in ${expected}`);
    }
  }

  const hostPattern = /https?:\/\/([a-zA-Z0-9][a-zA-Z0-9.-]*)/g;
  for (const [file, text] of sources) {
    for (const match of text.matchAll(hostPattern)) {
      const host = match[1]!;
      const processor = PROCESSOR_HOSTS[host];
      if (processor) note(processor, `host ${host} @ ${file}`);
      else if (!(host in NON_PROCESSOR_HOSTS)) problems.push(`unclassified outbound host ${host} in ${file}`);
    }
    if (SERVER_ROOTS.test(file) && /(^|[^.\w])fetch\(/m.test(text)) {
      const classified = SERVER_FETCH_SITES[file];
      if (!classified) problems.push(`unclassified server fetch() site ${file}`);
      else for (const id of classified) note(id, `fetch @ ${file}`);
    }
    if (
      /from\s+["'](?:node:)?(?:http|https|http2|net|tls)["']|require\(["'](?:node:)?(?:http|https|http2|net|tls)["']\)|["']undici["']/.test(
        text,
      )
    ) {
      const classified = RAW_NETWORK_SITES[file];
      if (!classified) problems.push(`unclassified raw network site ${file}`);
      else note(classified, `socket @ ${file}`);
    }
  }
  for (const file of Object.keys(SERVER_FETCH_SITES)) {
    if (!sources.has(file) || !/(^|[^.\w])fetch\(/m.test(sources.get(file)!)) {
      problems.push(`classified fetch site ${file} no longer calls fetch(): reclassify`);
    }
  }

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const dep of Object.keys(pkg.dependencies)) {
    const key = dep.startsWith("@aws-sdk/") ? "@aws-sdk/*" : dep;
    const classification = DEPENDENCY_CLASSIFICATION[key];
    if (!classification) problems.push(`unclassified runtime dependency ${dep}`);
    else if (!classification.startsWith("none:")) note(classification as PrivacyProcessorId, `dependency ${dep}`);
  }

  // The browser can only reach our origin (and S3 covers / the unused font CDN):
  // no client-side processor can exist without changing the CSP.
  const directives = buildCspBaseDirectives();
  assert.ok(directives.includes("connect-src 'self'"), "browser connect-src must stay 'self'");
  for (const directive of directives) {
    for (const token of directive.split(/\s+/).slice(1)) {
      if (!/^https?:/.test(token)) continue;
      const host = token.replace(/^https?:\/\//, "");
      if (/(^|\.)amazonaws\.com$/.test(host)) note("aws", `CSP ${directive.split(" ")[0]} ${host}`);
      else if (!(host in NON_PROCESSOR_HOSTS)) problems.push(`unclassified CSP host ${host}`);
    }
  }
  return { called, problems };
}

// --- L ------------------------------------------------------------------------

test("privacy policy names every processor the code calls", async () => {
  const inventory = await loadInventory();
  const ids = new Set(inventory.map((entry) => entry.id));
  assert.equal(ids.size, inventory.length, "inventory ids must be unique");

  const { called, problems } = scanCalledProcessors();
  assert.deepEqual(problems, [], "every outbound marker must be classified");

  const missingEntries = [...called.keys()].filter((id) => !ids.has(id));
  assert.deepEqual(missingEntries, [], "the code calls a processor the inventory does not list");

  for (const entry of inventory) {
    if (entry.evidence === "code") {
      assert.ok(called.has(entry.id), `${entry.id}: no marker in the code proves this processor is called`);
    } else {
      assert.deepEqual([...entry.surfaces], ["ios"], `${entry.id}: an iOS-evidenced entry must be iOS-only`);
      assert.ok(entry.iosSource, `${entry.id}: an iOS-evidenced entry must cite its iOS source`);
      assert.ok(!called.has(entry.id), `${entry.id}: the backend calls it, so evidence must be "code"`);
    }
  }

  const text = toText(await renderPage("app/legal/privacy/page.tsx"));
  const unnamed = inventory.flatMap((entry) =>
    entry.pageNames.filter((name) => !text.includes(name)).map((name) => `${entry.id} (${name})`),
  );
  assert.deepEqual(unnamed, [], "the Privacy Policy must name every processor in lib/privacy-processors.ts");
});

test("the processor inventory carries the facts the code makes true", async () => {
  const inventory = await loadInventory();
  const byId = new Map(inventory.map((entry) => [entry.id, entry]));
  // audio/route.ts sends getUserGreetingScript(userName, …) to ElevenLabs.
  const audio = readFileSync(
    join(ROOT, "app/app/api/book/books/[bookId]/chapters/[chapterNumber]/audio/route.ts"),
    "utf8",
  );
  if (/getUserGreetingScript\(\s*userName/.test(audio)) {
    assert.match(byId.get("elevenlabs")?.dataSent ?? "", /display name/, "ElevenLabs receives the display name");
  }
  assert.match(byId.get("sentry")?.dataSent ?? "", /not linked to your account/);
  assert.match(byId.get("google-sign-in")?.condition ?? "", /if you choose/i);
});

// --- M ------------------------------------------------------------------------

test("privacy policy states IP-derived coarse location, both geolocation providers and the analytics gate, and never says billing is Stripe-only", async () => {
  const html = await renderPage("app/legal/privacy/page.tsx");
  const blocks = toBlocks(html);
  const text = toText(html);

  // Location (location.ts, me/profile/route.ts inferredLocation, me/reading-sessions analytics gate).
  assertBlock(blocks, [/approximate \(coarse\) location/i, /IP address/, /content-delivery network/i], "location source");
  assertBlock(blocks, [/profile/i, /without storing it/i], "inferred location shown back, not stored");
  assertBlock(blocks, [/store/i, /only while/i, /Share Usage Analytics/], "location stored only under the analytics opt-in");
  assertBlock(blocks, [/ipwho\.is/, /ip-api\.com/, /IP address/], "both geolocation providers");

  // AI (OD-09): Ask, reflections and their feedback, scenarios.
  assertBlock(blocks, [/Anthropic/, /Ask the Book/, /reflection/i, /scenario/i], "Anthropic features");

  // Server-side storage (W1-BE-NOTEBOOK, W0-BE-MODERATION).
  assertBlock(blocks, [/notes/i, /bookmarks/i, /captures/i, /reflections/i, /our servers/i], "notebook stored server-side");
  assertBlock(blocks, [/block/i, /report/i, /store/i], "blocks and moderation reports stored");

  // Billing: Apple for App Store purchases, Stripe for web.
  assertBlock(
    blocks,
    [/^Payment information:/, /App Store/, /Apple shares transaction identifiers and subscription status/i],
    "App Store billing (Payment information)",
  );
  assertBlock(blocks, [/^Payment information:/, /Stripe/, /website/i], "Stripe billing scoped to the website (Payment information)");
  assertBlock(blocks, [/^Apple \(App Store\):/, /transaction identifiers/i, /subscription status/i], "App Store processor line");
  assert.doesNotMatch(text, /(entirely|only|solely|exclusively)\s+(by|through)\s+Stripe/i);
  assert.doesNotMatch(text, /Payment data is handled\s+entirely/i);

  // Push (OD-14) and iOS analytics (OD-15).
  assertBlock(blocks, [/push/i, /token/i], "push tokens stored");
  assertBlock(blocks, [/promotional/i, /separate/i, /opt in|opt-in/i], "separate promotional push opt-in");
  assertBlock(blocks, [/iOS app/, /analytics/i, /off by default/i], "iOS analytics opt-in, off by default");

  // Conditional processors (OD-12, OD-15).
  assertBlock(blocks, [/Google/, /if you choose/i], "Google sign-in is conditional");
  assertBlock(blocks, [/Sentry/, /not linked to your account/i], "Sentry crash reports not linked to the account");
  assertBlock(
    blocks,
    [/^ElevenLabs:/, /On our website, a short greeting containing your display name/, /iOS app doesn.t send your name/],
    "ElevenLabs receives the greeting name from the website only",
  );
});

/**
 * Everything the server writes to the analytics table, by the function that
 * writes it, and the words that disclose it. "optional" writes happen only under
 * Share Usage Analytics; every other one happens without asking it.
 */
const ANALYTICS_WRITERS: Record<string, "optional" | RegExp> = {
  analyticsTrackBeacon: "optional",
  analyticsTrackReadingSession: "optional",
  analyticsSetUserLocale: "optional",
  analyticsTrackQuizAttempt: /quiz attempts and results/,
  analyticsTrackQuizInteraction: /steps in the reader and in quizzes/,
  analyticsTrackReaderFunnel: /steps in the reader and in quizzes/,
  analyticsTrackBookCompleted: /books finished/,
  analyticsTrackCommitment: /plans you make to apply a chapter/,
  analyticsTrackScenario: /scenarios you submit/,
  analyticsTrackFlowPointsTransaction: /Insight Points you earn or spend/,
  analyticsTrackReferral: /referrals/,
  analyticsTrackOnboarding: /your email address and the goals, interests and books you choose/,
  analyticsTrackBadge: /badges/,
  analyticsTrackSubscription: /subscription changes/,
  analyticsTrackLicenseAttempt: /attempts to redeem a license code/,
};

test("the privacy policy names what is recorded with the account without the optional analytics setting", async () => {
  const writers = new Set<string>();
  for (const file of listSourceFiles()) {
    if (file.endsWith("_lib/analytics-repo.ts")) continue;
    for (const [, name] of readFileSync(join(ROOT, file), "utf8").matchAll(/\b(analytics(?:Track|Set)\w+)\(/g)) {
      writers.add(name!);
    }
  }
  assert.deepEqual([...writers].sort(), Object.keys(ANALYTICS_WRITERS).sort(), "classify every analytics writer the code calls");

  const blocks = toBlocks(await renderPage("app/legal/privacy/page.tsx"));
  const disclosed = Object.values(ANALYTICS_WRITERS).filter((entry): entry is RegExp => entry !== "optional");
  assertBlock(blocks, [/^Product records:/, /iOS app/, /with your account/, /whether or not Share Usage Analytics is on/, ...disclosed], "product records");
  const optional = assertBlock(blocks, [/^Optional analytics data:/, /off by default/i, /reading sessions/], "optional analytics");
  assert.doesNotMatch(optional, /quiz|badges|Insight Points/i, "the setting does not control these");
  assertBlock(blocks, [/^Usage analytics:/, /product records/i, /not part of this setting/], "the setting's own description");
});

test("the privacy policy says how announcement recipients are chosen and reached", async () => {
  const blocks = toBlocks(await renderPage("app/legal/privacy/page.tsx"));
  assertBlock(
    blocks,
    [
      /who gets an announcement/,
      /plan, reading activity, or the country/,
      /push notification only if you turned promotional notifications on/,
      /by email only if email is on/,
      /in the app unless in-app notifications are off/,
      /third-party advertising/,
    ],
    "announcements",
  );
  // The facts behind it: an announcement is sent as promotional, and only the
  // push channel asks for the promotional opt-in.
  const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
  assert.match(source("app/app/api/book/admin/segments/[segmentId]/notify/route.ts"), /promotional: true/);
  const channels = source("app/app/api/book/_lib/notifications-repo.ts");
  assert.match(channels, /channels\?\.inApp !== false/);
  assert.match(channels, /channels\?\.email === true/);
  assert.match(source("app/app/api/book/_lib/push-fanout-core.ts"), /promotional === true && !input\.prefs\.marketingPushOptIn/);
});

// --- N ------------------------------------------------------------------------

const MODERATION_OVERCLAIMS = [
  /automatically\s+(remov|ban|suspend|delet|block)/i,
  /(remov|ban|suspend|delet)\w*\s+automatically/i,
  /we (will )?(e-?mail|notify) you (about|when|if|of) (your|the|a) report/i,
  /(guarantee|always)\b.{0,40}24 hours/i,
];

test("terms describe App Store billing, Apple's EULA, and the objectionable-content rule linking the Code of Conduct", async () => {
  const html = await renderPage("app/legal/terms/page.tsx");
  const blocks = toBlocks(html);
  const text = toText(html);

  // Stripe is web-only.
  const stripeBlocks = blocks.filter((block) => /Stripe/.test(block));
  assert.ok(stripeBlocks.length > 0, "Stripe billing must still be described");
  for (const block of stripeBlocks) {
    assert.match(block, /website/i, `a Stripe sentence must be scoped to the website: "${block}"`);
  }

  // App Store purchases (OD-05).
  assertBlock(blocks, [/App Store/, /Apple ID/, /charge/i], "Apple bills the Apple ID");
  assertBlock(
    blocks,
    [/renews automatically/i, /unless auto-renew is turned off at least 24 hours before the end of the current period/i],
    "auto-renew unless turned off 24 hours before period end",
  );
  assertBlock(blocks, [/(manage|cancel)/i, /Apple ID/, /settings/i], "manage and cancel in Apple ID settings");
  assertBlock(blocks, [/refund/i, /Apple/, /App Store/], "App Store refunds go through Apple");
  assertBlock(blocks, [/Family Sharing/, /not (offered|available)/i], "no Family Sharing");
  assert.doesNotMatch(text, /com\.chapterflow\./, "the Terms name no product ids");

  // Apple's standard EULA (OD-21).
  assertBlock(blocks, [/Licensed Application End User License Agreement/, /Apple/, /iOS app/], "Apple's standard EULA");
  assert.match(html, /href="https:\/\/www\.apple\.com\/legal\/internet-services\/itunes\/dev\/stdeula\/"/);

  // Objectionable content (OD-20), claiming only what docs/MODERATION.md does.
  assertBlock(blocks, [/objectionable/i, /zero tolerance/i], "zero tolerance");
  assertBlock(blocks, [/report/i, /block/i, /app/i], "report and block in the app");
  assertBlock(blocks, [/24 hours/, /aim/i, /review/i, /report/i], "24-hour review target, stated as an aim");
  assertBlock(blocks, [/remove/i, /(suspend|terminate)/i, /account/i], "content removal and account termination");
  assert.match(html, /href="\/legal\/conduct"/, "the clause links the Code of Conduct");
  for (const overclaim of MODERATION_OVERCLAIMS) assert.doesNotMatch(text, overclaim);

  // SCAN:STYLE guard (e) pins the 13 existing text-[21px] h2 lines by ordinal.
  const source = readFileSync(join(ROOT, "app/legal/terms/page.tsx"), "utf8");
  assert.equal((source.match(/text-\[21px\]/g) ?? []).length, 13, "keep exactly the 13 pinned text-[21px] headings");
});

// The web prices (Stripe, CAD), the annual-upfront option and the free trial are
// website terms. The Terms and the Refund policy are linked from the iOS paywall,
// so any paragraph or list item that states one of them, or names Stripe, must
// say it applies to website purchases: an App Store buyer sees the App Store
// price and any trial in the App Store before buying (OD-05, OD-21).
function webOnlyBillingMarkers(): RegExp[] {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const amounts = [
    PRICING.monthlyAmount,
    PRICING.annualMonthlyAmount,
    PRICING.annualUpfrontAmount,
    ANNUAL_TOTAL_AMOUNT,
  ].map((amount) => new RegExp(escape(formatAmount(amount))));
  return [
    ...amounts,
    // The trial length, not any other 14-day period (the Terms' notice period).
    new RegExp(`\\b${PRICING.trialDays}-day\\b`),
    new RegExp(`free for ${PRICING.trialDays} days`, "i"),
    /free trial/i,
    /paid upfront/i,
    /\bCAD\b/,
    /Stripe/,
  ];
}

test("web prices, the free trial and Stripe billing are scoped to website purchases on the Terms and Refund pages", async () => {
  const markers = webOnlyBillingMarkers();
  for (const path of ["app/legal/terms/page.tsx", "app/legal/refund/page.tsx"]) {
    const blocks = toBlocks(await renderPage(path));
    const scoped = blocks.filter((block) => markers.some((marker) => marker.test(block)));
    assert.ok(scoped.length > 0, `${path} must still state the website price or trial`);
    for (const block of scoped) {
      assert.match(block, /website/i, `${path}: a price, trial or Stripe sentence must be scoped to website purchases: "${block}"`);
    }
  }
});

test("refund policy covers App Store refunds", async () => {
  const blocks = toBlocks(await renderPage("app/legal/refund/page.tsx"));
  assertBlock(blocks, [/App Store/, /Apple/, /refund/i], "App Store refunds go through Apple");
  assertBlock(blocks, [/App Store/, /(cancel|manage)/i, /Apple ID/], "App Store cancellation in Apple ID settings");
});

test("contact page tells App Store subscribers to manage billing with Apple", () => {
  const source = readFileSync(join(ROOT, "app/contact/page.tsx"), "utf8");
  const billing = /Billing &amp; cancellation<\/h2>([\s\S]*?)<\/div>/.exec(source);
  assert.ok(billing, "the Billing & cancellation block must exist");
  const block = billing[1] ?? "";
  assert.match(block, /App Store/);
  assert.match(block, /Apple ID/);
  assert.match(block, /APPLE_MANAGE_SUBSCRIPTIONS_URL/);
});

test("the Code of Conduct page exists inside the legal layout and is listed on /legal and in the sitemap", async () => {
  const path = "app/legal/conduct/page.tsx";
  assert.ok(existsSync(join(ROOT, path)), `${path} must exist`);
  const source = readFileSync(join(ROOT, path), "utf8");
  assert.equal((source.match(/<main\b/g) ?? []).length, 0, "the legal layout owns <main>");
  assert.doesNotMatch(source, /text-\[\d+px\]/, "tokenized type classes only (scan:style guard e)");

  const html = await renderPage(path);
  const blocks = toBlocks(html);
  const text = toText(html);
  assert.match(text, /Code of Conduct/);
  assertBlock(blocks, [/objectionable/i, /zero tolerance/i], "zero tolerance");
  assertBlock(blocks, [/report/i, /block/i], "report and block");
  assertBlock(blocks, [/24 hours/, /aim/i, /review/i], "24-hour review aim");
  assertBlock(blocks, [/remove/i, /(suspend|terminate)/i], "consequences");
  assert.match(html, /href="\/legal\/terms"/);
  for (const overclaim of MODERATION_OVERCLAIMS) assert.doesNotMatch(text, overclaim);

  const hub = await renderPage("app/legal/page.tsx");
  assert.match(hub, /href="\/legal\/conduct"/, "/legal lists the Code of Conduct");

  const sitemapModule = (await import("../app/sitemap")) as { default: () => { url: string }[] };
  const urls = sitemapModule.default().map((entry) => entry.url);
  assert.ok(urls.some((url) => url.endsWith("/legal/conduct")), "the sitemap lists /legal/conduct");
});

// --- O ------------------------------------------------------------------------

const HAND_TYPED_DATE =
  /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b|\b20\d\d-\d\d-\d\d\b/;

test("legal effective dates derive from LEGAL_TERMS_VERSION", async () => {
  assert.match(LEGAL_TERMS_VERSION, /^\d{4}-\d{2}-\d{2}$/);
  const parsed = new Date(`${LEGAL_TERMS_VERSION}T00:00:00Z`);
  assert.ok(!Number.isNaN(parsed.getTime()), "LEGAL_TERMS_VERSION must be a real date");
  assert.equal(parsed.toISOString().slice(0, 10), LEGAL_TERMS_VERSION);
  const expected = parsed.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  for (const path of [
    "app/legal/terms/page.tsx",
    "app/legal/privacy/page.tsx",
    "app/legal/conduct/page.tsx",
    "app/legal/refund/page.tsx",
  ]) {
    const source = readFileSync(join(ROOT, path), "utf8");
    assert.doesNotMatch(source, HAND_TYPED_DATE, `${path} must not hand-type a date`);
    assert.match(source, /LEGAL_EFFECTIVE_DATE|LEGAL_TERMS_VERSION/, `${path} must derive its date from the version`);
    const text = toText(await renderPage(path));
    assert.ok(text.includes(`Effective date: ${expected}`), `${path} must show "Effective date: ${expected}"`);
  }
  assert.ok(
    LEGAL_TERMS_VERSION > "2026-06-10",
    "the Terms and Privacy text changed in W2-BE-WEB-LEGAL, so the accepted version must move past 2026-06-10",
  );
});

// --- P ------------------------------------------------------------------------

// Owner-approved copy (OD-21). The effective date can be in the future, because the Terms promise notice
// before a material change takes effect, so this sentence says which version covers which accounts until
// then. It is repeated here on purpose: a change to the wording must also change this test, and it needs a
// new approval first (docs/legal/README.md).
// The address is written out, not read from SUPPORT_EMAIL: the owner approved this address in this sentence,
// so a change to the constant must fail here and come back for approval.
const VERSION_NOTICE_ADDRESS = "support@chapterflow.ca";
const VERSION_NOTICE =
  "This version applies from sign-up to accounts created after it was published. " +
  "For accounts created earlier, the previous version applies until the effective date above. " +
  `Email ${VERSION_NOTICE_ADDRESS} for a copy of the previous version.`;

test("the four versioned pages say which version covers which accounts", async () => {
  assert.equal(
    SUPPORT_EMAIL,
    VERSION_NOTICE_ADDRESS,
    "the approved version notice names this support address; a new address needs the notice approved again",
  );
  const effective = formatLegalEffectiveDate(LEGAL_TERMS_VERSION);
  for (const path of [
    "app/legal/terms/page.tsx",
    "app/legal/privacy/page.tsx",
    "app/legal/conduct/page.tsx",
    "app/legal/refund/page.tsx",
  ]) {
    const html = await renderPage(path);
    const text = toText(html);
    assert.ok(
      text.includes(`Effective date: ${effective} ${VERSION_NOTICE}`),
      `${path} must show the version notice, word for word, directly under its effective date`,
    );
    assert.equal(text.split(VERSION_NOTICE).length - 1, 1, `${path} must show the version notice exactly once`);
    assert.equal(
      (html.match(/This version applies/g) ?? []).length,
      1,
      `${path} must hold one version notice, not a second one in other words`,
    );

    // Its own paragraph, visible, with the address as a link. The text check above cannot see the spaces on
    // each side of the link (toText turns tags into spaces), so the markup is checked here.
    const paragraph = /<p([^>]*)>This version applies[\s\S]*?<\/p>/.exec(html);
    assert.ok(paragraph, `${path} must render the version notice as its own paragraph`);
    assert.doesNotMatch(paragraph[1] ?? "", /\b(hidden|sr-only|invisible)\b/, `${path} must not hide the version notice`);
    const address = VERSION_NOTICE_ADDRESS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(
      paragraph[0].replace(/<!--[\s\S]*?-->/g, ""),
      new RegExp(`above\\. Email <a [^>]*href="mailto:${address}"[^>]*>${address}</a> for a copy of the previous version\\.</p>$`),
      `${path} must link the support address inside the notice, with a space on each side of the link`,
    );
  }

  // The notice speaks about "this version", which is LEGAL_TERMS_VERSION. A legal page that does not print
  // that version must not carry it, and neither may the layout all legal pages share.
  const legalDir = join(ROOT, "app/legal");
  const others = readdirSync(legalDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !["terms", "privacy", "conduct", "refund"].includes(entry.name))
    .map((entry) => `app/legal/${entry.name}/page.tsx`)
    .filter((path) => existsSync(join(ROOT, path)))
    .concat("app/legal/page.tsx", "app/legal/layout.tsx");
  assert.ok(others.length >= 5, `expected the other legal pages and the layout to be found, got ${others.join(", ")}`);
  for (const path of others) {
    const source = readFileSync(join(ROOT, path), "utf8");
    assert.doesNotMatch(source, /LegalVersionNotice|This version applies/, `${path} must not carry the version notice`);
  }
});

// --- Q ------------------------------------------------------------------------

test("the privacy policy describes the device identifier as the Cookie Policy does", async () => {
  const privacy = toBlocks(await renderPage("app/legal/privacy/page.tsx"));
  assertBlock(privacy, [/^Device information:/, /randomly generated device identifier/i, /solely for abuse prevention/i], "what is collected");
  assertBlock(privacy, [/^Device cookie:/, /randomly generated device identifier/i, /abuse prevention/i], "the cookie holds the identifier itself");
});

test("the deletion copy says what is deleted at once, what stays and for how long", async () => {
  const privacy = toBlocks(await renderPage("app/legal/privacy/page.tsx"));
  assertBlock(
    privacy,
    [/delete your account/i, /right away/i, /notes/i, /reading progress/i, /scenarios you wrote, including published ones/i, /usage analytics/i, /can.t be undone/i],
    "what is deleted at once",
  );
  assertBlock(privacy, [/refunds and payment disputes/i, /tax and accounting/i, /no fixed end date/i], "billing records stay");
  assertBlock(privacy, [new RegExp(`up to ${RETENTION_DAYS_MODERATION_REPORT} days`), /reports/i], "reports stay");
  assertBlock(
    privacy,
    [new RegExp(`up to ${Math.round(RETENTION_DAYS_18_MONTHS / 30.44)} months`), /operational records/i],
    "operational records stay",
  );
  assertBlock(privacy, [/deletion took place/i, /one-way code/i], "the hashed erasure log stays");
  assertBlock(privacy, [/backups/i, /up to 35 days/i], "database backups age out");
  assertBlock(privacy, [/^Notes of plan changes/, /account identifier/i, /the change and the reason for it/i], "manual plan changes");
  assertBlock(
    privacy,
    [/account is closed, for 24 hours/i, /daily readers/i, /up to 8 days/i, /Ask the Book/, /without your account identifier/i, /up to 30 days/i],
    "short-lived technical records",
  );

  // The data-rights page says that section 6 gives a period for every record that stays.
  const intro = privacy.findIndex((block) => /^These records stay after a deletion/.test(block));
  const outro = privacy.findIndex((block) => /^Stripe and Apple keep their own records/.test(block));
  assert.ok(intro >= 0 && outro > intro + 5, "the list of records that stay was not found");
  for (const record of privacy.slice(intro + 1, outro)) {
    assert.match(record, /no fixed end date|\bup to \d+ (days|months)|\bfor as long as\b/i, `no period given: ${record}`);
  }

  // No text may still say that data is kept until somebody asks by email.
  const texts: [string, string][] = [
    ["app/legal/privacy/page.tsx", toText(await renderPage("app/legal/privacy/page.tsx"))],
    ["app/legal/data-rights/page.tsx", toText(await renderPage("app/legal/data-rights/page.tsx"))],
    ["app/legal/terms/page.tsx", toText(await renderPage("app/legal/terms/page.tsx"))],
    [
      "app/book/settings/components/DangerZone.tsx",
      readFileSync(join(ROOT, "app/book/settings/components/DangerZone.tsx"), "utf8").replace(/\s+/g, " "),
    ],
  ];
  for (const [name, text] of texts) {
    assert.doesNotMatch(
      text,
      /complete erasure|full erasure|marked (as )?deleted|become non-functional|retained per our Privacy Policy/i,
      name,
    );
  }
  const dataRights = toBlocks(await renderPage("app/legal/data-rights/page.tsx"));
  assertBlock(dataRights, [/^Delete from Settings/, /right away/i, /can.t be undone/i, /section 6/i], "data rights: delete");
  const terms = toBlocks(await renderPage("app/legal/terms/page.tsx"));
  assertBlock(terms, [/right away and can.t be undone\. A few records stay, as our Privacy Policy explains\./], "terms: delete");
});

test("the legal pages say which export holds the individual product records", () => {
  // exportToMarkdown prints the snapshot and a count of the events, never the events.
  const policy = readFileSync("app/legal/privacy/page.tsx", "utf8").replace(/\s+/g, " ");
  const rights = readFileSync("app/legal/data-rights/page.tsx", "utf8").replace(/\s+/g, " ");
  assert.match(policy, /the JSON export includes the individual product records and usage analytics; the Markdown export includes a summary/);
  assert.match(rights, /the JSON export contains a summary and the individual records, and the Markdown export contains the summary/);
  assert.doesNotMatch(rights, /most recent 200 events/);
});
