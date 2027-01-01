import {
  DeleteCommand,
  PutCommand,
  UpdateCommand
} from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import {
  COFFEE_CHATS_TABLE,
  COFFEE_CHAT_SLOTS_TABLE,
  EVENTS_TABLE
} from "../../constants/tables";
import {
  buildAvailability,
  cancelAccepted,
  closePendingInSlot,
  effectiveStatus,
  fail,
  getChat,
  getChatsFor,
  getConfig,
  getEventKey,
  getPeople,
  getSlotRows,
  handle,
  isConditionalFailure,
  parseBody,
  parseSlotRowKey,
  queryAll,
  setChatStatus,
  slotRowKey,
  table
} from "./helpers";
import { notify } from "./notify";
import type {
  AdminChatView,
  CoffeeChat,
  CoffeeChatConfig,
  EventKey,
  Person,
  Slot,
  SlotRowStatus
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

const requirePerson = async (profileID: string | undefined): Promise<string> => {
  const people = profileID ? await getPeople([profileID]) : new Map();
  if (!profileID || !people.has(profileID)) {
    throw fail(404, "PERSON_NOT_FOUND", "Profile not found");
  }
  return profileID;
};

// Sets one slot row, refusing to touch a booked one. "none" deletes the row.
const setSlotRow = async (
  eventKey: EventKey,
  profileID: string,
  slotID: string,
  status: SlotRowStatus | "none"
): Promise<void> => {
  const Key = {
    "eventID;year": eventKey.key,
    "profileID#slotID": slotRowKey(profileID, slotID)
  };
  const guard = {
    ConditionExpression: "attribute_not_exists(#sk) OR #status <> :booked",
    ExpressionAttributeNames: { "#sk": "profileID#slotID", "#status": "status" },
    ExpressionAttributeValues: { ":booked": "booked" }
  };
  try {
    if (status === "none") {
      await docClient.send(
        new DeleteCommand({ TableName: table(COFFEE_CHAT_SLOTS_TABLE), Key, ...guard })
      );
    } else {
      await docClient.send(
        new PutCommand({
          TableName: table(COFFEE_CHAT_SLOTS_TABLE),
          Item: { ...Key, status, updatedAt: Date.now() },
          ...guard
        })
      );
    }
  } catch (err) {
    if (isConditionalFailure(err)) {
      throw fail(409, "SLOT_BOOKED", `Cancel the chat in ${slotID} first`);
    }
    throw err;
  }
};

// Sets anyone's availability, including blocking slots they can't use.
export const updatePersonAvailability = protect(
  Access.ADMIN,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const profileID = await requirePerson(event.pathParameters?.profileID);
    const { slots } = parseBody<{
      slots?: { slotID: string; status: SlotRowStatus | "none" }[];
    }>(event);
    if (!Array.isArray(slots)) {
      throw fail(406, "INVALID_BODY", "slots is required");
    }
    const [config, rows] = await Promise.all([
      getConfig(eventKey),
      getSlotRows(eventKey, profileID)
    ]);
    const known = new Set(config.slots.map((s) => s.slotID));
    for (const s of slots) {
      if (!known.has(s?.slotID) || !["free", "blocked", "none"].includes(s.status)) {
        throw fail(406, "INVALID_SLOT", `Invalid slot ${JSON.stringify(s)}`);
      }
    }
    const booked = rows
      .filter((r) => r.status === "booked")
      .map((r) => parseSlotRowKey(r["profileID#slotID"]).slotID);
    const touchesBooked = slots.find((s) => booked.includes(s.slotID));
    if (touchesBooked) {
      throw fail(409, "SLOT_BOOKED", `Cancel the chat in ${touchesBooked.slotID} first`);
    }

    for (const { slotID, status } of slots) {
      await setSlotRow(eventKey, profileID, slotID, status);
      if (status !== "free") await closePendingInSlot(eventKey, profileID, slotID);
    }
    const updated = await getSlotRows(eventKey, profileID);
    return res.ok({ slots: buildAvailability(config, updated) });
  })
);

// For someone who drops out: cancels all their open chats and blocks every slot.
export const withdrawPerson = protect(
  Access.ADMIN,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const profileID = await requirePerson(event.pathParameters?.profileID);
    const config = await getConfig(eventKey);
    const [sent, received] = await Promise.all([
      getChatsFor(eventKey, profileID, "requester"),
      getChatsFor(eventKey, profileID, "requestee")
    ]);

    const cancelledChatIDs: string[] = [];
    for (const chat of [...sent, ...received]) {
      const status = effectiveStatus(chat);
      if (status !== "pending" && status !== "accepted") continue;
      const cancelled =
        status === "pending"
          ? await setChatStatus(chat, "pending", "cancelled")
          : await cancelAccepted(eventKey, chat);
      cancelledChatIDs.push(chat.id);
      const other =
        chat.requesterProfileID === profileID
          ? chat.requesteeProfileID
          : chat.requesterProfileID;
      await notify(other, "CHAT_CANCELLED", cancelled);
    }

    for (const slot of config.slots) {
      await setSlotRow(eventKey, profileID, slot.slotID, "blocked");
    }
    return res.ok({ cancelledChatIDs });
  })
);
