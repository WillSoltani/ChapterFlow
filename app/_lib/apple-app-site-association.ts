/**
 * Apple App Site Association (AASA) — the JSON document Apple fetches from
 * `https://<domain>/.well-known/apple-app-site-association` to enable:
 *   • Universal Links  — deep-link the covered paths straight into the iOS app
 *     (with a normal web fallback when the app isn't installed), and
 *   • Shared Web Credentials — let iOS offer to autofill / save the ChapterFlow
 *     password for the app (the `webcredentials` section below).
 *
 * This module is intentionally free of `server-only` and any AWS/runtime deps so
 * it can be unit-tested in-process. The route handler
 * (`app/.well-known/apple-app-site-association/route.ts`) is a thin wrapper that
 * serializes `resolveAppleAppSiteAssociation(...)` as `application/json` with no
 * redirect, or answers 404 `no-store` when resolution returns null.
 *
 * FAIL CLOSED (CL-056). The Apple Team ID + bundle id are read from env (see
 * docs/ENVIRONMENT.md §G) and are never hardcoded or invented. The document is
 * built only for a Team ID of exactly 10 characters of `[A-Z0-9]` and a
 * well-formed reverse-DNS bundle id. Anything else (unset, a placeholder, wrong
 * length, lowercase, a malformed bundle id) resolves to null, so no code path
 * produces a document that claims links for an app identifier no signed app has.
 */

/**
 * The URL paths iOS treats as Universal Links: the single source of truth for
 * the served document and for docs/ios/UNIVERSAL-LINKS.md (a test pins both).
 *
 * Each pattern must be one the iOS `DeepLink` parser handles at the wave base
 * (`parsePair` for `/pair/accept/{code}`, `review`) AND have a web fallback page
 * (`app/pair/accept/[code]/page.tsx`, `app/review/page.tsx`).
 *
 * Deliberately NOT claimed (CR2-unaudited-surfaces-and-residual-contract-03):
 *   • `/book/*` — under AASA semantics `*` crosses `/`, so it claimed every web
 *     page under /book (billing, settings, admin, library) and would bounce
 *     Safari links the app opens back into an app that cannot show them.
 *   • `/gift/*`, `/ref/*` — OD-11 removed in-app gift redemption and cut
 *     referrals; iOS parses both to `unknown`.
 *   • `/pair/{code}` — the older invite link. The server now mints
 *     `/pair/accept/{code}`; links already sent keep their web redirect.
 *   • `/book/library/...` — no iOS parser for it at the base. Owner question;
 *     adding it is a one-line change here once an iOS package parses it.
 */
export const IOS_UNIVERSAL_LINK_PATHS = ["/pair/accept/*", "/review"] as const;

/** Default iOS bundle id (fixed for the ChapterFlow app). Overridable via env. */
export const DEFAULT_IOS_BUNDLE_ID = "com.chapterflow.ios";

/** An Apple Developer Team ID (App ID Prefix): exactly 10 uppercase letters or digits. */
const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/;

/**
 * A reverse-DNS bundle id: two or more dot-separated labels of letters, digits
 * and hyphens, each starting and ending with a letter or digit.
 */
const IOS_BUNDLE_ID =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function isValidAppleTeamId(value: string): boolean {
  return APPLE_TEAM_ID.test(value);
}

export function isValidIosBundleId(value: string): boolean {
  return IOS_BUNDLE_ID.test(value);
}

type EnvLike = Record<string, string | undefined>;

/**
 * Resolve the fully-qualified Apple app identifier `"<TeamID>.<bundleId>"` from
 * env, or null when the Team ID or bundle id is not valid. Surrounding
 * whitespace (for example a trailing newline from a pasted secret) is trimmed
 * before validation. An unset or empty bundle id uses the default; a set but
 * malformed one is rejected rather than silently replaced.
 */
export function resolveAppleAppId(env: EnvLike = process.env): string | null {
  const teamId = env.IOS_APP_TEAM_ID?.trim() ?? "";
  const bundleId = env.IOS_APP_BUNDLE_ID?.trim() || DEFAULT_IOS_BUNDLE_ID;
  if (!isValidAppleTeamId(teamId) || !isValidIosBundleId(bundleId)) return null;
  return `${teamId}.${bundleId}`;
}

/** True when `appId` is `<valid Team ID>.<valid bundle id>`. */
function isValidAppleAppId(appId: string): boolean {
  const dot = appId.indexOf(".");
  if (dot < 0) return false;
  return isValidAppleTeamId(appId.slice(0, dot)) && isValidIosBundleId(appId.slice(dot + 1));
}

export type AppleAppSiteAssociation = {
  applinks: {
    /** Empty per Apple's spec — required key, no legacy app entries. */
    apps: string[];
    details: Array<{
      appID: string;
      /** Modern alias for `appID`; harmless to include for forward-compat. */
      appIDs: string[];
      paths: string[];
    }>;
  };
  webcredentials: {
    apps: string[];
  };
};

/**
 * Build the AASA document for a single app identifier, or null when `appID`
 * is not `<valid Team ID>.<valid bundle id>`. The builder re-validates so a
 * caller that skips `resolveAppleAppId` still cannot serve a placeholder.
 */
export function buildAppleAppSiteAssociation(
  appID: string,
): AppleAppSiteAssociation | null {
  if (!isValidAppleAppId(appID)) return null;
  const paths = [...IOS_UNIVERSAL_LINK_PATHS];
  return {
    applinks: {
      apps: [],
      details: [
        {
          appID,
          appIDs: [appID],
          paths,
        },
      ],
    },
    webcredentials: {
      apps: [appID],
    },
  };
}

/** The document for `env`, or null when the identifiers do not validate (serve 404). */
export function resolveAppleAppSiteAssociation(
  env: EnvLike = process.env,
): AppleAppSiteAssociation | null {
  const appId = resolveAppleAppId(env);
  return appId === null ? null : buildAppleAppSiteAssociation(appId);
}

/**
 * Apple's `paths` wildcard semantics: `*` matches any run of characters
 * (including none, and including `/`), `?` matches exactly one character, and
 * everything else is literal and case-sensitive. `NOT ` exclusions are not
 * modelled, so a pattern using one throws instead of being mis-matched.
 */
export function aasaPathMatches(pattern: string, pathname: string): boolean {
  if (pattern.startsWith("NOT ")) {
    throw new Error(`AASA "NOT " exclusions are not modelled: ${pattern}`);
  }
  let source = "";
  for (const char of pattern) {
    if (char === "*") source += "[\\s\\S]*";
    else if (char === "?") source += "[\\s\\S]";
    else source += char.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${source}$`).test(pathname);
}
