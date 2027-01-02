import type { AgentJob } from "./types";

// Dedupe, look up the user by phone, handle linking codes, then queue the text
export async function receiveText(
  messageId: string,
  message: string
): Promise<void> {
  throw new Error("receiveText is not implemented");
}

// Pick the allowed tools, load context, run the model loop, then save and send the reply
export async function runAgent(job: AgentJob): Promise<void> {
  throw new Error("runAgent is not implemented");
}
