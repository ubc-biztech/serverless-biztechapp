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
