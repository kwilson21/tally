import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { FOLLOWS_PURCHASE } from "./counted-month";
import { MAYBE_IN_RANGE_SQL } from "./lookup-texts";
import { merchantKeySql } from "./merchant-key";
import { bankTextRules, categories } from "./schema";
import { type JevSeenColumns, jevSeenColumnsSql } from "./transactions";

/**
 * True when the row holds a Jev answer: any column Jev's answer writes (saveJevResultStatements), read from the row
 * itself.
 */
export function holdsJevAnswerSql(alias: string): string {
	return `(${alias}.category_confidence IS NOT NULL OR ${alias}.jev_category_id IS NOT NULL
		OR ${alias}.jev_also_category_id IS NOT NULL OR ${alias}.income_confidence IS NOT NULL
		OR ${alias}.transfer_confidence IS NOT NULL OR ${alias}.category_source = 'jev'
		OR ${alias}.income_source = 'jev' OR ${alias}.excluded_source = 'jev'
		OR ${alias}.jev_none_fit = 1 OR ${alias}.jev_mixed IS NOT NULL OR ${alias}.details_asked = 1
		OR (${alias}.credit_reviewed = 1 AND ${alias}.credit_reviewed_by IS NULL AND ${alias}.amount_cents < 0))`;
}

/**
 * The one rule for "Jev was asked about this row": it has a lookup_cleared row, or it holds a Jev answer,
 * or Jev has failed on it at least once.
 */
export function jevAskedSql(alias: string): string {
	return `(${holdsJevAnswerSql(alias)} OR ${alias}.jev_attempts > 0
		OR EXISTS (SELECT 1 FROM lookup_cleared jaMark WHERE jaMark.transaction_id = ${alias}.id))`;
}

/** One transaction's columns for the eligibility read. */
export type ReadRow = JevSeenColumns & {
	id: number;
	rawName: string;
	plaidColumn: string | null;
	plaidTransactionId: string | null;
	flagTransfer: number;
	flagIncome: number;
	flagReimbursement: number;
	excluded: number;
	transferKind: number;
	maybe: number | null;
	parentId: number | null;
	isSplit: number;
	followsPurchase: number;
	accountSubtype: string | null;
	categoryId: number | null;
	categorySource: string | null;
	categoryConfidence: number | null;
	attempts: number;
	jevAsked: number;
	storedPrivate: number | null;
	merchantRule: number;
	markInput: string | null;
	markCleared: number | null;
};

const READ_SQL = `SELECT t.id AS id, t.raw_name AS rawName, t.plaid_category AS plaidColumn,
		t.plaid_transaction_id AS plaidTransactionId, t.flag_transfer AS flagTransfer,
		t.flag_income AS flagIncome, t.flag_reimbursement AS flagReimbursement, t.excluded AS excluded,
		(t.kind = 'transfer') AS transferKind, (${MAYBE_IN_RANGE_SQL}) AS maybe,
		t.parent_id AS parentId, t.is_split AS isSplit, (${FOLLOWS_PURCHASE}) AS followsPurchase, a.subtype AS accountSubtype,
		t.category_id AS categoryId, t.category_source AS categorySource,
		t.category_confidence AS categoryConfidence, t.jev_attempts AS attempts,
		${jevAskedSql("t")} AS jevAsked, mlt.private AS storedPrivate,
		EXISTS (SELECT 1 FROM merchants m JOIN categories c ON c.id = m.default_category_id
			WHERE m.raw_name = ${merchantKeySql("t")} AND c.archived = 0) AS merchantRule,
		lc.input_mark AS markInput, lc.cleared AS markCleared,
		${jevSeenColumnsSql()}
	FROM transactions t
	LEFT JOIN accounts a ON a.id = t.account_id
	LEFT JOIN household_people hp ON hp.id = t.for_person_id
	LEFT JOIN transactions rp ON rp.id = t.refund_of_id
	LEFT JOIN merchant_lookup_texts mlt ON mlt.merchant_key = ${merchantKeySql("t")}
	LEFT JOIN lookup_cleared lc ON lc.transaction_id = t.id`;

/** Reads all distinct merchant keys from transactions for filtering by lookup text. */
export async function distinctTransactionMerchantKeys(
	db: D1Database,
): Promise<string[]> {
	// Stays raw: uses merchantKeySql expression across transactions.
	const { results } = await db
		.prepare(
			`SELECT DISTINCT ${merchantKeySql("t")} AS merchantKey FROM transactions t`,
		)
		.all<{ merchantKey: string }>();

	return results.map((row) => row.merchantKey);
}

/**
 * Reads all (or `matchingKeys`-filtered) eligibility rows together with active bank-text rules.
 */
export async function fetchEligibilityBatch(
	db: D1Database,
	matchingKeys?: string[],
): Promise<{ readRows: ReadRow[]; ruleTexts: string[] }> {
	// Stays raw: READ_SQL joins transactions with merchantKeySql, MAYBE_IN_RANGE_SQL, jevAskedSql, and optional json_each.
	const readStatement = matchingKeys
		? db
				.prepare(
					`${READ_SQL} WHERE ${merchantKeySql("t")} IN (SELECT value FROM json_each(?))`,
				)
				.bind(JSON.stringify(matchingKeys))
		: db.prepare(READ_SQL);

	const ruleQuery = drizzle(db)
		.select({ cleanedText: bankTextRules.cleanedText })
		.from(bankTextRules)
		.innerJoin(categories, eq(categories.id, bankTextRules.categoryId))
		.where(eq(categories.archived, 0))
		.toSQL();

	const ruleStatement = db.prepare(ruleQuery.sql).bind(...ruleQuery.params);

	// Stays raw batch: single atomic D1 batch of READ_SQL + active bank-text rules (tested to run in 1 batch / 2 statements).
	const [readResult, ruleResult] = await db.batch([
		readStatement,
		ruleStatement,
	]);

	const readRows = (readResult?.results ?? []) as ReadRow[];
	const ruleRows = (ruleResult?.results ?? []) as {
		cleanedText?: string;
		cleaned_text?: string;
	}[];

	return {
		readRows,
		ruleTexts: ruleRows.flatMap((rule) => {
			const text = rule.cleanedText ?? rule.cleaned_text;

			return text ? [text] : [];
		}),
	};
}
