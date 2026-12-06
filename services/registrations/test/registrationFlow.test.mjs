import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

// Bundle the real handlers with isolated infrastructure so these regressions
// run without AWS credentials, database writes, or outgoing notifications.
const mocks = {
  "../../lib/docClient": "export default {};",
  "../../lib/db": "export default globalThis.infrastructure.db;",
  "@sendgrid/mail": "export default { setApiKey() {} };",
  "ics": "export function createEvent() {}",
  "../../lib/snsHelper": "export const sendSNSNotification = async () => {};",
  "./EmailService/SESEmailService":
    "export default class { async sendDynamicQR(...args) { globalThis.infrastructure.emails.push(args); } async sendCalendarInvite() {} }",
};
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../handler.js", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  plugins: [{
    name: "isolated-infrastructure",
    setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path }) =>
        Object.hasOwn(mocks, path) ? { path, namespace: "mock" } : undefined);
      build.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path] }));
    },
  }],
});

const admin = { email: "admin@example.com", email_verified: "true", "cognito:groups": "admin" };

function batchEvent(updates, claims = admin) {
  return {
    requestContext: { authorizer: { claims } },
    body: JSON.stringify({ eventID: "product+", eventYear: 2026, updates }),
  };
}

function fixture({ event = {}, registrations = [], members = [], profile, user = {} } = {}) {
  const reads = [];
  const writes = [];
  const emails = [];
  const queries = [];
  const transactions = [];
  const db = {
    async getOne(id, table, key) {
      reads.push({ id, table, key });
      if (id === "blueprint" && table === "biztechEvents") return { id, year: 2027, ...event };
      if (id === "hello-hacks" || id === "product+") return { id, year: 2026, ...event };
      if (table.startsWith("biztechMembers")) return members.includes(id) ? { id } : null;
      return registrations.find((registration) => registration.id === id) ?? null;
    },
    async getOneCustom(params) {
      reads.push(params);
      if (params.TableName === "biztechUsers") {
        return profile ? { profileID: "test-profile", ...user } : null;
      }
      return profile;
    },
    async query(table, index, key) {
      queries.push({ table, index, key });
      return registrations;
    },
    createUpdateExpression(data) {
      writes.push(data);
      return { updateExpression: "set registrationStatus = :status", expressionAttributeValues: {}, expressionAttributeNames: {} };
    },
    async updateDBCustom(params) {
      const write = writes.at(-1);
      write.databaseKey = params.Key;
      return { Attributes: { registrationStatus: write.registrationStatus, applicationStatus: write.applicationStatus } };
    },
    async writeMultiple(items) {
      transactions.push(items);
    },
  };
  const context = vm.createContext({ module: { exports: {} }, process: { env: {} }, console: { log() {}, error() {} }, infrastructure: { db, emails } });
  vm.runInContext(bundle.outputFiles[0].text, context);
  return { handler: context.module.exports, reads, writes, emails, queries, transactions };
}

test("Blueprint uses the signed-in identity and writes contact and registration atomically", async () => {
  const { handler, transactions, writes } = fixture({
    event: { registrationFormKey: "blueprint-2027", pricing: { members: 25 } },
    profile: { resume: { key: "private-object-key" } }
  });
  const response = await handler.postBlueprintAttendee({
    requestContext: { authorizer: { claims: { email: "attendee@example.com", email_verified: "true" } } },
    body: JSON.stringify({
      email: "other@example.com", fname: "Attendee", eventID: "blueprint", year: 2027,
      registrationStatus: "registered",
      blueprintContact: { phoneNumber: "+16045550123", allowSmsNotifications: true },
      dynamicResponses: {
        bp_resume: "https://example.invalid/untrusted-resume",
        bp_resume_consent: "Yes",
        bp_areas_of_interest: "Data Science"
      }
    })
  });
  assert.equal(response.statusCode, 201);
  assert.equal(JSON.parse(response.body).registrationStatus, "incomplete");
  assert.equal(writes[0].dynamicResponses.bp_resume, "Saved on profile");
  assert.equal(writes[0].blueprintContact.phoneNumber, "+16045550123");
  assert.equal(transactions[0][0].Update.Key.id, "attendee@example.com");
  assert.equal(transactions[0][1].Update.Key.compositeID, "PROFILE#test-profile");
  assert.equal(transactions[0][1].Update.ExpressionAttributeValues[":phone"], "+16045550123");
  assert.equal(transactions[0][2].ConditionCheck.Key.id, "attendee@example.com");
  assert.doesNotMatch(response.body, /16045550123|private-object-key/);
});

test("Blueprint reads the user consistently and omits a missing student ID", async () => {
  const request = (studentId) => {
    const { handler, reads, writes } = fixture({
      event: { registrationFormKey: "blueprint-2027" },
      profile: {},
      user: studentId === undefined ? {} : { studentId }
    });
    return handler.postBlueprintAttendee({
      requestContext: { authorizer: { claims: { email: "attendee@example.com", email_verified: "true" } } },
      body: JSON.stringify({
        email: "attendee@example.com", fname: "Attendee", eventID: "blueprint", year: 2027,
        registrationStatus: "registered",
        blueprintContact: { phoneNumber: "+16045550123", allowSmsNotifications: false }
      })
    }).then((response) => ({ response, reads, writes }));
  };

  const withoutId = await request(undefined);
  assert.equal(withoutId.response.statusCode, 201);
  assert.equal(Object.hasOwn(withoutId.writes[0], "studentId"), false);
  const userRead = withoutId.reads.find((read) => read.TableName === "biztechUsers");
  assert.equal(userRead.ConsistentRead, true);
  assert.equal(userRead.Key.id, "attendee@example.com");

  const withId = await request(12345678);
  assert.equal(withId.writes[0].studentId, 12345678);
});

test("Blueprint rejects missing authentication and invalid phone numbers before writing", async () => {
  const { handler, transactions } = fixture({
    event: { registrationFormKey: "blueprint-2027" },
    profile: {}
  });
  const body = JSON.stringify({
    email: "attendee@example.com", eventID: "blueprint", year: 2027,
    registrationStatus: "registered",
    blueprintContact: { phoneNumber: "invalid", allowSmsNotifications: true }
  });
  assert.equal((await handler.postBlueprintAttendee({ body })).statusCode, 401);
  assert.equal((await handler.post({ body })).statusCode, 403);
  assert.equal((await handler.postBlueprintAttendee({
    requestContext: { authorizer: { claims: { email: "attendee@example.com", email_verified: "true" } } },
    body
  })).statusCode, 400);
  assert.equal(transactions.length, 0);
});

test("Blueprint private event contact only appears on the admin route", async () => {
  const { handler } = fixture({
    registrations: [{
      id: "attendee@example.com",
      blueprintContact: { phoneNumber: "+16045550123", allowSmsNotifications: false }
    }]
  });
  const request = { queryStringParameters: { eventID: "blueprint", year: "2027" } };
  const publicResponse = await handler.get(request);
  assert.doesNotMatch(publicResponse.body, /16045550123|blueprintContact/);
  assert.equal((await handler.getForAdmin(request)).statusCode, 401);
  const response = await handler.getForAdmin({
    ...request,
    requestContext: { authorizer: { claims: admin } }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).data[0].dynamicResponses.bp_phone_number, "+16045550123");
  assert.equal(JSON.parse(response.body).data[0].dynamicResponses.bp_sms_notifications, "No");
});

const signedIn = (email) => ({ authorizer: { claims: { email, email_verified: "true" } } });

for (const email of ["Applicant@Example.com", "Applicant%40Example.com", "Applicant%2Bteam%40Example.com", "Applicant+team@Example.com"]) {
  test(`cancels a registration for ${email}`, async () => {
    const owner = decodeURIComponent(email).toLowerCase();
    const { handler, reads, writes, emails } = fixture({
      registrations: [{ id: owner, fname: "Mary Jane", registrationStatus: "registered" }]
    });
    const response = await handler.put({
      requestContext: signedIn(owner),
      pathParameters: { email, fname: "Ignored%20Name" },
      body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "cancelled" }),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.body).registrationStatus, "cancelled");
    assert.equal(writes[0].registrationStatus, "cancelled");
    assert.equal(writes[0].databaseKey.id, decodeURIComponent(email).toLowerCase());
    assert.equal(writes[0].databaseKey["eventID;year"], "hello-hacks;2026");
    assert.equal(emails[0][1].fname, "Mary Jane");
    assert.ok(reads.some(({ id }) => id === decodeURIComponent(email).toLowerCase()));
  });
}

for (const email of ["bad%ZZ", "not-an-email", "Applicant%2540Example.com"]) {
  test(`rejects invalid or double-encoded email ${email} without writing`, async () => {
    const { handler, writes } = fixture();
    const response = await handler.put({
      requestContext: signedIn("applicant@example.com"),
      pathParameters: { email },
      body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "cancelled" }),
    });
    assert.equal(response.statusCode, 406);
    assert.equal(writes.length, 0);
  });
}

test("registration updates require a signed-in caller", async () => {
  const { handler, writes } = fixture();
  const response = await handler.put({
    pathParameters: { email: "applicant@example.com", fname: "Applicant" },
    body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "cancelled" }),
  });
  assert.equal(response.statusCode, 401);
  assert.equal(writes.length, 0);
});

test("users can only cancel or confirm their own registration", async () => {
  const registration = { id: "applicant@example.com", fname: "Applicant", registrationStatus: "registered" };
  const put = (caller, body, email = "applicant@example.com") => {
    const f = fixture({ registrations: [registration] });
    return f.handler.put({
      requestContext: signedIn(caller),
      pathParameters: { email, fname: "Applicant" },
      body: JSON.stringify({ eventID: "hello-hacks", year: 2026, ...body }),
    }).then((response) => ({ response, writes: f.writes }));
  };

  for (const [caller, body] of [
    ["someone@example.com", { registrationStatus: "cancelled" }],
    ["applicant@example.com", { registrationStatus: "checkedIn" }],
    ["applicant@example.com", { registrationStatus: "cancelled", points: 100 }],
    ["applicant@example.com", { applicationStatus: "accepted" }],
    ["applicant@example.com", { registrationStatus: "acceptedComplete" }],
  ]) {
    const { response, writes } = await put(caller, body);
    assert.equal(response.statusCode, 403, JSON.stringify({ caller, body }));
    assert.equal(writes.length, 0);
  }

  const admin = await put("exec@ubcbiztech.com", { registrationStatus: "checkedIn" });
  assert.equal(admin.response.statusCode, 200);
  assert.equal(admin.writes[0].registrationStatus, "checkedIn");
});

test("users can confirm an acceptance that is waiting for them", async () => {
  const { handler, writes, emails } = fixture({
    registrations: [{ id: "applicant@example.com", fname: "Applicant", registrationStatus: "acceptedPending" }]
  });
  const response = await handler.put({
    requestContext: signedIn("applicant@example.com"),
    pathParameters: { email: "applicant@example.com", fname: "undefined" },
    body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "acceptedComplete" }),
  });
  assert.equal(response.statusCode, 200);
  assert.equal(writes[0].registrationStatus, "acceptedComplete");
  assert.ok(emails.every(([user]) => user.fname === "Applicant"));
});

test("members can confirm a free member-priced acceptance; others can't", async () => {
  for (const [members, expected] of [[["applicant@example.com"], 200], [[], 403]]) {
    const { handler } = fixture({
      event: { isApplicationBased: true, pricing: { members: 0, nonMembers: 10 } },
      members,
      registrations: [{ id: "applicant@example.com", fname: "Applicant", registrationStatus: "accepted" }]
    });
    const response = await handler.put({
      requestContext: signedIn("applicant@example.com"),
      pathParameters: { email: "applicant@example.com", fname: "Applicant" },
      body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "acceptedComplete" }),
    });
    assert.equal(response.statusCode, expected, JSON.stringify(members));
  }
});

test("updating a registration that doesn't exist returns 409 without writing", async () => {
  const { handler, writes } = fixture();
  const response = await handler.put({
    requestContext: signedIn("exec@ubcbiztech.com"),
    pathParameters: { email: "applicant@example.com", fname: "Applicant" },
    body: JSON.stringify({ eventID: "hello-hacks", year: 2026, registrationStatus: "checkedIn" }),
  });
  assert.equal(response.statusCode, 409);
  assert.equal(writes.length, 0);
});

test("new HelloHacks registration preserves free-text dietary restrictions", async () => {
  const { handler, writes } = fixture();
  const response = await handler.post({ body: JSON.stringify({
    email: "applicant@example.com", fname: "Applicant", eventID: "hello-hacks", year: 2026,
    registrationStatus: "incomplete", applicationStatus: "incomplete",
    basicInformation: { year: "2", diet: "Nut allergy; dairy-free" },
  }) });
  assert.equal(response.statusCode, 201);
  assert.equal(writes[0].basicInformation.diet, "Nut allergy; dairy-free");
  assert.equal(writes[0].basicInformation.year, "2");
});

test("bulk application updates report the written application status", async () => {
  const { handler, reads, writes } = fixture();
  const email = "applicant@example.com";
  const response = await handler.massUpdate(batchEvent([
    { email, fname: "Applicant", applicationStatus: "rejected" },
  ]));

  assert.equal(response.statusCode, 200);
  const { results } = JSON.parse(response.body);
  assert.equal(results.length, 1);
  assert.equal(results[0].email, email);
  assert.equal(results[0].success, true);
  assert.equal(results[0].response.statusCode, 200);
  const result = JSON.parse(results[0].response.body);
  assert.equal(result.applicationStatus, "rejected");
  assert.match(result.message, /updated application status to 'rejected'/);
  assert.equal(Object.hasOwn(result, "registrationStatus"), false);
  assert.equal(writes[0].applicationStatus, "rejected");
  assert.equal(Object.hasOwn(writes[0], "registrationStatus"), false);
  assert.equal(writes[0].databaseKey.id, email);
  assert.equal(writes[0].databaseKey["eventID;year"], "product+;2026");
  assert.ok(reads.some(({ id, key }) => id === "product+" && key.year === 2026));
});

test("bulk registration status updates require a verified admin", async () => {
  const { handler, writes } = fixture();
  const updates = [{ email: "applicant@example.com", registrationStatus: "checkedIn" }];
  const anonymous = await handler.massUpdate(batchEvent(updates, null));
  const member = await handler.massUpdate(batchEvent(updates, {
    email: "member@example.com",
    email_verified: "true",
  }));
  assert.equal(anonymous.statusCode, 401);
  assert.equal(member.statusCode, 403);
  assert.equal(writes.length, 0);
});

test("bulk registration status updates reject invalid rows and save valid rows", async () => {
  const { handler, writes } = fixture();
  const response = await handler.massUpdate(batchEvent([
    { email: "rejected@example.com", registrationStatus: "rejected" },
    { email: "ambiguous@example.com", registrationStatus: "checkedIn", applicationStatus: "accepted" },
    { email: "applicant@example.com", registrationStatus: "checkedIn" },
  ]));

  assert.equal(response.statusCode, 200);
  const { results } = JSON.parse(response.body);
  assert.deepEqual(results.map(({ success, registrationStatus }) => [success, registrationStatus]), [
    [false, undefined], [false, undefined], [true, "checkedIn"],
  ]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].databaseKey["eventID;year"], "product+;2026");
  assert.equal(writes[0].registrationStatus, "checkedIn");
  assert.equal(Object.hasOwn(writes[0], "applicationStatus"), false);
});

test("bulk acceptance uses the same member pricing transition as a single update", async () => {
  const { handler, writes } = fixture({
    event: { pricing: { members: 50, nonMembers: 0 } },
    members: ["paid@example.com"],
  });
  const response = await handler.massUpdate(batchEvent([
    { email: "free@example.com", registrationStatus: "accepted" },
    { email: "paid@example.com", registrationStatus: "accepted" },
  ]));

  assert.equal(response.statusCode, 200);
  const { results } = JSON.parse(response.body);
  assert.deepEqual(results.map(({ registrationStatus }) => registrationStatus), ["acceptedPending", "accepted"]);
  assert.equal(writes.find((write) => write.databaseKey.id === "free@example.com").registrationStatus, "acceptedPending");
  assert.equal(writes.find((write) => write.databaseKey.id === "paid@example.com").registrationStatus, "accepted");
});

test("bulk registration accounts for each write when assigning the final slot", async () => {
  const { handler, writes, queries } = fixture({
    event: { capac: 2 },
    registrations: [{ id: "existing@example.com", registrationStatus: "registered" }],
  });
  const response = await handler.massUpdate(batchEvent([
    { email: "first@example.com", registrationStatus: "registered" },
    { email: "second@example.com", registrationStatus: "registered" },
    { email: "existing@example.com", registrationStatus: "registered" },
  ]));

  assert.equal(response.statusCode, 200);
  assert.equal(queries.length, 1);
  const expected = ["registered", "waitlist", "registered"];
  const { results } = JSON.parse(response.body);
  assert.deepEqual(results.map(({ registrationStatus }) => registrationStatus), expected);
  const writtenStatuses = new Map(writes.map(({ databaseKey, registrationStatus }) =>
    [databaseKey.id, registrationStatus]
  ));
  assert.deepEqual(results.map(({ email }) => writtenStatuses.get(email)), expected);
});
