// "Price changed?" (spec §8.5 "Bill matching", decision 72, P36 B): a payment from the same merchant, in
// the date window but outside ±10% of the bill's amount, is offered to a person instead of being matched
// or ignored. The offer is worked out each time it's read, from the transaction and bill_payments tables,
// so nothing is stored until a person answers: accepting links the payment and sets the bill's amount;
// "Not this bill" stores a dismissal, the same `dismissed` row "Not this one" makes, so that payment is
// never offered for that bill and month again. An offer never links anything by itself.

import { dayNumber, daysBefore } from "../dates";
import {
	acceptPriceOfferInDb,
	dismissPriceOfferInDb,
	loadPriceOfferCandidatesBatch,
	loadPriceOfferCandidatesForBill,
	type PriceOfferCandidateRow,
} from "../db/bills";
import { tidyName } from "../transactions/tidy-name";
import { BIG_BILL_CENTS } from "./guards";
import {
	BILL_DATE_WINDOW_DAYS,
	billDateWindowDays,
	type MatchCandidate,
	withinBillAmount,
} from "./match";
import type { BillFrequency, BillStatus } from "./status";

/** The payment on offer for a bill's occurrence. */
export type PriceOffer = {
	transactionId: number;
	/** The bank's own date, as sent (YYYY-MM-DD). */
	date: string;
	amountCents: number;
	/** Who charged it, as a person knows the merchant. */
	merchant: string;
};

/**
 * The payment to offer for an occurrence, or undefined. Spec §6.1's date window and tie-break (closest to
 * the due date, then closest in amount, then earliest id) with the amount rule turned around: it is
 * outside ±10%, which the matcher leaves alone. It is money out, since a refund or a credit isn't a price,
 * and no more than $100,000, which a bill's own form asks a person to confirm (decision 72, P45 A).
 * `candidates` are the same-merchant payments that are unclaimed and not dismissed for this occurrence.
 * `windowDays` is the bill's own date window (`billDateWindowDays`), the one the matcher uses.
 */
export function pickPriceOffer<P extends MatchCandidate>(
	candidates: P[],
	dueDate: string,
	billAmountCents: number,
	windowDays = BILL_DATE_WINDOW_DAYS,
): P | undefined {
	const due = dayNumber(dueDate);
	const apart = (c: P) => Math.abs(dayNumber(c.date) - due);

	return candidates
		.filter(
			(c) =>
				apart(c) <= windowDays &&
				c.amountCents > 0 &&
				c.amountCents <= BIG_BILL_CENTS &&
				!withinBillAmount(c.amountCents, billAmountCents),
		)
		.sort(
			(a, b) =>
				apart(a) - apart(b) ||
				Math.abs(a.amountCents - billAmountCents) -
					Math.abs(b.amountCents - billAmountCents) ||
				a.id - b.id,
		)[0];
}

/**
 * What an offer needs to know about a bill; the occurrence is the one Bills shows for it, with the
 * status `billOccurrence` gave it. An offer is only for an active bill whose occurrence is unpaid, which
 * is to say due or overdue with no payment linked (paid has one; upcoming is weeks away). The frequency
 * sets the date window, as it does for the matcher.
 */
export type OfferBill = {
	id: number;
	active: boolean;
	status: BillStatus;
	frequency: BillFrequency;
	amountCents: number;
	/** The bill's merchant key (or the bank's raw text, when `merchantRawText` is 1), as §6.1 rule 1 matches it. */
	merchantRawName: string;
	merchantRawText: number;
	period: string;
	dueDate: string;
	/** Whether any payment is linked to the occurrence, a part payment included: an occurrence with one is not asked about. */
	linked: boolean;
};

function offerFrom(
	rows: PriceOfferCandidateRow[],
	bill: OfferBill,
): PriceOffer | undefined {
	const picked = pickPriceOffer(
		rows,
		bill.dueDate,
		bill.amountCents,
		billDateWindowDays(bill.frequency),
	);

	return picked
		? {
				transactionId: picked.id,
				date: picked.date,
				amountCents: picked.amountCents,
				merchant: picked.displayName ?? tidyName(picked.rawName),
			}
		: undefined;
}

/**
 * Whether an occurrence can be asked about at all: an active bill, due or overdue, with no payment linked (a part
 * payment counts as one, so a part-paid occurrence is not asked about either).
 */
const asks = (bill: OfferBill) =>
	bill.active &&
	(bill.status === "due" || bill.status === "overdue") &&
	!bill.linked;

const offerRange = (bill: OfferBill) => {
	const window = billDateWindowDays(bill.frequency);

	return {
		startDate: daysBefore(bill.dueDate, window),
		endDate: daysBefore(bill.dueDate, -window),
	};
};

/** The offer for one bill's occurrence, or undefined. */
export async function findPriceOffer(
	db: D1Database,
	bill: OfferBill,
): Promise<PriceOffer | undefined> {
	if (!asks(bill)) return undefined;
	const { startDate, endDate } = offerRange(bill);
	const results = await loadPriceOfferCandidatesForBill(
		db,
		bill,
		startDate,
		endDate,
	);

	return offerFrom(results, bill);
}

/** The offers for several bills at once, by bill id, in one round trip. */
export async function loadPriceOffers(
	db: D1Database,
	bills: OfferBill[],
): Promise<Map<number, PriceOffer>> {
	const offers = new Map<number, PriceOffer>();
	const asked = bills.filter(asks);

	if (!asked.length) return offers;

	const answers = await loadPriceOfferCandidatesBatch(
		db,
		asked.map((bill) => ({ bill, ...offerRange(bill) })),
	);

	asked.forEach((bill, i) => {
		const offer = offerFrom(answers[i] ?? [], bill);

		if (offer) offers.set(bill.id, offer);
	});

	return offers;
}

/**
 * A person says yes: the payment pays the occurrence (`matched_by = user`) and the bill's amount becomes
 * what was charged, in one batch. An excluded payment counts once linked, whatever its exclusion (spec
 * §8.5), which this never writes. The page's prices must all still hold: `seenBillCents` is the
 * occurrence's amount on the page they answered, the offer's amount is the charge on it, and
 * `seenCurrentCents` is the bill's own current amount there.
 */
export async function acceptPriceOffer(
	db: D1Database,
	billId: number,
	period: string,
	offer: PriceOffer,
	seenBillCents: number,
	dueMonth: string,
	/** The bill's current amount (`bills.amount_cents`) on the page they answered, in whole cents. */
	seenCurrentCents: number,
	/** The household's month (YYYY-MM) when the caller has it; read here otherwise. */
	month?: string,
): Promise<boolean> {
	return acceptPriceOfferInDb(
		db,
		billId,
		period,
		offer.transactionId,
		offer.amountCents,
		seenBillCents,
		dueMonth,
		seenCurrentCents,
		month,
	);
}

/**
 * A person says "Not this bill": a `dismissed` row, as "Not this one" records, so the payment isn't
 * offered again for this bill and month (and the matcher and the picker skip it too). Saying it twice
 * records it once.
 */
export async function dismissPriceOffer(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
): Promise<void> {
	await dismissPriceOfferInDb(db, billId, period, transactionId);
}
