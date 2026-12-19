// CR1-backend-deployability-06 (W1-BE-INFRA-IAP invariants 19-20).
//
// 1. Static read of .github/workflows/deploy.yml: every deploy job (infra, app)
//    needs the CI gate job, no job can run past a failed gate (an `always()`
//    condition must re-check the gate's result), the gate itself has no `if:`
//    and no `continue-on-error`, and the dispatch form offers no bypass input.
// 2. The pure decision function in scripts/ci/require-green-ci.mjs refuses a
//    commit whose required checks (read from .github/rulesets/main-branch.json,
//    never a second list) are missing, pending, failed, cancelled, timed out,
//    skipped or neutral on exactly the deployed SHA.
// Nothing here calls GitHub: the fetch seam is exercised with an in-memory fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  decideCiGate,
  readRequiredContexts,
  runCiGate,
} from "../scripts/ci/require-green-ci.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_YML = readFileSync(
  path.join(REPO_ROOT, ".github/workflows/deploy.yml"),
  "utf8",
);
const RULESET = JSON.parse(
  readFileSync(path.join(REPO_ROOT, ".github/rulesets/main-branch.json"), "utf8"),
) as {
  rules: Array<{
    type: string;
    parameters?: { required_status_checks?: Array<{ context: string }> };
  }>;
};
const GATE_JOB = "ci-gate";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";

type Job = { id: string; body: string };

/** Split `jobs:` into top-level jobs by indentation (2-space job keys). */
function workflowJobs(yml: string): Job[] {
  const lines = yml.split("\n");
  const start = lines.findIndex((line) => line === "jobs:");
  assert.ok(start >= 0, "deploy.yml has a top-level jobs: block");
  const jobs: Job[] = [];
  let current: { id: string; lines: string[] } | null = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      if (current) jobs.push({ id: current.id, body: current.lines.join("\n") });
      current = { id: header[1]!, lines: [] };
      continue;
    }
    current?.lines.push(line);
  }
  if (current) jobs.push({ id: current.id, body: current.lines.join("\n") });
  return jobs;
}

function jobNeeds(body: string): string[] {
  const inline = /^ {4}needs:\s*(.+)$/m.exec(body);
  if (inline) {
    const value = inline[1]!.trim();
    if (value.startsWith("[")) {
      return value
        .replace(/[[\]]/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [value];
  }
  const block = /^ {4}needs:\s*\n((?: {6}- .+\n?)+)/m.exec(body);
  return block
    ? block[1]!
        .split("\n")
        .map((line) => line.replace(/^ {6}- /, "").trim())
        .filter(Boolean)
    : [];
}

/** The job-level `if:` expression (inline or a folded/literal block). */
function jobIf(body: string): string | null {
  const lines = body.split("\n");
  const index = lines.findIndex((line) => /^ {4}if:/.test(line));
  if (index < 0) return null;
  const parts = [lines[index]!.replace(/^ {4}if:\s*/, "")];
  for (const line of lines.slice(index + 1)) {
    if (!/^ {6,}\S/.test(line)) break;
    parts.push(line.trim());
  }
  return parts.join(" ").replace(/^[>|]-?\s*/, "").trim();
}

function dispatchInputs(yml: string): string[] {
  const block = /\n {4}inputs:\n((?: {6}.*\n| {8}.*\n|\s*\n)+)/.exec(yml);
  assert.ok(block, "deploy.yml declares workflow_dispatch inputs");
  return [...block[1]!.matchAll(/^ {6}([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]!);
}

test("every deploy job needs the CI gate, which has no bypass and no continue-on-error", () => {
  const jobs = workflowJobs(DEPLOY_YML);
  const ids = jobs.map((job) => job.id);
  assert.ok(ids.includes(GATE_JOB), `deploy.yml defines the ${GATE_JOB} job (found ${ids.join(", ")})`);

  // Every job that deploys (anything other than the input-echo plan and the
  // gate itself) must depend on the gate. At base this is infra + app.
  const deployJobs = jobs.filter((job) => job.id !== "plan" && job.id !== GATE_JOB);
  assert.deepEqual(
    deployJobs.map((job) => job.id).sort(),
    ["app", "infra"],
    "the deploy jobs are exactly infra and app",
  );
  for (const job of deployJobs) {
    assert.ok(
      jobNeeds(job.body).includes(GATE_JOB),
      `${job.id} needs ${GATE_JOB} (needs: ${jobNeeds(job.body).join(", ")})`,
    );
    // `always()` / `failure()` / `cancelled()` let a job run after a failed
    // dependency, so such a job must re-check the gate's own result.
    const condition = jobIf(job.body);
    if (condition && /\b(always|failure|cancelled)\(\)/.test(condition)) {
      assert.match(
        condition,
        /needs\.ci-gate\.result\s*==\s*'success'/,
        `${job.id} runs under always(); it must also require needs.${GATE_JOB}.result == 'success'`,
      );
    }
    // A reusable-workflow call must not be able to swallow its own failure.
    assert.doesNotMatch(job.body, /continue-on-error/, `${job.id} has no continue-on-error`);
  }

  const gate = jobs.find((job) => job.id === GATE_JOB)!;
  assert.equal(jobIf(gate.body), null, "the gate job has no if: (it can never be skipped)");
  assert.doesNotMatch(gate.body, /continue-on-error/, "the gate has no continue-on-error");
  assert.doesNotMatch(gate.body, /\|\|\s*true|set \+e|exit 0/, "the gate cannot swallow its own failure");
  assert.match(gate.body, /node scripts\/ci\/require-green-ci\.mjs\s*$/m, "the gate runs require-green-ci.mjs with no arguments");
  assert.match(gate.body, /TARGET_SHA:\s*\$\{\{\s*github\.sha\s*\}\}/, "the gate checks exactly github.sha");
  assert.match(gate.body, /checks:\s*read/, "the gate's token can read check runs");
  assert.match(gate.body, /timeout-minutes:\s*\d+/, "the gate job is time-bounded");
  assert.doesNotMatch(DEPLOY_YML, /continue-on-error/, "deploy.yml has no continue-on-error anywhere");

  // No bypass input: the dispatch form is exactly the four pre-existing inputs.
  assert.deepEqual(
    dispatchInputs(DEPLOY_YML).sort(),
    ["deploy_app", "deploy_infra", "environment", "seed"],
    "no bypass/skip/force input on the dispatch form",
  );
  assert.doesNotMatch(DEPLOY_YML, /inputs\.[a-z_]*(skip|bypass|force|override)/i);
});

test("deploy.yml and docs/CI_CD.md no longer claim a dev-validated commit", () => {
  const ciDoc = readFileSync(path.join(REPO_ROOT, "docs/CI_CD.md"), "utf8");
  for (const [name, text] of [["deploy.yml", DEPLOY_YML], ["docs/CI_CD.md", ciDoc]] as const) {
    assert.doesNotMatch(text, /dev-validated/i, `${name} no longer says dev-validated`);
  }
  assert.match(DEPLOY_YML, /green CI/i, "deploy.yml states the green-CI gate");
  assert.match(ciDoc, /green CI/i, "docs/CI_CD.md states the green-CI gate");
  assert.match(ciDoc, /require-green-ci\.mjs/, "docs/CI_CD.md names the gate script");
});

// V1-07. docs/CI_CD.md may claim exactly what scripts/ci/require-green-ci.mjs
// enforces and no more. At the wave-4 base the ruleset file is NOT applied on
// GitHub (rulesets = [], main unprotected), applying it is the owner's step, and
// the gate reads only the file's contexts: the golden-journey integration job,
// both Playwright smokes and the advisory lint job never gate a deploy.
function ciJobNames(): string[] {
  const ciYml = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  return [...ciYml.matchAll(/^ {4}name: (.+?)\s*$/gm)].map((m) => m[1]!);
}

test("docs/CI_CD.md claims exactly what require-green-ci.mjs enforces", () => {
  const ciDoc = readFileSync(path.join(REPO_ROOT, "docs/CI_CD.md"), "utf8");
  const flat = ciDoc.replace(/\s+/g, " ");
  const required = readRequiredContexts(RULESET);
  const jobNames = ciJobNames();

  // Non-vacuous: every required context is a real ci.yml job, and the excluded
  // set (every other ci.yml job) is derived, not hand-listed.
  assert.ok(jobNames.length >= required.length, "ci.yml job names were read");
  for (const context of required) {
    assert.ok(jobNames.includes(context), `ruleset context "${context}" is a ci.yml job name`);
  }
  const excluded = jobNames.filter((name) => !required.includes(name));
  assert.ok(excluded.length >= 4, `the gate excludes lanes (found ${excluded.join(", ")})`);
  for (const name of excluded) {
    assert.ok(flat.includes(name), `docs/CI_CD.md names the excluded lane "${name}"`);
  }

  // It names the script and the file the script reads.
  assert.match(flat, /require-green-ci\.mjs/);
  assert.match(flat, /\.github\/rulesets\/main-branch\.json/);

  // It does not claim branch protection uses the file, that main is protected,
  // or that a prod deploy ships only a fully CI-green commit.
  assert.doesNotMatch(flat, /branch protection uses/i);
  assert.doesNotMatch(flat, /protection must gate/i);
  assert.doesNotMatch(flat, /ships only a commit that is green in CI/i);
  assert.doesNotMatch(flat, /there is no second copy/i);
  assert.doesNotMatch(flat, /\bHard gate\b/i);
  assert.doesNotMatch(flat, /\b9 required\b/i);

  // It says the ruleset is the owner's step to apply and that the repo cannot
  // check it, and that the gate does not read the excluded lanes.
  assert.match(flat, /owner/i);
  assert.match(flat, /cannot (?:verify|check)[^.]*applied/i);
  assert.match(flat, /does not read/i);
});

test("required contexts come from the ruleset file, not a second list", () => {
  const fromRuleset =
    RULESET.rules
      .find((rule) => rule.type === "required_status_checks")
      ?.parameters?.required_status_checks?.map((check) => check.context) ?? [];
  const contexts = readRequiredContexts(RULESET);
  assert.ok(contexts.length > 0, "non-vacuous: the ruleset lists required contexts");
  assert.deepEqual(contexts, fromRuleset);
  // The seven contexts required at the W1 base (red-proof log); if the ruleset
  // changes, this pin is updated with it rather than the gate silently shrinking.
  assert.equal(contexts.length, 7);
  assert.throws(() => readRequiredContexts({ rules: [] }), /required_status_checks/);
  assert.throws(
    () =>
      readRequiredContexts({
        rules: [{ type: "required_status_checks", parameters: { required_status_checks: [] } }],
      }),
    /no required/i,
  );
});

type CheckRun = {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  app: { slug: string };
};

function run(
  name: string,
  overrides: Partial<CheckRun> = {},
): CheckRun {
  return {
    id: 100,
    name,
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-actions" },
    ...overrides,
  };
}

function allGreen(contexts: string[]): CheckRun[] {
  return contexts.map((context, index) => run(context, { id: 100 + index }));
}

test("the gate refuses a commit whose required checks are missing, pending, failed or cancelled", () => {
  const requiredContexts = readRequiredContexts(RULESET);
  const green = decideCiGate({ sha: SHA, requiredContexts, checkRuns: allGreen(requiredContexts) });
  assert.equal(green.green, true, "all seven concluded success on this SHA → green");
  assert.equal(green.contexts.length, requiredContexts.length);

  const target = requiredContexts[0]!;
  const others = allGreen(requiredContexts).filter((r) => r.name !== target);

  // Missing entirely.
  const missing = decideCiGate({ sha: SHA, requiredContexts, checkRuns: others });
  assert.equal(missing.green, false, "missing check → not green");
  assert.equal(missing.contexts.find((c) => c.context === target)?.verdict, "missing");

  // Pending states.
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    const result = decideCiGate({
      sha: SHA,
      requiredContexts,
      checkRuns: [...others, run(target, { status, conclusion: null })],
    });
    assert.equal(result.green, false, `${status} → not green`);
    assert.equal(result.contexts.find((c) => c.context === target)?.verdict, "pending");
  }

  // Every completed conclusion other than success.
  for (const conclusion of [
    "failure",
    "cancelled",
    "timed_out",
    "skipped",
    "neutral",
    "action_required",
    "stale",
    "startup_failure",
    null,
  ]) {
    const result = decideCiGate({
      sha: SHA,
      requiredContexts,
      checkRuns: [...others, run(target, { conclusion })],
    });
    assert.equal(result.green, false, `${String(conclusion)} → not green`);
    assert.equal(result.contexts.find((c) => c.context === target)?.verdict, "not_success");
  }

  // A green run on a different commit does not count for this one.
  const wrongSha = decideCiGate({
    sha: SHA,
    requiredContexts,
    checkRuns: [...others, run(target, { head_sha: OTHER_SHA })],
  });
  assert.equal(wrongSha.green, false, "success on another SHA → not green");

  // A same-named check from another app cannot stand in for the CI job.
  const foreignApp = decideCiGate({
    sha: SHA,
    requiredContexts,
    checkRuns: [...others, run(target, { app: { slug: "some-other-app" } })],
  });
  assert.equal(foreignApp.green, false, "a non-GitHub-Actions check → not green");

  // The most recent run of a context decides (a re-run after a failure).
  const rerunGreen = decideCiGate({
    sha: SHA,
    requiredContexts,
    checkRuns: [...others, run(target, { id: 1, conclusion: "failure" }), run(target, { id: 2 })],
  });
  assert.equal(rerunGreen.green, true, "latest re-run succeeded → green");
  const rerunRed = decideCiGate({
    sha: SHA,
    requiredContexts,
    checkRuns: [...others, run(target, { id: 1 }), run(target, { id: 2, conclusion: "cancelled" })],
  });
  assert.equal(rerunRed.green, false, "latest run cancelled → not green");
  const rerunPending = decideCiGate({
    sha: SHA,
    requiredContexts,
    checkRuns: [...others, run(target, { id: 1 }), run(target, { id: 2, status: "in_progress", conclusion: null })],
  });
  assert.equal(rerunPending.green, false, "latest run still in progress → not green");

  // The gate can never certify nothing.
  assert.equal(decideCiGate({ sha: SHA, requiredContexts: [], checkRuns: [] }).green, false);
  assert.equal(
    decideCiGate({ sha: "", requiredContexts, checkRuns: allGreen(requiredContexts) }).green,
    false,
    "no SHA → not green",
  );
});

test("the gate CLI queries each required context on exactly TARGET_SHA and exits non-zero unless green", async () => {
  const requiredContexts = readRequiredContexts(RULESET);
  const calls: string[] = [];
  const logs: string[] = [];
  const env = {
    GITHUB_TOKEN: "test-token",
    GITHUB_REPOSITORY: "WillSoltani/ChapterFlow",
    GITHUB_API_URL: "https://api.github.invalid",
    TARGET_SHA: SHA,
  };
  function fakeFetch(runs: CheckRun[]) {
    return async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push(url);
      assert.equal(init?.headers?.authorization, "Bearer test-token");
      const parsed = new URL(url);
      const name = parsed.searchParams.get("check_name");
      const matching = runs.filter((r) => r.name === name);
      return new Response(JSON.stringify({ total_count: matching.length, check_runs: matching }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  }

  const ok = await runCiGate({
    env,
    fetchImpl: fakeFetch(allGreen(requiredContexts)),
    log: (line: string) => logs.push(line),
    ruleset: RULESET,
  });
  assert.equal(ok, 0);
  assert.equal(calls.length, requiredContexts.length, "one query per required context");
  for (const url of calls) {
    assert.ok(url.startsWith(`https://api.github.invalid/repos/WillSoltani/ChapterFlow/commits/${SHA}/check-runs?`), url);
  }

  calls.length = 0;
  const refused = await runCiGate({
    env,
    fetchImpl: fakeFetch(allGreen(requiredContexts).slice(1)),
    log: (line: string) => logs.push(line),
    ruleset: RULESET,
  });
  assert.equal(refused, 1, "a missing context → exit 1");

  const apiDown = await runCiGate({
    env,
    fetchImpl: async () => new Response("nope", { status: 502 }),
    log: (line: string) => logs.push(line),
    ruleset: RULESET,
  });
  assert.equal(apiDown, 1, "an unreadable check-runs API → exit 1 (unknown is not green)");

  const noSha = await runCiGate({
    env: { ...env, TARGET_SHA: "" },
    fetchImpl: fakeFetch(allGreen(requiredContexts)),
    log: (line: string) => logs.push(line),
    ruleset: RULESET,
  });
  assert.equal(noSha, 1, "no TARGET_SHA → exit 1");
  assert.ok(!logs.join("\n").includes("test-token"), "the token is never logged");
});
