import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/profiles/handler.js", {
  "../../lib/db.js": "export default globalThis.infrastructure.db;",
  "./resume.js": `
    export const issueResumeUpload = (...args) => infrastructure.issueResumeUpload(...args);
    export const finalizeResumeUpload = (...args) => infrastructure.finalizeResumeUpload(...args);
    export const signResumeDownload = (...args) => infrastructure.signResumeDownload(...args);
    export class ResumeError extends Error {}
  `
});

const email = "applicant@example.com";
const profileID = "test-profile";
const privateResume = { key: "internal-resume-key", fileName: "Resume.pdf" };
const signedLink = "https://storage.example.com/resume?signature=test";
const upload = { id: "test-id", fileName: "Resume.pdf" };
const defaultBody = {
  firstName: "Test", lastName: "Applicant", education: "UBC",
  pronouns: "They/Them", levelOfStudy: "1st Year", faculty: "Science",
  major: "CS", internationalStudent: "No", previousMember: "No",
  dietaryRestrictions: "None", referral: "Website", topics: []
};

const request = (body) => ({
  requestContext: claims(email),
  body: JSON.stringify(body)
});
const eventWithProfileID = { pathParameters: { profileID } };

function setup(profile, account = { profileID }) {
  const writes = [];
  const storageCalls = [];
  const handler = load({
    db: {
      async getOne(id) {
        assert.equal(id, email);
        return account;
      },
      async getOneCustom(params) {
        assert.equal(params.Key.compositeID, `PROFILE#${profileID}`);
        return profile;
      },
      async updateDB(id, data) {
        assert.equal(id, email);
        writes.push(data);
        return { Attributes: account };
      },
      async updateDBCustom(params) {
        writes.push(params);
      },
      async writeMultiple(items) {
        writes.push(...items);
      }
    },
    async issueResumeUpload(owner, data) {
      storageCalls.push(["upload", owner, data.fileName]);
      return { uploadId: upload.id, uploadUrl: "https://storage.example.com/upload" };
    },
    async finalizeResumeUpload(owner, data) {
      storageCalls.push(["finalize", owner, data.id]);
      return privateResume;
    },
    async signResumeDownload(resume) {
      storageCalls.push(["download", resume.key]);
      return signedLink;
    }
  });
  return { handler, writes, storageCalls };
}

test("public profile exposes uploaded résumé only when marked viewable", async () => {
  const profile = {
    resume: privateResume,
    resumeURL: "https://legacy.example.com/resume",
    fname: "Test",
    phoneNumber: "+16045550100",
    allowSmsNotifications: true,
    smsConsentUpdatedAt: 123,
    viewableMap: { fname: true, resume: true, resumeURL: false, phoneNumber: true, allowSmsNotifications: true, smsConsentUpdatedAt: true }
  };
  const hidden = setup(profile);
  const hiddenResponse = await hidden.handler.getPublicProfile(eventWithProfileID);
  assert.deepEqual(JSON.parse(hiddenResponse.body), { fname: "Test" });
  assert.deepEqual(hidden.storageCalls, []);

  profile.viewableMap.resumeURL = true;
  const visible = setup(profile);
  const response = await visible.handler.getPublicProfile(eventWithProfileID);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.deepEqual(JSON.parse(response.body), {
    fname: "Test", resumeURL: signedLink, viewableMap: { resumeURL: true }
  });
  assert.deepEqual(visible.storageCalls, [["download", privateResume.key]]);
});

test("legacy public links stay available through the visibility flag", async () => {
  const resumeURL = "https://legacy.example.com/resume";
  const { handler, storageCalls } = setup({ resumeURL, viewableMap: { resumeURL: true } });
  const response = await handler.getPublicProfile(eventWithProfileID);
  assert.deepEqual(JSON.parse(response.body), { resumeURL, viewableMap: { resumeURL: true } });
  assert.deepEqual(storageCalls, []);
});

test("owner may view their private résumé and contact settings", async () => {
  const { handler } = setup({
    resume: privateResume,
    phoneNumber: "+16045550100",
    allowSmsNotifications: true,
    viewableMap: { resumeURL: false }
  });
  const response = await handler.getUserProfile(request({}));
  assert.deepEqual(JSON.parse(response.body), {
    resume: { fileName: privateResume.fileName },
    resumeURL: signedLink,
    phoneNumber: "+16045550100",
    allowSmsNotifications: true,
    viewableMap: { resumeURL: false }
  });
});

test("upload starts before onboarding, and rejects an anonymous caller", async () => {
  const { handler, storageCalls, writes } = setup(null, {});
  const response = await handler.createResumeUploadUrl(request({ fileName: upload.fileName, sizeBytes: 16 }));
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).uploadId, upload.id);
  const denied = await handler.createResumeUploadUrl({ body: "{}" });
  assert.equal(denied.statusCode, 401);
  assert.deepEqual(storageCalls, [["upload", email, upload.fileName]]);
  assert.deepEqual(writes, []);
});

test("immediate résumé save uses the signed-in user's profile and preserves visibility", async () => {
  const { handler, writes, storageCalls } = setup({ viewableMap: { resumeURL: false } });
  const response = await handler.saveResume(request({
    ...upload,
    email: "unrelated@example.com",
    profileID: "unrelated-profile"
  }));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { resume: { fileName: upload.fileName }, resumeURL: signedLink });
  assert.deepEqual(storageCalls, [["finalize", email, upload.id], ["download", privateResume.key]]);
  assert.equal(writes[0].Update.ExpressionAttributeValues[":resume"].key, privateResume.key);
  assert.equal(Object.hasOwn(writes[0].Update.ExpressionAttributeValues, ":viewableMap"), false);
  assert.equal(writes[1].ConditionCheck.Key.id, email);
  assert.equal(writes[1].ConditionCheck.ExpressionAttributeValues[":profileID"], profileID);
});

test("immediate save prompts an account without a profile to complete onboarding", async () => {
  const { handler, writes, storageCalls } = setup(null, {});
  const response = await handler.saveResume(request(upload));
  assert.equal(response.statusCode, 404);
  assert.deepEqual(writes, []);
  assert.deepEqual(storageCalls, []);
});

test("profile edit atomically changes phone, reset consent, visibility, and résumé", async () => {
  const { handler, writes } = setup({
    phoneNumber: "+16045550100", allowSmsNotifications: true, viewableMap: { resumeURL: false }
  });
  const response = await handler.updatePublicProfile(request({
    phoneNumber: " +16045550101 ",
    resumeUpload: upload,
    viewableMap: { resumeURL: true, phoneNumber: true },
    resume: { key: "attacker-supplied-key" }
  }));
  assert.equal(response.statusCode, 200);
  const values = writes[0].Update.ExpressionAttributeValues;
  assert.equal(values[":phoneNumber"], "+16045550101");
  assert.equal(values[":allowSmsNotifications"], false);
  assert.equal(values[":smsConsentSource"], "profile");
  assert.equal(values[":viewableMap"].resumeURL, true);
  assert.equal(values[":viewableMap"].phoneNumber, undefined);
  assert.equal(values[":resume"].key, privateResume.key);
  assert.equal(values[":previousPhoneNumber"], "+16045550100");
  assert.equal(JSON.parse(response.body).data.Attributes.resume.fileName, upload.fileName);
});

test("profile edit rejects SMS opt-in without a phone", async () => {
  const { handler, writes } = setup({});
  const response = await handler.updatePublicProfile(request({ allowSmsNotifications: true }));
  assert.equal(response.statusCode, 406);
  assert.deepEqual(writes, []);
});

test("onboarding creates an owned profile with the uploaded résumé and contact fields", async () => {
  const { handler, writes, storageCalls } = setup(null, {});
  const response = await handler.create(request({
    ...defaultBody,
    phoneNumber: "+16045550100",
    allowSmsNotifications: true,
    resumeUpload: upload
  }));
  assert.equal(response.statusCode, 201);
  assert.equal(Object.hasOwn(writes[0], "phoneNumber"), false);
  assert.equal(writes[1].Put.Item.phoneNumber, "+16045550100");
  assert.equal(writes[1].Put.Item.allowSmsNotifications, true);
  assert.equal(writes[1].Put.Item.smsConsentSource, "onboarding");
  assert.equal(writes[1].Put.Item.viewableMap.resumeURL, false);
  assert.equal(writes[1].Put.Item.resume.key, privateResume.key);
  assert.deepEqual(JSON.parse(response.body).profile.resume, { fileName: upload.fileName });
  assert.deepEqual(storageCalls, [["finalize", email, upload.id]]);
});

test("repeat onboarding without private fields preserves current contact, résumé and legacy URL", async () => {
  const { handler, writes } = setup({ resume: privateResume });
  const response = await handler.create(request(defaultBody));
  assert.equal(response.statusCode, 200);
  assert.equal(Object.hasOwn(writes[1].ExpressionAttributeValues, ":phoneNumber"), false);
  assert.equal(Object.hasOwn(writes[1].ExpressionAttributeValues, ":resume"), false);
  assert.match(writes[1].UpdateExpression, /#resumeURL = if_not_exists\(#resumeURL, :resumeURL\)/);
});
