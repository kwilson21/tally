import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { transactions } from "./schema";

/**
 * Creates the guarded local account and transaction in one D1 batch, and returns the saved entry's
 * own merchant and amount, which the reply is built from. The same entry key a second time (the
 * form posted again after a lost reply or a failed render) changes nothing: the first save stands,
 * whatever the form says now, since the person may have split or edited that entry since. So the
 * reply reads the stored row, and names what was really saved.
 */
export async function saveCash(
	db: D1Database,
	value: {
		date: string;
		amountCents: number;
		merchant: string;
		categoryId: number;
		note: string | null;
	},
	by: string,
	entryKey: string | null = null,
): Promise<{
	id: number;
	merchant: string;
	amountCents: number;
	categoryId: number;
	/** False when the entry key was already stored, so this call stored nothing (a repost). */
	inserted: boolean;
}> {
	// Stays raw: both statements use partial-index conflict targets, which Drizzle's onConflictDoNothing cannot place (its where renders after DO NOTHING, which SQLite rejects).
	const results = await db.batch([
		db.prepare(
			"INSERT INTO accounts (name,type) VALUES ('Cash','cash') ON CONFLICT(type) WHERE type='cash' DO NOTHING",
		),
		db
			.prepare(`INSERT INTO transactions (account_id,date,amount_cents,raw_name,category_id,category_source,flag_income,note,updated_by,entry_key,note_state)
			VALUES ((SELECT id FROM accounts WHERE type='cash'),?,?,?,?, 'user',?,?,?,?, CASE WHEN trim(COALESCE(?,'')) = '' THEN 'unasked' ELSE 'written' END)
			ON CONFLICT(entry_key) WHERE entry_key IS NOT NULL DO NOTHING`)
			.bind(
				value.date,
				value.amountCents,
				value.merchant,
				value.categoryId,
				0,
				value.note,
				by,
				entryKey,
				value.note,
			),
	]);

	const stored = entryKey
		? await drizzle(db)
				.select({
					id: transactions.id,
					merchant: transactions.rawName,
					amountCents: transactions.amountCents,
					// The column is nullable for other rows; this entry's own insert always sets it, so the reply types it as a number.
					categoryId: sql<number>`${transactions.categoryId}`,
				})
				.from(transactions)
				.where(eq(transactions.entryKey, entryKey))
				.get()
		: null;

	// With no entry key nothing guards the insert, so it always lands. D1 returns the batch's results in
	// statement order, so results[1] is the transaction's own insert and its last_row_id is the new row.
	const row = stored ?? {
		id: Number(results[1]?.meta.last_row_id),
		merchant: value.merchant,
		amountCents: value.amountCents,
		categoryId: value.categoryId,
	};

	return { ...row, inserted: (results[1]?.meta.changes ?? 0) > 0 };
}
