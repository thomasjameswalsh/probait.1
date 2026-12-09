import "server-only";

import { normalisePostcodeDistrict } from "@/lib/utils/postcode-format";
import { validatePostcodeDistrict } from "./validate-district";
import type { DistrictValidationResult } from "./validate-district";


type InputDistrictValidationResult =
    {
        input: string,
        result: DistrictValidationResult,
    };
export type DistrictsValidationResults = InputDistrictValidationResult[];


const BATCH_SIZE = 10;


export function getNormalisedDistrictSet(
    inputs: readonly string[],
): Set<string> {
    return new Set<string>(inputs.map(normalisePostcodeDistrict));
}


export async function validatePostcodeDistricts(
    inputs: ReadonlySet<string>,
): Promise<DistrictsValidationResults> {
    const count = inputs.size;
    const results: DistrictsValidationResults = [];

    const inputsAsArray = [...inputs];
    for ( let i = 0; i < count; i += BATCH_SIZE) {
        const batch = inputsAsArray.slice(
            i,
            i + BATCH_SIZE,
        );

        const validated: InputDistrictValidationResult[] = await Promise.all(
            batch.map(async (input) => ({
                input,
                result: await validatePostcodeDistrict(input),
            })),
        );

        results.push(...validated);
    }

    return results;
}