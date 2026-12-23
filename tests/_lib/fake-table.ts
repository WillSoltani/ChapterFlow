/**
 * A small in-memory DynamoDB for tests that need real rows rather than canned
 * replies: Get, Put, Query (partition key, optional `begins_with`, optional
 * `userId = :userId` filter, paging), BatchWrite deletes, conditional Delete,
 * TransactWrite with the conditions the scenario writes use, and the two Updates
 * the account deletion sends. Anything else throws, so a test can
 * never pass because a call was silently ignored.
 */
export type Row = Record<string, unknown> & { PK: string; SK: string };

export type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

type Key = { PK: string; SK: string };

export class FakeTable {
  readonly rows = new Map<string, Row>();
  readonly commands: FakeCommand[] = [];
  /** Rows per Query page. */
  pageSize = 1000;
  /** Runs before each command; throw to fail it, await to delay it. */
  onCommand: ((command: FakeCommand) => void | Promise<void>) | null = null;
  /** Keys a BatchWrite reports as unprocessed instead of deleting. */
  refuseDelete: (key: Key) => boolean = () => false;

  private id(tableName: unknown, key: Key): string {
    return JSON.stringify([tableName, key.PK, key.SK]);
  }

  put(tableName: string, row: Row): void {
    this.rows.set(this.id(tableName, row), row);
  }

  get(tableName: string, PK: string, SK: string): Row | undefined {
    return this.rows.get(this.id(tableName, { PK, SK }));
  }

  /** Every row whose key or value mentions `text`. */
  mentioning(text: string): Row[] {
    return [...this.rows.values()].filter((row) => JSON.stringify(row).includes(text));
  }

  private holds(condition: unknown, row: Row | undefined): boolean {
    switch (condition) {
      case undefined:
        return true;
      case "attribute_exists(PK)":
        return row !== undefined;
      case "attribute_not_exists(#status) OR #status <> :deletedStatus":
        return row?.status !== "deleted";
      default:
        throw new Error(`unexpected condition ${String(condition)}`);
    }
  }

  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    this.commands.push(command);
    await this.onCommand?.(command);
    const { input } = command;
    const table = input.TableName;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;

    switch (command.constructor.name) {
      case "GetCommand":
        return { Item: this.rows.get(this.id(table, input.Key as Key)) };
      case "PutCommand":
        this.put(String(table), input.Item as Row);
        return {};
      case "QueryCommand": {
        const prefix = typeof values[":prefix"] === "string" ? (values[":prefix"] as string) : "";
        const all = [...this.rows.entries()]
          .filter(([id, row]) => id.startsWith(`[${JSON.stringify(table)},`) && row.PK === values[":pk"])
          .map(([, row]) => row)
          .filter((row) => row.SK.startsWith(prefix))
          .sort((a, b) => (a.SK < b.SK ? -1 : a.SK > b.SK ? 1 : 0));
        if (input.ScanIndexForward === false) all.reverse();
        const startKey = input.ExclusiveStartKey as Key | undefined;
        const from = startKey ? all.findIndex((row) => row.SK === startKey.SK) + 1 : 0;
        const page = all.slice(from, from + this.pageSize);
        const more = from + page.length < all.length;
        let items = page;
        if (input.FilterExpression !== undefined) {
          if (input.FilterExpression !== "userId = :userId") {
            throw new Error(`unexpected filter ${String(input.FilterExpression)}`);
          }
          items = page.filter((row) => row.userId === values[":userId"]);
        }
        return { Items: items, LastEvaluatedKey: more ? page[page.length - 1] : undefined };
      }
      case "BatchWriteCommand": {
        const [name, requests] = Object.entries(
          input.RequestItems as Record<string, { DeleteRequest: { Key: Key } }[]>,
        )[0]!;
        const left = [];
        for (const request of requests) {
          if (this.refuseDelete(request.DeleteRequest.Key)) left.push(request);
          else this.rows.delete(this.id(name, request.DeleteRequest.Key));
        }
        return { UnprocessedItems: left.length ? { [name]: left } : {} };
      }
      case "DeleteCommand": {
        const id = this.id(table, input.Key as Key);
        const row = this.rows.get(id);
        if (input.ConditionExpression !== undefined) {
          if (input.ConditionExpression !== "partnerId = :userId") {
            throw new Error(`unexpected condition ${String(input.ConditionExpression)}`);
          }
          if (row?.partnerId !== values[":userId"]) {
            throw Object.assign(new Error("The conditional request failed"), {
              name: "ConditionalCheckFailedException",
            });
          }
        }
        this.rows.delete(id);
        return {};
      }
      case "TransactWriteCommand": {
        const items = input.TransactItems as Record<string, Record<string, unknown>>[];
        const entries = items.map((item) => {
          const [kind, entry] = Object.entries(item)[0]!;
          const key = (kind === "Put" ? entry.Item : entry.Key) as Key;
          return { kind, entry, id: this.id(entry.TableName, key) };
        });
        // DynamoDB refuses two operations on one row in the same transaction.
        if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
          throw new Error("transaction touches a row twice");
        }
        const reasons = entries.map(({ entry, id }) => ({
          Code: this.holds(entry.ConditionExpression, this.rows.get(id)) ? "None" : "ConditionalCheckFailed",
        }));
        if (reasons.some(({ Code }) => Code !== "None")) {
          throw Object.assign(new Error("Transaction cancelled"), {
            name: "TransactionCanceledException",
            CancellationReasons: reasons,
          });
        }
        for (const { kind, entry, id } of entries) {
          if (kind === "Put") this.rows.set(id, entry.Item as Row);
          else if (kind === "Delete") this.rows.delete(id);
          else if (kind !== "ConditionCheck") throw new Error(`unexpected transaction entry ${kind}`);
        }
        return {};
      }
      case "UpdateCommand": {
        const id = this.id(table, input.Key as Key);
        const row = this.rows.get(id);
        if (input.UpdateExpression === "SET errorMessage = :reason") {
          if (!row) {
            throw Object.assign(new Error("The conditional request failed"), {
              name: "ConditionalCheckFailedException",
            });
          }
          this.rows.set(id, { ...row, errorMessage: values[":reason"] });
          return {};
        }
        if (input.ConditionExpression !== "#status = :deleted" || row?.status !== "deleted") {
          throw new Error(`unexpected update ${JSON.stringify(input)}`);
        }
        this.rows.set(id, { ...row, ttl: values[":ttl"], statusReason: values[":statusReason"] });
        return {};
      }
      default:
        throw new Error(`unexpected DynamoDB command ${command.constructor.name}`);
    }
  }
}
