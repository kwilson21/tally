import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { MAX_CENTS_PER_AMOUNT } from "../budget";
import { daysInMonth, isRealDate } from "../dates";
import { transactions } from "../db/schema";
import { numberOf } from "../edge-kinds";
import { CASH_MERCHANT_MAX, NOTE_MAX } from "../limits";
import { toCents } from "../money";

export type CashValues = {
	date: string;
	amount: string;
	merchant: string;
	category: string;
	note: string;
};

export type CashErrors = Partial<Record<keyof CashValues, string>>;

/** The earliest date a cash entry can have: ten years before the household's today. */
function earliestCashDate(today: string) {
	const year = Number(today.slice(0, 4)) - 10;
	const month = today.slice(5, 7);
	const targetYear = String(year).padStart(4, "0");
	const maxDay = daysInMonth(`${targetYear}-${month}`);
	const day = Math.min(Number(today.slice(8, 10)), maxDay);

	return `${targetYear}-${month}-${String(day).padStart(2, "0")}`;
}

/** A cash entry's date and amount, as Add cash and the edit panel both check them. */
export function parseCashDateAmount(
	date: string,
	amount: string,
	today: string,
) {
	const errors: Pick<CashErrors, "date" | "amount"> = {};

	if (!isRealDate(date) || date > today)
		errors.date = "Choose today or an earlier date.";
	else if (date < earliestCashDate(today))
		errors.date = "Choose a date within the last 10 years.";
	let cents = 0;

	try {
		cents = toCents(amount);

		if (!Number.isSafeInteger(cents) || cents > MAX_CENTS_PER_AMOUNT)
			errors.amount = "Enter a smaller amount in dollars and cents.";
		else if (cents <= 0) errors.amount = "Enter an amount greater than zero.";
	} catch {
		errors.amount = "Enter an amount in dollars and cents.";
	}

	return { errors, amountCents: cents };
}

export function parseCash(
	values: CashValues,
	today: string,
	categoryIds: number[],
) {
	const errors: CashErrors = {};
	const parsedAmount = parseCashDateAmount(values.date, values.amount, today);
	Object.assign(errors, parsedAmount.errors);
	const merchant = values.merchant.trim();

	if (!merchant) errors.merchant = "Enter where you spent it.";
	else if (merchant.length > CASH_MERCHANT_MAX)
		errors.merchant = `Use ${CASH_MERCHANT_MAX} characters or fewer.`;
	const categoryId = numberOf(values.category);

	if (!categoryIds.includes(categoryId))
		errors.category = "Pick a category from the list.";

	if (values.note.length > NOTE_MAX)
		errors.note = `Use ${NOTE_MAX} characters or fewer.`;

	return Object.keys(errors).length
		? { ok: false as const, errors }
		: {
				ok: true as const,
				value: {
					date: values.date,
					amountCents: parsedAmount.amountCents,
					merchant,
					categoryId,
					note: values.note.trim() || null,
				},
			};
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one-time key an Add cash form carries (a UUID made when the form is drawn), in lower case, or
 * null when there isn't a usable one: then the post saves, as it always did, without the guard.
 */
/** What the form's entry_key field can hold (a form value, or nothing), plus any other value a caller passes. */
export type EntryKeyInput =
	| ReturnType<FormData["get"]>
	| number
	| null
	| undefined;

function isText(raw: EntryKeyInput): raw is string {
	return typeof raw === "string";
}

export function entryKeyOf(raw: EntryKeyInput): string | null {
	return isText(raw) && UUID.test(raw) ? raw.toLowerCase() : null;
}

/**
 * Creates the guarded local account and transaction in one D1 batch, and returns the saved entry's
 * own merchant and amount, which the reply is built from. The same entry key a second time (the
 * form posted again after a lost reply or a failed render) changes nothing: the first save stands,
 * whatever the form says now, since the person may have split or edited that entry since. So the
 * reply reads the stored row, and names what was really saved.
 */
export async function saveCash(
	db: D1Database,
	value: {
		date: string;
		amountCents: number;
		merchant: string;
		categoryId: number;
		note: string | null;
	},
	by: string,
	entryKey: string | null = null,
): Promise<{
	id: number;
	merchant: string;
	amountCents: number;
	categoryId: number;
	/** False when the entry key was already stored, so this call stored nothing (a repost). */
	inserted: boolean;
}> {
	// Stays raw: both statements use partial-index conflict targets, which Drizzle's onConflictDoNothing cannot place (its where renders after DO NOTHING, which SQLite rejects).
	const results = await db.batch([
		db.prepare(
			"INSERT INTO accounts (name,type) VALUES ('Cash','cash') ON CONFLICT(type) WHERE type='cash' DO NOTHING",
		),
		db
			.prepare(`INSERT INTO transactions (account_id,date,amount_cents,raw_name,category_id,category_source,flag_income,note,updated_by,entry_key,note_state)
			VALUES ((SELECT id FROM accounts WHERE type='cash'),?,?,?,?, 'user',?,?,?,?, CASE WHEN trim(COALESCE(?,'')) = '' THEN 'unasked' ELSE 'written' END)
			ON CONFLICT(entry_key) WHERE entry_key IS NOT NULL DO NOTHING`)
			.bind(
				value.date,
				value.amountCents,
				value.merchant,
				value.categoryId,
				0,
				value.note,
				by,
				entryKey,
				value.note,
			),
	]);

	const stored = entryKey
		? await drizzle(db)
				.select({
					id: transactions.id,
					merchant: transactions.rawName,
					amountCents: transactions.amountCents,
					// The column is nullable for other rows; this entry's own insert always sets it, so the reply types it as a number.
					categoryId: sql<number>`${transactions.categoryId}`,
				})
				.from(transactions)
				.where(eq(transactions.entryKey, entryKey))
				.get()
		: null;

	// With no entry key nothing guards the insert, so it always lands. D1 returns the batch's results in
	// statement order, so results[1] is the transaction's own insert and its last_row_id is the new row.
	const row = stored ?? {
		id: Number(results[1]?.meta.last_row_id),
		merchant: value.merchant,
		amountCents: value.amountCents,
		categoryId: value.categoryId,
	};

	return { ...row, inserted: (results[1]?.meta.changes ?? 0) > 0 };
}
