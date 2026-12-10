import { merchantKeySql } from "./merchant-key";
import { askedSql } from "./suggestions-queue";

/**
 * A Maybe is a row whose transfer or income guess is in the Maybe range (askedSql, the review's own range).
 */
export const MAYBE_IN_RANGE_SQL = `(${askedSql("transfer", "t.transfer_confidence")} OR ${askedSql("income", "t.income_confidence")})`;

const sortedDistinctSql = (column: string) =>
	`SELECT k, json_group_array(v ORDER BY v) AS list FROM (SELECT DISTINCT ${merchantKeySql("t")} AS k, ${column} AS v FROM transactions t) GROUP BY k`;

/**
 * The facts the decision reads, one row per merchant key over every one of its transactions, and `version`.
 */
export const KEY_VERSIONS_SQL = `SELECT f.merchantKey, f.rawTexts, f.categories, f.flagged, f.maybe, f.transfer, f.excluded,
	json_array(f.flagged, f.maybe, f.transfer, f.excluded, raws.list, cats.list) AS version
FROM (SELECT ${merchantKeySql("t")} AS merchantKey,
		json_group_array(DISTINCT t.raw_name) AS rawTexts,
		json_group_array(DISTINCT t.plaid_category) AS categories,
		MAX(t.flag_transfer = 1 OR t.flag_income = 1 OR t.flag_reimbursement = 1) AS flagged,
		MAX(${MAYBE_IN_RANGE_SQL}) AS maybe,
		MAX(t.kind = 'transfer') AS transfer,
		MAX(t.excluded = 1) AS excluded
	FROM transactions t
	GROUP BY ${merchantKeySql("t")}) f
JOIN (${sortedDistinctSql("t.raw_name")}) raws ON raws.k = f.merchantKey
JOIN (${sortedDistinctSql("t.plaid_category")}) cats ON cats.k = f.merchantKey`;

export type KeyVersionRow = {
	merchantKey: string;
	rawTexts: string;
	categories: string;
	flagged: number | null;
	maybe: number | null;
	transfer: number | null;
	excluded: number | null;
	version: string;
};

/**
 * Reads every merchant key's facts and version from the database in one snapshot query.
 */
export async function queryLookupKeyVersions(
	db: D1Database,
): Promise<KeyVersionRow[]> {
	// Stays raw: uses json_group_array, json_array, MAYBE_IN_RANGE_SQL, and merchantKeySql.
	const { results } = await db.prepare(KEY_VERSIONS_SQL).all<KeyVersionRow>();

	return results;
}

/**
 * Saves chunks of lookup-text decisions in one batch, fenced against concurrent changes by `version`.
 */
export async function saveLookupTextChunks(
	db: D1Database,
	chunks: { k: string; t: string; p: 0 | 1; v: string }[][],
): Promise<void> {
	// Stays raw: uses WITH CTE + KEY_VERSIONS_SQL + json_each + json_extract + upsert.
	const statements = chunks.map((chunk) =>
		db
			.prepare(
				`WITH facts AS (${KEY_VERSIONS_SQL})
				INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private)
				SELECT json_extract(j.value, '$.k'), json_extract(j.value, '$.t'),
					CASE WHEN json_extract(j.value, '$.p') = 1 OR facts.version IS NOT json_extract(j.value, '$.v') THEN 1 ELSE 0 END
				FROM json_each(?) AS j JOIN facts ON facts.merchantKey = json_extract(j.value, '$.k')
				WHERE true
				ON CONFLICT(merchant_key) DO UPDATE SET lookup_text = excluded.lookup_text, private = excluded.private`,
			)
			.bind(JSON.stringify(chunk)),
	);

	if (statements.length > 0) await db.batch(statements);
}

/**
 * Builds the raw statements that write each synced key's row before sync's transaction statements.
 */
export function buildSyncedTextsStatements(
	db: D1Database,
	chunks: { k: string; t: string; p: 0 | 1 }[][],
): D1PreparedStatement[] {
	const statements: D1PreparedStatement[] = [];

	for (const chunk of chunks) {
		const json = JSON.stringify(chunk);

		// Stays raw: json_each upserts batched with sync's raw statements (decision 179).
		statements.push(
			db
				.prepare(
					`INSERT OR IGNORE INTO merchant_lookup_texts (merchant_key, lookup_text, private)
					SELECT json_extract(j.value, '$.k'), json_extract(j.value, '$.t'), 1 FROM json_each(?) AS j WHERE true`,
				)
				.bind(json),
		);
		statements.push(
			db
				.prepare(
					`INSERT INTO merchant_lookup_texts (merchant_key, lookup_text, private)
					SELECT json_extract(j.value, '$.k'), json_extract(j.value, '$.t'), json_extract(j.value, '$.p') FROM json_each(?) AS j WHERE true
					ON CONFLICT(merchant_key) DO UPDATE SET lookup_text = excluded.lookup_text,
						private = MAX(merchant_lookup_texts.private, excluded.private)`,
				)
				.bind(json),
		);
	}

	return statements;
}
