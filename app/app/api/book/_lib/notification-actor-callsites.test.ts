/**
 * WP-BE-MODERATION-01, invariant 2 — the exhaustiveness check behind the claim
 * "notification fan-out never delivers an actor-originated notification from or
 * to a blocked user", PLUS (round 2, M6) an EXECUTED proof that the gate is
 * effective, not just positioned.
 *
 * That claim is only worth anything if the set of actor-originated call sites is
 * KNOWN. So the first part of this file does not assert the claim — it
 * discovers every `createNotification(` invocation in the WHOLE repo (`app/`,
 * `infra/`, `lib/` — round 2, M5) from source, and compares the discovered set
 * against the pinned classification below, PLUS a second, separate scan for
 * `infra/lambda`'s direct `BOOK_USER_NOTIFICATION` writes that bypass
 * `createNotification` entirely (round 2, M5). Adding a new call site ANYWHERE
 * fails this test until it is classified; classifying one as `human_actor`
 * fails it until the call actually passes `actorUserId`.
 *
 * Why source scanning rather than a runtime spy for THIS part: the call sites
 * are spread over routes that import `server-only` and AWS clients, so no
 * single hermetic process can import them all. The text of the call is the
 * thing that must be exhaustive, and it is exactly what is checked.
 *
 * The LAST section of this file (M6) is the complementary EXECUTED check:
 * `createNotification itself gates all three channels on the actor filter`
 * above proves the gate is POSITIONED before every channel marker
 * (source-text `indexOf`) — the tests after it drive the real
 * `createNotification` against a fake DynamoDB doc client and stubbed channel
 * dependencies and prove the gate is EFFECTIVE: a blocked actor-originated
 * call sends to NO channel, and the identical unblocked call DOES deliver, so
 * an inverted gate in either direction fails a named test.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../../..");

type CallSiteKind =
  /** The definition of createNotification itself — not a call. */
  | "definition"
  /**
   * A human acting ON another human. MUST pass `actorUserId`, or a blocked
   * user can still reach the person who blocked them.
   */
  | "human_actor"
  /**
   * System-originated: the recipient's own achievement, streak, quiz result,
   * seasonal-event completion, or their own scenario moderation outcome. There
   * is no other human whose block could apply, so `actorUserId` MUST be absent
   * (passing one would be a fabricated actor).
   */
  | "system"
  /**
   * Admin-originated broadcast/segment send. The actor is an operator, not a
   * peer the recipient can block, and a block must never suppress an
   * administrative message. `actorUserId` MUST be absent.
   */
  | "admin_actor"
  /**
   * Dependency wiring: forwards an already-built params object into the repo.
   * Whether an actor is carried is decided by the site that BUILT the params
   * (classified separately above), not here.
   */
  | "injection";

type PinnedCallSite = {
  file: string;
  /** 0-based index of this occurrence within the file, in source order. */
  occurrence: number;
  kind: CallSiteKind;
  why: string;
};

/**
 * THE PINNED SET. Root's classification, re-derived here from the source:
 * partner nudge is the only human-actor-originated notification in the tree.
 */
const PINNED_CALL_SITES: PinnedCallSite[] = [
  {
    file: "app/app/api/book/_lib/notifications-repo.ts",
    occurrence: 0,
    kind: "definition",
    why: "the function being classified",
  },
  {
    file: "app/app/api/book/me/pairs/[partnerId]/nudge/route.ts",
    occurrence: 0,
    kind: "human_actor",
    why: "one user deliberately pings another; the ONLY peer-to-peer notification in the tree",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-core.ts",
    occurrence: 0,
    kind: "system",
    why: "tier-up for the submitting user themselves",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-core.ts",
    occurrence: 1,
    kind: "system",
    why: "achievement unlocked by the submitting user themselves",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-core.ts",
    occurrence: 2,
    kind: "system",
    why: "streak milestone for the submitting user themselves",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-core.ts",
    occurrence: 3,
    kind: "system",
    why: "spark/loop feedback for the submitting user themselves",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-core.ts",
    occurrence: 4,
    kind: "system",
    why: "loop-completion notification for the submitting user themselves",
  },
  {
    file: "app/app/api/book/_lib/quiz-submit-service.ts",
    occurrence: 0,
    kind: "injection",
    why: "wires quiz-submit-core's dep to the repo; the params were built by the classified core sites",
  },
  {
    file: "app/app/api/book/_lib/events-repo.ts",
    occurrence: 0,
    kind: "system",
    why: "seasonal-event completion for the participating user themselves",
  },
  {
    file: "app/app/api/book/admin/scenario-submissions/[submissionId]/route.ts",
    occurrence: 0,
    kind: "admin_actor",
    why: "moderation decision delivered to the submitter; the actor is an operator, not a blockable peer",
  },
  {
    file: "app/app/api/book/admin/segments/[segmentId]/notify/route.ts",
    occurrence: 0,
    kind: "admin_actor",
    why: "admin segment broadcast; a peer block must never suppress an administrative message",
  },
  {
    file: "app/app/api/book/me/books/[bookId]/chapters/[chapterNumber]/scenarios/route.ts",
    occurrence: 0,
    kind: "system",
    why: "auto-approval outcome for the submitting user themselves",
  },
  {
    file: "app/app/api/book/me/books/[bookId]/chapters/[chapterNumber]/scenarios/route.ts",
    occurrence: 1,
    kind: "system",
    why: "auto-rejection outcome for the submitting user themselves",
  },
];

/**
 * Files that mention createNotification at all, scanned across the WHOLE repo
 * (`app/`, `infra/`, `lib/`) — not just `app/`. `createNotification` is
 * defined and exported from `app/`, but nothing stops another tree from
 * importing it (or a future refactor moving a caller there), and the prior
 * app/-only scope meant such a call site would be invisible to this test.
 * `infra/lambda`'s cron jobs (reading-reminder-cron, streak-at-risk,
 * weekly-digest, welcome-back-nudge, commitment-followup) do NOT call this
 * function today — they are standalone-bundled and write their
 * `BOOK_USER_NOTIFICATION` rows directly (see
 * `infraFilesWritingNotificationDirectly` below, the companion check for
 * THAT bypass) — so widening this scan finds no new createNotification( call
 * site today. It is here so the claim is actually repo-wide, not just
 * app/-shaped by convention.
 */
function filesMentioningCreateNotification(): string[] {
  // `--untracked` matters: without it a brand-new, not-yet-`git add`ed route
  // carrying a createNotification call would be invisible to this scan and the
  // exhaustiveness claim would silently stop being exhaustive for exactly the
  // change most likely to introduce an unfiltered actor.
  const out = execFileSync(
    "git",
    ["grep", "-l", "--untracked", "--", "createNotification", "app/", "infra/", "lib/"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".ts") || line.endsWith(".tsx"))
    .filter((line) => !line.endsWith(".test.ts") && !line.endsWith(".test.tsx"))
    .sort();
}

/**
 * `infra/lambda`'s standalone-bundled cron jobs can't import `server-only`
 * app-layer code (see commitment-followup.ts's own header comment), so they
 * write a `BOOK_USER_NOTIFICATION` row directly with a `PutCommand`/
 * `UpdateCommand` instead of calling `createNotification`. That write is
 * structurally OUTSIDE the scan above and outside the block-actor gate inside
 * `createNotification` — a gap the app/-only scan claim didn't even name.
 * Every one is, today, a self-notification (the row's `userId` is the SAME
 * account the cron pass is iterating) with no other human actor to filter —
 * pinned here explicitly so a FUTURE direct-write site (e.g. one lambda
 * notifying user B about user A's action) is caught by a failing test instead
 * of silently shipping unfiltered.
 */
function infraFilesWritingNotificationDirectly(): string[] {
  const out = execFileSync(
    "git",
    ["grep", "-l", "--untracked", "--", "BOOK_USER_NOTIFICATION", "infra/lambda/"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".ts"))
    .filter((line) => !line.endsWith(".test.ts"))
    .sort();
}

/**
 * THE PINNED SET for the direct-write bypass. Each file is a cron job that
 * writes exactly one `BOOK_USER_NOTIFICATION` row per recipient, for that SAME
 * recipient's own reading/streak/commitment activity — system-originated,
 * exactly like the `quiz-submit-core.ts` sites above, just via a different
 * write path. None targets a second human, so none needs (and none has) an
 * actor-block check.
 */
const PINNED_DIRECT_WRITE_FILES: readonly string[] = [
  "infra/lambda/lib/commitment-followup.ts",
  "infra/lambda/lib/streak-at-risk.ts",
  "infra/lambda/lib/weekly-digest.ts",
  "infra/lambda/lib/welcome-back-nudge.ts",
  "infra/lambda/reading-reminder-cron.ts",
].slice().sort();

test("every infra/lambda direct BOOK_USER_NOTIFICATION write site is discovered and pinned", () => {
  assert.deepEqual(
    infraFilesWritingNotificationDirectly(),
    PINNED_DIRECT_WRITE_FILES,
    "a lambda cron job started (or stopped) writing BOOK_USER_NOTIFICATION directly. Update " +
      "PINNED_DIRECT_WRITE_FILES and confirm the write is still a SELF-notification with no other " +
      "human actor before trusting this exhaustiveness claim again.",
  );
});

/** Extract the balanced argument text of the call starting at `openParen`. */
function argumentText(source: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openParen, i + 1);
    }
  }
  throw new Error("unbalanced parentheses after a createNotification call");
}

type DiscoveredCallSite = {
  file: string;
  occurrence: number;
  args: string;
};

function discoverCallSites(): DiscoveredCallSite[] {
  const discovered: DiscoveredCallSite[] = [];
  for (const file of filesMentioningCreateNotification()) {
    const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
    // Matches an actual invocation (`createNotification(` / `deps.createNotification(`)
    // and the `export async function createNotification(` definition. It does NOT
    // match imports (`{ createNotification }`), type members
    // (`createNotification: (params) =>`) or prose mentions, none of which put a
    // `(` immediately after the identifier.
    const pattern = /(?<![\w.$])(?:\w+\.)?createNotification\(/g;
    let occurrence = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const openParen = match.index + match[0].length - 1;
      discovered.push({ file, occurrence, args: argumentText(source, openParen) });
      occurrence += 1;
    }
  }
  return discovered;
}

const discovered = discoverCallSites();

function siteId(site: { file: string; occurrence: number }): string {
  return `${site.file}#${site.occurrence}`;
}

test("every createNotification call site in the repo is discovered and classified", () => {
  const discoveredIds = discovered.map(siteId).sort();
  const pinnedIds = PINNED_CALL_SITES.map(siteId).sort();
  assert.deepEqual(
    discoveredIds,
    pinnedIds,
    "a createNotification call site was added, moved or removed. Classify it in PINNED_CALL_SITES " +
      "(human_actor sites MUST pass actorUserId) before this claim of exhaustiveness can be trusted again.",
  );
});

/**
 * M5, made red-team-provable: today NO real `createNotification(` call site
 * exists outside `app/` (`infra/lambda`'s cron jobs write
 * `BOOK_USER_NOTIFICATION` directly instead — see the companion pinned set
 * above), so the WIDENED scan and the OLD app/-only scan happen to discover
 * the exact same set right now. That makes the test above pass whether the
 * scan covers the whole repo or just `app/` — silently, it does NOT prove the
 * widening. This test pins the scan's OWN configuration directly (reading
 * this file's source for the exact `git grep` argument list), so narrowing
 * the directories back to `["app/"]` fails a NAMED test even though it would
 * not currently change `discovered`.
 */
test("M5: the createNotification scan is configured to cover the whole repo (app/, infra/, lib/), not just app/", () => {
  const selfPath = path.join(REPO_ROOT, "app/app/api/book/_lib/notification-actor-callsites.test.ts");
  const selfSource = readFileSync(selfPath, "utf8");
  assert.match(
    selfSource,
    /\["grep", "-l", "--untracked", "--", "createNotification", "app\/", "infra\/", "lib\/"\]/,
    "the git grep scan must list app/, infra/, and lib/ — narrowing it back to app/ only would make " +
      "the exhaustiveness claim app/-scoped again, silently, since no test site currently lives outside app/",
  );
});

test("the tree contains at least one human-actor site (the check is not vacuous)", () => {
  const humanSites = PINNED_CALL_SITES.filter((site) => site.kind === "human_actor");
  assert.ok(humanSites.length > 0, "a pinned set with no human_actor site would pass trivially");
  assert.ok(
    discovered.length >= PINNED_CALL_SITES.length,
    "discovery returned fewer sites than pinned — the scanner, not the tree, is broken",
  );
});

for (const pinned of PINNED_CALL_SITES) {
  const site = discovered.find(
    (candidate) => candidate.file === pinned.file && candidate.occurrence === pinned.occurrence,
  );

  if (pinned.kind === "human_actor") {
    test(`${siteId(pinned)} is human-actor-originated and passes actorUserId`, () => {
      assert.ok(site, `${siteId(pinned)} was not discovered`);
      assert.match(
        site.args,
        /\bactorUserId\s*:/,
        `${siteId(pinned)} (${pinned.why}) must pass actorUserId or a blocked user can still reach the blocker`,
      );
    });
  }

  if (pinned.kind === "system" || pinned.kind === "admin_actor") {
    test(`${siteId(pinned)} is ${pinned.kind} and passes no actorUserId`, () => {
      assert.ok(site, `${siteId(pinned)} was not discovered`);
      assert.doesNotMatch(
        site.args,
        /\bactorUserId\s*:/,
        `${siteId(pinned)} (${pinned.why}) has no blockable human actor; passing one would fabricate an actor`,
      );
    });
  }
}

test("createNotification itself gates all three channels on the actor filter", () => {
  const source = readFileSync(
    path.join(REPO_ROOT, "app/app/api/book/_lib/notifications-repo.ts"),
    "utf8",
  );
  const gateIndex = source.indexOf("isBlockedEitherWay");
  assert.ok(gateIndex > 0, "createNotification must consult the block predicate");

  // The gate must precede every delivery channel, so no channel can be reached
  // when it fires. Positional, because that is exactly the property at stake.
  for (const channelMarker of [
    'entity: "BOOK_USER_NOTIFICATION"', // in-app row
    "sendEmail(", // email
    "sendApnsNotification(", // iOS push
    "sendPushNotification(", // web push
  ]) {
    const channelIndex = source.indexOf(channelMarker);
    assert.ok(channelIndex > 0, `channel marker not found: ${channelMarker}`);
    assert.ok(
      gateIndex < channelIndex,
      `the block gate must run before the ${channelMarker} channel`,
    );
  }
});

// ─── M6 (executed) — the gate is EFFECTIVE, not just positioned ────────────
//
// Everything above this line is static source analysis. From here down, the
// REAL `createNotification` is imported and driven against a fake DynamoDB
// doc client and stubbed channel dependencies (the "server-only test trap"
// pattern from app/app/api/CLAUDE.md — Module._load patched BEFORE the
// dynamic import). This is a separate, self-contained harness from the
// discovery functions above; nothing above this line touches Module._load or
// imports notifications-repo.ts, so the patch below cannot affect them.

const requireCjs = createRequire(import.meta.url);
const CjsModule = requireCjs("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = CjsModule._load;

function makeSpy<TArgs extends unknown[], TResult>(impl: (...args: TArgs) => TResult) {
  const spy = ((...args: TArgs) => {
    spy.calls.push(args);
    return impl(...args);
  }) as ((...args: TArgs) => TResult) & { calls: TArgs[] };
  spy.calls = [];
  return spy;
}

// Fake ddbDoc: records every command's constructor name — these tests only
// care WHETHER a write/read was attempted, not its content.
type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };
const sentCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
const fakeDdb = {
  async send(cmd: FakeCommand) {
    sentCommands.push({ name: cmd.constructor.name, input: cmd.input });
    if (cmd.constructor.name === "QueryCommand") return { Items: [] };
    return {};
  },
};

let isBlockedResult = false;
const isBlockedEitherWay = makeSpy(async (_table: string, _a: string, _b: string) => isBlockedResult);

type FakeSettings = { channels?: { inApp?: boolean; email?: boolean; push?: boolean } };
let userSettings: FakeSettings = {};
const getUserSettingsItem = makeSpy(async (_table: string, _userId: string) => ({
  settings: { notifications: userSettings },
}));
const isEmailSuppressed = makeSpy(async (_table: string, _email: string) => false);
const sendEmail = makeSpy(async (_params: unknown) => ({ sent: true }));
const sendPushNotification = makeSpy(async (_sub: unknown, _msg: unknown) => ({ sent: true }));
const sendApnsNotification = makeSpy(async (_token: string, _msg: unknown) => ({ sent: true }));

CjsModule._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "server-only") return {};
  if (request === "@/app/app/api/_lib/aws") {
    // notifications-repo.ts imports ONLY `ddbDoc` from this module.
    return { ddbDoc: fakeDdb };
  }
  if (request === "@/app/app/api/book/_lib/repo") {
    return { getUserSettingsItem, isEmailSuppressed };
  }
  if (request === "@/app/app/api/book/_lib/email-service") {
    return { sendEmail };
  }
  if (request === "@/app/app/api/book/_lib/email-compliance") {
    return {
      buildUnsubscribeUrl: () => "https://app.test/unsubscribe",
      canSendCommercialEmail: () => true,
      emailFooter: () => ({ text: "", html: "" }),
      getEmailComplianceConfig: async () => ({
        senderEmail: "notify@test",
        senderName: "ChapterFlow",
        supportAddress: "support@test",
        appBaseUrl: "https://app.test",
        secret: "test-secret",
        configurationSet: undefined,
      }),
      isEmailCategoryEnabled: () => true,
      reasonLineForCategory: () => "",
      signUnsubscribeToken: () => "token",
      unsubscribeHeaders: () => ({}),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

// `isBlockedEitherWay` (block-repo.ts) and the push-service functions are
// loaded inside notifications-repo.ts via `await import(...)` — a GENUINE
// dynamic ESM import, not the transpiled `require()` a static `import ...
// from` becomes. Under tsx, that path does NOT reliably honor a
// `Module._load` override the way a static import's `require()` does: it
// resolves the specifier to an absolute path, synthesizes an ESM namespace
// for it via CJS interop, and named exports on that namespace only appear
// when the loader can find the module ALREADY in `Module._cache` with an
// `exports` object marked `__esModule: true` — a returned-but-uncached
// `Module._load` value is not enough (confirmed empirically: it silently
// yields `{ default: {} }`, not the stub). So these two are stubbed by
// pre-seeding the require cache with a fake `Module` instance instead.
function stubDynamicImportTarget(fileName: string, exportsObj: Record<string, unknown>): void {
  const absolutePath = path.resolve(REPO_ROOT, "app/app/api/book/_lib", fileName);
  const NodeModule = requireCjs("node:module") as unknown as {
    new (id: string, parent: unknown): { id: string; filename: string; loaded: boolean; exports: unknown };
    _cache: Record<string, unknown>;
  };
  const fake = new NodeModule(absolutePath, null);
  fake.filename = absolutePath;
  fake.loaded = true;
  fake.exports = { __esModule: true, ...exportsObj };
  NodeModule._cache[absolutePath] = fake;
}

stubDynamicImportTarget("block-repo.ts", { isBlockedEitherWay });
stubDynamicImportTarget("push-service.ts", { sendPushNotification, sendApnsNotification });

let createNotification: typeof import("./notifications-repo").createNotification;

before(async () => {
  ({ createNotification } = await import("./notifications-repo"));
});

after(() => {
  CjsModule._load = originalLoad;
});

beforeEach(() => {
  sentCommands.length = 0;
  isBlockedResult = false;
  userSettings = { channels: { inApp: true, email: true, push: true } };
  for (const spy of [
    isBlockedEitherWay,
    getUserSettingsItem,
    isEmailSuppressed,
    sendEmail,
    sendPushNotification,
    sendApnsNotification,
  ]) {
    spy.calls.length = 0;
  }
});

const NOTIF_TABLE = "book-table-test";

function baseNotifParams(overrides: Partial<Parameters<typeof createNotification>[1]> = {}) {
  return {
    userId: "user-a",
    type: "badge_earned" as const,
    title: "Nice work",
    body: "You earned a badge.",
    userEmail: "user-a@test.com",
    ...overrides,
  };
}

test("M6: a BLOCKED actor-originated notification delivers to NO channel — in-app, email, or push", async () => {
  isBlockedResult = true;

  const result = await createNotification(NOTIF_TABLE, baseNotifParams({ actorUserId: "user-b" }));

  assert.deepEqual(result, {
    created: false,
    emailSent: false,
    pushSent: false,
    blockedByActorFilter: true,
  });
  assert.equal(isBlockedEitherWay.calls.length, 1);
  assert.deepEqual(isBlockedEitherWay.calls[0], [NOTIF_TABLE, "user-b", "user-a"]);

  // The gate must short-circuit before ANYTHING downstream, not just the writes.
  assert.equal(getUserSettingsItem.calls.length, 0, "settings must not even be read once blocked");
  assert.equal(
    sentCommands.length,
    0,
    "no DynamoDB command of any kind (no in-app PutCommand, no device QueryCommand) may be sent",
  );
  assert.equal(sendEmail.calls.length, 0, "no email may be sent");
  assert.equal(sendPushNotification.calls.length, 0, "no web push may be sent");
  assert.equal(sendApnsNotification.calls.length, 0, "no APNs push may be sent");
});

test("M6 (inverse direction): the SAME setup, NOT blocked, actually delivers the in-app row", async () => {
  // Guards against a vacuous pass above: an inverted gate that NEVER delivers
  // anything (blocked or not) would also pass the "blocked -> nothing" test.
  // This proves the harness — and the real gate — DOES deliver when unblocked.
  isBlockedResult = false;

  const result = await createNotification(NOTIF_TABLE, baseNotifParams({ actorUserId: "user-b" }));

  assert.equal(result.created, true);
  assert.equal(result.blockedByActorFilter, undefined);
  assert.equal(isBlockedEitherWay.calls.length, 1);
  assert.equal(getUserSettingsItem.calls.length, 1);

  const putCommands = sentCommands.filter((c) => c.name === "PutCommand");
  assert.equal(putCommands.length, 1, "the in-app row must actually be written");
  assert.equal(
    (putCommands[0]?.input.Item as Record<string, unknown> | undefined)?.entity,
    "BOOK_USER_NOTIFICATION",
  );
});

test("a SYSTEM-originated call (no actorUserId) never even consults the block predicate", async () => {
  isBlockedResult = true; // must be irrelevant: there is no actor to check
  const result = await createNotification(NOTIF_TABLE, baseNotifParams());

  assert.equal(isBlockedEitherWay.calls.length, 0, "no actorUserId means no human to check for a block");
  assert.equal(result.created, true, "a system notification must never be suppressed by a stale block flag");
});

test("actorUserId === userId (the recipient acting on themselves) never consults the block predicate", async () => {
  isBlockedResult = true;
  const result = await createNotification(NOTIF_TABLE, baseNotifParams({ actorUserId: "user-a" }));

  assert.equal(isBlockedEitherWay.calls.length, 0, "a self-actor is not a peer relationship to check");
  assert.equal(result.created, true);
});
