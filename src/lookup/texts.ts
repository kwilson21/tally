// The store lookup's text for each merchant key, and whether the key is private (spec §7, "Store lookup": "The lookup text",
// "Never searched"). The decision is pure; the DB reads/writes live in src/db/lookup-texts.ts.

import { z } from "zod";
import {
	buildSyncedTextsStatements,
	KEY_VERSIONS_SQL,
	MAYBE_IN_RANGE_SQL,
	queryLookupKeyVersions,
	saveLookupTextChunks,
} from "../db/lookup-texts";
import { parseStoredWith } from "../db/stored-shape";
import {
	isPrivatePlaidCategory,
	lookupTextOf,
	privateTextReason,
} from "./lookup-text";

export { KEY_VERSIONS_SQL, MAYBE_IN_RANGE_SQL };

/** What one read gathered for a merchant key, over every one of its transactions. */
export type LookupTextFacts = {
	/** The distinct bank texts of its transactions. */
	rawTexts: string[];
	/** The distinct Plaid categories of its transactions; null for a row Plaid did not categorize. */
	categories: (string | null)[];
	/** True when any of its transactions has flag_transfer, flag_income or flag_reimbursement set. */
	flagged: boolean;
	/** True when any of its transactions has a transfer or income guess in the Maybe range, whether or not a person said No. */
	maybe: boolean;
	/** True when any of its transactions has the transfer kind. */
	transfer: boolean;
	/** True when any of its transactions is excluded from the budget. */
	excluded: boolean;
};

export type LookupTextRow = {
	merchantKey: string;
	lookupText: string;
	private: 0 | 1;
};

/** The stored columns one read row carries, as the read SQL returns them (the two lists as JSON text). */
export type LookupTextsRow = {
	rawTexts: string;
	categories: string;
	flagged: number | null;
	maybe: number | null;
	transfer: number | null;
	excluded: number | null;
};

const RawTexts = z.array(z.string());
const Categories = z.array(z.string().nullable());

/**
 * The facts one read row gives: its two lists parsed as they are stored, its flags as booleans.
 */
export function lookupFactsOf(row: LookupTextsRow): LookupTextFacts {
	const rawTexts = parseStoredWith(RawTexts, row.rawTexts);
	const categories = parseStoredWith(Categories, row.categories);

	if (rawTexts === null || categories === null)
		throw new Error("lookup texts: stored facts unreadable");

	return {
		rawTexts,
		categories,
		flagged: row.flagged === 1,
		maybe: row.maybe === 1,
		transfer: row.transfer === 1,
		excluded: row.excluded === 1,
	};
}

/**
 * The row for one merchant key: its lookup text, and private when the key, any of its bank texts, or any of its Plaid
 * categories is private, or any of its transactions is flagged, unanswered as a Maybe, or a transfer.
 */
export function lookupTextRow(
	merchantKey: string,
	facts: LookupTextFacts,
): LookupTextRow {
	const isPrivate =
		privateTextReason(merchantKey) !== null ||
		facts.rawTexts.some((text) => privateTextReason(text) !== null) ||
		facts.categories.some(isPrivatePlaidCategory) ||
		facts.flagged ||
		facts.maybe ||
		facts.transfer ||
		facts.excluded;

	return {
		merchantKey,
		lookupText: lookupTextOf(merchantKey),
		private: isPrivate ? 1 : 0,
	};
}

const KEYS_PER_STATEMENT = 500;

/** What a read decided for each merchant key, with the version it read the key's facts at. */
export type PendingLookupTexts = {
	keys: { row: LookupTextRow; version: string }[];
};

/**
 * One read of every key's facts, decided in TypeScript. Nothing is written.
 */
export async function readLookupTexts(
	db: D1Database,
): Promise<PendingLookupTexts> {
	const results = await queryLookupKeyVersions(db);

	return {
		keys: results.map((row) => ({
			row: lookupTextRow(row.merchantKey, lookupFactsOf(row)),
			version: row.version,
		})),
	};
}

/**
 * Saves a read's decisions in one batch of upserts, KEYS_PER_STATEMENT keys to a statement.
 */
export async function saveLookupTexts(
	db: D1Database,
	pending: PendingLookupTexts,
): Promise<{ keys: number; private: number }> {
	const chunks: { k: string; t: string; p: 0 | 1; v: string }[][] = [];

	for (
		let start = 0;
		start < pending.keys.length;
		start += KEYS_PER_STATEMENT
	) {
		chunks.push(
			pending.keys
				.slice(start, start + KEYS_PER_STATEMENT)
				.map(({ row, version }) => ({
					k: row.merchantKey,
					t: row.lookupText,
					p: row.private,
					v: version,
				})),
		);
	}

	await saveLookupTextChunks(db, chunks);

	return {
		keys: pending.keys.length,
		private: pending.keys.filter(({ row }) => row.private === 1).length,
	};
}

/**
 * The rows sync writes, one per distinct merchant key, from the rows it is writing.
 */
export function syncedTextRows(
	rows: {
		merchantKey: string;
		rawName: string;
		plaidCategory: string | null;
	}[],
): LookupTextRow[] {
	const byKey = new Map<
		string,
		{ rawTexts: Set<string>; categories: Set<string | null> }
	>();

	for (const row of rows) {
		const facts = byKey.get(row.merchantKey) ?? {
			rawTexts: new Set<string>(),
			categories: new Set<string | null>(),
		};

		facts.rawTexts.add(row.rawName);
		facts.categories.add(row.plaidCategory);
		byKey.set(row.merchantKey, facts);
	}

	return [...byKey].map(([merchantKey, facts]) =>
		lookupTextRow(merchantKey, {
			rawTexts: [...facts.rawTexts],
			categories: [...facts.categories],
			flagged: false,
			maybe: false,
			transfer: false,
			excluded: false,
		}),
	);
}

/**
 * The statements that write each key's row before sync's transaction statements, KEYS_PER_STATEMENT keys to a chunk.
 */
export function syncedTextsStatements(
	db: D1Database,
	rows: LookupTextRow[],
): D1PreparedStatement[] {
	const chunks: { k: string; t: string; p: 0 | 1 }[][] = [];

	for (let start = 0; start < rows.length; start += KEYS_PER_STATEMENT) {
		chunks.push(
			rows.slice(start, start + KEYS_PER_STATEMENT).map((row) => ({
				k: row.merchantKey,
				t: row.lookupText,
				p: row.private,
			})),
		);
	}

	return buildSyncedTextsStatements(db, chunks);
}

/** The whole fill: one read, then the fenced save. */
export async function fillLookupTexts(
	db: D1Database,
): Promise<{ keys: number; private: number }> {
	return saveLookupTexts(db, await readLookupTexts(db));
}
