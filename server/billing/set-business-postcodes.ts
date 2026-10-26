import "server-only";

import type { PoolClient } from "pg";

import { pool } from "@/lib/db/pool";
import {
    optionalOneRow,
    requireOneRow,
} from "@/lib/db/query-helpers";

import {
    validatePostcodeDistrict,
} from "@/server/postcodes/validate-district";

import {
    setPostcodeSubscriptionQuantityInStripe,
} from "@/server/stripe/set-postcode-subscription-quantity";

import {
    upsertSubscriptionRow,
} from "@/server/billing/sync-business-subscription";


export type PostcodeUpdateFailure = {
    ok: false;
    code:
        | "INVALID_INPUT"
        | "INVALID_DISTRICT"
        | "VALIDATION_UNAVAILABLE"
        | "SUBSCRIPTION_UNAVAILABLE"
        | "UPDATE_FAILED";
    message: string;
};

export type ValidatedPostcodes =
    | {
        ok: true;
        districts: string[];
    }
    | PostcodeUpdateFailure;

export type SetBusinessPostcodesResult =
    | {
        ok: true;
        districts: string[];
        quantity: number;
    }
    | PostcodeUpdateFailure;

type BusinessAccountRow = {
    id: string;
    stripe_customer_id: string | null;
};

type BusinessSubscriptionRow = {
    stripe_subscription_id: string;
};

type BillingDetails = {
    customerId: string;
    subscriptionId: string;
    postcodePriceId: string;
};


const QUERY_LOCK_ACCOUNT =
    `
    SELECT id, stripe_customer_id
    FROM business_accounts
    WHERE id = $1
    FOR UPDATE;
    `;

const QUERY_SELECT_SUBSCRIPTION =
    `
    SELECT
        stripe_subscription_id
    FROM business_subscriptions
    WHERE business_account_id = $1
        AND ended_at IS NULL;
    `;

const QUERY_SELECT_PRICE_ID =
    `
    SELECT postcode_subscription_stripe_price_id
    FROM prices
    WHERE active = true;
    `;

const QUERY_CANCEL_REMOVALS =
    `
    UPDATE postcode_subscriptions
    SET
        removal_requested_at = NULL,
        removal_effective_at = NULL
    WHERE business_account_id = $1
        AND district_norm = ANY($2::text[])
        AND removal_effective_at > NOW();
    `;

const QUERY_SCHEDULE_REMOVALS =
    `
    UPDATE postcode_subscriptions AS postcode
    SET
        removal_requested_at = NOW(),
        removal_effective_at = subscription.current_period_end
    FROM business_subscriptions AS subscription
    WHERE postcode.business_account_id = $1
        AND subscription.business_account_id =
            postcode.business_account_id
        AND subscription.ended_at IS NULL
        AND postcode.removal_effective_at IS NULL
        AND NOT (
            postcode.district_norm = ANY($2::text[])
        );
    `;

const QUERY_INSERT_ADDITIONS =
    `
    INSERT INTO postcode_subscriptions (
        business_account_id,
        district_norm,
        started_at
    )
    SELECT
        $1,
        selected.district_norm,
        NOW()
    FROM unnest($2::text[]) AS selected(district_norm)
    WHERE NOT EXISTS (
        SELECT 1
        FROM postcode_subscriptions AS existing
        WHERE existing.business_account_id = $1
            AND existing.district_norm = selected.district_norm
            AND (
                existing.removal_effective_at IS NULL
                OR existing.removal_effective_at > NOW()
            )
    );
    `;


async function validatePostcodeSelection(
    inputs: readonly string[],
): Promise<ValidatedPostcodes> {
    if (
        !Array.isArray(inputs) ||
        inputs.some((input) => typeof input !== "string")
    ) {
        return {
            ok: false,
            code: "INVALID_INPUT",
            message: "Provide a list of postcode districts."
        };
    }

    const uniqueInputs = [...new Set(inputs)];
    const validated_districts = new Set<string>();
    const batchSize = 5;
    for ( let i = 0; i < uniqueInputs.length; i += batchSize ) {
        const batch = uniqueInputs.slice(
            i,
            i + batchSize,
        );

        const checked = await Promise.all(
            batch.map(async (input) => ({
                input,
                result: await validatePostcodeDistrict(input),
            })),
        );

        for ( const { input, result } of checked ) {
            if ( result.status === "invalid" ) {
                return {
                    ok: false,
                    code: "INVALID_DISTRICT",
                    message:
                        `Postcode district "${input}" was not recognised.`,
                };
            }

            if ( result.status === "unavailable" ) {
                return {
                    ok: false,
                    code: "VALIDATION_UNAVAILABLE",
                    message:
                        "API unavailable could not validate postcode districts. Try again later."
                };
            }

            validated_districts.add(result.district);
        }
    }

    return {
        ok: true,
        districts: [...validated_districts].sort(),
    };
}


async function getBillingDetails(
    client: PoolClient,
    businessAccountId: string,
): Promise<BillingDetails | null> {
    const accountResult = await client.query<BusinessAccountRow>(
        QUERY_LOCK_ACCOUNT,
        [businessAccountId],
    );
    const account = optionalOneRow(
        accountResult,
        "Find business account for postcode selection",
    );
    if ( ! account || ! account.stripe_customer_id ) {
        return null;
    }

    const subscriptionResult = await client.query<BusinessSubscriptionRow>(
        QUERY_SELECT_SUBSCRIPTION,
        [businessAccountId],
    );
    const subscription = optionalOneRow(
        subscriptionResult,
        "Find unended business subscription",
    );
    if ( ! subscription ) {
        return null;
    }

    const priceResult = await client.query<{
        postcode_subscription_stripe_price_id: string;
    }>(QUERY_SELECT_PRICE_ID);
    const price = requireOneRow(
        priceResult,
        "Find active postcode subscription stripe price ID",
    );
    if ( ! price.postcode_subscription_stripe_price_id ) {
        throw new Error(
            "Postcode subscription Stripe price ID missing",
        );
    }

    return {
        customerId: account.stripe_customer_id,
        subscriptionId: subscription.stripe_subscription_id,
        postcodePriceId: price.postcode_subscription_stripe_price_id,
    };
}

async function savePostcodeSelectionToDatabase(
    client: PoolClient,
    businessAccountId: string,
    districts: readonly string[],
): Promise<void> {
    await client.query(
        QUERY_CANCEL_REMOVALS,
        [businessAccountId, districts],
    );

    await client.query(
        QUERY_SCHEDULE_REMOVALS,
        [businessAccountId, districts],
    );

    await client.query(
        QUERY_INSERT_ADDITIONS,
        [businessAccountId, districts],
   );
}


export async function setBusinessPostcodes(
    businessAccountId: string,
    inputs: readonly string[],
): Promise<SetBusinessPostcodesResult> {
    try {
        const selection = await validatePostcodeSelection(inputs);
        if ( ! selection.ok ) {
            return selection;
        }

        const client = await pool.connect();

        let discardConnection = false;
        const { districts } = selection;
        try {
            await client.query("BEGIN");
            await client.query("SET LOCAL lock_timeout = '5s'");

            const billing = await getBillingDetails(
                client,
                businessAccountId,
            );

            if ( ! billing ) {
                await client.query("ROLLBACK");

                return {
                    ok: false,
                    code: "SUBSCRIPTION_UNAVAILABLE",
                    message: "Could not find an unended subscription to update.",
                };
            }

            const subscription =
                await setPostcodeSubscriptionQuantityInStripe(
                    billing.subscriptionId,
                    billing.customerId,
                    districts.length,
                    billing.postcodePriceId,
                );
            
            await upsertSubscriptionRow(
                client,
                businessAccountId,
                subscription,
            );

            await savePostcodeSelectionToDatabase(
                client,
                businessAccountId,
                districts,
            );

            await client.query("COMMIT");

            return {
                ok: true,
                districts,
                quantity: districts.length,
            };
        } catch ( error ) {
            try {
                await client.query("ROLLBACK");
            } catch ( rollbackError ) {
                discardConnection = true;
                console.error(
                    "Failed to roll back postcode selection: ",
                    rollbackError,
                );
            }

            throw error;
        } finally {
            client.release(discardConnection);
        }
    } catch ( error ) {
        console.error("Failed to save business postcode selection: ", {
            businessAccountId,
            error,
        });

        return {
            ok: false,
            code: "UPDATE_FAILED",
            message: "Error, postcode selection failed.\nPlease refresh the page and try again.",
        };
    }
}