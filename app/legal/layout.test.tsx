import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

// V2-01 side effect: the paper folio maps --accent-cyan to --cf-recall-accent-ink,
// which used to be defined only under .landing-dark. The legal chrome renders
// neither .landing-dark nor .cf-public-site, so its links lost their accent and
// the keyboard focus ring fell back to the body text colour. The layout root now
// carries a legal scope that defines the ink and the 2px focus outline.
const globalsCss = () => readFileSync(join(process.cwd(), "app", "globals.css"), "utf8");

test("the /legal layout root carries the legal accent scope", () => {
  const out = html();
  const root = out.match(/^<div\b[^>]*>/)?.[0] ?? "";

  assert.match(root, /class="[^"]*\bcf-legal-scope\b/, "the layout root carries cf-legal-scope");
  assert.doesNotMatch(out, /landing-dark|cf-public-site/, "the scope is not the marketing scope");
});

test("globals.css defines the legal accent ink and the focus ring under that scope", () => {
  const css = globalsCss();
  const tokenRule = css.match(/\.cf-legal-scope\s*\{([^}]*)\}/);
  assert.ok(tokenRule, "a .cf-legal-scope rule exists");
  assert.match(
    tokenRule?.[1] ?? "",
    /--cf-recall-accent-ink:\s*#5265C2\s*;/i,
    "the scope defines the accent-ink token the paper folio reads",
  );

  const focusRule = css.match(/\.cf-legal-scope\s+:focus-visible\s*\{([^}]*)\}/);
  assert.ok(focusRule, "a .cf-legal-scope :focus-visible rule exists");
  assert.match(focusRule?.[1] ?? "", /outline:\s*2px\s+solid\s+var\(--cf-recall-accent-ink\)/);
});
