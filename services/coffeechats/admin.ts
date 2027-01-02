import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import {
  COFFEE_CHATS_TABLE,
  COFFEE_CHAT_SLOTS_TABLE,
  EVENTS_TABLE
} from "../../constants/tables";
import {
  cancelAccepted,
  effectiveStatus,
  fail,
  getChat,
  getConfig,
  getEventKey,
  getPeople,
  handle,
  isConditionalFailure,
  parseBody,
  parseSlotRowKey,
  queryAll,
  setChatStatus,
  table
} from "./helpers";
import { notify } from "./notify";
import type {
  AdminChatView,
  CoffeeChat,
  CoffeeChatConfig,
  Person,
  Slot
} from "./types";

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

const toAdminView = (
  chat: CoffeeChat,
  people: Map<string, Person>,
  config: CoffeeChatConfig
): AdminChatView => {
  const slot = config.slots.find((s) => s.slotID === chat.slotID);
  return {
    id: chat.id,
    status: effectiveStatus(chat),
    requester: people.get(chat.requesterProfileID) ?? null,
    requestee: people.get(chat.requesteeProfileID) ?? null,
    slotID: chat.slotID,
    startTime: slot?.startTime,
    endTime: slot?.endTime,
    location: slot?.location,
    note: chat.note,
    createdAt: chat.createdAt,
    expiresAt: chat.expiresAt,
    updatedAt: chat.updatedAt
  };
};

// Every chat for the event. Demand stats are derived on the frontend.
export const getChats = protect(
  Access.ADMIN,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const [config, chats] = await Promise.all([
      getConfig(eventKey),
      queryAll<CoffeeChat>({
        TableName: table(COFFEE_CHATS_TABLE),
        IndexName: "event-status-index",
        KeyConditionExpression: "#event = :event",
        ExpressionAttributeNames: { "#event": "eventID;year" },
        ExpressionAttributeValues: { ":event": eventKey.key }
      })
    ]);
    chats.sort((a, b) => b.createdAt - a.createdAt);
    const people = await getPeople(
      chats.flatMap((c) => [c.requesterProfileID, c.requesteeProfileID])
    );
    return res.ok({ chats: chats.map((c) => toAdminView(c, people, config)) });
  })
);

// Cancels a pending or accepted chat, even after it starts.
export const cancelChat = protect(
  Access.ADMIN,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const [config, chat] = await Promise.all([
      getConfig(eventKey),
      getChat(eventKey, event.pathParameters?.chatID)
    ]);
    const status = effectiveStatus(chat);
    let cancelled: CoffeeChat;
    if (status === "pending") {
      cancelled = await setChatStatus(chat, "pending", "cancelled");
    } else if (status === "accepted") {
      cancelled = await cancelAccepted(eventKey, chat);
    } else {
      throw fail(409, "REQUEST_NOT_PENDING", `This chat is already ${status}`);
    }
    await Promise.all([
      notify(chat.requesterProfileID, "CHAT_CANCELLED", cancelled),
      notify(chat.requesteeProfileID, "CHAT_CANCELLED", cancelled)
    ]);
    const people = await getPeople([
      chat.requesterProfileID,
      chat.requesteeProfileID
    ]);
    return res.ok({ chat: toAdminView(cancelled, people, config) });
  })
);
