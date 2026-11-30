import { createHash, randomUUID } from "node:crypto";
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const s3 = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" });
const contentType = "application/pdf";
const minSize = 8;
const maxSize = 3 * 1024 * 1024;
const uploadIdPattern = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const validUploadId = new RegExp(`^${uploadIdPattern}$`);
const savedResumeKey = new RegExp(`^resumes/[a-f0-9]{64}/${uploadIdPattern}\\.pdf$`);

export class ResumeError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function resumeBucket() {
  const bucket = process.env.RESUME_BUCKET;
  if (!bucket) throw new ResumeError(503, "Résumé uploads are unavailable.");
  return bucket;
}

function resumeFileName(value) {
  const name = typeof value === "string"
    ? value.normalize().trim().split(/[/\\]/).pop().replace(/[\p{Cc}\p{Cf}]/gu, "")
    : "";
  if (!name || name.length > 180 || !/\.pdf$/i.test(name)) {
    throw new ResumeError(400, "Choose a PDF résumé with a filename up to 180 characters.");
  }
  return name;
}

function ownerPath(email, id) {
  const owner = createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
  return `${owner}/${id}.pdf`;
}

function isResumeSize(size) {
  return Number.isSafeInteger(size) && size >= minSize && size <= maxSize;
}

export async function issueResumeUpload(email, input) {
  const { fileName, sizeBytes } = input ?? {};
  resumeFileName(fileName);
  if (!isResumeSize(sizeBytes)) {
    throw new ResumeError(400, "Choose a PDF résumé up to 3 MB.");
  }

  const uploadId = randomUUID();
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: resumeBucket(),
      Key: `pending/${ownerPath(email, uploadId)}`,
      ContentLength: sizeBytes,
      ContentType: contentType,
      IfNoneMatch: "*"
    }),
    {
      expiresIn: 300,
      // The browser supplies Content-Length from the selected File.
      signableHeaders: new Set(["content-length", "content-type", "if-none-match"])
    }
  );
  return {
    uploadId,
    uploadUrl,
    headers: {
      "Content-Type": contentType,
      "If-None-Match": "*"
    }
  };
}

async function checkUploadedPdf(bucket, key) {
  const metadata = await s3.send(new HeadObjectCommand({
    Bucket: bucket,
    Key: key
  }));
  if (metadata.ContentType !== contentType || !isResumeSize(metadata.ContentLength)) {
    throw new ResumeError(400, "Choose a PDF résumé up to 3 MB.");
  }
  if (!metadata.ETag) throw new Error("Missing résumé ETag.");

  const result = await s3.send(new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    Range: "bytes=0-7",
    IfMatch: metadata.ETag
  }));
  const header = Buffer.from(await result.Body.transformToByteArray()).toString("latin1");
  if (!/^%PDF-\d\.\d$/.test(header)) {
    throw new ResumeError(400, "The uploaded file must be a PDF.");
  }
  return metadata.ETag;
}

const missingObject = (error) => [403, 404].includes(error?.$metadata?.httpStatusCode);

export async function finalizeResumeUpload(email, input) {
  const { id, fileName } = input ?? {};
  if (typeof id !== "string" || !validUploadId.test(id)) {
    throw new ResumeError(400, "Choose a résumé upload.");
  }
  const bucket = resumeBucket();
  const path = ownerPath(email, id);
  const resume = {
    key: `resumes/${path}`,
    fileName: resumeFileName(fileName)
  };
  const pendingKey = `pending/${path}`;

  try {
    const etag = await checkUploadedPdf(bucket, pendingKey);
    await s3.send(new CopyObjectCommand({
      Bucket: bucket,
      Key: resume.key,
      CopySource: `${bucket}/${pendingKey}`,
      CopySourceIfMatch: etag,
      IfNoneMatch: "*",
      MetadataDirective: "REPLACE",
      ContentType: contentType,
      CacheControl: "private, no-store"
    }));
  } catch (error) {
    if (!missingObject(error) && ![409, 412].includes(error?.$metadata?.httpStatusCode)) {
      throw error;
    }
    // Retries can use the immutable verified copy even after staging expires.
    try {
      await s3.send(new HeadObjectCommand({
        Bucket: bucket,
        Key: resume.key
      }));
    } catch (savedError) {
      if (!missingObject(savedError)) throw savedError;
      throw new ResumeError(409, "The résumé upload is missing or expired. Upload it again.");
    }
  }

  return resume;
}

export async function signResumeDownload(resume) {
  if (typeof resume?.key !== "string" || !savedResumeKey.test(resume.key)) {
    throw new Error("Invalid saved résumé key.");
  }
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: resumeBucket(),
      Key: resume.key,
      ResponseContentType: contentType,
      ResponseContentDisposition: "attachment; filename=\"resume.pdf\""
    }),
    { expiresIn: 300 }
  );
}
