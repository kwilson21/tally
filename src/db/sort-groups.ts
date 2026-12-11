import { asc, count, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { STILL_ON_SQL } from "./ai-switches";
import {
	type ReaskMark,
	reaskClearStatement,
	reaskRestoreStatement,
} from "./resort-run";
import {
	categories as categoriesTable,
	householdPeople,
	householdSettings,
	plaidItems,
} from "./schema";

export async function connectedBankCount(db: D1Database): Promise<number> {
	const row = await drizzle(db)
		.select({ n: count() })
		.from(plaidItems)
		.where(isNull(plaidItems.disconnectedAt))
		.get();

	return row?.n ?? 0;
}

export async function activeCategoryOptions(
	db: D1Database,
): Promise<{ id: number; name: string }[]> {
	return drizzle(db)
		.select({ id: categoriesTable.id, name: categoriesTable.name })
		.from(categoriesTable)
		.where(eq(categoriesTable.archived, 0))
		.orderBy(asc(categoriesTable.sortOrder));
}

export async function householdPeopleOptions(
	db: D1Database,
): Promise<{ id: number; name: string }[]> {
	return drizzle(db)
		.select({ id: householdPeople.id, name: householdPeople.name })
		.from(householdPeople)
		.orderBy(asc(householdPeople.id));
}

export async function reservedGrant(
	db: D1Database,
	reservedKey: string,
): Promise<number | null> {
	const kept = await drizzle(db)
		.select({ value: householdSettings.value })
		.from(householdSettings)
		.where(eq(householdSettings.key, reservedKey))
		.get();

	return kept ? Number(kept.value) : null;
}

/**
 * The lookup's mark for one answered row (spec §5, lookup_cleared), saved right after the row's answer update so it lands
 * only when that update did (changes() > 0), and only while the lookup switch is still on.
 */
export function lookupMarkStatement(
	db: D1Database,
	id: number,
	mark: { inputMark: string; cleared: boolean },
	stillOn: string,
): D1PreparedStatement {
	// stays raw: an INSERT..SELECT that reads changes() and a shared STILL_ON_SQL guard, batched with raw statements (decision 179)
	return db
		.prepare(
			`INSERT INTO lookup_cleared (transaction_id, input_mark, cleared)
			SELECT ?, ?, CASE WHEN ? = 1 AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = ?
				AND t.category_confidence IS NOT NULL AND (t.category_source IS NULL OR t.category_source = 'jev')) THEN 1 ELSE 0 END
			WHERE changes() > 0 AND ${STILL_ON_SQL}
			ON CONFLICT(transaction_id) DO UPDATE SET input_mark = excluded.input_mark, cleared = excluded.cleared`,
		)
		.bind(id, mark.inputMark, mark.cleared ? 1 : 0, id, stillOn);
}

/** Clears re-ask marks atomically under the sorting turn. */
export async function clearReaskMarks(
	db: D1Database,
	cleared: ReaskMark[],
	turnId: string,
): Promise<void> {
	if (cleared.length === 0) return;
	await db.batch([reaskClearStatement(db, cleared, turnId)]);
}

/** Restores re-ask marks atomically under the sorting turn. */
export async function restoreReaskMarks(
	db: D1Database,
	cleared: ReaskMark[],
	turnId: string,
): Promise<void> {
	if (cleared.length === 0) return;
	await db.batch(
		cleared.map((mark) => reaskRestoreStatement(db, mark, turnId)),
	);
}

/**
 * Commits a sorting group's atomic batch and checks the sorting turn release.
 * Returns `{ committed: false }` when the save already went through, throws `"sorting turn taken"` when another group
 * holds the turn, or returns `{ committed: true, results }` when the batch released the turn.
 */
export async function commitSortGroupBatch(
	db: D1Database,
	statements: D1PreparedStatement[],
	reservedKey: string,
): Promise<{ committed: false } | { committed: true; results: D1Result[] }> {
	const saved = await db.batch(statements);

	if ((saved.at(-1)?.meta.changes ?? 0) === 0) {
		const record = await drizzle(db)
			.select({ key: householdSettings.key })
			.from(householdSettings)
			.where(eq(householdSettings.key, reservedKey))
			.get();

		if (record) throw new Error("sorting turn taken");

		return { committed: false };
	}

	return { committed: true, results: saved };
}
