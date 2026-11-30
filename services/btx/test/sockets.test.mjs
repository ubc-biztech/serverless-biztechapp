import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { ApiGatewayManagementApiClient } from "@aws-sdk/client-apigatewaymanagementapi";
import { loadBtx } from "./load-btx.mjs";

const { db, publishMarketUpdate } = await loadBtx(`
  export { default as db } from "../../lib/docClient.js";
  export { publishMarketUpdate } from "./sockets";
`);
const eventId = "test-event";
process.env.KICKSTART_EVENT_KEY = eventId;

test("market broadcasts reuse the client and limit concurrent socket deliveries", async t => {
  const sockets = Array.from({ length: 23 }, (_, index) => ({
    eventId, connectionId: `socket-${index}`
  }));
  t.mock.method(db, "send", async () => ({
    Items: [...sockets, { eventId: "other-event", connectionId: "unrelated" }]
  }));

  const clients = new Set();
  const deliveries = [];
  let inFlight = 0;
  let peak = 0;
  t.mock.method(ApiGatewayManagementApiClient.prototype, "send", async function (command) {
    clients.add(this);
    const { ConnectionId, Data } = command.input;
    deliveries.push({ connectionId: ConnectionId, payload: JSON.parse(Data.toString()) });
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await setImmediate();
    inFlight -= 1;
  });

  const updates = [{ priceCents: 1000 }, { priceCents: 1001 }];
  for (const update of updates) await publishMarketUpdate(update);

  assert.equal(clients.size, 1);
  assert.equal(peak, 10);
  assert.deepEqual(deliveries, updates.flatMap(data => sockets.map(({ connectionId }) => ({
    connectionId, payload: { type: "MARKET_UPDATE", data }
  }))));
});

test("gone sockets are removed and a failed cleanup cannot stop later deliveries", async t => {
  const sockets = Array.from({ length: 11 }, (_, index) => ({
    eventId, connectionId: `socket-${index}`
  }));
  const cleanupError = new Error("Unable to remove connection");
  const deliveryError = new Error("Unable to post to connection");
  const removed = [];
  t.mock.method(db, "send", async command => {
    if (command.constructor.name === "QueryCommand") return { Items: sockets };
    const { connectionId } = command.input.Key;
    removed.push(connectionId);
    if (connectionId === "socket-0") throw cleanupError;
    return {};
  });
  const delivered = [];
  t.mock.method(ApiGatewayManagementApiClient.prototype, "send", async command => {
    const connectionId = command.input.ConnectionId;
    if (connectionId === "socket-0" || connectionId === "socket-1") {
      throw Object.assign(new Error("Gone"), { $metadata: { httpStatusCode: 410 } });
    }
    if (connectionId === "socket-2") throw deliveryError;
    delivered.push(connectionId);
  });
  const log = t.mock.method(console, "error", () => {});

  await publishMarketUpdate({ priceCents: 1000 });

  assert.deepEqual(removed, ["socket-0", "socket-1"]);
  assert.deepEqual(delivered, sockets.slice(3).map(({ connectionId }) => connectionId));
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args[1]), [cleanupError, deliveryError]);
});
