import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import docClient from "../../lib/docClient.js";
import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import { COFFEE_CHAT_SLOTS_TABLE } from "../../constants/tables";
import {
  buildAvailability,
  closePendingInSlot,
  fail,
  getCaller,
  getConfig,
  getEventKey,
  getSlotRows,
  handle,
  isConditionalFailure,
  parseBody,
  parseSlotRowKey,
  slotRowKey,
  table
} from "./helpers";

export const getSlots = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    await getCaller(event, eventKey);
    const { requestsOpen, slots } = await getConfig(eventKey);
    return res.ok({ requestsOpen, slots });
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
