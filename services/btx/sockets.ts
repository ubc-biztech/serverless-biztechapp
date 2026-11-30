import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand
} from "@aws-sdk/client-apigatewaymanagementapi";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient";
import { configuredEvent, removeSocketConnection } from "./helpers";
import { SOCKETS_TABLE } from "./repos/tables";
import { TradeStatus, type BtxTrade } from "./types";

const SOCKET_DELIVERY_BATCH_SIZE = 10;

// Reuse the HTTP connection pool across warm Lambda invocations.
const socketClient = new ApiGatewayManagementApiClient({
  endpoint: process.env.WS_API_ENDPOINT
});

export async function publishMarketUpdate(data: Record<string, unknown>) {
  await publish({ type: "MARKET_UPDATE", data });
}

export async function publishTrade(trade: BtxTrade) {
  if (trade.status === TradeStatus.FILLED) {
    await publishMarketUpdate({
      projectId: trade.projectId,
      eventId: trade.eventId,
      priceCents: trade.endPriceCents,
      asOf: trade.priceTs,
      ipoAt: trade.acceptedIpoAt
    });
  }
}

async function publish(message: Record<string, unknown>) {
  // A failed notification must never turn a committed trade into a failed trade.
  try {
    const eventId = configuredEvent();
    const { Items = [] } = await docClient.send(
      new QueryCommand({
        TableName: SOCKETS_TABLE,
        IndexName: "byEvent",
        KeyConditionExpression: "eventId = :value",
        ExpressionAttributeValues: { ":value": eventId }
      })
    );
    const sockets = Items.filter((socket) => socket.eventId === eventId);
    const data = Buffer.from(JSON.stringify(message));
    for (let start = 0; start < sockets.length; start += SOCKET_DELIVERY_BATCH_SIZE) {
      const batch = sockets.slice(start, start + SOCKET_DELIVERY_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async ({ connectionId }) => {
          try {
            await socketClient.send(
              new PostToConnectionCommand({ ConnectionId: connectionId, Data: data })
            );
          } catch (error) {
            if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 410) throw error;
            await removeSocketConnection({ connectionId });
          }
        })
      );
      for (const result of results) {
        if (result.status === "rejected") console.error("BTX socket delivery failed", result.reason);
      }
    }
  } catch (error) {
    console.error("BTX notification failed", error);
  }
}
