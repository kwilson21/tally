import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import { APPLE_CARD_KEPT, forgetCardPayDeposits } from "./first-tally";
import { suggestBankNames } from "./merchant-names";
import { accounts, balanceHistory, plaidItems, transactions } from "./schema";

export type AppleCardHistoryFacts = {
	bankEarliest: string | null;
	connected: number;
	loading: number;
	cardEarliest: string | null;
	cards: number;
};

/** Reads the bank and Apple Card history facts used to determine when Apple Card history starts. */
export async function appleCardHistoryFacts(
	db: D1Database,
): Promise<AppleCardHistoryFacts> {
	const orm = drizzle(db);

	const [
		bankEarliestRows,
		connectedRows,
		loadingRows,
		cardEarliestRows,
		cardRows,
	] = await orm.batch([
		orm
			.select({ earliest: sql<string | null>`MIN(${transactions.date})` })
			.from(transactions)
			.innerJoin(accounts, eq(accounts.id, transactions.accountId))
			.where(isNotNull(accounts.plaidItemId)),
		orm
			.select({ n: count() })
			.from(plaidItems)
			.where(isNull(plaidItems.disconnectedAt)),
		orm
			.select({ n: count() })
			.from(plaidItems)
			.where(
				and(
					isNull(plaidItems.disconnectedAt),
					isNull(plaidItems.historyCompleteAt),
				),
			),
		orm
			.select({ earliest: sql<string | null>`MIN(${transactions.date})` })
			.from(transactions)
			.innerJoin(accounts, eq(accounts.id, transactions.accountId))
			.where(eq(accounts.subtype, "apple_card")),
		orm
			.select({ n: count() })
			.from(accounts)
			.where(eq(accounts.subtype, "apple_card")),
	]);

	return {
		bankEarliest: bankEarliestRows[0]?.earliest ?? null,
		connected: connectedRows[0]?.n ?? 0,
		loading: loadingRows[0]?.n ?? 0,
		cardEarliest: cardEarliestRows[0]?.earliest ?? null,
		cards: cardRows[0]?.n ?? 0,
	};
}

/**
 * The twins Tally already holds on the Apple Card for `keys`, read with `json_each` so arbitrarily many keys fit in
 * one D1 bind parameter.
 */
export async function heldAppleCardTwins(
	db: D1Database,
	keys: string[],
): Promise<Map<string, Set<number>>> {
	const held = new Map<string, Set<number>>();

	if (keys.length === 0) return held;

	// Stays raw: json_each(?) avoids D1's 100-bind limit when checking large uploads.
	const found = await db
		.prepare(
			`SELECT t.upload_key AS key, t.upload_twin AS twin
			FROM transactions t JOIN accounts a ON a.id = t.account_id
			WHERE a.subtype = 'apple_card' AND t.upload_key IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(keys))
		.all<{ key: string; twin: number }>();

	for (const { key, twin } of found.results) {
		const twins = held.get(key) ?? new Set<number>();
		twins.add(twin);
		held.set(key, twins);
	}

	return held;
}

export type AppleCardUploadChunkRow = {
	date: string;
	amountCents: number;
	description: string;
	merchant: string | null;
	category: string | null;
	excluded: number;
	key: string;
	twin: number;
};

/**
 * Saves an Apple Card upload in one atomic D1 batch: ensures the Apple Card account exists, updates its balance and
 * upload dates, inserts new rows via `json_each` with partial-index `ON CONFLICT` deduplication, records balance
 * history, and suggests merchant names.
 */
export async function saveAppleCardUpload(
	db: D1Database,
	input: {
		rowChunks: AppleCardUploadChunkRow[][];
		today: string;
		balanceCents: number | null;
		by: string;
		names: string[];
	},
): Promise<{ accountId: number; addedIds: number[] }> {
	const { rowChunks, today, balanceCents, by, names } = input;

	// Stays raw batch: partial-index ON CONFLICT(subtype) WHERE ..., json_each bulk insert with partial-index
	// ON CONFLICT(account_id, upload_key, upload_twin) WHERE ..., and suggestBankNames run atomically together.
	const statements: D1PreparedStatement[] = [
		db.prepare(
			`INSERT INTO accounts (name, type, subtype, is_liability) VALUES ('Apple Card', 'credit', 'apple_card', 1)
			 ON CONFLICT(subtype) WHERE subtype = 'apple_card' DO NOTHING`,
		),
		// A balance typed now becomes the account's; counted_from starts the chart only when no balance counted before
		// (balance_on was NULL: the card is new, or Remove cleared it).
		db
			.prepare(
				`UPDATE accounts SET
					uploaded_on = ?,
					removed_at = NULL,
					balance_cents = CASE WHEN ? IS NULL THEN balance_cents ELSE ? END,
					balance_on = CASE WHEN ? IS NULL THEN balance_on ELSE ? END,
					counted_from = CASE WHEN ? IS NOT NULL AND balance_on IS NULL THEN ? ELSE counted_from END
				WHERE subtype = 'apple_card'
				RETURNING id`,
			)
			.bind(
				today,
				balanceCents,
				balanceCents,
				balanceCents,
				today,
				balanceCents,
				today,
			),
	];

	for (const chunk of rowChunks)
		statements.push(
			db
				.prepare(
					`INSERT INTO transactions (account_id, date, amount_cents, raw_name, merchant_name, apple_category, pending,
						excluded, excluded_source, credit_reviewed, upload_key, upload_twin, updated_by)
					SELECT (SELECT id FROM accounts WHERE subtype = 'apple_card'),
						json_extract(value, '$.date'), json_extract(value, '$.amountCents'),
						json_extract(value, '$.description'), json_extract(value, '$.merchant'), json_extract(value, '$.category'), 0,
						json_extract(value, '$.excluded'),
						CASE WHEN json_extract(value, '$.excluded') = 1 THEN 'plaid' ELSE NULL END,
						CASE WHEN json_extract(value, '$.amountCents') < 0 THEN 0 ELSE 1 END,
						json_extract(value, '$.key'), json_extract(value, '$.twin'), ?
					FROM json_each(?) WHERE 1
					ON CONFLICT (account_id, upload_key, upload_twin) WHERE upload_key IS NOT NULL DO NOTHING
					RETURNING id`,
				)
				.bind(by, JSON.stringify(chunk)),
		);

	if (balanceCents !== null)
		statements.push(
			db
				.prepare(
					`INSERT INTO balance_history (account_id, date, balance_cents)
					SELECT id, ?, ? FROM accounts WHERE subtype = 'apple_card'
					ON CONFLICT(account_id, date) DO UPDATE SET balance_cents = excluded.balance_cents`,
				)
				.bind(today, balanceCents),
		);

	if (names.length > 0)
		statements.push(...suggestBankNames(db, names, "1", []));

	const results = await db.batch<{ id: number }>(statements);
	const accountId = results[1]?.results[0]?.id;

	if (accountId === undefined)
		throw new Error("The Apple Card account wasn't found after its upload");

	const addedIds = results
		.slice(2, 2 + rowChunks.length)
		.flatMap((result) => result.results.map((stored) => stored.id));

	return { accountId, addedIds };
}

/** The latest transaction date across connected/linked bank accounts, or null when none exist. */
export async function latestBankTransactionDate(
	db: D1Database,
): Promise<string | null> {
	const latest = await drizzle(db)
		.select({ date: sql<string | null>`max(${transactions.date})` })
		.from(transactions)
		.innerJoin(accounts, eq(accounts.id, transactions.accountId))
		.where(isNotNull(accounts.plaidItemId))
		.get();

	return latest?.date ?? null;
}

/**
 * The demo's card keeps its months: a balance on each day the seeded banks have one, from the first of them, typed on the
 * anchor. Without this the demo's line would start on the day of the sample instead of six months back.
 */
export async function seedDemoCardMonths(
	db: D1Database,
	anchor: string,
	balanceCents: number,
): Promise<void> {
	const orm = drizzle(db);
	const seeded = alias(balanceHistory, "h");
	const seededBank = alias(accounts, "a");

	await orm.batch([
		orm
			.insert(balanceHistory)
			.select(
				orm
					.select({
						accountId:
							sql<number>`(SELECT id FROM accounts WHERE subtype = 'apple_card')`.as(
								"account_id",
							),
						date: seeded.date,
						balanceCents: sql<number>`${balanceCents}`.as("balance_cents"),
					})
					.from(seeded)
					.innerJoin(seededBank, eq(seededBank.id, seeded.accountId))
					.where(isNotNull(seededBank.plaidItemId))
					.groupBy(seeded.date),
			)
			.onConflictDoUpdate({
				target: [balanceHistory.accountId, balanceHistory.date],
				set: { balanceCents: sql`excluded.balance_cents` },
			}),
		orm
			.update(accounts)
			.set({
				balanceOn: anchor,
				countedFrom: sql`(${orm
					.select({ earliest: sql<string>`MIN(${seeded.date})` })
					.from(seeded)
					.innerJoin(seededBank, eq(seededBank.id, seeded.accountId))
					.where(isNotNull(seededBank.plaidItemId))})`,
			})
			.where(eq(accounts.subtype, "apple_card")),
	]);
}

/** The card's transactions a person can see: split parts don't count (as Disconnect's page counts them). */
export async function cardTransactionCount(
	db: D1Database,
	accountId: number,
): Promise<number> {
	const row = await drizzle(db)
		.select({
			n: sql<number>`COUNT(CASE WHEN ${transactions.isSplit} = 0 THEN 1 END)`,
		})
		.from(transactions)
		.where(eq(transactions.accountId, accountId))
		.get();

	return row?.n ?? 0;
}

/**
 * Removes the Apple Card (optionally deleting its transactions, balance history, and account row) in one atomic D1
 * batch. Returns true if this call removed the kept card, false if it was already removed.
 */
export async function removeAppleCardAccount(
	db: D1Database,
	deleteHistory: boolean,
): Promise<boolean> {
	// Stays raw batch: forgetCardPayDeposits and APPLE_CARD_KEPT guards run atomically with the deletes/update.
	const statements = deleteHistory
		? [
				forgetCardPayDeposits(db),
				db.prepare(
					`DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE subtype = 'apple_card') AND ${APPLE_CARD_KEPT}`,
				),
				db.prepare(
					`DELETE FROM balance_history WHERE account_id IN (SELECT id FROM accounts WHERE subtype = 'apple_card') AND ${APPLE_CARD_KEPT}`,
				),
				db.prepare(
					"DELETE FROM accounts WHERE subtype = 'apple_card' AND removed_at IS NULL",
				),
			]
		: [
				db.prepare(
					"UPDATE accounts SET removed_at = datetime('now'), balance_on = NULL WHERE subtype = 'apple_card' AND removed_at IS NULL",
				),
			];

	const results = await db.batch(statements);

	return (results.at(-1)?.meta.changes ?? 0) > 0;
}
