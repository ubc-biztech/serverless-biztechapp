import assert from "node:assert/strict";
import { test } from "node:test";
import { baseGet, call, event, fakeDynamo, load } from "./harness.mjs";

const { getDirectory } = await load("handler.ts");

const registrations = [
  { id: "alice@example.com", registrationStatus: "registered" },
  { id: "bob@example.com", registrationStatus: "checkedIn" },
  { id: "carol@example.com", registrationStatus: "registered" },
  { id: "gone@example.com", registrationStatus: "cancelled" }
];
const users = { "alice@example.com": "alice-p", "bob@example.com": "bob-p", "carol@example.com": "carol-p" };
const profiles = {
  "bob-p": { profileID: "bob-p", fname: "Bob", lname: "Lee", profileType: "ATTENDEE" },
  "carol-p": { profileID: "carol-p", fname: "Carol", lname: "Diaz", profileType: "PARTNER", position: "Engineer", company: "Stripe" }
};

function directoryDynamo() {
  return fakeDynamo({
    Get: baseGet(),
    Query: (input) => input.IndexName === "event-query"
      ? { Items: registrations }
      : { Items: [
        { "profileID#slotID": "bob-p#s1", status: "free" },
        { "profileID#slotID": "bob-p#s2", status: "booked" },
        { "profileID#slotID": "carol-p#s2", status: "free" }
      ] },
    BatchGet: (input) => {
      const [name, { Keys }] = Object.entries(input.RequestItems)[0];
      const items = name === "biztechUsers"
        ? Keys.filter((k) => users[k.id]).map((k) => ({ id: k.id, profileID: users[k.id] }))
        : Keys.map((k) => profiles[k.compositeID.replace("PROFILE#", "")]).filter(Boolean);
      return { Responses: { [name]: items } };
    }
  });
}

test("GET /directory lists other registrants, partners first, with free slots", async () => {
  const calls = directoryDynamo();
  const { status, body } = await call(getDirectory, event());
  assert.equal(status, 200);
  assert.deepEqual(body.people, [
    { profileID: "carol-p", name: "Carol Diaz", type: "partner", title: "Engineer, Stripe", freeSlotIDs: ["s2"] },
    { profileID: "bob-p", name: "Bob Lee", type: "attendee", freeSlotIDs: ["s1"] }
  ]);
  const userKeys = calls.find((c) => c.name === "BatchGet").input.RequestItems.biztechUsers.Keys;
  assert.equal(userKeys.some((k) => k.id === "gone@example.com"), false, "skips cancelled registrations");
});

test("GET /directory is 403 for someone not registered", async () => {
  fakeDynamo({ Get: baseGet({ registered: false }) });
  const { status } = await call(getDirectory, event());
  assert.equal(status, 403);
});
