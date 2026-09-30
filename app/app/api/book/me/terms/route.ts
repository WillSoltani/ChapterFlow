import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { nowIso } from "@/app/app/api/book/_lib/keys";
import {
  getUserProfileItem,
  updateUserProfileConsent,
} from "@/app/app/api/book/_lib/user-profile-repo";
import {
  applyTermsAcceptance,
  buildTermsStatus,
  parseTermsAcceptance,
  termsVersionMismatchError,
} from "@/app/app/api/book/_lib/terms-consent-core";
import { LEGAL_TERMS_VERSION } from "@/lib/legal-entity";

export const runtime = "nodejs";

// Consent state is per-user: never cacheable by a shared cache.
const TERMS_CACHE_CONTROL = "private, no-store";

/**
 * GET /book/me/terms — the caller's recorded Terms and Code of Conduct
 * acceptance, the current version, and whether each still needs acceptance.
 */
export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const item = await getUserProfileItem(tableName, user.sub);
    const response = bookOk(buildTermsStatus(item?.profile ?? null, LEGAL_TERMS_VERSION));
    response.headers.set("Cache-Control", TERMS_CACHE_CONTROL);
    return response;
  });
}

/**
 * POST /book/me/terms — body `{"version","documents":["terms"|"conduct",...]}`.
 * Records only the named documents, only at the current `LEGAL_TERMS_VERSION`
 * (another version is 409 `terms_version_mismatch` and nothing is written).
 * Re-accepting the recorded version keeps the original `acceptedAt`. The write
 * touches only the consent attributes. Returns the GET shape built from the
 * item as stored after the write.
 */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const body: unknown = await req.json().catch(() => null);
    const request = parseTermsAcceptance(body);
    if (request.version !== LEGAL_TERMS_VERSION) {
      throw termsVersionMismatchError(LEGAL_TERMS_VERSION);
    }
    const saved = await updateUserProfileConsent(tableName, user.sub, (storedProfile) =>
      applyTermsAcceptance({
        storedProfile,
        request,
        currentVersion: LEGAL_TERMS_VERSION,
        now: nowIso(),
      })
    );
    const response = bookOk(buildTermsStatus(saved?.profile ?? null, LEGAL_TERMS_VERSION));
    response.headers.set("Cache-Control", TERMS_CACHE_CONTROL);
    return response;
  });
}
