import type { CoffeeChat } from "./types";

export type NotificationType =
  | "REQUEST_RECEIVED"
  | "REQUEST_ACCEPTED"
  | "REQUEST_DECLINED"
  | "REQUEST_EXPIRED"
  | "CHAT_CANCELLED";

// TODO: send through the SMS notification service once it lands. It reads the
// phone number and transactional consent from biztechUsers, so callers only
// pass a profileID. Until then this only logs.
// Never throws: a failed text must not fail the request that triggered it.
export const notify = async (
  profileID: string,
  type: NotificationType,
  chat: Pick<CoffeeChat, "id">
): Promise<void> => {
  try {
    console.log(JSON.stringify({ notify: type, profileID, chatID: chat.id }));
  } catch (err) {
    console.error("notify failed", err);
  }
};
