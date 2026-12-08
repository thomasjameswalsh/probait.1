import "server-only";

import type { PoolClient } from "pg";
import { pool } from "@/lib/db/pool";

import {
    optionalOneRow,
    requireOneRow,
} from "@/lib/db/query-helpers";


type BillingDetails = {
    customerId: string;
    subscriptionId: string;
    postcodePriceId: string;
};

type BusinessAccountRow = {
    id: string;
    stripe_customer_id: string | null;
};

type BusinessSubscriptionRow = {
    stripe_subscription_id: string;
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

const QUERY_END_POSTCODE_SUBS =
    `
    UPDATE postcode_subscriptions
    SET
        removal_requested_at = NOW(),
        removal_effective_at = NOW()
    WHERE business_account_id = $1
        AND removal_effective_at IS NULL
        AND NOT (district_norm = ANY($2::text[]));
    `;

const QUERY_ADD_POSTCODE_SUBS =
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


export async function getBillingDetails(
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


export async function savePostcodeSelectionToDatabase(
    client: PoolClient,
    businessAccountId: string,
    districts: readonly string[],
): Promise<void> {
    await client.query(
        QUERY_END_POSTCODE_SUBS,
        [businessAccountId, districts],
    );

    await client.query(
        QUERY_ADD_POSTCODE_SUBS,
        [businessAccountId, districts],
   );
}