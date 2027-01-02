import assert from "node:assert/strict";
import { test } from "node:test";
import { ALICE, baseGet, BOB, call, CONFIG, event, fakeDynamo, FUTURE, load } from "./harness.mjs";

const { createRequest, getRequests } = await load("requests.ts");

const freeRows = (ids) => ids.map((id) => ({ "profileID#slotID": `${id}#s1`, status: "free" }));
const chat = (over) => ({
  id: "c1", "eventID;year": "blueprint;2027", requesterProfileID: "alice-p", requesteeProfileID: "bob-p",
  slotID: "s1", status: "pending", createdAt: 1, expiresAt: FUTURE, updatedAt: 1, ...over
});
const bobProfile = { profileID: "bob-p", fname: "Bob", lname: "Lee", profileType: "ATTENDEE" };

// Default world: both free in s1, Bob registered, no existing chats.
function world({ free = ["alice-p", "bob-p"], sent = [], received = [], config, bobUser = true } = {}) {
  return fakeDynamo({
    Get: baseGet({ config }),
    Query: (input) => {
      if (input.IndexName === "profileID-index") return { Items: bobUser ? [{ id: BOB.email, profileID: "bob-p" }] : [] };
      if (input.IndexName === "requester-index") return { Items: sent };
      if (input.IndexName === "requestee-index") return { Items: received };
      throw new Error("unexpected query");
    },
    BatchGet: (input) => {
      const [name] = Object.keys(input.RequestItems);
      return { Responses: { [name]: name === "bizCoffeeChatSlots" ? freeRows(free) : [bobProfile] } };
    },
    Put: () => ({})
  });
}
const post = (body) => call(createRequest, event({ body: { requesteeProfileID: "bob-p", slotID: "s1", ...body } }));

test("POST /requests creates a pending chat that expires by slot start", async () => {
  const calls = world();
  const { status, body } = await post({ note: "Would love to hear about your internship" });
  assert.equal(status, 201);
  assert.equal(body.chat.status, "pending");
  assert.equal(body.chat.role, "requester");
  assert.equal(body.chat.otherPerson.name, "Bob Lee");
  assert.equal(body.chat.location, "Table 1");
  const item = calls.find((c) => c.name === "Put").input.Item;
  assert.equal(item.requesteeProfileID, "bob-p");
  assert.ok(item.expiresAt <= CONFIG.slots[0].startTime);
});

test("POST /requests is 409 when requests are closed", async () => {
  world({ config: { ...CONFIG, requestsOpen: false } });
  assert.equal((await post()).body.code, "REQUESTS_CLOSED");
});

test("POST /requests is 406 for yourself, unknown slots, and long notes", async () => {
  world();
  assert.equal((await post({ requesteeProfileID: "alice-p" })).body.code, "SELF_REQUEST");
  assert.equal((await post({ slotID: "nope" })).body.code, "UNKNOWN_SLOT");
  assert.equal((await post({ note: "word ".repeat(21) })).body.code, "NOTE_TOO_LONG");
});

test("POST /requests is 404 when the requestee isn't registered", async () => {
  world({ bobUser: false });
  const { status, body } = await post();
  assert.equal(status, 404);
  assert.equal(body.code, "PERSON_NOT_FOUND");
});

test("POST /requests is 409 unless both people are free", async () => {
  world({ free: ["bob-p"] });
  assert.equal((await post()).body.code, "YOU_ARE_NOT_FREE");
  world({ free: ["alice-p"] });
  assert.equal((await post()).body.code, "NOT_AVAILABLE");
});

test("POST /requests is 409 for a second pending request in the same slot", async () => {
  world({ sent: [chat({ requesteeProfileID: "carol-p" })] });
  assert.equal((await post()).body.code, "DUPLICATE_SLOT");
});

test("POST /requests is 409 when the pair already has an open chat", async () => {
  world({ sent: [chat({ slotID: "s2", status: "accepted" })] });
  assert.equal((await post()).body.code, "DUPLICATE_PAIR");
});

test("POST /requests ignores expired requests for duplicate checks", async () => {
  world({ sent: [chat({ expiresAt: Date.now() - 1 })] });
  assert.equal((await post()).status, 201);
});

test("POST /requests is 409 when the requestee has 5 pending requests", async () => {
  const received = Array.from({ length: 5 }, (_, i) => chat({ id: `c${i}`, requesterProfileID: `p${i}` }));
  world({ received });
  assert.equal((await post()).body.code, "INBOUND_CAP_REACHED");
});

test("GET /requests returns sent and received chats from the caller's side", async () => {
  world({
    sent: [chat({ id: "sent", createdAt: 1 })],
    received: [chat({ id: "got", requesterProfileID: "bob-p", requesteeProfileID: "alice-p", createdAt: 2, expiresAt: 0 })]
  });
  const { status, body } = await call(getRequests, event({ as: ALICE }));
  assert.equal(status, 200);
  assert.deepEqual(body.requests.map((r) => [r.id, r.role, r.status]), [["got", "requestee", "expired"], ["sent", "requester", "pending"]]);
  assert.equal(body.requests[0].otherPerson.profileID, "bob-p");
});
