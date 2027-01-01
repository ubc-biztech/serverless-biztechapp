import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN, ALICE, call, conditionalFailure, CONFIG, event, fakeDynamo, load } from "./harness.mjs";

const { updateConfig } = await load("admin.ts");
const put = (body, as = ADMIN) => event({ as, body });

test("PUT /admin/config saves and returns the config", async () => {
  const calls = fakeDynamo({ Query: () => ({ Items: [] }), Update: () => ({}) });
  const { status, body } = await call(updateConfig, put(CONFIG));
  assert.equal(status, 200);
  assert.deepEqual(body, CONFIG);
  const update = calls.find((c) => c.name === "Update").input;
  assert.deepEqual(update.Key, { id: "blueprint", year: 2027 });
  assert.deepEqual(update.ExpressionAttributeValues[":config"], CONFIG);
});

test("PUT /admin/config is 403 for non-admins", async () => {
  const { status } = await call(updateConfig, put(CONFIG, ALICE));
  assert.equal(status, 403);
});

test("PUT /admin/config is 406 for a bad slot", async () => {
  fakeDynamo({});
  const bad = { requestsOpen: true, slots: [{ ...CONFIG.slots[0], endTime: 0 }] };
  const { status, body } = await call(updateConfig, put(bad));
  assert.equal(status, 406);
  assert.equal(body.code, "INVALID_SLOT");
});

test("PUT /admin/config is 406 for duplicate slotIDs", async () => {
  fakeDynamo({});
  const dup = { requestsOpen: true, slots: [CONFIG.slots[0], CONFIG.slots[0]] };
  const { status } = await call(updateConfig, put(dup));
  assert.equal(status, 406);
});

test("PUT /admin/config is 409 when removing a slot with a booked chat", async () => {
  fakeDynamo({
    Query: () => ({ Items: [{ "profileID#slotID": "alice-p#s2", status: "booked" }] })
  });
  const onlyS1 = { requestsOpen: true, slots: [CONFIG.slots[0]] };
  const { status, body } = await call(updateConfig, put(onlyS1));
  assert.equal(status, 409);
  assert.equal(body.code, "SLOT_IN_USE");
});

test("PUT /admin/config is 404 when the event doesn't exist", async () => {
  fakeDynamo({ Query: () => ({ Items: [] }), Update: () => { throw conditionalFailure(); } });
  const { status } = await call(updateConfig, put(CONFIG));
  assert.equal(status, 404);
});
