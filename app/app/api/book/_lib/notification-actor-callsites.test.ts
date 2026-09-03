/**
 * WP-BE-MODERATION-01, invariant 2 — the exhaustiveness check behind the claim
 * "notification fan-out never delivers an actor-originated notification from or
 * to a blocked user".
 *
 * That claim is only worth anything if the set of actor-originated call sites is
 * KNOWN. So this test does not assert the claim — it discovers every
 * `createNotification(` invocation in `app/` from source, and compares the
 * discovered set against the pinned classification below. Adding a new call site
 * ANYWHERE fails this test until it is classified; classifying one as
 * `human_actor` fails it until the call actually passes `actorUserId`.
 *
 * Why source scanning rather than a runtime spy: the call sites are spread over
 * routes that import `server-only` and AWS clients, so no single hermetic
 * process can import them all. The text of the call is the thing that must be
 * exhaustive, and it is exactly what is checked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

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

/** Files under app/ that mention createNotification at all. */
function filesMentioningCreateNotification(): string[] {
  // `--untracked` matters: without it a brand-new, not-yet-`git add`ed route
  // carrying a createNotification call would be invisible to this scan and the
  // exhaustiveness claim would silently stop being exhaustive for exactly the
  // change most likely to introduce an unfiltered actor.
  const out = execFileSync(
    "git",
    ["grep", "-l", "--untracked", "--", "createNotification", "app/"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".ts") || line.endsWith(".tsx"))
    .filter((line) => !line.endsWith(".test.ts") && !line.endsWith(".test.tsx"))
    .sort();
}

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

test("every createNotification call site in app/ is discovered and classified", () => {
  const discoveredIds = discovered.map(siteId).sort();
  const pinnedIds = PINNED_CALL_SITES.map(siteId).sort();
  assert.deepEqual(
    discoveredIds,
    pinnedIds,
    "a createNotification call site was added, moved or removed. Classify it in PINNED_CALL_SITES " +
      "(human_actor sites MUST pass actorUserId) before this claim of exhaustiveness can be trusted again.",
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
