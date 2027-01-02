import { protect, Access } from "../../lib/auth";
import res from "../../lib/responseHelpers";
import { getCaller, getConfig, getEventKey, handle } from "./helpers";

export const getSlots = protect(
  Access.USER,
  handle(async (event) => {
    const eventKey = getEventKey(event);
    await getCaller(event, eventKey);
    const { requestsOpen, slots } = await getConfig(eventKey);
    return res.ok({ requestsOpen, slots });
  })
);
