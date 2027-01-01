import assert from "node:assert/strict";
import { test } from "node:test";
import { baseGet, call, conditionalFailure, event, fakeDynamo, load } from "./harness.mjs";

const { getMyAvailability, updateMyAvailability } = await load("handler.ts");
const row = (slotID, status, chatID) => ({ "eventID;year": "blueprint;2027", "profileID#slotID": `alice-p#${slotID}`, status, chatID });

test("GET /me/availability marks each slot with the caller's status", async () => {
  fakeDynamo({ Get: baseGet(), Query: () => ({ Items: [row("s1", "booked", "chat-1")] }) });
  const { status, body } = await call(getMyAvailability, event());
  assert.equal(status, 200);
  assert.deepEqual(body.slots.map((s) => [s.slotID, s.status, s.chatID]), [["s1", "booked", "chat-1"], ["s2", "none", undefined]]);
});

test("PUT /me/availability adds free rows for new slots", async () => {
  let rows = [];
  const calls = fakeDynamo({
    Get: baseGet(),
    Query: () => ({ Items: rows }),
    Put: (input) => { rows = [...rows, input.Item]; return {}; }
  });
  const { status, body } = await call(updateMyAvailability, event({ body: { freeSlotIDs: ["s1", "s2"] } }));
  assert.equal(status, 200);
  assert.equal(calls.filter((c) => c.name === "Put").length, 2);
  assert.deepEqual(body.slots.map((s) => s.status), ["free", "free"]);
});

test("PUT /me/availability deletes unlisted free rows and closes pending chats there", async () => {
  let rows = [row("s1", "free"), row("s2", "free")];
  const calls = fakeDynamo({
    Get: baseGet(),
    Query: (input) => {
      if (input.IndexName === "requestee-index") return { Items: [{ id: "in-1", status: "pending" }] };
      if (input.IndexName === "requester-index") return { Items: [{ id: "out-1", status: "pending" }] };
      return { Items: rows };
    },
    Delete: (input) => { rows = rows.filter((r) => r["profileID#slotID"] !== input.Key["profileID#slotID"]); return {}; },
    Update: () => ({})
  });
  const { status, body } = await call(updateMyAvailability, event({ body: { freeSlotIDs: ["s1"] } }));
  assert.equal(status, 200);
  assert.deepEqual(body.slots.map((s) => s.status), ["free", "none"]);
  const updates = calls.filter((c) => c.name === "Update").map((c) => [c.input.Key.id, c.input.ExpressionAttributeValues[":status"]]);
  assert.deepEqual(updates, [["in-1", "declined"], ["out-1", "cancelled"]]);
});

test("PUT /me/availability is 409 when dropping a booked slot", async () => {
  fakeDynamo({ Get: baseGet(), Query: () => ({ Items: [row("s1", "booked", "chat-1")] }) });
  const { status, body } = await call(updateMyAvailability, event({ body: { freeSlotIDs: [] } }));
  assert.equal(status, 409);
  assert.equal(body.code, "SLOT_BOOKED");
});

test("PUT /me/availability is 409 for a slot an organizer blocked", async () => {
  fakeDynamo({ Get: baseGet(), Query: () => ({ Items: [row("s1", "blocked")] }) });
  const { status, body } = await call(updateMyAvailability, event({ body: { freeSlotIDs: ["s1"] } }));
  assert.equal(status, 409);
  assert.equal(body.code, "SLOT_BLOCKED");
});

test("PUT /me/availability is 409 when the row is booked mid-request", async () => {
  fakeDynamo({ Get: baseGet(), Query: () => ({ Items: [row("s1", "free")] }), Delete: () => { throw conditionalFailure(); } });
  const { status } = await call(updateMyAvailability, event({ body: { freeSlotIDs: [] } }));
  assert.equal(status, 409);
});

test("PUT /me/availability is 406 for an unknown slot", async () => {
  fakeDynamo({ Get: baseGet(), Query: () => ({ Items: [] }) });
  const { status, body } = await call(updateMyAvailability, event({ body: { freeSlotIDs: ["nope"] } }));
  assert.equal(status, 406);
  assert.equal(body.code, "UNKNOWN_SLOT");
});
