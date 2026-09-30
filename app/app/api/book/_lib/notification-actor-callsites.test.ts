/**
 * WP-BE-MODERATION-01, invariant 2 — the exhaustiveness check behind the claim
 * "notification fan-out never delivers an actor-originated notification from or
 * to a blocked user", PLUS (round 2, M6) an EXECUTED proof that the gate is
 * effective, not just positioned.
 *
 * That claim is only worth anything if the set of actor-originated call sites is
 * KNOWN. So the first part of this file does not assert the claim — it
 * discovers every `createNotification(` invocation in the ENTIRE repository, NO
 * path restriction (round 3, target S — round 2's scan was narrowed to `app/`,
 * `infra/`, `lib/`, which left `components/`, `hooks/`, `scripts/` and `tests/`
 * unscanned even though `docs/MODERATION.md` claimed "the whole repo"; r2-m2)
 * from source, and compares the discovered set against the pinned
 * classification below, PLUS a second, separate scan for `infra/lambda`'s
 * direct `BOOK_USER_NOTIFICATION` writes that bypass `createNotification`
 * entirely (round 2, M5). Adding a new call site ANYWHERE fails this test until
 * it is classified; classifying one as `human_actor` fails it until the call
 * actually passes `actorUserId`.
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
 * Files that mention createNotification at all, scanned across the ENTIRE
 * repository — no path restriction (round 3, target S). `createNotification`
 * is defined and exported from `app/`, but nothing stops another tree
 * (`components/`, `hooks/`, `infra/`, `lib/`, `scripts/`, ...) from importing
 * it, or a future refactor moving a caller there, and a restricted scope means
 * such a call site would be invisible to this test. Round 2 scanned only
 * `app/`, `infra/`, `lib/`; r2-m2 found that `docs/MODERATION.md` claimed "the
 * whole repo" while the scan's real pathspec excluded `components/`, `hooks/`,
 * `scripts/` and `tests/` — a doc claim the code did not back. Dropping the
 * pathspec entirely removes that gap by construction rather than by
 * enumerating more directories one at a time. `infra/lambda`'s cron jobs
 * (reading-reminder-cron, streak-at-risk, weekly-digest, welcome-back-nudge,
 * commitment-followup) do NOT call this function today — they are
 * standalone-bundled and write their `BOOK_USER_NOTIFICATION` rows directly
 * (see `infraFilesWritingNotificationDirectly` below, the companion check for
 * THAT bypass) — so this scan finds no new createNotification( call site
 * today. It is here so the claim is actually repo-wide, not just
 * convention-shaped.
 */
function filesMentioningCreateNotification(): string[] {
  // `--untracked` matters: without it a brand-new, not-yet-`git add`ed route
  // carrying a createNotification call would be invisible to this scan and the
  // exhaustiveness claim would silently stop being exhaustive for exactly the
  // change most likely to introduce an unfiltered actor. No path arguments
  // after `--`: that is the whole point (target S) — see the M5 test below,
  // which pins this exact argument list so narrowing it again fails a NAMED
  // test even on a tree where narrowing would not currently change the result.
  const out = execFileSync(
    "git",
    ["grep", "-l", "--untracked", "--", "createNotification"],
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
 * M5 / S, made red-team-provable: today NO real `createNotification(` call
 * site exists outside `app/` (`infra/lambda`'s cron jobs write
 * `BOOK_USER_NOTIFICATION` directly instead — see the companion pinned set
 * above), so a NARROWER scan and this repo-wide scan happen to discover the
 * exact same set right now. That makes the test above pass whether the scan
 * covers the whole repository or only a few directories — silently, it does
 * NOT prove the scope. This test pins the scan's OWN configuration directly
 * (reading this file's source for the exact `git grep` argument list), so
 * restricting it to any pathspec — `["app/"]`, or round 2's
 * `["app/", "infra/", "lib/"]` — fails a NAMED test even though it would not
 * currently change `discovered` (r2-m2, target S).
 */
test("M5/S: the createNotification scan is configured to cover the entire repository, with no path restriction", () => {
  const selfPath = path.join(REPO_ROOT, "app/app/api/book/_lib/notification-actor-callsites.test.ts");
  const selfSource = readFileSync(selfPath, "utf8");
  assert.match(
    selfSource,
    /\["grep", "-l", "--untracked", "--", "createNotification"\]/,
    "the git grep scan must have NO trailing directory pathspec — restricting it to any subset of the " +
      "tree would silently narrow the exhaustiveness claim back to that subset",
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

// ─── W1-BE-INFRA-IAP invariant 9 — promotional classification ─────────────
//
// A PROMOTIONAL notification is commercial: its push channel is sent only when
// the recipient opted in with `settings.notifications.marketingPush === true`
// (push-fanout-core.ts; CR2-third-party-extensions-policy-03, App Store
// Guideline 4.5.4). The classification lives in exactly one place — here, next
// to the actor classification — and is asserted per discovered call site, so a
// site cannot become promotional (or stop being so) without this file saying so.

/** Every call site that passes `promotional: true`. The admin segment blast is the only one. */
const PROMOTIONAL_CALL_SITES: readonly string[] = [
  "app/app/api/book/admin/segments/[segmentId]/notify/route.ts#0",
];

/**
 * Admin-originated call sites that are NOT promotional, each with its reason.
 * Every OTHER call site under `app/app/api/book/admin/` must pass
 * `promotional: true`, so a new admin broadcast path that forgets the flag
 * fails by default rather than reaching every phone.
 */
const ADMIN_TRANSACTIONAL_CALL_SITES: Readonly<Record<string, string>> = {
  "app/app/api/book/admin/scenario-submissions/[submissionId]/route.ts#0":
    "the moderation decision on the recipient's own submission: transactional, one recipient, not marketing",
};

const PROMOTIONAL_FLAG = /\bpromotional\s*:\s*true\b/;
const ANY_PROMOTIONAL_KEY = /\bpromotional\s*:/;

/** Violations of the admin rule for a set of (file, occurrence, args) sites. */
function adminPromotionalViolations(sites: readonly DiscoveredCallSite[]): string[] {
  return sites
    .filter((site) => site.file.startsWith("app/app/api/book/admin/"))
    .filter((site) => !(siteId(site) in ADMIN_TRANSACTIONAL_CALL_SITES))
    .filter((site) => !PROMOTIONAL_FLAG.test(site.args))
    .map(siteId);
}

test("invariant 9: the admin segment send is the only promotional call site, and it passes promotional: true", () => {
  assert.deepEqual(
    [...PROMOTIONAL_CALL_SITES],
    ["app/app/api/book/admin/segments/[segmentId]/notify/route.ts#0"],
    "no other notification is classified promotional (invariant 9)",
  );
  const discoveredIds = new Set(discovered.map(siteId));
  for (const id of PROMOTIONAL_CALL_SITES) {
    assert.ok(discoveredIds.has(id), `${id} was not discovered`);
  }
  for (const site of discovered) {
    const id = siteId(site);
    if (PROMOTIONAL_CALL_SITES.includes(id)) {
      assert.match(site.args, PROMOTIONAL_FLAG, `${id} is promotional and must pass promotional: true`);
    } else {
      assert.doesNotMatch(
        site.args,
        ANY_PROMOTIONAL_KEY,
        `${id} is not classified promotional; classify it in PROMOTIONAL_CALL_SITES before passing the flag`,
      );
    }
  }
});

test("invariant 9: every admin-originated call site is promotional unless it is a named transactional message", () => {
  const adminSites = discovered.filter((site) => site.file.startsWith("app/app/api/book/admin/"));
  assert.ok(adminSites.length >= 2, "the admin scan found the segment and scenario sites (not vacuous)");
  for (const id of Object.keys(ADMIN_TRANSACTIONAL_CALL_SITES)) {
    assert.ok(
      discovered.some((site) => siteId(site) === id),
      `${id} is allowlisted as transactional but was not discovered`,
    );
  }
  assert.deepEqual(adminPromotionalViolations(discovered), []);
});

test("invariant 9: a new admin broadcast path without the promotional flag fails the admin rule", () => {
  // The rule above, applied to a synthetic unflagged admin broadcast, must
  // report it — so the rule is not vacuous even though no such file exists.
  const synthetic: DiscoveredCallSite = {
    file: "app/app/api/book/admin/broadcasts/route.ts",
    occurrence: 0,
    args: "(tableName, { userId: user.userId, type, title, body: message })",
  };
  assert.deepEqual(adminPromotionalViolations([synthetic]), ["app/app/api/book/admin/broadcasts/route.ts#0"]);
  assert.deepEqual(adminPromotionalViolations([{ ...synthetic, args: "(tableName, { userId, promotional: true })" }]), []);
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

// Fake ddbDoc: records every command's constructor name (the M6 tests only
// care WHETHER a write/read was attempted, not its content) AND, for the
// O/P/R tests below, actually stores/queries/deletes rows in a tiny in-memory
// table — the real `notifications-repo.ts` functions (createNotification,
// deleteActorNotifications, listNotificationsPage, countUnreadNotifications)
// are driven against this ONE fake, end to end, exactly as they would run
// against DynamoDB's Query FilterExpression / Select:COUNT semantics for the
// two FilterExpression strings this repo actually uses.
type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };
type FakeRow = Record<string, unknown> & { PK: string; SK: string };
const sentCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
let table: FakeRow[] = [];

const fakeDdb = {
  async send(cmd: FakeCommand) {
    sentCommands.push({ name: cmd.constructor.name, input: cmd.input });
    const name = cmd.constructor.name;

    if (name === "PutCommand") {
      const item = cmd.input.Item as FakeRow;
      table = table.filter((row) => !(row.PK === item.PK && row.SK === item.SK));
      table.push(item);
      return {};
    }

    if (name === "DeleteCommand") {
      const key = cmd.input.Key as { PK: string; SK: string };
      table = table.filter((row) => !(row.PK === key.PK && row.SK === key.SK));
      return {};
    }

    if (name === "QueryCommand") {
      const vals = (cmd.input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
      const pk = vals[":pk"];
      const prefix = vals[":prefix"] as string | undefined;
      let items = table.filter(
        (row) => row.PK === pk && (prefix === undefined || String(row.SK).startsWith(prefix)),
      );
      const filterExpr = cmd.input.FilterExpression as string | undefined;
      if (filterExpr === "actorUserId = :actor") {
        items = items.filter((row) => row.actorUserId === vals[":actor"]);
      } else if (filterExpr === "attribute_not_exists(readAt) OR readAt = :null") {
        items = items.filter((row) => row.readAt === undefined || row.readAt === null);
      }
      if (cmd.input.ScanIndexForward === false) items = items.slice().reverse();
      if (cmd.input.Select === "COUNT") return { Count: items.length };
      const limit = cmd.input.Limit as number | undefined;
      return { Items: limit !== undefined ? items.slice(0, limit) : items };
    }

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
let deleteActorNotifications: typeof import("./notifications-repo").deleteActorNotifications;
let listNotificationsPage: typeof import("./notifications-repo").listNotificationsPage;
let countUnreadNotifications: typeof import("./notifications-repo").countUnreadNotifications;

before(async () => {
  ({ createNotification, deleteActorNotifications, listNotificationsPage, countUnreadNotifications } =
    await import("./notifications-repo"));
});

after(() => {
  CjsModule._load = originalLoad;
});

beforeEach(() => {
  sentCommands.length = 0;
  table = [];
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

// ─── CR1-ungated-branch-review-12 (targets O, P, R) ────────────────────────────
//
// Repo-level, executed against the SAME fake ddbDoc as M6 above — the only
// file allowed to drive the real notifications-repo.ts against a fake doc
// client (Write roots).

test("O: an actor-originated in-app row stores actorUserId, and a system row stores none", async () => {
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-1", actorUserId: "user-b" }));
  const actorPut = sentCommands.find((c) => c.name === "PutCommand");
  assert.equal(
    (actorPut?.input.Item as Record<string, unknown> | undefined)?.actorUserId,
    "user-b",
    "a human-actor-originated row must store the actor's sub",
  );

  sentCommands.length = 0;
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-1" }));
  const systemPut = sentCommands.find((c) => c.name === "PutCommand");
  assert.equal(
    Object.prototype.hasOwnProperty.call((systemPut?.input.Item as Record<string, unknown>) ?? {}, "actorUserId"),
    false,
    "a system-originated row (no actor) must store no actorUserId field at all",
  );
});

test("P: after a block, the blocked actor's rows are gone from the blocker's inbox list and unread count", async () => {
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-2", actorUserId: "user-b" }));
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-2" })); // system row, no actor
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-2", actorUserId: "user-c" }));

  let page = await listNotificationsPage(NOTIF_TABLE, "blocker-2", { limit: 50 });
  assert.equal(page.items.length, 3, "all three rows are present before the block");
  assert.equal(await countUnreadNotifications(NOTIF_TABLE, "blocker-2"), 3);

  await deleteActorNotifications(NOTIF_TABLE, "blocker-2", "user-b");

  page = await listNotificationsPage(NOTIF_TABLE, "blocker-2", { limit: 50 });
  assert.equal(page.items.length, 2, "only user-b's row is gone; the system row and user-c's row remain");
  assert.equal(await countUnreadNotifications(NOTIF_TABLE, "blocker-2"), 2);
});

test("R: notification list items never include actorUserId in the response shape", async () => {
  await createNotification(NOTIF_TABLE, baseNotifParams({ userId: "blocker-3", actorUserId: "user-b" }));
  const page = await listNotificationsPage(NOTIF_TABLE, "blocker-3", { limit: 10 });
  assert.equal(page.items.length, 1);
  assert.equal(
    Object.prototype.hasOwnProperty.call(page.items[0] as unknown as Record<string, unknown>, "actorUserId"),
    false,
    "toNotificationItem must never copy actorUserId into the response shape",
  );
});
