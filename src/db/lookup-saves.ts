// The saves a person makes on a store's lookup line (#988): "Don't use this" on the review card and in the edit panel,
// plus the second-ask line guards/claims and privacy re-ask mark commits.
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
	type DontUseFacts,
	type DontUseWrite,
	dontUseLine,
	type GuessChanged,
	type LineNotInUse,
} from "../rules/lookups";
import { type Decided, decided } from "../rules/terms";
import { STILL_ON_SQL, stillOnKeys } from "./ai-switches";
import { LEARNED_SOURCES_SQL } from "./learned-lines";
import { lineStandsSql } from "./line-stands";
import { merchantKeySql } from "./merchant-key";
import { householdSettings } from "./schema";
import { turnHeldSql } from "./sorting-turn";
import { dontUseStatements } from "./store-lookups";
import { lineGuessSql, onCurrentStoreSql } from "./suggestions-queue";
import { type JevSeen, seenSaveGuard, waitingForJevSql } from "./transactions";

/**
 * The household has its own answer for the lookup text `text` (987-plan 5.1 point 6, the part SQL can do).
 */
export const householdAnsweredSql = (text: string, cleaned: string) =>
	`(EXISTS (SELECT 1 FROM merchant_lookup_texts hak JOIN transactions hat ON ${merchantKeySql("hat")} = hak.merchant_key
				WHERE hak.lookup_text = ${text} AND hat.category_id IS NOT NULL AND hat.category_source IN ('user', 'merchant_rule'))
		OR EXISTS (SELECT 1 FROM merchant_lookup_texts hmk JOIN merchants ham ON ham.raw_name = hmk.merchant_key
				JOIN categories hac ON hac.id = ham.default_category_id AND hac.archived = 0 WHERE hmk.lookup_text = ${text})
		OR EXISTS (SELECT 1 FROM bank_text_rules hab JOIN categories hbc ON hbc.id = hab.category_id AND hbc.archived = 0
				WHERE hab.cleaned_text IN (SELECT value FROM json_each(${cleaned}))))`;

/** Fail closed if a sibling raw name arrived after TypeScript cleaned the snapshot. */
export const siblingNamesCoveredSql = (text: string, rawNames: string) =>
	`NOT EXISTS (SELECT 1 FROM transactions snt JOIN merchant_lookup_texts snm
 ON snm.merchant_key = ${merchantKeySql("snt")} WHERE snm.lookup_text = ${text}
 AND snt.raw_name NOT IN (SELECT value FROM json_each(${rawNames})))`;

/** A save's WHERE guard as SQL, with the values it binds in order. */
export type LineGuard = { sql: string; binds: string[] };

/** Both, with the text bound, for a save's WHERE: the line stands and the household has no answer of its own. Binds in order. */
export function lineGuard(
	text: string,
	cleanedTexts: string[],
	rawNames: string[],
): LineGuard {
	return {
		sql: `${lineStandsSql("?")} AND NOT ${householdAnsweredSql("?", "?")} AND ${siblingNamesCoveredSql("?", "?")}`,
		binds: [
			text,
			text,
			text,
			text,
			JSON.stringify(cleanedTexts),
			text,
			JSON.stringify(rawNames),
		],
	};
}

/**
 * The atomic claim made just before each second-ask call (spec §7:248): the line, or null when it no longer stands,
 * the household now has an answer of its own, or a switch in `switchKeys` is off.
 */
export async function claimLineForAsk(
	db: D1Database,
	ask: {
		text: string;
		learnedSource: string;
		transactionId: number;
		turnId: string;
		cleanedTexts: string[];
		rawNames: string[];
		switchKeys: string;
		transactionGuard: { sql: string; binds: (string | number | null)[] };
	},
): Promise<string | null> {
	// Stays raw: INSERT .. SELECT with ON CONFLICT DO NOTHING RETURNING, json_each, and shared guard fragments.
	const row = await db
		.prepare(
			`INSERT INTO lookup_second_claims (transaction_id, turn_id)
             SELECT ?, ? FROM merchant_lookups ml WHERE ml.lookup_text = ?
				AND ${lineStandsSql("ml.lookup_text")} AND NOT ${householdAnsweredSql("ml.lookup_text", "?")} AND ${STILL_ON_SQL}
				AND ${siblingNamesCoveredSql("ml.lookup_text", "?")}
                AND ${LEARNED_SOURCES_SQL} = ?
                AND NOT EXISTS (SELECT 1 ${waitingForJevSql({ categories: true, income: true })})
                AND EXISTS (SELECT 1 FROM transactions WHERE ${ask.transactionGuard.sql})
                ON CONFLICT(transaction_id) DO NOTHING
                RETURNING (SELECT line FROM merchant_lookups WHERE lookup_text = ?) AS line`,
		)
		.bind(
			ask.transactionId,
			ask.turnId,
			ask.text,
			JSON.stringify(ask.cleanedTexts),
			ask.switchKeys,
			JSON.stringify(ask.rawNames),
			ask.learnedSource,
			...ask.transactionGuard.binds,
			ask.text,
		)
		.first<{ line: string | null }>();

	return row?.line ?? null;
}

/**
 * One row's lookup_cleared save (#1113). It lands only while the row still reads as Jev was told (seenSaveGuard), the
 * sorting turn is held, and the lookup, categories and income switches are on.
 */
export function reaskMarkStatement(
	db: D1Database,
	row: { id: number; inputMark: string; seen: JevSeen },
	cleared: boolean,
	turnId: string,
): D1PreparedStatement {
	const guard = seenSaveGuard(row.seen);

	// Stays raw: INSERT .. SELECT with seenSaveGuard, STILL_ON_SQL, turnHeldSql, and upsert.
	return db
		.prepare(
			`INSERT INTO lookup_cleared (transaction_id, input_mark, cleared)
			SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM transactions WHERE transactions.id = ? AND ${guard.sql})
				AND ${STILL_ON_SQL} AND ${turnHeldSql()}
			ON CONFLICT(transaction_id) DO UPDATE SET input_mark = excluded.input_mark, cleared = excluded.cleared`,
		)
		.bind(
			row.id,
			row.inputMark,
			cleared ? 1 : 0,
			row.id,
			...guard.binds,
			stillOnKeys({ lookupStores: true, categories: true, income: true }),
			turnId,
		);
}

/**
 * Commits a privacy re-ask batch and verifies the sorting turn release.
 * Throws `"sorting turn taken"` if the release changed no row while the reservation record still exists.
 */
export async function commitPrivacyReask(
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

/** The facts "Don't use this" is decided from: the text the row was asked with, its stored status, whether it still holds the line-backed guess, and whether its current store is the one that text stands for. */
export async function dontUseFacts(
	db: D1Database,
	transactionId: number,
): Promise<DontUseFacts> {
	// Stays raw: uses lineGuessSql and onCurrentStoreSql shared SQL fragments.
	const row = await db
		.prepare(
			`SELECT a.lookup_text AS lookupText, ml.status AS status,
				${lineGuessSql("t")} AS lineBacked,
				${onCurrentStoreSql("t", "a.lookup_text")} AS onCurrentStore
			FROM transactions t
			JOIN lookup_answers a ON a.transaction_id = t.id
			LEFT JOIN merchant_lookups ml ON ml.lookup_text = a.lookup_text
			WHERE t.id = ?`,
		)
		.bind(transactionId)
		.first<{
			lookupText: string;
			status: string | null;
			lineBacked: number;
			onCurrentStore: number;
		}>();

	if (!row)
		return {
			lookupText: null,
			status: null,
			lineBacked: false,
			onCurrentStore: false,
		};

	return {
		lookupText: row.lookupText,
		status: row.status,
		lineBacked: row.lineBacked === 1,
		onCurrentStore: row.onCurrentStore === 1,
	};
}

/** Drops the store's line for good, when the rule allows it, and says what it did. */
export async function dontUse(
	db: D1Database,
	transactionId: number,
): Promise<Decided<DontUseWrite, LineNotInUse | GuessChanged>> {
	const answer = decided(
		dontUseLine.decide(
			{ transactionId },
			await dontUseFacts(db, transactionId),
		),
	);

	if (answer.kind === "write") {
		await db.batch(dontUseStatements(db, answer.save.lookupText));
	}

	return answer;
}
