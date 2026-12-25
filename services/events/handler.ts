import {
  S3Client,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import { MAX_BATCH_ITEM_COUNT } from "../../constants/dynamodb.js";
import {
  EVENTS_TABLE,
  EVENT_FEEDBACK_TABLE,
  USERS_TABLE,
  USER_REGISTRATIONS_TABLE,
  EVENT_QA_TABLE,
} from "../../constants/tables.js";
import db from "../../lib/db.js";
import { protect, Access, readCaller } from "../../lib/auth";
import helpers from "../../lib/handlerHelpers";
import { postSlackMessage } from "../../lib/slackHelper.js";
import type {
  APIGatewayResponse,
  LambdaHandler,
} from "../../lib/types";
import {
  alphabeticalComparer,
  dateComparer,
  isEmpty,
  isValidEmail,
} from "../../lib/utils.js";
import feedbackHelpers, { isValidationFail } from "./feedbackHelpers.js";
import {
  addIdsToRegistrationQuestions,
  buildQaSlackMessage,
  buildQaUpdateExpression,
  getEventCounts,
  normalizeSubCheckIns,
  toPublicQuestion,
  validateAnswer,
  validateCategory,
  validateEventPath,
  validateQuestionBody,
} from "./helpers";
import type { QaPatchFields } from "./helpers";
import type {
  CreateEventBody,
  CreateThumbnailPicUploadUrlBody,
  EventRecord,
  UpdateEventBody,
} from "./types";

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isApiResponse = (error: unknown): error is APIGatewayResponse =>
  typeof error === "object" && error !== null && "statusCode" in error;

/** Returns 4xx raised by this service as-is; logs anything else and hides it. */
const clientError = (error: unknown): APIGatewayResponse => {
  if (isApiResponse(error) && error.statusCode < 500) return error;
  console.error(error);
  return helpers.createResponse(502, { message: "Internal server error." });
};

const S3 = new S3Client({
  region: "us-west-2"
});

const THUMBNAIL_BUCKET = "biztech-event-images";
const {
  parseFormType,
  ensureDefaultOverallRatingQuestion,
  getFeedbackQuestionsForType,
  isFeedbackEnabledForType,
  normalizeFeedbackQuestions,
  validateFeedbackPayload,
  normalizeText
} = feedbackHelpers;


export const create = protect(Access.ADMIN, async (event) => {
  try {
    const timestamp = new Date().getTime();
    const data = JSON.parse(event.body as string) as CreateEventBody;
    if (data.btxEnabled !== undefined && typeof data.btxEnabled !== "boolean") {
      return helpers.createResponse(400, { message: "btxEnabled must be a boolean." });
    }
    if (data.subCheckIns !== undefined) {
      data.subCheckIns = normalizeSubCheckIns(data.subCheckIns);
    }
    if (data.hasOwnProperty("attendeeFeedbackQuestions") &&
      !Array.isArray(data.attendeeFeedbackQuestions)) {
      return helpers.createResponse(406, {
        message: "attendeeFeedbackQuestions must be an array."
      });
    }
    if (data.hasOwnProperty("partnerFeedbackQuestions") &&
      !Array.isArray(data.partnerFeedbackQuestions)) {
      return helpers.createResponse(406, {
        message: "partnerFeedbackQuestions must be an array."
      });
    }

    const attendeeFeedbackQuestions = Array.isArray(data.attendeeFeedbackQuestions)
      ? data.attendeeFeedbackQuestions
      : [];
    const partnerFeedbackQuestions = Array.isArray(data.partnerFeedbackQuestions)
      ? data.partnerFeedbackQuestions
      : [];

    const attendeeQuestionValidation = normalizeFeedbackQuestions(
      attendeeFeedbackQuestions,
      "attendee"
    );
    if (isValidationFail(attendeeQuestionValidation)) {
      return helpers.createResponse(406, {
        message: attendeeQuestionValidation.error
      });
    }

    const partnerQuestionValidation = normalizeFeedbackQuestions(
      partnerFeedbackQuestions,
      "partner"
    );
    if (isValidationFail(partnerQuestionValidation)) {
      return helpers.createResponse(406, {
        message: partnerQuestionValidation.error
      });
    }

    const normalizedAttendeeQuestions = ensureDefaultOverallRatingQuestion(
      attendeeQuestionValidation.questions
    );
    const normalizedPartnerQuestions = ensureDefaultOverallRatingQuestion(
      partnerQuestionValidation.questions
    );

    const attendeeFeedbackEnabled = Boolean(data.attendeeFeedbackEnabled);
    const partnerFeedbackEnabled = Boolean(data.partnerFeedbackEnabled);
    if (attendeeFeedbackEnabled && normalizedAttendeeQuestions.length === 0) {
      return helpers.createResponse(406, {
        message: "Enable attendee feedback only after adding at least one attendee feedback question."
      });
    }
    if (partnerFeedbackEnabled && normalizedPartnerQuestions.length === 0) {
      return helpers.createResponse(406, {
        message: "Enable partner feedback only after adding at least one partner feedback question."
      });
    }

    helpers.checkPayloadProps(data, {
      id: {
        required: true
      },
      year: {
        required: true,
        type: "number"
      },
      capac: {
        required: true,
        type: "number"
      }
    });

    const existingEvent = await db.getOne(data.id, EVENTS_TABLE, {
      year: data.year
    });
    if (!isEmpty(existingEvent))
      throw helpers.duplicateResponse("event id and year", data);
    const item: EventRecord = {
      id: data.id,
      year: data.year,
      ename: data.ename,
      btxEnabled: data.btxEnabled,
      description: data.description,
      partnerDescription: data.partnerDescription,
      startDate: data.startDate,
      endDate: data.endDate,
      deadline: data.deadline,
      capac: data.capac,
      facebookUrl: data.facebookUrl,
      imageUrl: data.imageUrl,
      elocation: data.elocation,
      longitude: data.longitude,
      latitude: data.latitude,
      pricing: data.pricing,
      registrationFormKey: data.registrationFormKey,
      partnerRegistrationFormKey: data.partnerRegistrationFormKey,
      createdAt: timestamp,
      updatedAt: timestamp,
      requiredTextFields: data.requiredTextFields,
      unrequiredTextFields: data.unrequiredTextFields,
      requiredSelectFields: data.requiredSelectFields,
      unrequiredSelectFields: data.unrequiredSelectFields,
      requiredCheckBoxFields: data.requiredCheckBoxFields,
      unrequiredCheckBoxFields: data.unrequiredCheckBoxFields,
      isPublished: data.isPublished,
      feedback: data.feedback,
      isApplicationBased: data.isApplicationBased,
      nonBizTechAllowed: data.nonBizTechAllowed,
      eventPage: data.eventPage,
      subCheckIns: data.subCheckIns,
      attendeeFeedbackEnabled,
      partnerFeedbackEnabled,
      attendeeFeedbackQuestions: normalizedAttendeeQuestions,
      partnerFeedbackQuestions: normalizedPartnerQuestions
    };

    if (Array.isArray(data.registrationQuestions)) {
      item.registrationQuestions = addIdsToRegistrationQuestions(
        data.registrationQuestions
      );
    }

    if (Array.isArray(data.partnerRegistrationQuestions)) {
      item.partnerRegistrationQuestions = addIdsToRegistrationQuestions(
        data.partnerRegistrationQuestions
      );
    }

    const res = await db.create(item, EVENTS_TABLE);

    const response = helpers.createResponse(201, {
      message: `Created event with id ${data.id} for the year ${data.year}!`,
      response: res,
      item
    });

    return response;
  } catch (err) {
    if (isApiResponse(err)) return err;
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
}) as LambdaHandler;

// DELETE /events/{id}/{year}
export const del = protect(Access.ADMIN, async (event) => {
  try {
    const { id, year } = validateEventPath(event.pathParameters ?? null);

    const existingEvent = await db.getOne(id, EVENTS_TABLE, {
      year
    });
    if (isEmpty(existingEvent)) throw helpers.notFoundResponse("event", id);
    const res = await db.deleteOne(id, EVENTS_TABLE, {
      year
    });

    const response = helpers.createResponse(200, {
      message: `Deleted event with id '${id}' for the year ${year}!`,
      response: res
    });

    return response;
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
}) as LambdaHandler;

export const getAll: LambdaHandler = async (event, ctx) => {
  try {
    // Set context callbackWaitsForEmptyEventLoop to false to prevent Lambda from waiting
    ctx.callbackWaitsForEmptyEventLoop = false;

    // scan using the GSI
    let events = await db.scan(EVENTS_TABLE, {
    }, "event-overview");

    // Filter by ID if provided
    if (
      event &&
      event.queryStringParameters &&
      event.queryStringParameters.hasOwnProperty("id")
    ) {
      const filterId = event.queryStringParameters.id;
      events = events.filter((eventItem) => eventItem.id === filterId);
    }

    // sort by startDate
    events.sort(alphabeticalComparer("startDate"));

    const response = helpers.createResponse(200, events);
    return response;
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
};

// PATCH events/{id}/{year}
export const update = protect(Access.ADMIN, async (event) => {
  try {
    const { id, year } = validateEventPath(event.pathParameters ?? null);

    const existingEvent = await db.getOne(id, EVENTS_TABLE, {
      year
    }) as EventRecord | null;
    if (!existingEvent || isEmpty(existingEvent))
      throw helpers.notFoundResponse("event", id, year);
    const data = JSON.parse(event.body as string) as UpdateEventBody;
    if (data.btxEnabled !== undefined && typeof data.btxEnabled !== "boolean") {
      return helpers.createResponse(400, { message: "btxEnabled must be a boolean." });
    }
    if (data.subCheckIns !== undefined) {
      data.subCheckIns = normalizeSubCheckIns(data.subCheckIns);
    }
    if (data.hasOwnProperty("attendeeFeedbackQuestions") &&
      !Array.isArray(data.attendeeFeedbackQuestions)) {
      return helpers.createResponse(406, {
        message: "attendeeFeedbackQuestions must be an array."
      });
    }
    if (data.hasOwnProperty("partnerFeedbackQuestions") &&
      !Array.isArray(data.partnerFeedbackQuestions)) {
      return helpers.createResponse(406, {
        message: "partnerFeedbackQuestions must be an array."
      });
    }

    if (Array.isArray(data.registrationQuestions)) {
      for (let i = 0; i < data.registrationQuestions.length; i++) {
        if (!data.registrationQuestions[i].questionId) {
          data.registrationQuestions[i] =
            addIdsToRegistrationQuestions([
              data.registrationQuestions[i]
            ])[0];
        }
      }
    }

    if (Array.isArray(data.partnerRegistrationQuestions)) {
      for (let i = 0; i < data.partnerRegistrationQuestions.length; i++) {
        if (!data.partnerRegistrationQuestions[i].questionId) {
          data.partnerRegistrationQuestions[i] =
            addIdsToRegistrationQuestions([
              data.partnerRegistrationQuestions[i]
            ])[0];
        }
      }
    }

    if (Array.isArray(data.partnerFeedbackQuestions)) {
      const partnerQuestionValidation = normalizeFeedbackQuestions(
        data.partnerFeedbackQuestions,
        "partner"
      );
      if (isValidationFail(partnerQuestionValidation)) {
        return helpers.createResponse(406, {
          message: partnerQuestionValidation.error
        });
      }
      data.partnerFeedbackQuestions = ensureDefaultOverallRatingQuestion(
        partnerQuestionValidation.questions
      );
    }

    if (Array.isArray(data.attendeeFeedbackQuestions)) {
      const attendeeQuestionValidation = normalizeFeedbackQuestions(
        data.attendeeFeedbackQuestions,
        "attendee"
      );
      if (isValidationFail(attendeeQuestionValidation)) {
        return helpers.createResponse(406, {
          message: attendeeQuestionValidation.error
        });
      }
      data.attendeeFeedbackQuestions = ensureDefaultOverallRatingQuestion(
        attendeeQuestionValidation.questions
      );
    }

    const resolvedAttendeeFeedbackEnabled = data.hasOwnProperty("attendeeFeedbackEnabled")
      ? Boolean(data.attendeeFeedbackEnabled)
      : Boolean(existingEvent.attendeeFeedbackEnabled);
    const resolvedPartnerFeedbackEnabled = data.hasOwnProperty("partnerFeedbackEnabled")
      ? Boolean(data.partnerFeedbackEnabled)
      : Boolean(existingEvent.partnerFeedbackEnabled);

    const resolvedAttendeeQuestions = ensureDefaultOverallRatingQuestion(
      data.hasOwnProperty("attendeeFeedbackQuestions")
        ? data.attendeeFeedbackQuestions
        : Array.isArray(existingEvent.attendeeFeedbackQuestions)
          ? existingEvent.attendeeFeedbackQuestions
          : []
    );

    const resolvedPartnerQuestions = ensureDefaultOverallRatingQuestion(
      data.hasOwnProperty("partnerFeedbackQuestions")
        ? data.partnerFeedbackQuestions
        : Array.isArray(existingEvent.partnerFeedbackQuestions)
          ? existingEvent.partnerFeedbackQuestions
          : []
    );

    data.attendeeFeedbackQuestions = resolvedAttendeeQuestions;
    data.partnerFeedbackQuestions = resolvedPartnerQuestions;

    if (resolvedAttendeeFeedbackEnabled && resolvedAttendeeQuestions.length === 0) {
      return helpers.createResponse(406, {
        message: "Enable attendee feedback only after adding at least one attendee feedback question."
      });
    }

    if (resolvedPartnerFeedbackEnabled && resolvedPartnerQuestions.length === 0) {
      return helpers.createResponse(406, {
        message: "Enable partner feedback only after adding at least one partner feedback question."
      });
    }
    const {
      updateExpression,
      expressionAttributeValues,
      expressionAttributeNames
    } = db.createUpdateExpression(data);

    // construct the param object
    let params = {
      Key: {
        id,
        year
      },
      TableName:
        EVENTS_TABLE + (process.env.ENVIRONMENT ? process.env.ENVIRONMENT : ""),
      ExpressionAttributeValues: expressionAttributeValues,
      ExpressionAttributeNames: {
        ...expressionAttributeNames,
        "#vyear": "year"
      },
      UpdateExpression: updateExpression,
      ReturnValues: "UPDATED_NEW",
      ConditionExpression: "attribute_exists(id) and attribute_exists(#vyear)"
    };

    const res = await db.updateDBCustom(params);

    const response = helpers.createResponse(200, {
      message: `Updated event with id ${id} and year ${year}!`,
      response: res
    });

    return response;
  } catch (err) {
    if (isApiResponse(err)) return err;
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
}) as LambdaHandler;

// POST events/event-thumbnail-upload-url/{id}/{year}
export const createThumbnailPicUploadUrl = protect(Access.ADMIN, async (event) => {
  try {
    const data = JSON.parse(event.body as string) as CreateThumbnailPicUploadUrlBody;
    helpers.checkPayloadProps(data, {
      fileType: {
        required: true,
        type: "string"
      },
      fileName: {
        required: true,
        type: "string"
      },
      prefix: {
        required: true,
        type: "string"
      },
      eventId: {
        required: true,
        type: "string"
      },
    });

    const {fileType, fileName, prefix, eventId } = data;

    if (!fileType || !fileName) {
      const res = helpers.createResponse(400, {
        message: "Missing fileType or fileName"
      });
      return res;
    }

    if (!fileType.startsWith("image/")) {
      const res = helpers.createResponse(400, {
        message: "Only image uploads are allowed"
      });
      return res;
    }

    const safeExt = (fileName.split(".").pop() || "jpg")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");

    const folder =
      prefix === "original" || prefix === "optimized" ? prefix : "optimized";

    const key = `event-thumbnails/${eventId}/${folder}/${Date.now()}.${
      safeExt || "jpg"
    }`;

    // ?
    const putCmd = new PutObjectCommand({
      Bucket: THUMBNAIL_BUCKET,
      Key: key,
      ContentType: fileType,
      CacheControl: "public, max-age=31536000, immutable"
    });

    const uploadUrl = await getSignedUrl(S3, putCmd, {
      expiresIn: 60
    });
    const publicUrl = `https://${THUMBNAIL_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;

    const res = helpers.createResponse(200, {
      uploadUrl,
      key,
      publicUrl
    });
    return res;
  } catch (err) {
    console.error("createThumbnail error", err);
    const res = helpers.createResponse(500, {
      message: "Failed to get upload URL"
    });
    return res;
  }
}) as LambdaHandler;

// GET events/{id}/{year}
export const get: LambdaHandler = async (event) => {
  try {
    const { id, year, eventIDYear } = validateEventPath(event.pathParameters);

    const queryString = event.queryStringParameters;

    //TODO: fix the else-if conditions
    // if both count and users are true, throw error
    if (
      queryString &&
      queryString.count === "true" &&
      queryString.users === "true"
    ) {
      throw helpers.createResponse(406, {
        message: "Only one true parameter is permissible at a time"
      });
    } else if (queryString && queryString.count === "true") {
      // return counts
      const counts = await getEventCounts(id,year);

      const response = helpers.createResponse(200, counts);
      return response;
    } else if (queryString && queryString.users === "true") {
      // Keep the base route public, but require an admin for the user dump.
      if (!readCaller(event)?.isAdmin) {
        return helpers.createResponse(403, {
          message: "Admin access required"
        });
      }

      let registrationList = [];

      try {
        const filters = {
          FilterExpression: "#idyear = :query",
          ExpressionAttributeNames: {
            "#idyear": "eventID;year"
          },
          ExpressionAttributeValues: {
            ":query": eventIDYear
          }
        };

        registrationList = await db.scan(USER_REGISTRATIONS_TABLE, filters);
      } catch (err) {
        throw helpers.createResponse(500, {
          message: "Unable to scan registration table."
        });
      }
      let keysForRequest = registrationList.map((registrationObj) => ({
        id: registrationObj.id as string,
      }));

      console.log("Keys:", keysForRequest);

      let keyBatches = [];

      while (keysForRequest.length > 0) {
        keyBatches.push(keysForRequest.splice(0, MAX_BATCH_ITEM_COUNT));
      }

      const result = await Promise.all(
        keyBatches.map((batch) =>
          db.batchGet(
            batch,
            USERS_TABLE +
              (process.env.ENVIRONMENT ? process.env.ENVIRONMENT : "")
          )
        )
      );

      const usersTableName = `${USERS_TABLE}${
        process.env.ENVIRONMENT ? process.env.ENVIRONMENT : ""
      }`;
      const flattenResults = result.flatMap((batchResult) => {
        const responses = (batchResult as { Responses?: Record<string, unknown[]> })
          .Responses;
        return responses?.[usersTableName] ?? [];
      }) as Record<string, unknown>[];

      const resultsWithRegistrationStatus = flattenResults.map((item) => {
        const registrationObj = registrationList.filter(
          (registrationObject) => {
            return registrationObject.id === item.id;
          }
        );

        if (registrationObj[0])
          item.registrationStatus = registrationObj[0].registrationStatus;
        else item.registrationStatus = "";
        return item;
      });

      resultsWithRegistrationStatus.sort(alphabeticalComparer("lname"));
      const response = helpers.createResponse(
        200,
        resultsWithRegistrationStatus
      );
      return response;
    } else {
      // if none of the optional params are true, then return the event
      const event = await db.getOne(id, EVENTS_TABLE, {
        year
      });

      if (isEmpty(event)) throw helpers.notFoundResponse("event", id, year);

      const response = helpers.createResponse(200, event);
      return response;
    }
  } catch (err) {
    console.error(err);

    if (
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      "headers" in err
    ) {
      return err as APIGatewayResponse;
    }

    return helpers.createResponse(502, { message: errorMessage(err) });
  }
};

// GET events/{id}/{year}/feedback/{formType}
export const getFeedbackForm: LambdaHandler = async (event) => {
  try {
    const { id, year } = validateEventPath(event.pathParameters);
    const formType = parseFormType(event.pathParameters?.formType);
    if (!formType) {
      return helpers.createResponse(400, {
        message: "Feedback formType must be either 'attendee' or 'partner'."
      });
    }

    const eventItem = (await db.getOne(id, EVENTS_TABLE, {
      year,
    })) as EventRecord | null;

    if (isEmpty(eventItem)) throw helpers.notFoundResponse("event", id, year);

    const eventRecord = eventItem as EventRecord;
    const feedbackQuestions = getFeedbackQuestionsForType(eventRecord, formType);
    const enabled = isFeedbackEnabledForType(eventRecord, formType);

    return helpers.createResponse(200, {
      event: {
        id: eventRecord.id,
        year: eventRecord.year,
        ename: eventRecord.ename,
        description: eventRecord.description,
        partnerDescription: eventRecord.partnerDescription,
        imageUrl: eventRecord.imageUrl,
        endDate: eventRecord.endDate,
        isCompleted: eventRecord.isCompleted,
      },
      formType,
      enabled,
      feedbackQuestions
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
};

// POST events/{id}/{year}/feedback/{formType}
export const submitFeedback = protect(Access.PUBLIC, async (event) => {
  try {
    const { id, year } = validateEventPath(event.pathParameters);
    const formType = parseFormType(event.pathParameters?.formType);
    if (!formType) {
      return helpers.createResponse(400, {
        message: "Feedback formType must be either 'attendee' or 'partner'."
      });
    }

    const data = JSON.parse(event.body || "{}");
    const eventItem = await db.getOne(id, EVENTS_TABLE, {
      year
    });
    if (isEmpty(eventItem)) throw helpers.notFoundResponse("event", id, year);

    if (!isFeedbackEnabledForType(eventItem, formType)) {
      return helpers.createResponse(403, {
        message: `The ${formType} feedback form is not enabled for this event.`
      });
    }

    const feedbackQuestions = getFeedbackQuestionsForType(eventItem, formType);
    if (!feedbackQuestions.length) {
      return helpers.createResponse(406, {
        message: `No ${formType} feedback questions are configured for this event.`
      });
    }

    const validation = validateFeedbackPayload(
      feedbackQuestions,
      data.responses ?? {},
    );
    if (isValidationFail(validation)) {
      return helpers.createResponse(406, {
        message: validation.error
      });
    }

    const respondentName = normalizeText(data.respondentName);
    if (respondentName.length > 120) {
      return helpers.createResponse(406, {
        message: "respondentName cannot exceed 120 characters."
      });
    }

    // Public feedback collects contact details, not a verified account identity.
    const respondentEmail = normalizeText(data.respondentEmail).toLowerCase();
    if (respondentEmail && !isValidEmail(respondentEmail)) {
      return helpers.createResponse(406, {
        message: "respondentEmail must be a valid email address."
      });
    }

    const submittedAt = Date.now();
    const feedbackItem = {
      id: uuidv4(),
      eventID: id,
      year,
      formType,
      eventIDYear: `${id};${year}`,
      eventFormKey: `${id};${year};${formType}`,
      submittedAt,
      responses: validation.responses,
      respondentName: respondentName || undefined,
      respondentEmail: respondentEmail || undefined,
      createdAt: submittedAt,
      updatedAt: submittedAt
    };

    await db.put(feedbackItem, EVENT_FEEDBACK_TABLE, true);

    return helpers.createResponse(201, {
      message: "Feedback submitted successfully.",
      id: feedbackItem.id
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
}) as LambdaHandler;

// GET events/{id}/{year}/feedback/{formType}/submissions
export const getFeedbackSubmissions = protect(Access.ADMIN, async (event) => {
  try {
    const { id, year } = validateEventPath(event.pathParameters ?? null);
    const formType = parseFormType(event.pathParameters?.formType);
    if (!formType) {
      return helpers.createResponse(400, {
        message: "Feedback formType must be either 'attendee' or 'partner'."
      });
    }

    const existingEvent = await db.getOne(id, EVENTS_TABLE, { year });
    if (isEmpty(existingEvent))
      throw helpers.notFoundResponse("event", id, year);

    const eventFormKey = `${id};${year};${formType}`;
    const submissions = await db.query(
      EVENT_FEEDBACK_TABLE,
      "event-form-query",
      {
        expression: "#eventFormKey = :eventFormKey",
        expressionNames: {
          "#eventFormKey": "eventFormKey"
        },
        expressionValues: {
          ":eventFormKey": eventFormKey
        }
      }
    );

    const sortedSubmissions = submissions
      .slice()
      .sort(
        (a, b) =>
          Number((b as { submittedAt?: number }).submittedAt ?? 0) -
          Number((a as { submittedAt?: number }).submittedAt ?? 0),
      );

    return helpers.createResponse(200, {
      count: sortedSubmissions.length,
      submissions: sortedSubmissions
    });
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
}) as LambdaHandler;

// GET events/getActiveEvent
export const getActiveEvent: LambdaHandler = async () => {
  try {
    // already now by default
    const nowISO = new Date().toISOString();

    const filters = {
      FilterExpression: "startDate <= :now AND endDate >= :now",
      ExpressionAttributeValues: {
        ":now": nowISO
      }
    };

    let events = await db.scan(EVENTS_TABLE, filters, "event-overview");

    events.sort(dateComparer("startDate"));
    const activeEvent = events.length > 0 ? events[0] : null;

    const response = helpers.createResponse(
      200,
      activeEvent
    );
    return response;
  } catch (err) {
    console.error(err);
    return helpers.createResponse(500, { message: errorMessage(err) });
  }
};

// POST events/{id}/{year}/qa
export const qaCreate = protect(Access.USER, async (event) => {
  try {
    const email = event.auth!.email;

    const { id, year, eventIDYear } = validateEventPath(event.pathParameters ?? null);
    const data = JSON.parse(event.body || "{}");
    const body = validateQuestionBody(data.body);

    const existingEvent = await db.getOne(id, EVENTS_TABLE, { year });
    if (isEmpty(existingEvent))
      throw helpers.createResponse(404, { message: "Event not found." });

    const now = new Date().toISOString();
    const questionId = uuidv4();
    const item = {
      ["eventID;year"]: eventIDYear,
      questionId,
      body,
      isHidden: false,
      isPinned: false,
      upvotes: 0,
      category: validateCategory(data.category),
      // Stored so admins can moderate; stripped by toPublicQuestion on every read.
      authorId: email,
      createdAt: now,
      updatedAt: now
    };

    await db.put(item, EVENT_QA_TABLE, true);

    // Best-effort: a Slack outage must never fail a question submission.
    try {
      await postSlackMessage({
        channel: process.env.SLACK_QA_CHANNEL_ID,
        ...buildQaSlackMessage({
          eventName: existingEvent?.ename || id,
          eventId: id,
          year,
          body,
          category: item.category
        })
      });
    } catch (err) {
      console.error("Failed to post Q&A question to Slack:", err);
    }

    return helpers.createResponse(201, {
      message: "Question submitted successfully.",
      questionId
    });
  } catch (err) {
    return clientError(err);
  }
}) as LambdaHandler;

// GET events/{id}/{year}/qa
export const qaGetAll: LambdaHandler = async (event) => {
  try {
    const { eventIDYear } = validateEventPath(event.pathParameters);
    const questions = await db.query(
      EVENT_QA_TABLE,
      null,
      {
        expression: "#eventIDYear = :pk",
        expressionNames: { "#eventIDYear": "eventID;year" },
        expressionValues: { ":pk": eventIDYear }
      }
    );

    // This route has no authorizer — strip author and admin emails before responding.
    const sorted = questions
      .map((q: any) => toPublicQuestion(q))
      .sort(
        (a: any, b: any) =>
          Number(b.isPinned) - Number(a.isPinned) ||
          (b.upvotes ?? 0) - (a.upvotes ?? 0)
      );

    return helpers.createResponse(200, sorted);
  } catch (err) {
    return clientError(err);
  }
};

// POST events/{id}/{year}/qa/{questionId}/upvote
export const qaUpvote = protect(Access.USER, async (event) => {
  try {
    const email = event.auth!.email;

    const { eventIDYear } = validateEventPath(event.pathParameters ?? null);
    if (!event.pathParameters?.questionId)
      throw helpers.missingPathParamResponse("qa question", "questionId");

    // upvotedBy is a set of voter emails; the condition makes upvotes idempotent per user.
    const res = await db.updateDBCustom({
      TableName: EVENT_QA_TABLE + (process.env.ENVIRONMENT || ""),
      Key: {
        ["eventID;year"]: eventIDYear,
        questionId: event.pathParameters.questionId
      },
      UpdateExpression:
        "SET upvotes = if_not_exists(upvotes, :zero) + :inc, updatedAt = :now ADD upvotedBy :voter",
      ExpressionAttributeNames: { "#eventIDYear": "eventID;year" },
      ExpressionAttributeValues: {
        ":zero": 0,
        ":inc": 1,
        ":now": new Date().toISOString(),
        ":voter": new Set([email]),
        ":email": email
      },
      ConditionExpression:
        "attribute_exists(#eventIDYear) AND (attribute_not_exists(upvotedBy) OR NOT contains(upvotedBy, :email))",
      ReturnValues: "UPDATED_NEW" as const
    });

    return helpers.createResponse(200, {
      message: "Upvoted.",
      upvotes: (res as any).Attributes?.upvotes
    });
  } catch (err) {
    if ((err as { type?: string })?.type === "ConditionalCheckFailedException")
      return helpers.createResponse(409, {
        message: "You have already upvoted this question."
      });
    return clientError(err);
  }
}) as LambdaHandler;

// PATCH events/{id}/{year}/qa/{questionId}
export const qaPatch = protect(Access.ADMIN, async (event) => {
  try {
    const email = event.auth!.email;

    const { eventIDYear } = validateEventPath(event.pathParameters ?? null);
    if (!event.pathParameters?.questionId)
      throw helpers.missingPathParamResponse("qa question", "questionId");

    const data = JSON.parse(event.body || "{}");
    const { answer, isHidden, isPinned, body } = data;

    if ([answer, isHidden, isPinned, body].every((value) => value === undefined)) {
      throw helpers.inputError("No patchable fields provided");
    }

    const updates: QaPatchFields = { isHidden, isPinned };
    if (answer !== undefined) updates.answer = validateAnswer(answer);
    if (body !== undefined) updates.body = validateQuestionBody(body);

    const now = new Date().toISOString();
    const updateExpression = buildQaUpdateExpression({ updates, email, now });
    const res = await db.updateDBCustom({
      TableName: EVENT_QA_TABLE + (process.env.ENVIRONMENT || ""),
      Key: {
        ["eventID;year"]: eventIDYear,
        questionId: event.pathParameters.questionId
      },
      ...updateExpression,
      ExpressionAttributeNames: {
        ...updateExpression.ExpressionAttributeNames,
        "#eventIDYear": "eventID;year"
      },
      ConditionExpression: "attribute_exists(#eventIDYear)",
      ReturnValues: "ALL_NEW" as const
    });

    return helpers.createResponse(200, {
      message: "Question updated.",
      question: toPublicQuestion((res as any).Attributes || {})
    });
  } catch (err) {
    if ((err as { type?: string })?.type === "ConditionalCheckFailedException")
      return helpers.createResponse(404, { message: "Question not found." });
    return clientError(err);
  }
}) as LambdaHandler;
