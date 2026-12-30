import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIosAppConfig } from "../../app/app/api/book/config/ios/config-core";
import {
  assertAppleIapDeploymentConfig,
  shouldAssertAppleIapDeploymentConfig,
  validateApplePushConfig,
  validateAppleIapDeploymentConfig,
  validateIosRemoteSwitches,
} from "./apple-iap-config";

const VALID = {
  APPLE_IAP_BUNDLE_ID: "com.chapterflow.ios",
  APPLE_IAP_APP_APPLE_ID: "1234567890",
  APPLE_IAP_SUBSCRIPTION_GROUP_ID: "12345678",
  IOS_STOREKIT_PRODUCT_IDS:
    "com.chapterflow.pro.monthly,com.chapterflow.pro.annual",
  IOS_APP_STORE_URL:
    "https://apps.apple.com/ca/app/chapterflow/id1234567890",
  CHAPTERFLOW_ENV: "prod",
};
const USER_HASH =
  "f6f3b8eca8f49a1352f4bd948fb2c0d634b0fb81ccbf2b786c48cfa3ff7c3155";
const OTHER_USER_HASH =
  "24d1eb504f12b674b03e64f9feb191eea9c99704a86c12c0e4ed4237f88fbe24";

test("production IAP deployment fixture is accepted without exposing values", () => {
  assert.deepEqual(validateAppleIapDeploymentConfig(VALID), []);
});

test("missing deployment identity returns stable nonsecret issue codes", () => {
  assert.deepEqual(validateAppleIapDeploymentConfig({}), [
    "E_APPLE_IAP_BUNDLE_ID_INVALID",
    "E_APPLE_IAP_APP_APPLE_ID_INVALID",
    "E_APPLE_IAP_SUBSCRIPTION_GROUP_INVALID",
    "E_IOS_STOREKIT_PRODUCT_IDS_INVALID",
    "E_IOS_APP_STORE_URL_INVALID",
  ]);
});

test("annual-upfront and non-product App Store URLs fail synth validation", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      ...VALID,
      IOS_STOREKIT_PRODUCT_IDS: "com.chapterflow.pro.annual_upfront",
      IOS_APP_STORE_URL: "https://apps.apple.com/search?term=chapterflow",
    }),
    [
      "E_IOS_STOREKIT_ANNUAL_UPFRONT_UNSUPPORTED",
      "E_IOS_APP_STORE_URL_INVALID",
    ],
  );
});

test("duplicates, placeholders, malformed group, and foreign hosts fail closed", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      APPLE_IAP_BUNDLE_ID: "not a bundle",
      APPLE_IAP_APP_APPLE_ID: "not-an-id",
      APPLE_IAP_SUBSCRIPTION_GROUP_ID: "x",
      IOS_STOREKIT_PRODUCT_IDS:
        "com.chapterflow.placeholder,com.chapterflow.placeholder",
      IOS_APP_STORE_URL: "https://example.com/app/id1234567890",
    }),
    [
      "E_APPLE_IAP_BUNDLE_ID_INVALID",
      "E_APPLE_IAP_APP_APPLE_ID_INVALID",
      "E_APPLE_IAP_SUBSCRIPTION_GROUP_INVALID",
      "E_IOS_STOREKIT_PRODUCT_IDS_INVALID",
      "E_IOS_APP_STORE_URL_INVALID",
    ],
  );
});

test("an App Store URL with a nondefault port fails closed", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      ...VALID,
      IOS_APP_STORE_URL:
        "https://apps.apple.com:444/ca/app/chapterflow/id1234567890",
    }),
    ["E_IOS_APP_STORE_URL_INVALID"],
  );
});

test("App Store listing id must equal the configured appAppleId", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      ...VALID,
      IOS_APP_STORE_URL:
        "https://apps.apple.com/ca/app/chapterflow/id9999999999",
    }),
    ["E_IOS_APP_STORE_URL_INVALID"],
  );
});

test("disabled TestFlight Sandbox lane is the safe default", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      ...VALID,
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "0",
    }),
    [],
  );
});

test("prod TestFlight Sandbox lane accepts only one-way QA subject hashes", () => {
  assert.deepEqual(
    validateAppleIapDeploymentConfig({
      ...VALID,
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: `${USER_HASH},${OTHER_USER_HASH}`,
    }),
    [],
  );
});

for (const [name, patch, issue] of [
  [
    "truthy flag alias",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "true",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: USER_HASH,
    },
    "E_APPLE_IAP_TESTFLIGHT_FLAG_INVALID",
  ],
  [
    "allowlist without enable",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "0",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: USER_HASH,
    },
    "E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_WITHOUT_ENABLE",
  ],
  [
    "empty allowlist",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: "",
    },
    "E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_INVALID",
  ],
  [
    "raw UUID instead of a hash",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES:
        "8F14E45F-EA4F-4A1B-8C32-07BBF1CDB22F",
    },
    "E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_INVALID",
  ],
  [
    "uppercase hash",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: USER_HASH.toUpperCase(),
    },
    "E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_INVALID",
  ],
  [
    "duplicate hash",
    {
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: `${USER_HASH},${USER_HASH}`,
    },
    "E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_INVALID",
  ],
  [
    "staging enablement",
    {
      CHAPTERFLOW_ENV: "staging",
      APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED: "1",
      APPLE_IAP_TESTFLIGHT_QA_USER_HASHES: USER_HASH,
    },
    "E_APPLE_IAP_TESTFLIGHT_PROD_ONLY",
  ],
] as const) {
  test(`TestFlight deployment validation rejects ${name}`, () => {
    assert.deepEqual(
      validateAppleIapDeploymentConfig({ ...VALID, ...patch }),
      [issue],
    );
  });
}

for (const deploymentEnvironment of ["dev", "staging", "prod"]) {
  test(`${deploymentEnvironment} fails before stack construction when Apple config is invalid`, () => {
    assert.throws(
      () => assertAppleIapDeploymentConfig(deploymentEnvironment, {}),
      new RegExp(
        `Refusing to synth the ${deploymentEnvironment} ChapterFlowFrontend stack`,
      ),
    );
  });
}

test("backend-only CDK paths skip frontend Apple validation", () => {
  assert.equal(shouldAssertAppleIapDeploymentConfig(undefined), false);
  assert.equal(shouldAssertAppleIapDeploymentConfig("0"), false);
  assert.equal(shouldAssertAppleIapDeploymentConfig("1"), true);
});

// V1-01: Apple push configuration is prod-blocking behind an explicit opt-in.
const PUSH_FULL = {
  APNS_KEY_ID: "ABC123DEFG",
  APNS_TEAM_ID: "TEAM123456",
  APNS_AUTH_KEY: "multi-line\\nPUSHSECRETVALUE\\nsentinel",
  APNS_BUNDLE_ID: "com.chapterflow.ios",
  IOS_APP_TEAM_ID: "TEAM123456",
};

/** Capture console.warn output while `fn` runs. */
function captureWarnings(fn: () => void): string[] {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

test("with the opt-in set and APNS_KEY_ID missing, prod throws", () => {
  const { APNS_KEY_ID: _omitted, ...withoutKeyId } = PUSH_FULL;
  assert.throws(
    () =>
      assertAppleIapDeploymentConfig("prod", {
        ...VALID,
        ...withoutKeyId,
        APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
      }),
    /E_APNS_KEY_ID_MISSING/,
  );
});

test("with the opt-in set, every one of the five names blocks prod on its own", () => {
  for (const name of Object.keys(PUSH_FULL) as Array<keyof typeof PUSH_FULL>) {
    const env = { ...VALID, ...PUSH_FULL, APPLE_IAP_ENFORCE_PUSH_CONFIG: "1" };
    delete (env as Record<string, string>)[name];
    assert.throws(
      () => assertAppleIapDeploymentConfig("prod", env),
      new RegExp(`E_${name}_MISSING`),
      `${name} missing blocks prod`,
    );
  }
});

test("with the opt-in set and a whitespace-only value, prod throws (blank is missing)", () => {
  assert.throws(
    () =>
      assertAppleIapDeploymentConfig("prod", {
        ...VALID,
        ...PUSH_FULL,
        APNS_AUTH_KEY: "   ",
        APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
      }),
    /E_APNS_AUTH_KEY_MISSING/,
  );
});

test("with the opt-in set and everything present, prod does not throw and does not warn", () => {
  const warnings = captureWarnings(() =>
    assertAppleIapDeploymentConfig("prod", {
      ...VALID,
      ...PUSH_FULL,
      APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
    }),
  );
  assert.deepEqual(warnings, []);
});

test("without the opt-in, prod does not throw", () => {
  // D-guard: passes at base (where nothing is checked) and at HEAD.
  for (const flag of [undefined, "", "0"]) {
    assert.doesNotThrow(() =>
      assertAppleIapDeploymentConfig("prod", {
        ...VALID,
        ...(flag === undefined ? {} : { APPLE_IAP_ENFORCE_PUSH_CONFIG: flag }),
      }),
    );
  }
});

test("without the opt-in, prod warns with issue codes and never prints a value", () => {
  const warnings = captureWarnings(() =>
    assertAppleIapDeploymentConfig("prod", {
      ...VALID,
      APNS_KEY_ID: "ABC123DEFG",
      APNS_AUTH_KEY: PUSH_FULL.APNS_AUTH_KEY,
    }),
  );
  assert.equal(warnings.length, 1);
  const warning = warnings[0]!;
  for (const code of [
    "E_APNS_TEAM_ID_MISSING",
    "E_APNS_BUNDLE_ID_MISSING",
    "E_IOS_APP_TEAM_ID_MISSING",
  ]) {
    assert.match(warning, new RegExp(code));
  }
  assert.doesNotMatch(warning, /E_APNS_KEY_ID_MISSING|E_APNS_AUTH_KEY_MISSING/);
  assert.doesNotMatch(warning, /ABC123DEFG|PUSHSECRETVALUE/);
  assert.match(warning, /APPLE_IAP_ENFORCE_PUSH_CONFIG=1/);
});

test("without the opt-in and a complete push config, prod is silent", () => {
  const warnings = captureWarnings(() =>
    assertAppleIapDeploymentConfig("prod", { ...VALID, ...PUSH_FULL }),
  );
  assert.deepEqual(warnings, []);
});

test("dev and staging never block on push config, even with the opt-in", () => {
  for (const deploymentEnvironment of ["dev", "staging"]) {
    for (const flag of [undefined, "1", "bogus"]) {
      assert.doesNotThrow(() =>
        assertAppleIapDeploymentConfig(deploymentEnvironment, {
          ...VALID,
          ...(flag === undefined ? {} : { APPLE_IAP_ENFORCE_PUSH_CONFIG: flag }),
        }),
      );
    }
  }
});

test("a misspelled opt-in value fails closed in prod, not silently off", () => {
  assert.throws(
    () =>
      assertAppleIapDeploymentConfig("prod", {
        ...VALID,
        ...PUSH_FULL,
        APPLE_IAP_ENFORCE_PUSH_CONFIG: "true",
      }),
    /E_APPLE_IAP_ENFORCE_PUSH_CONFIG_INVALID/,
  );
});

test("an invalid IAP config still throws first and reports the IAP codes with the opt-in set", () => {
  assert.throws(
    () =>
      assertAppleIapDeploymentConfig("prod", {
        APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
      }),
    /E_APPLE_IAP_BUNDLE_ID_INVALID.*E_APNS_KEY_ID_MISSING/,
  );
});

test("the workflow presence report is the source of truth when it is defined", () => {
  // The CDK process never holds APNS_*; the pre-CDK step reports names only.
  assert.deepEqual(
    validateApplePushConfig({ IOS_APP_TEAM_ID: "TEAM123456", APPLE_PUSH_CONFIG_MISSING: "" }),
    [],
  );
  assert.deepEqual(
    validateApplePushConfig({
      IOS_APP_TEAM_ID: "TEAM123456",
      APPLE_PUSH_CONFIG_MISSING: "APNS_AUTH_KEY, APNS_KEY_ID",
    }),
    ["E_APNS_KEY_ID_MISSING", "E_APNS_AUTH_KEY_MISSING"],
  );
  assert.throws(
    () =>
      assertAppleIapDeploymentConfig("prod", {
        ...VALID,
        IOS_APP_TEAM_ID: "TEAM123456",
        APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
        APPLE_PUSH_CONFIG_MISSING: "APNS_KEY_ID",
      }),
    /E_APNS_KEY_ID_MISSING/,
  );
  assert.doesNotThrow(() =>
    assertAppleIapDeploymentConfig("prod", {
      ...VALID,
      IOS_APP_TEAM_ID: "TEAM123456",
      APPLE_IAP_ENFORCE_PUSH_CONFIG: "1",
      APPLE_PUSH_CONFIG_MISSING: "",
    }),
  );
});

test("an unrecognised name in the presence report is an issue, never treated as present", () => {
  assert.deepEqual(
    validateApplePushConfig({
      IOS_APP_TEAM_ID: "TEAM123456",
      APPLE_PUSH_CONFIG_MISSING: "APNS_NOPE",
    }),
    ["E_APPLE_PUSH_CONFIG_PRESENCE_UNRECOGNISED"],
  );
});

test("validateAppleIapDeploymentConfig itself is unchanged by push config", () => {
  assert.deepEqual(validateAppleIapDeploymentConfig(VALID), []);
});

// The iOS remote switches. The server falls back to a safe default when one is
// malformed, which hides the mistake, so the deploy has to refuse it instead.
test("unset, blank and well-formed remote switches are accepted", () => {
  assert.deepEqual(validateIosRemoteSwitches({}), []);
  assert.deepEqual(
    validateIosRemoteSwitches({
      IOS_MIN_SUPPORTED_VERSION: "",
      IOS_LATEST_VERSION: " ",
      IOS_FEATURE_FLAGS: "",
      IOS_MAINTENANCE_MODE: "",
    }),
    [],
  );
  for (const version of ["1", "1.2", "1.2.0", " 1.10.3\n"]) {
    assert.deepEqual(
      validateIosRemoteSwitches({
        IOS_MIN_SUPPORTED_VERSION: version,
        IOS_LATEST_VERSION: version,
      }),
      [],
      version,
    );
  }
  for (const flags of ["{}", '{"ai_tutor":false}', '{ "shop": true, "social": false }\n']) {
    assert.deepEqual(validateIosRemoteSwitches({ IOS_FEATURE_FLAGS: flags }), [], flags);
  }
});

for (const version of ["v1.2.0", "1.2.x", "1.2.0-beta", "1..2", "1.2.0.4", "latest", "\"1.2.0\"", "1,2"]) {
  test(`a malformed version fails the deploy: ${version}`, () => {
    assert.deepEqual(
      validateIosRemoteSwitches({
        IOS_MIN_SUPPORTED_VERSION: version,
        IOS_LATEST_VERSION: version,
      }),
      ["E_IOS_MIN_SUPPORTED_VERSION_INVALID", "E_IOS_LATEST_VERSION_INVALID"],
    );
  });
}

for (const flags of [
  "not json",
  "{'ai_tutor':false}",
  '{"ai_tutor":false',
  '{"ai_tutor":"false"}',
  '{"ai_tutor":false,"shop":0}',
  "[]",
  "null",
  "false",
]) {
  test(`malformed feature flags fail the deploy: ${flags}`, () => {
    assert.deepEqual(validateIosRemoteSwitches({ IOS_FEATURE_FLAGS: flags }), [
      "E_IOS_FEATURE_FLAGS_INVALID",
    ]);
  });
}

test("the maintenance switch accepts plain on and off words, read the way the server reads them", () => {
  const served = (value: string) =>
    buildIosAppConfig({ ...VALID, IOS_MAINTENANCE_MODE: value }).maintenanceMode;
  for (const value of ["1", "true", "TRUE", " yes ", "on"]) {
    assert.deepEqual(validateIosRemoteSwitches({ IOS_MAINTENANCE_MODE: value }), [], value);
    assert.equal(served(value), true, value);
  }
  for (const value of ["0", "false", "No", "off"]) {
    assert.deepEqual(validateIosRemoteSwitches({ IOS_MAINTENANCE_MODE: value }), [], value);
    assert.equal(served(value), false, value);
  }
  for (const value of ["ture", "enabled", "2", "on;"]) {
    assert.deepEqual(
      validateIosRemoteSwitches({ IOS_MAINTENANCE_MODE: value }),
      ["E_IOS_MAINTENANCE_MODE_INVALID"],
      value,
    );
  }
});

// Above the latest version there is no update that clears the blocking screen.
for (const [minimum, latest] of [
  ["10.0.0", "1.0.1"],
  ["1.10.0", "1.9.0"],
  ["1.0.1", "1"],
  ["1.0.1", undefined],
  ["1.2.0", " "],
] as const) {
  test(`a minimum version above the latest fails the deploy: ${minimum} over ${latest}`, () => {
    assert.deepEqual(
      validateIosRemoteSwitches({
        IOS_MIN_SUPPORTED_VERSION: minimum,
        IOS_LATEST_VERSION: latest,
      }),
      ["E_IOS_MIN_SUPPORTED_VERSION_ABOVE_LATEST"],
    );
  });
}

test("a minimum version at or below the latest is accepted", () => {
  for (const [minimum, latest] of [
    ["1.9.0", "1.10.0"],
    ["1.2", "1.2.0"],
    ["1.2.0", "1.2"],
    ["1.0.0", undefined],
    [undefined, "2.0.0"],
  ] as const) {
    assert.deepEqual(
      validateIosRemoteSwitches({
        IOS_MIN_SUPPORTED_VERSION: minimum,
        IOS_LATEST_VERSION: latest,
      }),
      [],
      `${minimum} under ${latest}`,
    );
  }
});

for (const deploymentEnvironment of ["dev", "staging", "prod"]) {
  test(`${deploymentEnvironment} refuses malformed remote switches by code, without printing a value`, () => {
    assert.throws(
      () =>
        assertAppleIapDeploymentConfig(deploymentEnvironment, {
          ...VALID,
          ...PUSH_FULL,
          IOS_MIN_SUPPORTED_VERSION: "sentinel-version",
          IOS_FEATURE_FLAGS: "sentinel-flags",
          IOS_MAINTENANCE_MODE: "sentinel-mode",
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /E_IOS_MIN_SUPPORTED_VERSION_INVALID, E_IOS_FEATURE_FLAGS_INVALID, E_IOS_MAINTENANCE_MODE_INVALID/,
        );
        assert.doesNotMatch(error.message, /sentinel/);
        return true;
      },
    );
  });
}

// The deploy workflow half of V1-01. The CDK step cannot hold the APNs secrets
// (runtime-secrets-sync.test.ts), so a pre-CDK step reports presence by name.
const DEPLOY_APP = fs.readFileSync(
  path.resolve(__dirname, "../../.github/workflows/_deploy-app.yml"),
  "utf8",
);

function stepBody(workflow: string, name: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `_deploy-app.yml has the step "${name}"`);
  const stepIndent = lines[start]!.indexOf("-");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= stepIndent) break;
    body.push(line);
  }
  return body.join("\n");
}

test("the OpenNext build gets the public App Store link from its own optional variable", () => {
  assert.match(
    stepBody(DEPLOY_APP, "Build OpenNext (includes Next.js build)"),
    /^\s+NEXT_PUBLIC_IOS_APP_STORE_URL: \$\{\{ vars\.NEXT_PUBLIC_IOS_APP_STORE_URL \}\}$/m,
  );
  assert.equal(DEPLOY_APP.split("NEXT_PUBLIC_IOS_APP_STORE_URL:").length - 1, 1, "build step only");
});

test("_deploy-app reports push config presence in its own step, before CDK, by name only", () => {
  const presence = stepBody(DEPLOY_APP, "Report Apple push configuration presence");
  for (const name of ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_AUTH_KEY", "APNS_BUNDLE_ID"]) {
    assert.match(presence, new RegExp(`^\\s+${name}: \\$\\{\\{ secrets\\.${name} \\}\\}$`, "m"));
  }
  assert.match(presence, /APPLE_PUSH_CONFIG_MISSING=\$MISSING" >> "\$GITHUB_ENV"/);
  assert.ok(
    DEPLOY_APP.indexOf("- name: Report Apple push configuration presence") <
      DEPLOY_APP.indexOf("- name: CDK deploy frontend stack"),
    "the presence step runs before CDK",
  );
});

test("the CDK step gets the opt-in from vars and still holds no APNS_ secret", () => {
  const cdk = stepBody(DEPLOY_APP, "CDK deploy frontend stack");
  assert.match(
    cdk,
    /^\s+APPLE_IAP_ENFORCE_PUSH_CONFIG: \$\{\{ vars\.APPLE_IAP_ENFORCE_PUSH_CONFIG \|\| '' \}\}$/m,
  );
  assert.doesNotMatch(cdk, /\bAPNS_[A-Z_]+\b/);
  assert.doesNotMatch(cdk, /APPLE_PUSH_CONFIG_MISSING:/, "the presence value arrives via GITHUB_ENV only");
});

test("the presence step script writes names, never values, and treats blank as missing", () => {
  const presence = stepBody(DEPLOY_APP, "Report Apple push configuration presence");
  const runIndex = presence.split("\n").findIndex((line) => /^\s+run: \|\s*$/.test(line));
  assert.ok(runIndex >= 0);
  const script = presence
    .split("\n")
    .slice(runIndex + 1)
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
  const run = (values: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-push-presence-"));
    try {
      const githubEnv = path.join(dir, "github-env");
      fs.writeFileSync(githubEnv, "");
      // Mirror GitHub Actions: the step's env: block always defines these four
      // keys, and an absent secret expands to "". Leaving them unset is not a
      // state production can reach, and bash >= 4 under set -u rejects
      // ${!NAME} for an unset variable, so the test failed on the ubuntu
      // runner (bash 5) while passing on macOS /bin/bash 3.2.
      const stepEnv = {
        APNS_KEY_ID: "",
        APNS_TEAM_ID: "",
        APNS_AUTH_KEY: "",
        APNS_BUNDLE_ID: "",
        ...values,
      };
      const result = spawnSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH ?? "", GITHUB_ENV: githubEnv, ...stepEnv },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      return {
        githubEnv: fs.readFileSync(githubEnv, "utf8"),
        output: `${result.stdout}${result.stderr}`,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const none = run({});
  assert.equal(none.githubEnv, "APPLE_PUSH_CONFIG_MISSING=APNS_KEY_ID,APNS_TEAM_ID,APNS_AUTH_KEY,APNS_BUNDLE_ID\n");

  const partial = run({
    APNS_KEY_ID: "ABC123DEFG",
    APNS_TEAM_ID: "   ",
    APNS_AUTH_KEY: "multi-line\nPUSHSECRETVALUE\nsentinel",
    APNS_BUNDLE_ID: "com.chapterflow.ios",
  });
  assert.equal(partial.githubEnv, "APPLE_PUSH_CONFIG_MISSING=APNS_TEAM_ID\n");
  assert.doesNotMatch(partial.githubEnv + partial.output, /ABC123DEFG|PUSHSECRETVALUE|com\.chapterflow\.ios/);

  const all = run({
    APNS_KEY_ID: "k",
    APNS_TEAM_ID: "t",
    APNS_AUTH_KEY: "a",
    APNS_BUNDLE_ID: "b",
  });
  assert.equal(all.githubEnv, "APPLE_PUSH_CONFIG_MISSING=\n", "defined-but-empty means all present");
});
