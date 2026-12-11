import {
	activateBillInDb,
	type BillFields,
	insertBillInDb,
	insertBillStatements,
	updateBillInDb,
} from "../db/bills";

export { type BillFields, insertBillStatements };

/**
 * Adds a bill. False, with nothing written, when an active bill already has its name. Its merchant text
 * is a key, not the bank's raw text from before Phase 3.5, so `merchant_raw_text` is 0 (spec §6.1).
 */
export async function insertBill(
	db: D1Database,
	f: BillFields,
	/** The household's day (YYYY-MM-DD) when the caller has it; read here otherwise. */
	today?: string,
): Promise<boolean> {
	return insertBillInDb(db, f, today);
}

/**
 * Changes a bill. False, with nothing written, when another active bill has the new name. A name
 * that is the bill's own, as it is stored (spaces and A to Z case aside), is never checked, so a
 * bill that already shares its name with another one (the data may hold such pairs from before this
 * rule) can still have its amount or day changed; only a new name has to be free.
 */
export async function updateBill(
	db: D1Database,
	id: number,
	f: BillFields,
	dropDismissals: boolean,
	/** The household's month (YYYY-MM) when the caller has it, which a changed amount applies from. */
	month?: string,
): Promise<boolean> {
	return updateBillInDb(db, id, f, dropDismissals, month);
}

/**
 * Makes a bill active under `name`, which is its own name or a new one typed to get past a repeat.
 * False, with nothing written, when another active bill has that name or there is no such bill.
 */
export async function activateBill(
	db: D1Database,
	id: number,
	name: string,
): Promise<boolean> {
	return activateBillInDb(db, id, name);
}
