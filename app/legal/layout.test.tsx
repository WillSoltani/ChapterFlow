import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "node:test";
import LegalLayout from "./layout";

// V2-01 (red-team E). /terms and /privacy redirect to /legal/*, so these pages
// are what a reader lands on from a store listing or an in-app link. They are
// plain legal documents: no marketing navigation, no marketing footer.

const html = () =>
  renderToStaticMarkup(
    createElement(LegalLayout, null, createElement("p", null, "LEGAL-BODY-MARKER")),
  );

test("the /legal layout renders no marketing navigation", () => {
  const out = html();

  assert.doesNotMatch(out, /<nav\b/i, "no navigation landmark");
  assert.doesNotMatch(out, /<footer\b/i, "no marketing footer");
  assert.doesNotMatch(out, /Skip to main content/);
  assert.doesNotMatch(out, /landing-dark|cf-public-site/, "no marketing night-field scope");
  for (const marketingHref of ["/pricing", "/books", "/contact", "/#how-it-works", "/#why-it-works"]) {
    assert.ok(
      !out.includes(`href="${marketingHref}"`),
      `the legal chrome must not link to the marketing route ${marketingHref}`,
    );
  }
  assert.doesNotMatch(out, /Trust &amp; transparency/, "no marketing masthead");
});

test("the /legal layout keeps one focusable main, the paper surface and the way back", () => {
  const out = html();

  assert.equal((out.match(/<main\b/g) ?? []).length, 1);
  assert.match(out, /<main[^>]*id="main"[^>]*tabindex="-1"/);
  assert.match(out, /cf-paper-folio/);
  assert.match(out, /LEGAL-BODY-MARKER/);
  assert.match(out, /href="\/"/, "a brand/home link");
  assert.match(out, /href="\/legal"/, "a link back to the legal hub");
});
