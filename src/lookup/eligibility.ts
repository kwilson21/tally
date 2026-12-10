// Which lookup texts may later be searched on the web (spec §7, "Store lookup"). The decision is pure; the read gathers one
// row per transaction in one batch and decides each row's facts in TypeScript. Nothing here writes, asks Jev or searches.

import { cleanBankText } from "../clean-bank-text";
import {
	distinctTransactionMerchantKeys,
	fetchEligibilityBatch,
	holdsJevAnswerSql,
	jevAskedSql,
	type ReadRow,
} from "../db/lookup-eligibility";
import { type JevSeen, jevSeenOf } from "../db/transactions";
import { retryStateOf } from "../machines/jev-retry";
import { inputMark, markState } from "./input-mark";
import {
	isPrivatePlaidCategory,
	lookupTextOf,
	privateTextReason,
} from "./lookup-text";

export { holdsJevAnswerSql, jevAskedSql, type ReadRow };

/** One transaction, as the decision reads it. */
export type EligibilityRow = {
	id: number;
	lookupText: string;
	private: boolean;
	sign: boolean;
	jev: "waiting" | "gave_up" | "answered" | "never";
	mark: "cleared" | "asked" | "owed";
	ruleSettled: boolean;
};

/** A row as the read gives it: the decision's facts, and the seen (what Jev is told) it judged the mark by, or null with no account. */
export type ReadEligibilityRow = EligibilityRow & { seen: JevSeen | null };

export type Eligibility =
	| { kind: "private" }
	| {
			kind: "not_yet";
			why: "no_sign" | "rule" | "rows" | "no_cleared";
			owed: number[];
	  }
	| { kind: "may_search" };

/**
 * The decision for each lookup text, from its rows, checked in this order: private when any row of any key that shares
 * the text is private; not_yet `no_sign` when no row is a sign of a store; not_yet `rule` when every row is settled by a
 * rule; not_yet `rows` when a row is still waiting, has given up, or is answered but not cleared (its mark is asked or
 * owed); not_yet `no_cleared` when no answered row is cleared; otherwise may_search. A `never` row blocks nothing and
 * clears nothing. `owed` lists the answered rows whose mark is owed, and is empty for the other reasons.
 */
export function eligibility(rows: EligibilityRow[]): Map<string, Eligibility> {
	const byText = new Map<string, EligibilityRow[]>();

	for (const row of rows) {
		const group = byText.get(row.lookupText);

		if (group) group.push(row);
		else byText.set(row.lookupText, [row]);
	}

	return new Map(
		[...byText].map(([text, group]) => [text, decideText(group)] as const),
	);
}

function decideText(rows: EligibilityRow[]): Eligibility {
	if (rows.some((row) => row.private)) return { kind: "private" };

	const owed = rows.flatMap((row) =>
		row.jev === "answered" && row.mark === "owed" ? [row.id] : [],
	);

	if (!rows.some((row) => row.sign))
		return { kind: "not_yet", why: "no_sign", owed: [] };

	if (rows.every((row) => row.ruleSettled))
		return { kind: "not_yet", why: "rule", owed: [] };

	const asked = rows.some(
		(row) =>
			row.jev === "waiting" ||
			row.jev === "gave_up" ||
			(row.jev === "answered" && row.mark !== "cleared"),
	);

	if (asked) return { kind: "not_yet", why: "rows", owed };

	if (!rows.some((row) => row.jev === "answered" && row.mark === "cleared"))
		return { kind: "not_yet", why: "no_cleared", owed };

	return { kind: "may_search" };
}

/**
 * A read row's privacy and sign, pure: `privateText` judges a text (privateTextReason) and is passed in so each distinct text is
 * judged once. A row with no account is never a sign (the LEFT JOIN leaves its account empty), but its privacy facts still apply.
 */
export function readRowFacts(
	row: ReadRow,
	privateText: (text: string) => boolean,
) {
	const isPrivate =
		row.flagTransfer === 1 ||
		row.flagIncome === 1 ||
		row.flagReimbursement === 1 ||
		row.excluded === 1 ||
		row.transferKind === 1 ||
		row.maybe === 1 ||
		isPrivatePlaidCategory(row.plaidColumn) ||
		row.storedPrivate === 1 ||
		privateText(row.merchantKey) ||
		privateText(row.rawName);

	const sign =
		row.accountType !== null &&
		row.parentId === null &&
		row.accountType !== "cash" &&
		row.accountSubtype !== "apple_card" &&
		row.plaidTransactionId !== null &&
		row.plaidColumn !== null &&
		!isPrivatePlaidCategory(row.plaidColumn);

	return { private: isPrivate, sign };
}

/**
 * The jev state of a row, for every row.
 */
export function jevOf(row: ReadRow): EligibilityRow["jev"] {
	const state = retryStateOf({
		attempts: row.attempts,
		categoryId: row.categoryId,
		categorySource: row.categorySource,
		confidence: row.categoryConfidence,
	});

	const branch = row.isSplit === 1 || row.followsPurchase === 1;

	if (!branch && state === "waiting") return "waiting";

	if (!branch && state === "gave_up" && row.markInput === null)
		return "gave_up";

	return row.jevAsked === 1 ? "answered" : "never";
}

/**
 * The read: gathers transactions and live rules via src/db/lookup-eligibility.ts, decided in TypeScript.
 */
export async function readEligibilityRows(
	db: D1Database,
	only?: { lookupTexts: string[] },
): Promise<ReadEligibilityRow[]> {
	const wanted = only ? new Set(only.lookupTexts) : null;
	let matchingKeys: string[] | undefined;

	if (wanted) {
		if (wanted.size === 0) return [];

		const distinctKeys = await distinctTransactionMerchantKeys(db);

		matchingKeys = distinctKeys.filter((key) => {
			const text = lookupTextOf(key);

			return text !== null && wanted.has(text);
		});

		if (matchingKeys.length === 0) return [];
	}

	const { readRows, ruleTexts } = await fetchEligibilityBatch(db, matchingKeys);
	const rules = new Set(ruleTexts);
	const textReasons = new Map<string, boolean>();

	const privateText = (text: string) => {
		let known = textReasons.get(text);

		if (known === undefined) {
			known = privateTextReason(text) !== null;
			textReasons.set(text, known);
		}

		return known;
	};

	const decided = await Promise.all(
		readRows.map(async (row): Promise<ReadEligibilityRow | null> => {
			const merchantKey = row.merchantKey;
			const lookupText = lookupTextOf(merchantKey);

			if (wanted && !wanted.has(lookupText)) return null;

			const { private: isPrivate, sign } = readRowFacts(row, privateText);

			const stored =
				row.markInput === null
					? null
					: { inputMark: row.markInput, cleared: row.markCleared ?? 0 };

			const seen = jevSeenOf(row);

			const mark =
				stored === null ? "owed" : markState(stored, await inputMark(seen));

			return {
				id: row.id,
				lookupText,
				private: isPrivate,
				sign,
				jev: jevOf(row),
				mark,
				ruleSettled:
					row.merchantRule === 1 || rules.has(cleanBankText(row.rawName)),
				seen: row.accountType === null ? null : seen,
			};
		}),
	);

	return decided.filter((row): row is ReadEligibilityRow => row !== null);
}

/** The read, then the decision: each lookup text's eligibility (`only` as readEligibilityRows takes it). */
export async function readEligibility(
	db: D1Database,
	only?: { lookupTexts: string[] },
): Promise<Map<string, Eligibility>> {
	return eligibility(await readEligibilityRows(db, only));
}
