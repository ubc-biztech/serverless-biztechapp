import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateHandler } from "../../../test/helpers.mjs";

const load = await isolateHandler("services/payments/handler.js", {
  "../../lib/db": "export default globalThis.infrastructure.db;",
  "../registrations/handler": "export const updateHelper = globalThis.infrastructure.updateRegistration;",
  "../registrations/helpers.js": "export default {};",
  "stripe": "module.exports = function Stripe() { return globalThis.infrastructure.stripe; };",
});

function fixture({ isMember = false, checkoutError, productError } = {}) {
  const sessions = [];
  const products = [];
  const registrationUpdates = [];
  const retrievedProducts = [];
  const stripe = {
    products: {
      async create(product) {
        products.push(product);
        if (productError) throw productError;
        return product;
      },
      async retrieve(id) {
        retrievedProducts.push(id);
        return { id };
      },
    },
    checkout: {
      sessions: {
        async create(session) {
          sessions.push(session);
          if (sessions.length === 1 && checkoutError) throw checkoutError;
          return { url: "https://checkout.example.test" };
        },
      },
    },
  };
  const handler = load({
    stripe,
    db: {
      async getOne(id, table, key) {
        if (table === "biztechEvents") {
          return { id, year: key.year, ename: "Summer Gala", pricing: { members: 10, nonMembers: 15 } };
        }
        return isMember ? { id } : null;
      },
    },
    async updateRegistration(data) { registrationUpdates.push(data); },
  }, { STRIPE_DEV_KEY: "test-key" });
  return {
    sessions,
    products,
    registrationUpdates,
    retrievedProducts,
    pay: (data) => handler.payment({ body: JSON.stringify(data) }),
  };
}

const eventPayment = {
  paymentType: "Event",
  eventID: "summer-gala",
  year: "2026",
  email: "attendee@example.test",
};

test("event checkout references the same product for both ticket prices", async () => {
  for (const isMember of [true, false]) {
    const { pay, sessions, products, registrationUpdates } = fixture({ isMember });
    assert.equal((await pay(eventPayment)).statusCode, 200);
    assert.equal(sessions.length, 1);
    const { price_data: price } = sessions[0].line_items[0];
    assert.equal(price.product, "summer-gala_2026");
    assert.equal(price.unit_amount, isMember ? 1000 : 1500);
    assert.equal(price.product_data, undefined);
    assert.equal(sessions[0].allow_promotion_codes, true);
    assert.equal(products.length, 0);
    assert.equal(registrationUpdates[0].checkoutLink, "https://checkout.example.test");
  }
});

test("a missing Stripe product is provisioned and checkout retries with the same ID", async () => {
  const { pay, sessions, products } = fixture({
    checkoutError: Object.assign(new Error("No such product"), { code: "resource_missing" }),
  });
  assert.equal((await pay(eventPayment)).statusCode, 200);
  assert.equal(products.length, 1);
  assert.equal(products[0].id, "summer-gala_2026");
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every((session) => session.line_items[0].price_data.product === products[0].id));
});

test("a checkout error other than a missing resource does not create a product", async () => {
  const { pay, sessions, products } = fixture({ checkoutError: new Error("Stripe unavailable") });
  assert.equal((await pay(eventPayment)).statusCode, 500);
  assert.equal(sessions.length, 1);
  assert.equal(products.length, 0);
});

test("membership checkout reuses one product for UBC and regular prices", async () => {
  const { pay, sessions, products, registrationUpdates } = fixture();
  for (const education of ["UBC", "Other"]) {
    assert.equal((await pay({ paymentType: "Member", education })).statusCode, 200);
  }

  const [ubcPrice, regularPrice] = sessions.map((session) => session.line_items[0].price_data);
  assert.equal(ubcPrice.product, "biztech-membership");
  assert.equal(regularPrice.product, ubcPrice.product);
  assert.equal(regularPrice.unit_amount - ubcPrice.unit_amount, 300);
  assert.ok(sessions.every((session) => session.allow_promotion_codes));
  assert.equal(ubcPrice.product_data, undefined);
  assert.equal(products.length, 0);
  assert.equal(registrationUpdates.length, 0);
});

test("the first membership checkout provisions the canonical product and retries", async () => {
  const { pay, sessions, products } = fixture({
    checkoutError: Object.assign(new Error("No such product"), { code: "resource_missing" }),
  });

  assert.equal((await pay({
    paymentType: "Member",
    paymentName: "Client-supplied name",
    paymentImages: ["https://example.test/client-image.png"],
  })).statusCode, 200);

  assert.equal(products.length, 1);
  assert.equal(products[0].id, "biztech-membership");
  assert.equal(products[0].name, "BizTech Membership");
  assert.equal(products[0].images[0], "https://imgur.com/TRiZYtG.png");
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every((session) => session.line_items[0].price_data.product === products[0].id));
});

test("concurrent membership provisioning reuses the product created by another checkout", async () => {
  const { pay, sessions, retrievedProducts } = fixture({
    checkoutError: Object.assign(new Error("No such product"), { code: "resource_missing" }),
    productError: Object.assign(new Error("Product already exists"), { code: "resource_already_exists" }),
  });
  assert.equal((await pay({ paymentType: "Member" })).statusCode, 200);
  assert.deepEqual(retrievedProducts, ["biztech-membership"]);
  assert.equal(sessions[1].line_items[0].price_data.product, "biztech-membership");
});
