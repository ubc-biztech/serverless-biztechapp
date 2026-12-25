import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/events/handler.ts", {
  "../../lib/db.js": "export default globalThis.infrastructure.db;",
  "../registrations/helpers.js": "export default {};",
  "uuid": "export const v4 = () => 'new-id';",
  "@aws-sdk/client-s3": "export class S3Client {} export class PutObjectCommand {}",
  "@aws-sdk/s3-request-presigner": "export const getSignedUrl = () => {};",
});

async function save(method, body) {
  const writes = [];
  const handler = load({ db: {
    async getOne() { return method === "create" ? null : { id: "blueprint", year: 2027 }; },
    async create(item) { writes.push(item); return {}; },
    createUpdateExpression(data) { writes.push(data); return {}; },
    async updateDBCustom() { return {}; },
  } });
  const response = await handler[method]({
    requestContext: claims("organizer@ubcbiztech.com"),
    pathParameters: { id: "blueprint", year: "2027" },
    body: JSON.stringify({ id: "blueprint", year: 2027, capac: 10, ...body }),
  });
  // Values come from another VM realm, so compare plain copies.
  return { response, writes: JSON.parse(JSON.stringify(writes)) };
}

for (const method of ["create", "update"]) {
  test(`${method} keeps existing sub-check-in IDs, trims names and assigns missing IDs`, async () => {
    const { writes } = await save(method, {
      subCheckIns: [{ id: "a1f3", label: " Lunch (Hall B) ", extra: true }, { label: "Dinner" }],
    });
    assert.deepEqual(writes[0].subCheckIns, [
      { id: "a1f3", label: "Lunch (Hall B)" },
      { id: "new-id", label: "Dinner" },
    ]);
  });

  test(`${method} rejects invalid sub-check-ins without writing`, async () => {
    for (const subCheckIns of [
      "Lunch",
      null,
      [null],
      [{ id: "a", label: "  " }],
      [{ id: "a", label: "x".repeat(81) }],
      [{ id: "a;b", label: "Lunch" }],
      [{ id: "a", label: "Lunch" }, { id: "a", label: "Dinner" }],
      Array.from({ length: 51 }, (_, i) => ({ id: `${i}`, label: "Lunch" })),
    ]) {
      const { response, writes } = await save(method, { subCheckIns });
      assert.equal(response.statusCode, 400);
      assert.equal(writes.length, 0);
    }
  });
}

test("updating other event fields leaves sub-check-ins untouched", async () => {
  const { response, writes } = await save("update", { ename: "BluePrint" });
  assert.equal(response.statusCode, 200);
  assert.equal(Object.hasOwn(writes[0], "subCheckIns"), false);
});
