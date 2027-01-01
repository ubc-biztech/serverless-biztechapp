export type Slot = {
  slotID: string;
  startTime: number;
  endTime: number;
  location: string;
};

// Stored on the biztechEvents item as `coffeeChat`.
export type CoffeeChatConfig = {
  requestsOpen: boolean;
  slots: Slot[];
};

export type EventKey = {
  eventID: string;
  year: number;
  // "eventID;year", the partition key used by both coffee chat tables
  key: string;
};

export type Caller = {
  email: string;
  profileID: string;
};

export type SlotRowStatus = "free" | "booked" | "blocked";

// One row per person per slot they've marked. No row means unavailable.
export type SlotRow = {
  "eventID;year": string;
  "profileID#slotID": string;
  status: SlotRowStatus;
  chatID?: string;
  updatedAt: number;
};

export type AvailabilityItem = Slot & {
  status: SlotRowStatus | "none";
  chatID?: string;
};

export type Person = {
  profileID: string;
  name: string;
  type: "attendee" | "partner";
  title?: string;
  profilePictureURL?: string;
};

export type DirectoryPerson = Person & { freeSlotIDs: string[] };
