import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, condition, conflict, isolateHandler } from "../../../test/helpers.mjs";

const mocks = { "../../lib/docClient.js": "export default globalThis.infrastructure.client;" };
const load = await isolateHandler("services/registrations/handlerTours.ts", mocks);
const loadRegistrations = await isolateHandler("services/registrations/handler.js", {
  ...mocks,
  "../../lib/snsHelper": "export const sendSNSNotification = async () => {};",
  "./EmailService/SESEmailService": "export default class {};",
});

const sam = "sam@example.com", alex = "alex@example.com", exec = "exec@ubcbiztech.com";
const at = time => `2099-01-29T${time}:00-08:00`;

function fixture({ tours = {}, registrations = [], attendee = {} } = {}) {
  const rows = new Map();
  const address = (table, key) => JSON.stringify([table, key.id, key["eventID;year"] ?? key.year]);
  const save = (table, row) => rows.set(address(table, row), row);

  for (const [name, tour] of Object.entries(tours)) {
    save("biztechEvents", { id: `blueprint-tour-${name}`, year: 2027, ename: name, tour: { status: "open" }, capac: 10, updatedAt: 1, ...tour });
  }
  for (const id of [sam, alex]) {
    save("biztechRegistrations", { id, "eventID;year": "blueprint;2027", registrationStatus: "registered", fname: "Sam", ...attendee });
  }
  for (const [name, registrationStatus, id = sam] of registrations) {
    save("biztechRegistrations", { id, "eventID;year": `blueprint-tour-${name};2027`, registrationStatus });
  }

  const holds = ({ Update }, row) => !Update.ConditionExpression || condition(Update).split(" AND ").every(part => {
    const missing = part.match(/^attribute_not_exists\((.+)\)$/);
    if (missing) return row?.[missing[1]] === undefined;
    const [name, value] = part.split(" = ");
    return row?.[name] === JSON.parse(value);
  });

  const client = { async send({ constructor: { name }, input }) {
    await new Promise(setImmediate);
    if (name === "GetCommand") return { Item: structuredClone(rows.get(address(input.TableName, input.Key))) };
    const all = [...rows.values()].map(row => structuredClone(row));
    if (name === "QueryCommand") {
      const { ":id": id, ":prefix": prefix } = input.ExpressionAttributeValues;
      return { Items: all.filter(row => row.id === id && row["eventID;year"]?.startsWith(prefix)) };
    }
    if (name === "ScanCommand") return { Items: all.filter(row => row.id.startsWith("blueprint-tour-")) };
    assert.equal(name, "TransactWriteCommand");
    const items = input.TransactItems;
    const failed = items.findIndex(item => !holds(item, rows.get(address(item.Update.TableName, item.Update.Key))));
    if (failed !== -1) throw conflict(items, failed);
    for (const { Update } of items) {
      const row = { ...rows.get(address(Update.TableName, Update.Key)), ...Update.Key };
      for (const assignment of Update.UpdateExpression.replace("SET ", "").split(", ")) {
        const [key, value] = assignment.split(" = ");
        row[Update.ExpressionAttributeNames[key]] = Update.ExpressionAttributeValues[value];
      }
      save(Update.TableName, row);
    }
    return {};
  } };

  const handler = load({ client });
  const call = async (method, caller, body) => {
    const response = await handler[method]({ requestContext: claims(caller), body: JSON.stringify(body) });
    return { status: response.statusCode, ...JSON.parse(response.body) };
  };
  const change = (method, caller, name, registrationStatus, extra) =>
    call(method, caller, { eventID: `blueprint-tour-${name}`, registrationStatus, ...extra });
  return {
    client, handler, call,
    join: name => change("put", sam, name, "waitlist"),
    cancel: name => change("put", sam, name, "cancelled"),
    admin: (name, status, extra) => change("putForAdmin", exec, name, status, { email: sam, ...extra }),
    status: (name, id = sam) => rows.get(address("biztechRegistrations", { id, "eventID;year": `blueprint-tour-${name};2027` }))?.registrationStatus,
    accepted: name => rows.get(address("biztechEvents", { id: `blueprint-tour-${name}`, year: 2027 })).acceptedCount,
  };
}

const codes = results => results.map(({ status, code }) => code ?? status).sort();

test("an attendee can join, be accepted, cancel and join again", async () => {
  const f = fixture({ tours: { ibm: {} } });
  assert.equal((await f.join("ibm")).status, 200);
  assert.equal((await f.admin("ibm", "registered")).status, 200);
  assert.equal(f.accepted("ibm"), 1);
  assert.equal((await f.cancel("ibm")).status, 200);
  assert.equal((await f.cancel("ibm")).status, 200);
  assert.equal(f.accepted("ibm"), 0);
  assert.equal((await f.join("ibm")).status, 200);
  assert.equal(f.status("ibm"), "waitlist");
});

test("two accepts for the last spot fill it once", async () => {
  const f = fixture({ tours: { ibm: { tour: { status: "open", approvalLimit: 1 } } }, registrations: [["ibm", "waitlist"], ["ibm", "waitlist", alex]] });
  const results = await Promise.all([f.admin("ibm", "registered"), f.admin("ibm", "registered", { email: alex })]);
  assert.deepEqual(codes(results), [200, "TOUR_FULL"]);
  assert.equal(f.accepted("ibm"), 1);
});

test("two accepts for overlapping tours only accept one", async () => {
  const time = { startDate: at("10:00"), endDate: at("11:00") };
  const f = fixture({ tours: { ibm: time, sap: time }, registrations: [["ibm", "waitlist"], ["sap", "waitlist"]] });
  const results = await Promise.all([f.admin("ibm", "registered"), f.admin("sap", "registered")]);
  assert.deepEqual(codes(results), [200, "TOUR_OVERLAP"]);
});

test("two signups at once cannot pass the limit", async () => {
  const f = fixture({ tours: { a: {}, b: {}, c: {}, d: {} }, registrations: [["a", "registered"], ["b", "waitlist"]] });
  const results = await Promise.all([f.join("c"), f.join("d")]);
  assert.deepEqual(codes(results), [200, "TOUR_LIMIT"]);
});

test("cancelled tours do not count towards the limit", async () => {
  const f = fixture({
    tours: { a: { tour: { status: "cancelled" } }, b: {}, c: {}, d: {} },
    registrations: [["a", "registered"], ["b", "waitlist"], ["c", "waitlist"]],
  });
  assert.equal((await f.join("d")).status, 200);
});

test("tight travel is a warning that execs can skip", async () => {
  const f = fixture({
    tours: { ibm: { startDate: at("10:00"), endDate: at("11:00") }, sap: { startDate: at("11:15"), endDate: at("12:00") } },
    registrations: [["ibm", "registered"], ["sap", "waitlist"]],
  });
  assert.equal((await f.admin("sap", "registered")).code, "TRAVEL_WARNING");
  assert.equal((await f.admin("sap", "registered", { ignoreTravelWarning: "false" })).code, "TRAVEL_WARNING");
  assert.equal((await f.admin("sap", "registered", { ignoreTravelWarning: true })).status, 200);
});

test("tours without valid dates cannot skip the overlap check", async () => {
  const f = fixture({
    tours: { ibm: { startDate: at("10:00"), endDate: at("11:00") }, sap: { startDate: at("10:00"), endDate: "TBD" } },
    registrations: [["ibm", "registered"], ["sap", "waitlist"]],
  });
  assert.equal((await f.admin("sap", "registered")).code, "INVALID_DATES");
});

test("attendees cannot join closed or started tours, or cancel after the start", async () => {
  const f = fixture({
    tours: { closed: { tour: { status: "closed" } }, started: { startDate: "2020-01-01T10:00:00Z" }, joined: { startDate: "2020-01-01T10:00:00Z" } },
    registrations: [["joined", "registered"]],
  });
  for (const result of [await f.join("closed"), await f.join("started"), await f.cancel("joined")]) {
    assert.equal(result.code, "TOUR_NOT_OPEN");
  }
});

test("only accepted people can be checked in", async () => {
  const f = fixture({ tours: { ibm: {} }, registrations: [["ibm", "waitlist"]] });
  assert.equal((await f.admin("ibm", "checkedIn")).code, "INVALID_STATUS");
  await f.admin("ibm", "registered");
  assert.equal((await f.admin("ibm", "checkedIn")).status, 200);
});

test("nobody can be accepted or checked in to a cancelled tour", async () => {
  const f = fixture({
    tours: { ibm: { tour: { status: "cancelled" } } },
    registrations: [["ibm", "waitlist"], ["ibm", "registered", alex]],
  });
  assert.equal((await f.admin("ibm", "registered")).code, "TOUR_NOT_OPEN");
  assert.equal((await f.admin("ibm", "checkedIn", { email: alex })).code, "TOUR_NOT_OPEN");
  assert.equal((await f.admin("ibm", "cancelled", { email: alex })).status, 200);
});

test("malformed JSON returns a 400", async () => {
  const f = fixture();
  assert.equal((await f.handler.put({ requestContext: claims(sam), body: "{" })).statusCode, 400);
});

test("only confirmed BluePrint attendees can join", async () => {
  for (const attendee of [{ registrationStatus: "incomplete" }, { applicationStatus: "reviewing" }, { isPartner: true }]) {
    assert.equal((await fixture({ tours: { ibm: {} }, attendee }).join("ibm")).status, 403);
  }
});

test("attendees cannot accept themselves or use the exec route", async () => {
  const f = fixture({ tours: { ibm: {} }, registrations: [["ibm", "waitlist"]] });
  const body = { eventID: "blueprint-tour-ibm", registrationStatus: "registered", email: sam };
  assert.equal((await f.call("put", sam, body)).status, 406);
  assert.equal((await f.call("putForAdmin", sam, body)).status, 403);
  assert.equal(f.status("ibm"), "waitlist");
});

test("the tour list includes spots left and the caller's status", async () => {
  const f = fixture({ tours: { ibm: { tour: { status: "open", approvalLimit: 12 }, acceptedCount: 5 }, sap: {} }, registrations: [["ibm", "waitlist"]] });
  const [ibm, sap] = JSON.parse((await f.handler.get({ requestContext: claims(sam) })).body);
  assert.deepEqual([ibm.spotsLeft, ibm.registrationStatus], [7, "waitlist"]);
  assert.deepEqual([sap.spotsLeft, sap.registrationStatus], [10, null]);
});

test("the general registration routes cannot change tours", async () => {
  const f = fixture({ tours: { ibm: {} }, registrations: [["ibm", "waitlist"]] });
  const handler = loadRegistrations({ client: f.client });
  const event = {
    requestContext: claims(exec),
    pathParameters: { email: sam, fname: "Sam" },
    body: JSON.stringify({ email: alex, ids: [sam], eventID: "blueprint-tour-ibm", year: 2027, registrationStatus: "registered" }),
  };
  for (const route of ["post", "put", "del", "delMany"]) {
    assert.equal((await handler[route](event)).statusCode, 400);
  }
  assert.equal(f.status("ibm"), "waitlist");
});
