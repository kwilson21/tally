// Stores an Apple Card upload in one D1 batch (spec §8.10, decision 138): the household's one Apple Card account, its
// date and balance, and the rows Tally doesn't hold yet. The batch saves all of an upload or none of it. The rows are
// planned first (plan.ts), from the day Tally's history starts (historyStart).

import { daysBefore } from "../dates";
import {
	appleCardHistoryFacts,
	heldAppleCardTwins,
	saveAppleCardUpload,
} from "../db/apple-card";
import { tidyName } from "../transactions/tidy-name";
import type { AppleRow } from "./csv";
import { type HeldTwins, type ImportPlan, planImport, rowKey } from "./plan";

export type ImportResult = {
	ok: true;
	accountId: number;
	/** The ids of the rows this upload added: the rows Tally didn't hold. */
	addedIds: number[];
	added: number;
	/** The rows Tally already held, counted as the file had them (`plan.add` less `added`). */
	already: number;
	notCleared: number;
	beforeHistory: number;
	/** The first day the rows count from (historyStart). */
	historyStart: string;
};

/** Rows per INSERT statement, and the most JSON per statement. Whichever comes first ends a statement. */
const ROWS_PER_STATEMENT = 500;
const JSON_CHARS_PER_STATEMENT = 500_000;

/**
 * The first day Apple Card's rows count from (spec §8.10, decision 138), so Trends and the first budget suggestions
 * stay right. The earliest date among the household's Plaid rows, kept ones included. While a connected bank's 90-day
 * history isn't all in (`history_complete_at` unset, or no rows yet), it's the earlier of that and 90 days before today.
 * With no connected bank and no Plaid rows, it's the Apple Card's own earliest row, or 90 days before today while the card
 * has none. Null when there is no card and no bank to start from.
 */
export async function historyStart(
	db: D1Database,
	today: string,
): Promise<string | null> {
	const facts = await appleCardHistoryFacts(db);
	const bank = facts.bankEarliest;
	const ninetyDaysBack = daysBefore(today, 90);

	if (facts.connected > 0 && (facts.loading > 0 || bank === null))
		return bank !== null && bank < ninetyDaysBack ? bank : ninetyDaysBack;

	if (bank !== null) return bank;

	if (facts.cardEarliest) return facts.cardEarliest;

	if (facts.cards > 0) return ninetyDaysBack;

	return null;
}

/**
 * Apple's Merchant, when it is worth suggesting as the store's name: not blank, and not what the list already shows,
 * which is the Description or the Description tidied (the same test as sync's plaidNameToSuggest).
 */
function suggestableName(row: AppleRow): string | null {
	// A name is stored trimmed, and its key must equal it, so a padded Merchant is trimmed before it is suggested.
	const name = (row.merchant ?? "").trim();

	if (!name) return null;

	if (name === row.description || name === tidyName(row.description))
		return null;

	return name;
}

/**
 * The twins Tally already holds on the Apple Card for the file's rows cleared before `historyStart`, read with one query
 * before the batch (planImport counts a held row as already, never as before history). Only those rows need it: the rows
 * on or after the start are inserted, and the store's conflict rule leaves the ones Tally holds alone.
 */
async function heldTwins(
	db: D1Database,
	rows: AppleRow[],
	historyStart: string,
): Promise<HeldTwins> {
	const keys = [
		...new Set(
			rows.flatMap((row) =>
				row.clearingDate !== null && row.clearingDate < historyStart
					? [rowKey(row)]
					: [],
			),
		),
	];

	return heldAppleCardTwins(db, keys);
}

/** Splits the planned rows into statements of at most ROWS_PER_STATEMENT rows and JSON_CHARS_PER_STATEMENT characters. */
function chunkRows<T>(items: T[]): T[][] {
	const chunks: T[][] = [];
	let current: T[] = [];
	let size = 2;

	for (const item of items) {
		const itemSize = JSON.stringify(item).length + 1;

		if (
			current.length > 0 &&
			(current.length >= ROWS_PER_STATEMENT ||
				size + itemSize > JSON_CHARS_PER_STATEMENT)
		) {
			chunks.push(current);
			current = [];
			size = 2;
		}

		current.push(item);
		size += itemSize;
	}

	if (current.length > 0) chunks.push(current);

	return chunks;
}

/**
 * Adds an upload's rows to the Apple Card account, with its date and balance, in one D1 batch: the account (created with
 * the first upload), its uploaded day and any typed balance, the rows in statements, the balance's day, and the names
 * Apple's merchants suggest. Returns what was added and why the rest wasn't, or an error when there is no card and no
 * bank to start Tally's history from (nothing is saved then). A row Tally holds is never changed or added twice.
 */
export async function importAppleCard(
	db: D1Database,
	rows: AppleRow[],
	options: { by: string; today: string; balanceCents: number | null },
): Promise<ImportResult | { ok: false; error: string }> {
	const start = await historyStart(db, options.today);

	if (start === null)
		return {
			ok: false,
			error: "Link a bank first. Tally's history starts with your bank's.",
		};

	const plan: ImportPlan = planImport(
		rows,
		start,
		await heldTwins(db, rows, start),
	);

	const { today, balanceCents, by } = options;

	const rowChunks = chunkRows(
		plan.add.map(({ row, key, twin, excluded }) => ({
			// planImport keeps only cleared rows, so the Clearing Date is set.
			date: row.clearingDate ?? row.transactionDate,
			amountCents: row.amountCents,
			description: row.description,
			merchant: row.merchant,
			category: row.category,
			excluded: excluded ? 1 : 0,
			key,
			twin,
		})),
	);

	// Names are suggested in this same batch, never after the ids come back, so an upload is all or nothing.
	const names = [
		...new Set(
			plan.add.flatMap(({ row }) => {
				const name = suggestableName(row);

				return name ? [name] : [];
			}),
		),
	];

	const { accountId, addedIds } = await saveAppleCardUpload(db, {
		rowChunks,
		today,
		balanceCents,
		by,
		names,
	});

	const added = addedIds.length;

	return {
		ok: true,
		accountId,
		addedIds,
		added,
		already: plan.add.length - added,
		notCleared: plan.notCleared,
		beforeHistory: plan.beforeHistory,
		historyStart: start,
	};
}
