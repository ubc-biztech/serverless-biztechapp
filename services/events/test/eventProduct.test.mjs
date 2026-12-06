import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/events/handler.ts", {
  "../../lib/db.js": "export default globalThis.infrastructure.db;",
  "../registrations/helpers.js": "export default {};",
  "uuid": "export const v4 = () => 'test-id';",
  "@aws-sdk/client-s3": "export class S3Client {} export class PutObjectCommand {}",
  "@aws-sdk/s3-request-presigner": "export const getSignedUrl = () => {};",
  "stripe": "export default class Stripe { products = globalThis.infrastructure.products; }",
});

function fixture(pricing, stripeError) {
  const calls = [];
  const handler = load({
    db: {
      async getOne() { return null; },
      async create() { calls.push(["saveEvent"]); return {}; },
    },
    products: {
      async create(product) {
        calls.push(["createProduct", JSON.parse(JSON.stringify(product))]);
        if (stripeError) throw stripeError;
        return product;
      },
    },
  }, { STRIPE_DEV_KEY: "test-key" });
  return {
    calls,
    run: () => handler.create({
      requestContext: claims("organizer@ubcbiztech.com"),
      body: JSON.stringify({
        id: "summer-gala",
        year: 2026,
        ename: "Summer Gala",
        description: "Summer event",
        imageUrl: "https://example.test/gala.png",
        capac: 10,
        pricing,
        isPublished: false,
      }),
    }),
  };
}

test("creates a Stripe product before saving a paid event draft", async () => {
  for (const pricing of [{ members: 10 }, { members: 0, nonMembers: 15 }]) {
    const { calls, run } = fixture(pricing);
    assert.equal((await run()).statusCode, 201);
    assert.deepEqual(calls, [
      ["createProduct", {
        id: "summer-gala_2026",
        name: "Summer Gala (2026)",
        description: "Summer event",
        images: ["https://example.test/gala.png"],
        metadata: { eventId: "summer-gala", year: "2026" },
      }],
      ["saveEvent"],
    ]);
  }
});

test("saves free events without calling Stripe", async () => {
  for (const pricing of [undefined, { members: 0, nonMembers: 0 }]) {
    const { calls, run } = fixture(pricing);
    assert.equal((await run()).statusCode, 201);
    assert.deepEqual(calls, [["saveEvent"]]);
  }
});

test("leaves the event unsaved when Stripe product creation fails", async () => {
  const { calls, run } = fixture({ members: 10 }, new Error("Stripe unavailable"));
  assert.equal((await run()).statusCode, 500);
  assert.deepEqual(calls.map(([operation]) => operation), ["createProduct"]);
});
