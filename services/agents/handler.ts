import { receiveText, runAgent } from "./helpers";
import type { AgentJob, SnsEvent, SqsEvent } from "./types";

// Neither handler has an HTTP route. Errors are thrown so AWS retries them.
export const receive = async (event: SnsEvent) => {
  for (const { Sns } of event.Records) {
    await receiveText(Sns.MessageId, Sns.Message);
  }
};

export const run = async (event: SqsEvent) => {
  for (const record of event.Records) {
    await runAgent(JSON.parse(record.body) as AgentJob);
  }
};
