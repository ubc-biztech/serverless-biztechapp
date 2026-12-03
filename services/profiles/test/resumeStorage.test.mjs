import assert from "node:assert/strict";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import {
  finalizeResumeUpload,
  issueResumeUpload,
  signResumeDownload
} from "../resume.js";

Object.assign(process.env, {
  RESUME_BUCKET: "test-private-resumes",
  AWS_REGION: "us-west-2",
  AWS_ACCESS_KEY_ID: "example",
  AWS_SECRET_ACCESS_KEY: "only-for-local-presigning-tests"
});

const email = "attendee@example.com";
const uploadId = "b7bfad41-73d1-4f1c-8e68-c1d1665217ec";
const upload = {
  id: uploadId,
  fileName: "Résumé.pdf"
};
const metadata = {
  ContentType: "application/pdf",
  ContentLength: 120,
  ETag: "\"expected\""
};

const s3Error = (status) => Object.assign(new Error("mock S3 response"), {
  $metadata: { httpStatusCode: status }
});

test("signs a one-object, size-bound PUT for the caller's staging prefix", async () => {
  const { uploadId, uploadUrl, headers } = await issueResumeUpload(email, {
    fileName: upload.fileName,
    sizeBytes: 120
  });
  const url = new URL(uploadUrl);
  assert.match(url.pathname, new RegExp(`^/pending/[a-f0-9]{64}/${uploadId}\\.pdf$`));
  assert.deepEqual(headers, {
    "Content-Type": "application/pdf",
    "If-None-Match": "*"
  });
  assert.equal(
    url.searchParams.get("X-Amz-SignedHeaders"),
    "content-length;content-type;host;if-none-match"
  );
  assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
});

test("verifies PDF bytes and copies the checked version to immutable storage", async (t) => {
  const calls = [];
  t.mock.method(S3Client.prototype, "send", async (command) => {
    calls.push(command.input);
    switch (command.constructor.name) {
    case "HeadObjectCommand": return metadata;
    case "GetObjectCommand":
      return { Body: { transformToByteArray: async () => Buffer.from("%PDF-1.7") } };
    case "CopyObjectCommand": return {};
    default: throw new Error(`Unexpected S3 command: ${command.constructor.name}`);
    }
  });

  const resume = await finalizeResumeUpload(email, upload);
  assert.match(resume.key, new RegExp(`^resumes/[a-f0-9]{64}/${uploadId}\\.pdf$`));
  assert.equal(resume.fileName, upload.fileName);
  assert.equal(calls[0].Key, resume.key.replace(/^resumes\//, "pending/"));
  assert.equal(calls[1].Range, "bytes=0-7");
  assert.equal(calls[1].IfMatch, metadata.ETag);
  assert.equal(calls[2].CopySourceIfMatch, metadata.ETag);
  assert.equal(calls[2].IfNoneMatch, "*");
  assert.equal(calls[2].Key, resume.key);

  const download = new URL(await signResumeDownload(resume));
  assert.equal(download.pathname, `/${resume.key}`);
  assert.equal(download.searchParams.get("X-Amz-Expires"), "300");
  assert.match(download.searchParams.get("response-content-disposition"), /^attachment/);
  await assert.rejects(signResumeDownload({ key: calls[0].Key }), /Invalid saved résumé key/);
});

test("rejects a non-PDF masquerading as a PDF and oversized uploads", async (t) => {
  t.mock.method(S3Client.prototype, "send", async (command) => {
    if (command.constructor.name === "HeadObjectCommand") return metadata;
    if (command.constructor.name === "GetObjectCommand") {
      return { Body: { transformToByteArray: async () => Buffer.from("not pdf!") } };
    }
    throw new Error(`Unexpected S3 command: ${command.constructor.name}`);
  });
  await assert.rejects(finalizeResumeUpload(email, upload), { statusCode: 400 });
  await assert.rejects(issueResumeUpload(email, {
    fileName: upload.fileName,
    sizeBytes: 3 * 1024 * 1024 + 1
  }), { statusCode: 400 });
});

test("permits a finalized retry for its owner and denies the same ID for another account", async (t) => {
  const signed = await issueResumeUpload(email, {
    fileName: upload.fileName,
    sizeBytes: 120
  });
  const retryUpload = {
    ...upload,
    id: signed.uploadId
  };
  const ownerKey = new URL(signed.uploadUrl).pathname.replace(/^\/pending\//, "resumes/");
  t.mock.method(S3Client.prototype, "send", async ({ input }) => {
    if (input.Key === ownerKey) return metadata;
    throw s3Error(403);
  });
  assert.equal((await finalizeResumeUpload(email, retryUpload)).key, ownerKey);
  await assert.rejects(finalizeResumeUpload("another@example.com", retryUpload), { statusCode: 409 });
});
