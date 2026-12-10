import { INCLUDED_ROW, markedTransferSql } from "./counted-month";
import { merchantKeySql } from "./merchant-key";
import { jevSaysMixedSql } from "./mixed-trip";
import { isPlaidTransferSql } from "./plaid-transfers";

export type RuleOffer = {
	merchantKey: string;
	categoryId: number;
	count: number;
};

/**
 * A transfer for the offer's count: one Tally or the bank marked, or one whose Plaid category is a transfer, so
 * a person who includes a Plaid transfer and excludes it again still leaves it out (#367).
 */
export const countedTransferSql = (alias: string) =>
	`(${markedTransferSql(alias)} OR COALESCE(${isPlaidTransferSql(`${alias}.plaid_category`)}, 0))`;

const COUNTED_PICKS_SQL = `parent_id IS NULL AND amount_cents > 0
	AND category_source = 'user' AND category_id = ? AND flag_income = 0 AND is_split = 0
	AND NOT EXISTS (SELECT 1 FROM merchants m WHERE m.raw_name = ${merchantKeySql("transactions")} AND m.default_category_id IS NOT NULL)
	AND (${INCLUDED_ROW} OR NOT ${countedTransferSql("transactions")})`;

/**
 * Counts a person's picks of `categoryId` for the merchant, in its own transaction history, using its
 * history index.
 */
export async function categoryRuleOffer(
	db: D1Database,
	merchantKey: string,
	categoryId: number,
): Promise<RuleOffer | null> {
	// Stays raw: uses SQLite INDEXED BY transactions_merchant_history and shared COUNTED_PICKS_SQL.
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS count
			FROM transactions INDEXED BY transactions_merchant_history
			WHERE ${merchantKeySql("transactions")} = ? AND ${COUNTED_PICKS_SQL}`,
		)
		.bind(merchantKey, categoryId)
		.first<{ count: number }>();

	const count = row?.count ?? 0;

	if (count < 3) return null;

	return { merchantKey, categoryId, count };
}

/**
 * The offer for the first merchant in a selection to reach three picks of `categoryId`.
 */
export async function firstRuleOfferAmong(
	db: D1Database,
	ids: number[],
	categoryId: number,
): Promise<(RuleOffer & { transactionId: number }) | null> {
	// Stays raw: uses CTE, json_each, INDEXED BY transactions_merchant_history, and jevSaysMixedSql.
	const row = await db
		.prepare(
			`WITH selected AS (
				SELECT ${merchantKeySql("transactions")} AS merchantKey, MIN(id) AS transactionId
				FROM transactions
				WHERE id IN (SELECT value FROM json_each(?)) AND ${COUNTED_PICKS_SQL}
				GROUP BY ${merchantKeySql("transactions")}
				HAVING SUM(CASE WHEN ${jevSaysMixedSql("transactions")} THEN 1 ELSE 0 END) = 0
			)
			SELECT s.merchantKey AS merchantKey, s.transactionId AS transactionId, COUNT(*) AS count
			FROM selected s
			JOIN transactions INDEXED BY transactions_merchant_history
				ON ${merchantKeySql("transactions")} = s.merchantKey
			WHERE ${COUNTED_PICKS_SQL}
			GROUP BY s.merchantKey, s.transactionId
			HAVING COUNT(*) >= 3
			ORDER BY s.transactionId
			LIMIT 1`,
		)
		.bind(JSON.stringify(ids), categoryId, categoryId)
		.first<{ merchantKey: string; transactionId: number; count: number }>();

	return row ? { ...row, categoryId } : null;
}

/**
 * The offer after a person saved `categoryId` on one transaction.
 */
export async function ruleOfferForTransaction(
	db: D1Database,
	transactionId: number,
	categoryId: number,
): Promise<RuleOffer | null> {
	// Stays raw: uses merchantKeySql, COUNTED_PICKS_SQL, and jevSaysMixedSql.
	const row = await db
		.prepare(
			`SELECT ${merchantKeySql("transactions")} AS merchantKey FROM transactions WHERE id = ? AND ${COUNTED_PICKS_SQL}
				AND NOT ${jevSaysMixedSql("transactions")}`,
		)
		.bind(transactionId, categoryId)
		.first<{ merchantKey: string }>();

	return row ? categoryRuleOffer(db, row.merchantKey, categoryId) : null;
}
