import { v4 as uuidv4 } from "uuid";
import helpers from "../../lib/handlerHelpers";
import registrationHelpers from "../registrations/helpers.js";
import type {
  RegistrationQuestion,
  RegistrationQuestionWithId,
  SubCheckIn,
} from "./types";

export const QA_CATEGORIES = new Set<string>(["Career", "Tech", "Networking", "General", "Other"]);
export const MAX_QUESTION_LENGTH = 500;
export const MAX_ANSWER_LENGTH = 2000;
export const MAX_SUB_CHECK_INS = 50;
export const MAX_SUB_CHECK_IN_LABEL_LENGTH = 80;

/** Emails that must never reach the public Q&A response. */
const PRIVATE_QA_FIELDS = ["authorId", "updatedBy", "pinnedBy", "upvotedBy"] as const;

export interface QaPatchFields {
  answer?: unknown;
  isHidden?: unknown;
  isPinned?: unknown;
  body?: string;
}

export interface QaUpdateExpression {
  UpdateExpression: string;
  ExpressionAttributeValues: Record<string, any>;
  ExpressionAttributeNames?: Record<string, string>;
}

/** Delegates to registrations/helpers — counts by registration status. */
export const getEventCounts = registrationHelpers.getEventCounts;

/** Ensures every question has a stable questionId (existing IDs kept). */
export function addIdsToRegistrationQuestions(
  registrationQuestions: RegistrationQuestion[],
): RegistrationQuestionWithId[] {
  return registrationQuestions.map((question) => ({
    ...question,
    questionId: question.questionId ?? uuidv4(),
  }));
}

/**
 * Validates an event's sub-check-ins and gives new ones an ID. 
 * Throws a 400 response.
 */
export function normalizeSubCheckIns(raw: unknown): SubCheckIn[] {
  const fail = (message: string) => helpers.createResponse(400, { message });
  if (!Array.isArray(raw)) throw fail("subCheckIns must be an array.");
  if (raw.length > MAX_SUB_CHECK_INS) {
    throw fail(`An event can have up to ${MAX_SUB_CHECK_INS} sub-check-ins.`);
  }

  const ids = new Set<string>();
  return raw.map((item) => {
    const label = typeof item?.label === "string" ? item.label.trim() : "";
    if (!label || label.length > MAX_SUB_CHECK_IN_LABEL_LENGTH) {
      throw fail(`Each sub-check-in needs a name of up to ${MAX_SUB_CHECK_IN_LABEL_LENGTH} characters.`);
    }
    const id = item.id ?? uuidv4();
    if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) throw fail("Invalid sub-check-in ID.");
    if (ids.has(id)) throw fail("Sub-check-in IDs must be unique.");
    ids.add(id);
    return { id, label };
  });
}

/** Validates path params for event routes. Returns id, year, eventIDYear or throws. */
export function validateEventPath(pathParams: Record<string, any> | null) {
  if (!pathParams || !pathParams.id) throw helpers.missingIdQueryResponse("event");
  let id: string;
  try {
    // Decode once so product%2B and product+ resolve to the same event.
    id = decodeURIComponent(pathParams.id);
  } catch {
    throw helpers.createResponse(400, { message: "Invalid URL encoding in event ID" });
  }
  if (!pathParams.year) throw helpers.missingPathParamResponse("event", "year");

  const year = parseInt(pathParams.year, 10);
  if (isNaN(year))
    throw helpers.inputError("Year path parameter must be a number", pathParams);

  return { id, year, eventIDYear: `${id};${year}` };
}

/** Validates a question is a non-empty string within max length. Returns trimmed. */
export function validateQuestionBody(body: unknown, maxLength = MAX_QUESTION_LENGTH) {
  if (typeof body !== "string" || !body.trim()) {
    throw helpers.inputError("Question body is required and must be a non-empty string");
  }
  const trimmed = body.trim();
  if (trimmed.length > maxLength) {
    throw helpers.inputError(`Question body cannot exceed ${maxLength} characters`, {
      length: trimmed.length,
    });
  }
  return trimmed;
}

/** Validates category is in allowed list. Returns category or default. */
export function validateCategory(category?: string) {
  if (category && !QA_CATEGORIES.has(category)) {
    throw helpers.inputError("Invalid category", { category });
  }
  return category || "General";
}

/** Validates an answer is a non-empty string within max length. Returns trimmed. */
export function validateAnswer(answer: unknown, maxLength = MAX_ANSWER_LENGTH) {
  if (typeof answer !== "string" || !answer.trim()) {
    throw helpers.inputError("Answer is required and must be a non-empty string");
  }
  const trimmed = answer.trim();
  if (trimmed.length > maxLength) {
    throw helpers.inputError(`Answer cannot exceed ${maxLength} characters`, {
      length: trimmed.length,
    });
  }
  return trimmed;
}

/** Strips private emails and reduces answeredBy to a display name. */
export function toPublicQuestion(question: Record<string, any>): Record<string, any> {
  const publicQuestion = { ...question };
  for (const field of PRIVATE_QA_FIELDS) delete publicQuestion[field];

  // Keep the API response stable while the table uses the repository's
  // conventional DynamoDB attribute name for the composite event/year key.
  if (typeof publicQuestion["eventID;year"] === "string") {
    publicQuestion.eventIDYear = publicQuestion["eventID;year"];
    delete publicQuestion["eventID;year"];
  }

  // The UI credits whoever answered, so send the name but never the address.
  if (typeof publicQuestion.answeredBy === "string") {
    publicQuestion.answeredBy = publicQuestion.answeredBy.split("@")[0];
  }

  return publicQuestion;
}

/** Builds the DynamoDB SET expression for a Q&A patch. */
export function buildQaUpdateExpression({
  updates,
  email,
  now,
}: {
  updates: QaPatchFields;
  email: string;
  now: string;
}): QaUpdateExpression {
  const setParts = ["updatedAt = :updatedAt", "updatedBy = :updatedBy"];
  const exprValues: Record<string, any> = {
    ":updatedAt": now,
    ":updatedBy": email,
  };
  const exprNames: Record<string, string> = {};

  if (updates.answer !== undefined) {
    setParts.push("answer = :answer", "answeredBy = :answeredBy");
    exprValues[":answer"] = updates.answer;
    exprValues[":answeredBy"] = email;
  }

  if (updates.isHidden !== undefined) {
    setParts.push("isHidden = :isHidden");
    exprValues[":isHidden"] = Boolean(updates.isHidden);
  }

  if (updates.isPinned !== undefined) {
    setParts.push("isPinned = :isPinned");
    exprValues[":isPinned"] = Boolean(updates.isPinned);
    if (updates.isPinned) {
      setParts.push("pinnedBy = :pinnedBy", "pinnedAt = :pinnedAt");
      exprValues[":pinnedBy"] = email;
      exprValues[":pinnedAt"] = now;
    }
  }

  if (updates.body !== undefined) {
    setParts.push("#qbody = :body");
    exprValues[":body"] = updates.body;
    exprNames["#qbody"] = "body";
  }

  return {
    UpdateExpression: `SET ${setParts.join(", ")}`,
    ExpressionAttributeValues: exprValues,
    ...(Object.keys(exprNames).length > 0 && {
      ExpressionAttributeNames: exprNames,
    }),
  };
}

/** Escapes Slack mrkdwn — an unescaped question body can render as a link. */
function escapeSlackText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Builds the Slack message announcing a new Q&A question. Pure — the caller posts it. */
export function buildQaSlackMessage({
  eventName,
  eventId,
  year,
  body,
  category,
}: {
  eventName: string;
  eventId: string;
  year: number;
  body: string;
  category: string;
}) {
  const appUrl =
    process.env.ENVIRONMENT === "PROD"
      ? "https://app.ubcbiztech.com"
      : "https://dev.app.ubcbiztech.com";
  const qaUrl = `${appUrl}/event/${encodeURIComponent(eventId)}/${year}/qa`;

  return {
    // Fallback shown in the notification popup, so it must stand on its own.
    text: `New Q&A question for ${escapeSlackText(eventName)}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*🙋 New Q&A question* · *${escapeSlackText(eventName)}*`,
        },
      },
      {
        // ">>>" quotes every line; a bare ">" would only quote the first.
        type: "section",
        text: { type: "mrkdwn", text: `>>> ${escapeSlackText(body)}` },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Answer in portal", emoji: true },
            url: qaUrl,
          },
        ],
      },
      {
        type: "context",
        elements: [
          { type: "mrkdwn", text: `Category: *${escapeSlackText(category)}*` },
        ],
      },
    ],
  };
}
