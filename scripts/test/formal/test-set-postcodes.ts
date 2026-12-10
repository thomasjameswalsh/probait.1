import { pool } from "@/lib/db/pool";
import { requireOneRow } from "@/lib/db/query-helpers";
import { stripe } from "@/server/stripe/client";
import { setBusinessPostcodes } from "@/server/billing/set-business-postcodes";
import type Stripe from "stripe";

const BUSINESS_ACCOUNT_ID = "ea51dd9b-2926-4636-9c3b-bcdd9ac8a14e";

const postcodes: string[][] = [
    [],
    ["CM21", "CM20", "CM19"],
    ["CM21", "CM20", "CM19"],
    ["CM19"],
    [],
    ["CM19"],
    ["CM19", "CM23"],
    ["CM19", "CM24", "SW1A"],
    [],
];

async function main(): Promise<void> {
    try {
        for ( const districts of postcodes ) {
            console.log("\n------------------------");
            console.log("Requested selection: ", districts);

            const result = await setBusinessPostcodes(
                BUSINESS_ACCOUNT_ID,
                districts
            );
            console.log("setBusinessPostcodes result: \n", result);

            const postcodeRows = await pool.query(
                `
                SELECT district_norm, started_at, removal_effective_at
                FROM postcode_subscriptions
                WHERE business_account_id = $1
                ORDER BY district_norm, started_at;
                `,
                [BUSINESS_ACCOUNT_ID]);
            
            console.log("\nPostcode subscriptions table rows:\n");
            console.table(postcodeRows.rows);
            
            const subscriptionRows = await pool.query<{
                stripe_subscription_id: string;
                stripe_postcode_subscription_item_id: string | null;
                postcode_quantity: number;
                stripe_status: string;
            }>(
                `
                SELECT
                    stripe_subscription_id,
                    stripe_postcode_subscription_item_id,
                    postcode_quantity,
                    stripe_status
                FROM business_subscriptions
                WHERE business_account_id = $1
                    AND ended_at IS NULL;
                `,
                [BUSINESS_ACCOUNT_ID],
            );

            const dbSubscription = requireOneRow(
                subscriptionRows,
                "Find unended business subscription for postcode test",
            );

            console.log("\nDatabase subscription: ");
            console.table([dbSubscription]);

            const subscription = await stripe.subscriptions.retrieve(
                dbSubscription.stripe_subscription_id,
                { expand: ["items.data.price.product"] }
            );

            console.log("\nStripe subscription status: ", subscription.status);
            console.table(
            subscription.items.data.map((item) => ({
                name: (item.price.product as Stripe.Product).name,
                quantity: item.quantity,
            })),
        );
        }
    } finally {
        await pool.end();
    }
}

main().catch((error) => {
    console.error("Test script failed: ", error);
    process.exitCode = 1;
});