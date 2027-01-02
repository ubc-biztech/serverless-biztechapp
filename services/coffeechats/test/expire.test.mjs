import assert from "node:assert/strict";
import { test } from "node:test";
import { conditionalFailure, fakeDynamo, load } from "./harness.mjs";

const { expireRequests } = await load("expire.ts");

const chat = (id) => ({ id, requesterProfileID: "alice-p", status: "pending", expiresAt: 1 });

test("expireRequests marks past-due pending chats expired in every coffee chat event", async () => {
  const calls = fakeDynamo({
    Scan: () => ({ Items: [{ id: "blueprint", year: 2027 }, { id: "other", year: 2027 }] }),
    Query: (input) => ({ Items: input.ExpressionAttributeValues[":event"] === "blueprint;2027" ? [chat("c1"), chat("c2")] : [] }),
    Update: () => ({})
  });
  assert.deepEqual(await expireRequests(), { expired: 2 });
  const query = calls.find((c) => c.name === "Query").input;
  assert.equal(query.IndexName, "event-status-index");
  assert.equal(query.FilterExpression, "expiresAt <= :now");
  assert.deepEqual(calls.filter((c) => c.name === "Update").map((c) => c.input.ExpressionAttributeValues[":expired"]), ["expired", "expired"]);
});

test("expireRequests skips chats answered since the query", async () => {
  fakeDynamo({
    Scan: () => ({ Items: [{ id: "blueprint", year: 2027 }] }),
    Query: () => ({ Items: [chat("c1")] }),
    Update: () => { throw conditionalFailure(); }
  });
  assert.deepEqual(await expireRequests(), { expired: 0 });
});
