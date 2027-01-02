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

export type ChatStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "expired"
  | "cancelled";

export type CoffeeChat = {
  id: string;
  "eventID;year": string;
  requesterProfileID: string;
  requesteeProfileID: string;
  slotID: string;
  note?: string;
  status: ChatStatus;
  createdAt: number;
  // min(createdAt + EXPIRY_MINUTES, slot start)
  expiresAt: number;
  updatedAt: number;
};

// A chat from one participant's point of view.
export type ChatView = {
  id: string;
  role: "requester" | "requestee";
  otherPerson: Person | null;
  slotID: string;
  startTime?: number;
  endTime?: number;
  location?: string;
  note?: string;
  status: ChatStatus;
  createdAt: number;
  expiresAt: number;
};

export type AdminChatView = Omit<ChatView, "role" | "otherPerson"> & {
  requester: Person | null;
  requestee: Person | null;
  updatedAt: number;
};
