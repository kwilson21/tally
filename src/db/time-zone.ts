// The household's time zone (spec §6, decision 67): one `household_settings` row, `time_zone`.
// Reading it, and the date it gives, is `householdTimeZone` and `householdToday` in src/dates.ts.
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { householdSettingUpsert } from "./household-setting";
import { householdSettings } from "./schema";

/** Reads the saved time zone, or null when unset. */
export async function readTimeZone(db: D1Database): Promise<string | null> {
	const row = await drizzle(db)
		.select({ value: householdSettings.value })
		.from(householdSettings)
		.where(eq(householdSettings.key, "time_zone"))
		.get();

	return row?.value ?? null;
}

/** Saves the zone as the household's, and touches no other setting. Callers pass a zone Settings offers. */
export async function saveTimeZone(
	db: D1Database,
	zone: string,
): Promise<void> {
	await householdSettingUpsert(db, "time_zone", zone);
}
