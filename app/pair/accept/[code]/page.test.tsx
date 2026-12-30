/**
 * Invite links now point at /pair/accept/{code}; links sent earlier point at
 * /pair/{code}. A visitor without the app must end up at the same web pairing
 * URL from either one. That URL is under /book, so the middleware sends a
 * signed-out visitor to sign-in and back in both cases.
 */
import "../../../../tests/_lib/dom";

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { cleanup, render, screen } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NextRequest } from "next/server";
import { isProtectedSurfacePath } from "@/lib/protected-surface";
import { GET as oldInviteLink } from "../../[code]/route";
import PairAcceptFallbackPage from "./page";

// next/link's idle-callback fallback reads `self`, which jsdom globals omit.
Object.defineProperty(globalThis, "self", { configurable: true, writable: true, value: globalThis });

const router = {
  push() {},
  replace() {},
  refresh() {},
  back() {},
  forward() {},
  prefetch() {},
} as unknown as AppRouterInstance;

afterEach(() => {
  cleanup();
});

/** Where the page's main button leads. Next hands a page its params percent-encoded. */
async function newLinkDestination(code: string): Promise<string | null> {
  const page = await PairAcceptFallbackPage({
    params: Promise.resolve({ code: encodeURIComponent(code) }),
  });
  render(<AppRouterContext.Provider value={router}>{page}</AppRouterContext.Provider>);
  return screen.getByRole("link", { name: "Continue on the web" }).getAttribute("href");
}

/** Where the old redirect leads. Next hands a route handler its params decoded. */
async function oldLinkDestination(code: string): Promise<string> {
  const response = await oldInviteLink(
    new NextRequest(`https://app.chapterflow.ca/pair/${encodeURIComponent(code)}`),
    { params: Promise.resolve({ code }) },
  );
  assert.equal(response.status, 307);
  const location = new URL(response.headers.get("location") ?? "");
  return location.pathname + location.search;
}

for (const code of ["ABCD2345", "abcd2345", " abcd2345 ", "ABCD2345\n"]) {
  test(`old and new invite links lead to the same web pairing URL: ${JSON.stringify(code)}`, async () => {
    const destination = await newLinkDestination(code);
    assert.equal(destination, "/book/pair-accept?code=ABCD2345");
    assert.equal(await oldLinkDestination(code), destination);
  });
}

test("the page itself is public and what it leads to asks for sign-in", () => {
  assert.equal(isProtectedSurfacePath("/pair/accept/ABCD2345"), false);
  assert.equal(isProtectedSurfacePath("/book/pair-accept"), true);
});

test("the page does not say a pairing exists before the invite is accepted", async () => {
  await newLinkDestination("ABCD2345");
  assert.equal(screen.queryByText(/paired/i), null);
  assert.ok(screen.getByText("Reading partner invite"));
});
