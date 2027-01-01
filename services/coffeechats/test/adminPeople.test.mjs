import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN, ALICE, call, conditionalFailure, CONFIG, event, fakeDynamo, FUTURE, load } from "./harness.mjs";

const { updatePersonAvailability, withdrawPerson } = await load("admin.ts");

const row = (slotID, status) => ({ "profileID#slotID": `carol-p#${slotID}`, status });
const chat = (over) => ({
  id: "c1", "eventID;year": "blueprint;2027", requesterProfileID: "alice-p", requesteeProfileID: "carol-p",
  slotID: "s1", status: "pending", createdAt: 1, expiresAt: FUTURE, updatedAt: 1, ...over
});

function world({ rows = [], received = [], sent = [], put = () => ({}), exists = true } = {}) {
  return fakeDynamo({
    Get: () => ({ Item: { coffeeChat: CONFIG } }),
    BatchGet: () => ({ Responses: { biztechProfiles: exists ? [{ profileID: "carol-p", fname: "Carol" }] : [] } }),
    Query: (input) => {
      if (!input.IndexName) return { Items: rows };
      const slotFilter = input.ExpressionAttributeValues[":slot"];
      const items = input.IndexName === "requestee-index" ? received : sent;
      return { Items: slotFilter ? items.filter((c) => c.slotID === slotFilter && c.status === "pending") : items };
    },
    Put: put,
    Delete: () => ({}),
    Update: () => ({}),
    TransactWrite: () => ({})
  });
}
const setAvailability = (slots, as = ADMIN) =>
  call(updatePersonAvailability, event({ as, path: { profileID: "carol-p" }, body: { slots } }));
const withdraw = (as = ADMIN) => call(withdrawPerson, event({ as, path: { profileID: "carol-p" } }));

test("admin sets free, blocked and none, closing pending chats in blocked slots", async () => {
  const calls = world({ received: [chat()] });
  const { status } = await setAvailability([{ slotID: "s1", status: "blocked" }, { slotID: "s2", status: "free" }]);
  assert.equal(status, 200);
  assert.deepEqual(calls.filter((c) => c.name === "Put").map((c) => [c.input.Item["profileID#slotID"], c.input.Item.status]), [["carol-p#s1", "blocked"], ["carol-p#s2", "free"]]);
  const closed = calls.find((c) => c.name === "Update");
  assert.equal(closed.input.Key.id, "c1");
  assert.equal(closed.input.ExpressionAttributeValues[":status"], "declined");
});

test("admin availability is 409 for a booked slot", async () => {
  world({ rows: [row("s1", "booked")] });
  assert.equal((await setAvailability([{ slotID: "s1", status: "none" }])).body.code, "SLOT_BOOKED");
  world({ put: () => { throw conditionalFailure(); } });
  assert.equal((await setAvailability([{ slotID: "s1", status: "blocked" }])).status, 409);
});

test("admin availability is 406 for bad input, 404 for unknown people, 403 for non-admins", async () => {
  world();
  assert.equal((await setAvailability([{ slotID: "s9", status: "free" }])).status, 406);
  assert.equal((await setAvailability([{ slotID: "s1", status: "booked" }])).status, 406);
  assert.equal((await setAvailability([], ALICE)).status, 403);
  world({ exists: false });
  assert.equal((await setAvailability([])).status, 404);
});

test("withdraw cancels open chats and blocks every slot", async () => {
  const calls = world({
    received: [chat(), chat({ id: "c2", status: "declined" })],
    sent: [chat({ id: "c3", requesterProfileID: "carol-p", requesteeProfileID: "bob-p", status: "accepted", slotID: "s2" })]
  });
  const { status, body } = await withdraw();
  assert.equal(status, 200);
  assert.deepEqual(body.cancelledChatIDs.sort(), ["c1", "c3"]);
  assert.equal(calls.filter((c) => c.name === "TransactWrite").length, 1, "accepted chat frees both rows");
  assert.deepEqual(calls.filter((c) => c.name === "Put").map((c) => c.input.Item.status), ["blocked", "blocked"]);
});
