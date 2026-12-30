/**
 * `POST /book/me/pairs/invite` seams. The link it mints must be one that the
 * Apple association file claims, so it opens an installed app, and one that a
 * web page serves, for everyone else.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { IOS_UNIVERSAL_LINK_PATHS, aasaPathMatches } from "@/app/_lib/apple-app-site-association";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { listAppEntryFiles, pagesServingPath } from "@/lib/legal-urls";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "inviter-1", email: "inviter@test" });
const EXPIRES_AT = "2026-01-02T00:00:00.000Z";

let activePair: { partnerId: string } | null = null;
const createPairInvite = makeSpy(async (_table: string, _userId: string) => ({
  inviteCode: "ABCD2345",
  expiresAt: EXPIRES_AT,
}));

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/pair-repo": {
    createPairInvite,
    getUserActivePair: async () => activePair,
  },
  "@/app/app/_lib/server-origin": {
    getServerOrigin: async () => "https://app.chapterflow.ca",
  },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  activePair = null;
  createPairInvite.calls.length = 0;
});

function inviteRequest(): Promise<Response> {
  return POST(
    new Request("https://app.chapterflow.ca/app/api/book/me/pairs/invite", {
      method: "POST",
      headers: { authorization: "Bearer test" },
    }),
  ) as unknown as Promise<Response>;
}

test("the minted invite link is /pair/accept/{code}", async () => {
  const response = await inviteRequest();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    inviteCode: "ABCD2345",
    inviteUrl: "https://app.chapterflow.ca/pair/accept/ABCD2345",
    expiresAt: EXPIRES_AT,
  });
  assert.deepEqual(createPairInvite.calls, [["book-table-test", "inviter-1"]]);
});

test("the minted invite link opens an installed app and has a web page for everyone else", async () => {
  const { inviteUrl } = (await (await inviteRequest()).json()) as { inviteUrl: string };
  const { pathname } = new URL(inviteUrl);

  assert.deepEqual(
    IOS_UNIVERSAL_LINK_PATHS.filter((pattern) => aasaPathMatches(pattern, pathname)),
    ["/pair/accept/*"],
    `${pathname} must match a claimed association pattern`,
  );

  const entryFiles = listAppEntryFiles(join(process.cwd(), "app"), (dir) =>
    readdirSync(dir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
    })),
  );
  assert.deepEqual(pagesServingPath(pathname, entryFiles), ["pair/accept/[code]/page.tsx"]);
});

test("a reader who already has a partner gets no invite", async () => {
  activePair = { partnerId: "partner-1" };
  const response = await inviteRequest();
  assert.equal(response.status, 409);
  assert.equal(createPairInvite.calls.length, 0);
});

test("the auth guard error maps to the route envelope without creating an invite", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await inviteRequest();
  assert.equal(response.status, 403);
  assert.equal(createPairInvite.calls.length, 0);
});
