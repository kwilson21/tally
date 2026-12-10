import type { JevInput } from "../../ai/categorize";
import { confidenceBasisPoints } from "../../ai/confidence";
import type { Decision } from "../../ai/decide";
import { unsureBounds } from "../../ai/maybe";
import { filedSql, gaveUpSql, openSql } from "../../machines/jev-retry";
import { usableSuggestedNames } from "../../transactions/name-suggestions";
import { jevAnswerLogStatement } from "../ai-log";
import { STILL_ON_SQL, stillOnKeys } from "../ai-switches";
import {
	COUNTED_JOINS,
	FOLLOWS_PURCHASE,
	INCLUDED,
	INCLUDED_ROW,
	PAYS_A_BILL_OR_PLAN,
	paysBillOrPlanSql,
} from "../counted-month";
import { plaidSetIncomeSql } from "../income";
import {
	merchantColumnSql,
	merchantKeySql,
	merchantNamesJsonSql,
} from "../merchant-key";
import { QUEUED_NOTE_SQL } from "../note-state";
import { ownNameSql } from "../own-name";
import { withTurnGuard } from "../sorting-turn";
import { NAME_SUGGESTION_COLUMNS } from "./queries";

const EMPTY_NOTE = "(t.note IS NULL OR trim(t.note) = '')";

// Jev must be allowed to classify a new credit as income or another known kind of credit.
export const NEEDS_JEV_CLASSIFICATION = `${INCLUDED} AND t.is_split = 0 AND t.flag_income = 0 AND (((COALESCE(t.income_source, '') != 'user' AND COALESCE(t.credit_reviewed_by, '') != 'user') AND ((t.category_id IS NULL AND t.category_source IS NULL) OR (t.amount_cents < 0 AND COALESCE(t.credit_reviewed, 0) = 0))) OR (t.category_id IS NULL AND t.category_source IS NULL AND t.amount_cents < 0 AND t.credit_reviewed = 1 AND (t.income_source = 'user' OR t.credit_reviewed_by = 'user')))`;

/**
 * The category Jev is told for a row (`plaid_category` in its question): Plaid's, or Apple Card's own category for an
 * uploaded row (spec §8.10).
 */
export const jevCategoryHintSql = (alias: string) =>
	`COALESCE(${alias}.plaid_category, ${alias}.apple_category)`;

export const CATEGORY_ONLY = `(COALESCE(t.amount_cents < 0 AND t.credit_reviewed = 1 AND (t.income_source = 'user' OR t.credit_reviewed_by = 'user'), 0)
	OR (t.excluded = 1 AND ${paysBillOrPlanSql("t")}))`;

/**
 * Transactions to ask Jev about, newest first.
 */
export async function pendingForJev(
	db: D1Database,
	limit: number,
	{
		categories = true,
		income = true,
		details = false,
		categoryAsked = true,
		ids,
		exceptIds,
	}: {
		categories?: boolean;
		income?: boolean;
		details?: boolean;
		categoryAsked?: boolean;
		ids?: number[];
		exceptIds?: number[];
	} = {},
): Promise<
	(JevInput & {
		id: number;
		categoryOnly: boolean;
		merchantKey: string;
		detailsAsked: boolean;
		categorySource: string | null;
		incomeSource: string | null;
		seen: JevSeen;
		kindCleared: boolean;
		forPersonCleared: boolean;
		categoryAnswered: boolean;
	})[]
> {
	// Stays raw: uses json_each for ids/exceptIds, COUNTED_JOINS, NEEDS_JEV_CLASSIFICATION, CATEGORY_ONLY, gaveUpSql.
	const { results } = await db
		.prepare(
			`SELECT t.id, ${jevSeenColumnsSql()},
				t.details_asked AS detailsAsked,
				t.kind_cleared AS kindCleared, t.for_person_cleared AS forPersonCleared,
				(t.category_id IS NOT NULL OR t.category_source IS NOT NULL OR t.category_confidence IS NOT NULL) AS categoryAnswered,
				t.category_source AS categorySource, t.income_source AS incomeSource,
				${CATEGORY_ONLY} AS categoryOnly
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			LEFT JOIN household_people hp ON hp.id = t.for_person_id
			${COUNTED_JOINS}
			WHERE NOT ${gaveUpSql("t")} AND NOT ${FOLLOWS_PURCHASE} AND (
				(? = 1 AND ${NEEDS_JEV_CLASSIFICATION} AND (
					(t.category_confidence IS NULL AND (? = 1 OR (NOT ${CATEGORY_ONLY} AND ? = 1 AND t.amount_cents > 0 AND t.transfer_confidence IS NULL AND COALESCE(t.excluded_source, '') != 'user')))
					OR (? = 1 AND NOT ${CATEGORY_ONLY} AND t.amount_cents < 0 AND t.income_confidence IS NULL)
				))
				OR (? = 1 AND ${INCLUDED} AND t.flag_income = 0 AND t.details_asked = 0 AND (${EMPTY_NOTE} OR t.kind IS NULL OR t.for_person_id IS NULL))
			)
				AND (? = 1 OR NOT ${CATEGORY_ONLY})
				${ids ? "AND t.id IN (SELECT value FROM json_each(?))" : ""}
				${exceptIds ? "AND t.id NOT IN (SELECT value FROM json_each(?))" : ""}
			ORDER BY t.jev_failed_at IS NOT NULL, t.jev_failed_at,
				CASE WHEN ? = 0 THEN t.amount_cents > 0 ELSE 0 END, t.date DESC, t.id DESC
			LIMIT ?`,
		)
		.bind(
			categories || income ? 1 : 0,
			categoryAsked ? 1 : 0,
			categories ? 1 : 0,
			income ? 1 : 0,
			details ? 1 : 0,
			categories || details ? 1 : 0,
			...(ids ? [JSON.stringify(ids)] : []),
			...(exceptIds ? [JSON.stringify(exceptIds)] : []),
			categoryAsked ? 1 : 0,
			limit,
		)
		.all<
			JevInput & {
				id: number;
				categoryOnly: number;
				kindCleared: number;
				forPersonCleared: number;
				categoryAnswered: number;
				merchantKey: string;
				detailsAsked: number;
				categorySource: string | null;
				incomeSource: string | null;
				suggestedNames: string | null;
				suggestionStatus: string | null;
				ownName: string | null;
				merchantName: string | null;
				accountId: number;
				forPersonId: number | null;
			}
		>();

	return results.map(
		({
			suggestedNames,
			suggestionStatus,
			ownName,
			merchantName,
			accountId,
			forPersonId,
			...transaction
		}) => {
			const seen = jevSeenOf({
				...transaction,
				suggestedNames,
				suggestionStatus,
				ownName,
				merchantName,
				accountId,
				forPersonId,
			});

			return {
				...transaction,
				...jevInputOf(seen),
				categoryOnly: transaction.categoryOnly === 1,
				detailsAsked: transaction.detailsAsked === 1,
				kindCleared: transaction.kindCleared === 1,
				forPersonCleared: transaction.forPersonCleared === 1,
				categoryAnswered: transaction.categoryAnswered === 1,
				seen,
			};
		},
	);
}

/**
 * The transactions still waiting for Jev, as one FROM … WHERE.
 */
export function waitingForJevSql({
	categories,
	income,
}: {
	categories: boolean;
	income: boolean;
}): string | null {
	if (!categories && !income) return null;

	const categoryWork = `(t.category_confidence IS NULL AND (EXISTS (SELECT 1 FROM categories WHERE archived = 0)
		OR (NOT ${CATEGORY_ONLY} AND t.amount_cents > 0 AND t.transfer_confidence IS NULL AND COALESCE(t.excluded_source, '') != 'user')))`;

	const incomeWork = `(NOT ${CATEGORY_ONLY} AND t.amount_cents < 0 AND t.income_confidence IS NULL)`;

	const asked = [categories ? categoryWork : null, income ? incomeWork : null]
		.filter((part) => part !== null)
		.join(" OR ");

	return `FROM transactions t
		${COUNTED_JOINS}
		WHERE t.plaid_transaction_id IS NOT NULL AND t.jev_failed_at IS NULL
			AND NOT EXISTS (
				SELECT 1 FROM accounts wa JOIN plaid_items wpi ON wpi.id = wa.plaid_item_id
				WHERE wa.id = t.account_id AND wpi.disconnected_at IS NOT NULL
			)
			AND NOT ${FOLLOWS_PURCHASE} AND ${NEEDS_JEV_CLASSIFICATION}
			AND (${asked})`;
}

/**
 * How many imported transactions still wait for Jev's category or income answer.
 */
export async function countWaitingForJev(
	db: D1Database,
	{ categories, income }: { categories: boolean; income: boolean },
): Promise<number> {
	const sqlText = waitingForJevSql({ categories, income });

	if (sqlText === null) return 0;

	// Stays raw: shares waitingForJevSql's subquery text.
	const row = await db
		.prepare(`SELECT COUNT(*) AS waiting ${sqlText}`)
		.first<{ waiting: number }>();

	return row?.waiting ?? 0;
}

/**
 * The fields of a transaction that Jev's question was built from (decision 143).
 */
export type JevSeen = {
	rawName: string;
	ownName: string | null;
	merchantKey: string;
	merchantName: string | null;
	suggestedNames: string | null;
	suggestionStatus: string | null;
	amountCents: number;
	accountId: number;
	accountType: string;
	plaidCategory: string | null;
	note: string | null;
	kind: string | null;
	forPersonId: number | null;
	forPersonName: string | null;
};

/** The columns that make up what Jev is told about a transaction (JevSeen). */
export function jevSeenColumnsSql(): string {
	return `${merchantKeySql("t")} AS merchantKey, t.raw_name AS rawName, ${ownNameSql("t")} AS ownName, ${merchantColumnSql("t", "display_name")} AS merchantName,
		${merchantNamesJsonSql(merchantKeySql("t"))} AS suggestedNames, ${merchantColumnSql("t", "suggestion_status")} AS suggestionStatus,
		t.amount_cents AS amountCents, t.account_id AS accountId, a.type AS accountType,
		${jevCategoryHintSql("t")} AS plaidCategory, t.note, t.kind, hp.name AS forPerson, t.for_person_id AS forPersonId`;
}

/** The columns jevSeenColumnsSql reads, by their names. */
export type JevSeenColumns = {
	rawName: string;
	ownName: string | null;
	merchantKey: string;
	merchantName: string | null;
	suggestedNames: string | null;
	suggestionStatus: string | null;
	amountCents: number;
	accountId: number;
	accountType: string;
	plaidCategory?: string | null;
	note?: string | null;
	kind?: string | null;
	forPerson?: string | null;
	forPersonId: number | null;
};

/** What Jev is told of a row, from its jevSeenColumnsSql columns: the one reading of it. */
export function jevSeenOf(row: JevSeenColumns): JevSeen {
	return {
		rawName: row.rawName,
		ownName: row.ownName,
		merchantKey: row.merchantKey,
		merchantName: row.merchantName,
		suggestedNames: row.suggestedNames,
		suggestionStatus: row.suggestionStatus,
		amountCents: row.amountCents,
		accountId: row.accountId,
		accountType: row.accountType,
		plaidCategory: row.plaidCategory ?? null,
		note: row.note ?? null,
		kind: row.kind ?? null,
		forPersonId: row.forPersonId,
		forPersonName: row.forPerson ?? null,
	};
}

/**
 * What Jev is told of a row (the request's facts, without the learned line), from its JevSeen.
 */
export function jevInputOf(seen: JevSeen): JevInput {
	return {
		rawName: seen.rawName,
		displayName:
			seen.ownName ??
			seen.merchantName ??
			usableSuggestedNames({
				stored: seen.suggestedNames,
				status: seen.suggestionStatus,
				key: seen.merchantKey,
				namesOn: false,
			})[0] ??
			null,
		amountCents: seen.amountCents,
		accountType: seen.accountType,
		plaidCategory: seen.plaidCategory,
		note: seen.note,
		kind: seen.kind,
		forPerson: seen.forPersonName,
	};
}

/**
 * What Jev is told of each of these transactions, read the way pendingForJev reads it.
 */
export async function seenOf(
	db: D1Database,
	ids: number[],
): Promise<Map<number, JevSeen>> {
	// Stays raw: uses json_each and jevSeenColumnsSql.
	const { results } = await db
		.prepare(
			`SELECT t.id, ${jevSeenColumnsSql()} FROM transactions t
				JOIN accounts a ON a.id = t.account_id
				LEFT JOIN household_people hp ON hp.id = t.for_person_id
				WHERE t.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<JevSeenColumns & { id: number }>();

	return new Map(results.map((row) => [row.id, jevSeenOf(row)]));
}

function seenMatchSql(value: (field: keyof JevSeen) => string): string {
	return `(transactions.raw_name = ${value("rawName")}
		AND ${ownNameSql("transactions")} IS ${value("ownName")}
		AND ${merchantKeySql("transactions")} = ${value("merchantKey")}
		AND ${merchantColumnSql("transactions", "display_name")} IS ${value("merchantName")}
		AND ${merchantNamesJsonSql(merchantKeySql("transactions"))} IS ${value("suggestedNames")}
		AND ${merchantColumnSql("transactions", "suggestion_status")} IS ${value("suggestionStatus")}
		AND transactions.amount_cents = ${value("amountCents")}
		AND transactions.account_id = ${value("accountId")}
		AND (SELECT type FROM accounts WHERE id = transactions.account_id) IS ${value("accountType")}
		AND ${jevCategoryHintSql("transactions")} IS ${value("plaidCategory")}
		AND transactions.note IS ${value("note")}
		AND transactions.kind IS ${value("kind")}
		AND transactions.for_person_id IS ${value("forPersonId")}
		AND (SELECT name FROM household_people WHERE id = transactions.for_person_id) IS ${value("forPersonName")})`;
}

type SeenSaveGuard = { sql: string; binds: (string | number | null)[] };

/** A save's guard for `seen`: its values are bound in the order the guard takes them. */
export function seenSaveGuard(seen: JevSeen): SeenSaveGuard {
	const binds: (string | number | null)[] = [];

	const sqlText = seenMatchSql((field) => {
		binds.push(seen[field]);

		return "?";
	});

	return { sql: sqlText, binds };
}

/**
 * The statement that records Jev failed on this one transaction.
 */
export function markJevFailedStatement(
	db: D1Database,
	id: number,
	turnId?: string,
): D1PreparedStatement {
	const guarded = withTurnGuard(
		`UPDATE transactions SET jev_failed_at = datetime('now'),
			jev_attempts = CASE WHEN ${openSql("transactions")} THEN jev_attempts + 1 ELSE jev_attempts END
		WHERE id = ? AND NOT ${gaveUpSql("transactions")}`,
		turnId,
	);

	return db.prepare(guarded.sql).bind(id, ...guarded.binds);
}

/**
 * The failure mark of a re-ask's row.
 */
export function markReaskFailedStatement(
	db: D1Database,
	row: { id: number; plaidTransactionId: string | null; amountCents: number },
	turnId: string,
): D1PreparedStatement {
	const guarded = withTurnGuard(
		`UPDATE transactions SET jev_failed_at = datetime('now'),
			jev_attempts = CASE WHEN ${openSql("transactions")} THEN jev_attempts + 1 ELSE jev_attempts END
		WHERE id = ? AND plaid_transaction_id IS ? AND amount_cents = ? AND NOT ${gaveUpSql("transactions")}`,
		turnId,
	);

	return db
		.prepare(guarded.sql)
		.bind(row.id, row.plaidTransactionId, row.amountCents, ...guarded.binds);
}

/**
 * Stores only Jev's valid detail choices, and records that this transaction was asked once.
 */
export function saveJevDetailsStatement(
	db: D1Database,
	details: {
		id: number;
		kind: string | null;
		forPersonId: number | null;
		noteWorthWriting: number | null;
		seen?: JevSeen;
	}[],
	options: { stillOn?: string; turnId?: string } = {},
): D1PreparedStatement | undefined {
	if (details.length === 0) return undefined;
	const still = options.stillOn === undefined ? "" : ` AND ${STILL_ON_SQL}`;

	const seenIntact = `NOT EXISTS (SELECT 1 FROM answers a WHERE a.id = transactions.id AND a.seen IS NOT NULL
		AND NOT ${seenMatchSql((field) => `json_extract(a.seen, '$.${field}')`)})`;

	// Stays raw: CTE + json_each + json_extract + withTurnGuard + STILL_ON_SQL.
	const guarded = withTurnGuard(
		`WITH answers AS (
				SELECT json_extract(value, '$.id') AS id,
					json_extract(value, '$.kind') AS kind,
					json_extract(value, '$.forPersonId') AS forPersonId,
					json_extract(value, '$.noteWorthWriting') AS noteWorthWriting,
					json_extract(value, '$.seen') AS seen
				FROM json_each(?)
			)
			UPDATE transactions SET
				kind = CASE WHEN kind IS NULL AND kind_cleared = 0 THEN (SELECT kind FROM answers WHERE answers.id = transactions.id) ELSE kind END,
				kind_guessed = CASE WHEN kind IS NULL AND kind_cleared = 0 AND (SELECT kind FROM answers WHERE answers.id = transactions.id) IS NOT NULL THEN 1 ELSE kind_guessed END,
				for_person_id = CASE WHEN for_person_id IS NULL AND for_person_cleared = 0 AND EXISTS (SELECT 1 FROM household_people WHERE id = (SELECT forPersonId FROM answers WHERE answers.id = transactions.id)) THEN (SELECT forPersonId FROM answers WHERE answers.id = transactions.id) ELSE for_person_id END,
				for_person_guessed = CASE WHEN for_person_id IS NULL AND for_person_cleared = 0 AND EXISTS (SELECT 1 FROM household_people WHERE id = (SELECT forPersonId FROM answers WHERE answers.id = transactions.id)) THEN 1 ELSE for_person_guessed END,
				note_worth_writing = (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id),
				note_state = CASE WHEN note_state != 'unasked' THEN note_state
					WHEN (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id) = 1 THEN 'queued'
					WHEN (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id) = 0 THEN 'no_call'
					ELSE 'unanswered' END,
				jev_attempts = CASE WHEN category_id IS NULL AND category_source IS NULL THEN 0 ELSE jev_attempts END,
				details_asked = 1, updated_at = datetime('now')
			WHERE details_asked = 0 AND id IN (SELECT id FROM answers) AND NOT ${gaveUpSql("transactions")}${still} AND ${seenIntact}`,
		options.turnId,
	);

	return db
		.prepare(guarded.sql)
		.bind(
			JSON.stringify(details),
			...(options.stillOn === undefined ? [] : [options.stillOn]),
			...guarded.binds,
		);
}

const NOTE_NAME_COLUMNS = `t.raw_name AS rawName, t.merchant_name AS merchantName,
	${merchantColumnSql("t", "display_name")} AS displayName, ${ownNameSql("t")} AS ownName, ${NAME_SUGGESTION_COLUMNS}`;

export type NoteNameRow = {
	id: number;
	rawName: string;
	merchantName: string | null;
	displayName: string | null;
	ownName: string | null;
	suggestedNames: string | null;
	suggestionStatus: string | null;
	merchantKey: string;
};

/**
 * The bounded set of note guesses for this run: the rows whose note is queued or failed.
 */
export async function transactionsNeedingNoteGuess(
	db: D1Database,
	limit: number,
): Promise<NoteNameRow[]> {
	// Stays raw: uses NOTE_NAME_COLUMNS (merchantColumnSql, ownNameSql, NAME_SUGGESTION_COLUMNS).
	const { results } = await db
		.prepare(
			`SELECT t.id, ${NOTE_NAME_COLUMNS}
			 FROM transactions t
			 WHERE t.note_state IN (${QUEUED_NOTE_SQL})
			 ORDER BY t.note_state = 'failed', t.note_failed_at, t.date DESC, t.id DESC LIMIT ?`,
		)
		.bind(limit)
		.all<NoteNameRow>();

	return results;
}

/**
 * The same name columns as `transactionsNeedingNoteGuess`, for these charges as they stand now.
 */
export async function noteNameRows(
	db: D1Database,
	ids: number[],
): Promise<NoteNameRow[]> {
	// Stays raw: uses json_each and NOTE_NAME_COLUMNS.
	const { results } = await db
		.prepare(
			`SELECT t.id, ${NOTE_NAME_COLUMNS}
			 FROM transactions t
			 WHERE t.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<NoteNameRow>();

	return results;
}

/**
 * Stores successful note guesses, and moves each queued or failed note by the answer.
 */
export async function saveNoteAttempts(
	db: D1Database,
	attempted: number[],
	notes: { id: number; note: string }[],
	failed: number[],
): Promise<void> {
	if (attempted.length === 0 && failed.length === 0) return;

	// Stays raw: CTEs over json_each and json_extract.
	await db
		.prepare(
			`WITH attempted AS (SELECT value AS id FROM json_each(?)),
				failed AS (SELECT value AS id FROM json_each(?)),
				guesses AS (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.note') AS note FROM json_each(?))
			UPDATE transactions AS t SET
				note = CASE WHEN t.note_state IN (${QUEUED_NOTE_SQL}) AND ${EMPTY_NOTE} AND EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN (SELECT note FROM guesses WHERE guesses.id = t.id) ELSE note END,
				note_state = CASE WHEN t.note_state NOT IN (${QUEUED_NOTE_SQL}) THEN t.note_state
					WHEN NOT ${EMPTY_NOTE} THEN 'written'
					WHEN EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN 'guessed'
					WHEN t.id IN (SELECT id FROM attempted) THEN 'tried_empty'
					WHEN t.id IN (SELECT id FROM failed) THEN 'failed'
					ELSE t.note_state END,
				note_guessed = CASE WHEN t.note_state IN (${QUEUED_NOTE_SQL}) AND ${EMPTY_NOTE} AND EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN 1 ELSE note_guessed END,
				note_tried_at = CASE WHEN t.id IN (SELECT id FROM attempted) THEN datetime('now') ELSE note_tried_at END,
				note_failed_at = CASE WHEN t.id IN (SELECT id FROM failed) THEN datetime('now') ELSE note_failed_at END,
				updated_at = CASE WHEN t.id IN (SELECT id FROM attempted) THEN datetime('now') ELSE updated_at END
			WHERE t.id IN (SELECT id FROM attempted) OR t.id IN (SELECT id FROM failed)`,
		)
		.bind(
			JSON.stringify(attempted),
			JSON.stringify(failed),
			JSON.stringify(notes),
		)
		.run();
}

function answerStatements(
	db: D1Database,
	update: D1PreparedStatement,
	id: number,
	log: { day: string; category: boolean; income: boolean } | undefined,
	turnId: string | undefined,
): JevAnswerStatements {
	if (!log || (!log.category && !log.income)) return { update };

	return {
		update,
		log: jevAnswerLogStatement(
			db,
			{ day: log.day, id, category: log.category, income: log.income },
			turnId,
		),
	};
}

export type JevAnswerStatements = {
	update: D1PreparedStatement;
	log?: D1PreparedStatement;
};

export type JevAnswerSave = {
	categoryOnly?: boolean;
	reask?: {
		runId: string;
		plaidTransactionId: string | null;
		amountCents: number;
	};
	leaderFiled?: { id: number; categoryId: number };
	categoryAsked?: boolean;
	switches?: { income: boolean; categories?: boolean; sortOnArrival?: boolean };
	log?: { day: string; category: boolean; income: boolean };
	turn?: string;
	seen?: JevSeen;
};

/**
 * Stores what code decided from Jev's answer.
 */
export function saveJevResultStatements(
	db: D1Database,
	id: number,
	d: Decision,
	options: JevAnswerSave = {},
): JevAnswerStatements {
	const stillOn = stillOnKeys({
		categories: options.switches?.categories,
		income: options.switches?.income,
		sortOnArrival: options.switches?.sortOnArrival,
	});

	const seenGuard = options.seen ? seenSaveGuard(options.seen) : undefined;
	const seenSql = seenGuard ? ` AND ${seenGuard.sql}` : "";
	const categoryWritten = options.categoryAsked === false ? null : d.categoryId;

	const suggestionWritten =
		options.categoryAsked === false ? null : d.suggestedCategoryId;

	const alsoWritten = d.alsoCategoryId ?? null;
	const fromSorting = options.seen !== undefined || options.turn !== undefined;

	const activeNamed =
		"(? IS NULL OR EXISTS (SELECT 1 FROM categories WHERE id = ? AND archived = 0))";

	const activeSql = fromSorting
		? ` AND ${activeNamed} AND ${activeNamed} AND ${activeNamed}`
		: "";

	const activeBinds = fromSorting
		? [
				categoryWritten,
				categoryWritten,
				suggestionWritten,
				suggestionWritten,
				alsoWritten,
				alsoWritten,
			]
		: [];

	if (options.reask) {
		const guarded = withTurnGuard(
			`UPDATE transactions SET
					category_id = ?, category_source = ?, category_confidence = ?, jev_category_id = ?, jev_none_fit = ?,
					jev_mixed = ?, jev_also_category_id = ?, jev_attempts = 0, updated_at = datetime('now')
				 WHERE id = ? AND flag_income = 0 AND is_split = 0 AND ${INCLUDED_ROW}
					AND category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL
					AND ${STILL_ON_SQL}${seenSql}${activeSql}
					AND EXISTS (SELECT 1 FROM household_settings WHERE key = 'resort_run'
						AND json_extract(value, '$.id') = ? AND json_extract(value, '$.status') = 'running')
					AND NOT ${gaveUpSql("transactions")} AND plaid_transaction_id IS ? AND amount_cents = ?${options.leaderFiled ? " AND EXISTS (SELECT 1 FROM transactions g WHERE g.id = ? AND g.category_id = ? AND g.category_source = 'jev')" : ""}`,
			options.turn,
		);

		const category = db
			.prepare(guarded.sql)
			.bind(
				categoryWritten,
				options.categoryAsked === false || d.categoryId === null ? null : "jev",
				options.categoryAsked === false ? null : d.confidence,
				suggestionWritten,
				options.categoryAsked === false || !d.noneFit ? 0 : 1,
				d.mixedProbability ?? null,
				alsoWritten,
				id,
				stillOn,
				...(seenGuard?.binds ?? []),
				...activeBinds,
				options.reask?.runId ?? "",
				options.reask?.plaidTransactionId ?? null,
				options.reask?.amountCents ?? 0,
				...(options.leaderFiled
					? [options.leaderFiled.id, options.leaderFiled.categoryId]
					: []),
				...guarded.binds,
			);

		return answerStatements(
			db,
			category,
			id,
			options.log && { ...options.log, income: false },
			options.turn,
		);
	}

	if (options.categoryOnly) {
		const guarded = withTurnGuard(
			`UPDATE transactions SET
					category_id = ?, category_source = ?, category_confidence = ?, jev_category_id = ?, jev_none_fit = ?,
					jev_mixed = ?, jev_also_category_id = ?, jev_attempts = 0, updated_at = datetime('now')
				 WHERE id = ? AND flag_income = 0
					AND ((amount_cents < 0 AND credit_reviewed = 1 AND (income_source = 'user' OR credit_reviewed_by = 'user'))
						OR (excluded = 1 AND ${PAYS_A_BILL_OR_PLAN}))
					AND category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL
					AND ${INCLUDED_ROW} AND is_split = 0 AND NOT ${gaveUpSql("transactions")} AND ${STILL_ON_SQL}${seenSql}${activeSql}`,
			options.turn,
		);

		const category = db
			.prepare(guarded.sql)
			.bind(
				categoryWritten,
				options.categoryAsked === false || d.categoryId === null ? null : "jev",
				options.categoryAsked === false ? null : d.confidence,
				suggestionWritten,
				options.categoryAsked === false || !d.noneFit ? 0 : 1,
				d.mixedProbability ?? null,
				alsoWritten,
				id,
				stillOn,
				...(seenGuard?.binds ?? []),
				...activeBinds,
				...guarded.binds,
			);

		return answerStatements(
			db,
			category,
			id,
			options.log && { ...options.log, income: false },
			options.turn,
		);
	}

	const excludes = d.flags.transfer || d.flags.reimbursement ? 1 : 0;
	const income = options.switches?.income === false ? false : d.flags.income;
	const incomeOn = options.switches?.income !== false;

	const incomeConfidence = incomeOn
		? (d.flagConfidence?.income ?? (income ? 1 : null))
		: null;

	const { above, below } = unsureBounds();

	const guarded = withTurnGuard(
		`UPDATE transactions SET
				category_id = CASE WHEN category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL THEN ? ELSE category_id END,
				category_source = CASE WHEN category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL THEN ? ELSE category_source END,
			category_confidence = COALESCE(category_confidence, ?),
			income_confidence = CASE WHEN ${plaidSetIncomeSql("transactions")} OR income_source IN ('user', 'jev') OR credit_reviewed_by = 'user' THEN NULL WHEN ? = 1 AND amount_cents <= 0 AND ? < ? THEN ? ELSE NULL END,
			transfer_confidence = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN transfer_confidence WHEN ? = 1 AND ? < ? THEN ? ELSE NULL END,
			credit_reviewed = CASE WHEN amount_cents < 0 AND COALESCE(credit_reviewed, 0) = 0 AND credit_reviewed_by IS NULL AND ((category_confidence IS NULL AND ? = 1 AND ? >= ? AND (? IS NULL OR ? <= ?)) OR ? = 1) THEN 1 ELSE credit_reviewed END,
				jev_category_id = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_category_id END,
				jev_none_fit = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_none_fit END,
				jev_mixed = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_mixed END,
				jev_also_category_id = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_also_category_id END,
				flag_transfer = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN flag_transfer ELSE MAX(flag_transfer, ?) END, flag_reimbursement = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN flag_reimbursement ELSE MAX(flag_reimbursement, ?) END,
				flag_income = CASE WHEN income_source = 'user' OR credit_reviewed_by = 'user' OR (income_source IS NULL AND flag_income = 1) THEN flag_income WHEN amount_cents > 0 THEN 0 ELSE ? END,
				income_source = CASE WHEN credit_reviewed_by = 'user' AND income_source IS NULL THEN 'user' WHEN ${plaidSetIncomeSql("transactions")} THEN NULL WHEN income_source = 'user' OR (income_source IS NULL AND flag_income = 1) THEN COALESCE(income_source, 'user') WHEN ? = 1 AND amount_cents <= 0 THEN 'jev' ELSE NULL END,
				excluded = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN excluded ELSE MAX(excluded, ?) END,
				excluded_source = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL OR ? = 0 THEN excluded_source ELSE 'jev' END,
				jev_attempts = CASE WHEN category_id IS NULL AND category_source IS NULL THEN 0 ELSE jev_attempts END,
				updated_at = datetime('now')
			WHERE id = ? AND NOT ${gaveUpSql("transactions")} AND (category_confidence IS NULL OR (? = 1 AND amount_cents < 0 AND income_confidence IS NULL))
				AND excluded = 0 AND is_split = 0
				AND COALESCE(income_source, '') != 'user' AND COALESCE(credit_reviewed_by, '') != 'user'
				AND (
					(category_id IS NULL AND category_source IS NULL)
					OR (amount_cents < 0 AND COALESCE(credit_reviewed, 0) = 0
						AND credit_reviewed_by IS NULL AND COALESCE(income_source, '') != 'user')
				)
				AND ${STILL_ON_SQL}${seenSql}${activeSql}`,
		options.turn,
	);

	const update = db
		.prepare(guarded.sql)
		.bind(
			categoryWritten,
			options.categoryAsked === false || d.categoryId === null ? null : "jev",
			options.categoryAsked === false ? null : d.confidence,
			incomeOn ? 1 : 0,
			confidenceBasisPoints(incomeConfidence ?? 0),
			below,
			incomeConfidence ?? 0,
			options.switches?.categories === false ? 0 : 1,
			confidenceBasisPoints(
				d.flagConfidence?.transfer ?? (d.flags.transfer ? 1 : 0),
			),
			below,
			d.flagConfidence?.transfer ?? (d.flags.transfer ? 1 : 0),
			d.categoryId !== null ? 1 : 0,
			confidenceBasisPoints(d.confidence),
			below,
			incomeConfidence,
			confidenceBasisPoints(incomeConfidence ?? 0),
			above,
			income ? 1 : 0,
			suggestionWritten,
			options.categoryAsked === false || !d.noneFit ? 0 : 1,
			d.mixedProbability ?? null,
			alsoWritten,
			d.flags.transfer ? 1 : 0,
			d.flags.reimbursement ? 1 : 0,
			income ? 1 : 0,
			income ? 1 : 0,
			excludes,
			excludes,
			id,
			incomeOn ? 1 : 0,
			stillOn,
			...(seenGuard?.binds ?? []),
			...activeBinds,
			...guarded.binds,
		);

	return answerStatements(db, update, id, options.log, options.turn);
}

/**
 * Saves one Jev answer on its own (one batch when it has a log row), and says whether the answer was written.
 */
export async function saveJevResult(
	db: D1Database,
	id: number,
	d: Decision,
	options: JevAnswerSave = {},
): Promise<boolean> {
	const { update, log } = saveJevResultStatements(db, id, d, options);

	if (!log) return (await update.run()).meta.changes > 0;
	const [saved] = await db.batch([update, log]);

	return (saved?.meta.changes ?? 0) > 0;
}

/**
 * Clears the Jev left-out and attempt marks on `ids` so a sorting instance can ask about them again.
 */
export async function clearJevLeftOutMarks(
	db: D1Database,
	ids: number[],
): Promise<void> {
	const idsJson = JSON.stringify(ids);

	// Stays raw: uses json_each for unbounded ids and filedSql in an atomic batch.
	await db.batch([
		db
			.prepare(
				`UPDATE transactions SET jev_attempts = 0 WHERE id IN (SELECT value FROM json_each(?)) AND NOT ${filedSql("transactions")}`,
			)
			.bind(idsJson),
		db
			.prepare(
				`UPDATE transactions SET category_confidence = NULL, jev_mixed = NULL, jev_also_category_id = NULL
				 WHERE id IN (SELECT value FROM json_each(?)) AND category_id IS NULL AND category_source IS NULL AND category_confidence IS NOT NULL`,
			)
			.bind(idsJson),
	]);
}
