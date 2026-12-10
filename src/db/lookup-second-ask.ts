import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { gaveUpSql } from "../machines/jev-retry";
import { STILL_ON_SQL } from "./ai-switches";
import { jevAsksAboutSql } from "./counted-month";
import { LEARNED_SOURCES_SQL } from "./learned-lines";
import { lineStandsSql } from "./line-stands";
import { householdAnsweredSql, lineGuard } from "./lookup-saves";
import { merchantKeySql } from "./merchant-key";
import {
	bankTextRules,
	categories,
	householdSettings,
	lookupSecondClaims,
} from "./schema";
import { turnHeldSql } from "./sorting-turn";
import {
	type JevSeen,
	type JevSeenColumns,
	jevSeenColumnsSql,
	seenSaveGuard,
} from "./transactions";

/**
 * A row whose guess is open (spec §5, §7; 987-plan 5.1 point 4).
 */
// stays raw: a fragment inlined into raw statements (decision 179)
export const openGuessSql = (
	a: string,
) => `(${a}.category_id IS NULL AND ${a}.category_source IS NULL AND ${a}.category_confidence IS NOT NULL
	AND ${a}.parent_id IS NULL AND ${a}.is_split = 0 AND ${a}.flag_income = 0 AND ${a}.pending = 0
	AND NOT EXISTS (SELECT 1 FROM category_suggestions ocs WHERE ocs.id = ${a}.category_suggestion_id AND ocs.status = 'pending')
	AND ${jevAsksAboutSql(a)} AND (${a}.amount_cents >= 0 OR COALESCE(${a}.credit_reviewed, 0) = 1)
	AND NOT ${gaveUpSql(a)})`;

export type OwedSecondAskRow = JevSeenColumns & {
	id: number;
	plaidTransactionId: string | null;
	confidence: number;
	guessedCategoryId: number | null;
	lookupText: string;
};

/**
 * Reads all owed second-ask rows, standing store raw names, active bank-text rules, and active categories.
 */
export async function readSecondAskInputs(db: D1Database): Promise<{
	owed: OwedSecondAskRow[];
	raw: { lookupText: string; rawName: string }[];
	ruleTexts: string[];
	categories: { id: number; name: string }[];
}> {
	// Stays raw for owed & raw: uses openGuessSql, lineStandsSql, householdAnsweredSql, jevSeenColumnsSql, merchantKeySql.
	const [owedResult, rawResult, ruleRows, categoryRows] = await Promise.all([
		db
			.prepare(
				`SELECT t.id AS id, t.plaid_transaction_id AS plaidTransactionId, t.category_confidence AS confidence, t.jev_category_id AS guessedCategoryId,
					mlt.lookup_text AS lookupText, ${jevSeenColumnsSql()}
				FROM transactions t JOIN accounts a ON a.id = t.account_id
				LEFT JOIN household_people hp ON hp.id = t.for_person_id
				JOIN merchant_lookup_texts mlt ON mlt.merchant_key = ${merchantKeySql("t")}
				WHERE ${openGuessSql("t")}
					AND NOT EXISTS (SELECT 1 FROM lookup_answers la WHERE la.transaction_id = t.id)
                    AND NOT EXISTS (SELECT 1 FROM lookup_second_claims lsc WHERE lsc.transaction_id = t.id)
					AND ${lineStandsSql("mlt.lookup_text")} AND NOT ${householdAnsweredSql("mlt.lookup_text", "'[]'")}
				ORDER BY t.date DESC, t.id DESC`,
			)
			.all<OwedSecondAskRow>(),
		db
			.prepare(
				`SELECT DISTINCT mlt.lookup_text AS lookupText, t.raw_name AS rawName
				FROM transactions t JOIN merchant_lookup_texts mlt ON mlt.merchant_key = ${merchantKeySql("t")}
				WHERE ${lineStandsSql("mlt.lookup_text")}`,
			)
			.all<{ lookupText: string; rawName: string }>(),
		drizzle(db)
			.select({ cleanedText: bankTextRules.cleanedText })
			.from(bankTextRules)
			.innerJoin(categories, eq(categories.id, bankTextRules.categoryId))
			.where(eq(categories.archived, 0))
			.all(),
		drizzle(db)
			.select({ id: categories.id, name: categories.name })
			.from(categories)
			.where(eq(categories.archived, 0))
			.orderBy(asc(categories.sortOrder))
			.all(),
	]);

	return {
		owed: owedResult.results,
		raw: rawResult.results,
		ruleTexts: ruleRows.map((rule) => rule.cleanedText),
		categories: categoryRows,
	};
}

/** Reads the current bank raw names for a single lookup text. */
export async function readStoreRawNames(
	db: D1Database,
	lookupText: string,
): Promise<{ lookupText: string; rawName: string }[]> {
	// Stays raw: uses merchantKeySql join.
	const { results } = await db
		.prepare(
			`SELECT DISTINCT mlt.lookup_text AS lookupText, t.raw_name AS rawName
			FROM transactions t JOIN merchant_lookup_texts mlt ON mlt.merchant_key = ${merchantKeySql("t")}
			WHERE mlt.lookup_text = ?`,
		)
		.bind(lookupText)
		.all<{ lookupText: string; rawName: string }>();

	return results;
}

/** Reads the current bank raw names for a set of lookup texts at save time. */
export async function readStoresRawNames(
	db: D1Database,
	lookupTexts: string[],
): Promise<{ lookupText: string; rawName: string }[]> {
	if (lookupTexts.length === 0) return [];

	// Stays raw: uses merchantKeySql join and json_each.
	const { results } = await db
		.prepare(
			`SELECT DISTINCT mlt.lookup_text AS lookupText, t.raw_name AS rawName
			FROM transactions t JOIN merchant_lookup_texts mlt ON mlt.merchant_key = ${merchantKeySql("t")}
			WHERE mlt.lookup_text IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(lookupTexts))
		.all<{ lookupText: string; rawName: string }>();

	return results;
}

/** Releases a second-ask claim when preflight aborts before calling Jev. */
export async function releaseSecondAskClaim(
	db: D1Database,
	transactionId: number,
	turnId: string,
): Promise<void> {
	await drizzle(db)
		.delete(lookupSecondClaims)
		.where(
			and(
				eq(lookupSecondClaims.transactionId, transactionId),
				eq(lookupSecondClaims.turnId, turnId),
			),
		)
		.run();
}

export function unchangedGuessGuard(row: {
	plaidTransactionId: string | null;
	confidence: number;
	guessedCategoryId: number | null;
	seen: JevSeen;
	text: string;
}) {
	const seen = seenSaveGuard(row.seen);

	return {
		sql: `${openGuessSql("transactions")} AND transactions.plaid_transaction_id IS ? AND transactions.category_confidence = ? AND transactions.jev_category_id IS ?
			AND ${seen.sql}
            AND EXISTS (SELECT 1 FROM merchant_lookup_texts live_mapping
                WHERE live_mapping.merchant_key = ${merchantKeySql("transactions")} AND live_mapping.lookup_text = ?)
			AND NOT EXISTS (SELECT 1 FROM lookup_answers gla WHERE gla.transaction_id = transactions.id)`,
		binds: [
			row.plaidTransactionId,
			row.confidence,
			row.guessedCategoryId,
			...seen.binds,
			row.text,
		],
	};
}

export type SecondAskMove =
	| { kind: "none" }
	| { kind: "keep"; categoryId: number; confidence: number }
	| { kind: "not_kept" }
	| { kind: "asked" }
	| { kind: "refused" };

/**
 * Builds the turn-guarded SQL statements for one row's second-ask move.
 */
export function secondAskMoveStatements(
	db: D1Database,
	row: {
		id: number;
		plaidTransactionId: string | null;
		text: string;
		seen: JevSeen;
		confidence: number;
		guessedCategoryId: number | null;
		cleanedTexts: string[];
		rawNames: string[];
	},
	move: SecondAskMove,
	{
		turnId,
		switchKeys,
		learnedSource,
	}: { turnId: string; switchKeys: string; learnedSource: string | null },
): D1PreparedStatement[] {
	if (move.kind === "none" || move.kind === "refused") return [];

	if (move.kind === "asked") {
		// Stays raw: INSERT .. SELECT with turnHeldSql and guarded transaction identity.
		return [
			db
				.prepare(
					`INSERT INTO lookup_answers (transaction_id, lookup_text, kept)
					SELECT transactions.id, ?, 0 FROM transactions WHERE transactions.id = ?
						AND transactions.plaid_transaction_id IS ? AND transactions.amount_cents = ?
						AND NOT EXISTS (SELECT 1 FROM lookup_answers fla WHERE fla.transaction_id = transactions.id) AND ${turnHeldSql()}`,
				)
				.bind(
					row.text,
					row.id,
					row.plaidTransactionId,
					row.seen.amountCents,
					turnId,
				),
		];
	}

	if (learnedSource === null) return [];

	const guess = unchangedGuessGuard(row);
	const line = lineGuard(row.text, row.cleanedTexts, row.rawNames);

	const guard = {
		sql: `${guess.sql} AND ${line.sql} AND ${LEARNED_SOURCES_SQL} = ? AND ${STILL_ON_SQL} AND ${turnHeldSql()}`,
		binds: [...guess.binds, ...line.binds, learnedSource, switchKeys, turnId],
	};

	if (move.kind === "not_kept") {
		return [
			db
				.prepare(
					`INSERT INTO lookup_answers (transaction_id, lookup_text, kept)
					SELECT transactions.id, ?, 0 FROM transactions WHERE transactions.id = ? AND ${guard.sql}`,
				)
				.bind(row.text, row.id, ...guard.binds),
		];
	}

	return [
		db
			.prepare(
				`UPDATE transactions SET category_confidence = ?, jev_category_id = ?, jev_none_fit = 0, jev_mixed = NULL,
					jev_also_category_id = NULL, updated_at = datetime('now')
				WHERE transactions.id = ? AND ${guard.sql} AND EXISTS (SELECT 1 FROM categories sac WHERE sac.id = ? AND sac.archived = 0)`,
			)
			.bind(
				move.confidence,
				move.categoryId,
				row.id,
				...guard.binds,
				move.categoryId,
			),
		db
			.prepare(
				`INSERT INTO lookup_answers (transaction_id, lookup_text, kept, kept_category_id, kept_confidence)
				SELECT transactions.id, ?, 1, transactions.jev_category_id, transactions.category_confidence
				FROM transactions WHERE transactions.id = ? AND changes() > 0`,
			)
			.bind(row.text, row.id),
	];
}

/**
 * Commits a second-ask batch and verifies the sorting turn release.
 */
export async function commitSecondAsk(
	db: D1Database,
	statements: D1PreparedStatement[],
	reservedKey: string,
): Promise<void> {
	const saved = await db.batch(statements);

	if ((saved.at(-1)?.meta.changes ?? 0) === 0) {
		const record = await drizzle(db)
			.select({ key: householdSettings.key })
			.from(householdSettings)
			.where(eq(householdSettings.key, reservedKey))
			.get();

		if (record) throw new Error("sorting turn taken");
	}
}
