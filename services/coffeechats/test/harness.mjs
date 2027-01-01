import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Bundles a handler file with docClient swapped for an in-test fake, so the
// real handler logic runs without AWS or DynamoDB Local.
const require = createRequire(import.meta.url);
const loaded = new Map();

export async function load(entry) {
  if (!loaded.has(entry)) {
    const out = await build({
      entryPoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      packages: "external",
      logLevel: "silent",
      plugins: [{
        name: "fake-dynamo",
        setup(build) {
          build.onResolve({ filter: /lib\/docClient/ }, () => ({ path: "docClient", namespace: "fake" }));
          build.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
            contents: "export default { send: (command) => globalThis.fakeDynamo.send(command) };"
          }));
        }
      }]
    });
    const module = { exports: {} };
    new Function("module", "exports", "require", out.outputFiles[0].text)(module, module.exports, require);
    loaded.set(entry, module.exports);
  }
  return loaded.get(entry);
}

// routes: { Get: (input) => output, Query: ..., TransactWrite: ... }
// Returns the list of calls made, as { name, input }.
export function fakeDynamo(routes) {
  const calls = [];
  globalThis.fakeDynamo = {
    async send(command) {
      const name = command.constructor.name.replace(/Command$/, "");
      calls.push({ name, input: command.input });
      if (!routes[name]) throw new Error(`Unexpected ${name} on ${command.input.TableName}`);
      return routes[name](command.input, calls);
    }
  };
  return calls;
}

export const conditionalFailure = () =>
  Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });

export const transactionCanceled = (codes) =>
  Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code }))
  });

export const ALICE = { email: "alice@example.com", profileID: "alice-p" };
export const BOB = { email: "bob@example.com", profileID: "bob-p" };
export const ADMIN = { email: "exec@ubcbiztech.com" };
export const EVENT_KEY = "blueprint;2027";

const HOUR = 3600 * 1000;
export const FUTURE = Date.now() + 24 * HOUR;
export const CONFIG = {
  requestsOpen: true,
  slots: [
    { slotID: "s1", startTime: FUTURE, endTime: FUTURE + HOUR / 2, location: "Table 1" },
    { slotID: "s2", startTime: FUTURE + HOUR, endTime: FUTURE + 1.5 * HOUR, location: "Table 2" }
  ]
};

const PEOPLE = [ALICE, BOB];

// Answers the Gets every user endpoint makes: user, registration, event config.
export function baseGet({ config = CONFIG, registered = true, extra } = {}) {
  return (input) => {
    const name = input.TableName;
    if (name === "biztechUsers") {
      const person = PEOPLE.find((p) => p.email === input.Key.id);
      return { Item: person && { id: person.email, profileID: person.profileID } };
    }
    if (name === "biztechRegistrations") {
      return { Item: registered ? { id: input.Key.id, registrationStatus: "registered" } : undefined };
    }
    if (name === "biztechEvents") {
      return { Item: config === undefined ? undefined : { coffeeChat: config ?? undefined } };
    }
    if (extra) return extra(input);
    throw new Error(`Unexpected Get on ${name}`);
  };
}

export function event({ as = ALICE, path = {}, body } = {}) {
  return {
    pathParameters: { eventID: "blueprint", year: "2027", ...path },
    requestContext: { authorizer: { claims: { email: as.email, email_verified: "true" } } },
    body: body === undefined ? null : JSON.stringify(body)
  };
}

export async function call(handler, evt) {
  const response = await handler(evt, {}, () => {});
  return { status: response.statusCode, body: JSON.parse(response.body) };
}
