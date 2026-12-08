import "server-only";

import type { PoolClient } from "pg";

import { pool } from "@/lib/db/pool";
import {
    optionalOneRow,
    requireOneRow,
} from "@/lib/db/query-helpers";

import {
    getNormalisedDistrictSet,
    validatePostcodeDistricts,
} from "@/server/postcodes/validate-districts";
import type { DistrictsValidationResults } from "@/server/postcodes/validate-districts";

import {
    setPostcodeSubscriptionQuantityInStripe,
} from "@/server/stripe/set-postcode-subscription-quantity";

import {
    upsertSubscriptionRow,
} from "@/server/billing/sync-business-subscription";

import {
    getBillingDetails,
    savePostcodeSelectionToDatabase,
} from "./set-business-postcodes-db";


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

    const readonlyInputSet: ReadonlySet<string> =
        getNormalisedDistrictSet(inputs);
    const results: DistrictsValidationResults =
        await validatePostcodeDistricts(readonlyInputSet);

    const districts = [];
    for ( const { input, result } of results ) {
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
                code:  "VALIDATION_UNAVAILABLE",
                message:
                    "Postcodes API unavailable try again later.",
            }
        }

        districts.push(result.district);
    }

    return {
        ok: true,
        districts: districts.sort(),
    };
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