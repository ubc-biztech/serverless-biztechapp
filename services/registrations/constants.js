export { REGISTRATION_STATUS } from "../../constants/registrations.js";

export const BLUEPRINT_YEAR = 2027;
export const BLUEPRINT_EVENT_KEY = `blueprint;${BLUEPRINT_YEAR}`;
export const TOUR_ID_PREFIX = "blueprint-tour-";
export const MAX_ACTIVE_TOURS = 3;
export const TRAVEL_BUFFER_MINUTES = 30;

export const STATUS_FIELD = Object.freeze({
  APPLICATION: "applicationStatus",
  REGISTRATION: "registrationStatus"
});
