// CR1-backend-deployability-07 (W1-BE-INFRA-IAP invariants 21-22).
//
// sync-runtime-secrets.yml hands every runtime SSM secret the app reads to
// scripts/ci/sync-runtime-secrets.sh, which this test RUNS against a fake `aws`
// on PATH (nothing reaches AWS): every FRONTEND_SSM_RUNTIME_SECRET_NAMES entry
// and every APNS_* name push-service.ts reads is written when set; only the four
// boot-required names fail the job when empty; an empty optional name is a
// ::warning:: "not synced", never "synced"; no value is ever printed.
// _deploy-app.yml passes IOS_APP_TEAM_ID / IOS_APP_BUNDLE_ID into the CDK step
// (variable first, same-named secret fallback) and no runtime secret.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APNS_SSM_RUNTIME_NAMES,
  FRONTEND_RUNTIME_ENV_REQUIREMENTS,
  FRONTEND_SSM_RUNTIME_SECRET_NAMES,
  projectFrontendServerEnv,
} from "./frontend-runtime-config";
import { CRON_PUSH_SSM_PARAMETER_NAMES } from "../lambda/lib/cron-push";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SYNC_WORKFLOW = fs.readFileSync(
  path.join(REPO_ROOT, ".github/workflows/sync-runtime-secrets.yml"),
  "utf8",
);
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts/ci/sync-runtime-secrets.sh");
const DEPLOY_APP = fs.readFileSync(
  path.join(REPO_ROOT, ".github/workflows/_deploy-app.yml"),
  "utf8",
);
const PUSH_SERVICE = fs.readFileSync(
  path.join(REPO_ROOT, "app/app/api/book/_lib/push-service.ts"),
  "utf8",
);

/** The four names the app refuses to boot without (production requirements). */
const REQUIRED_FOUR = FRONTEND_SSM_RUNTIME_SECRET_NAMES.filter((name) =>
  FRONTEND_RUNTIME_ENV_REQUIREMENTS.some(
    (requirement) =>
      (requirement.names as readonly string[]).includes(name) &&
      requirement.presence === "all",
  ),
);
const ALL_NAMES = [...FRONTEND_SSM_RUNTIME_SECRET_NAMES, ...APNS_SSM_RUNTIME_NAMES];
const OPTIONAL_NAMES = ALL_NAMES.filter((name) => !REQUIRED_FOUR.includes(name as never));

type SyncRun = {
  status: number | null;
  output: string;
  written: Array<{ name: string; type: string; valueLength: number }>;
};

/** Run the sync script with a fake `aws` that records names and value lengths only. */
function runSync(values: Record<string, string>): SyncRun {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-sync-secrets-"));
  try {
    const record = path.join(dir, "aws-calls.log");
    const fakeAws = path.join(dir, "aws");
    fs.writeFileSync(
      fakeAws,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'name=""; type=""; value=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --name) name="$2"; shift 2 ;;',
        '    --type) type="$2"; shift 2 ;;',
        '    --value) value="$2"; shift 2 ;;',
        "    *) shift ;;",
        "  esac",
        "done",
        `printf '%s %s %s\\n' "$name" "$type" "\${#value}" >> "${record}"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env: Record<string, string> = {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME: dir,
      // W8-BE-MAIN-SYNC: the merged script (main #648) defaults to "missing";
      // this test pins the overwrite semantics the campaign script always had.
      SYNC_MODE: "overwrite",
      ...values,
    };
    const result = spawnSync("bash", [SYNC_SCRIPT, "/chapterflow/test"], {
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    const written = fs.existsSync(record)
      ? fs
          .readFileSync(record, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [name = "", type = "", length = "0"] = line.split(" ");
            return { name, type, valueLength: Number(length) };
          })
      : [];
    return { status: result.status, output: `${result.stdout}${result.stderr}`, written };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function secretValue(name: string): string {
  return `value-of-${name.toLowerCase()}-s3cr3t`;
}

test("the APNs SSM name list is exactly what push-service.ts reads", () => {
  const read = [...PUSH_SERVICE.matchAll(/getServerEnv\("(APNS_[A-Z_]+)"\)/g)].map((m) => m[1]);
  assert.ok(read.length >= 4, "non-vacuous: push-service.ts reads the APNS_* names");
  assert.deepEqual([...APNS_SSM_RUNTIME_NAMES].sort(), [...new Set(read)].sort());
  // The reminder cron reads the same APNs names from SSM, so a sync covers it too.
  assert.deepEqual(
    CRON_PUSH_SSM_PARAMETER_NAMES.filter((name) => name.startsWith("APNS_")).sort(),
    [...APNS_SSM_RUNTIME_NAMES].sort(),
  );
});

test("sync-runtime-secrets writes every FRONTEND_SSM_RUNTIME_SECRET_NAMES entry and every APNS_* name, fails only on the required four", () => {
  assert.deepEqual(
    [...REQUIRED_FOUR].sort(),
    ["ANTHROPIC_API_KEY", "AUTH_STATE_SECRET", "BOOK_STRIPE_SECRET_KEY", "BOOK_STRIPE_WEBHOOK_SECRET"],
    "the boot-required four",
  );
  assert.ok(OPTIONAL_NAMES.includes("ELEVENLABS_API_KEY"));
  for (const name of APNS_SSM_RUNTIME_NAMES) assert.ok(OPTIONAL_NAMES.includes(name), name);

  // The workflow maps every name from its same-named environment secret into
  // the step that runs the script, and runs the script (no inline loop left).
  for (const name of ALL_NAMES) {
    assert.match(
      SYNC_WORKFLOW,
      new RegExp(`^\\s+${name}: \\$\\{\\{ secrets\\.${name} \\}\\}$`, "m"),
      `sync-runtime-secrets.yml maps ${name}`,
    );
  }
  assert.match(SYNC_WORKFLOW, /bash scripts\/ci\/sync-runtime-secrets\.sh "\/chapterflow\/\$\{TARGET_ENV\}"/);
  assert.match(SYNC_WORKFLOW, /uses: actions\/checkout@/, "the job checks out the script");

  // 1. Everything set: every name is written once, as a SecureString, under the prefix.
  const everything = Object.fromEntries(ALL_NAMES.map((name) => [name, secretValue(name)]));
  const full = runSync(everything);
  assert.equal(full.status, 0, full.output);
  assert.deepEqual(
    full.written.map((w) => w.name).sort(),
    ALL_NAMES.map((name) => `/chapterflow/test/${name}`).sort(),
  );
  for (const call of full.written) {
    assert.equal(call.type, "SecureString", call.name);
    const name = call.name.replace("/chapterflow/test/", "");
    assert.equal(call.valueLength, secretValue(name).length, `${name} value reaches aws intact`);
  }
  for (const name of ALL_NAMES) {
    assert.match(full.output, new RegExp(`^synced /chapterflow/test/${name}$`, "m"));
    assert.ok(!full.output.includes(secretValue(name)), `${name}'s value is never printed`);
  }

  // 2. Only the required four set: exit 0; every optional name is a warning
  //    "not synced" and is never reported as synced or written.
  const requiredOnly = runSync(
    Object.fromEntries(REQUIRED_FOUR.map((name) => [name, secretValue(name)])),
  );
  assert.equal(requiredOnly.status, 0, requiredOnly.output);
  assert.deepEqual(
    requiredOnly.written.map((w) => w.name).sort(),
    REQUIRED_FOUR.map((name) => `/chapterflow/test/${name}`).sort(),
  );
  for (const name of OPTIONAL_NAMES) {
    assert.match(requiredOnly.output, new RegExp(`^::warning::${name} .*not synced`, "m"), name);
    assert.doesNotMatch(requiredOnly.output, new RegExp(`^synced \\S*/${name}$`, "m"), name);
  }

  // 3. Each required name alone empty: the job fails, names it, and still
  //    writes the others (no partial silence).
  for (const missing of REQUIRED_FOUR) {
    const values = { ...everything };
    delete values[missing];
    const result = runSync(values);
    assert.notEqual(result.status, 0, `${missing} empty fails the job`);
    assert.match(result.output, new RegExp(`^::error::${missing} is empty`, "m"));
    assert.ok(!result.written.some((w) => w.name.endsWith(`/${missing}`)));
    assert.equal(result.written.length, ALL_NAMES.length - 1);
  }

  // 4. A whitespace-only value is empty, not a value.
  const blank = runSync({ ...everything, ELEVENLABS_API_KEY: "   " });
  assert.equal(blank.status, 0, blank.output);
  assert.match(blank.output, /^::warning::ELEVENLABS_API_KEY .*not synced/m);
  assert.ok(!blank.written.some((w) => w.name.endsWith("/ELEVENLABS_API_KEY")));

  // The script never enables shell tracing (which would echo values).
  const script = fs.readFileSync(SYNC_SCRIPT, "utf8");
  assert.doesNotMatch(script, /set -[a-z]*x|set -o xtrace/);
});

/** The `env:` block of the "CDK deploy frontend stack" step, as text. */
function cdkStepEnv(workflow: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => /- name: CDK deploy frontend stack\s*$/.test(line));
  assert.ok(start >= 0, "_deploy-app.yml has the CDK deploy frontend stack step");
  const stepIndent = lines[start]!.indexOf("-");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= stepIndent) break;
    body.push(line);
  }
  const envStart = body.findIndex((line) => /^\s+env:\s*$/.test(line));
  assert.ok(envStart >= 0, "the CDK step has an env block");
  return body.slice(envStart + 1).join("\n");
}

test("_deploy-app passes IOS_APP_TEAM_ID and IOS_APP_BUNDLE_ID from vars, falling back to a same-named secret", () => {
  const env = cdkStepEnv(DEPLOY_APP);
  for (const name of ["IOS_APP_TEAM_ID", "IOS_APP_BUNDLE_ID"]) {
    assert.match(
      env,
      new RegExp(`^\\s+${name}: \\$\\{\\{ vars\\.${name} \\|\\| secrets\\.${name} \\}\\}$`, "m"),
      `${name} reads vars first, then the same-named secret`,
    );
  }
  // What the CDK step exports is what the passthrough forwards to the server.
  const projected = projectFrontendServerEnv({
    IOS_APP_TEAM_ID: "ABCDE12345",
    IOS_APP_BUNDLE_ID: "com.chapterflow.ios",
  });
  assert.equal(projected.IOS_APP_TEAM_ID, "ABCDE12345");
  assert.equal(projected.IOS_APP_BUNDLE_ID, "com.chapterflow.ios");

  // No SSM runtime secret (including the APNs set) crosses into the CDK process.
  for (const name of ALL_NAMES) {
    assert.doesNotMatch(env, new RegExp(`\\b${name}\\b`), `${name} is not in the CDK step env`);
  }
});
