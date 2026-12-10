import { desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { accounts, categories, householdPeople, transactions } from "./schema";

export type CsvExportRow = {
	date: string;
	raw_name: string;
	display_name: string | null;
	own_name: string | null;
	amount_cents: number;
	category: string | null;
	excluded: number;
	kind: string | null;
	for_person: string;
	note: string | null;
	account: string;
};

export async function loadTransactionsForCsv(
	db: D1Database,
): Promise<CsvExportRow[]> {
	const merchantKeyExpr = sql`COALESCE(NULLIF(transactions.merchant_name, ''), transactions.raw_name)`;

	return drizzle(db)
		.select({
			date: transactions.date,
			raw_name: transactions.rawName,
			display_name: sql<
				string | null
			>`(SELECT m.display_name FROM merchants m WHERE m.raw_name = ${merchantKeyExpr})`,
			own_name: transactions.ownName,
			amount_cents: transactions.amountCents,
			category: categories.name,
			excluded: transactions.excluded,
			kind: sql<
				string | null
			>`CASE ${transactions.kind} WHEN 'subscription' THEN 'Subscription' WHEN 'one_off' THEN 'One-off' WHEN 'bill' THEN 'Bill' WHEN 'transfer' THEN 'Transfer' END`,
			for_person: sql<string>`COALESCE(${householdPeople.name}, 'no one')`,
			note: transactions.note,
			account: accounts.name,
		})
		.from(transactions)
		.innerJoin(accounts, eq(accounts.id, transactions.accountId))
		.leftJoin(categories, eq(categories.id, transactions.categoryId))
		.leftJoin(householdPeople, eq(householdPeople.id, transactions.forPersonId))
		.where(eq(transactions.isSplit, 0))
		.orderBy(desc(transactions.date), desc(transactions.id))
		.all();
}

/** Stays raw D1 batch: runs the allowlisted table selects + custom export statements in one atomic snapshot. */
export async function loadTallyExportBatch(
	db: D1Database,
	tables: readonly (readonly [string, string])[],
	plaidItemsSql: string,
	documentsSql: string,
) {
	const results = await db.batch([
		...tables.map(([table, columns]) =>
			db.prepare(`SELECT ${columns} FROM ${table}`),
		),
		db.prepare(plaidItemsSql),
		db.prepare(documentsSql),
	]);

	const [plaidItems, documents] = results.slice(tables.length);

	return {
		tables: Object.fromEntries(
			tables.map(([table], index) => [table, results[index]?.results]),
		),
		plaid_items: plaidItems?.results,
		documents: documents?.results,
	};
}
