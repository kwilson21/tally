import { MAX_CENTS_PER_AMOUNT } from "../budget";
import { daysInMonth, isRealDate } from "../dates";
import { numberOf } from "../edge-kinds";
import { CASH_MERCHANT_MAX, NOTE_MAX } from "../limits";
import { toCents } from "../money";

export { saveCash } from "../db/cash";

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
