import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "node:test";
import { BillingManagementClient } from "./BillingManagementClient";

// V2-11 (red-team F). The iOS app opens this page. Its old "← Settings"
// back-link led to /book/settings, whose upgrade control starts the web Stripe
// checkout (OD-11: the app must not steer to a web purchase). The page offers
// the portal, the App Store and support, and nothing that sells.

const WEB_UPGRADE_DESTINATION = /\/book\/settings|\/book\/upgrade|checkout|\/pricing|\/upgrade/i;

const hrefsIn = (html: string): string[] =>
  [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? "");

test("no link to the web upgrade", () => {
  const html = renderToStaticMarkup(createElement(BillingManagementClient));
  const hrefs = hrefsIn(html);

  // Not vacuous: the rendered page still carries its support link.
  assert.ok(hrefs.includes("/contact"), `expected the support link, got ${JSON.stringify(hrefs)}`);
  for (const href of hrefs) {
    assert.doesNotMatch(href, WEB_UPGRADE_DESTINATION, `billing page links to ${href}`);
  }
  assert.doesNotMatch(html, /← Settings/);
});

test("the billing sources name no web upgrade destination", () => {
  // The rendered markup only shows the loading state; the source scan covers
  // the states that need a signed-in entitlement (portal, App Store, external).
  for (const file of ["BillingManagementClient.tsx", "billing-view-core.ts"]) {
    const text = readFileSync(path.join(process.cwd(), "app/book/billing", file), "utf8");
    const hrefLiterals = [...text.matchAll(/href=(?:"([^"]*)"|\{?\s*["'`]([^"'`]*)["'`])/g)].map(
      (match) => match[1] ?? match[2] ?? "",
    );
    for (const href of hrefLiterals) {
      assert.doesNotMatch(href, WEB_UPGRADE_DESTINATION, `${file} links to ${href}`);
    }
    assert.doesNotMatch(text, /["'`]\/book\/settings["'`]/, `${file} names /book/settings`);
  }
});
