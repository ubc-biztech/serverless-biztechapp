import type Stripe from "stripe";

export async function createStripeProduct(
  stripe: Stripe,
  product: Stripe.ProductCreateParams & { id: string },
) {
  try {
    return await stripe.products.create(product);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "resource_already_exists") {
      return stripe.products.retrieve(product.id);
    }

    throw error;
  }
}
