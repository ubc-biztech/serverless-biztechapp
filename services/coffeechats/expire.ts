import { ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { ScanCommandOutput } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { COFFEE_CHATS_TABLE, EVENTS_TABLE } from "../../constants/tables";
import { isConditionalFailure, queryAll, table } from "./helpers";
import { notify } from "./notify";
import type { CoffeeChat } from "./types";

// Runs every minute. Reads and accept already treat past-due requests as
// expired, so this only makes the stored status match and texts requesters.
export const expireRequests = async (): Promise<{ expired: number }> => {
  const events: { id: string; year: number }[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const out: ScanCommandOutput = await docClient.send(
      new ScanCommand({
        TableName: table(EVENTS_TABLE),
        ProjectionExpression: "id, #year",
        FilterExpression: "attribute_exists(coffeeChat)",
        ExpressionAttributeNames: { "#year": "year" },
        ExclusiveStartKey
      })
    );
    events.push(...((out.Items || []) as { id: string; year: number }[]));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  const now = Date.now();
  let expired = 0;
  for (const { id, year } of events) {
    const due = await queryAll<CoffeeChat>({
      TableName: table(COFFEE_CHATS_TABLE),
      IndexName: "event-status-index",
      KeyConditionExpression: "#event = :event AND #status = :pending",
      FilterExpression: "expiresAt <= :now",
      ExpressionAttributeNames: { "#event": "eventID;year", "#status": "status" },
      ExpressionAttributeValues: {
        ":event": `${id};${year}`,
        ":pending": "pending",
        ":now": now
      }
    });
    for (const chat of due) {
      try {
        await docClient.send(
          new UpdateCommand({
            TableName: table(COFFEE_CHATS_TABLE),
            Key: { id: chat.id },
            UpdateExpression: "SET #status = :expired, updatedAt = :now",
            ConditionExpression: "#status = :pending",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
              ":expired": "expired",
              ":pending": "pending",
              ":now": now
            }
          })
        );
      } catch (err) {
        // Accepted, declined or cancelled since the query.
        if (isConditionalFailure(err)) continue;
        throw err;
      }
      expired++;
      await notify(chat.requesterProfileID, "REQUEST_EXPIRED", chat);
    }
  }
  return { expired };
};
