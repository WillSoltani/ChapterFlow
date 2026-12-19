// F (W1-BE-INFRA-IAP invariant 12): the hourly reminder cron now reads its push
// config (APNS_* and VAPID_*) from SSM under its own prefix and decrypts the
// SecureStrings. This pins the grant that push path depends on AND pins it
// against widening: SSM read on `parameter${ssmPrefix}/*` only, KMS decrypt only
// when the call comes through SSM, and nothing broader. The grant already exists
// at the package base (it served the EMAIL_* config first), so this test passes
// there; it fails if the grant is removed, its resource widened, or the
// kms:ViaService condition dropped.
//
// Synthesizes the backend stack like backend-lambda-architecture.test.ts; no AWS.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { ChapterFlowBackendStack } from "./chapterflow-backend-stack";
import { CRON_PUSH_SSM_PARAMETER_NAMES } from "../lambda/lib/cron-push";

const SSM_PREFIX = "/chapterflow/dev";

type Resource = { Type?: string; Properties?: Record<string, unknown> };
type Statement = {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};

function synthBackendResources(): Record<string, Resource> {
  const app = new cdk.App();
  const stack = new ChapterFlowBackendStack(app, "ChapterFlowBackend-dev", {
    env: { account: "123456789012", region: "us-east-1" },
    envName: "dev",
    resourceSuffix: "-dev",
    tableName: "ChapterFlowApp-dev",
    analyticsTableName: "ChapterFlowInsights-dev",
    ssmPrefix: SSM_PREFIX,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
    deletionProtection: false,
    pointInTimeRecovery: false,
    cognitoUserPoolId: "us-east-1_TestPool123",
    lambdaConcurrency: { reminder: 2, suppression: 2, preSignUp: 2 },
  });
  return Template.fromStack(stack).toJSON().Resources as Record<string, Resource>;
}

/** Render a CFN string expression ({Ref}, {Fn::Join}) as a readable string. */
function render(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (typeof v.Ref === "string") return `\${${v.Ref}}`;
    if (Array.isArray(v["Fn::Join"])) {
      const [sep, parts] = v["Fn::Join"] as [string, unknown[]];
      return parts.map(render).join(sep);
    }
    if (Array.isArray(v["Fn::GetAtt"])) return `\${${(v["Fn::GetAtt"] as string[]).join(".")}}`;
  }
  return JSON.stringify(value);
}

function asList<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function reminderCron(resources: Record<string, Resource>) {
  const fns = Object.values(resources).filter(
    (r) => r.Type === "AWS::Lambda::Function" && r.Properties?.FunctionName === "ChapterFlowReadingReminder-dev",
  );
  assert.equal(fns.length, 1, "the reminder cron synthesized exactly once");
  const props = fns[0]!.Properties!;
  const roleRef = (props.Role as { "Fn::GetAtt"?: string[] })["Fn::GetAtt"]?.[0];
  assert.ok(roleRef, "the cron has its own role");
  const statements: Statement[] = [];
  for (const r of Object.values(resources)) {
    if (r.Type !== "AWS::IAM::Policy") continue;
    const roles = asList(r.Properties?.Roles as unknown[]).map((x) => (x as { Ref?: string }).Ref);
    if (!roles.includes(roleRef)) continue;
    const doc = r.Properties?.PolicyDocument as { Statement?: Statement[] };
    statements.push(...(doc.Statement ?? []));
  }
  assert.ok(statements.length > 0, "the cron role's inline policy was found (non-vacuous)");
  const env = ((props.Environment as { Variables?: Record<string, unknown> })?.Variables ?? {}) as Record<
    string,
    unknown
  >;
  return { statements, env };
}

const PARAM_ARN_PREFIX = "arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter";

test("F: reminder cron can read APNS_* and VAPID_* under its SSM prefix, decrypt only via SSM, and nothing wider", () => {
  const { statements, env } = reminderCron(synthBackendResources());

  // The runtime reads its push config under exactly this prefix.
  assert.equal(env.SSM_PARAMETER_PREFIX, SSM_PREFIX);

  // SSM: exactly one statement, read-only, on the prefix wildcard only.
  const ssmStatements = statements.filter((s) => asList(s.Action).some((a) => a.startsWith("ssm:")));
  assert.equal(ssmStatements.length, 1, "exactly one SSM statement on the cron role");
  const ssm = ssmStatements[0]!;
  assert.equal(ssm.Effect, "Allow");
  assert.deepEqual(asList(ssm.Action).sort(), ["ssm:GetParameter", "ssm:GetParameters"]);
  const ssmResources = asList(ssm.Resource).map(render);
  assert.deepEqual(ssmResources, [`${PARAM_ARN_PREFIX}${SSM_PREFIX}/*`], "SSM read is scoped to the env prefix");

  // Every push-config name the cron reads is covered by that grant.
  for (const name of CRON_PUSH_SSM_PARAMETER_NAMES) {
    const arn = `${PARAM_ARN_PREFIX}${SSM_PREFIX}/${name}`;
    assert.ok(
      ssmResources.some((glob) => glob.endsWith("/*") && arn.startsWith(glob.slice(0, -1))),
      `${name} is readable under the prefix`,
    );
  }

  // KMS: exactly one statement, Decrypt only, only via SSM in this region.
  const kmsStatements = statements.filter((s) => asList(s.Action).some((a) => a.startsWith("kms:")));
  assert.equal(kmsStatements.length, 1, "exactly one KMS statement on the cron role");
  const kms = kmsStatements[0]!;
  assert.deepEqual(asList(kms.Action), ["kms:Decrypt"]);
  const via = kms.Condition?.StringEquals?.["kms:ViaService"];
  assert.equal(render(via), "ssm.${AWS::Region}.amazonaws.com", "KMS decrypt only through SSM");
  assert.deepEqual(Object.keys(kms.Condition ?? {}), ["StringEquals"]);

  // Nothing wider anywhere on the role.
  for (const s of statements) {
    for (const action of asList(s.Action)) {
      assert.notEqual(action, "*", "no wildcard action");
      assert.ok(!/^(ssm|kms):\*$/.test(action), `no service-wide ${action}`);
      assert.ok(!/^ssm:(Put|Delete|Label|Add|Remove)/.test(action), `no SSM write (${action})`);
    }
  }
});
