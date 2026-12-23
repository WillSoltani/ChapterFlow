import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

/**
 * True when the account has been deleted. A run reads its list of readers once
 * and then works for minutes, so each pass asks again right before its first
 * write: a row written later would put data back into an erased account, and the
 * message would reach somebody who left.
 *
 * The key is the app's `accountStatusSk()` (app/app/api/book/_lib/keys.ts; a
 * separate build root). A failed read throws, which skips this reader for the run.
 */
export async function isAccountDeleted(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  pk: string,
): Promise<boolean> {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: pk, SK: "ACCOUNT_STATUS" },
      ConsistentRead: true,
    }),
  );
  return res.Item?.status === "deleted";
}
