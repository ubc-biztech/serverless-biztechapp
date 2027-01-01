import assert from "node:assert/strict";
import { test } from "node:test";
import { ALICE, baseGet, BOB, call, conditionalFailure, CONFIG, event, fakeDynamo, FUTURE, load, transactionCanceled } from "./harness.mjs";

const { declineRequest, cancelRequest } = await load("requests.ts");

const base = {
  id: "c1", "eventID;year": "blueprint;2027", requesterProfileID: "alice-p", requesteeProfileID: "bob-p",
  slotID: "s1", status: "pending", createdAt: 1, expiresAt: FUTURE, updatedAt: 1
};
function world({ chat = base, update = () => ({}), transact = () => ({}), config } = {}) {
  return fakeDynamo({
    Get: baseGet({ config, extra: (input) => ({ Item: input.Key.id === chat.id ? chat : undefined }) }),
    Update: update,
    TransactWrite: transact,
    BatchGet: () => ({ Responses: { biztechProfiles: [] } })
  });
}
const decline = (as = BOB) => call(declineRequest, event({ as, path: { chatID: "c1" } }));
const cancel = (as = ALICE) => call(cancelRequest, event({ as, path: { chatID: "c1" } }));

test("decline marks a pending request declined", async () => {
  const calls = world();
  const { status, body } = await decline();
  assert.equal(status, 200);
  assert.equal(body.chat.status, "declined");
  assert.equal(calls.find((c) => c.name === "Update").input.ExpressionAttributeValues[":to"], "declined");
});

test("only the requestee can decline", async () => {
  world();
  assert.equal((await decline(ALICE)).status, 404);
});

test("decline is 409 for an expired request or a lost race", async () => {
  world({ chat: { ...base, expiresAt: Date.now() - 1 } });
  assert.equal((await decline()).status, 409);
  world({ update: () => { throw conditionalFailure(); } });
  assert.equal((await decline()).body.code, "REQUEST_NOT_PENDING");
});

test("the requester cancels a pending request", async () => {
  world();
  const { status, body } = await cancel();
  assert.equal(status, 200);
  assert.equal(body.chat.status, "cancelled");
});

test("the requestee is told to decline instead of cancelling a pending request", async () => {
  world();
  assert.equal((await cancel(BOB)).body.code, "USE_DECLINE");
});

test("either person cancels an accepted chat, freeing both slot rows", async () => {
  const calls = world({ chat: { ...base, status: "accepted" } });
  const { status } = await cancel(BOB);
  assert.equal(status, 200);
  const items = calls.find((c) => c.name === "TransactWrite").input.TransactItems;
  assert.deepEqual(items.slice(1).map((i) => [i.Update.Key["profileID#slotID"], i.Update.ConditionExpression]), [["alice-p#s1", "chatID = :chatID"], ["bob-p#s1", "chatID = :chatID"]]);
});

test("an accepted chat can't be cancelled after it starts", async () => {
  const started = { ...CONFIG, slots: [{ ...CONFIG.slots[0], startTime: Date.now() - 1 }] };
  world({ chat: { ...base, status: "accepted" }, config: started });
  assert.equal((await cancel()).body.code, "CHAT_STARTED");
});

test("cancel is 409 when the accepted chat changed mid-request", async () => {
  world({ chat: { ...base, status: "accepted" }, transact: () => { throw transactionCanceled(["ConditionalCheckFailed", "None", "None"]); } });
  assert.equal((await cancel()).status, 409);
});

test("strangers get 404", async () => {
  world({ chat: { ...base, requesterProfileID: "carol-p" } });
  assert.equal((await cancel(ALICE)).status, 404);
});
