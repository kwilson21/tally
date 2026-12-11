import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { addressOf } from "../../address";
import { amountForMonth, latestPriceChange } from "../../bills/amount";
import { matchBillPayments } from "../../bills/match";
import {
	acceptPriceOffer,
	dismissPriceOffer,
	findPriceOffer,
	type PriceOffer,
} from "../../bills/price-change";
import {
	countedBill,
	type DbBill,
	paidByPeriodOf,
	paidPeriodsOf,
} from "../../bills/rows";
import {
	type BillStatus,
	billCadenceLabel,
	billOccurrence,
	billOccurrenceForMonth,
	billOccurrencesForMonth,
	handledBeforeAdded,
	manualLinkWindowDays,
	partPaidSentence,
} from "../../bills/status";
import {
	dayNumber,
	householdToday,
	isRealDate,
	isRealMonth,
	monthLabel,
	ordinal,
	shortDay,
} from "../../dates";
import { amountRowsByBill } from "../../db/bill-amounts";
import {
	checkManualLinkFacts,
	dismissedBillPaymentKeys,
	findDismissedUndoHold,
	getTransactionDate,
	linkBillPaymentInDb,
	linkedBillPaymentsWithAmounts,
	linkedBillPaymentTransactionIds,
	linkedBillPeriods,
	loadBill,
	loadFoundCharges,
	loadLinkedPaymentsForPeriods,
	loadManualLinkCandidates,
	undoUnlinkPaymentInDb,
	unlinkBillPaymentInDb,
	unlinkUndoMs,
} from "../../db/bills";
import { billPeriodMonth } from "../../db/counted-month";
import { readAtEdge } from "../../edge";
import { RowId, UndoName } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { formatCents } from "../../money";
import {
	acceptPrice,
	dismissPrice,
	linkPayment,
	PaysAPlannedExpense,
	undoUnlink,
	unlinkPayment,
} from "../../rules/bills";
import { decided } from "../../rules/terms";
import { tidyName } from "../../transactions/tidy-name";
import { UNDO_MS, undoWords } from "../../undo";
import { PriceChangeLine } from "../../views/bills/bill-amount-history";
import {
	BillHead,
	LedgerDisclosure,
	LedgerMonth,
	LedgerPayments,
	LedgerPriceRow,
	PaidCheck,
} from "../../views/bills/bill-ledger";
import { PriceChanged } from "../../views/bills/bill-occurrence-row";
import {
	BillMonthExplanation,
	BillPaymentPicker,
	paymentCountSentence,
} from "../../views/bills/bill-payment-picker";
import { Layout } from "../../views/layout/layout";
import { sheetAttrs } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import {
	type App,
	billIdOf,
	centsOf,
	isText,
	paymentIdOf,
	shortDate,
} from "./list";

export const paymentBills = new Hono<App>();

type LinkedPayment = {
	period: string;
	transaction_id: number;
	matched_by: "auto" | "user";
	date: string;
	amount_cents: number;
	raw_name: string;
	display_name: string | null;
	excluded?: number;
};

const monthName = (period: string, today: string) =>
	new Intl.DateTimeFormat("en-US", {
		month: "long",
		year: period.slice(0, 4) === today.slice(0, 4) ? undefined : "numeric",
		timeZone: "UTC",
	}).format(new Date(`${period}-01T00:00:00Z`));

const occurrenceLabel = (date: string) =>
	new Intl.DateTimeFormat("en-US", {
		weekday: "short",
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(new Date(`${date}T00:00:00Z`));

const addMonths = (period: string, amount: number) => {
	const date = new Date(`${period}-01T00:00:00Z`);
	date.setUTCMonth(date.getUTCMonth() + amount);

	return date.toISOString().slice(0, 7);
};

const occurrenceDate = (bill: DbBill, period: string) => {
	if (bill.frequency === "weekly" || bill.frequency === "biweekly")
		return period;

	if (bill.frequency === "quarterly") {
		const quarter = Number(period.slice(-1));
		const firstQuarter = Math.floor(((bill.anchor_month ?? 1) - 1) / 3) + 1;

		const month =
			(((bill.anchor_month ?? 1) - 1 + ((quarter - firstQuarter + 4) % 4) * 3) %
				12) +
			1;

		return billOccurrenceForMonth(
			{
				frequency: bill.frequency,
				dueDay: bill.due_day,
				anchorMonth: bill.anchor_month,
			},
			Number(period.slice(0, 4)),
			month,
		).dueDate;
	}

	const month =
		bill.frequency === "monthly"
			? period
			: `${period}-${String(bill.anchor_month).padStart(2, "0")}`;

	return billOccurrenceForMonth(
		{
			frequency: bill.frequency,
			dueDay: bill.due_day,
			anchorMonth: bill.anchor_month,
			anchorDate: bill.anchor_date,
		},
		Number(month.slice(0, 4)),
		Number(month.slice(5, 7)),
	).dueDate;
};

const occurrenceMonth = (bill: DbBill, period: string) =>
	occurrenceDate(bill, period).slice(0, 7);

/**
 * A period in words, as the picker's month choices and the link messages name it: the month a monthly or yearly
 * bill's period is for, else the occurrence's due date (#205, decision 101).
 */
const periodLabel = (bill: DbBill, period: string, today: string) =>
	["monthly", "yearly"].includes(bill.frequency)
		? monthName(billPeriodMonth(countedBill(bill), period), today)
		: occurrenceLabel(occurrenceDate(bill, period));

/** Whether a payment key (bill_payments.period) is of its frequency's form, so a key of another form never sets a start. */
const validPeriodKey: Record<DbBill["frequency"], (period: string) => boolean> =
	{
		monthly: isRealMonth,
		yearly: (period) => /^\d{4}$/.test(period),
		weekly: isRealDate,
		biweekly: isRealDate,
		quarterly: (period) => /^\d{4}-Q[1-4]$/.test(period),
	};

/** The periods a bill's page lists and accepts: back to its earliest linked payment (or six months), ahead two months (a year for yearly bills). */
async function billPeriods(db: D1Database, bill: DbBill, today: string) {
	const linked = await linkedBillPeriods(db, bill.id);

	let start = addMonths(today.slice(0, 7), -6);

	for (const { period } of linked) {
		if (!validPeriodKey[bill.frequency](period)) continue;
		const month = occurrenceMonth(bill, period);

		if (month < start) start = month;
	}

	const end = addMonths(
		today.slice(0, 7),
		bill.frequency === "yearly" ? 12 : 2,
	);

	const result = new Set<string>();

	for (let month = start; month <= end; month = addMonths(month, 1)) {
		for (const occurrence of billOccurrencesForMonth(
			{
				frequency: bill.frequency,
				dueDay: bill.due_day,
				anchorMonth: bill.anchor_month,
				anchorDate: bill.anchor_date,
			},
			Number(month.slice(0, 4)),
			Number(month.slice(5, 7)),
		))
			result.add(occurrence.period);
	}

	// The picker and the link routes keep every period, handled ones included (decision 99); only the Payments list leaves them out.
	result.add(
		billOccurrence(
			{
				frequency: bill.frequency,
				dueDay: bill.due_day,
				anchorMonth: bill.anchor_month,
				anchorDate: bill.anchor_date,
			},
			today,
			new Set(),
		).period,
	);

	return [...result].sort((a, b) =>
		occurrenceDate(bill, b).localeCompare(occurrenceDate(bill, a)),
	);
}

/** A charge Tally found for a month that has no payment (P131 A): the bill's own merchant's charge, nothing linked to it. */
type FoundCharge = {
	transactionId: number;
	date: string;
	amountCents: number;
};

/**
 * The charge Tally found for each unpaid month, by period (P131 A, #604). A charge is one the matcher can't claim
 * on its own (the picker's manual window is wider) but that is the bill's merchant and nothing is linked to it. It is
 * found within the manual window of a month's due date, and not in a month the person said Not this one to. One query
 * fetches every candidate, then each charge goes to its nearest due date and each month keeps the closest in amount.
 */
async function foundCharges(
	db: D1Database,
	bill: DbBill,
	months: { period: string; due: string; cents: number }[],
): Promise<Map<string, FoundCharge>> {
	if (!months.length) return new Map<string, FoundCharge>();
	const window = manualLinkWindowDays(bill.frequency);
	const dues = months.map((month) => month.due).sort();
	const minDue = dues[0];
	const maxDue = dues[dues.length - 1];

	if (!minDue || !maxDue) return new Map<string, FoundCharge>();

	const charges = await loadFoundCharges(db, bill, minDue, maxDue, window);

	if (!charges.length) return new Map<string, FoundCharge>();

	const turnedAway = new Set(
		(await dismissedBillPaymentKeys(db, bill.id)).map(
			(row) => `${row.period}|${row.transaction_id}`,
		),
	);

	// Each month's closest so far: by amount to the month's own amount, then by days from its due date.
	const closest = new Map<
		string,
		FoundCharge & { amountGap: number; dayGap: number }
	>();

	for (const charge of charges) {
		const day = dayNumber(charge.date);
		let nearest: { month: (typeof months)[number]; dayGap: number } | undefined;

		for (const month of months) {
			const dayGap = Math.abs(day - dayNumber(month.due));

			if (
				dayGap <= window &&
				!turnedAway.has(`${month.period}|${charge.transaction_id}`) &&
				(!nearest || dayGap < nearest.dayGap)
			)
				nearest = { month, dayGap };
		}

		if (!nearest) continue;

		const candidate = {
			transactionId: charge.transaction_id,
			date: charge.date,
			amountCents: charge.amount_cents,
			amountGap: Math.abs(charge.amount_cents - nearest.month.cents),
			dayGap: nearest.dayGap,
		};

		const kept = closest.get(nearest.month.period);

		if (
			!kept ||
			candidate.amountGap < kept.amountGap ||
			(candidate.amountGap === kept.amountGap && candidate.dayGap < kept.dayGap)
		)
			closest.set(nearest.month.period, candidate);
	}

	return closest;
}

/**
 * The occurrence a bill's Bills row and page ask about, and the question: what `findPriceOffer` finds for it.
 * `amountCents` is that occurrence's own amount (decision 101), not the bill's current one.
 */
function offerBill(
	bill: DbBill,
	occurrence: { period: string; dueDate: string; status: BillStatus },
	amountCents: number,
	linked: boolean,
) {
	return {
		id: bill.id,
		active: !!bill.active,
		status: occurrence.status,
		frequency: bill.frequency,
		amountCents,
		merchantRawName: bill.merchant_raw_name,
		merchantRawText: bill.merchant_raw_text,
		period: occurrence.period,
		dueDate: occurrence.dueDate,
		linked,
	};
}

export async function billPage(
	c: Context<App>,
	id: number,
	requestedPeriod?: string,
	error?: string,
	selectedTransactionId?: number,
	given?: string,
	rerender = false,
	// The occurrence whose Not this one takes focus, when an Undo has just linked it again (#340).
	focusTransactionId?: number,
	// The bill's Edit bill button takes focus, when a save of its edit has just returned here (#87).
	focusEditBill = false,
) {
	const bill = await loadBill(c.env.DB, id);

	if (!bill) return c.notFound();
	const today = given ?? (await householdToday(c.env.DB));
	const periods = await billPeriods(c.env.DB, bill, today);

	if (requestedPeriod && !periods.includes(requestedPeriod))
		return c.notFound();

	const payments = await loadLinkedPaymentsForPeriods(c.env.DB, id, periods);

	// A month can hold several payments (decision 101), so each period lists all of its own, in date order.
	const byPeriod = new Map<string, LinkedPayment[]>();

	for (const payment of payments)
		byPeriod.set(payment.period, [
			...(byPeriod.get(payment.period) ?? []),
			payment,
		]);

	// An unpaid occurrence due before the day the bill was added is already handled, so it has no row (decision 99).
	// The picker still lists every period, so a payment can be linked to one by hand.
	const listedPeriods = periods.filter(
		(period) =>
			!handledBeforeAdded(
				bill.added_on,
				occurrenceDate(bill, period),
				byPeriod.has(period),
			),
	);

	// Each occurrence is judged at its own month's amount (decision 101), so the page, the picker and the
	// price offer all read the same figure for one occurrence.
	const history = (await amountRowsByBill(c.env.DB, id)).get(id) ?? [];

	const amountOn = (dueDate: string) =>
		amountForMonth(history, dueDate.slice(0, 7), bill.amount_cents);

	const paidByPeriod = paidByPeriodOf(payments);
	const paidOf = (period: string) => paidByPeriod.get(period) ?? 0;
	// Paid once its payments reach 90% of its amount (decision 101); a part-paid period isn't in this set.
	const paidPeriods = paidPeriodsOf(bill, history, paidByPeriod);

	// A Paid month takes no more payments (decision 101): its picker is never built, and the page says it is paid
	// (#205). The opened period is then always one of the picker's months, so the picker needs no check of its own.
	const paidPicker =
		requestedPeriod && paidPeriods.has(requestedPeriod)
			? requestedPeriod
			: undefined;

	const pickerPeriod = paidPicker ? undefined : requestedPeriod;

	const refusal = paidPicker
		? `${periodLabel(bill, paidPicker, today)}'s bill is already paid.`
		: undefined;

	const shownError = error ?? refusal;

	const pickerAmount = pickerPeriod
		? amountOn(occurrenceDate(bill, pickerPeriod))
		: bill.amount_cents;

	// The picker sorts by closeness to what's still unpaid in the month (decision 79), not to its whole amount.
	const pickerLeftCents = pickerPeriod
		? Math.max(0, pickerAmount - paidOf(pickerPeriod))
		: pickerAmount;

	const candidates = pickerPeriod
		? await loadManualLinkCandidates(
				c.env.DB,
				bill,
				pickerPeriod,
				occurrenceDate(bill, pickerPeriod),
				pickerLeftCents,
				manualLinkWindowDays(bill.frequency),
			)
		: [];

	const current = billOccurrence(
		{
			frequency: bill.frequency,
			dueDay: bill.due_day,
			anchorMonth: bill.anchor_month,
			anchorDate: bill.anchor_date,
			addedOn: bill.added_on,
		},
		today,
		paidPeriods,
		new Set(byPeriod.keys()),
	);

	// A payment at another price, offered on the occurrence the Bills row shows (P36 B, spec §8.5).
	const currentCents = amountOn(current.dueDate);

	const offer = await findPriceOffer(
		c.env.DB,
		offerBill(bill, current, currentCents, byPeriod.has(current.period)),
	);

	const change = latestPriceChange(history);

	const picker = pickerPeriod ? (
		<BillPaymentPicker
			billId={id}
			billName={bill.name}
			billAmountCents={pickerAmount}
			openedPeriod={pickerPeriod}
			dueDateLabel={shortDate(occurrenceDate(bill, pickerPeriod))}
			bill={countedBill(bill)}
			selectedTransactionId={selectedTransactionId}
			rerender={rerender}
			candidates={candidates.map((t) => ({
				id: t.transaction_id,
				displayName: t.display_name ?? tidyName(t.raw_name),
				date: t.date,
				dateLabel: shortDate(t.date),
				amountCents: t.amount_cents,
				excluded: t.excluded === 1,
				turnedAway: t.turnedAway === 1,
			}))}
			periods={periods
				// A part-paid month stays on the list, so another payment can be linked to it (decision 101).
				.filter((period) => !paidPeriods.has(period))
				.map((period) => ({
					value: period,
					label: periodLabel(bill, period, today),
				}))}
		/>
	) : null;

	if (picker && rerender) {
		// The picker arrives whole, so a live line inside it isn't reliably spoken; the count goes to the announcer instead.
		c.header(
			"HX-Trigger",
			hxTrigger({ announce: paymentCountSentence(candidates.length) }),
		);

		return c.html(picker);
	}

	if (paidPicker && rerender) {
		// A month chip asked for a Paid month: its reply is the whole page, which replaces the body (as transactions.tsx's
		// swapWholePage does), since the chip's own target, the picker, is gone.
		c.header("HX-Retarget", "body");
		c.header("HX-Reswap", "outerHTML");
	}

	const cadence =
		bill.frequency === "weekly"
			? `every ${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][bill.due_day - 1]}`
			: bill.frequency === "biweekly"
				? "every two weeks"
				: bill.frequency === "quarterly"
					? "every 3 months"
					: `${bill.frequency === "monthly" ? "a month" : "a year"}, due the ${ordinal(bill.due_day)}`;

	// A month's status, as the ledger reads it (P131 A). A month with no payment and no charge found is "not-paid".
	const statusOf = (period: string): BillStatus | "not-paid" => {
		if (paidPeriods.has(period)) return "paid";

		if (period === current.period) return current.status;
		const due = occurrenceDate(bill, period);

		if (due >= today) return "upcoming";

		// A missed weekly Friday from this month is overdue and set aside (Bills' totals count it so);
		// only one from an earlier month reads No payment, part paid or not.
		const missedThisMonth =
			["weekly", "biweekly"].includes(bill.frequency) &&
			due.slice(0, 7) === today.slice(0, 7);

		return missedThisMonth ? "overdue" : "not-paid";
	};

	const unpaid = listedPeriods
		.filter((period) => !byPeriod.has(period) && statusOf(period) !== "paid")
		.map((period) => {
			const due = occurrenceDate(bill, period);

			return { period, due, cents: amountOn(due) };
		});

	const found = await foundCharges(c.env.DB, bill, unpaid);

	const labelOf = (period: string) =>
		["monthly", "yearly"].includes(bill.frequency)
			? monthName(billPeriodMonth(countedBill(bill), period), today)
			: occurrenceLabel(occurrenceDate(bill, period));

	const linkTo = (period: string, transactionId?: number) =>
		`/bills/${id}/occurrences/${period}/link${transactionId ? `?transaction_id=${transactionId}` : ""}#payment-picker`;

	// The words a month's row carries in muted type: today's page's own status words, with the amount after the date.
	const wordOf = {
		paid: "Paid",
		due: "Due",
		upcoming: "Upcoming",
		overdue: "Overdue",
	} as const;

	const statusWords = (
		status: BillStatus | "not-paid",
		due: string,
		amount: string,
	) =>
		status === "not-paid"
			? "No payment"
			: `${wordOf[status]} ${shortDate(due)} · ${amount}`;

	const units = {
		monthly: "months",
		yearly: "years",
		quarterly: "quarters",
		weekly: "weeks",
		biweekly: "two-week periods",
	} as const;

	const rowFor = (period: string) => {
		const status = statusOf(period);
		const due = occurrenceDate(bill, period);
		const amount = formatCents(amountOn(due));
		const month = labelOf(period);
		const periodPayments = byPeriod.get(period) ?? [];

		if (periodPayments.length) {
			const partPaid = status !== "paid" && paidOf(period) > 0;
			const partWords = partPaidSentence(paidOf(period), amountOn(due));

			return (
				<LedgerDisclosure
					month={month}
					mark={status === "paid" ? <PaidCheck /> : undefined}
					words={
						status === "paid"
							? periodPayments.length > 1
								? `Paid in ${periodPayments.length} payments · ${amount}`
								: `Paid ${shortDate(periodPayments[0]?.date ?? due)} · ${amount}`
							: partPaid
								? status === "not-paid"
									? partWords
									: `${wordOf[status]} · ${partWords}`
								: statusWords(status, due, amount)
					}
					open={periodPayments.some(
						(payment) => payment.transaction_id === focusTransactionId,
					)}
				>
					<LedgerPayments
						billId={id}
						period={period}
						focusTransactionId={focusTransactionId}
						payments={periodPayments.map((payment) => ({
							transactionId: payment.transaction_id,
							displayName: payment.display_name ?? tidyName(payment.raw_name),
							dateLabel: shortDate(payment.date),
							amountCents: payment.amount_cents,
							matchedBy: payment.matched_by,
						}))}
					/>
					{status !== "paid" && (
						<Button kind="text" class="-ml-2" href={linkTo(period)}>
							{partPaid ? "Link another payment" : "Link a payment"}
						</Button>
					)}
				</LedgerDisclosure>
			);
		}

		if (offer && period === current.period)
			return (
				<LedgerPriceRow month={month} words={statusWords(status, due, amount)}>
					<PriceChanged
						billId={id}
						period={period}
						offer={{
							transactionId: offer.transactionId,
							merchant: offer.merchant,
							amountCents: offer.amountCents,
							dateLabel: shortDay(offer.date, today),
							billAmountCents: currentCents,
							currentCents: bill.amount_cents,
							frequency: bill.frequency,
							cadence: billCadenceLabel({
								frequency: bill.frequency,
								dueDay: bill.due_day,
							}),
						}}
					/>
				</LedgerPriceRow>
			);
		const charge = found.get(period);

		if (charge)
			return (
				<LedgerMonth
					href={linkTo(period, charge.transactionId)}
					month={month}
					sub={`A ${formatCents(charge.amountCents)} charge on ${shortDate(charge.date)} looks like this`}
					action={<span class="text-accent">Link it</span>}
				/>
			);

		return (
			<LedgerMonth
				href={linkTo(period)}
				month={month}
				words={statusWords(status, due, amount)}
				wordsClass={status === "overdue" ? "text-over" : "text-muted"}
			/>
		);
	};

	// Consecutive months with no payment and no charge found fold into one row, newest first (P131 A); a single
	// month keeps its own row.
	const rows: Child[] = [];
	let run: string[] = [];

	const closeRun = () => {
		const newest = run[0];
		const oldest = run[run.length - 1];

		if (newest !== undefined && oldest !== undefined && run.length === 1)
			rows.push(
				<LedgerMonth
					href={linkTo(newest)}
					month={labelOf(newest)}
					words="No payment"
				/>,
			);
		else if (newest !== undefined && oldest !== undefined)
			rows.push(
				<LedgerDisclosure
					month={`${labelOf(oldest)} to ${labelOf(newest)}`}
					words="No payment"
					sr={`${run.length} ${units[bill.frequency]} with no payment`}
				>
					<ul class="divide-y divide-rule">
						{run.map((period) => (
							<LedgerMonth
								href={linkTo(period)}
								month={labelOf(period)}
								words="Link a payment"
							/>
						))}
					</ul>
				</LedgerDisclosure>,
			);
		run = [];
	};

	for (const period of listedPeriods) {
		if (
			statusOf(period) === "not-paid" &&
			!byPeriod.has(period) &&
			!found.has(period)
		)
			run.push(period);
		else {
			closeRun();
			rows.push(rowFor(period));
		}
	}

	closeRun();

	return c.html(
		<Layout
			title={`${bill.name} · Tally`}
			active="bills"
			demo={c.env.DEMO === "true"}
			currentPath={addressOf(c)}
		>
			{/* #page is what an Undo toast swaps in (toast.js), as on the Transactions page. */}
			<div id="page" class="max-w-2xl">
				<a href="/bills" class="inline-flex min-h-11 items-center">
					Bills
				</a>
				<BillHead
					titleId="page-title"
					name={bill.name}
					amount={`${formatCents(bill.amount_cents)} ${cadence}`}
					note={
						change && (
							<PriceChangeLine
								direction={change.direction}
								amountCents={change.amountCents}
								month={monthLabel(change.effectiveMonth, today)}
							/>
						)
					}
					bankText={bill.merchant_raw_name}
				/>
				{shownError && (
					<p role="alert" class="mt-3 text-over">
						{shownError}
					</p>
				)}
				<h2 class="mt-6 text-sm text-muted">Payments</h2>
				<ul class="divide-y divide-rule border-y border-rule">{rows}</ul>
				<div class="mt-3">
					<Button
						id="edit-bill"
						kind="secondary"
						href={`/bills/${id}/edit`}
						autofocus={focusEditBill || c.req.query("focus") === "edit-bill"}
						{...sheetAttrs(`/bills/${id}/edit`)}
					>
						Edit bill
					</Button>
					{bill.active && (
						<form
							method="post"
							action={`/bills/${id}/deactivate`}
							hx-post={`/bills/${id}/deactivate`}
							hx-target="body"
							hx-swap="outerHTML"
							class="inline"
						>
							<Button kind="text" type="submit">
								Deactivate
							</Button>
						</form>
					)}
				</div>
				<p class="mt-6 border-t border-rule pt-3 text-sm text-muted">
					&quot;Not this one&quot; unlinks a payment, and Tally won't suggest it
					again for that month.
				</p>
				{picker}
				<div id="sheet" />
			</div>
		</Layout>,
	);
}

/** An Undo toast's keys beyond its words: the Undo token, its time left and where to send it. */
type UndoToast = {
	message: string;
	type: "success" | "error";
	undoDone?: string;
};

/** The toast keys a feedback redirect adds to its message: an Undo's, or none. */
type ExtraToast = {
	undo?: string;
	undoExpiresInMs?: number;
	undoAction?: string;
};

async function feedbackRedirect(
	c: Context<App>,
	id: number,
	message: string,
	today?: string,
	announce = message,
	// Extra toast keys, such as an Undo's (see toast.js).
	toast: ExtraToast = {},
) {
	if (c.req.header("HX-Request")) {
		const response = await billPage(
			c,
			id,
			undefined,
			undefined,
			undefined,
			today,
		);

		response.headers.set(
			"HX-Trigger",
			hxTrigger({
				toast: { message, type: "success", ...toast },
				announce,
			}),
		);

		return response;
	}

	return c.redirect(`/bills/${id}`, 303);
}

async function currentOffer(
	c: Context<App>,
	bill: DbBill,
	today: string,
): Promise<
	| ({ period: string; dueMonth: string; billCents: number } & PriceOffer)
	| undefined
> {
	const linked = await linkedBillPaymentsWithAmounts(c.env.DB, bill.id);
	const paidByPeriod = paidByPeriodOf(linked);

	const history =
		(await amountRowsByBill(c.env.DB, bill.id)).get(bill.id) ?? [];

	const current = billOccurrence(
		{
			frequency: bill.frequency,
			dueDay: bill.due_day,
			anchorMonth: bill.anchor_month,
			anchorDate: bill.anchor_date,
			addedOn: bill.added_on,
		},
		today,
		paidPeriodsOf(bill, history, paidByPeriod),
		new Set(paidByPeriod.keys()),
	);

	const billCents = amountForMonth(
		history,
		current.dueDate.slice(0, 7),
		bill.amount_cents,
	);

	const offer = await findPriceOffer(
		c.env.DB,
		offerBill(bill, current, billCents, paidByPeriod.has(current.period)),
	);

	return (
		offer && {
			period: current.period,
			dueMonth: current.dueDate.slice(0, 7),
			billCents,
			...offer,
		}
	);
}

paymentBills.get("/bills/:id/occurrences/:period/link", (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	// A payment the address names that is not a row is none chosen, as no payment named is.
	const chosen = readAtEdge(RowId, c.req.query("transaction_id"));

	return billPage(
		c,
		id,
		c.req.param("period"),
		undefined,
		chosen.ok ? chosen.value : undefined,
		undefined,
		// htmx sends HX-Request on every request it makes, and only a month chip asks for this URL that way:
		// it gets the picker back to swap in place, never a second page.
		Boolean(c.req.header("HX-Request")),
	);
});

paymentBills.get("/bills/:id/month-explanation", async (c) => {
	const id = billIdOf(c);
	const period = c.req.query("period") ?? "";
	const posted = c.req.query("transaction_id");
	const bill = id === undefined ? null : await loadBill(c.env.DB, id);

	if (
		!bill ||
		!(
			await billPeriods(c.env.DB, bill, await householdToday(c.env.DB))
		).includes(period)
	)
		return c.notFound();

	// No payment named: the explanation of a late or an early payment. A payment named that is not a row is no payment.
	if (posted === undefined)
		return c.html(
			<p class="text-sm text-muted">
				A late payment counts in its bill's month; an early one stays in the
				month it was paid.
			</p>,
		);

	const named = readAtEdge(RowId, posted);

	if (!named.ok) return c.notFound();

	const paymentDate = await getTransactionDate(c.env.DB, named.value);

	if (!paymentDate) return c.notFound();

	return c.html(
		<BillMonthExplanation
			bill={countedBill(bill)}
			period={period}
			paymentDate={paymentDate}
		/>,
	);
});

paymentBills.post("/bills/:id/link", async (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const form = await c.req.parseBody();
	const period = String(form.period ?? "");
	const opened = String(form.opened_period ?? period);
	const bill = await loadBill(c.env.DB, id);

	if (!bill) return c.notFound();
	const today = await householdToday(c.env.DB);

	const refusedWith = (words: string) =>
		billPage(c, id, opened, words, undefined, today);

	// A payment that is not a row, or none, is none chosen.
	const picked = readAtEdge(
		RowId,
		isText(form.transaction_id) ? form.transaction_id : undefined,
	);

	const chosen = picked.ok ? picked.value : null;

	const periods = await billPeriods(c.env.DB, bill, today);
	const manualWindow = manualLinkWindowDays(bill.frequency);

	// The month's due date, and so the three facts read against it, exist only for one of the bill's months: for any
	// other request the rule refuses on the first term, before it asks for them.
	const month =
		chosen !== null && periods.includes(period)
			? {
					due: occurrenceDate(bill, period),
					label: periodLabel(bill, period, today),
				}
			: null;

	const checked = month
		? await checkManualLinkFacts(
				c.env.DB,
				id,
				period,
				chosen as number,
				month.due,
				manualWindow,
			)
		: null;

	const asked = decided(
		linkPayment.decide(
			{ transactionId: chosen, period },
			{
				periods,
				monthUnpaid: checked ? checked.monthUnpaid : null,
				paysAPlan: checked ? checked.paysAPlan : null,
				withinWindow: checked ? checked.withinWindow : null,
			},
		),
	);

	if (asked.kind !== "write" || month === null) {
		const refusal = asked.kind === "refuse" ? asked.refusal : null;

		// The month's and the window's sentences name the month, so the page composes them.
		if (month && refusal?._tag === "MonthAlreadyPaid")
			return refusedWith(`${month.label}'s bill is already paid.`);

		if (month && refusal?._tag === "NotWithinTheWindow")
			return refusedWith(
				`That payment isn't within ${manualWindow} days of ${month.label}'s bill.`,
			);

		return refusedWith(refusal?.say ?? "Choose a payment and month.");
	}

	const { due, label } = month;
	const link = asked.save;

	const linked = await linkBillPaymentInDb(
		c.env.DB,
		id,
		link.period,
		link.transactionId,
		due,
		manualWindow,
	);

	if (!linked.ok) {
		if (linked.reason === "planned")
			return refusedWith(new PaysAPlannedExpense().say);

		return refusedWith(
			linked.reason === "paid"
				? `${label}'s bill is already paid.`
				: "That payment is already linked.",
		);
	}

	return feedbackRedirect(c, id, "Payment linked", today);
});

paymentBills.post("/bills/:id/occurrences/:period/unlink", async (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const period = c.req.param("period");
	// A month can hold several payments (decision 101), so the one a Not this one names is unlinked, and only it. One
	// that names none (a page from before this change) unlinks the month's only payment, and is refused when there are more.
	// A payment named that is not a row names none, so it is refused too: it never reads as "none named".
	const form = await c.req.parseBody();

	const named =
		form.transaction_id === undefined ? null : paymentIdOf(form.transaction_id);

	const paid = await linkedBillPaymentTransactionIds(c.env.DB, id, period);

	const asked = decided(unlinkPayment.decide({ named }, { linked: paid }));

	if (asked.kind !== "write") return c.notFound();
	const linkedTransactionId = asked.save.transactionId;
	// The token is random and saved on this Not this one, so its Undo works once (#340). It keeps the payment's id,
	// so a Not this one that later moves to another payment is refused, as before.
	const undoToken = `${linkedTransactionId}.${crypto.randomUUID()}`;
	await unlinkBillPaymentInDb(
		c.env.DB,
		id,
		period,
		linkedTransactionId,
		undoToken,
	);
	const ms = await unlinkUndoMs(c.env.DB, undoToken, UNDO_MS);

	return feedbackRedirect(
		c,
		id,
		"Payment unlinked",
		undefined,
		undoWords("Payment unlinked."),
		{
			undo: undoToken,
			undoExpiresInMs: ms,
			undoAction: `/bills/${id}/undo-unlink`,
		},
	);
});

/**
 * Undo for a Not this one (#340): relinks the payment to its month and lifts the dismissal. The token works once and
 * only within ten seconds of the dismissal, by the database's clock.
 */
paymentBills.post("/bills/:id/undo-unlink", async (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const form = await c.req.parseBody();
	// The token as posted, echoed as it was; a file part is no token, so it is the empty text.
	const token = isText(form.token) ? form.token : "";
	// The token's payment and the whole name, when it has the right shape: a payment id, a dot and the random UUID saved on the Not this one.
	const name = readAtEdge(UndoName, token);

	// The Not this one the token names, if it is still there, and whether its ten seconds are still running.
	const held = name.ok
		? await findDismissedUndoHold(
				c.env.DB,
				id,
				name.value.transactionId,
				token,
				UNDO_MS,
			)
		: null;

	const asked = decided(
		undoUnlink.decide(
			{ token },
			{ held: held ? { ...held, fresh: Boolean(held.fresh) } : null },
		),
	);

	const undone = asked.kind === "write" ? asked.save : null;

	const restored = undone
		? await undoUnlinkPaymentInDb(
				c.env.DB,
				id,
				undone.period,
				undone.transactionId,
				undone.token,
				UNDO_MS,
			)
		: false;

	if (!c.req.header("HX-Request")) return c.redirect(`/bills/${id}`, 303);

	const response = await billPage(
		c,
		id,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
		restored ? held?.transactionId : undefined,
	);

	// The Undo may come from an open Edit sheet, whose /edit address the bar still shows: the bill's own address replaces it.
	response.headers.set("HX-Push-Url", `/bills/${id}`);
	let toast: UndoToast;

	if (restored)
		toast = {
			message: "Payment linked again",
			type: "success",
			undoDone: token,
		};
	else if (asked.kind === "refuse")
		toast = { message: asked.refusal.say, type: "error", undoDone: token };
	else
		toast = {
			message: "Couldn't undo. The payment stays unlinked.",
			type: "error",
			undoDone: token,
		};
	response.headers.set(
		"HX-Trigger",
		hxTrigger({ toast, announce: toast.message }),
	);

	return response;
});

async function answerPrice(c: Context<App>, verb: "accept" | "dismiss") {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const period = c.req.param("period") ?? "";
	const form = await c.req.parseBody();
	const transaction = paymentIdOf(form.transaction_id);
	const bill = await loadBill(c.env.DB, id);

	if (!bill) return c.notFound();
	const today = await householdToday(c.env.DB);
	const offer = await currentOffer(c, bill, today);

	const gone = () =>
		billPage(
			c,
			id,
			undefined,
			"That price change isn't on offer any more.",
			undefined,
			today,
		);

	const asked = { period, transactionId: transaction };
	const facts = { offer: offer ?? null, currentCents: bill.amount_cents };

	if (verb === "accept") {
		// The prices the page showed: the occurrence's amount, the charge (decision 101) and the bill's current amount.
		const accepted = decided(
			acceptPrice.decide(
				{
					...asked,
					seen: {
						billCents: centsOf(form.bill_cents),
						chargeCents: centsOf(form.charge_cents),
						currentCents: centsOf(form.current_cents),
					},
				},
				facts,
			),
		);

		if (
			accepted.kind !== "write" ||
			!offer ||
			!(await acceptPriceOffer(
				c.env.DB,
				id,
				accepted.save.period,
				offer,
				accepted.save.billCents,
				offer.dueMonth,
				accepted.save.currentCents,
				today.slice(0, 7),
			))
		)
			return gone();
	} else {
		const dismissed = decided(dismissPrice.decide(asked, facts));

		if (dismissed.kind !== "write") return gone();

		await dismissPriceOffer(
			c.env.DB,
			id,
			dismissed.save.period,
			dismissed.save.transactionId,
		);

		return feedbackRedirect(
			c,
			id,
			`Left the bill at ${formatCents(bill.amount_cents)}`,
			today,
			`Price change dismissed. The bill stays ${formatCents(bill.amount_cents)}.`,
		);
	}

	// The new price applies from this month on, so an unpaid payment at it in this month or a later one may
	// now match; earlier months keep the price they had (decision 101).
	await matchBillPayments(c.env.DB, today);
	const updated = `Bill updated to ${formatCents(offer.amountCents)}`;

	return feedbackRedirect(
		c,
		id,
		updated,
		today,
		`${updated} and the payment linked`,
	);
}

paymentBills.post("/bills/:id/occurrences/:period/price/accept", (c) =>
	answerPrice(c, "accept"),
);

paymentBills.post("/bills/:id/occurrences/:period/price/dismiss", (c) =>
	answerPrice(c, "dismiss"),
);
