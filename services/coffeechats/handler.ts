import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import {
  COFFEE_CHAT_SLOTS_TABLE,
  USERS_TABLE,
  USER_REGISTRATIONS_TABLE
} from "../../constants/tables";
import { REGISTRANT_STATUSES } from "./constants";
import {
  batchGet,
  buildAvailability,
  closePendingInSlot,
  fail,
  getCaller,
  getConfig,
  getEventKey,
  getPeople,
  getSlotRows,
  handle,
  isConditionalFailure,
  parseBody,
  parseSlotRowKey,
  queryAll,
  slotRowKey,
  table
} from "./helpers";
import type { DirectoryPerson, SlotRow } from "./types";

export const getSlots = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    await getCaller(event, eventKey);
    const { requestsOpen, slots } = await getConfig(eventKey);
    return res.ok({ requestsOpen, slots });
  })
);

// Everyone registered for the event, with the slots they're free in.
export const getDirectory = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const caller = await getCaller(event, eventKey);
    await getConfig(eventKey);

    const [registrations, slotRows] = await Promise.all([
      queryAll<Record<string, string>>({
        TableName: table(USER_REGISTRATIONS_TABLE),
        IndexName: "event-query",
        KeyConditionExpression: "#event = :event",
        ExpressionAttributeNames: { "#event": "eventID;year" },
        ExpressionAttributeValues: { ":event": eventKey.key }
      }),
      queryAll<SlotRow>({
        TableName: table(COFFEE_CHAT_SLOTS_TABLE),
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": "eventID;year" },
        ExpressionAttributeValues: { ":pk": eventKey.key }
      })
    ]);
    const emails = registrations
      .filter((r) => REGISTRANT_STATUSES.has(r.registrationStatus))
      .map((r) => ({ id: r.id }));
    const users = await batchGet<Record<string, string>>(
      table(USERS_TABLE),
      emails
    );
    const profileIDs = users
      .map((u) => u.profileID)
      .filter((id) => id && id !== caller.profileID);
    const people = await getPeople(profileIDs);

    const freeSlots = new Map<string, string[]>();
    for (const row of slotRows) {
      if (row.status !== "free") continue;
      const { profileID, slotID } = parseSlotRowKey(row["profileID#slotID"]);
      freeSlots.set(profileID, [...(freeSlots.get(profileID) || []), slotID]);
    }

    const directory: DirectoryPerson[] = [...people.values()]
      .map((person) => ({
        ...person,
        freeSlotIDs: freeSlots.get(person.profileID) || []
      }))
      .sort(
        (a, b) =>
          Number(b.type === "partner") - Number(a.type === "partner") ||
          a.name.localeCompare(b.name)
      );
    return res.ok({ people: directory });
  })
);

export const getMyAvailability = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const { profileID } = await getCaller(event, eventKey);
    const [config, rows] = await Promise.all([
      getConfig(eventKey),
      getSlotRows(eventKey, profileID)
    ]);
    return res.ok({ slots: buildAvailability(config, rows) });
  })
);

export const updateMyAvailability = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    const { profileID } = await getCaller(event, eventKey);
    const { freeSlotIDs } = parseBody<{ freeSlotIDs?: string[] }>(event);
    if (!Array.isArray(freeSlotIDs)) {
      throw fail(406, "INVALID_BODY", "freeSlotIDs is required");
    }
    const [config, rows] = await Promise.all([
      getConfig(eventKey),
      getSlotRows(eventKey, profileID)
    ]);

    const known = new Set(config.slots.map((s) => s.slotID));
    const unknown = freeSlotIDs.filter((id) => !known.has(id));
    if (unknown.length) {
      throw fail(406, "UNKNOWN_SLOT", `Unknown slot ${unknown.join(", ")}`);
    }

    const wanted = new Set(freeSlotIDs);
    const bySlot = new Map(
      rows.map((row) => [parseSlotRowKey(row["profileID#slotID"]).slotID, row])
    );
    for (const [slotID, row] of bySlot) {
      if (row.status === "booked" && !wanted.has(slotID)) {
        throw fail(409, "SLOT_BOOKED", `Cancel your chat in ${slotID} first`);
      }
      if (row.status === "blocked" && wanted.has(slotID)) {
        throw fail(409, "SLOT_BLOCKED", `${slotID} was blocked by an organizer`);
      }
    }

    const added = [...wanted].filter((slotID) => !bySlot.has(slotID));
    const removed = [...bySlot]
      .filter(([slotID, row]) => row.status === "free" && !wanted.has(slotID))
      .map(([slotID]) => slotID);

    const slotTable = table(COFFEE_CHAT_SLOTS_TABLE);
    const names = { "#sk": "profileID#slotID", "#status": "status" };
    await Promise.all(
      added.map(async (slotID) => {
        try {
          await docClient.send(
            new PutCommand({
              TableName: slotTable,
              Item: {
                "eventID;year": eventKey.key,
                "profileID#slotID": slotRowKey(profileID, slotID),
                status: "free",
                updatedAt: Date.now()
              },
              ConditionExpression: "attribute_not_exists(#sk)",
              ExpressionAttributeNames: { "#sk": names["#sk"] }
            })
          );
        } catch (err) {
          // Added by a concurrent request; keep whatever is there.
          if (!isConditionalFailure(err)) throw err;
        }
      })
    );
    for (const slotID of removed) {
      try {
        await docClient.send(
          new DeleteCommand({
            TableName: slotTable,
            Key: {
              "eventID;year": eventKey.key,
              "profileID#slotID": slotRowKey(profileID, slotID)
            },
            ConditionExpression: "#status = :free",
            ExpressionAttributeNames: { "#status": names["#status"] },
            ExpressionAttributeValues: { ":free": "free" }
          })
        );
      } catch (err) {
        if (isConditionalFailure(err)) {
          throw fail(409, "SLOT_BOOKED", `${slotID} was just booked`);
        }
        throw err;
      }
      await closePendingInSlot(eventKey, profileID, slotID);
    }

    const updated = await getSlotRows(eventKey, profileID);
    return res.ok({ slots: buildAvailability(config, updated) });
  })
);
