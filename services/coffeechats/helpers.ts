import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand
} from "@aws-sdk/lib-dynamodb";
import type {
  BatchGetCommandOutput,
  QueryCommandInput
} from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import res from "../../lib/responseHelpers";
import type { APIGatewayResponse } from "../../lib/types";
import type { AuthEvent } from "../../lib/auth";
import {
  COFFEE_CHATS_TABLE,
  COFFEE_CHAT_SLOTS_TABLE,
  EVENTS_TABLE,
  PROFILES_TABLE,
  USERS_TABLE,
  USER_REGISTRATIONS_TABLE
} from "../../constants/tables";
import { REGISTRANT_STATUSES } from "./constants";
import { notify } from "./notify";
import type {
  AvailabilityItem,
  Caller,
  ChatView,
  CoffeeChat,
  CoffeeChatConfig,
  EventKey,
  Person,
  SlotRow
} from "./types";

export const table = (name: string): string =>
  name + (process.env.ENVIRONMENT || "");

// Handlers throw these; `handle` returns them as the response.
export const fail = (
  statusCode: number,
  code: string,
  message: string
): APIGatewayResponse => res.send(statusCode, { code, message });

export const handle =
  (fn: (event: AuthEvent) => Promise<APIGatewayResponse>) =>
    async (event: AuthEvent): Promise<APIGatewayResponse> => {
      try {
        return await fn(event);
      } catch (err) {
        if (err && typeof err === "object" && "statusCode" in err) {
          return err as APIGatewayResponse;
        }
        console.error(err);
        return res.send(502, { message: "Internal server error" });
      }
    };

export const parseBody = <T>(event: AuthEvent): T => {
  try {
    return JSON.parse(event.body || "{}") as T;
  } catch {
    throw fail(406, "INVALID_BODY", "Request body must be JSON");
  }
};

export const isConditionalFailure = (err: unknown): boolean =>
  (err as { name?: string })?.name === "ConditionalCheckFailedException";

export const getEventKey = (event: AuthEvent): EventKey => {
  const eventID = event.pathParameters?.eventID;
  const year = Number(event.pathParameters?.year);
  if (!eventID || !Number.isInteger(year)) {
    throw fail(406, "INVALID_PATH", "eventID and a numeric year are required");
  }
  return { eventID, year, key: `${eventID};${year}` };
};

export const queryAll = async <T = Record<string, unknown>>(
  input: QueryCommandInput
): Promise<T[]> => {
  const items: T[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const out = await docClient.send(
      new QueryCommand({ ...input, ExclusiveStartKey })
    );
    items.push(...((out.Items || []) as T[]));
    ExclusiveStartKey = out.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

export const getConfig = async ({
  eventID,
  year
}: EventKey): Promise<CoffeeChatConfig> => {
  const { Item } = await docClient.send(
    new GetCommand({
      TableName: table(EVENTS_TABLE),
      Key: { id: eventID, year },
      ProjectionExpression: "coffeeChat"
    })
  );
  if (!Item) throw fail(404, "EVENT_NOT_FOUND", "Event not found");
  if (!Item.coffeeChat) {
    throw fail(404, "NOT_SET_UP", "Coffee chats are not set up for this event");
  }
  return Item.coffeeChat as CoffeeChatConfig;
};

// Resolves the signed-in user to a profile and requires a registration.
export const getCaller = async (
  event: AuthEvent,
  eventKey: EventKey
): Promise<Caller> => {
  const email = event.auth!.email;
  const [user, registration] = await Promise.all([
    docClient.send(
      new GetCommand({ TableName: table(USERS_TABLE), Key: { id: email } })
    ),
    docClient.send(
      new GetCommand({
        TableName: table(USER_REGISTRATIONS_TABLE),
        Key: { id: email, "eventID;year": eventKey.key }
      })
    )
  ]);
  const profileID = user.Item?.profileID as string | undefined;
  if (!profileID) throw fail(403, "NO_PROFILE", "You need a profile first");
  if (!REGISTRANT_STATUSES.has(registration.Item?.registrationStatus)) {
    throw fail(403, "NOT_REGISTERED", "You are not registered for this event");
  }
  return { email, profileID };
};

// Slot rows are keyed "profileID#slotID" within the event partition.
export const slotRowKey = (profileID: string, slotID: string): string =>
  `${profileID}#${slotID}`;

export const parseSlotRowKey = (
  sk: string
): { profileID: string; slotID: string } => {
  const i = sk.indexOf("#");
  return { profileID: sk.slice(0, i), slotID: sk.slice(i + 1) };
};

export const getSlotRows = (
  eventKey: EventKey,
  profileID: string
): Promise<SlotRow[]> =>
  queryAll<SlotRow>({
    TableName: table(COFFEE_CHAT_SLOTS_TABLE),
    KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
    ExpressionAttributeNames: { "#pk": "eventID;year", "#sk": "profileID#slotID" },
    ExpressionAttributeValues: { ":pk": eventKey.key, ":prefix": `${profileID}#` }
  });

export const buildAvailability = (
  config: CoffeeChatConfig,
  rows: SlotRow[]
): AvailabilityItem[] => {
  const bySlot = new Map(
    rows.map((row) => [parseSlotRowKey(row["profileID#slotID"]).slotID, row])
  );
  return config.slots.map((slot) => {
    const row = bySlot.get(slot.slotID);
    return { ...slot, status: row?.status ?? "none", chatID: row?.chatID };
  });
};

// Closes someone's pending chats in a slot they're no longer free for:
// requests to them are declined, requests from them are cancelled.
export const closePendingInSlot = async (
  eventKey: EventKey,
  profileID: string,
  slotID: string
): Promise<Record<string, unknown>[]> => {
  const byIndex = async (index: string, attr: string) =>
    queryAll({
      TableName: table(COFFEE_CHATS_TABLE),
      IndexName: index,
      KeyConditionExpression: "#profile = :profile AND slotID = :slot",
      FilterExpression: "#event = :event AND #status = :pending",
      ExpressionAttributeNames: {
        "#profile": attr,
        "#event": "eventID;year",
        "#status": "status"
      },
      ExpressionAttributeValues: {
        ":profile": profileID,
        ":slot": slotID,
        ":event": eventKey.key,
        ":pending": "pending"
      }
    });
  const [inbound, outbound] = await Promise.all([
    byIndex("requestee-index", "requesteeProfileID"),
    byIndex("requester-index", "requesterProfileID")
  ]);
  const toClose = [
    ...inbound.map((chat) => ({ chat, status: "declined" })),
    ...outbound.map((chat) => ({ chat, status: "cancelled" }))
  ];
  const closed: Record<string, unknown>[] = [];
  for (const { chat, status } of toClose) {
    try {
      const now = Date.now();
      await docClient.send(
        new UpdateCommand({
          TableName: table(COFFEE_CHATS_TABLE),
          Key: { id: chat.id },
          UpdateExpression: "SET #status = :status, updatedAt = :now",
          ConditionExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":status": status,
            ":pending": "pending",
            ":now": now
          }
        })
      );
      closed.push({ ...chat, status, updatedAt: now });
      await notify(
        status === "declined"
          ? (chat.requesterProfileID as string)
          : (chat.requesteeProfileID as string),
        status === "declined" ? "REQUEST_DECLINED" : "CHAT_CANCELLED",
        chat as { id: string }
      );
    } catch (err) {
      // Already answered or expired in the meantime.
      if (!isConditionalFailure(err)) throw err;
    }
  }
  return closed;
};

// BatchGet in chunks of 100, retrying unprocessed keys.
export const batchGet = async <T = Record<string, unknown>>(
  tableName: string,
  keys: Record<string, unknown>[]
): Promise<T[]> => {
  const items: T[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    let pending: Record<string, unknown>[] | undefined = keys.slice(i, i + 100);
    while (pending?.length) {
      const out: BatchGetCommandOutput = await docClient.send(
        new BatchGetCommand({ RequestItems: { [tableName]: { Keys: pending } } })
      );
      items.push(...((out.Responses?.[tableName] || []) as T[]));
      pending = out.UnprocessedKeys?.[tableName]?.Keys;
    }
  }
  return items;
};

const toPerson = (profile: Record<string, string>): Person => ({
  profileID: profile.profileID,
  name: [profile.fname, profile.lname].filter(Boolean).join(" "),
  type: profile.profileType === "PARTNER" ? "partner" : "attendee",
  title: [profile.position, profile.company].filter(Boolean).join(", ") || undefined,
  profilePictureURL: profile.profilePictureURL || undefined
});

export const getPeople = async (
  profileIDs: string[]
): Promise<Map<string, Person>> => {
  const unique = [...new Set(profileIDs)];
  const profiles = await batchGet<Record<string, string>>(
    table(PROFILES_TABLE),
    unique.map((id) => ({ compositeID: `PROFILE#${id}`, type: "PROFILE" }))
  );
  return new Map(profiles.map((p) => [p.profileID, toPerson(p)]));
};

// Pending chats past expiresAt read as expired even before the expire job runs.
export const effectiveStatus = (chat: CoffeeChat, now = Date.now()) =>
  chat.status === "pending" && chat.expiresAt <= now ? "expired" : chat.status;

export const toChatView = (
  chat: CoffeeChat,
  viewerProfileID: string,
  people: Map<string, Person>,
  config: CoffeeChatConfig
): ChatView => {
  const role =
    chat.requesterProfileID === viewerProfileID ? "requester" : "requestee";
  const other =
    role === "requester" ? chat.requesteeProfileID : chat.requesterProfileID;
  const slot = config.slots.find((s) => s.slotID === chat.slotID);
  return {
    id: chat.id,
    role,
    otherPerson: people.get(other) ?? null,
    slotID: chat.slotID,
    startTime: slot?.startTime,
    endTime: slot?.endTime,
    location: slot?.location,
    note: chat.note,
    status: effectiveStatus(chat),
    createdAt: chat.createdAt,
    expiresAt: chat.expiresAt
  };
};

// All of someone's chats for this event, as requester or requestee.
export const getChatsFor = async (
  eventKey: EventKey,
  profileID: string,
  as: "requester" | "requestee"
): Promise<CoffeeChat[]> => {
  const attr = as === "requester" ? "requesterProfileID" : "requesteeProfileID";
  return queryAll<CoffeeChat>({
    TableName: table(COFFEE_CHATS_TABLE),
    IndexName: `${as}-index`,
    KeyConditionExpression: "#profile = :profile",
    FilterExpression: "#event = :event",
    ExpressionAttributeNames: { "#profile": attr, "#event": "eventID;year" },
    ExpressionAttributeValues: { ":profile": profileID, ":event": eventKey.key }
  });
};

export const getChat = async (
  eventKey: EventKey,
  chatID: string | undefined
): Promise<CoffeeChat> => {
  const { Item } = chatID
    ? await docClient.send(
      new GetCommand({ TableName: table(COFFEE_CHATS_TABLE), Key: { id: chatID } })
    )
    : { Item: undefined };
  if (!Item || Item["eventID;year"] !== eventKey.key) {
    throw fail(404, "CHAT_NOT_FOUND", "Chat not found");
  }
  return Item as CoffeeChat;
};

export const isTransactionCanceled = (err: unknown): boolean =>
  (err as { name?: string })?.name === "TransactionCanceledException";

// Which item in a TransactWrite failed its condition, by index.
export const cancellationIndex = (err: unknown): number => {
  const e = err as { name?: string; CancellationReasons?: { Code?: string }[] };
  if (e?.name !== "TransactionCanceledException") return -1;
  return (e.CancellationReasons || []).findIndex(
    (r) => r.Code === "ConditionalCheckFailed"
  );
};

// Moves a chat from one status to another, failing with 409 if it changed.
export const setChatStatus = async (
  chat: CoffeeChat,
  from: "pending" | "accepted",
  to: "declined" | "cancelled"
): Promise<CoffeeChat> => {
  const now = Date.now();
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: table(COFFEE_CHATS_TABLE),
        Key: { id: chat.id },
        UpdateExpression: "SET #status = :to, updatedAt = :now",
        ConditionExpression: "#status = :from",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":to": to, ":from": from, ":now": now }
      })
    );
  } catch (err) {
    if (isConditionalFailure(err)) {
      throw fail(409, "REQUEST_NOT_PENDING", "This chat was already updated");
    }
    throw err;
  }
  return { ...chat, status: to, updatedAt: now };
};

// Cancels an accepted chat and frees both people's slot rows.
export const cancelAccepted = async (
  eventKey: EventKey,
  chat: CoffeeChat
): Promise<CoffeeChat> => {
  const now = Date.now();
  const free = (profileID: string) => ({
    Update: {
      TableName: table(COFFEE_CHAT_SLOTS_TABLE),
      Key: {
        "eventID;year": eventKey.key,
        "profileID#slotID": slotRowKey(profileID, chat.slotID)
      },
      UpdateExpression: "SET #status = :free, updatedAt = :now REMOVE chatID",
      ConditionExpression: "chatID = :chatID",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":free": "free", ":chatID": chat.id, ":now": now }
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
              UpdateExpression: "SET #status = :cancelled, updatedAt = :now",
              ConditionExpression: "#status = :accepted",
              ExpressionAttributeNames: { "#status": "status" },
              ExpressionAttributeValues: {
                ":cancelled": "cancelled",
                ":accepted": "accepted",
                ":now": now
              }
            }
          },
          free(chat.requesterProfileID),
          free(chat.requesteeProfileID)
        ]
      })
    );
  } catch (err) {
    if (cancellationIndex(err) === 0) {
      throw fail(409, "REQUEST_NOT_PENDING", "This chat was already updated");
    }
    if (isTransactionCanceled(err)) {
      throw fail(409, "TRY_AGAIN", "Something changed at the same time, try again");
    }
    throw err;
  }
  return { ...chat, status: "cancelled", updatedAt: now };
};
