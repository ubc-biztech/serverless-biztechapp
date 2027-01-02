import type { Tool } from "./types";

const notImplemented = (name: string): Tool => async () => {
  throw new Error(`${name} is not implemented`);
};

// Look up, settings and wake-ups. None of these need approval.
export const openTools: Record<string, Tool> = {
  get_schedule: notImplemented("get_schedule"),
  find_people: notImplemented("find_people"),
  get_tours: notImplemented("get_tours"),
  set_nudges: notImplemented("set_nudges"),
  schedule_wake_up: notImplemented("schedule_wake_up"),
  cancel_wake_up: notImplemented("cancel_wake_up")
};

// Save a draft for the user to approve. Nothing is sent or changed.
export const proposeTools: Record<string, Tool> = {
  propose_chat: notImplemented("propose_chat"),
  propose_cancel: notImplemented("propose_cancel"),
  propose_tour_waitlist: notImplemented("propose_tour_waitlist")
};

// Runs the saved draft. Only offered on a turn where the user said go.
export const confirmTools: Record<string, Tool> = {
  confirm_pending: notImplemented("confirm_pending")
};
