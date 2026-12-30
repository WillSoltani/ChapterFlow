import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";

import {
  RUNTIME_ENV_REQUIREMENTS,
  buildSyntheticRuntimeEnvironment,
  validateRuntimeEnvironment,
} from "../../app/app/api/_lib/boot-env-core";
import { buildIosAppConfig } from "../../app/app/api/book/config/ios/config-core";
import {
  FRONTEND_SSM_RUNTIME_SECRET_NAMES,
  FRONTEND_RUNTIME_ENV_REQUIREMENTS,
  buildFrontendRuntimeConfig,
  projectFrontendServerEnv,
  resolveFrontendHostedZoneId,
  validateFrontendRuntimeEnvironment,
} from "./frontend-runtime-config";

function appProjection() {
  return RUNTIME_ENV_REQUIREMENTS.map(
    ({ reason: _reason, syntheticValue: _syntheticValue, ...requirement }) =>
      requirement,
  );
}

function productionDeployFixture(): Record<string, string> {
  const runtime = buildSyntheticRuntimeEnvironment("prod");
  const deploy = { ...runtime };
  deploy.CHAPTERFLOW_ORIGIN_VERIFY_SECRET = runtime.ORIGIN_VERIFY_SECRET;
  delete deploy.ORIGIN_VERIFY_SECRET;
  delete deploy.CHAPTERFLOW_ENV;
  delete deploy.BOOK_TABLE_NAME;
  delete deploy.BOOK_CONTENT_BUCKET;
  for (const name of FRONTEND_SSM_RUNTIME_SECRET_NAMES) delete deploy[name];
  return deploy;
}

const PROD_SSM_PREFIX = "/chapterflow/prod";

test("hosted-zone config validates before frontend stack construction", () => {
  assert.equal(resolveFrontendHostedZoneId(undefined, undefined), undefined);
  assert.equal(
    resolveFrontendHostedZoneId("example.test", " Z12345SYNTHETIC "),
    "Z12345SYNTHETIC",
  );
  assert.throws(
    () => resolveFrontendHostedZoneId("example.test", undefined),
    /must be configured together/,
  );
  assert.throws(
    () => resolveFrontendHostedZoneId(undefined, "Z12345SYNTHETIC"),
    /must be configured together/,
  );
  assert.throws(
    () => resolveFrontendHostedZoneId("example.test", "not-a-zone"),
    /invalid format/,
  );
});

test("infra runtime requirement projection exactly matches the app authority", () => {
  assert.deepEqual(FRONTEND_RUNTIME_ENV_REQUIREMENTS, appProjection());
});

test("infra and app validators return the same production failures", () => {
  const runtime = buildSyntheticRuntimeEnvironment("prod");
  runtime.AUTH_STATE_SECRET = "short";
  delete runtime.COGNITO_DOMAIN;

  assert.deepEqual(
    validateFrontendRuntimeEnvironment(runtime),
    validateRuntimeEnvironment(runtime).failures,
  );
});

test("frontend resolver maps deploy origin verification into the runtime name", () => {
  const config = buildFrontendRuntimeConfig({
    deploymentEnvironment: "prod",
    appTableName: "e2e-book-table",
    contentBucketName: "e2e-book-content-bucket",
    ssmParameterPrefix: PROD_SSM_PREFIX,
    deployEnv: productionDeployFixture(),
  });

  assert.ok(config.originVerifySecret);
  assert.equal(config.serverEnv.ORIGIN_VERIFY_SECRET, config.originVerifySecret);
  assert.equal("CHAPTERFLOW_ORIGIN_VERIFY_SECRET" in config.serverEnv, false);
});

test("either Cognito domain projects and validates without requiring both", () => {
  const deployEnv = productionDeployFixture();
  deployEnv.COGNITO_CUSTOM_DOMAIN = "auth.example.test";
  delete deployEnv.COGNITO_DOMAIN;

  assert.doesNotThrow(() =>
    buildFrontendRuntimeConfig({
      deploymentEnvironment: "prod",
      appTableName: "e2e-book-table",
      contentBucketName: "e2e-book-content-bucket",
      ssmParameterPrefix: PROD_SSM_PREFIX,
      deployEnv,
    }),
  );
});

test("public Stripe config is build-only and optional runtime values remain optional", () => {
  const deployEnv = productionDeployFixture();
  deployEnv.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "e2e-public-key";
  delete deployEnv.BOOK_STRIPE_PRICE_ID_ANNUAL;
  delete deployEnv.COGNITO_LOGOUT_REDIRECT_URI;
  delete deployEnv.ELEVENLABS_API_KEY;

  const serverEnv = projectFrontendServerEnv(deployEnv);
  assert.equal("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY" in serverEnv, false);
  assert.doesNotThrow(() =>
    buildFrontendRuntimeConfig({
      deploymentEnvironment: "prod",
      appTableName: "e2e-book-table",
      contentBucketName: "e2e-book-content-bucket",
      ssmParameterPrefix: PROD_SSM_PREFIX,
      deployEnv,
    }),
  );
});

test("missing production environment config fails without values or observed lengths", () => {
  const deployEnv = productionDeployFixture();
  delete deployEnv.BOOK_STRIPE_PRICE_ID;
  delete deployEnv.COGNITO_CLIENT_ID;

  assert.throws(
    () =>
      buildFrontendRuntimeConfig({
        deploymentEnvironment: "prod",
        appTableName: "e2e-book-table",
        contentBucketName: "e2e-book-content-bucket",
        ssmParameterPrefix: PROD_SSM_PREFIX,
        deployEnv,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /stripe-monthly-price:missing/);
      assert.match(error.message, /cognito-client:missing/);
      assert.doesNotMatch(error.message, /observed|actual|got \d+|length \d+/i);
      return true;
    },
  );
});

test("dev and staging need only always-on base resources", () => {
  for (const deploymentEnvironment of ["dev", "staging"] as const) {
    assert.doesNotThrow(() =>
      buildFrontendRuntimeConfig({
        deploymentEnvironment,
        appTableName: `${deploymentEnvironment}-table`,
        contentBucketName: `${deploymentEnvironment}-content`,
        ssmParameterPrefix: `/chapterflow/${deploymentEnvironment}`,
        deployEnv: {},
      }),
    );
  }
});

test("the five audited secret-class keys are never projected into Lambda plaintext environment", () => {
  const deployEnv = productionDeployFixture();
  for (const name of FRONTEND_SSM_RUNTIME_SECRET_NAMES) {
    deployEnv[name] = "synthetic-value-that-must-not-project";
  }

  const serverEnv = projectFrontendServerEnv(deployEnv);
  for (const name of FRONTEND_SSM_RUNTIME_SECRET_NAMES) {
    assert.equal(name in serverEnv, false, name);
  }
  assert.doesNotThrow(() =>
    buildFrontendRuntimeConfig({
      deploymentEnvironment: "prod",
      appTableName: "e2e-book-table",
      contentBucketName: "e2e-book-content-bucket",
      ssmParameterPrefix: PROD_SSM_PREFIX,
      deployEnv,
    }),
  );
});

test("production synth fails closed without the runtime SSM prefix", () => {
  assert.throws(
    () =>
      buildFrontendRuntimeConfig({
        deploymentEnvironment: "prod",
        appTableName: "e2e-book-table",
        contentBucketName: "e2e-book-content-bucket",
        ssmParameterPrefix: "",
        deployEnv: productionDeployFixture(),
      }),
    /runtime-secret-prefix:missing:SSM_PARAMETER_PREFIX/,
  );
});

// The remote switches the iOS launch config serves. Each one has to pass three
// places to reach the app: the workflow's CDK step env, the server passthrough,
// and config-core.ts.
const IOS_REMOTE_SWITCHES = [
  "IOS_MIN_SUPPORTED_VERSION",
  "IOS_LATEST_VERSION",
  "IOS_FEATURE_FLAGS",
  "IOS_MAINTENANCE_MODE",
  "IOS_MESSAGE_OF_THE_DAY",
] as const;

test("every variable the iOS launch config reads reaches the server", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../app/app/api/book/config/ios/config-core.ts"),
    "utf8",
  );
  const read = [...new Set([...source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!))];
  for (const name of IOS_REMOTE_SWITCHES) assert.ok(read.includes(name), `non-vacuous: ${name}`);

  const projected = projectFrontendServerEnv(
    Object.fromEntries(read.map((name) => [name, `value-of-${name}`])),
  );
  assert.deepEqual(
    read.filter((name) => projected[name] !== `value-of-${name}`),
    [],
    "read by config-core.ts but dropped before the server",
  );
});

test("a remote switch set for the deploy is what the launch config serves", () => {
  const message = "Back soon: \"quotes\", $HOME, `ticks` and\na second line";
  const config = buildIosAppConfig(
    projectFrontendServerEnv({
      APPLE_IAP_APP_APPLE_ID: "1234567890",
      IOS_STOREKIT_PRODUCT_IDS: "com.chapterflow.pro.monthly",
      IOS_APP_STORE_URL: "https://apps.apple.com/ca/app/chapterflow/id1234567890",
      IOS_MIN_SUPPORTED_VERSION: "1.2.0",
      IOS_LATEST_VERSION: "1.5.3",
      IOS_FEATURE_FLAGS: '{"ai_tutor":false}',
      IOS_MAINTENANCE_MODE: "true",
      IOS_MESSAGE_OF_THE_DAY: message,
    }),
  );
  assert.equal(config.minSupportedVersion, "1.2.0");
  assert.equal(config.latestVersion, "1.5.3");
  assert.deepEqual(config.featureFlags, { ai_tutor: false });
  assert.equal(config.maintenanceMode, true);
  assert.equal(config.messageOfTheDay, message);
});

test("an unset remote switch stays out of the server environment", () => {
  // GitHub expands an unset variable to "".
  const serverEnv = projectFrontendServerEnv(
    Object.fromEntries(IOS_REMOTE_SWITCHES.map((name) => [name, ""])),
  );
  for (const name of IOS_REMOTE_SWITCHES) assert.equal(name in serverEnv, false, name);
});

test("_deploy-app passes each remote switch only as a CDK step env value", () => {
  const workflow = fs.readFileSync(
    path.resolve(__dirname, "../../.github/workflows/_deploy-app.yml"),
    "utf8",
  );
  const cdkStep = workflow
    .slice(workflow.indexOf("- name: CDK deploy frontend stack"))
    .split(/\n {6}- name: /)[0]!;
  for (const name of IOS_REMOTE_SWITCHES) {
    assert.match(
      cdkStep,
      new RegExp(`^ {10}${name}: \\$\\{\\{ vars\\.${name} \\}\\}$`, "m"),
      `${name} comes from a non-secret environment variable`,
    );
    // One interpolation only: free text must never land inside a run script.
    assert.equal(workflow.split(`vars.${name}`).length - 1, 1, `${name} is interpolated once`);
  }
});
