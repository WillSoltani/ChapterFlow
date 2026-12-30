/**
 * The page a visitor without the app sees for an app link. It must stay true
 * before and after the App Store release, and it must not prefetch routes that
 * send a signed-out visitor to sign-in.
 */
import "../../tests/_lib/dom";

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { cleanup, render, screen } from "@testing-library/react";
import Link from "next/link";
import { Children, isValidElement } from "react";
import type { ReactNode } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { AppLinkInterstitial } from "./AppLinkInterstitial";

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

const previousUrl = process.env.NEXT_PUBLIC_IOS_APP_STORE_URL;

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_IOS_APP_STORE_URL;
});

afterEach(() => {
  cleanup();
  if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_IOS_APP_STORE_URL;
  else process.env.NEXT_PUBLIC_IOS_APP_STORE_URL = previousUrl;
});

const props = {
  icon: null,
  eyebrow: "Eyebrow",
  title: "Title",
  description: "Description",
  primaryLabel: "Primary",
  secondaryLabel: "Secondary",
};

function renderInterstitial() {
  return render(
    <AppRouterContext.Provider value={router}>
      <AppLinkInterstitial {...props} primaryHref="/book/pair-accept" secondaryHref="/books" />
    </AppRouterContext.Provider>,
  );
}

for (const unset of [undefined, "", "  "]) {
  test(`without a listing URL the page says nothing about the app's release: ${JSON.stringify(unset)}`, () => {
    if (unset !== undefined) process.env.NEXT_PUBLIC_IOS_APP_STORE_URL = unset;
    const { container } = renderInterstitial();
    assert.doesNotMatch(container.textContent ?? "", /coming soon/i);
    assert.equal(screen.queryByRole("link", { name: "Open in the App Store" }), null);
  });
}

test("with a listing URL the page links to the App Store", () => {
  process.env.NEXT_PUBLIC_IOS_APP_STORE_URL = "https://apps.apple.com/app/id1234567890";
  renderInterstitial();
  assert.equal(
    screen.getByRole("link", { name: "Open in the App Store" }).getAttribute("href"),
    "https://apps.apple.com/app/id1234567890",
  );
});

/** The `prefetch` prop of each Link the page draws, by href. The DOM does not carry it. */
function linkPrefetch(node: ReactNode, found = new Map<string, unknown>()): Map<string, unknown> {
  Children.forEach(node, (child) => {
    if (!isValidElement<{ href?: string; prefetch?: unknown; children?: ReactNode }>(child)) return;
    if (child.type === Link) found.set(child.props.href ?? "", child.props.prefetch);
    linkPrefetch(child.props.children, found);
  });
  return found;
}

test("links behind sign-in are not prefetched; public links keep the default", () => {
  const gated = "/book/pair-accept?code=ABCD2345";
  const first = linkPrefetch(
    AppLinkInterstitial({ ...props, primaryHref: gated, secondaryHref: "/book/pair-accept" }),
  );
  assert.deepEqual([...first], [[gated, false], ["/book/pair-accept", false]]);

  const second = linkPrefetch(
    AppLinkInterstitial({ ...props, primaryHref: "/dashboard", secondaryHref: "/books" }),
  );
  assert.deepEqual([...second], [["/dashboard", false], ["/books", undefined]]);
});
