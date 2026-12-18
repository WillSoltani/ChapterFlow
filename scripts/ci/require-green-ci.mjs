#!/usr/bin/env node
// Deploy CI-green gate (CR1-backend-deployability-06, W1-BE-INFRA-IAP invariant 19).
//
// deploy.yml's `ci-gate` job runs this before any deploy job may start. It
// confirms that every required status check listed in
// .github/rulesets/main-branch.json (the single source of truth; there is no
// second list) concluded `success` on exactly the commit being deployed
// (TARGET_SHA = github.sha). Missing, queued, in-progress, skipped, neutral,
// failed, cancelled, timed-out and every other conclusion count as not green,
// and so does any answer the GitHub API cannot give (unknown is not green).
// There is no bypass: no flag, input or environment variable skips a context.
//
// Environment (all set by deploy.yml):
//   GITHUB_TOKEN       the job token (checks: read)
//   GITHUB_REPOSITORY  owner/repo
//   GITHUB_API_URL     https://api.github.com
//   TARGET_SHA         the exact commit being deployed
// Exit 0 only when every required context is green; exit 1 otherwise.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RULESET_PATH = ".github/rulesets/main-branch.json";
/** Only GitHub Actions check runs count: the required contexts are ci.yml job names. */
export const REQUIRED_CHECK_APP_SLUG = "github-actions";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 5;

/**
 * The required status-check contexts from the ruleset JSON. Throws when the
 * ruleset has no required_status_checks rule or it lists nothing, so the gate
 * can never certify an empty set.
 * @param {unknown} ruleset
 * @returns {string[]}
 */
export function readRequiredContexts(ruleset) {
  const rules = /** @type {{ rules?: unknown }} */ (ruleset)?.rules;
  const rule = Array.isArray(rules)
    ? rules.find((candidate) => candidate?.type === "required_status_checks")
    : undefined;
  if (!rule) {
    throw new Error("ruleset has no required_status_checks rule");
  }
  const checks = rule.parameters?.required_status_checks;
  const contexts = Array.isArray(checks)
    ? checks.map((check) => check?.context).filter((c) => typeof c === "string" && c.trim() !== "")
    : [];
  if (contexts.length === 0 || contexts.length !== (checks?.length ?? 0)) {
    throw new Error("ruleset required_status_checks lists no required contexts (or a malformed one)");
  }
  return contexts;
}

/**
 * Pure decision: is every required context green on exactly `sha`?
 * For each context, the check runs named exactly that, on exactly `sha`, from
 * GitHub Actions are considered; the most recent one (highest id) decides. It
 * must be `completed` with conclusion `success`.
 * @param {{ sha: string, requiredContexts: string[], checkRuns: Array<{ id: number, name: string, head_sha: string, status: string, conclusion: string | null, app?: { slug?: string } | null }> }} input
 * @returns {{ green: boolean, contexts: Array<{ context: string, verdict: "success" | "missing" | "pending" | "not_success", detail: string }> }}
 */
export function decideCiGate({ sha, requiredContexts, checkRuns }) {
  const contexts = requiredContexts.map((context) => {
    const candidates = checkRuns.filter(
      (run) =>
        run.name === context &&
        run.head_sha === sha &&
        run.app?.slug === REQUIRED_CHECK_APP_SLUG,
    );
    if (candidates.length === 0) {
      return { context, verdict: /** @type {const} */ ("missing"), detail: "no GitHub Actions check run on this commit" };
    }
    const latest = candidates.reduce((a, b) => (b.id > a.id ? b : a));
    if (latest.status !== "completed") {
      return { context, verdict: /** @type {const} */ ("pending"), detail: `status ${latest.status}` };
    }
    if (latest.conclusion !== "success") {
      return { context, verdict: /** @type {const} */ ("not_success"), detail: `conclusion ${String(latest.conclusion)}` };
    }
    return { context, verdict: /** @type {const} */ ("success"), detail: "success" };
  });
  const green =
    typeof sha === "string" &&
    /^[0-9a-f]{40}$/.test(sha) &&
    contexts.length > 0 &&
    contexts.every((c) => c.verdict === "success");
  return { green, contexts };
}

/**
 * Every check run named `context` on `sha` (filter=latest drops superseded
 * attempts). Throws on any non-200 answer or a truncated listing.
 */
async function fetchCheckRuns({ apiUrl, repository, sha, context, token, fetchImpl }) {
  const runs = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      check_name: context,
      filter: "latest",
      per_page: "100",
      page: String(page),
    });
    const url = `${apiUrl}/repos/${repository}/commits/${sha}/check-runs?${params}`;
    const response = await fetchImpl(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      throw new Error(`check-runs query for "${context}" answered HTTP ${response.status}`);
    }
    const body = await response.json();
    const pageRuns = Array.isArray(body?.check_runs) ? body.check_runs : null;
    if (pageRuns === null || typeof body?.total_count !== "number") {
      throw new Error(`check-runs query for "${context}" returned an unexpected body`);
    }
    runs.push(...pageRuns);
    if (runs.length >= body.total_count || pageRuns.length === 0) return runs;
  }
  throw new Error(`check-runs listing for "${context}" exceeded ${MAX_PAGES} pages`);
}

/**
 * @typedef {(url: string, init: { headers: Record<string, string>, signal?: AbortSignal }) => Promise<{ status: number, json(): Promise<any> }>} FetchLike
 */

/**
 * The gate. Returns the process exit code (0 only when green).
 * @param {{ env: Record<string, string | undefined>, fetchImpl?: FetchLike, log?: (line: string) => void, ruleset?: unknown, repoRoot?: string }} options
 */
export async function runCiGate({ env, fetchImpl = fetch, log = console.log, ruleset, repoRoot }) {
  const sha = (env.TARGET_SHA ?? "").trim();
  const repository = (env.GITHUB_REPOSITORY ?? "").trim();
  const token = env.GITHUB_TOKEN ?? "";
  const apiUrl = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    log(`::error::CI gate: TARGET_SHA is not a full commit SHA ("${sha}"); refusing to deploy.`);
    return 1;
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || token === "") {
    log("::error::CI gate: GITHUB_REPOSITORY or GITHUB_TOKEN is missing; refusing to deploy.");
    return 1;
  }

  let requiredContexts;
  try {
    const source =
      ruleset ??
      JSON.parse(
        readFileSync(path.join(repoRoot ?? process.cwd(), RULESET_PATH), "utf8"),
      );
    requiredContexts = readRequiredContexts(source);
  } catch (error) {
    log(`::error::CI gate: cannot read the required checks from ${RULESET_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const checkRuns = [];
  try {
    for (const context of requiredContexts) {
      checkRuns.push(
        ...(await fetchCheckRuns({ apiUrl, repository, sha, context, token, fetchImpl })),
      );
    }
  } catch (error) {
    log(`::error::CI gate: could not read check runs for ${sha} (unknown is not green): ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const decision = decideCiGate({ sha, requiredContexts, checkRuns });
  log(`CI gate for ${sha} (${requiredContexts.length} required checks from ${RULESET_PATH}):`);
  for (const c of decision.contexts) {
    log(`  ${c.verdict === "success" ? "ok  " : "FAIL"}  ${c.context}: ${c.detail}`);
  }
  if (!decision.green) {
    log(`::error::CI is not green on ${sha}. Wait for every required check to succeed on this exact commit (re-run a failed or cancelled job), then dispatch the deploy again.`);
    return 1;
  }
  log(`CI is green on ${sha}; deploy may proceed.`);
  return 0;
}

// CLI entry (no top-level await: tests load this module through a CJS transform).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  runCiGate({ env: process.env, repoRoot }).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.log(`::error::CI gate crashed (not green): ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}
