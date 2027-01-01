import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN, ALICE, call, CONFIG, event, fakeDynamo, FUTURE, load } from "./harness.mjs";

const { getChats, cancelChat } = await load("admin.ts");

const chat = (over) => ({
  id: "c1", "eventID;year": "blueprint;2027", requesterProfileID: "alice-p", requesteeProfileID: "bob-p",
  slotID: "s1", status: "pending", createdAt: 1, expiresAt: FUTURE, updatedAt: 1, ...over
});
const profiles = [
  { profileID: "alice-p", fname: "Alice", profileType: "ATTENDEE" },
  { profileID: "bob-p", fname: "Bob", profileType: "PARTNER" }
];
function world({ chats = [chat()], transact = () => ({}) } = {}) {
  return fakeDynamo({
    Get: (input) => input.TableName === "biztechEvents"
      ? { Item: { coffeeChat: CONFIG } }
      : { Item: chats.find((c) => c.id === input.Key.id) },
    Query: () => ({ Items: chats }),
    Update: () => ({}),
    TransactWrite: transact,
    BatchGet: () => ({ Responses: { biztechProfiles: profiles } })
  });
}

test("GET /admin/chats lists every chat with both people, newest first", async () => {
  world({ chats: [chat({ id: "old", createdAt: 1 }), chat({ id: "new", createdAt: 2, status: "accepted" })] });
  const { status, body } = await call(getChats, event({ as: ADMIN }));
  assert.equal(status, 200);
  assert.deepEqual(body.chats.map((c) => [c.id, c.status, c.requester.name, c.requestee.type]), [
    ["new", "accepted", "Alice", "partner"],
    ["old", "pending", "Alice", "partner"]
  ]);
  assert.equal(body.chats[0].location, "Table 1");
});

test("admin endpoints are 403 for non-admins", async () => {
  world();
  assert.equal((await call(getChats, event({ as: ALICE }))).status, 403);
  assert.equal((await call(cancelChat, event({ as: ALICE, path: { chatID: "c1" } }))).status, 403);
});

test("admin cancels a pending chat", async () => {
  world();
  const { status, body } = await call(cancelChat, event({ as: ADMIN, path: { chatID: "c1" } }));
  assert.equal(status, 200);
  assert.equal(body.chat.status, "cancelled");
});

test("admin cancels an accepted chat even after it started", async () => {
  const calls = world({ chats: [chat({ status: "accepted" })] });
  const { status } = await call(cancelChat, event({ as: ADMIN, path: { chatID: "c1" } }));
  assert.equal(status, 200);
  assert.equal(calls.filter((c) => c.name === "TransactWrite").length, 1);
});

test("admin cancel is 409 for a closed chat and 404 for a missing one", async () => {
  world({ chats: [chat({ status: "declined" })] });
  assert.equal((await call(cancelChat, event({ as: ADMIN, path: { chatID: "c1" } }))).status, 409);
  assert.equal((await call(cancelChat, event({ as: ADMIN, path: { chatID: "nope" } }))).status, 404);
});
