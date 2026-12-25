import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/registrations/handler.js", {
  "../../lib/docClient": "export default {};",
  "../../lib/db": "export default globalThis.infrastructure.db;",
  "@sendgrid/mail": "export default { setApiKey() {} };",
  "ics": "export function createEvent() {}",
  "../../lib/snsHelper": "export const sendSNSNotification = async () => {};",
  "./EmailService/SESEmailService": "export default class {};",
});

const admin = claims("exec@ubcbiztech.com");
const request = { email: "Sam@Example.com", eventID: "blueprint", year: 2027, subCheckInId: "lunch", checkedIn: true };

function fixture({ status = "registered", registered = true, saved = ["lunch"], updateError } = {}) {
  const updates = [];
  const writes = [];
  const registration = { id: "sam@example.com", registrationStatus: status, subCheckIns: new Set(saved) };
  const handler = load({ db: {
    async getOne(id, table) {
      if (table === "biztechEvents") {
        return id === "blueprint" ? { id, year: 2027, subCheckIns: [{ id: "lunch", label: "Lunch" }] } : null;
      }
      return registered ? registration : null;
    },
    async query() { return [registration]; },
    createUpdateExpression(data) { writes.push(data); return {}; },
    async updateDBCustom(params) {
      updates.push(params);
      if (updateError) throw updateError;
      return { Attributes: saved.length ? registration : {} };
    },
  } });
  const put = (body = {}, requestContext = admin) =>
    handler.putSubCheckIn({ requestContext, body: JSON.stringify({ ...request, ...body }) });
  return { handler, put, updates, writes };
}

test("checking in adds one ID to the attendee's set", async () => {
  const { put, updates } = fixture();
  const response = await put();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { subCheckInId: "lunch", checkedIn: true, subCheckIns: ["lunch"] });
  assert.equal(updates[0].Key.id, "sam@example.com");
  assert.equal(updates[0].Key["eventID;year"], "blueprint;2027");
  assert.match(updates[0].UpdateExpression, /ADD subCheckIns :ids/);
  assert.deepEqual([...updates[0].ExpressionAttributeValues[":ids"]], ["lunch"]);
});

test("unchecking the last ID returns an empty list", async () => {
  const { put, updates } = fixture({ saved: [] });
  const response = await put({ checkedIn: false });
  assert.deepEqual(JSON.parse(response.body).subCheckIns, []);
  assert.match(updates[0].UpdateExpression, /DELETE subCheckIns :ids/);
});

test("only admins can change sub-check-ins", async () => {
  const { put, updates } = fixture();
  assert.equal((await put({}, claims("sam@example.com"))).statusCode, 403);
  assert.equal((await put({}, null)).statusCode, 401);
  assert.equal(updates.length, 0);
});

test("cancelled and waitlisted people can be unchecked but not checked in", async () => {
  for (const status of ["cancelled", "waitlist"]) {
    const { put, updates } = fixture({ status });
    assert.equal((await put()).statusCode, 409);
    assert.equal(updates.length, 0);
    assert.equal((await put({ checkedIn: false })).statusCode, 200);
  }
});

test("main check-in is not required", async () => {
  for (const status of ["registered", "acceptedComplete", "incomplete"]) {
    assert.equal((await fixture({ status }).put()).statusCode, 200);
  }
});

test("unknown events, sub-check-ins and registrations return 404 without writing", async () => {
  for (const [options, body] of [[{}, { eventID: "other" }], [{}, { subCheckInId: "removed" }], [{ registered: false }, {}]]) {
    const { put, updates } = fixture(options);
    assert.equal((await put(body)).statusCode, 404);
    assert.equal(updates.length, 0);
  }
});

test("invalid requests return 400", async () => {
  const { put } = fixture();
  for (const body of [{ email: "nope" }, { year: "2027" }, { subCheckInId: "" }, { checkedIn: "true" }]) {
    assert.equal((await put(body)).statusCode, 400);
  }
});

test("a status change during the write returns 409", async () => {
  const { put } = fixture({ updateError: { type: "ConditionalCheckFailedException" } });
  assert.equal((await put()).statusCode, 409);
});

test("only the admin route returns sub-check-ins, as an array", async () => {
  const { handler } = fixture();
  const query = { queryStringParameters: { email: "sam@example.com" } };
  assert.equal(JSON.parse((await handler.get(query)).body).data[0].subCheckIns, undefined);
  const response = await handler.getForAdmin({ ...query, requestContext: admin });
  assert.deepEqual(JSON.parse(response.body).data[0].subCheckIns, ["lunch"]);
});

test("the public registration update cannot set sub-check-ins", async () => {
  const { handler, writes } = fixture();
  const response = await handler.put({
    pathParameters: { email: "sam@example.com", fname: "Sam" },
    body: JSON.stringify({ eventID: "blueprint", year: 2027, points: 1, subCheckIns: ["lunch"] }),
  });
  assert.equal(response.statusCode, 200);
  assert.equal(writes[0].points, 1);
  assert.equal(Object.hasOwn(writes[0], "subCheckIns"), false);
});
