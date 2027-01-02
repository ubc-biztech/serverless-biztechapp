export interface SnsEvent {
  Records: { Sns: { MessageId: string; Message: string } }[];
}

export interface SqsEvent {
  Records: { messageId: string; body: string }[];
}

// What goes on the queue
export type AgentJob =
  | { type: "text"; userId: string; messageId: string; text: string }
  | { type: "wake_up"; userId: string; wakeUpID: string };

// userId is the partition key, createdAt#id is the sort key
export type AgentMessage = {
  userId: string;
  "createdAt#id": string;
  role: "user" | "assistant";
  text: string;
  expiresAt: number;
};

// userId comes from the linked phone number, never from the model
export type ToolContext = { userId: string };

export type Tool = (
  args: Record<string, unknown>,
  context: ToolContext
) => Promise<unknown>;
