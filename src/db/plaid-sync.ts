import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { UNPAID_BILLS_SQL } from "../bills/unpaid";
import { syncedTextRows, syncedTextsStatements } from "../lookup/texts";
import { extendLeaseSql, ownsLeaseSql } from "../machines/plaid-lease";
import { plaidAmountToCents } from "../money";
import {
	columnOf,
	jevGuessClearedByAmountSql,
	setCategoryClearedByBankSql,
} from "../plaid/category-clear";
import { mergePendingIntoPosted } from "../plaid/pending-merge";
import type {
	PlaidAccount,
	PlaidTransaction,
	SyncResponse,
} from "../plaid/sync-answers";
import { tidyName } from "../transactions/tidy-name";
import { PLAID_INCOME_CATEGORY, syncedIncomeFlagSql } from "./income";
import { merchantKeySql } from "./merchant-key";
import { pendingNameStatements, suggestBankNames } from "./merchant-names";
import { isPlaidTransferSql, plaidTransferRuleSql } from "./plaid-transfers";
import {
	SYNCED_PAYMENTS_SQL,
	unlinkUnfitPlanPaymentsSql,
} from "./planned-expenses";
import { unlinkOverRefundedManySql } from "./refunded";
import { accounts as accountsTable, plaidItems } from "./schema";

const highestParameter = (sqlText: string) =>
	Math.max(
		...[...sqlText.matchAll(/\?(\d)/g)].map((found) => Number(found[1])),
	);

/** Binds numbered `?1..?n` statements from a shared parameter vector. */
export function prepareNumberedStatements(
	db: D1Database,
	statements: readonly string[],
	values: readonly (string | number | null)[],
): D1PreparedStatement[] {
	// Stays raw: numbered ?1..?9 templates in pending-merge.ts.
	return statements.map((sqlText) =>
		db.prepare(sqlText).bind(...values.slice(0, highestParameter(sqlText))),
	);
}

/** Reads a Plaid item's encrypted token and sync cursors using Drizzle ORM. */
export async function readSyncItem(
	db: D1Database,
	itemRowId: number,
): Promise<{
	access_token_encrypted: ArrayBuffer;
	sync_cursor: string | null;
	sync_update_cursor: string | null;
} | null> {
	const item = await drizzle(db)
		.select({
			// Raw bytes: the column is read as SQL so the token stays the D1 blob (a plain blob() column is buffer mode).
			access_token_encrypted: sql<ArrayBuffer>`${plaidItems.accessTokenEncrypted}`,
			sync_cursor: plaidItems.syncCursor,
			sync_update_cursor: plaidItems.syncUpdateCursor,
		})
		.from(plaidItems)
		.where(eq(plaidItems.id, itemRowId))
		.get();

	return item ?? null;
}

/** Reads the known Plaid account ids for an item using Drizzle ORM. */
export async function readKnownPlaidAccountIds(
	db: D1Database,
	itemRowId: number,
): Promise<string[]> {
	const stored = await drizzle(db)
		.select({ plaid_account_id: accountsTable.plaidAccountId })
		.from(accountsTable)
		.where(eq(accountsTable.plaidItemId, itemRowId))
		.all();

	return stored.flatMap((a) =>
		a.plaid_account_id ? [a.plaid_account_id] : [],
	);
}

/** Jev's confidence and category suggestion columns all describe the transaction's current amount. */
const clearJevAnswersOnAmountChange = (changed: string) =>
	`category_confidence = CASE WHEN ${changed} THEN NULL ELSE category_confidence END,
	 category_suggestion_id = CASE WHEN ${changed} THEN NULL ELSE category_suggestion_id END,
	 jev_none_fit = CASE WHEN ${changed} THEN 0 ELSE jev_none_fit END,
	 jev_category_id = CASE WHEN ${changed} THEN NULL ELSE jev_category_id END,
	 jev_mixed = CASE WHEN ${changed} THEN NULL ELSE jev_mixed END,
	 jev_also_category_id = CASE WHEN ${changed} THEN NULL ELSE jev_also_category_id END,
	 income_confidence = CASE WHEN ${changed} THEN NULL ELSE income_confidence END,
	 transfer_confidence = CASE WHEN ${changed} THEN NULL ELSE transfer_confidence END`;

const merchantNameOf = (transaction: PlaidTransaction) =>
	transaction.merchant_name?.trim() || null;

function plaidNameToSuggest(transaction: PlaidTransaction): string | null {
	const name = merchantNameOf(transaction);

	if (!name) return null;

	if (name === transaction.name || name === tidyName(transaction.name)) {
		return null;
	}

	return name;
}

const suggestionPickSql = (status: string, asked: string, named: string) =>
	`CASE WHEN ${status} IN ('accepted', 'rejected') THEN 0
	   WHEN ${status} = 'pending' AND NOT (${named}) THEN 1
	   WHEN ${status} = 'pending' THEN 4
	   WHEN ${asked} = 1 THEN 2
	   ELSE 3 END`;

const bankOnlySql = (key: string) =>
	`((SELECT COUNT(*) FROM merchant_suggested_names x WHERE x.merchant_key = ${key}) = 1
	   AND EXISTS (SELECT 1 FROM merchant_suggested_names x WHERE x.merchant_key = ${key} AND x.name = ${key}))`;

const namedKeySql = (key: string) =>
	`(EXISTS (SELECT 1 FROM pair q JOIN merchants d ON d.raw_name = q.t WHERE q.k = ${key} AND d.display_name IS NOT NULL)
	   OR EXISTS (SELECT 1 FROM merchants ow WHERE ow.raw_name = ${key} AND ow.display_name IS NOT NULL))`;

const COPY_WINNERS = `WITH pair(k, t, n) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), key FROM json_each(?)),
	 src(k, n, t, pick, status, asked, display_name, default_category_id, not_a_bill) AS (
	   SELECT p.k, p.n, p.t, ${suggestionPickSql("m.suggestion_status", "m.names_asked", namedKeySql("p.k"))}, m.suggestion_status, m.names_asked,
	     m.display_name, m.default_category_id, m.not_a_bill
	   FROM pair p JOIN merchants m ON m.raw_name = p.t
	   WHERE NOT EXISTS (SELECT 1 FROM merchants x WHERE x.raw_name = p.k AND x.started_by_sync IS NOT ?)),
	 cand(k, n, t, pick, status, asked) AS (
	   SELECT k, n, t, pick, status, asked FROM src
	   UNION ALL
	   SELECT m.raw_name, -1, NULL, ${suggestionPickSql("m.suggestion_status", "m.names_asked", namedKeySql("m.raw_name"))}, m.suggestion_status, m.names_asked
	   FROM merchants m WHERE m.raw_name IN (SELECT k FROM src)),
	 winner(k, t, status, asked) AS (
	   SELECT g.k,
	     (SELECT c.t FROM cand c WHERE c.k = g.k ORDER BY c.pick, c.n LIMIT 1),
	     (SELECT c.status FROM cand c WHERE c.k = g.k ORDER BY c.pick, c.n LIMIT 1),
	     (SELECT c.asked FROM cand c WHERE c.k = g.k ORDER BY c.pick, c.n LIMIT 1)
	   FROM (SELECT DISTINCT k FROM src) g)`;

const copyMerchantRowSql = (ownsLock: string) => {
	const namedNow =
		"merchants.display_name IS NOT NULL OR excluded.display_name IS NOT NULL";

	const takeNew = `${suggestionPickSql("excluded.suggestion_status", "excluded.names_asked", namedNow)} < ${suggestionPickSql("merchants.suggestion_status", "merchants.names_asked", namedNow)}`;

	return `${COPY_WINNERS}
	 INSERT INTO merchants (raw_name, display_name, default_category_id, suggestion_status, names_asked, not_a_bill, started_by_sync)
	 SELECT w.k,
	   (SELECT s.display_name FROM src s WHERE s.k = w.k AND s.display_name IS NOT NULL ORDER BY s.n LIMIT 1),
	   (SELECT s.default_category_id FROM src s WHERE s.k = w.k AND s.default_category_id IS NOT NULL ORDER BY s.n LIMIT 1),
	   w.status, w.asked,
	   (SELECT MAX(s.not_a_bill) FROM src s WHERE s.k = w.k), ?
	 FROM winner w
	 WHERE ${ownsLock}
	 ON CONFLICT(raw_name) DO UPDATE SET
	   suggestion_status = CASE WHEN ${takeNew} THEN excluded.suggestion_status ELSE merchants.suggestion_status END,
	   names_asked = CASE WHEN ${takeNew} THEN excluded.names_asked ELSE merchants.names_asked END,
	   display_name = COALESCE(merchants.display_name, excluded.display_name),
	   default_category_id = COALESCE(merchants.default_category_id, excluded.default_category_id),
	   not_a_bill = MAX(merchants.not_a_bill, excluded.not_a_bill)`;
};

const copyPlaidNamesSql = (ownsLock: string): [string, string] => [
	`${COPY_WINNERS}
	 INSERT OR REPLACE INTO merchant_suggested_names (merchant_key, position, name)
	 SELECT w.k, s.position, s.name FROM winner w JOIN merchant_suggested_names s ON s.merchant_key = w.t
	 WHERE w.t IS NOT NULL AND ${ownsLock}`,
	`${COPY_WINNERS}
	 DELETE FROM merchant_suggested_names
	 WHERE merchant_key IN (SELECT w.k FROM winner w WHERE w.t IS NOT NULL)
	   AND position >= (SELECT CASE WHEN w2.status = 'none' THEN 0
	     ELSE (SELECT COUNT(*) FROM merchant_suggested_names s WHERE s.merchant_key = w2.t) END
	     FROM winner w2 WHERE w2.k = merchant_suggested_names.merchant_key)
	   AND ${ownsLock}`,
];

const copyNeverSuggestSql = (ownsLock: string) =>
	`WITH pair(k, t) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
	 INSERT OR IGNORE INTO never_suggest_rules (merchant_key, kind, decided_on)
	 SELECT p.k, r.kind, r.decided_on FROM pair p JOIN never_suggest_rules r ON r.merchant_key = p.t
	 WHERE ${ownsLock}`;

const withdrawOlderPlaidNamesSql = (ownsLock: string) =>
	`WITH pair(text, tidied) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
	 UPDATE merchants SET suggestion_status = 'none', names_asked = 0
	 WHERE suggestion_status = 'pending' AND display_name IS NULL AND ${bankOnlySql("merchants.raw_name")}
	   AND EXISTS (SELECT 1 FROM transactions t WHERE t.raw_name IN (SELECT text FROM pair)
	     AND t.parent_id IS NULL AND t.merchant_name = merchants.raw_name)
	   AND NOT EXISTS (
	     SELECT 1 FROM transactions c JOIN pair p ON p.text = c.raw_name
	     WHERE c.parent_id IS NULL AND c.merchant_name = merchants.raw_name
	       AND c.merchant_name != p.tidied
	       AND c.merchant_name = (SELECT n.merchant_name FROM transactions n
	         WHERE n.raw_name = c.raw_name AND n.parent_id IS NULL AND NULLIF(n.merchant_name, '') IS NOT NULL
	         ORDER BY n.date DESC, n.id DESC LIMIT 1))
	   AND NOT EXISTS (
	     SELECT 1 FROM transactions o
	     WHERE o.parent_id IS NULL AND o.merchant_name = merchants.raw_name
	       AND o.raw_name NOT IN (SELECT text FROM pair)
	       AND o.merchant_name = (SELECT n.merchant_name FROM transactions n
	         WHERE n.raw_name = o.raw_name AND n.parent_id IS NULL AND NULLIF(n.merchant_name, '') IS NOT NULL
	         ORDER BY n.date DESC, n.id DESC LIMIT 1))
	   AND ${ownsLock}`;

const newestPlaidNameCandidatesSql = `SELECT DISTINCT n.merchant_name AS value FROM json_each(?) AS a
	 JOIN transactions n ON n.id = (SELECT x.id FROM transactions x
	   WHERE x.raw_name = json_extract(a.value, '$[0]') AND x.parent_id IS NULL AND NULLIF(x.merchant_name, '') IS NOT NULL
	   ORDER BY x.date DESC, x.id DESC LIMIT 1)
	 WHERE n.merchant_name != json_extract(a.value, '$[0]') AND n.merchant_name != json_extract(a.value, '$[1]')`;

const clearStaleGuessesSql = (ownsLock: string) =>
	`UPDATE merchants SET suggestion_status = 'none', names_asked = 0
	 WHERE raw_name IN (SELECT value FROM json_each(?))
	   AND suggestion_status = 'pending' AND display_name IS NULL AND NOT ${bankOnlySql("merchants.raw_name")}
	   AND NOT EXISTS (SELECT 1 FROM transactions u WHERE u.raw_name = merchants.raw_name AND u.parent_id IS NULL AND NULLIF(u.merchant_name, '') IS NULL)
	   AND ${ownsLock}`;

const sweepStaleNamesSql = (ownsLock: string) =>
	`DELETE FROM merchant_suggested_names
	 WHERE merchant_key IN (SELECT raw_name FROM merchants WHERE suggestion_status = 'none')
	   AND ${ownsLock}`;

const SETTLE_TRIES = 3;
const OWNS_LOCK = ownsLeaseSql("?", "?");

function pagePreUpdateStatements(
	db: D1Database,
	itemRowId: number,
	lockId: string,
	changesJson: string,
): D1PreparedStatement[] {
	return [
		db
			.prepare(
				`WITH ch(pid, cents) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
			 UPDATE transactions SET refund_of_id = NULL,
			   refund_unlinked_purchase_date = (SELECT p.date FROM transactions part JOIN transactions p ON p.id = part.parent_id WHERE part.id = transactions.refund_of_id)
			 WHERE refund_of_id IN (
			   SELECT part.id FROM transactions part
			   JOIN transactions par ON par.id = part.parent_id
			   JOIN ch ON ch.pid = par.plaid_transaction_id
			   WHERE par.is_split = 1 AND par.amount_cents != ch.cents
			 ) AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cents) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
			 UPDATE transactions SET split_removed_bills = ${UNPAID_BILLS_SQL("transactions.id")}
			 WHERE is_split = 1
			   AND EXISTS (SELECT 1 FROM ch WHERE ch.pid = transactions.plaid_transaction_id AND transactions.amount_cents != ch.cents)
			   AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cents) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)),
			   par(id) AS (SELECT t.id FROM transactions t JOIN ch ON ch.pid = t.plaid_transaction_id WHERE t.is_split = 1 AND t.amount_cents != ch.cents)
			 UPDATE bill_payments SET transaction_id = (SELECT part.parent_id FROM transactions part WHERE part.id = bill_payments.transaction_id)
			 WHERE id IN (
			   SELECT MIN(bp.id) FROM bill_payments bp JOIN transactions part ON part.id = bp.transaction_id
			   WHERE part.parent_id IN (SELECT id FROM par) AND bp.status = 'dismissed' AND bp.matched_by = 'user' AND ${OWNS_LOCK}
			   GROUP BY part.parent_id, bp.bill_id, bp.period
			 )
			 AND NOT EXISTS (
			   SELECT 1 FROM bill_payments own
			   WHERE own.transaction_id = (SELECT part.parent_id FROM transactions part WHERE part.id = bill_payments.transaction_id)
			     AND own.bill_id = bill_payments.bill_id AND own.period = bill_payments.period
			     AND own.status = 'dismissed' AND own.matched_by = 'user'
			 )`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cents) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
			 DELETE FROM transactions
			 WHERE parent_id IN (
			   SELECT t.id FROM transactions t JOIN ch ON ch.pid = t.plaid_transaction_id
			   WHERE t.is_split = 1 AND t.amount_cents != ch.cents
			 ) AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cents, dt, raw, merch) AS (
			   SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
			          json_extract(value, '$[3]'), json_extract(value, '$[4]')
			   FROM json_each(?)
			 )
			 UPDATE transactions SET
			   date = (SELECT ch.dt FROM transactions par JOIN ch ON ch.pid = par.plaid_transaction_id WHERE par.id = transactions.parent_id),
			   raw_name = (SELECT ch.raw FROM transactions par JOIN ch ON ch.pid = par.plaid_transaction_id WHERE par.id = transactions.parent_id),
			   merchant_name = (SELECT ch.merch FROM transactions par JOIN ch ON ch.pid = par.plaid_transaction_id WHERE par.id = transactions.parent_id)
			 WHERE parent_id IN (
			   SELECT t.id FROM transactions t JOIN ch ON ch.pid = t.plaid_transaction_id
			   WHERE t.is_split = 1 AND t.amount_cents = ch.cents
			 ) AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cat) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[5]') FROM json_each(?))
			 UPDATE transactions SET ${plaidTransferRuleSql("(SELECT ch.cat FROM transactions par JOIN ch ON ch.pid = par.plaid_transaction_id WHERE par.id = transactions.parent_id)", "transactions.amount_cents")}
			 WHERE parent_id IN (
			   SELECT t.id FROM transactions t JOIN ch ON ch.pid = t.plaid_transaction_id
			   WHERE t.is_split = 1 AND COALESCE(t.excluded_source, '') != 'user'
			 ) AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
		db
			.prepare(
				`WITH ch(pid, cents) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
			 UPDATE ai_log SET transaction_id = NULL
			 WHERE kind = 'category' AND transaction_id IN (
			   SELECT t.id FROM transactions t JOIN ch ON ch.pid = t.plaid_transaction_id
			   WHERE ${jevGuessClearedByAmountSql(columnOf("t"), "t.amount_cents != ch.cents")}
			 ) AND ${OWNS_LOCK}`,
			)
			.bind(changesJson, itemRowId, lockId),
	];
}

function accountUpsert(
	db: D1Database,
	itemRowId: number,
	lockId: string,
	account: PlaidAccount,
): D1PreparedStatement {
	const balance =
		account.balances.current === null || account.balances.current === undefined
			? null
			: plaidAmountToCents(account.balances.current);

	return db
		.prepare(
			`INSERT INTO accounts
			(plaid_item_id, plaid_account_id, name, mask, type, subtype, is_liability, balance_cents)
		 SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0) WHERE ${OWNS_LOCK}
		 ON CONFLICT(plaid_account_id) DO UPDATE SET
			plaid_item_id = excluded.plaid_item_id, name = excluded.name, mask = excluded.mask,
			type = excluded.type, subtype = excluded.subtype,
			is_liability = excluded.is_liability,
			balance_cents = COALESCE(?, accounts.balance_cents),
			updated_at = datetime('now')`,
		)
		.bind(
			itemRowId,
			account.account_id,
			account.name,
			account.mask ?? null,
			account.type,
			account.subtype ?? null,
			account.type === "credit" || account.type === "loan" ? 1 : 0,
			balance,
			itemRowId,
			lockId,
			balance,
		);
}

function balanceSnapshots(
	db: D1Database,
	itemRowId: number,
	lockId: string,
	today: string,
	accounts: PlaidAccount[],
): D1PreparedStatement[] {
	return accounts.flatMap((account) => {
		const current = account.balances.current;

		if (current === null || current === undefined) return [];

		return db
			.prepare(
				`INSERT INTO balance_history (account_id, date, balance_cents)
			 SELECT id, ?, ? FROM accounts WHERE plaid_account_id = ? AND ${OWNS_LOCK}
			 ON CONFLICT(account_id, date) DO UPDATE SET balance_cents = excluded.balance_cents`,
			)
			.bind(
				today,
				plaidAmountToCents(current),
				account.account_id,
				itemRowId,
				lockId,
			);
	});
}

async function collectChangedIds(
	db: D1Database,
	plaidIds: string[],
	into: Set<number>,
): Promise<void> {
	if (plaidIds.length === 0) return;

	try {
		const { results } = await db
			.prepare(
				"SELECT id FROM transactions WHERE plaid_transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(JSON.stringify(plaidIds))
			.all<{ id: number }>();

		for (const row of results) into.add(row.id);
	} catch {
		console.error("plaid sync: couldn't list the changed rows");
	}
}

/**
 * Commits one Plaid `/transactions/sync` page atomically in a D1 batch (lease renewal, lookups, accounts,
 * balance snapshots, added/modified/removed transactions, pending-to-posted merges, merchant name settling,
 * and sync cursor), then collects changed transaction row ids.
 */
export async function commitSyncPage(
	db: D1Database,
	input: {
		itemRowId: number;
		lockId: string;
		page: SyncResponse;
		cursor: string | null;
		firstCursor: string | null;
		firstPage: boolean;
		accounts: PlaidAccount[];
		today: string | null;
		lookupOpen: boolean;
		historyReported: boolean;
		waitingDrops: Set<string>;
		holdAt: { cursor: string | null } | null;
		addedDuringRun: Set<string>;
		changedIds: Set<number>;
	},
): Promise<{
	inserted: number;
	holdAt: { cursor: string | null } | null;
}> {
	const {
		itemRowId,
		lockId,
		page,
		cursor,
		firstCursor,
		firstPage,
		accounts,
		today,
		lookupOpen,
		historyReported,
		waitingDrops,
		addedDuringRun,
		changedIds,
	} = input;

	let holdAt = input.holdAt;
	const added = page.added;

	const statements: D1PreparedStatement[] = [
		db.prepare(extendLeaseSql("?", "?")).bind(itemRowId, lockId),
	];

	if (lookupOpen)
		statements.push(
			...syncedTextsStatements(
				db,
				syncedTextRows(
					[...added, ...page.modified].map((transaction) => ({
						merchantKey: merchantNameOf(transaction) ?? transaction.name,
						rawName: transaction.name,
						plaidCategory:
							transaction.personal_finance_category?.primary ?? null,
					})),
				),
			),
		);

	const existingTransactionIds = new Set<string>();
	const allChanges = [...added, ...page.modified];

	if (allChanges.length > 0) {
		const existing = await db
			.prepare(
				"SELECT plaid_transaction_id FROM transactions WHERE plaid_transaction_id IN (SELECT value FROM json_each(?))",
			)
			.bind(
				JSON.stringify(
					allChanges.map((transaction) => transaction.transaction_id),
				),
			)
			.all<{ plaid_transaction_id: string }>();

		for (const row of existing.results) {
			existingTransactionIds.add(row.plaid_transaction_id);
		}
	}

	if (firstPage) {
		for (const account of accounts) {
			statements.push(accountUpsert(db, itemRowId, lockId, account));
		}

		if (today !== null) {
			statements.push(
				...balanceSnapshots(db, itemRowId, lockId, today, accounts),
			);
		}
	}

	const addedRekeyAt = new Map<number, number>();

	const pushPendingLink = (
		transaction: PlaidTransaction,
		addedIndex?: number,
	) => {
		if (transaction.pending || !transaction.pending_transaction_id) return;
		const cents = plaidAmountToCents(transaction.amount);

		if (addedIndex !== undefined)
			addedRekeyAt.set(addedIndex, statements.length);
		statements.push(
			db
				.prepare(
					`UPDATE transactions SET plaid_transaction_id = ?
					 WHERE plaid_transaction_id = ? AND pending = 1
					 AND NOT EXISTS (SELECT 1 FROM transactions WHERE plaid_transaction_id = ?) AND ${OWNS_LOCK}`,
				)
				.bind(
					transaction.transaction_id,
					transaction.pending_transaction_id,
					transaction.transaction_id,
					itemRowId,
					lockId,
				),
		);

		if (existingTransactionIds.has(transaction.transaction_id)) {
			statements.push(
				...mergePendingIntoPosted(
					db,
					itemRowId,
					lockId,
					transaction.pending_transaction_id,
					{
						id: transaction.transaction_id,
						cents,
						date: transaction.date,
						name: transaction.name,
						merchantName: merchantNameOf(transaction),
						plaidCategory:
							transaction.personal_finance_category?.primary ?? null,
					},
				),
			);
		}
	};

	const isWireText = (value: unknown): value is string =>
		typeof value === "string";

	const isOptionalWireText = (
		value: unknown,
	): value is string | null | undefined =>
		value === null || value === undefined || typeof value === "string";

	const isPlainModifiedTx = (transaction: PlaidTransaction): boolean =>
		isWireText(transaction.transaction_id) &&
		isWireText(transaction.date) &&
		isWireText(transaction.name) &&
		isOptionalWireText(transaction.merchant_name) &&
		isOptionalWireText(transaction.personal_finance_category?.primary) &&
		isOptionalWireText(transaction.personal_finance_category?.detailed);

	const isPlainSyncedTx = (transaction: PlaidTransaction): boolean =>
		isWireText(transaction.account_id) && isPlainModifiedTx(transaction);

	const changeTuple = (transaction: PlaidTransaction) => [
		transaction.transaction_id,
		plaidAmountToCents(transaction.amount),
		transaction.date,
		transaction.name,
		merchantNameOf(transaction),
		transaction.personal_finance_category?.primary ?? null,
	];

	const modifiedUpdateBody = `UPDATE transactions SET
	   date = row.dt,
	   split_removed_from_cents = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != row.cents THEN transactions.amount_cents ELSE transactions.split_removed_from_cents END,
	   ${setCategoryClearedByBankSql(columnOf("transactions"), {
				amount: "transactions.amount_cents != row.cents",
				merchant: `${merchantKeySql("transactions")} != row.newKey`,
			})},
	   ${clearJevAnswersOnAmountChange("transactions.amount_cents != row.cents")},
	   is_split = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != row.cents THEN 0 ELSE transactions.is_split END,
	   amount_cents = row.cents, raw_name = row.raw, merchant_name = row.merch,
	   plaid_category = row.pcat, plaid_detailed_category = row.pdcat, pending = row.pend,
	   ${plaidTransferRuleSql("row.pcat", "row.cents")},
	   flag_income = ${syncedIncomeFlagSql("transactions", "row.pcat", "row.cents")},
	   income_source = CASE WHEN transactions.income_source = 'jev' AND transactions.amount_cents != row.cents THEN NULL ELSE transactions.income_source END,
	   credit_reviewed = CASE WHEN transactions.credit_reviewed_by = 'user' THEN transactions.credit_reviewed WHEN transactions.amount_cents = row.cents THEN transactions.credit_reviewed WHEN row.cents < 0 THEN 0 ELSE 1 END,
	   credit_reviewed_by = CASE WHEN transactions.credit_reviewed_by = 'jev' AND transactions.amount_cents != row.cents THEN NULL ELSE transactions.credit_reviewed_by END,
	   updated_at = datetime('now')
	 FROM row
	 WHERE transactions.plaid_transaction_id = row.pid AND ${OWNS_LOCK}`;

	const addedIds = new Set(added.map((t) => t.transaction_id));

	const hasDuplicateIds =
		allChanges.length !== new Set(allChanges.map((t) => t.transaction_id)).size;

	const samePagePendingPair =
		addedIds.size > 0 &&
		allChanges.some(
			(t) =>
				!t.pending &&
				isWireText(t.pending_transaction_id) &&
				addedIds.has(t.pending_transaction_id),
		);

	const useBulkPageBatch =
		!hasDuplicateIds &&
		!samePagePendingPair &&
		added.every(isPlainSyncedTx) &&
		page.modified.every(isPlainModifiedTx);

	const addedUpsertIndices: number[] = [];

	if (useBulkPageBatch) {
		for (const [index, transaction] of added.entries()) {
			pushPendingLink(transaction, index);
		}

		for (const transaction of page.modified) {
			if (
				isWireText(transaction.pending_transaction_id) &&
				transaction.pending_transaction_id.length > 0
			)
				pushPendingLink(transaction);
		}

		if (allChanges.length > 0) {
			statements.push(
				...pagePreUpdateStatements(
					db,
					itemRowId,
					lockId,
					JSON.stringify(allChanges.map(changeTuple)),
				),
			);
		}

		if (added.length > 0) {
			addedUpsertIndices.push(statements.length);

			const addedJson = JSON.stringify(
				added.map((transaction) => [
					transaction.transaction_id,
					transaction.account_id,
					transaction.date,
					plaidAmountToCents(transaction.amount),
					transaction.name,
					merchantNameOf(transaction),
					transaction.personal_finance_category?.primary ?? null,
					transaction.personal_finance_category?.detailed ?? null,
					transaction.pending ? 1 : 0,
				]),
			);

			statements.push(
				db
					.prepare(
						`WITH row(pid, acc, dt, cents, raw, merch, pcat, pdcat, pend) AS (
						   SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
						          json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'),
						          json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]')
						   FROM json_each(?)
						 )
						 INSERT INTO transactions
						   (plaid_transaction_id, account_id, date, amount_cents, raw_name, merchant_name, plaid_category, plaid_detailed_category, credit_reviewed, flag_income, excluded, excluded_source, pending)
						 SELECT r.pid, a.id, r.dt, r.cents, r.raw, r.merch, r.pcat, r.pdcat,
						   CASE WHEN r.cents < 0 THEN 0 ELSE 1 END,
						   CASE WHEN r.pcat = '${PLAID_INCOME_CATEGORY}' AND r.cents < 0 THEN 1 ELSE 0 END,
						   CASE WHEN ${isPlaidTransferSql("r.pcat")} THEN 1 ELSE 0 END,
						   CASE WHEN ${isPlaidTransferSql("r.pcat")} THEN 'plaid' ELSE NULL END,
						   r.pend
						 FROM row r JOIN accounts a ON a.plaid_account_id = r.acc
						 WHERE ${OWNS_LOCK}
						 ON CONFLICT(plaid_transaction_id) DO UPDATE SET
						   date = excluded.date,
						   flag_income = ${syncedIncomeFlagSql("transactions", "excluded.plaid_category", "excluded.amount_cents")},
						   income_source = CASE WHEN transactions.income_source = 'jev' AND transactions.amount_cents != excluded.amount_cents THEN NULL ELSE transactions.income_source END,
						   credit_reviewed = CASE WHEN transactions.credit_reviewed_by = 'user' THEN transactions.credit_reviewed WHEN transactions.amount_cents = excluded.amount_cents THEN transactions.credit_reviewed WHEN excluded.amount_cents < 0 THEN 0 ELSE 1 END,
						   credit_reviewed_by = CASE WHEN transactions.credit_reviewed_by = 'jev' AND transactions.amount_cents != excluded.amount_cents THEN NULL ELSE transactions.credit_reviewed_by END,
						   split_removed_from_cents = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != excluded.amount_cents THEN transactions.amount_cents ELSE transactions.split_removed_from_cents END,
						   ${setCategoryClearedByBankSql(columnOf("transactions"), {
									amount: "transactions.amount_cents != excluded.amount_cents",
									merchant: `${merchantKeySql("transactions")} != ${merchantKeySql("excluded")}`,
								})},
						   ${clearJevAnswersOnAmountChange("transactions.amount_cents != excluded.amount_cents")},
						   is_split = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != excluded.amount_cents THEN 0 ELSE transactions.is_split END,
						   amount_cents = excluded.amount_cents,
						   raw_name = excluded.raw_name,
						   merchant_name = excluded.merchant_name,
						   plaid_category = excluded.plaid_category,
						   plaid_detailed_category = excluded.plaid_detailed_category,
						   ${plaidTransferRuleSql("excluded.plaid_category", "excluded.amount_cents")},
						   pending = excluded.pending,
						   updated_at = datetime('now')`,
					)
					.bind(addedJson, itemRowId, lockId),
			);
		}

		if (page.modified.length > 0) {
			const modifiedJson = JSON.stringify(
				page.modified.map((transaction) => {
					const merch = merchantNameOf(transaction);

					return [
						transaction.transaction_id,
						transaction.date,
						plaidAmountToCents(transaction.amount),
						transaction.name,
						merch,
						merch ?? transaction.name,
						transaction.personal_finance_category?.primary ?? null,
						transaction.personal_finance_category?.detailed ?? null,
						transaction.pending ? 1 : 0,
					];
				}),
			);

			statements.push(
				db
					.prepare(
						`WITH row(pid, dt, cents, raw, merch, newKey, pcat, pdcat, pend) AS (
						   SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
						          json_extract(value, '$[3]'), json_extract(value, '$[4]'), json_extract(value, '$[5]'),
						          json_extract(value, '$[6]'), json_extract(value, '$[7]'), json_extract(value, '$[8]')
						   FROM json_each(?)
						 )
						 ${modifiedUpdateBody}`,
					)
					.bind(modifiedJson, itemRowId, lockId),
			);
		}
	} else {
		for (const [index, transaction] of added.entries()) {
			pushPendingLink(transaction, index);
			statements.push(
				...pagePreUpdateStatements(
					db,
					itemRowId,
					lockId,
					JSON.stringify([changeTuple(transaction)]),
				),
			);
			const cents = plaidAmountToCents(transaction.amount);

			const plaidCategory =
				transaction.personal_finance_category?.primary ?? null;

			const plaidDetailed =
				transaction.personal_finance_category?.detailed ?? null;

			addedUpsertIndices.push(statements.length);
			statements.push(
				db
					.prepare(
						`INSERT INTO transactions
						   (plaid_transaction_id, account_id, date, amount_cents, raw_name, merchant_name, plaid_category, plaid_detailed_category, credit_reviewed, flag_income, excluded, excluded_source, pending)
						 SELECT ?, id, ?, ?, ?, ?, ?, ?,
						   CASE WHEN ? < 0 THEN 0 ELSE 1 END,
						   CASE WHEN ? = '${PLAID_INCOME_CATEGORY}' AND ? < 0 THEN 1 ELSE 0 END,
						   CASE WHEN ${isPlaidTransferSql("?")} THEN 1 ELSE 0 END,
						   CASE WHEN ${isPlaidTransferSql("?")} THEN 'plaid' ELSE NULL END,
						   ?
						 FROM accounts WHERE plaid_account_id = ? AND ${OWNS_LOCK}
						 ON CONFLICT(plaid_transaction_id) DO UPDATE SET
						   date = excluded.date,
						   flag_income = ${syncedIncomeFlagSql("transactions", "excluded.plaid_category", "excluded.amount_cents")},
						   income_source = CASE WHEN transactions.income_source = 'jev' AND transactions.amount_cents != excluded.amount_cents THEN NULL ELSE transactions.income_source END,
						   credit_reviewed = CASE WHEN transactions.credit_reviewed_by = 'user' THEN transactions.credit_reviewed WHEN transactions.amount_cents = excluded.amount_cents THEN transactions.credit_reviewed WHEN excluded.amount_cents < 0 THEN 0 ELSE 1 END,
						   credit_reviewed_by = CASE WHEN transactions.credit_reviewed_by = 'jev' AND transactions.amount_cents != excluded.amount_cents THEN NULL ELSE transactions.credit_reviewed_by END,
						   split_removed_from_cents = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != excluded.amount_cents THEN transactions.amount_cents ELSE transactions.split_removed_from_cents END,
						   ${setCategoryClearedByBankSql(columnOf("transactions"), {
									amount: "transactions.amount_cents != excluded.amount_cents",
									merchant: `${merchantKeySql("transactions")} != ${merchantKeySql("excluded")}`,
								})},
						   ${clearJevAnswersOnAmountChange("transactions.amount_cents != excluded.amount_cents")},
						   is_split = CASE WHEN transactions.is_split = 1 AND transactions.amount_cents != excluded.amount_cents THEN 0 ELSE transactions.is_split END,
						   amount_cents = excluded.amount_cents,
						   raw_name = excluded.raw_name,
						   merchant_name = excluded.merchant_name,
						   plaid_category = excluded.plaid_category,
						   plaid_detailed_category = excluded.plaid_detailed_category,
						   ${plaidTransferRuleSql("excluded.plaid_category", "excluded.amount_cents")},
						   pending = excluded.pending,
						   updated_at = datetime('now')`,
					)
					.bind(
						transaction.transaction_id,
						transaction.date,
						cents,
						transaction.name,
						merchantNameOf(transaction),
						plaidCategory,
						plaidDetailed,
						cents,
						plaidCategory,
						cents,
						plaidCategory,
						plaidCategory,
						transaction.pending ? 1 : 0,
						transaction.account_id,
						itemRowId,
						lockId,
					),
			);
		}

		for (const transaction of page.modified) {
			if (
				isWireText(transaction.pending_transaction_id) &&
				transaction.pending_transaction_id.length > 0
			)
				pushPendingLink(transaction);
			statements.push(
				...pagePreUpdateStatements(
					db,
					itemRowId,
					lockId,
					JSON.stringify([changeTuple(transaction)]),
				),
			);
			const merch = merchantNameOf(transaction);

			statements.push(
				db
					.prepare(
						`WITH row(pid, dt, cents, raw, merch, newKey, pcat, pdcat, pend) AS (
						   SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
						 )
						 ${modifiedUpdateBody}`,
					)
					.bind(
						transaction.transaction_id,
						transaction.date,
						plaidAmountToCents(transaction.amount),
						transaction.name,
						merch,
						merch ?? transaction.name,
						transaction.personal_finance_category?.primary ?? null,
						transaction.personal_finance_category?.detailed ?? null,
						transaction.pending ? 1 : 0,
						itemRowId,
						lockId,
					),
			);
		}
	}

	const ids = allChanges.map((transaction) => transaction.transaction_id);

	if (ids.length > 0) {
		const idsJson = JSON.stringify(ids);
		statements.push(
			db
				.prepare(unlinkOverRefundedManySql(OWNS_LOCK))
				.bind(idsJson, idsJson, itemRowId, lockId),
			db
				.prepare(unlinkUnfitPlanPaymentsSql(SYNCED_PAYMENTS_SQL, OWNS_LOCK))
				.bind(idsJson, itemRowId, lockId),
		);
	}

	const pairs = new Map<string, [string, string]>();

	for (const transaction of [...added, ...page.modified]) {
		const key = merchantNameOf(transaction);

		if (!key || key === transaction.name) continue;
		pairs.set(JSON.stringify([key, transaction.name]), [key, transaction.name]);
	}

	if (pairs.size > 0) {
		const [copyNames, dropOtherNames] = copyPlaidNamesSql(OWNS_LOCK);
		const pairJson = JSON.stringify([...pairs.values()]);
		statements.push(
			db.prepare(copyNames).bind(pairJson, lockId, itemRowId, lockId),
			db.prepare(dropOtherNames).bind(pairJson, lockId, itemRowId, lockId),
			db
				.prepare(copyMerchantRowSql(OWNS_LOCK))
				.bind(pairJson, lockId, lockId, itemRowId, lockId),
			db
				.prepare(copyNeverSuggestSql(OWNS_LOCK))
				.bind(JSON.stringify([...pairs.values()]), itemRowId, lockId),
		);
	}

	const suggested = new Set<string>();

	for (const transaction of [...added, ...page.modified]) {
		const name = plaidNameToSuggest(transaction);

		if (name) suggested.add(name);
	}

	if (suggested.size > 0) {
		statements.push(
			...suggestBankNames(
				db,
				[...suggested],
				OWNS_LOCK,
				[itemRowId, lockId],
				lockId,
			),
		);
	}

	const drops = new Set(page.removed.map((gone) => gone.transaction_id));

	if (page.has_more) {
		const unsettled = [...drops].filter(
			(id) => !allChanges.some((twin) => twin.pending_transaction_id === id),
		);

		if (unsettled.length > 0) {
			const pendingDrops = await db
				.prepare(
					"SELECT plaid_transaction_id FROM transactions WHERE pending = 1 AND plaid_transaction_id IN (SELECT value FROM json_each(?))",
				)
				.bind(JSON.stringify(unsettled))
				.all<{ plaid_transaction_id: string }>();

			for (const { plaid_transaction_id } of pendingDrops.results) {
				waitingDrops.add(plaid_transaction_id);
				drops.delete(plaid_transaction_id);
			}
		}

		if (waitingDrops.size > 0) holdAt ??= { cursor };
	} else {
		for (const id of waitingDrops) drops.add(id);
	}

	if (drops.size > 0) {
		statements.push(
			db
				.prepare(
					`DELETE FROM transactions WHERE plaid_transaction_id IN (SELECT value FROM json_each(?)) AND ${OWNS_LOCK}`,
				)
				.bind(JSON.stringify([...drops]), itemRowId, lockId),
		);
	}

	const textsOfCharges = new Set<string>();

	for (const transaction of allChanges) {
		if (merchantNameOf(transaction)) textsOfCharges.add(transaction.name);
	}

	const changing = [
		...drops,
		...allChanges.flatMap((transaction) =>
			transaction.pending_transaction_id
				? [transaction.transaction_id, transaction.pending_transaction_id]
				: [transaction.transaction_id],
		),
	];

	if (changing.length > 0) {
		const { results } = await db
			.prepare(
				`SELECT DISTINCT raw_name FROM transactions
				 WHERE parent_id IS NULL AND plaid_transaction_id IN (SELECT value FROM json_each(?))`,
			)
			.bind(JSON.stringify(changing))
			.all<{ raw_name: string }>();

		for (const row of results) textsOfCharges.add(row.raw_name);
	}

	const names = new Set<string>();

	if (textsOfCharges.size > 0) {
		const current = await db
			.prepare(
				`SELECT DISTINCT merchant_name FROM transactions
				 WHERE parent_id IS NULL AND raw_name IN (SELECT value FROM json_each(?))
				   AND NULLIF(merchant_name, '') IS NOT NULL`,
			)
			.bind(JSON.stringify([...textsOfCharges]))
			.all<{ merchant_name: string }>();

		for (const row of current.results) names.add(row.merchant_name);

		for (const transaction of [...added, ...page.modified]) {
			const name = merchantNameOf(transaction);

			if (name) names.add(name);
		}

		if (names.size > 0) {
			const related = await db
				.prepare(
					`SELECT DISTINCT raw_name FROM transactions
					 WHERE parent_id IS NULL AND merchant_name IN (SELECT value FROM json_each(?))`,
				)
				.bind(JSON.stringify([...names]))
				.all<{ raw_name: string }>();

			for (const row of related.results) textsOfCharges.add(row.raw_name);
		}
	}

	if (textsOfCharges.size > 0) {
		const texts = JSON.stringify(
			[...textsOfCharges].map((text) => [text, tidyName(text)]),
		);

		statements.push(
			db
				.prepare(withdrawOlderPlaidNamesSql(OWNS_LOCK))
				.bind(texts, itemRowId, lockId),
			...pendingNameStatements(
				db,
				newestPlaidNameCandidatesSql,
				[texts],
				OWNS_LOCK,
				[itemRowId, lockId],
				lockId,
			),
		);
	}

	const plain = new Set<string>();

	for (const transaction of [...added, ...page.modified]) {
		const name = merchantNameOf(transaction);

		if (name && !plaidNameToSuggest(transaction)) plain.add(name);
	}

	if (plain.size > 0) {
		statements.push(
			db
				.prepare(clearStaleGuessesSql(OWNS_LOCK))
				.bind(JSON.stringify([...plain]), itemRowId, lockId),
		);
	}

	if (textsOfCharges.size > 0 || plain.size > 0)
		statements.push(
			db.prepare(sweepStaleNamesSql(OWNS_LOCK)).bind(itemRowId, lockId),
		);

	const lastPageStamp = historyReported
		? ", last_synced_at = datetime('now'), history_complete_at = COALESCE(history_complete_at, datetime('now'))"
		: ", last_synced_at = datetime('now')";

	const savePosition = (texts: Iterable<string>) =>
		db
			.prepare(
				`UPDATE plaid_items SET sync_cursor = ?, sync_update_cursor = ?${page.has_more ? "" : lastPageStamp}
				 WHERE id = ? AND sync_lock_id = ? AND disconnected_at IS NULL
				   AND NOT EXISTS (SELECT 1 FROM transactions o WHERE o.parent_id IS NULL
				     AND o.merchant_name IN (SELECT value FROM json_each(?))
				     AND o.raw_name NOT IN (SELECT value FROM json_each(?)))`,
			)
			.bind(
				page.has_more && holdAt ? holdAt.cursor : page.next_cursor,
				page.has_more ? (firstCursor ?? "") : null,
				itemRowId,
				lockId,
				JSON.stringify([...names]),
				JSON.stringify([...texts]),
			);

	statements.push(savePosition(textsOfCharges));
	const results = await db.batch(statements);

	if (results[0]?.meta.changes === 0) {
		throw new Error("Plaid sync lost its lock to a newer run");
	}

	let positionSaved = (results.at(-1)?.meta.changes ?? 0) > 0;

	for (
		let attempt = 0;
		!positionSaved && attempt < SETTLE_TRIES;
		attempt += 1
	) {
		const now = await db
			.prepare(
				`SELECT DISTINCT raw_name FROM transactions
				 WHERE parent_id IS NULL AND merchant_name IN (SELECT value FROM json_each(?))`,
			)
			.bind(JSON.stringify([...names]))
			.all<{ raw_name: string }>();

		for (const row of now.results) textsOfCharges.add(row.raw_name);

		const texts = JSON.stringify(
			[...textsOfCharges].map((text) => [text, tidyName(text)]),
		);

		const settled = await db.batch([
			db
				.prepare(withdrawOlderPlaidNamesSql(OWNS_LOCK))
				.bind(texts, itemRowId, lockId),
			...pendingNameStatements(
				db,
				newestPlaidNameCandidatesSql,
				[texts],
				OWNS_LOCK,
				[itemRowId, lockId],
				lockId,
			),
			db.prepare(sweepStaleNamesSql(OWNS_LOCK)).bind(itemRowId, lockId),
			savePosition(textsOfCharges),
		]);

		positionSaved = (settled.at(-1)?.meta.changes ?? 0) > 0;
	}

	if (!positionSaved) throw new Error("Plaid sync could not save its position");

	let inserted = 0;

	const addedChanged = addedUpsertIndices.some(
		(index) => (results[index]?.meta.changes ?? 0) > 0,
	);

	if (addedChanged) {
		for (const [index, transaction] of added.entries()) {
			const rekeyAt = addedRekeyAt.get(index);

			if (rekeyAt !== undefined && (results[rekeyAt]?.meta.changes ?? 0) > 0)
				continue;

			if (
				!existingTransactionIds.has(transaction.transaction_id) ||
				addedDuringRun.has(transaction.transaction_id)
			) {
				inserted += 1;
			}

			if (!existingTransactionIds.has(transaction.transaction_id)) {
				addedDuringRun.add(transaction.transaction_id);
			}
		}
	}

	await collectChangedIds(
		db,
		allChanges.map((transaction) => transaction.transaction_id),
		changedIds,
	);

	return { inserted, holdAt };
}
