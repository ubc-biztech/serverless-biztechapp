import assert from "node:assert/strict";
import { test } from "node:test";
import { baseGet, call, CONFIG, event, fakeDynamo, load } from "./harness.mjs";

const { getSlots } = await load("handler.ts");

test("GET /slots returns the event's slots", async () => {
  fakeDynamo({ Get: baseGet() });
  const { status, body } = await call(getSlots, event());
  assert.equal(status, 200);
  assert.deepEqual(body, CONFIG);
});

test("GET /slots is 403 when the caller is not registered", async () => {
  fakeDynamo({ Get: baseGet({ registered: false }) });
  const { status, body } = await call(getSlots, event());
  assert.equal(status, 403);
  assert.equal(body.code, "NOT_REGISTERED");
});

test("GET /slots is 404 when coffee chats are not set up", async () => {
  fakeDynamo({ Get: baseGet({ config: null }) });
  const { status, body } = await call(getSlots, event());
  assert.equal(status, 404);
  assert.equal(body.code, "NOT_SET_UP");
});

test("GET /slots is 401 without a verified email", async () => {
  const evt = event();
  evt.requestContext.authorizer.claims.email_verified = "false";
  const { status } = await call(getSlots, evt);
  assert.equal(status, 401);
});
