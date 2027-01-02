import {
  GetCommand,
  PutCommand,
  TransactWriteCommand
} from "@aws-sdk/lib-dynamodb";
import { v4 as uuidv4 } from "uuid";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import {
  COFFEE_CHATS_TABLE,
  COFFEE_CHAT_SLOTS_TABLE,
  USERS_TABLE,
  USER_REGISTRATIONS_TABLE
} from "../../constants/tables";
import {
  EXPIRY_MINUTES,
  INBOUND_CAP,
  NOTE_MAX_WORDS,
  REGISTRANT_STATUSES
} from "./constants";
import {
  batchGet,
  cancelAccepted,
  cancellationIndex,
  closePendingInSlot,
  effectiveStatus,
  fail,
  getCaller,
  getChat,
  getChatsFor,
  getConfig,
  getEventKey,
  getPeople,
  handle,
  isTransactionCanceled,
  parseBody,
  queryAll,
  setChatStatus,
  slotRowKey,
  table,
  toChatView
} from "./helpers";
import { notify } from "./notify";
import type { CoffeeChat, EventKey, SlotRow } from "./types";

type CreateRequestBody = {
  requesteeProfileID?: string;
  slotID?: string;
  note?: string;
};

const isRegistered = async (
  eventKey: EventKey,
  profileID: string
): Promise<boolean> => {
  const [user] = await queryAll<Record<string, string>>({
    TableName: table(USERS_TABLE),
    IndexName: "profileID-index",
    KeyConditionExpression: "profileID = :profileID",
    ExpressionAttributeValues: { ":profileID": profileID }
  });
  if (!user) return false;
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: table(USER_REGISTRATIONS_TABLE),
      Key: { id: user.id, "eventID;year": eventKey.key }
    })
  );
  return REGISTRANT_STATUSES.has(Item?.registrationStatus);
};

export const createRequest = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const me = await getCaller(event, eventKey);
    const { requesteeProfileID, slotID, note } =
      parseBody<CreateRequestBody>(event);
    if (!requesteeProfileID || !slotID) {
      throw fail(406, "INVALID_BODY", "requesteeProfileID and slotID are required");
    }
    if (requesteeProfileID === me.profileID) {
      throw fail(406, "SELF_REQUEST", "You can't request a chat with yourself");
    }
    if (
      note !== undefined &&
      (typeof note !== "string" ||
        note.trim().split(/\s+/).length > NOTE_MAX_WORDS)
    ) {
      throw fail(406, "NOTE_TOO_LONG", `Notes are ${NOTE_MAX_WORDS} words max`);
    }

    const config = await getConfig(eventKey);
    if (!config.requestsOpen) {
      throw fail(409, "REQUESTS_CLOSED", "Requests are closed");
    }
    const slot = config.slots.find((s) => s.slotID === slotID);
    if (!slot) throw fail(406, "UNKNOWN_SLOT", `Unknown slot ${slotID}`);
    const now = Date.now();
    if (slot.startTime <= now) {
      throw fail(409, "SLOT_STARTED", "That slot has already started");
    }

    if (!(await isRegistered(eventKey, requesteeProfileID))) {
      throw fail(404, "PERSON_NOT_FOUND", "That person isn't at this event");
    }

    // Both people must be free in the slot.
    const rows = await batchGet<SlotRow>(
      table(COFFEE_CHAT_SLOTS_TABLE),
      [me.profileID, requesteeProfileID].map((id) => ({
        "eventID;year": eventKey.key,
        "profileID#slotID": slotRowKey(id, slotID)
      }))
    );
    const isFree = (id: string) =>
      rows.some(
        (r) =>
          r["profileID#slotID"] === slotRowKey(id, slotID) &&
          r.status === "free"
      );
    if (!isFree(me.profileID)) {
      throw fail(409, "YOU_ARE_NOT_FREE", "Mark yourself free in this slot first");
    }
    if (!isFree(requesteeProfileID)) {
      throw fail(409, "NOT_AVAILABLE", "They aren't free in this slot");
    }

    // One pending request per slot, and one open chat per pair.
    const outbound = await getChatsFor(eventKey, me.profileID, "requester");
    const open = outbound.filter((c) =>
      ["pending", "accepted"].includes(effectiveStatus(c, now))
    );
    if (open.some((c) => c.status === "pending" && c.slotID === slotID)) {
      throw fail(409, "DUPLICATE_SLOT", "You already have a request out for this slot");
    }
    if (open.some((c) => c.requesteeProfileID === requesteeProfileID)) {
      throw fail(409, "DUPLICATE_PAIR", "You already have a chat with them");
    }

    const inbound = await getChatsFor(eventKey, requesteeProfileID, "requestee");
    const waiting = inbound.filter((c) => effectiveStatus(c, now) === "pending");
    if (waiting.length >= INBOUND_CAP) {
      throw fail(409, "INBOUND_CAP_REACHED", "They have too many pending requests");
    }

    const chat: CoffeeChat = {
      id: uuidv4(),
      "eventID;year": eventKey.key,
      requesterProfileID: me.profileID,
      requesteeProfileID,
      slotID,
      note: note?.trim() || undefined,
      status: "pending",
      createdAt: now,
      expiresAt: Math.min(now + EXPIRY_MINUTES * 60 * 1000, slot.startTime),
      updatedAt: now
    };
    await docClient.send(
      new PutCommand({
        TableName: table(COFFEE_CHATS_TABLE),
        Item: chat,
        ConditionExpression: "attribute_not_exists(id)"
      })
    );
    await notify(requesteeProfileID, "REQUEST_RECEIVED", chat);

    const people = await getPeople([requesteeProfileID]);
    return res.created({ chat: toChatView(chat, me.profileID, people, config) });
  })
);

// The caller's chats for the event, both sent and received, newest first.
export const getRequests = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const me = await getCaller(event, eventKey);
    const [config, sent, received] = await Promise.all([
      getConfig(eventKey),
      getChatsFor(eventKey, me.profileID, "requester"),
      getChatsFor(eventKey, me.profileID, "requestee")
    ]);
    const chats = [...sent, ...received].sort((a, b) => b.createdAt - a.createdAt);
    const people = await getPeople(
      chats.flatMap((c) => [c.requesterProfileID, c.requesteeProfileID])
    );
    return res.ok({
      requests: chats.map((c) => toChatView(c, me.profileID, people, config))
    });
  })
);

// Books both people into the slot. This is the one place double-booking is
// prevented: the chat and both slot rows change in a single transaction.
export const acceptRequest = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const me = await getCaller(event, eventKey);
    const [config, chat] = await Promise.all([
      getConfig(eventKey),
      getChat(eventKey, event.pathParameters?.chatID)
    ]);
    if (chat.requesteeProfileID !== me.profileID) {
      throw fail(404, "CHAT_NOT_FOUND", "Chat not found");
    }
    const now = Date.now();
    const status = effectiveStatus(chat, now);
    if (status === "expired") {
      throw fail(409, "REQUEST_EXPIRED", "This request has expired");
    }
    if (status !== "pending") {
      throw fail(409, "REQUEST_NOT_PENDING", `This request is already ${status}`);
    }

    const book = (profileID: string) => ({
      Update: {
        TableName: table(COFFEE_CHAT_SLOTS_TABLE),
        Key: {
          "eventID;year": eventKey.key,
          "profileID#slotID": slotRowKey(profileID, chat.slotID)
        },
        UpdateExpression: "SET #status = :booked, chatID = :chatID, updatedAt = :now",
        ConditionExpression: "#status = :free",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":booked": "booked",
          ":free": "free",
          ":chatID": chat.id,
          ":now": now
        }
      }
    });
    try {
      await docClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table(COFFEE_CHATS_TABLE),
                Key: { id: chat.id },
                UpdateExpression: "SET #status = :accepted, updatedAt = :now",
                ConditionExpression: "#status = :pending AND expiresAt > :now",
                ExpressionAttributeNames: { "#status": "status" },
                ExpressionAttributeValues: {
                  ":accepted": "accepted",
                  ":pending": "pending",
                  ":now": now
                }
              }
            },
            book(chat.requesterProfileID),
            book(chat.requesteeProfileID)
          ]
        })
      );
    } catch (err) {
      const failed = cancellationIndex(err);
      if (failed === 0) {
        throw fail(409, "REQUEST_NOT_PENDING", "This request was already answered or expired");
      }
      if (failed === 1) {
        throw fail(409, "REQUESTER_BOOKED", "They're no longer free in this slot");
      }
      if (failed === 2) {
        throw fail(409, "YOU_ARE_BOOKED", "You're no longer free in this slot");
      }
      if (isTransactionCanceled(err)) {
        throw fail(409, "TRY_AGAIN", "Something changed at the same time, try again");
      }
      throw err;
    }

    const accepted: CoffeeChat = { ...chat, status: "accepted", updatedAt: now };
    await notify(chat.requesterProfileID, "REQUEST_ACCEPTED", accepted);
    // Neither person is free in this slot any more.
    await Promise.all([
      closePendingInSlot(eventKey, chat.requesterProfileID, chat.slotID),
      closePendingInSlot(eventKey, chat.requesteeProfileID, chat.slotID)
    ]);

    const people = await getPeople([chat.requesterProfileID]);
    return res.ok({ chat: toChatView(accepted, me.profileID, people, config) });
  })
);

export const declineRequest = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const me = await getCaller(event, eventKey);
    const [config, chat] = await Promise.all([
      getConfig(eventKey),
      getChat(eventKey, event.pathParameters?.chatID)
    ]);
    if (chat.requesteeProfileID !== me.profileID) {
      throw fail(404, "CHAT_NOT_FOUND", "Chat not found");
    }
    const status = effectiveStatus(chat);
    if (status !== "pending") {
      throw fail(409, "REQUEST_NOT_PENDING", `This request is already ${status}`);
    }
    const declined = await setChatStatus(chat, "pending", "declined");
    await notify(chat.requesterProfileID, "REQUEST_DECLINED", declined);

    const people = await getPeople([chat.requesterProfileID]);
    return res.ok({ chat: toChatView(declined, me.profileID, people, config) });
  })
);

// Requesters withdraw pending requests; either person can cancel an accepted
// chat until it starts.
export const cancelRequest = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const me = await getCaller(event, eventKey);
    const [config, chat] = await Promise.all([
      getConfig(eventKey),
      getChat(eventKey, event.pathParameters?.chatID)
    ]);
    const other =
      chat.requesterProfileID === me.profileID
        ? chat.requesteeProfileID
        : chat.requesteeProfileID === me.profileID
          ? chat.requesterProfileID
          : null;
    if (!other) throw fail(404, "CHAT_NOT_FOUND", "Chat not found");

    const status = effectiveStatus(chat);
    let cancelled: CoffeeChat;
    if (status === "pending") {
      if (chat.requesterProfileID !== me.profileID) {
        throw fail(409, "USE_DECLINE", "Decline the request instead");
      }
      cancelled = await setChatStatus(chat, "pending", "cancelled");
    } else if (status === "accepted") {
      const slot = config.slots.find((s) => s.slotID === chat.slotID);
      if (slot && slot.startTime <= Date.now()) {
        throw fail(409, "CHAT_STARTED", "This chat has already started");
      }
      cancelled = await cancelAccepted(eventKey, chat);
    } else {
      throw fail(409, "REQUEST_NOT_PENDING", `This chat is already ${status}`);
    }
    await notify(other, "CHAT_CANCELLED", cancelled);

    const people = await getPeople([other]);
    return res.ok({ chat: toChatView(cancelled, me.profileID, people, config) });
  })
);
