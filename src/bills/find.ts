import { dayNumber } from "../dates";
import { loadBillFindingCharges } from "../db/bills";
import { tidyName } from "../transactions/tidy-name";
import { BILL_AMOUNT_TOLERANCE_PERCENT } from "./status";
import { MAX_OCCURRENCE_CENTS } from "./totals";

/** Rules for finding monthly bills from recent charges (spec §8.2, P18). */
export const BILL_FIND_MONTHS = 3;
export const BILL_FIND_MIN_DAYS = 25;
export const BILL_FIND_MAX_DAYS = 35;

export type BillFindingCharge = {
	/** The charge's merchant key: Plaid's merchant name, or the raw name when it sent none (spec §6.1). */
	rawName: string;
	/** The charge's own bank text (a split part has its purchase's): tidied for its name until a person names the merchant, and shown on the muted line. */
	bankText: string;
	/** The merchant's chosen name, or null until a person names it; then the latest charge's tidied bank text is shown (decision 46). */
	displayName: string | null;
	date: string;
	amountCents: number;
	categoryId: number | null;
	defaultCategoryId?: number | null;
};

export type BillSuggestion = {
	/** The merchant key, which becomes the new bill's `merchant_raw_name`. */
	rawName: string;
	/** The latest charge's bank text, shown on the muted line. */
	bankText: string;
	displayName: string;
	amountCents: number;
	dueDay: number;
	categoryId: number | null;
	chargeCount: number;
};

export function findBillSuggestions(
	charges: BillFindingCharge[],
): BillSuggestion[] {
	const groups = new Map<string, BillFindingCharge[]>();

	for (const charge of charges) {
		const list = groups.get(charge.rawName) ?? [];
		list.push(charge);
		groups.set(charge.rawName, list);
	}

	const suggestions: BillSuggestion[] = [];

	for (const list of groups.values()) {
		list.sort((a, b) => a.date.localeCompare(b.date));

		if (list.length < 2) continue;
		// The newest charge must repeat an earlier one (other purchases may fall between),
		// so a store that once matched by chance doesn't show up.
		const latest = list.at(-1);

		if (latest === undefined) continue;

		// A found bill is saved at its newest charge's amount, and the set-aside refuses an occurrence past this
		// (docs/verification.md, "Numbers"), so a charge past it is never offered.
		if (latest.amountCents > MAX_OCCURRENCE_CENTS) continue;

		const partner = list.slice(0, -1).some((previous) => {
			const days = dayNumber(latest.date) - dayNumber(previous.date);

			return (
				days >= BILL_FIND_MIN_DAYS &&
				days <= BILL_FIND_MAX_DAYS &&
				Math.abs(latest.amountCents - previous.amountCents) * 100 <=
					previous.amountCents * BILL_AMOUNT_TOLERANCE_PERCENT
			);
		});

		if (!partner) continue;
		const counts = new Map<number, number>();

		for (const row of list)
			if (row.categoryId != null)
				counts.set(row.categoryId, (counts.get(row.categoryId) ?? 0) + 1);

		const categoryId =
			latest.defaultCategoryId ??
			[...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ??
			null;

		suggestions.push({
			rawName: latest.rawName,
			bankText: latest.bankText,
			displayName: latest.displayName || tidyName(latest.bankText),
			amountCents: latest.amountCents,
			dueDay: Number(latest.date.slice(8)),
			categoryId,
			chargeCount: list.length,
		});
	}

	return suggestions.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function threeMonthsBack(today: string) {
	const source = new Date(`${today}T00:00:00Z`);
	const day = source.getUTCDate();

	const date = new Date(
		Date.UTC(
			source.getUTCFullYear(),
			source.getUTCMonth() - BILL_FIND_MONTHS,
			1,
		),
	);

	const lastDay = new Date(
		Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
	).getUTCDate();

	date.setUTCDate(Math.min(day, lastDay));

	return date.toISOString().slice(0, 10);
}

export async function loadBillSuggestions(
	db: D1Database,
	today: string,
): Promise<BillSuggestion[]> {
	const from = threeMonthsBack(today);
	const results = await loadBillFindingCharges(db, from, today);

	return findBillSuggestions(results);
}
