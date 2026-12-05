import humanId from "human-id";
import {
  MEMBERS_TABLE,
  PROFILES_TABLE,
  USERS_TABLE
} from "../../constants/tables.js";
import db from "../../lib/db.js";
import helpers from "../../lib/handlerHelpers.js";
import {
  MUTABLE_PROFILE_ATTRIBUTES,
  PRIVATE_PROFILE_ATTRIBUTES,
  PROFILE_TYPES,
  TYPES
} from "./constants.js";
import { guardProfilePhone } from "./contact.js";

const PROFILE_VIEWABLE_MAP = {
  fname: true,
  lname: true,
  pronouns: true,
  major: true,
  year: true,
  profileType: true,
  hobby1: false,
  hobby2: false,
  funQuestion1: false,
  funQuestion2: false,
  linkedIn: true,
  profilePictureURL: true,
  additionalLink: true,
  resumeURL: false,
  description: true,
  company: true,
  position: true
};

const buildProfileItem = (
  profileID,
  profileType,
  memberData,
  timestamp = Date.now()
) => ({
  compositeID: `PROFILE#${profileID}`,
  type: TYPES.PROFILE,
  profileID,
  fname: memberData.firstName,
  lname: memberData.lastName,
  pronouns: memberData.pronouns || "",
  major: memberData.major,
  year: memberData.year,
  hobby1: "",
  hobby2: "",
  funQuestion1: "",
  funQuestion2: "",
  linkedIn: memberData.linkedIn || "",
  profilePictureURL: "",
  additionalLink: "",
  resumeURL: "",
  description: "",
  createdAt: timestamp,
  updatedAt: timestamp,
  profileType,
  viewableMap: PROFILE_VIEWABLE_MAP
});

const text = (value) => (typeof value === "string" ? value.trim() : "");

// Event forms send year codes; profiles store the onboarding labels.
const EVENT_YEAR_LABELS = {
  year1: "1st Year",
  year2: "2nd Year",
  year3: "3rd Year",
  year4: "4th Year",
  "year5+": "5+ Year",
  notApplicable: "Other"
};

/**
 * Builds a profile for someone who registered for an event before onboarding.
 * It only holds what the registration form collected; onboarding fills in the
 * rest later because the caller does not touch the user's onboardingYear.
 */
export function buildEventProfile(email, basicInformation = {}, privateFields = {}) {
  const profileType = email.endsWith("@ubcbiztech.com")
    ? PROFILE_TYPES.EXEC
    : PROFILE_TYPES.ATTENDEE;
  return {
    ...buildProfileItem(humanId(), profileType, {
      firstName: text(basicInformation.fname),
      lastName: text(basicInformation.lname),
      pronouns: text(basicInformation.gender),
      major: text(basicInformation.major),
      year: EVENT_YEAR_LABELS[basicInformation.year] ?? text(basicInformation.year)
    }),
    ...privateFields
  };
}

export async function createProfile(
  email,
  profileType,
  onboardingData = null,
  privateFields = {}
) {
  const [memberData, userData] = await Promise.all([
    onboardingData
      ? Promise.resolve(onboardingData)
      : db.getOne(email, MEMBERS_TABLE),
    db.getOne(email, USERS_TABLE)
  ]);

  if (!memberData) {
    throw helpers.notFoundResponse("member", email);
  }

  if (!userData) {
    throw helpers.notFoundResponse("user", email);
  }

  if (userData.profileID) {
    throw helpers.duplicateResponse("Profile", email);
  }

  // Generate profileID
  const profileID = humanId();

  // Map registration data to profile schema
  const timestamp = new Date().getTime();
  const profile = {
    ...buildProfileItem(profileID, profileType, memberData, timestamp),
    ...privateFields
  };

  const updateParams = {
    UpdateExpression: "set profileID = :profileID, updatedAt = :updatedAt",
    ExpressionAttributeValues: {
      ":profileID": profileID,
      ":updatedAt": timestamp
    },
    ConditionExpression:
      "attribute_exists(id) AND attribute_not_exists(profileID)"
  };

  await db.writeMultiple([
    {
      Put: {
        TableName: PROFILES_TABLE,
        Item: profile,
        ConditionExpression: "attribute_not_exists(compositeID)"
      }
    },
    {
      Update: {
        ...updateParams,
        TableName: USERS_TABLE,
        Key: {
          id: email
        }
      }
    }
  ]);

  return helpers.createResponse(201, {
    message: `Created profile for ${email}`,
    profile: withoutResumeStorageKey(profile)
  });
}

export function buildProfileUpsertParams(
  profileID,
  memberData,
  profileType,
  timestamp = Date.now()
) {
  // Some migrated users have a profileID but no corresponding profile row.
  // Preserve customized fields on existing profiles while supplying a complete
  // default record when DynamoDB creates the missing item during this update.
  const profile = buildProfileItem(
    profileID,
    profileType,
    memberData,
    timestamp
  );
  // Only fields the caller actually supplied overwrite an existing profile.
  // buildProfileItem defaults absent pronouns/linkedIn to "", so checking the
  // built item alone would clobber existing values (e.g. on membership grant).
  const profileKeyToSource = {
    fname: "firstName",
    lname: "lastName",
    pronouns: "pronouns",
    major: "major",
    year: "year",
    linkedIn: "linkedIn"
  };
  const updateExpressions = [];
  const expressionAttributeNames = {};
  const expressionAttributeValues = {};

  Object.entries(profile).forEach(([key, value]) => {
    if (key === "compositeID" || key === "type" || value === undefined) return;

    const sourceKey = profileKeyToSource[key];
    const wasProvided =
      key === "updatedAt" ||
      (sourceKey !== undefined && memberData[sourceKey] !== undefined);

    const nameKey = `#${key}`;
    const valueKey = `:${key}`;
    expressionAttributeNames[nameKey] = key;
    expressionAttributeValues[valueKey] = value;
    updateExpressions.push(
      wasProvided
        ? `${nameKey} = ${valueKey}`
        : `${nameKey} = if_not_exists(${nameKey}, ${valueKey})`
    );
  });

  return {
    Key: {
      compositeID: `PROFILE#${profileID}`,
      type: TYPES.PROFILE
    },
    TableName: PROFILES_TABLE + (process.env.ENVIRONMENT || ""),
    UpdateExpression: `SET ${updateExpressions.join(", ")}`,
    ExpressionAttributeNames: expressionAttributeNames,
    ExpressionAttributeValues: expressionAttributeValues,
    ReturnValues: "ALL_NEW",
    ConditionExpression:
      "attribute_not_exists(#profileID) OR #profileID = :profileID"
  };
}

export async function updateProfileFromMembershipData(
  profileID,
  memberData,
  profileType,
  privateFields = {},
  previousProfile
) {
  const profileFields = {
    firstName: "fname",
    lastName: "lname",
    pronouns: "pronouns",
    major: "major",
    year: "year",
    linkedIn: "linkedIn"
  };

  const normalizedMemberData = {};
  Object.keys(profileFields).forEach((sourceKey) => {
    if (memberData[sourceKey] !== undefined && memberData[sourceKey] !== null) {
      normalizedMemberData[sourceKey] = memberData[sourceKey];
    }
  });

  const params = buildProfileUpsertParams(
    profileID,
    normalizedMemberData,
    profileType
  );
  for (const [key, value] of Object.entries(privateFields)) {
    params.ExpressionAttributeNames[`#${key}`] = key;
    params.ExpressionAttributeValues[`:${key}`] = value;
    params.UpdateExpression += `, #${key} = :${key}`;
  }
  if (previousProfile) {
    params.ConditionExpression = `(${params.ConditionExpression})`;
    guardProfilePhone(params, previousProfile);
  }
  return db.updateDBCustom(params);
}

export function filterPublicProfileFields(profile) {
  const publicFields = {};
  const map = profile.viewableMap || {};

  for (const key of Object.keys(profile)) {
    if (map[key] && !Object.hasOwn(PRIVATE_PROFILE_ATTRIBUTES, key)) {
      publicFields[key] = profile[key];
    }
  }

  return publicFields;
}

export function withoutResumeStorageKey({ resume, ...profile }) {
  return resume ? { ...profile, resume: { fileName: resume.fileName } } : profile;
}

/**
 * Builds dynamic update parameters for profile updates
 * @param {string} compositeID - The composeID for the profile string
 * @param {Object} updateData - The data to update (valid attributes from MUTABLE_PROFILE_ATTRIBUTES)
 * @param {Object} viewableMap - The viewable map to update
 * @param {string} tableName - The DynamoDB table name
 * @param {number} timestamp - The update timestamp
 * @returns {Object} DynamoDB update parameters
 */
export const buildProfileUpdateParams = (
  compositeID,
  updateData = {},
  viewableMap,
  tableName,
  timestamp
) => {
  const updateExpressions = [];
  const expressionAttributeValues = {};
  const expressionAttributeNames = {};

  // Add timestamp to updates
  updateExpressions.push("#updatedAt = :updatedAt");
  expressionAttributeValues[":updatedAt"] = timestamp;
  expressionAttributeNames["#updatedAt"] = "updatedAt";

  // Process valid mutable attributes
  Object.keys(updateData).forEach((key) => {
    if (
      Object.hasOwn(MUTABLE_PROFILE_ATTRIBUTES, key) ||
      Object.hasOwn(PRIVATE_PROFILE_ATTRIBUTES, key)
    ) {
      const attrName = `#${key}`;
      const attrValue = `:${key}`;

      updateExpressions.push(`${attrName} = ${attrValue}`);
      expressionAttributeValues[attrValue] = updateData[key];
      expressionAttributeNames[attrName] = key;
    }
  });

  // Add viewableMap update if provided
  if (viewableMap !== null) {
    updateExpressions.push("#viewableMap = :viewableMap");
    expressionAttributeValues[":viewableMap"] = viewableMap;
    expressionAttributeNames["#viewableMap"] = "viewableMap";
  }

  return {
    Key: {
      compositeID,
      type: TYPES.PROFILE
    },
    TableName: tableName + (process.env.ENVIRONMENT || ""),
    UpdateExpression: `SET ${updateExpressions.join(", ")}`,
    ExpressionAttributeValues: expressionAttributeValues,
    ExpressionAttributeNames: expressionAttributeNames,
    ReturnValues: "UPDATED_NEW"
  };
};
