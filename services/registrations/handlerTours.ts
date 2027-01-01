import db from "../../lib/db.js";
import helpers from "../../lib/handlerHelpers";
import { protect, Access } from "../../lib/auth";
import type { AuthEvent } from "../../lib/auth";
import { EVENTS_TABLE, USER_REGISTRATIONS_TABLE } from "../../constants/tables.js";
import type { EventRecord } from "../events/types";
import {
  BLUEPRINT_EVENT_KEY,
  BLUEPRINT_YEAR,
  MAX_ACTIVE_TOURS,
  REGISTRATION_STATUS,
  TOUR_ID_PREFIX,
  TRAVEL_BUFFER_MINUTES
} from "./constants.js";

const { REGISTERED, WAITLIST, CHECKED_IN, CANCELLED, ACCEPTED_COMPLETE } = REGISTRATION_STATUS;

const ACCEPTED_STATUSES = [REGISTERED, CHECKED_IN];
const ACTIVE_STATUSES = [WAITLIST, ...ACCEPTED_STATUSES];
const ATTENDING_STATUSES = [...ACCEPTED_STATUSES, ACCEPTED_COMPLETE];

const ALLOWED_FROM: Record<string, (string | undefined)[]> = {
  [WAITLIST]: [undefined, CANCELLED],
  [REGISTERED]: [WAITLIST],
  [CANCELLED]: [WAITLIST, REGISTERED],
  [CHECKED_IN]: [REGISTERED]
};

interface Registration {
  "eventID;year": string;
  registrationStatus: string;
  applicationStatus?: string;
  isPartner?: boolean;
  fname?: string;
  basicInformation?: Record<string, unknown>;
  updatedAt?: number;
}

interface TourChange {
  eventID: string;
  registrationStatus: string;
  ignoreTravelWarning?: boolean;
}

const tourKey = (eventID: string) => `${eventID};${BLUEPRINT_YEAR}`;

const reject = (code: string, message: string) => helpers.createResponse(409, { code, message });

const spotsLeft = (tour: EventRecord) =>
  Math.max(0, (tour.tour?.approvalLimit ?? tour.capac ?? 0) - (tour.acceptedCount ?? 0));

const minutesBetween = (a: EventRecord, b: EventRecord) =>
  Math.max(
    Date.parse(a.startDate ?? "") - Date.parse(b.endDate ?? ""),
    Date.parse(b.startDate ?? "") - Date.parse(a.endDate ?? "")
  ) / 60_000;

const isAttending = ({ isPartner, registrationStatus, applicationStatus }: Registration) =>
  !isPartner &&
  ATTENDING_STATUSES.some(status => status === registrationStatus) &&
  !["reviewing", REGISTRATION_STATUS.REJECTED].includes(applicationStatus ?? "");

const getTour = async (eventID: string) =>
  await db.getOne(eventID, EVENTS_TABLE, { year: BLUEPRINT_YEAR }, { ConsistentRead: true }) as EventRecord | null;

const getTourRegistrations = async (email: string) =>
  await db.query(USER_REGISTRATIONS_TABLE, null, {
    expression: "id = :id AND begins_with(#eventIDYear, :prefix)",
    expressionNames: { "#eventIDYear": "eventID;year" },
    expressionValues: { ":id": email, ":prefix": TOUR_ID_PREFIX }
  }, { ConsistentRead: true }) as Registration[];

async function getOtherTours(registrations: Registration[], eventID: string) {
  const active = registrations.filter(registration =>
    registration["eventID;year"] !== tourKey(eventID) &&
    ACTIVE_STATUSES.some(status => status === registration.registrationStatus));
  const others = await Promise.all(active.map(async ({ "eventID;year": key, registrationStatus }) => ({
    registrationStatus,
    tour: await getTour(key.split(";")[0])
  })));
  return others.flatMap(({ tour, registrationStatus }) =>
    tour && tour.tour?.status !== "cancelled" ? [{ tour, registrationStatus }] : []);
}

async function checkAccept(tour: EventRecord, registrations: Registration[], ignoreTravelWarning?: boolean) {
  if (spotsLeft(tour) === 0) throw reject("TOUR_FULL", "This tour has no spots left.");

  const accepted = (await getOtherTours(registrations, tour.id))
    .filter(({ registrationStatus }) => registrationStatus !== WAITLIST)
    .map(other => ({ name: other.tour.ename, gap: minutesBetween(tour, other.tour) }));

  const undated = accepted.find(({ gap }) => Number.isNaN(gap));
  if (undated) throw reject("INVALID_DATES", `This tour or ${undated.name} is missing a valid start or end date.`);

  const overlap = accepted.find(({ gap }) => gap < 0);
  if (overlap) throw reject("TOUR_OVERLAP", `This overlaps with ${overlap.name}.`);

  const tight = accepted.find(({ gap }) => gap < TRAVEL_BUFFER_MINUTES);
  if (tight && ignoreTravelWarning !== true) {
    throw reject("TRAVEL_WARNING", `There are only ${tight.gap} minutes between this and ${tight.name}.`);
  }
}

async function checkWaitlist(tour: EventRecord, registrations: Registration[]) {
  if (tour.tour?.status !== "open") throw reject("TOUR_NOT_OPEN", "This tour isn't open for registration.");
  if ((await getOtherTours(registrations, tour.id)).length >= MAX_ACTIVE_TOURS) {
    throw reject("TOUR_LIMIT", `You can only register for ${MAX_ACTIVE_TOURS} tours.`);
  }
}

async function changeTourStatus(email: string, change: TourChange, byAdmin = false) {
  const { eventID, registrationStatus: next, ignoreTravelWarning } = change;

  for (let attempt = 0; attempt < 3; attempt++) {
    const attendee = await db.getOne(email, USER_REGISTRATIONS_TABLE, {
      "eventID;year": BLUEPRINT_EVENT_KEY
    }, { ConsistentRead: true }) as Registration | null;
    if (!attendee || (next !== CANCELLED && !isAttending(attendee))) {
      throw helpers.createResponse(403, { message: "Only registered BluePrint attendees can join office tours." });
    }

    const [tour, registrations] = await Promise.all([getTour(eventID), getTourRegistrations(email)]);
    if (!tour) throw helpers.notFoundResponse("Tour", eventID);

    const current = registrations.find(row => row["eventID;year"] === tourKey(eventID))?.registrationStatus;
    if (current === next) return;
    if (!ALLOWED_FROM[next].includes(current)) {
      throw reject("INVALID_STATUS", `Cannot change a tour registration from '${current ?? "none"}' to '${next}'.`);
    }
    if (!byAdmin && Date.parse(tour.startDate ?? "") <= Date.now()) {
      throw reject("TOUR_NOT_OPEN", "This tour has already started.");
    }
    if (next !== CANCELLED && tour.tour?.status === "cancelled") {
      throw reject("TOUR_NOT_OPEN", "This tour was cancelled.");
    }
    if (next === WAITLIST) await checkWaitlist(tour, registrations);
    if (next === REGISTERED) await checkAccept(tour, registrations, ignoreTravelWarning);

    const now = Math.max(Date.now(), (attendee.updatedAt ?? 0) + 1, (tour.updatedAt ?? 0) + 1);
    const seats = Number(next === REGISTERED) - Number(next === CANCELLED && current === REGISTERED);
    const attendeeUpdate = db.build.update(USER_REGISTRATIONS_TABLE, {
      id: email,
      "eventID;year": BLUEPRINT_EVENT_KEY
    }, { updatedAt: now });
    if (attendee.updatedAt === undefined) attendeeUpdate.if("updatedAt").notExists();
    else attendeeUpdate.if("updatedAt").equals(attendee.updatedAt);

    const writes = [
      attendeeUpdate,
      db.build.update(USER_REGISTRATIONS_TABLE, { id: email, "eventID;year": tourKey(eventID) }, {
        registrationStatus: next,
        updatedAt: now,
        ...(next === WAITLIST && {
          waitlistedAt: now,
          fname: attendee.fname ?? "",
          basicInformation: attendee.basicInformation ?? {}
        })
      })
    ];
    if (seats !== 0) {
      const tourUpdate = db.build.update(EVENTS_TABLE, { id: eventID, year: BLUEPRINT_YEAR }, {
        acceptedCount: (tour.acceptedCount ?? 0) + seats,
        updatedAt: now
      });
      if (tour.updatedAt === undefined) tourUpdate.if("updatedAt").notExists();
      else tourUpdate.if("updatedAt").equals(tour.updatedAt);
      writes.push(tourUpdate);
    }

    try {
      await db.txn(...writes);
      return;
    } catch (error) {
      if (!db.isConflict(error)) throw error;
    }
  }

  throw reject("TRY_AGAIN", "This registration changed. Please try again.");
}

const respond = async (run: () => Promise<unknown>) => {
  try {
    return helpers.createResponse(200, await run());
  } catch (err) {
    if (err && typeof err === "object" && "statusCode" in err) return err;
    if (err instanceof SyntaxError) return helpers.createResponse(400, { message: "Request body must be valid JSON." });
    console.error(err);
    return helpers.createResponse(500, { message: "Internal server error" });
  }
};

const parseChange = (event: AuthEvent, statuses: string[]) => {
  const data = JSON.parse(event.body ?? "{}");
  helpers.checkPayloadProps(data, {
    eventID: {
      required: true,
      type: "string",
      validate: id => String(id).startsWith(TOUR_ID_PREFIX) ? undefined : "eventID must be an office tour"
    },
    registrationStatus: {
      required: true,
      type: "string",
      validate: status => statuses.includes(String(status))
        ? undefined
        : `registrationStatus must be one of ${statuses.join(", ")}`
    }
  });
  return data;
};

export const get = protect(Access.USER, event => respond(async () => {
  const [tours, registrations] = await Promise.all([
    db.scan(EVENTS_TABLE, {
      FilterExpression: "begins_with(id, :prefix) AND #year = :year",
      ExpressionAttributeNames: { "#year": "year" },
      ExpressionAttributeValues: { ":prefix": TOUR_ID_PREFIX, ":year": BLUEPRINT_YEAR }
    }) as Promise<EventRecord[]>,
    getTourRegistrations(event.auth!.email)
  ]);
  const statuses = new Map(registrations.map(row => [row["eventID;year"], row.registrationStatus]));

  return tours.map(tour => ({
    id: tour.id,
    ename: tour.ename,
    description: tour.description,
    imageUrl: tour.imageUrl,
    startDate: tour.startDate,
    endDate: tour.endDate,
    elocation: tour.elocation,
    tour: tour.tour,
    spotsLeft: spotsLeft(tour),
    registrationStatus: statuses.get(tourKey(tour.id)) ?? null
  }));
}));

export const put = protect(Access.USER, event => respond(async () => {
  const change = parseChange(event, [WAITLIST, CANCELLED]);
  await changeTourStatus(event.auth!.email, change);
  return { eventID: change.eventID, registrationStatus: change.registrationStatus };
}));

export const putForAdmin = protect(Access.ADMIN, event => respond(async () => {
  const change = parseChange(event, [REGISTERED, CANCELLED, CHECKED_IN]);
  helpers.checkPayloadProps(change, { email: { required: true, type: "string" } });
  await changeTourStatus(change.email.toLowerCase(), change, true);
  return { eventID: change.eventID, registrationStatus: change.registrationStatus };
}));
