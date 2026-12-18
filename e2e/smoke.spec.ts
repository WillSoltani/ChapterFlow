import { test, expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import {
  ORPHAN_BOOK_SLUGS,
  CANONICAL_BOOK_SLUGS,
  resolveCanonicalBookSlug,
} from "../lib/book-slug-aliases";

// Smoke suite: confirms the critical funnels and the authed app shell actually
// render in a real browser — not that specific seeded content exists. Catches
// 500s, white screens, crashed client components, and auth bounces.

async function expectNoErrorOverlay(page: Page): Promise<void> {
  await expect(
    page.getByText(
      /Application error|Unhandled Runtime Error|This page could not be found/i,
    ),
  ).toHaveCount(0);
}

async function expectNotBlank(page: Page): Promise<void> {
  const text = (await page.locator("body").innerText()).trim();
  expect(text.length).toBeGreaterThan(20);
}

// Touch targets are a property of the RESTING layout. Entrance reveals
// (SectionReveal's translateY settle) leave a fractional transform on an
// ancestor for a few frames, and a transformed rect is computed in float
// precision: a 44px button then reads 43.99997px. Wait until the element's
// rect is unchanged across an animation frame before measuring it.
async function settledBox(
  target: Locator,
): Promise<{ width: number; height: number } | null> {
  return target.evaluate(async (element) => {
    const frame = () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    let previous = element.getBoundingClientRect();
    for (let i = 0; i < 180; i += 1) {
      await frame();
      const next = element.getBoundingClientRect();
      if (
        next.top === previous.top &&
        next.left === previous.left &&
        next.width === previous.width &&
        next.height === previous.height
      ) {
        break;
      }
      previous = next;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0
      ? { width: rect.width, height: rect.height }
      : null;
  });
}

async function expectMinimumTouchTarget(
  target: Locator,
  label: string,
): Promise<void> {
  await expect(target, `${label} should be visible`).toBeVisible();
  const box = await settledBox(target);
  expect(box, `${label} should have a layout box`).toBeTruthy();
  expect(box!.height, `${label} height`).toBeGreaterThanOrEqual(44);
  expect(box!.width, `${label} width`).toBeGreaterThanOrEqual(44);
}

async function scrollToViewportCenter(target: Locator): Promise<void> {
  await target.evaluate((element) => {
    const root = document.documentElement;
    const previousBehavior = root.style.scrollBehavior;
    const top = window.scrollY + element.getBoundingClientRect().top;
    root.style.scrollBehavior = "auto";
    window.scrollTo(0, Math.max(0, top - window.innerHeight / 2));
    root.style.scrollBehavior = previousBehavior;
  });
}

// Under reduced motion (OS media query or the in-app toggle) the film reel is
// quantised to a handful of discrete frames and FramePin skips its transform
// (WCAG 2.3.3); the copy must still read in its final, fully-arrived state and
// nothing may loop forever.
async function expectReducedMotionFinalState(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: /stop forgetting/i })).toBeVisible();

  const library = page.locator("#library");
  await expect(library).toHaveCount(1);
  // Scroll to the END of the chapter so its "hold" pins are up.
  await library.evaluate((el) => {
    const r = el.getBoundingClientRect();
    window.scrollTo({
      top: r.top + window.scrollY + r.height - window.innerHeight - 2,
      behavior: "instant" as ScrollBehavior,
    });
  });
  await page.waitForTimeout(400);
  await expect(library.locator("[data-frame-pin]").first()).toHaveCSS("transform", "none");
  await expect(
    library.getByRole("heading", { name: /books\. every one a building/i }),
  ).toBeVisible();

  const continuousAnimations = await page.evaluate(() =>
    document
      .getAnimations()
      .filter((animation) => animation.effect?.getTiming().iterations === Infinity)
      .map((animation) => {
        const target = (animation.effect as KeyframeEffect | null)?.target;
        return target instanceof Element
          ? target.tagName.toLowerCase() + "." + Array.from(target.classList).join(".")
          : "unknown-target";
      }),
  );
  expect(continuousAnimations).toEqual([]);
}

// The film reel loads each film from one pack through a worker
// (components/film/film-worker.ts). On the landing page the worker must
// start, a missing pack must fall back to the per-frame path without an
// unhandled error, and nothing may trip the Content-Security-Policy or throw
// from the film code. CI has no pack or frame files (every film request
// 404s); locally the packs exist, so the pack is answered 404 here.
async function expectFilmWorkerFallsBackCleanly(page: Page, context: BrowserContext): Promise<void> {
  await context.route(/\/films\/[^/?#]+\/pack\.bin/, (route) =>
    route.fulfill({ status: 404, contentType: "text/plain", body: "missing" }),
  );
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`uncaught: ${error.message}`));
  page.on("console", (message) => {
    const text = message.text();
    if (/Content[ -]Security[ -]Policy|Refused to (load|execute|create|connect|run)/i.test(text)) problems.push(`csp: ${text}`);
    if (/Uncaught|Unhandled/i.test(text)) problems.push(`uncaught (${message.type()}): ${text}`);
  });
  const workerStarted = page.waitForEvent("worker", { timeout: 20_000 });
  const res = await page.goto("/");
  expect(res?.status()).toBeLessThan(400);
  const worker = await workerStarted;
  let workerClosed = false;
  worker.on("close", () => {
    workerClosed = true;
  });
  await page.waitForFunction(
    () => ((window as unknown as { __filmStats?: { packFallbacks: number } }).__filmStats?.packFallbacks ?? 0) >= 1,
    null,
    { timeout: 20_000 },
  );
  // Let the per-frame path run for a moment (in CI its frames 404 too).
  await page.waitForTimeout(1500);
  const stats = await page.evaluate(() => {
    const s = (window as unknown as { __filmStats: { mode: string; packRequests: number; packFallbacks: number } }).__filmStats;
    return { mode: s.mode, packRequests: s.packRequests, packFallbacks: s.packFallbacks };
  });
  expect(stats.packRequests, "the worker asked for the first film's pack").toBeGreaterThan(0);
  expect(stats.mode, "the film fell back to frames").toBe("frames");
  expect(workerClosed, "the worker is still running (a missing pack is not a crash)").toBe(false);
  expect(problems, problems.join("\n")).toEqual([]);
}

// Public marketing / funnel pages — server-rendered, no auth or DB needed.
test.describe("public funnel", () => {
  test("landing page renders", async ({ page }) => {
    const res = await page.goto("/");
    expect(res?.status()).toBeLessThan(400);
    await expect(page).toHaveTitle(/ChapterFlow/i);
    await expect(page.getByText(/stop forgetting/i).first()).toBeVisible();
  });

  test("pricing page renders", async ({ page }) => {
    const res = await page.goto("/pricing");
    expect(res?.status()).toBeLessThan(400);
    await expect(page).toHaveTitle(/pricing/i);
    await expectNoErrorOverlay(page);
    await expectNotBlank(page);
  });

  test("signup page renders", async ({ page }) => {
    const res = await page.goto("/signup");
    expect(res?.status()).toBeLessThan(400);
    await expect(page.getByText(/start reading smarter/i).first()).toBeVisible();
  });
});

// Landing (MEMORY PALACE film reel) regressions — the three behaviours most at
// risk of silent breakage: the mobile hero above the fold (a conversion bug if
// the headline/CTA land below it), the scrub's reduced-motion fallback (WCAG
// 2.3.3), and a present/clickable primary CTA. Run in dev mode (DEV_AUTH_BYPASS,
// no data plane).
test.describe("landing redesign", () => {
  test("at 390px the headline and CTA are above the fold on first paint", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");

    const h1 = page.locator("main h1").first();
    await expect(h1).toBeVisible();
    const cta = page.locator("#hero").getByRole("link", { name: /^start free/i });
    await expect(cta).toBeVisible();

    const h1Box = await h1.boundingBox();
    const ctaBox = await cta.boundingBox();
    expect(h1Box, "headline must have a layout box").toBeTruthy();
    expect(ctaBox, "CTA must have a layout box").toBeTruthy();
    // Headline precedes the CTA, both inside the first viewport (no scroll).
    expect(h1Box!.y).toBeLessThan(ctaBox!.y);
    expect(ctaBox!.y + ctaBox!.height).toBeLessThanOrEqual(844);
  });

  test("film worker starts and a missing pack falls back cleanly", async ({ page, context }) => {
    await expectFilmWorkerFallsBackCleanly(page, context);
  });

  test("primary 'Start free' CTA is present and clickable", async ({
    page,
  }) => {
    await page.goto("/");
    const cta = page.locator("#hero").getByRole("link", { name: /^start free/i });
    await expect(cta).toBeVisible();
    await expect(cta).toBeEnabled();
    expect(await cta.getAttribute("href")).toBeTruthy();
  });

  test("with reduced motion, the library chapter is legible and the scrub is stepped", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    const section = page.locator("#library");
    await expect(section).toHaveCount(1);
    // Scroll to the END of the chapter so its "hold" pins are up.
    await section.evaluate((el) => {
      const r = el.getBoundingClientRect();
      window.scrollTo({ top: r.top + window.scrollY + r.height - window.innerHeight - 2, behavior: "instant" as ScrollBehavior });
    });
    await page.waitForTimeout(400);

    // Under reduced motion the film is quantised to a handful of discrete
    // frames (no continuous scrub, WCAG 2.3.3); FramePin skips its transform.
    const pin = section.locator("[data-frame-pin]").first();
    await expect(pin).toHaveCSS("transform", "none");

    // ... and the chapter heading is rendered and legible at rest.
    await expect(section.getByRole("heading", { name: /books\. every one a building/i })).toBeVisible();
  });
});

const PUBLIC_RECALL_ROUTES = [
  "/",
  "/pricing",
  "/books",
  "/contact",
] as const;

test.describe("shared Recall public chrome", () => {
  for (const path of PUBLIC_RECALL_ROUTES) {
    test(`${path} has one shared shell and no mobile overflow`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const res = await page.goto(path);
      expect(res?.status()).toBeLessThan(400);
      await expectNoErrorOverlay(page);
      await expect(page.locator("header.rl-nav")).toHaveCount(1);
      await expect(page.locator("main#main")).toHaveCount(1);
      await expect(page.locator("footer.rl-public-footer")).toHaveCount(1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        ),
        `${path} must not overflow horizontally at 390px`,
      ).toBe(true);
    });
  }

  for (const [path, label] of [
    ["/books", "Books"],
    ["/pricing", "Pricing"],
    ["/contact", "Support"],
  ] as const) {
    test(`${path} desktop navigation has a non-color current-route marker`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(path);
      const current = page
        .locator("header.rl-nav nav[aria-label='Primary']")
        .getByRole("link", { name: label });
      await expect(current).toHaveAttribute("aria-current", "page");
      await expect(current.locator("[data-public-current-marker]")).toBeVisible();
    });
  }

  test("mobile menu traps focus, restores it, and unlocks after navigation", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pricing");

    const trigger = page.getByRole("button", { name: "Open navigation menu" });
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox?.width).toBeGreaterThanOrEqual(44);
    expect(triggerBox?.height).toBeGreaterThanOrEqual(44);

    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Navigation" });
    const close = page.getByRole("button", { name: "Close navigation menu" });
    await expect(dialog).toBeVisible();
    await expect(close).toBeFocused();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("hidden");

    // Auth status resolves asynchronously. Wait until the final menu action is
    // present before asserting first↔last wraparound, otherwise the trap can
    // correctly wrap to the last navigation link that existed at keydown time.
    const menuAction = dialog.getByRole("link", {
      name: /start free|dashboard/i,
    });
    await expect(menuAction).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(menuAction).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

    await page.keyboard.press("Space");
    await page
      .getByRole("dialog", { name: "Navigation" })
      .getByRole("link", { name: "Books" })
      .click();
    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("dialog", { name: "Navigation" })).toHaveCount(0);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
  });

  test("skip link is first and moves keyboard focus to main", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/contact");
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to main content" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("main#main")).toBeFocused();
  });

  test("1024px breakpoint closes the mobile dialog without an orphan lock", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1023, height: 900 });
    await page.goto("/pricing");
    const trigger = page.getByRole("button", { name: "Open navigation menu" });
    await expect(trigger).toBeVisible();
    await expect(
      page.locator("header.rl-nav nav[aria-label='Primary']"),
    ).toBeHidden();
    await trigger.click();
    await expect(page.getByRole("dialog", { name: "Navigation" })).toBeVisible();

    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(page.getByRole("dialog", { name: "Navigation" })).toHaveCount(0);
    await expect(trigger).toBeHidden();
    await expect(
      page.locator("header.rl-nav nav[aria-label='Primary']"),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "ChapterFlow home" })).toBeFocused();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
  });

  test("home persistent CTA appears only after the hero boundary", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const headerAction = page.locator("header.rl-nav").getByRole("link", {
      name: /start free|dashboard/i,
    });
    const heroAction = page.locator("#hero").getByRole("link", { name: /^start free/i });
    await expect(heroAction).toBeVisible();
    const heroActionBox = await heroAction.boundingBox();
    expect(heroActionBox?.height).toBeGreaterThanOrEqual(44);
    await expect(headerAction).toHaveCount(0);

    await page.evaluate(() => {
      const sentinel = document.querySelector<HTMLElement>("[data-public-hero-end]");
      if (!sentinel) throw new Error("missing public hero boundary");
      window.scrollTo(0, sentinel.offsetTop + 120);
    });
    await expect(headerAction).toHaveCount(1);

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(headerAction).toHaveCount(0);
  });

  test("/contact defers the persistent CTA until after its masthead", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/contact");
    const headerAction = page.locator("header.rl-nav").getByRole("link", {
      name: /start free|dashboard/i,
    });
    await expect(headerAction).toHaveCount(0);

    await page.evaluate(() => {
      const sentinel = document.querySelector<HTMLElement>("[data-public-hero-end]");
      if (!sentinel) throw new Error("missing public masthead boundary");
      window.scrollTo(0, sentinel.offsetTop + 120);
    });
    await expect(headerAction).toHaveCount(1);
  });

  test("books persistent CTA yields only to an in-view equivalent CTA", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/books");
    const headerAction = page.locator("header.rl-nav").getByRole("link", {
      name: /start free|dashboard/i,
    });
    await expect(headerAction).toHaveCount(0);

    await page.evaluate(() => {
      const sentinel = document.querySelector<HTMLElement>("[data-public-hero-end]");
      if (!sentinel) throw new Error("missing public hero boundary");
      window.scrollTo(0, sentinel.offsetTop + 120);
    });
    await expect(headerAction).toHaveCount(1);

    const requestHeading = page.getByRole("heading", {
      name: /not finding what you are looking for/i,
    });
    await scrollToViewportCenter(requestHeading);
    await expect(requestHeading).toBeInViewport();
    await expect(headerAction).toHaveCount(1);

    const suppressionZone = page.locator(
      "main [data-public-sticky-cta-suppress]",
    );
    await suppressionZone.scrollIntoViewIfNeeded();
    await expect(suppressionZone).toBeInViewport();
    await expect(headerAction).toHaveCount(0);
  });

  test("home persistent CTA yields only while replacement signup links are visible", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const headerAction = page.locator("header.rl-nav").getByRole("link", {
      name: /start free|dashboard/i,
    });

    await page.evaluate(() => {
      const sentinel = document.querySelector<HTMLElement>("[data-public-hero-end]");
      if (!sentinel) throw new Error("missing public hero boundary");
      window.scrollTo(0, sentinel.offsetTop + 120);
    });
    await expect(headerAction).toHaveCount(1);

    const pricingHeading = page.locator("#recall-pricing-headline");
    await scrollToViewportCenter(pricingHeading);
    await expect(pricingHeading).toBeInViewport();
    await expect(headerAction).toHaveCount(1);

    const pricingAction = page
      .locator("#pricing [data-public-sticky-cta-suppress]")
      .first();
    const closingAction = page.locator(
      '[aria-labelledby="recall-close-headline"] [data-public-sticky-cta-suppress]',
    );

    for (const zone of [pricingAction, closingAction]) {
      await zone.scrollIntoViewIfNeeded();
      await expect(zone).toBeInViewport();
      await expect(headerAction).toHaveCount(0);

      await scrollToViewportCenter(pricingHeading);
      await expect(zone).not.toBeInViewport();
      await expect(headerAction).toHaveCount(1);
    }
  });

  test("pricing suppresses only visible signup links and returns through its FAQ", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/pricing");
    const headerAction = page.locator("header.rl-nav").getByRole("link", {
      name: /start free|dashboard/i,
    });
    const pricingAction = page
      .locator("#pricing [data-public-sticky-cta-suppress]")
      .first();
    const lastFaq = page.locator("#pricing button[aria-expanded]").last();

    await scrollToViewportCenter(lastFaq);
    await expect(lastFaq).toBeInViewport();
    await expect(headerAction).toHaveCount(1);

    await pricingAction.scrollIntoViewIfNeeded();
    await expect(pricingAction).toBeInViewport();
    await expect(headerAction).toHaveCount(0);

    await scrollToViewportCenter(lastFaq);
    await expect(lastFaq).toBeInViewport();
    for (const action of await page
      .locator("#pricing [data-public-sticky-cta-suppress]")
      .all()) {
      await expect(action).not.toBeInViewport();
    }
    await expect(headerAction).toHaveCount(1);

    const footerAction = page.locator("footer [data-public-sticky-cta-suppress]");
    await footerAction.scrollIntoViewIfNeeded();
    await expect(footerAction).toBeInViewport();
    await expect(headerAction).toHaveCount(0);
  });

  test("primary public actions retain 44px mobile touch targets", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const path of [
      "/",
      "/pricing",
      "/books",
      "/contact",
    ] as const) {
      await page.goto(path);
      const actions = page.locator(
        'main a[href^="/auth/login"], main button[type="submit"], footer a[href^="/auth/login"]',
      );
      const boxes = await actions.evaluateAll(async (elements) => {
        // Same resting-layout rule as settledBox(): let entrance reveals finish
        // (every rect unchanged across a frame) before measuring.
        const frame = () =>
          new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const snapshot = () =>
          elements
            .map((element) => {
              const r = element.getBoundingClientRect();
              return `${r.top},${r.left},${r.width},${r.height}`;
            })
            .join("|");
        let previous = snapshot();
        for (let i = 0; i < 180; i += 1) {
          await frame();
          const next = snapshot();
          if (next === previous) break;
          previous = next;
        }
        return elements.flatMap((element) => {
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          return rect.width > 0 &&
            rect.height > 0 &&
            style.display !== "none" &&
            style.visibility !== "hidden"
            ? [{ width: rect.width, height: rect.height }]
            : [];
        });
      });
      expect(boxes.length, `${path} should expose at least one primary action`).toBeGreaterThan(0);

      for (const [index, box] of boxes.entries()) {
        expect(box.height, `${path} primary action ${index} height`).toBeGreaterThanOrEqual(44);
        expect(box.width, `${path} primary action ${index} width`).toBeGreaterThanOrEqual(44);
      }
    }

    await page.goto("/books");
    await expectMinimumTouchTarget(
      page.getByRole("link", { name: /^start reading/i }).first(),
      "/books featured reading action",
    );

    await page.getByRole("textbox", { name: "Search books" }).fill("atomic");
    await expectMinimumTouchTarget(
      page.getByRole("button", { name: "Clear search" }),
      "/books search clear action",
    );
  });

  test("OS reduced motion renders the meaningful final state", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expectReducedMotionFinalState(page);
  });

  test("in-app reduced motion matches the OS final state", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "book-accelerator:preferences:v2",
        JSON.stringify({
          appearance: { theme: "dark", reducedMotion: true },
        }),
      );
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-motion", "reduced");
    await expectReducedMotionFinalState(page);
  });
});

// Plain legal chrome (V2-01). /terms and /privacy redirect to /legal/*, so these
// are documents a reader reaches from a store listing or an in-app link: no site
// navigation, no marketing footer, no night-field masthead and no persistent
// CTA. Every test that navigates to /legal/* lives in this block (and nothing
// else does), so `--grep "plain legal chrome"` selects exactly the legal tests.
const LEGAL_ROUTES = ["/legal", "/legal/privacy", "/legal/cookies"] as const;

test.describe("plain legal chrome", () => {
  for (const path of LEGAL_ROUTES) {
    test(`${path} has the plain legal chrome and no mobile overflow`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const res = await page.goto(path);
      expect(res?.status()).toBeLessThan(400);
      await expectNoErrorOverlay(page);
      await expect(page.locator("main#main")).toHaveCount(1);
      await expect(page.locator("header.rl-nav")).toHaveCount(0);
      await expect(page.locator("footer.rl-public-footer")).toHaveCount(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        ),
        `${path} must not overflow horizontally at 390px`,
      ).toBe(true);
    });

    test(`${path} has no persistent CTA and no masthead boundary`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(path);
      await expect(page.locator("[data-public-hero-end]")).toHaveCount(0);
      await expect(
        page.getByRole("link", { name: /start free|dashboard/i }),
      ).toHaveCount(0);

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await expect(
        page.getByRole("link", { name: /start free|dashboard/i }),
      ).toHaveCount(0);
    });

    test(`${path} header links keep 44px mobile touch targets`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(path);
      const header = page.locator("header").first();
      await expectMinimumTouchTarget(
        header.getByRole("link", { name: "ChapterFlow home" }),
        `${path} header home link`,
      );
      await expectMinimumTouchTarget(
        header.getByRole("link", { name: "Legal & policies" }),
        `${path} header Legal & policies link`,
      );
    });
  }

  test("paper folio keyboard focus uses the contrast-safe Recall ink", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/legal/privacy");
    const policyLink = page.getByRole("link", { name: "Cookie Policy" });
    await policyLink.focus();
    await expect(policyLink).toHaveCSS("outline-color", "rgb(82, 101, 194)");
    await expect(policyLink).toHaveCSS("outline-width", "2px");
  });

  test("cookie inventory keeps labels and duration values visible on phones", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/legal/cookies");
    const essential = page.locator('dl[aria-label="Essential cookies"]');
    await expect(essential).toBeVisible();
    await expect(essential.locator("div").first()).toContainText("Duration");
    await expect(essential.locator("div").first()).toContainText("1 hour");
    await expect(page.locator('table[aria-label="Essential cookies"]')).toBeHidden();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
    ).toBe(true);
  });
});

// Authenticated app shell — reachable locally via DEV_AUTH_BYPASS=1 (set by the
// `dev` script). Book data may be empty without BOOK_TABLE_NAME, so we assert
// the shell renders and the route does not bounce to auth or crash.
//
// IMPORTANT: these run ONLY in the dev-bypass E2E mode (E2E_MODE unset/"dev").
// They prove the shell renders with auth bypassed and no data plane — they do
// NOT prove the production bundle, real-auth redirects, or DynamoDB-backed pages
// work. That coverage is the "@prod" block below, run against `next start`.
test.describe("app shell (dev-auth-bypass)", () => {
  for (const path of ["/dashboard", "/book", "/book/library", "/book/progress"]) {
    test(`${path} renders without error`, async ({ page }) => {
      const res = await page.goto(path);
      expect(res?.status()).toBeLessThan(400);
      await expect(page).toHaveURL(new RegExp(escapeRegex(path)));
      await expectNoErrorOverlay(page);
      await expectNotBlank(page);
    });
  }
});

// PROD-DUP: retired book slugs must 308-redirect to their canonical slug. The
// redirect lives in middleware.ts (NOT next.config redirects(), which match
// case-INSENSITIVELY and would loop the case-only Getting-Things-Done rename onto
// the live canonical) and runs before the auth bounce, so the first hop is the
// canonical redirect — verifiable in dev mode. maxRedirects:0 stops at that hop
// so we assert the 308 + canonical Location exactly, and that no canonical
// self-redirects (the loop-bug regression guard).
test.describe("orphan book-slug redirects (PROD-DUP)", () => {
  const BASE = "http://127.0.0.1:3000";

  // Cover EVERY retired slug — including the uppercase `Getting-Things-Done` and
  // the apostrophe `you-can't-hurt-me`, the two with non-trivial matching
  // semantics — so the suite can't go green while a case-only or encoding edge
  // silently breaks. encodeURIComponent leaves these slugs' chars untouched, so
  // each is requested in its literal form.
  for (const orphan of ORPHAN_BOOK_SLUGS) {
    const canonical = resolveCanonicalBookSlug(orphan);
    test(`detail: ${orphan} → ${canonical}`, async ({ request }) => {
      const res = await request.get(
        `/book/library/${encodeURIComponent(orphan)}`,
        { maxRedirects: 0 },
      );
      expect(res.status(), `${orphan} should 308`).toBe(308);
      const loc = new URL(res.headers()["location"]!, BASE);
      expect(loc.pathname).toBe(`/book/library/${canonical}`);
    });
  }

  test("reader subtree is preserved", async ({ request }) => {
    const res = await request.get(
      "/book/library/art-of-war/chapter/laying-plans",
      { maxRedirects: 0 },
    );
    expect(res.status()).toBe(308);
    const loc = new URL(res.headers()["location"]!, BASE);
    expect(loc.pathname).toBe(
      "/book/library/the-art-of-war/chapter/laying-plans",
    );
  });

  test("percent-encoded apostrophe resolves (you-can%27t-hurt-me)", async ({
    request,
  }) => {
    const res = await request.get("/book/library/you-can%27t-hurt-me", {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(308);
    const loc = new URL(res.headers()["location"]!, BASE);
    expect(loc.pathname).toBe("/book/library/you-cant-hurt-me");
  });

  // No canonical slug may redirect to itself — the failure mode of a
  // case-insensitive next.config redirect on the case-only rename
  // (Getting-Things-Done). This is the regression guard for the loop bug.
  for (const canonical of CANONICAL_BOOK_SLUGS) {
    test(`canonical ${canonical} does not self-redirect`, async ({ request }) => {
      const path = `/book/library/${canonical}`;
      const res = await request.get(path, { maxRedirects: 0 });
      if (res.status() >= 300 && res.status() < 400) {
        const loc = new URL(res.headers()["location"]!, BASE);
        expect(loc.pathname, `${path} must not redirect to itself`).not.toBe(
          path,
        );
      }
    });
  }
});

// Production-bundle smoke — runs ONLY in E2E_MODE=prod, against `next build` +
// `next start` (NODE_ENV=production, no DEV_AUTH_BYPASS). This catches
// prod-build-only crashes and dev/prod hydration drift that the dev-bypass
// shell tests above cannot, and it asserts the REAL middleware auth bounce: an
// unauthenticated request to a protected route must redirect to /auth/login
// (with a returnTo back to the original path). With auth bypassed in dev mode
// this bounce is invisible, so it is verified here exclusively.
test.describe("prod-build smoke (@prod)", () => {
  test("public landing renders on the prod bundle @prod", async ({ page }) => {
    const res = await page.goto("/");
    expect(res?.status()).toBeLessThan(400);
    await expect(page).toHaveTitle(/ChapterFlow/i);
    await expectNoErrorOverlay(page);
    await expectNotBlank(page);
  });

  test("film worker starts and a missing pack falls back cleanly on the prod bundle @prod", async ({ page, context }) => {
    await expectFilmWorkerFallsBackCleanly(page, context);
  });

  for (const path of ["/dashboard", "/book", "/book/library"]) {
    test(`${path} bounces unauthenticated visitor to /auth/login @prod`, async ({
      request,
    }) => {
      // /auth/login is a 302 redirector that immediately hands off to the Cognito
      // hosted UI, so its URL never becomes a browser document URL — asserting
      // toHaveURL(/auth/login) can never match, and following the chain onward
      // requires full COGNITO_* env the CI prod bundle intentionally omits.
      // Assert the middleware's bounce at the HTTP level instead: an
      // unauthenticated request to a protected route must 3xx to /auth/login
      // carrying a relative returnTo back to the original path. maxRedirects:0
      // stops at the middleware response (we never reach Cognito).
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status(), `${path} should redirect when unauthenticated`).toBeGreaterThanOrEqual(300);
      expect(res.status()).toBeLessThan(400);
      const location = res.headers()["location"];
      expect(location, `${path} redirect must carry a Location header`).toBeTruthy();
      const loc = new URL(location!, "http://127.0.0.1:3000");
      expect(loc.pathname).toBe("/auth/login");
      expect(loc.searchParams.get("returnTo")).toBe(path);
    });
  }
});

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
