import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import ts from "typescript";
import { ChapterFlowFrontendStack } from "./chapterflow-frontend-stack";
import { FRONTEND_SSM_RUNTIME_SECRET_NAMES } from "./frontend-runtime-config";

// CR1-backend-deployability-01 (invariants 1-2): every DynamoDB action implied by
// a `TransactItems` entry the app code builds must be granted to BOTH app server
// roles (the public `LambdaRole` and the split `AdminRole`), on the app-table
// resources. DynamoDB authorizes a TransactWriteItems call per entry:
// ConditionCheck -> dynamodb:ConditionCheckItem, Put -> PutItem, Update ->
// UpdateItem, Delete -> DeleteItem. A missing per-entry action makes the whole
// transaction fail with AccessDenied in AWS, which no unit test with a fake
// client can see; this test derives the required set from the source instead of
// a hand-kept list, so a future entry kind cannot land ungranted.

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCAN_ROOTS = ["app", "lib"];

/** Every entry kind a DynamoDB transaction item can carry, and the IAM action DynamoDB checks for it. */
const ENTRY_KIND_ACTION: Record<string, string> = {
  ConditionCheck: "dynamodb:ConditionCheckItem",
  Put: "dynamodb:PutItem",
  Update: "dynamodb:UpdateItem",
  Delete: "dynamodb:DeleteItem",
  // TransactGetItems entries. None exist at the time of writing; listed so a
  // future TransactGet is still derived rather than silently ignored.
  Get: "dynamodb:GetItem",
};

/** A file builds DynamoDB transactions when it names one of these identifiers. */
const TRANSACTION_MARKERS = [
  "TransactItems",
  "TransactWriteCommand",
  "TransactWriteItemsCommand",
  "TransactGetCommand",
  "TransactGetItemsCommand",
];

interface EntrySite {
  file: string;
  line: number;
  kind: string;
}

function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.test\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
      ) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function propertyName(node: ts.ObjectLiteralElementLike): string | null {
  if (!ts.isPropertyAssignment(node)) return null;
  const { name } = node;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

/**
 * A `TransactItems` entry is an object literal with exactly ONE property, named
 * after an entry kind, whose value is an object literal (`{ Put: { TableName, ... } }`).
 * That shape is what distinguishes it from the same words used elsewhere: a
 * `DeleteObjectsCommand({ Bucket, Delete: { Objects } })` has two properties and
 * a `PutRequest`/`DeleteRequest` in a BatchWrite has a different key. Entries are
 * found wherever they are built — inline in `TransactItems: [...]`, in a local
 * array later passed to the command, or pushed onto one — because only the
 * entry literal itself is matched. The same single-key shape in a TYPE literal
 * (`TransactItems: [{ ConditionCheck: { TableName: string; ... } }]`, the typed
 * builder outputs of the Apple write cores) is a declared entry too and counts.
 */
function discoverTransactEntrySites(): { sites: EntrySite[]; unknownKinds: EntrySite[] } {
  const sites: EntrySite[] = [];
  const unknownKinds: EntrySite[] = [];
  for (const scanRoot of SCAN_ROOTS) {
    for (const file of listSourceFiles(path.join(REPO_ROOT, scanRoot))) {
      const text = fs.readFileSync(file, "utf8");
      if (!TRANSACTION_MARKERS.some((marker) => text.includes(marker))) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isTypeLiteralNode(node) && node.members.length === 1) {
          const only = node.members[0];
          if (
            ts.isPropertySignature(only) &&
            only.type &&
            ts.isTypeLiteralNode(only.type) &&
            (ts.isIdentifier(only.name) || ts.isStringLiteral(only.name)) &&
            /^[A-Z]/.test(only.name.text)
          ) {
            const name = only.name.text;
            const site = {
              file: path.relative(REPO_ROOT, file),
              line: source.getLineAndCharacterOfPosition(only.getStart()).line + 1,
              kind: name,
            };
            const inner = only.type.members.map((member) =>
              member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
                ? member.name.text
                : null,
            );
            if (name in ENTRY_KIND_ACTION) {
              sites.push(site);
            } else if (inner.includes("TableName")) {
              unknownKinds.push(site);
            }
          }
        }
        if (ts.isObjectLiteralExpression(node) && node.properties.length === 1) {
          const only = node.properties[0];
          const name = propertyName(only);
          if (
            name &&
            ts.isPropertyAssignment(only) &&
            ts.isObjectLiteralExpression(only.initializer) &&
            /^[A-Z]/.test(name)
          ) {
            const site = {
              file: path.relative(REPO_ROOT, file),
              line: source.getLineAndCharacterOfPosition(only.getStart()).line + 1,
              kind: name,
            };
            const inner = only.initializer.properties.map(propertyName);
            // A capitalized single-key object wrapping a DynamoDB request (it
            // names a TableName) is a transaction entry; an unrecognized kind is
            // reported rather than ignored.
            if (name in ENTRY_KIND_ACTION) {
              sites.push(site);
            } else if (inner.includes("TableName")) {
              unknownKinds.push(site);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return { sites, unknownKinds };
}

let openNextFixture = "";

before(() => {
  openNextFixture = fs.mkdtempSync(path.join(os.tmpdir(), "chapterflow-server-role-transact-"));
  for (const relative of [
    "server-functions/default",
    "server-functions/admin",
    "image-optimization-function",
    "revalidation-function",
    "dynamodb-provider",
    "warmer-function",
    "assets",
    "cache",
  ]) {
    const directory = path.join(openNextFixture, relative);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "fixture.txt"), "nonsecret fixture\n");
  }
});

after(() => {
  fs.rmSync(openNextFixture, { recursive: true, force: true });
});

type Resources = Record<string, { Type?: string; Properties?: Record<string, unknown> }>;

function synthFrontendResources(): Resources {
  const app = new cdk.App();
  const stack = new ChapterFlowFrontendStack(app, "ChapterFlowFrontend-dev", {
    env: { account: "123456789012", region: "us-east-1" },
    envName: "dev",
    resourceSuffix: "-dev",
    appTableName: "ChapterFlowApp-dev",
    analyticsTableName: "ChapterFlowInsights-dev",
    ingestBucketName: "chapterflow-ingest-dev",
    contentBucketName: "chapterflow-content-dev",
    ssmPrefix: "/chapterflow/dev",
    openNextDir: openNextFixture,
    serverEnv: Object.fromEntries([
      ...FRONTEND_SSM_RUNTIME_SECRET_NAMES.map((name) => [
        name,
        "synthetic-value-that-must-not-project",
      ]),
      ["COGNITO_CLIENT_ID", "nonsecret-client-id"],
    ]),
    originVerifySecret: "synthetic-origin-lock-value-long-enough",
    lambdaConcurrency: {
      server: 25,
      image: 5,
      revalidation: 2,
      dynamoProvider: 2,
      warmer: 2,
    },
  });
  const json = Template.fromStack(stack).toJSON() as { Resources: Resources };
  return json.Resources;
}

function appDynamoStatement(resources: Resources, rolePrefix: string): Record<string, unknown> {
  const entry = Object.entries(resources).find(
    ([logicalId, resource]) =>
      resource.Type === "AWS::IAM::Policy" &&
      logicalId.startsWith(`${rolePrefix}DefaultPolicy`),
  );
  assert.ok(entry, `no DefaultPolicy found for role prefix ${rolePrefix}`);
  const statements =
    (entry[1].Properties as { PolicyDocument?: { Statement?: Array<Record<string, unknown>> } })
      .PolicyDocument?.Statement ?? [];
  const statement = statements.find(({ Sid }) => Sid === "AppDynamoDbAccess");
  assert.ok(statement, `${rolePrefix} is missing the AppDynamoDbAccess statement`);
  return statement;
}

test("transaction entry discovery is non-vacuous: it finds the Apple and scenario ConditionCheck sites", () => {
  const { sites, unknownKinds } = discoverTransactEntrySites();
  const conditionChecks = sites
    .filter(({ kind }) => kind === "ConditionCheck")
    .map(({ file, line }) => `${file}:${line}`)
    .sort();
  assert.deepEqual(conditionChecks, [
    "app/app/api/book/_lib/apple-entitlement-write-core.ts:269",
    "app/app/api/book/_lib/apple-entitlement-write-core.ts:99",
    "app/app/api/book/_lib/apple-transaction-claim-core.ts:127",
    "app/app/api/book/_lib/apple-transaction-claim-core.ts:29",
    "app/app/api/book/_lib/scenario-repo.ts:52",
  ]);
  // Put/Update/Delete entries exist too (flow points, pairs, moderation, ...),
  // so the scan is seeing more than the Apple cores.
  for (const kind of ["Put", "Update", "Delete"]) {
    assert.ok(
      sites.some((site) => site.kind === kind),
      `expected at least one ${kind} transaction entry in app/ or lib/`,
    );
  }
  // The S3 DeleteObjects `Delete: { Objects }` in ingestion.ts is a two-key
  // command input, never a transaction entry.
  assert.equal(
    sites.some(({ file }) => file.endsWith("ingestion.ts")),
    false,
    "ingestion.ts builds no DynamoDB transaction; its S3 Delete must not be counted",
  );
  assert.deepEqual(
    unknownKinds,
    [],
    "a transaction entry kind with no known IAM action was found; map it in ENTRY_KIND_ACTION",
  );
});

test("server and admin roles grant every DynamoDB action the app's transactions use", () => {
  const { sites } = discoverTransactEntrySites();
  const required = new Set<string>(["dynamodb:TransactWriteItems"]);
  for (const { kind } of sites) required.add(ENTRY_KIND_ACTION[kind]);
  assert.ok(required.has("dynamodb:ConditionCheckItem"), "discovery must require ConditionCheckItem");

  const resources = synthFrontendResources();
  for (const role of ["LambdaRole", "AdminRole"]) {
    const statement = appDynamoStatement(resources, role);
    assert.equal(statement.Effect, "Allow");
    const actions = new Set(statement.Action as string[]);
    const missing = [...required].filter((action) => !actions.has(action)).sort();
    assert.deepEqual(
      missing,
      [],
      `${role} AppDynamoDbAccess must grant every action the app's TransactItems entries need`,
    );
    // Scoped to the app + analytics tables and their indexes, never "*".
    const resourceJson = JSON.stringify(statement.Resource);
    assert.match(resourceJson, /ChapterFlowApp-dev/);
    assert.match(resourceJson, /ChapterFlowInsights-dev/);
    assert.doesNotMatch(resourceJson, /"\*"/);
    assert.equal((statement.Resource as unknown[]).length, 4);
  }

  // Invariant 2: the public server role still has no app-table Scan.
  const serverActions = appDynamoStatement(resources, "LambdaRole").Action as string[];
  assert.equal(serverActions.includes("dynamodb:Scan"), false);
});
