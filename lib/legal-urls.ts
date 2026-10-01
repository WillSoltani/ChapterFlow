// Public web URL table (W2-BE-WEB-LEGAL, CL-003 / CL-147 / CR2-03).
//
// The iOS app, App Store Connect and support mail point at short, stable paths
// on app.chapterflow.ca, chapterflow.ca and www.chapterflow.ca. All three hosts
// are one CloudFront distribution, so every entry below is host-independent: no
// redirect built from this table carries a `has`/`missing` host condition.
//
// next.config.ts `redirects()` imports LEGAL_REDIRECTS from here by RELATIVE
// path, so this module must stay import-free (no "@/" aliases, no node:* and no
// React). It is also safe to import from client code.
//
// Every redirect is 307 (`permanent: false`), following the convention in
// next.config.ts: a 308 is cached indefinitely by browsers and CloudFront, so a
// later destination change would be unreachable for returning users.

export type PublicWebUrl = {
  /** The concrete public URL path (identical on every host). */
  path: string;
  /** Same-origin redirect destination, or null when the path is a page itself. */
  redirectTo: string | null;
  /** True when the reached page sits under a middleware-protected prefix. */
  requiresSignIn: boolean;
  /** Known callers outside this repo (iOS file:line at the wave-2 IOS base, or App Store Connect). */
  callers: string;
};

export const PUBLIC_WEB_URLS: readonly PublicWebUrl[] = [
  {
    path: "/terms",
    redirectTo: "/legal/terms",
    requiresSignIn: false,
    callers: "iOS PaywallView.swift:367 (App Review 3.1.2 subscription terms link)",
  },
  {
    path: "/privacy",
    redirectTo: "/legal/privacy",
    requiresSignIn: false,
    callers: "iOS PaywallView.swift:370 (App Review 3.1.2 privacy link)",
  },
  {
    path: "/support",
    redirectTo: "/contact",
    requiresSignIn: false,
    callers: "App Store Connect support URL (no iOS caller yet)",
  },
  {
    path: "/account/billing",
    redirectTo: "/book/billing",
    requiresSignIn: true,
    callers: "iOS SubscriptionManagementView.swift:322",
  },
  {
    path: "/account",
    redirectTo: "/book/billing",
    requiresSignIn: true,
    callers: "iOS SubscriptionManagementView.swift:340, :346 (copy names chapterflow.ca/account)",
  },
  {
    path: "/legal/terms",
    redirectTo: null,
    requiresSignIn: false,
    callers: "iOS SettingsView.swift:15",
  },
  {
    path: "/legal/privacy",
    redirectTo: null,
    requiresSignIn: false,
    callers: "iOS SettingsView.swift:14",
  },
  {
    path: "/legal/refund",
    redirectTo: null,
    requiresSignIn: false,
    callers: "iOS SettingsView.swift:16",
  },
  {
    path: "/legal/data-rights",
    redirectTo: null,
    requiresSignIn: false,
    callers: "iOS SettingsView.swift:17",
  },
  {
    path: "/legal/conduct",
    redirectTo: null,
    requiresSignIn: false,
    callers: "none yet (W6-ONBOARDING-TERMS sign-up agreement)",
  },
];

/**
 * Handoff URL the iOS reader advertises (`ReadingFlowView.swift:163-164` at the
 * wave-2 IOS base): `https://<host>/book/{bookId}/chapter/{n}` with `n` the
 * chapter number. The web chapter page lives at
 * `/book/library/[bookId]/chapter/[chapterId]` and resolves numeric chapters.
 * The source is constrained to exactly four segments with an all-digit last
 * segment, so it never shadows `/book/library`, `/book/settings`, `/book/saved`
 * or any other real page (redirects run before the filesystem).
 */
export const HANDOFF_CHAPTER_REDIRECT: NextRedirect = {
  source: "/book/:bookId/chapter/:n(\\d+)",
  destination: "/book/library/:bookId/chapter/:n",
  permanent: false,
};

/** The shape Next.js `redirects()` accepts, restricted to what this table uses. */
export type NextRedirect = {
  source: string;
  destination: string;
  permanent: false;
};

export const LEGAL_REDIRECTS: readonly NextRedirect[] = [
  ...PUBLIC_WEB_URLS.flatMap((entry) =>
    entry.redirectTo === null
      ? []
      : [{ source: entry.path, destination: entry.redirectTo, permanent: false as const }],
  ),
  HANDOFF_CHAPTER_REDIRECT,
];

// ---------------------------------------------------------------------------
// Resolution helpers (pure). Used by tests/public-web-urls.test.ts and by the
// docs/legal/README.md resolution test, so a listed URL is checked the same way
// everywhere. The matcher implements the subset of Next.js (path-to-regexp)
// source syntax this repo's redirects use, and tests/public-web-urls.test.ts
// cross-checks it against Next's own matcher.
// ---------------------------------------------------------------------------

type CompiledSource = { regex: RegExp; names: string[] };

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a redirect `source` into an anchored, case-insensitive RegExp, as
 * Next.js does (strict, insensitive, `/` delimiter). Supported segment forms:
 * a literal, `:name`, `:name(<regex>)` and a trailing `:name*`. Anything else
 * throws, so a new syntax cannot be silently mis-modelled.
 */
export function compileRedirectSource(source: string): CompiledSource {
  if (!source.startsWith("/")) throw new Error(`redirect source must start with "/": ${source}`);
  const names: string[] = [];
  let pattern = "";
  const segments = source.slice(1).split("/");
  segments.forEach((segment, index) => {
    const star = /^:([A-Za-z_][A-Za-z0-9_]*)\*$/.exec(segment);
    if (star) {
      if (index !== segments.length - 1) throw new Error(`":name*" must be last: ${source}`);
      names.push(star[1] ?? "");
      pattern += "(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?";
      return;
    }
    const custom = /^:([A-Za-z_][A-Za-z0-9_]*)\((.+)\)$/.exec(segment);
    if (custom) {
      names.push(custom[1] ?? "");
      pattern += `/(${custom[2]})`;
      return;
    }
    const named = /^:([A-Za-z_][A-Za-z0-9_]*)$/.exec(segment);
    if (named) {
      names.push(named[1] ?? "");
      pattern += "/([^/]+?)";
      return;
    }
    if (/[:()*?+]/.test(segment)) throw new Error(`unsupported source segment "${segment}" in ${source}`);
    pattern += `/${escapeRegex(segment)}`;
  });
  if (pattern === "") pattern = "/";
  return { regex: new RegExp(`^${pattern}$`, "i"), names };
}

/** Params when `pathname` matches `source`, else null. */
export function matchRedirectSource(
  source: string,
  pathname: string,
): Record<string, string> | null {
  const { regex, names } = compileRedirectSource(source);
  const match = regex.exec(pathname);
  if (!match) return null;
  const params: Record<string, string> = {};
  names.forEach((name, i) => {
    const value = match[i + 1];
    if (value !== undefined) params[name] = value;
  });
  return params;
}

function substituteDestination(destination: string, params: Record<string, string>): string {
  return destination.replace(/:([A-Za-z_][A-Za-z0-9_]*)\*?/g, (_whole, name: string) =>
    params[name] ?? "",
  );
}

export type PublicPathResolution = {
  /** The path the browser finally requests from the app router. */
  finalPath: string;
  /** Each redirect applied, in order (Next.js applies the FIRST matching rule). */
  hops: { source: string; from: string; to: string }[];
};

/**
 * Follow `redirects` from `pathname` the way a browser would (first matching
 * rule wins, then the new URL is requested again), up to `maxHops` hops.
 */
export function resolvePublicPath(
  pathname: string,
  redirects: readonly { source: string; destination: string }[],
  maxHops = 5,
): PublicPathResolution {
  const hops: PublicPathResolution["hops"] = [];
  let current = pathname;
  for (let i = 0; i < maxHops; i += 1) {
    let next: string | null = null;
    for (const rule of redirects) {
      const params = matchRedirectSource(rule.source, current);
      if (params) {
        next = substituteDestination(rule.destination, params);
        hops.push({ source: rule.source, from: current, to: next });
        break;
      }
    }
    if (next === null) return { finalPath: current, hops };
    current = next;
  }
  throw new Error(`redirect loop or chain longer than ${maxHops} from ${pathname}`);
}

/** True when `destination` stays on the requesting origin (a rooted path, no scheme, no `//`). */
export function isSameOriginDestination(destination: string): boolean {
  return destination.startsWith("/") && !destination.startsWith("//") && !destination.includes("\\");
}

// --- App Router entry files ------------------------------------------------

export type DirEntry = { name: string; isDirectory: boolean };
export type DirReader = (dir: string) => DirEntry[];

const ENTRY_FILE = /^(page|route)\.(tsx|ts|jsx|js)$/;

/**
 * List every routable entry file (`page.*`, `route.*`) under `appDir`, as
 * `appDir`-relative paths with `/` separators. Private folders (`_x`) are not
 * routable and are skipped. The caller injects the directory reader (for
 * example a `fs.readdirSync` wrapper), so this module stays import-free.
 */
export function listAppEntryFiles(appDir: string, read: DirReader): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of read(rel ? `${appDir}/${rel}` : appDir)) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        if (entry.name.startsWith("_") || entry.name === "node_modules") continue;
        walk(childRel);
      } else if (ENTRY_FILE.test(entry.name)) {
        out.push(childRel);
      }
    }
  };
  walk("");
  return out.sort();
}

type RouteSegment =
  | { kind: "static"; value: string }
  | { kind: "dynamic" }
  | { kind: "catchAll" }
  | { kind: "optionalCatchAll" };

/** URL segments of an entry file (`book/library/[bookId]/page.tsx` → static, static, dynamic). */
export function entryFileSegments(entryFile: string): RouteSegment[] {
  const dirs = entryFile.split("/").slice(0, -1);
  const segments: RouteSegment[] = [];
  for (const dir of dirs) {
    if (/^\(.*\)$/.test(dir) || dir.startsWith("@")) continue; // route groups, parallel slots
    if (/^\[\[\.\.\..+\]\]$/.test(dir)) segments.push({ kind: "optionalCatchAll" });
    else if (/^\[\.\.\..+\]$/.test(dir)) segments.push({ kind: "catchAll" });
    else if (/^\[.+\]$/.test(dir)) segments.push({ kind: "dynamic" });
    else segments.push({ kind: "static", value: dir });
  }
  return segments;
}

/** True when the app router would serve `pathname` from `entryFile`. */
export function entryFileServesPath(entryFile: string, pathname: string): boolean {
  const pattern = entryFileSegments(entryFile)
    .map((segment) => {
      switch (segment.kind) {
        case "static":
          return `/${escapeRegex(segment.value)}`;
        case "dynamic":
          return "/[^/]+";
        case "catchAll":
          return "(?:/[^/]+)+";
        case "optionalCatchAll":
          return "(?:/[^/]+)*";
      }
    })
    .join("");
  return new RegExp(`^${pattern || "/"}$`).test(pathname === "" ? "/" : pathname);
}

/** The `page.*` files (not route handlers) that serve `pathname`. */
export function pagesServingPath(pathname: string, entryFiles: readonly string[]): string[] {
  return entryFiles.filter(
    (file) => /(^|\/)page\.(tsx|ts|jsx|js)$/.test(file) && entryFileServesPath(file, pathname),
  );
}

/**
 * Concrete sample URLs an entry file serves, for shadowing checks: each dynamic
 * segment is tried as a word (`sample`) and as digits (`7`); catch-alls as one
 * and two segments (and none for optional ones).
 */
export function sampleUrlsForEntryFile(entryFile: string): string[] {
  let paths = [""];
  for (const segment of entryFileSegments(entryFile)) {
    const options =
      segment.kind === "static"
        ? [`/${segment.value}`]
        : segment.kind === "dynamic"
          ? ["/sample", "/7"]
          : segment.kind === "catchAll"
            ? ["/sample", "/sample/7"]
            : ["", "/sample", "/sample/7"];
    paths = paths.flatMap((prefix) => options.map((option) => prefix + option));
  }
  return [...new Set(paths.map((p) => p || "/"))];
}

// ---------------------------------------------------------------------------
// Effective dates. The Terms, Privacy, Conduct and Refund pages show the date
// of LEGAL_TERMS_VERSION (lib/legal-entity.ts), so the text a user accepted is
// identified by the version recorded with their consent. Kept here (pure, no
// imports) so the pages pass the version in rather than hand-typing a date.
// ---------------------------------------------------------------------------

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/** "2026-10-01" → "October 1, 2026". Throws on anything that is not a real YYYY-MM-DD date. */
export function formatLegalEffectiveDate(version: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(version);
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!match || !date || date.toISOString().slice(0, 10) !== version) {
    throw new Error(`legal version is not a YYYY-MM-DD date: ${version}`);
  }
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}
