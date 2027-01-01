import assert from "node:assert/strict";
import { test } from "node:test";
import { ALICE, baseGet, BOB, call, event, fakeDynamo, FUTURE, load, transactionCanceled } from "./harness.mjs";

const { acceptRequest } = await load("requests.ts");

const pending = {
  id: "c1", "eventID;year": "blueprint;2027", requesterProfileID: "alice-p", requesteeProfileID: "bob-p",
  slotID: "s1", status: "pending", createdAt: 1, expiresAt: FUTURE, updatedAt: 1
};

function world({ chat = pending, transact = () => ({}), others = [] } = {}) {
  return fakeDynamo({
    Get: baseGet({ extra: (input) => ({ Item: input.Key.id === chat?.id ? chat : undefined }) }),
    TransactWrite: transact,
    Query: (input) => ({ Items: input.ExpressionAttributeValues[":profile"] === "bob-p" && input.IndexName === "requestee-index" ? others : [] }),
    Update: () => ({}),
    BatchGet: () => ({ Responses: { biztechProfiles: [{ profileID: "alice-p", fname: "Alice" }] } })
  });
}
const accept = (as = BOB, chatID = "c1") => call(acceptRequest, event({ as, path: { chatID } }));

test("accept books both slot rows and the chat in one transaction", async () => {
  const calls = world();
  const { status, body } = await accept();
  assert.equal(status, 200);
  assert.equal(body.chat.status, "accepted");
  assert.equal(body.chat.role, "requestee");
  const items = calls.find((c) => c.name === "TransactWrite").input.TransactItems;
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.Update.Key["profileID#slotID"] ?? i.Update.Key.id), ["c1", "alice-p#s1", "bob-p#s1"]);
  assert.match(items[1].Update.ConditionExpression, /#status = :free/);
});

test("accept declines the requestee's other pending requests in that slot", async () => {
  const calls = world({ others: [{ ...pending, id: "c2", requesterProfileID: "carol-p" }] });
  await accept();
  const update = calls.find((c) => c.name === "Update");
  assert.equal(update.input.Key.id, "c2");
  assert.equal(update.input.ExpressionAttributeValues[":status"], "declined");
});

test("only the requestee can accept", async () => {
  world();
  assert.equal((await accept(ALICE)).status, 404);
});

test("accept is 404 for a chat in another event", async () => {
  world({ chat: { ...pending, "eventID;year": "other;2027" } });
  assert.equal((await accept()).status, 404);
});

test("accept is 409 for expired and already-answered requests", async () => {
  world({ chat: { ...pending, expiresAt: Date.now() - 1 } });
  assert.equal((await accept()).body.code, "REQUEST_EXPIRED");
  world({ chat: { ...pending, status: "declined" } });
  assert.equal((await accept()).body.code, "REQUEST_NOT_PENDING");
});

test("accept maps a failed transaction to the right 409", async () => {
  const cases = [
    [["ConditionalCheckFailed", "None", "None"], "REQUEST_NOT_PENDING"],
    [["None", "ConditionalCheckFailed", "None"], "REQUESTER_BOOKED"],
    [["None", "None", "ConditionalCheckFailed"], "YOU_ARE_BOOKED"],
    [["TransactionConflict", "None", "None"], "TRY_AGAIN"]
  ];
  for (const [codes, expected] of cases) {
    world({ transact: () => { throw transactionCanceled(codes); } });
    const { status, body } = await accept();
    assert.equal(status, 409);
    assert.equal(body.code, expected);
  }
});
