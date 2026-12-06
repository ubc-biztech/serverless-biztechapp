import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, conflict, isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/profiles/handler.js", {
  "../../lib/db.js": "export default globalThis.infrastructure.db;",
  "./resume.js": `
    export const issueResumeUpload = async () => {};
    export const finalizeResumeUpload = (...args) => infrastructure.finalizeResumeUpload(...args);
    export const signResumeDownload = async () => "";
    export class ResumeError extends Error {}
  `
});

const email = "attendee@example.com";
const body = {
  fname: " Test ", lname: "Attendee", pronouns: "They/Them",
  major: "Computer Science", year: "year3"
};
const request = (data = body) => ({
  requestContext: claims(email),
  body: JSON.stringify(data)
});

// account: the users row; profiles: profile rows by profileID.
function setup({ account = { id: email }, profiles = {}, onWrite } = {}) {
  const transactions = [];
  const updates = [];
  const finalized = [];
  const handler = load({
    db: {
      async getOne(id, table) {
        assert.equal(id, email);
        assert.equal(table, "biztechUsers");
        return account;
      },
      async getOneCustom(params) {
        if (params.TableName === "biztechUsers") {
          assert.equal(params.ConsistentRead, true);
          return account;
        }
        return profiles[params.Key.compositeID.replace("PROFILE#", "")] ?? null;
      },
      async writeMultiple(items) {
        transactions.push(items);
        await onWrite?.(items);
      },
      async updateDB(id, data) {
        updates.push(data);
      },
      async updateDBCustom(params) {
        updates.push(params);
      }
    },
    async finalizeResumeUpload(owner, upload) {
      finalized.push([owner, upload.id]);
      return { key: "resumes/key.pdf", fileName: "Resume.pdf" };
    }
  });
  return { handler, transactions, updates, finalized };
}

test("creates a profile, links it, and saves the name without onboarding the user", async () => {
  const { handler, transactions, updates, finalized } = setup();
  const response = await handler.createBasicProfile(request({
    ...body, resumeUpload: { id: "upload-id", fileName: "Resume.pdf" }
  }));

  assert.equal(response.statusCode, 201);
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0][0], email);
  assert.equal(finalized[0][1], "upload-id");
  assert.equal(updates.length, 0);
  assert.equal(transactions.length, 1);

  const [{ Put: put }, { Update: link }] = transactions[0];
  assert.equal(put.Item.fname, "Test");
  assert.equal(put.Item.year, "3rd Year");
  assert.equal(put.Item.profileType, "ATTENDEE");
  assert.equal(put.Item.resume.key, "resumes/key.pdf");
  assert.equal(link.Key.id, email);
  assert.match(link.UpdateExpression, /profileID = :profileID/);
  assert.equal(link.ExpressionAttributeNames["#fname"], "fname");
  assert.equal(link.ExpressionAttributeValues[":user_fname"], "Test");
  assert.equal(link.ExpressionAttributeValues[":user_lname"], "Attendee");
  assert.doesNotMatch(JSON.stringify(transactions), /onboardingYear/);
  assert.doesNotMatch(response.body, /resumes\/key\.pdf/);
});

test("returns the existing profile unchanged when one already exists", async () => {
  const { handler, transactions, updates, finalized } = setup({
    account: { id: email, profileID: "existing" },
    profiles: { existing: { profileID: "existing", fname: "Saved" } }
  });
  const response = await handler.createBasicProfile(request({
    ...body, resumeUpload: { id: "upload-id", fileName: "Resume.pdf" }
  }));

  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).profile.fname, "Saved");
  assert.equal(transactions.length, 0);
  assert.equal(updates.length, 0);
  assert.equal(finalized.length, 0);
});

test("a concurrent request that created the profile first returns it", async () => {
  const account = { id: email };
  const profiles = {};
  const { handler } = setup({
    account,
    profiles,
    async onWrite(items) {
      account.profileID = "winner";
      profiles.winner = { profileID: "winner", fname: "Winner" };
      throw conflict(items);
    }
  });
  const response = await handler.createBasicProfile(request());
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).profile.profileID, "winner");
});

test("repairs a linked profile row that was never written", async () => {
  const { handler, transactions, updates } = setup({
    account: { id: email, profileID: "orphan" }
  });
  const response = await handler.createBasicProfile(request());
  assert.equal(response.statusCode, 201);
  assert.equal(transactions.length, 0);
  assert.equal(updates[0].Key.compositeID, "PROFILE#orphan");
  assert.equal(updates[1].fname, "Test");
  assert.equal(updates[1].lname, "Attendee");
});

for (const [name, data] of [
  ["a missing first name", { ...body, fname: "  " }],
  ["an unknown year", { ...body, year: "3rd Year" }],
  ["an overlong major", { ...body, major: "x".repeat(101) }],
  ["a non-string pronoun", { ...body, pronouns: 3 }]
]) {
  test(`rejects ${name} before writing`, async () => {
    const { handler, transactions, finalized } = setup();
    const response = await handler.createBasicProfile(request(data));
    assert.equal(response.statusCode, 406);
    assert.equal(transactions.length, 0);
    assert.equal(finalized.length, 0);
  });
}

test("requires a verified signed-in user", async () => {
  const { handler, transactions } = setup();
  const response = await handler.createBasicProfile({ body: JSON.stringify(body) });
  assert.equal(response.statusCode, 401);
  assert.equal(transactions.length, 0);
});
