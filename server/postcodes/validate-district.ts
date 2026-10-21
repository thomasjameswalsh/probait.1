import "server-only";

import { normalisePostcodeDistrict } from "@/lib/utils/postcode-format";

// GET https://api.postcodes.io/outcodes/SW1A

export type DistrictValidationResult =
    | { status: "valid"; district: string }
    | { status: "invalid" }
    | { status: "unavailable" };


export async function validatePostcodeDistrict(
    input: string,
): Promise<DistrictValidationResult> {
    const district_norm: string = normalisePostcodeDistrict(input);
    if ( district_norm.length === 0 ) {
        return { status: "invalid" };
    }

    try {
        const response = await fetch(
            `https://api.postcodes.io/outcodes/${encodeURIComponent(district_norm)}`,
            {
                cache: "no-store",
                signal: AbortSignal.timeout(5_000),
            },
        );

        if ( response.status === 404 ) {
            return { status: "invalid" };
        }

        if ( ! response.ok ) {
            return { status: "unavailable" };
        }
        
        const data = await response.json();
        if (
            data?.status !== 200 ||
            typeof data?.result?.outcode !== "string" ||
            data.result.outcode.toUpperCase() !== district_norm
        ) {
            return { status: "unavailable" };
        }

        return {
            status: "valid",
            district: data.result.outcode.toUpperCase(),
        };
    } catch (error) {
        console.error("Postcode district lookup in postcode.io failed: ", error);
        return { status: "unavailable" };
    }
}