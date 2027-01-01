import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import {
  COFFEE_CHAT_SLOTS_TABLE,
  EVENTS_TABLE
} from "../../constants/tables";
import {
  fail,
  getEventKey,
  handle,
  isConditionalFailure,
  parseBody,
  parseSlotRowKey,
  queryAll,
  table
} from "./helpers";
import type { CoffeeChatConfig, Slot } from "./types";

const validateConfig = (body: Partial<CoffeeChatConfig>): CoffeeChatConfig => {
  if (typeof body.requestsOpen !== "boolean" || !Array.isArray(body.slots)) {
    throw fail(406, "INVALID_BODY", "requestsOpen and slots are required");
  }
  const seen = new Set<string>();
  const slots: Slot[] = body.slots.map((s) => {
    const valid =
      typeof s?.slotID === "string" &&
      s.slotID.length > 0 &&
      !s.slotID.includes("#") &&
      Number.isFinite(s.startTime) &&
      Number.isFinite(s.endTime) &&
      s.startTime < s.endTime &&
      typeof s.location === "string";
    if (!valid) {
      throw fail(406, "INVALID_SLOT", `Invalid slot ${JSON.stringify(s)}`);
    }
    if (seen.has(s.slotID)) {
      throw fail(406, "INVALID_SLOT", `Duplicate slotID ${s.slotID}`);
    }
    seen.add(s.slotID);
    return {
      slotID: s.slotID,
      startTime: s.startTime,
      endTime: s.endTime,
      location: s.location
    };
  });
  return { requestsOpen: body.requestsOpen, slots };
};

export const updateConfig = protect(
  Access.ADMIN,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const config = validateConfig(parseBody<Partial<CoffeeChatConfig>>(event));

    // A slot can't be removed while someone has a chat booked in it.
    const kept = new Set(config.slots.map((s) => s.slotID));
    const booked = await queryAll<Record<string, string>>({
      TableName: table(COFFEE_CHAT_SLOTS_TABLE),
      KeyConditionExpression: "#pk = :pk",
      FilterExpression: "#status = :booked",
      ExpressionAttributeNames: { "#pk": "eventID;year", "#status": "status" },
      ExpressionAttributeValues: { ":pk": eventKey.key, ":booked": "booked" }
    });
    const inUse = booked
      .map((row) => parseSlotRowKey(row["profileID#slotID"]).slotID)
      .filter((slotID) => !kept.has(slotID));
    if (inUse.length) {
      throw fail(
        409,
        "SLOT_IN_USE",
        `Cancel the booked chats in ${[...new Set(inUse)].join(", ")} first`
      );
    }

    try {
      await docClient.send(
        new UpdateCommand({
          TableName: table(EVENTS_TABLE),
          Key: { id: eventKey.eventID, year: eventKey.year },
          UpdateExpression: "SET coffeeChat = :config, updatedAt = :now",
          ConditionExpression: "attribute_exists(id)",
          ExpressionAttributeValues: { ":config": config, ":now": Date.now() }
        })
      );
    } catch (err) {
      if (isConditionalFailure(err)) {
        throw fail(404, "EVENT_NOT_FOUND", "Event not found");
      }
      throw err;
    }
    return res.ok(config);
  })
);
