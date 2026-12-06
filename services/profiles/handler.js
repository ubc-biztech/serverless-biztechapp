import db from "../../lib/db.js";
import helpers from "../../lib/handlerHelpers.js";
import { isEmpty } from "../../lib/utils.js";
import { humanId } from "human-id";
import { PROFILES_TABLE, USERS_TABLE } from "../../constants/tables.js";
import { CURRENT_ONBOARDING_YEAR } from "../../constants/onboarding.js";
import {
  MUTABLE_PROFILE_ATTRIBUTES,
  PROFILE_USER_ATTRIBUTES,
  PROFILE_TYPES,
  TYPES
} from "./constants.js";
import {
  buildProfileUpdateParams,
  createProfile,
  filterPublicProfileFields,
  updateProfileFromMembershipData,
  withoutResumeStorageKey
} from "./helpers.js";
import { guardProfilePhone, normalizeProfileContact } from "./contact.js";
import {
  finalizeResumeUpload,
  issueResumeUpload,
  ResumeError,
  signResumeDownload
} from "./resume.js";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { protect, Access } from "../../lib/auth";
const REGISTRATIONS_TABLE = "biztechRegistrations";
const QRS_TABLE = "biztechQRs";
const S3 = new S3Client({
  region: "us-west-2"
});
const PROFILE_BUCKET = "biztech-profile-pictures";

const validateOnboardingData = (data) => {
  helpers.checkPayloadProps(data, {
    firstName: {
      required: true,
      type: "string"
    },
    lastName: {
      required: true,
      type: "string"
    },
    education: {
      required: true,
      type: "string"
    },
    pronouns: {
      required: true,
      type: "string"
    },
    levelOfStudy: {
      required: true,
      type: "string"
    },
    faculty: {
      required: true,
      type: "string"
    },
    major: {
      required: true,
      type: "string"
    },
    internationalStudent: {
      required: true,
      type: "string"
    },
    previousMember: {
      required: true,
      type: "string"
    },
    dietaryRestrictions: {
      required: true,
      type: "string"
    },
    referral: {
      required: true,
      type: "string"
    }
  }, (message) => helpers.inputError(message));

  if (
    !["Yes", "No"].includes(data.internationalStudent) ||
    !["Yes", "No"].includes(data.previousMember)
  ) {
    throw helpers.inputError("Invalid yes/no onboarding response");
  }

  if (
    !Array.isArray(data.topics) ||
    data.topics.some((topic) => typeof topic !== "string")
  ) {
    throw helpers.inputError("topics must be an array of strings");
  }

  if (
    data.studentNumber !== undefined &&
    (typeof data.studentNumber !== "string" ||
      !/^\d{0,8}$/.test(data.studentNumber))
  ) {
    throw helpers.inputError(
      "Student number must contain up to 8 digits, or be left empty"
    );
  }

  if (data.linkedIn !== undefined && typeof data.linkedIn !== "string") {
    throw helpers.inputError("linkedIn must be a string");
  }
};

function readProfileById(profileID) {
  return db.getOneCustom({
    TableName: PROFILES_TABLE + (process.env.ENVIRONMENT || ""),
    Key: { compositeID: `PROFILE#${profileID}`, type: TYPES.PROFILE },
    ConsistentRead: true
  });
}

async function readOwnedProfile(email) {
  const user = await db.getOne(email, USERS_TABLE);
  const profile = user?.profileID && await readProfileById(user.profileID);
  if (!profile) throw helpers.notFoundResponse("Profile", email);
  return { profile, profileID: user.profileID };
}

function getContactUpdates(data, profile, source) {
  let contact;
  try {
    contact = normalizeProfileContact(data, profile);
  } catch (error) {
    if (error instanceof TypeError) throw helpers.inputError(error.message);
    throw error;
  }
  if (Object.hasOwn(contact, "allowSmsNotifications")) {
    contact.smsConsentUpdatedAt = Date.now();
    contact.smsConsentSource = source;
  }
  return contact;
}

function profileResponse(statusCode, body) {
  const response = helpers.createResponse(statusCode, body);
  response.headers["Cache-Control"] = "no-store";
  return response;
}

function profileErrorResponse(error, fallbackMessage) {
  if (error instanceof ResumeError) {
    return helpers.createResponse(error.statusCode, { message: error.message });
  }
  if (error?.statusCode && error?.body) return error;
  console.error(fallbackMessage, error?.name);
  return helpers.createResponse(500, { message: fallbackMessage });
}

async function resumeResponseFields(resume) {
  if (!resume) return {};
  try {
    return {
      resume: { fileName: resume.fileName },
      resumeURL: await signResumeDownload(resume)
    };
  } catch (error) {
    console.error("Unable to sign profile résumé", error?.name);
    return { resume: { fileName: resume.fileName }, resumeURL: "" };
  }
}

export const create = protect(Access.USER, async (event) => {
  try {
    const email = event.auth.email;
    const data = JSON.parse(event.body || "{}");
    if (typeof data.studentNumber === "string") {
      data.studentNumber = data.studentNumber.trim();
    }
    validateOnboardingData(data);

    const includesContact =
      data.phoneNumber !== undefined || data.allowSmsNotifications !== undefined;
    const account = includesContact ? await db.getOne(email, USERS_TABLE) : null;
    const previousProfile = account?.profileID
      ? await readProfileById(account.profileID)
      : null;
    const contact = getContactUpdates(data, previousProfile ?? {}, "onboarding");
    const resume = data.resumeUpload === undefined
      ? null
      : await finalizeResumeUpload(email, data.resumeUpload);
    const privateFields = { ...contact, ...(resume ? { resume } : {}) };

    const updateResult = await db.updateDB(
      email,
      {
        education: data.education,
        ...(data.studentNumber !== undefined
          ? { studentId: data.studentNumber }
          : {}),
        fname: data.firstName,
        lname: data.lastName,
        faculty: data.faculty,
        major: data.major,
        year: data.levelOfStudy,
        gender: data.pronouns,
        diet: data.dietaryRestrictions,
        international: data.internationalStudent === "Yes",
        prevMember: data.previousMember === "Yes",
        referral: data.referral,
        topics: data.topics
      },
      USERS_TABLE,
      "ALL_NEW"
    );
    const user = updateResult.Attributes;

    const profileData = {
      firstName: data.firstName,
      lastName: data.lastName,
      pronouns: data.pronouns,
      major: data.major,
      year: data.levelOfStudy,
      linkedIn: data.linkedIn || ""
    };
    const profileType = email.endsWith("@ubcbiztech.com")
      ? PROFILE_TYPES.EXEC
      : PROFILE_TYPES.ATTENDEE;
    if (user?.profileID) {
      await updateProfileFromMembershipData(
        user.profileID,
        profileData,
        profileType,
        privateFields,
        includesContact ? (previousProfile ?? {}) : undefined
      );
      await db.updateDB(
        email,
        {
          onboardingYear: CURRENT_ONBOARDING_YEAR
        },
        USERS_TABLE
      );
      return helpers.createResponse(200, {
        message: `Updated profile for ${email}`,
        profileID: user.profileID
      });
    }

    const response = await createProfile(email, profileType, profileData, privateFields);
    await db.updateDB(
      email,
      {
        onboardingYear: CURRENT_ONBOARDING_YEAR
      },
      USERS_TABLE
    );
    return response;
  } catch (err) {
    return profileErrorResponse(err, "Unable to save onboarding profile.");
  }
});

// Event forms send year codes; profiles store the onboarding labels.
const BASIC_PROFILE_YEARS = Object.freeze({
  year1: "1st Year",
  year2: "2nd Year",
  year3: "3rd Year",
  year4: "4th Year",
  "year5+": "5+ Year",
  notApplicable: "Other"
});
const MAX_BASIC_PROFILE_FIELD_LENGTH = 100;

function parseBasicProfile(body) {
  let data;
  try {
    data = JSON.parse(body || "{}");
  } catch {
    throw helpers.inputError("Request body must be valid JSON");
  }
  if (!data || typeof data !== "object") {
    throw helpers.inputError("Request body must be an object");
  }

  const fields = {};
  for (const key of ["fname", "lname", "pronouns", "major"]) {
    const value = typeof data[key] === "string" ? data[key].trim() : "";
    if (!value) throw helpers.inputError(`${key} is required`);
    if (value.length > MAX_BASIC_PROFILE_FIELD_LENGTH) {
      throw helpers.inputError(
        `${key} must be at most ${MAX_BASIC_PROFILE_FIELD_LENGTH} characters`
      );
    }
    fields[key] = value;
  }
  if (!Object.hasOwn(BASIC_PROFILE_YEARS, data.year)) {
    throw helpers.inputError("Invalid year level");
  }
  return {
    ...fields,
    year: BASIC_PROFILE_YEARS[data.year],
    resumeUpload: data.resumeUpload
  };
}

async function readAccount(email) {
  const user = await db.getOneCustom({
    TableName: USERS_TABLE + (process.env.ENVIRONMENT || ""),
    Key: { id: email },
    ConsistentRead: true
  });
  const profile = user?.profileID ? await readProfileById(user.profileID) : null;
  return {
    user,
    profile
  };
}

const existingProfileResponse = (profile) =>
  profileResponse(200, {
    message: "Profile already exists",
    profile: withoutResumeStorageKey(profile)
  });

/**
 * Creates a minimal profile for a signed-in user who registers for an event
 * before onboarding. It leaves onboardingYear unset, so the user is still asked
 * to onboard later, and onboarding then fills in the same profile. Calling it
 * again once the profile exists returns that profile unchanged.
 */
export const createBasicProfile = protect(Access.USER, async (event) => {
  try {
    const email = event.auth.email;
    const data = parseBasicProfile(event.body);

    const { user, profile } = await readAccount(email);
    if (profile) return existingProfileResponse(profile);

    const resume = data.resumeUpload === undefined
      ? null
      : await finalizeResumeUpload(email, data.resumeUpload);
    const privateFields = resume ? { resume } : {};
    const profileData = {
      firstName: data.fname,
      lastName: data.lname,
      pronouns: data.pronouns,
      major: data.major,
      year: data.year
    };
    const userFields = {
      fname: data.fname,
      lname: data.lname
    };
    const profileType = email.endsWith("@ubcbiztech.com")
      ? PROFILE_TYPES.EXEC
      : PROFILE_TYPES.ATTENDEE;

    if (user?.profileID) {
      // Migrated account linked to a profile row that was never written.
      await updateProfileFromMembershipData(
        user.profileID,
        profileData,
        profileType,
        privateFields
      );
      await db.updateDB(email, userFields, USERS_TABLE);
      return profileResponse(201, {
        message: `Created profile for ${email}`,
        profileID: user.profileID
      });
    }

    try {
      return await createProfile(
        email,
        profileType,
        profileData,
        privateFields,
        userFields
      );
    } catch (error) {
      // A concurrent request (e.g. a double submit) may have created it first.
      const { profile: created } = await readAccount(email).catch(() => ({}));
      if (created) return existingProfileResponse(created);
      throw error;
    }
  } catch (err) {
    return profileErrorResponse(err, "Unable to create profile.");
  }
});

// deprecated, will be done in another pr
export const createPartialPartnerProfile = async (event) => {
  try {
    const data = JSON.parse(event.body);

    // Validate input
    helpers.checkPayloadProps(data, {
      email: {
        required: true,
        type: "string"
      },
      eventID: {
        required: true,
        type: "string"
      },
      year: {
        required: true,
        type: "number"
      },
      fname: {
        required: true,
        type: "string"
      },
      lname: {
        required: true,
        type: "string"
      },
      company: {
        required: true,
        type: "string"
      },
      role: {
        required: true,
        type: "string"
      },
      linkedIn: {
        required: false,
        type: "string"
      },
      profilePictureURL: {
        required: false,
        type: "string"
      },
      pronouns: {
        required: false,
        type: "string"
      }
    });

    const {
      email,
      eventID,
      year,
      fname,
      lname,
      company,
      role,
      linkedIn = "",
      profilePictureURL = "",
      pronouns = ""
    } = data;
    const eventIDAndYear = `${eventID};${year}`;

    // Check if profile already exists
    const existingProfile = await db.getOne(email, PROFILES_TABLE, {
      "eventID;year": eventIDAndYear
    });

    if (!isEmpty(existingProfile)) {
      throw helpers.duplicateResponse("Profile", email);
    }

    // Generate profileID
    const profileID = humanId();

    // Create partial partner profile
    const timestamp = new Date().getTime();
    const profile = {
      "id": email,
      "eventID;year": eventIDAndYear,
      profileID,
      fname,
      lname,
      pronouns,
      "type": "Partner",
      company,
      role,
      linkedIn,
      profilePictureURL,
      "createdAt": timestamp,
      "updatedAt": timestamp
    };

    // Create NFC entry
    const nfc = {
      "id": profileID,
      "eventID;year": eventIDAndYear,
      "type": "NFC_ATTENDEE",
      "isUnlimitedScans": true,
      "data": {
        email
      }
    };

    await Promise.all([
      db.create(profile, PROFILES_TABLE),
      db.create(nfc, QRS_TABLE)
    ]);

    return helpers.createResponse(201, {
      message: `Created partial partner profile and NFC for ${email} for event ${eventIDAndYear}`,
      profile,
      nfc
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: err.message || err });
  }
};

async function writeOwnedProfile(
  userID,
  { profile, profileID },
  updateBody,
  visibilityUpdates,
  comparePhone = false
) {
  const compositeID = `PROFILE#${profileID}`;
  const updatedVisibility = Object.keys(visibilityUpdates).length
    ? {
      ...profile.viewableMap,
      ...visibilityUpdates
    }
    : null;
  const timestamp = Date.now();
  const updateProfileParam = buildProfileUpdateParams(
    compositeID,
    updateBody,
    updatedVisibility,
    PROFILES_TABLE,
    timestamp
  );

  // Transactions add the environment suffix themselves and cannot return attributes.
  delete updateProfileParam.ReturnValues;
  updateProfileParam.TableName = PROFILES_TABLE;
  updateProfileParam.ConditionExpression = "attribute_exists(compositeID)";
  if (updatedVisibility) {
    // Do not overwrite another request's intervening visibility changes.
    updateProfileParam.ExpressionAttributeNames["#previousVisibility"] = "viewableMap";
    if (profile.viewableMap === undefined) {
      updateProfileParam.ConditionExpression += " AND attribute_not_exists(#previousVisibility)";
    } else {
      updateProfileParam.ConditionExpression += " AND #previousVisibility = :previousVisibility";
      updateProfileParam.ExpressionAttributeValues[":previousVisibility"] = profile.viewableMap;
    }
  }

  if (comparePhone) guardProfilePhone(updateProfileParam, profile);

  const userNames = { "#profileID": "profileID" };
  const userValues = { ":profileID": profileID };
  const userUpdates = [];
  for (const [key, value] of Object.entries(updateBody)) {
    if (!Object.hasOwn(PROFILE_USER_ATTRIBUTES, key)) continue;
    const userKey = PROFILE_USER_ATTRIBUTES[key];
    userNames[`#${userKey}`] = userKey;
    userValues[`:${userKey}`] = value;
    userUpdates.push(`#${userKey} = :${userKey}`);
  }

  const userWrite = {
    TableName: USERS_TABLE,
    Key: { id: userID },
    ConditionExpression: "attribute_exists(id) AND #profileID = :profileID",
    ExpressionAttributeNames: userNames,
    ExpressionAttributeValues: userValues
  };
  if (userUpdates.length) {
    userNames["#updatedAt"] = "updatedAt";
    userValues[":updatedAt"] = timestamp;
    userWrite.UpdateExpression = `SET ${[...userUpdates, "#updatedAt = :updatedAt"].join(", ")}`;
  }

  await db.writeMultiple([
    { Update: updateProfileParam },
    userUpdates.length ? { Update: userWrite } : { ConditionCheck: userWrite }
  ]);
  return { updatedVisibility, timestamp };
}

export const updatePublicProfile = protect(Access.USER, async (event) => {
  try {
    const userID = event.auth.email;
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return helpers.inputError("Profile update must contain valid JSON");
    }
    if (!body || Object.prototype.toString.call(body) !== "[object Object]") {
      return helpers.inputError("Profile update must be an object");
    }

    const { viewableMap } = body;
    if (
      viewableMap !== undefined &&
      (!viewableMap || Object.prototype.toString.call(viewableMap) !== "[object Object]")
    ) {
      return helpers.inputError("Viewable map is not a literal object");
    }

    const updateBody = {};
    for (const [key, value] of Object.entries(body)) {
      if (!Object.hasOwn(MUTABLE_PROFILE_ATTRIBUTES, key)) continue;
      // Older profiles may use a numeric year; preserve that representation.
      const numericYear = key === "year" && Number.isInteger(value);
      if (typeof value !== "string" && !numericYear) {
        return helpers.inputError(`${key} must be ${key === "year" ? "a string or integer" : "a string"}`);
      }
      if ((key === "fname" || key === "lname") && !value.trim()) {
        return helpers.inputError(`${key} must not be empty`);
      }
      updateBody[key] = key === "fname" || key === "lname" ? value.trim() : value;
    }

    const visibilityUpdates = {};
    for (const [key, value] of Object.entries(viewableMap || {})) {
      if (!Object.hasOwn(MUTABLE_PROFILE_ATTRIBUTES, key)) continue;
      if (typeof value !== "boolean") {
        return helpers.inputError(`Visibility for ${key} must be a boolean`);
      }
      visibilityUpdates[key] = value;
    }

    const ownedProfile = await readOwnedProfile(userID);
    const contact = getContactUpdates(body, ownedProfile.profile, "profile");
    const resume = body.resumeUpload === undefined
      ? null
      : await finalizeResumeUpload(userID, body.resumeUpload);
    const attributes = { ...updateBody, ...contact };
    const { updatedVisibility, timestamp } = await writeOwnedProfile(
      userID,
      ownedProfile,
      { ...attributes, ...(resume ? { resume } : {}) },
      visibilityUpdates,
      Object.keys(contact).length > 0
    );
    const resumeFields = await resumeResponseFields(resume);
    return profileResponse(200, {
      message: `successfully updated profile: ${userID}`,
      ...resumeFields,
      data: {
        Attributes: {
          ...attributes,
          ...resumeFields,
          ...(updatedVisibility ? { viewableMap: updatedVisibility } : {}),
          updatedAt: timestamp
        }
      }
    });
  } catch (error) {
    return profileErrorResponse(error, "Unable to update profile.");
  }
});

export const getPublicProfile = async (event) => {
  try {
    if (!event.pathParameters || !event.pathParameters.profileID) {
      throw helpers.missingPathParamResponse("profileID");
    }

    const { profileID } = event.pathParameters;

    const result = await readProfileById(profileID);

    if (!result) {
      throw helpers.notFoundResponse("Profile", profileID);
    }

    // Filter to only include public fields
    const publicProfile = filterPublicProfileFields(result);

    if (result.resume) {
      delete publicProfile.resumeURL;
      if (result.viewableMap?.resumeURL === true) {
        const { resumeURL } = await resumeResponseFields(result.resume);
        if (resumeURL) publicProfile.resumeURL = resumeURL;
      }
    }
    if (publicProfile.resumeURL && result.viewableMap?.resumeURL === true) {
      publicProfile.viewableMap = { resumeURL: true };
    }
    return result.resume
      ? profileResponse(200, publicProfile)
      : helpers.createResponse(200, publicProfile);
  } catch (error) {
    return profileErrorResponse(error, "Unable to load profile.");
  }
};

export const getUserProfile = protect(Access.USER, async (event) => {
  try {
    const { profile } = await readOwnedProfile(event.auth.email);
    return profileResponse(200, {
      ...withoutResumeStorageKey(profile),
      ...(await resumeResponseFields(profile.resume))
    });
  } catch (error) {
    return profileErrorResponse(error, "Unable to load profile.");
  }
});

function parseResumeBody(event) {
  try {
    return JSON.parse(event.body || "{}");
  } catch {
    throw new ResumeError(400, "Résumé requests must contain valid JSON.");
  }
}

export const createResumeUploadUrl = protect(Access.USER, async (event) => {
  try {
    const upload = await issueResumeUpload(event.auth.email, parseResumeBody(event));
    return profileResponse(200, upload);
  } catch (error) {
    return profileErrorResponse(error, "Unable to start résumé upload.");
  }
});

export const saveResume = protect(Access.USER, async (event) => {
  try {
    const email = event.auth.email;
    const data = parseResumeBody(event);
    const ownedProfile = await readOwnedProfile(email);
    const resume = await finalizeResumeUpload(email, data);
    await writeOwnedProfile(email, ownedProfile, { resume }, {});
    return profileResponse(200, await resumeResponseFields(resume));
  } catch (error) {
    return profileErrorResponse(error, "Unable to save résumé.");
  }
});

// deprecated, will be done in another pr
export const createCompanyProfile = async (event) => {
  try {
    const data = JSON.parse(event.body);

    // Validate input
    helpers.checkPayloadProps(data, {
      name: {
        required: true,
        type: "string"
      },
      description: {
        required: true,
        type: "string"
      },
      profilePictureURL: {
        required: true,
        type: "string"
      },
      eventID: {
        required: true,
        type: "string"
      },
      year: {
        required: true,
        type: "number"
      }
    });

    // Additional validation for arrays
    if (data.links && !Array.isArray(data.links)) {
      throw helpers.createResponse(400, {
        message: "links must be an array",
        data
      });
    }

    if (data.delegateProfileIDs && !Array.isArray(data.delegateProfileIDs)) {
      throw helpers.createResponse(400, {
        message: "delegateProfileIDs must be an array",
        data
      });
    }

    const {
      name,
      description,
      profilePictureURL,
      eventID,
      year,
      links = [],
      delegateProfileIDs = []
    } = data;
    const eventIDAndYear = `${eventID};${year}`;

    // Format company name to create ID (remove spaces and special characters)
    const companyId = name.toLowerCase().replace(/[^a-z0-9]/g, "");

    // Check if company profile already exists
    const existingProfile = await db.getOne(companyId, PROFILES_TABLE, {
      "eventID;year": eventIDAndYear
    });

    if (!isEmpty(existingProfile)) {
      throw helpers.duplicateResponse("Company Profile", name);
    }

    const timestamp = new Date().getTime();

    const companyProfile = {
      "id": companyId,
      "eventID;year": eventIDAndYear,
      "profileID": companyId,
      "type": "Company",
      name,
      description,
      profilePictureURL,
      links,
      delegateProfileIDs,
      "createdAt": timestamp,
      "updatedAt": timestamp
    };

    // Create QR entry for company
    const qr = {
      "id": companyId,
      "eventID;year": eventIDAndYear,
      "type": "NFC_COMPANY",
      "isUnlimitedScans": true,
      "data": {
        companyId
      }
    };

    await Promise.all([
      db.create(companyProfile, PROFILES_TABLE),
      db.create(qr, QRS_TABLE)
    ]);

    return helpers.createResponse(201, {
      message: `Created company profile and QR for ${name}`,
      profile: companyProfile,
      qr
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: err.message || err });
  }
};

export const createProfilePicUploadUrl = protect(Access.USER, async (event) => {
  try {
    const userEmail = event.auth.email;

    // Always resolve the profile from the authenticated caller's own record.
    // Any caller-supplied queryStringParameters.profileId is ignored to prevent
    // uploading to another user's profile prefix (IDOR).
    const user = await db.getOne(userEmail, USERS_TABLE);
    const profileId = user?.profileID;
    if (!profileId) {
      return helpers.createResponse(400, {
        message: "Missing profileId"
      });
    }

    const { fileType, fileName, prefix } = JSON.parse(event.body || "{}");
    if (!fileType || !fileName) {
      return helpers.createResponse(400, {
        message: "Missing fileType or fileName"
      });
    }

    if (!fileType.startsWith("image/")) {
      return helpers.createResponse(400, {
        message: "Only image uploads are allowed"
      });
    }

    const safeExt = (fileName.split(".").pop() || "jpg")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");

    const folder =
      prefix === "original" || prefix === "optimized" ? prefix : "optimized";

    const key = `profile-pictures/${profileId}/${folder}/${Date.now()}.${
      safeExt || "jpg"
    }`;

    const putCmd = new PutObjectCommand({
      Bucket: PROFILE_BUCKET,
      Key: key,
      ContentType: fileType,
      CacheControl: "public, max-age=31536000, immutable"
    });

    const uploadUrl = await getSignedUrl(S3, putCmd, {
      expiresIn: 60
    });
    const publicUrl = `https://${PROFILE_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;

    return helpers.createResponse(200, {
      uploadUrl,
      key,
      publicUrl
    });
  } catch (err) {
    console.error("getProfilePicUploadUrl error", err);
    return helpers.createResponse(500, {
      message: "Failed to get upload URL"
    });
  }
});

export const linkPartnerToCompany = async (event) => {
  try {
    const data = JSON.parse(event.body);

    // Validate input
    helpers.checkPayloadProps(data, {
      partnerProfileID: {
        required: true,
        type: "string"
      },
      companyProfileID: {
        required: true,
        type: "string"
      },
      eventID: {
        required: true,
        type: "string"
      },
      year: {
        required: true,
        type: "number"
      }
    });

    const { partnerProfileID, companyProfileID, eventID, year } = data;
    const eventIDAndYear = `${eventID};${year}`;

    // Get company profile
    const companyResults = await db.query(PROFILES_TABLE, "profileID-index", {
      expression: "profileID = :profileID",
      expressionValues: {
        ":profileID": companyProfileID
      }
    });

    if (!companyResults || companyResults.length === 0) {
      throw helpers.notFoundResponse("Company Profile", companyProfileID);
    }

    const companyProfile = companyResults[0];
    if (companyProfile.type !== "Company") {
      throw helpers.createResponse(400, {
        message: "Provided profile ID is not a company profile"
      });
    }

    // Get partner profile
    const partnerResults = await db.query(PROFILES_TABLE, "profileID-index", {
      expression: "profileID = :profileID",
      expressionValues: {
        ":profileID": partnerProfileID
      }
    });

    if (!partnerResults || partnerResults.length === 0) {
      throw helpers.notFoundResponse("Partner Profile", partnerProfileID);
    }

    const partnerProfile = partnerResults[0];
    if (partnerProfile.type !== "Partner") {
      throw helpers.createResponse(400, {
        message: "Provided profile ID is not a partner profile"
      });
    }

    const timestamp = new Date().getTime();

    // Update partner profile with company information
    const partnerUpdateParams = {
      Key: {
        "id": partnerProfile.id,
        "eventID;year": eventIDAndYear
      },
      TableName: PROFILES_TABLE + (process.env.ENVIRONMENT || ""),
      UpdateExpression:
        "set companyProfileID = :companyProfileID, companyProfilePictureURL = :companyProfilePictureURL, updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":companyProfileID": companyProfileID,
        ":companyProfilePictureURL": companyProfile.profilePictureURL,
        ":updatedAt": timestamp
      },
      ReturnValues: "UPDATED_NEW"
    };

    // Update company profile with new delegate
    const companyUpdateParams = {
      Key: {
        "id": companyProfile.id,
        "eventID;year": eventIDAndYear
      },
      TableName: PROFILES_TABLE + (process.env.ENVIRONMENT || ""),
      UpdateExpression:
        "set delegateProfileIDs = list_append(if_not_exists(delegateProfileIDs, :empty_list), :newDelegate), updatedAt = :updatedAt",
      ExpressionAttributeValues: {
        ":newDelegate": [partnerProfileID],
        ":empty_list": [],
        ":updatedAt": timestamp
      },
      ReturnValues: "UPDATED_NEW"
    };

    await Promise.all([
      db.updateDBCustom(partnerUpdateParams),
      db.updateDBCustom(companyUpdateParams)
    ]);

    return helpers.createResponse(200, {
      message: `Linked partner ${partnerProfileID} to company ${companyProfileID}`,
      companyProfile,
      partnerProfile
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: err.message || err });
  }
};

export const syncPartnerData = async () => {
  try {
    // Get all partner profiles
    const partnerProfiles = await db.scan(PROFILES_TABLE, {
      FilterExpression: "#type = :type",
      ExpressionAttributeNames: {
        "#type": "type"
      },
      ExpressionAttributeValues: {
        ":type": "Partner"
      }
    });

    if (!partnerProfiles || partnerProfiles.length === 0) {
      return helpers.createResponse(200, {
        message: "No partner profiles found to sync"
      });
    }

    const results = await Promise.all(
      partnerProfiles.map(async (profile) => {
        // Try to find matching registration
        const registration = await db.getOne(profile.id, REGISTRATIONS_TABLE, {
          "eventID;year": profile["eventID;year"]
        });

        if (!registration) {
          // Create registration entry if it doesn't exist
          const timestamp = new Date().getTime();
          const registrationData = {
            "id": profile.id,
            "eventID;year": profile["eventID;year"],
            "isPartner": true,
            "profileID": profile.profileID,
            "basicInformation": {
              fname: profile.fname || "",
              lname: profile.lname || "",
              companyName: profile.company || "",
              role: profile.role || "",
              gender: profile.pronouns || ""
            },
            "registrationStatus": "registered",
            "createdAt": timestamp,
            "updatedAt": timestamp,
            "dynamicResponses": {} // Ensure this exists even if empty
          };

          await db.create(registrationData, REGISTRATIONS_TABLE);
          return {
            profileID: profile.profileID,
            action: "created_registration",
            email: profile.id
          };
        } else {
          // Safely get dynamic responses with fallbacks
          const dynamicResponses = registration.dynamicResponses || {};

          // Update profile with registration data
          const updateParams = {
            Key: {
              "id": profile.id,
              "eventID;year": profile["eventID;year"]
            },
            TableName: PROFILES_TABLE + (process.env.ENVIRONMENT || ""),
            UpdateExpression:
              "set fname = :fname, lname = :lname, pronouns = :pronouns, company = :company, #role = :role, hobby1 = :hobby1, hobby2 = :hobby2, funQuestion1 = :funQuestion1, funQuestion2 = :funQuestion2, linkedIn = :linkedIn, additionalLink = :additionalLink, description = :description, updatedAt = :updatedAt",
            ExpressionAttributeNames: {
              "#role": "role"
            },
            ExpressionAttributeValues: {
              ":fname": registration.basicInformation?.fname || "",
              ":lname": registration.basicInformation?.lname || "",
              ":pronouns": registration.basicInformation?.gender || "",
              ":company": registration.basicInformation?.companyName || "",
              ":role": registration.basicInformation?.role || "",
              ":hobby1":
                dynamicResponses["130fac25-e5d7-4fd1-8fd8-d844bfdaef06"] || "",
              ":hobby2":
                dynamicResponses["52a3e21c-e65f-4248-a38d-db93e410fe2c"] || "",
              ":funQuestion1":
                dynamicResponses["3d130254-8f1c-456e-a325-109717ad2bd4"] || "",
              ":funQuestion2":
                dynamicResponses["f535e62d-96ee-4377-a8ac-c7b523d04583"] || "",
              ":linkedIn":
                dynamicResponses["ffcb7fcf-6a24-46a3-bfca-e3dc96b6309f"] || "",
              ":additionalLink":
                dynamicResponses["e164e119-6d47-453b-b215-91837b70e9b7"] || "",
              ":description":
                dynamicResponses["6849bb7f-b8bd-438c-b03b-e046cede378a"] || "",
              ":updatedAt": new Date().getTime()
            }
          };

          // Only update profile picture if it doesn't exist in profile and exists in registration
          if (
            !profile.profilePictureURL &&
            dynamicResponses["1fb1696d-9d90-4e02-9612-3eb9933e6c45"]
          ) {
            updateParams.UpdateExpression +=
              ", profilePictureURL = :profilePictureURL";
            updateParams.ExpressionAttributeValues[":profilePictureURL"] =
              dynamicResponses["1fb1696d-9d90-4e02-9612-3eb9933e6c45"];
          }

          await db.updateDBCustom(updateParams);
          return {
            profileID: profile.profileID,
            action: "synced_from_registration",
            email: profile.id
          };
        }
      })
    );

    return helpers.createResponse(200, {
      message: `Synced ${results.length} partner profiles`,
      results
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: err.message || err });
  }
};
