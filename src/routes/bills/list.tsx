import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { addressOf } from "../../address";
import { earlierAmount } from "../../bills/amount";
import { type BillSuggestion, loadBillSuggestions } from "../../bills/find";
import { duplicateBillName } from "../../bills/guards";
import { loadPriceOffers } from "../../bills/price-change";
import { type DbBill, loadBillRows } from "../../bills/rows";
import type { BillStatus } from "../../bills/status";
import { billTotalsForRows } from "../../bills/totals";
import {
	dateOfDayNumber,
	dayNumber,
	householdToday,
	isRealDate,
	monthLabel,
	shortMonthName,
} from "../../dates";
import { amountRowsByBill } from "../../db/bill-amounts";
import {
	activeBillCategories,
	activeBillNames,
	markMerchantNotABill,
} from "../../db/bills";
import { loadPlans } from "../../db/planned-expenses";
import { readAtEdge } from "../../edge";
import { numberOf, RowId, WholeCentsText } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { centsToAmount, formatCents } from "../../money";
import { markNotABill } from "../../rules/bills";
import { decided } from "../../rules/terms";
import { AppliesNote } from "../../views/bills/bill-amount-history";
import {
	BillFindingBand,
	BillFindingRow,
} from "../../views/bills/bill-finding";
import {
	BillMonthlyTotal,
	BillRow,
	BillStatusHeading,
	includesLine,
} from "../../views/bills/bill-row";
import {
	PlanBand,
	PlannedHeading,
	PlannedRow,
} from "../../views/bills/planned-expense";
import { HowFoot } from "../../views/layout/how-link";
import { Icon } from "../../views/layout/icons";
import { Layout } from "../../views/layout/layout";
import { WhyLink } from "../../views/layout/why-link";
import { CategoryIcon } from "../../views/settings/category";
import { BottomSheet, sheetAttrs } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import { Chip } from "../../views/ui/chip";
import { EmptyState } from "../../views/ui/empty-state";
import { MoneyInput } from "../../views/ui/money-input";
import { SelectField } from "../../views/ui/select-field";
import { TextInput } from "../../views/ui/text-input";

export type App = { Bindings: Env };

export type Category = {
	id: number;
	name: string;
	icon: string;
	color: string;
};

/** An amount over $100,000.00 that the form asks about with a "Yes, $X is right" chip (P45 A). */
export type BigAmount = { cents: number; confirmed: boolean };

/** The frequency names a bill can take. */
const FREQUENCY_NAMES: readonly string[] = [
	"monthly",
	"yearly",
	"weekly",
	"biweekly",
	"quarterly",
];

export const isFrequency = (name: string): name is Values["frequency"] =>
	FREQUENCY_NAMES.includes(name);

export type Values = {
	name: string;
	amount: string;
	due_day: string;
	frequency: "monthly" | "yearly" | "weekly" | "biweekly" | "quarterly";
	anchor_month: string;
	anchor_date: string;
	category_id: string;
	merchant_raw_name: string;
};

export const listBills = new Hono<App>();

export const shortDate = (date: string) =>
	new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(new Date(`${date}T00:00:00Z`));

/** The first date after `today` in the every-two-weeks series from `anchor` (anchor + 14k). */
export function nextTwoWeeksAfter(anchor: string, today: string): string {
	const steps = Math.floor((dayNumber(today) - dayNumber(anchor)) / 14) + 1;

	return dateOfDayNumber(dayNumber(anchor) + 14 * steps);
}

/** A bill's id from the address, read at the edge (RowId): a refused id is no bill, so the route answers 404 before any read or write. */
export function billIdOf(c: Context<App>): number | undefined {
	const read = readAtEdge(RowId, c.req.param("id"));

	return read.ok ? read.value : undefined;
}

/** Whether a form field is text, not a file part (a file is never read as a number, a name or a token). */
export const isText = (
	posted: string | File | (string | File)[] | undefined,
): posted is string => typeof posted === "string";

/** A payment's id from a form field, read at the edge: a refused one is 0, which no payment has. */
export function paymentIdOf(
	posted: string | File | (string | File)[] | undefined,
): number {
	const read = readAtEdge(RowId, isText(posted) ? posted : undefined);

	return read.ok ? read.value : 0;
}

/** A price in whole cents from a form field, read at the edge: a refused one is NaN, which the rule never accepts. */
export function centsOf(
	posted: string | File | (string | File)[] | undefined,
): number {
	const read = readAtEdge(WholeCentsText, isText(posted) ? posted : undefined);

	return read.ok ? read.value : Number.NaN;
}

export const alreadyCalled = (name: string) =>
	`You already have a bill called ${name}.`;

export function valuesOf(b?: DbBill): Values {
	return {
		name: b?.name ?? "",
		amount: b ? centsToAmount(b.amount_cents) : "",
		due_day: String(b?.due_day ?? ""),
		frequency: b?.frequency ?? "monthly",
		anchor_month: String(b?.anchor_month ?? 1),
		anchor_date: b?.anchor_date ?? "",
		category_id: String(b?.category_id ?? ""),
		merchant_raw_name: b?.merchant_raw_name ?? "",
	};
}

/** The sheet again, with the Name error for a name another active bill has (`values.name` is the name). */
export async function nameTaken(
	c: Context<App>,
	sheet: {
		bill?: DbBill;
		values: Values;
		bigAmount?: BigAmount;
		finding?: string;
	},
) {
	const name = sheet.values.name;
	const taken = duplicateBillName(
		await activeBillNames(c.env.DB),
		name,
		sheet.bill?.id,
	);

	// Whoever held the name may have let go of it already; the person is still told it was taken.
	return page(c, { ...sheet, errors: { name: alreadyCalled(taken ?? name) } });
}

/**
 * The price earlier months keep, when the bill has an earlier price (decision 101): what the edit sheet
 * names under its amount, or undefined so the line is left out. Month is this month, as a change applies from it.
 */
async function earlierPrice(db: D1Database, billId: number, today: string) {
	const history = (await amountRowsByBill(db, billId)).get(billId) ?? [];

	return earlierAmount(history, today.slice(0, 7));
}

function quarterlyMonths(anchorMonth: string) {
	const first = Math.min(12, Math.max(1, numberOf(anchorMonth) || 1)) - 1;

	return [0, 3, 6, 9].map((offset) =>
		new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(
			new Date(Date.UTC(2026, (first + offset) % 12, 1)),
		),
	);
}

function BillSheet({
	bill,
	values = valuesOf(bill),
	errors = {},
	bigAmount,
	categories,
	today,
	keptCents,
	finding,
}: {
	bill?: DbBill;
	values?: Values;
	errors?: Record<string, string>;
	bigAmount?: BigAmount;
	categories: Category[];
	today: string;
	/** The price earlier months keep, when the bill had one (see earlierPrice); the note is left out otherwise. */
	keptCents?: number;
	/** The possible bill a new bill is added from: the form carries it, so a redrawn sheet still closes there. */
	finding?: string;
}) {
	const action = bill ? `/bills/${bill.id}` : "/bills";

	// Closing the sheet, by the backdrop or Cancel, returns focus to what opened it (#87): this bill's Edit bill
	// button, the Possible bills row a new bill was added from, or Add a bill.
	const closeHref = bill
		? `/bills/${bill.id}?focus=edit-bill`
		: finding
			? `/bills/find?focus=${encodeURIComponent(finding)}`
			: "/bills?focus=add-bill";

	// Once a name has been refused, Reactivate also sends the Name field, so renaming the bill is how
	// to get it back (P45 A's duplicate name has no other way out).
	const activeAction = bill
		? `${action}/${bill.active ? "deactivate" : `reactivate${errors.name ? "?rename=1" : ""}`}`
		: "";

	return (
		// A field's error draws the open sheet again.
		<BottomSheet
			labelledBy="bill-sheet-title"
			closeHref={closeHref}
			still={Object.keys(errors).length > 0}
		>
			<h2
				id="bill-sheet-title"
				class="font-serif text-4xl font-semibold tracking-tight"
				tabindex={-1}
				autofocus
			>
				{bill ? bill.name : "Add a bill"}
			</h2>
			<form
				method="post"
				action={action}
				hx-post={action}
				hx-target="body"
				hx-swap="outerHTML"
				class="bill-form flex flex-col gap-3"
			>
				{finding && <input type="hidden" name="finding" value={finding} />}
				<TextInput
					id="bill-name"
					name="name"
					label="Name"
					value={values.name}
					error={errors.name}
					surface="paper"
					required
				/>
				<div>
					<MoneyInput
						id="bill-amount"
						name="amount"
						label="Amount"
						value={values.amount}
						error={errors.amount}
					/>
					{/* Only a bill with an earlier price says what earlier months keep (decision 101). */}
					{keptCents !== undefined && (
						<AppliesNote
							month={monthLabel(today.slice(0, 7), today)}
							keptCents={keptCents}
						/>
					)}
				</div>
				{bigAmount && (
					<div class="flex justify-center">
						{/* Its value is the cents it confirms, so a changed amount isn't covered by it. Ticked
						    already (another field needed fixing): the alert line is gone, so nothing to describe. */}
						<Chip
							type="checkbox"
							name="confirm_amount"
							value={String(bigAmount.cents)}
							checked={bigAmount.confirmed}
							describedBy={
								bigAmount.confirmed ? undefined : "bill-amount-error"
							}
						>
							{`Yes, ${formatCents(bigAmount.cents)} is right`}
						</Chip>
					</div>
				)}
				<div class="flex flex-wrap items-end gap-3">
					<label for="bill-weekday" class="bill-weekday flex flex-col gap-1">
						<span>Day of the week</span>
						<SelectField name="weekly_day" id="bill-weekday" variant="control">
							{[
								"Monday",
								"Tuesday",
								"Wednesday",
								"Thursday",
								"Friday",
								"Saturday",
								"Sunday",
							].map((day, i) => (
								<option
									value={i + 1}
									selected={values.due_day === String(i + 1)}
								>
									{day}
								</option>
							))}
						</SelectField>
						{values.frequency === "weekly" && errors.due_day && (
							<span role="alert" class="text-sm text-over">
								{errors.due_day}
							</span>
						)}
					</label>
					<div class="bill-due-day">
						<TextInput
							id="bill-day"
							name="due_day"
							label="Due day"
							value={values.due_day}
							error={values.frequency === "weekly" ? undefined : errors.due_day}
							surface="paper"
							class="w-24"
							inputmode="numeric"
						/>
					</div>
					<fieldset class="bill-frequency">
						<legend>How often</legend>
						<div class="mt-1 flex flex-wrap gap-2">
							<Chip
								type="radio"
								name="frequency"
								value="monthly"
								checked={values.frequency === "monthly"}
							>
								Monthly
							</Chip>
							<Chip
								type="radio"
								name="frequency"
								value="yearly"
								checked={values.frequency === "yearly"}
							>
								Yearly
							</Chip>
							{(["weekly", "biweekly", "quarterly"] as const).map(
								(frequency) => (
									<Chip
										type="radio"
										name="frequency"
										value={frequency}
										checked={values.frequency === frequency}
									>
										{frequency === "biweekly"
											? "Every two weeks"
											: frequency === "weekly"
												? "Weekly"
												: "Quarterly"}
									</Chip>
								),
							)}
						</div>
						{errors.frequency && (
							<p role="alert" class="mt-1 text-sm text-over">
								{errors.frequency}
							</p>
						)}
					</fieldset>
				</div>
				<label for="bill-anchor-month" class="bill-month flex-col gap-1">
					<span class="bill-year-label">Month (for yearly bills)</span>
					<span class="bill-quarter-label">First month</span>
					<SelectField
						name="anchor_month"
						id="bill-anchor-month"
						variant="control"
					>
						{Array.from({ length: 12 }, (_, i) => (
							<option
								value={i + 1}
								selected={values.anchor_month === String(i + 1)}
							>
								{new Intl.DateTimeFormat("en-US", {
									month: "long",
									timeZone: "UTC",
								}).format(new Date(Date.UTC(2026, i, 1)))}
							</option>
						))}
					</SelectField>
					{errors.anchor_month && (
						<span role="alert" class="text-sm text-over">
							{errors.anchor_month}
						</span>
					)}
					<span class="bill-quarter-hint text-sm text-muted">
						{"Then every 3 months: " +
							quarterlyMonths(values.anchor_month)
								.join(", ")
								.replace(/, ([^,]+)$/, " and $1") +
							"."}
					</span>
				</label>
				<div class="bill-anchor-date">
					<TextInput
						id="bill-anchor-date"
						name="anchor_date"
						label="A date it was paid"
						type="date"
						value={values.anchor_date}
						error={errors.anchor_date}
						hint={
							values.anchor_date && isRealDate(values.anchor_date)
								? `Then every two weeks from that date. Next: ${shortDate(nextTwoWeeksAfter(values.anchor_date, today))}.`
								: "Then every two weeks from that date."
						}
						surface="paper"
					/>
				</div>
				<fieldset>
					<legend>Category</legend>
					<div class="mt-1 flex flex-wrap gap-2">
						{categories.map((cat) => (
							<Chip
								type="radio"
								name="category_id"
								value={String(cat.id)}
								checked={values.category_id === String(cat.id)}
								icon={<CategoryIcon icon={cat.icon} color={cat.color} />}
							>
								{cat.name}
							</Chip>
						))}
					</div>
					{errors.category_id && (
						<p role="alert" class="text-sm text-over">
							{errors.category_id}
						</p>
					)}
				</fieldset>
				<TextInput
					id="bill-merchant"
					name="merchant_raw_name"
					label="Paid to (the bank's text)"
					value={values.merchant_raw_name}
					error={errors.merchant_raw_name}
					surface="paper"
					required
				/>
				<div class="flex items-center justify-between gap-3">
					<div class="flex gap-3">
						<Button href={closeHref} kind="secondary">
							Cancel
						</Button>
						<Button type="submit" busyLabel="Saving…">
							Save
						</Button>
					</div>
					{bill && (
						<Button
							kind="text"
							type="submit"
							formaction={activeAction}
							hx-post={activeAction}
						>
							{bill.active ? "Deactivate" : "Reactivate"}
						</Button>
					)}
				</div>
			</form>
		</BottomSheet>
	);
}

/** Bills' page, with an optional sheet over it: a bill's, or a planned expense's (`plan`, drawn by plans.tsx). */
export async function page(
	c: Context<App>,
	sheet?: {
		bill?: DbBill;
		values?: Values;
		errors?: Record<string, string>;
		bigAmount?: BigAmount;
		plan?: Child;
		/** The possible bill a new bill was added from, whose Possible bills row the sheet closes to (#87). */
		finding?: string;
	},
	given?: string,
) {
	// `given` is the household's date when the handler already read it, so a request reads it once.
	const today = given ?? (await householdToday(c.env.DB));
	// A sheet's close asks for focus on Add a bill, Plan an expense or a planned expense's row (?focus=, #87).
	const focus = c.req.query("focus");
	const focusAddBill = focus === "add-bill";
	const { rows: loaded } = await loadBillRows(c.env.DB, today);
	const suggestions = await loadBillSuggestions(c.env.DB, today);
	// A payment at another price is offered on the row it would pay: an active bill whose shown
	// occurrence is unpaid, due or overdue (P36 B, spec §8.5). Worked out here each time; nothing is stored.
	const offers = await loadPriceOffers(c.env.DB, loaded);

	const rows = loaded.map((b) => {
		const offer = offers.get(b.id);

		return offer
			? {
					...b,
					priceOffer: { amountCents: offer.amountCents, date: offer.date },
				}
			: b;
	});

	const active = rows.filter((b) => b.active);
	const inactive = rows.filter((b) => !b.active);
	const totals = billTotalsForRows(today.slice(0, 7), active);
	const month = today.slice(0, 7);
	// Planned one-time expenses (decision 101): the unpaid ones are Planned, whatever their month; a paid one shows with
	// the bills paid this month. The Band asks about one plan from an earlier month at a time, before the repeat-charge Band.
	const plans = await loadPlans(c.env.DB);
	const unpaidPlans = plans.filter((plan) => plan.transactionId === null);
	const earlierPlans = unpaidPlans.filter((plan) => plan.month < month);

	const plansPaidThisMonth = plans.filter(
		(plan) => plan.paidDate && plan.paidDate.slice(0, 7) === month,
	);

	const plannedThisMonthCents = unpaidPlans
		.filter((plan) => plan.month === month)
		.reduce((sum, plan) => sum + plan.amountCents, 0);

	// Paid this month's total adds the plans paid this month to the bills paid this month (decision 122).
	const plansPaidCents = plansPaidThisMonth.reduce(
		(sum, plan) => sum + plan.amountCents,
		0,
	);

	// The line under a heading names the occurrences its total counts that no row lists, by bill (decision 122).
	const unlistedLine = (status: BillStatus) =>
		includesLine(
			active.flatMap((bill) => {
				const dueDates = totals.unlisted[status]
					.filter((occurrence) => occurrence.billId === bill.id)
					.map((occurrence) => occurrence.dueDate);

				return dueDates.length
					? [{ name: bill.name, frequency: bill.frequency, dueDates }]
					: [];
			}),
		);

	const statusGroup = (status: BillStatus, extraRows: Child[] = []) => {
		const group = active.filter((b) => b.status === status);
		const includes = unlistedLine(status);

		if (!group.length && !extraRows.length && !includes) return null;

		return (
			<section class="mt-4">
				<BillStatusHeading
					status={status}
					totalCents={
						totals.groups[`${status === "paid" ? "paid" : status}Cents`] +
						(status === "paid" ? plansPaidCents : 0)
					}
					includes={includes}
				/>
				{(group.length > 0 || extraRows.length > 0) && (
					<ul class="divide-y divide-rule">
						{group.map((bill) => (
							<BillRow bill={bill} today={today} href={`/bills/${bill.id}`} />
						))}
						{extraRows}
					</ul>
				)}
			</section>
		);
	};

	return c.html(
		<Layout
			title="Bills · Tally"
			active="bills"
			demo={c.env.DEMO === "true"}
			currentPath={addressOf(c)}
		>
			{/* #page is the swap target of a toast's Undo (toast.js), as on Home and the transactions list. */}
			<div id="page" class="max-w-2xl">
				<h1 class="font-serif text-5xl font-semibold tracking-tight">Bills</h1>
				{rows.length > 0 && (
					<p class="mt-2 flex flex-wrap items-center gap-x-2 font-serif text-lg italic">
						{totals.soonCount} {totals.soonCount === 1 ? "bill" : "bills"} to
						pay soon, {formatCents(totals.soonCents)} in all
						<span aria-hidden="true" class="not-italic">
							·
						</span>
						<span class="font-sans not-italic">
							<WhyLink section="bills" topic="bills to pay soon" />
						</span>
					</p>
				)}
				{rows.length > 0 && (
					<BillMonthlyTotal
						monthlyCents={totals.monthlyCents}
						stillToPayCents={totals.stillToPayCents}
						month={today.slice(0, 7)}
					/>
				)}
				{earlierPlans[0] && (
					<PlanBand
						planId={earlierPlans[0].id}
						name={earlierPlans[0].name}
						moveLabel={shortMonthName(month)}
						waiting={earlierPlans.length}
					/>
				)}
				<div class="mt-3 flex flex-wrap gap-3">
					<Button
						id="add-bill"
						kind="secondary"
						href="/bills/new"
						autofocus={focusAddBill}
						{...sheetAttrs("/bills/new")}
					>
						Add a bill
					</Button>
					<Button
						id="plan-expense"
						kind="secondary"
						href="/plans/new"
						autofocus={focus === "plan-expense"}
						{...sheetAttrs("/plans/new")}
					>
						Plan an expense
					</Button>
				</div>
				{/* One Band at a time: a plan waiting for its answer comes before the repeat-charge Band. */}
				<BillFindingBand count={earlierPlans.length ? 0 : suggestions.length} />
				{rows.length === 0 && (
					<EmptyState
						kind="add"
						sentence="No bills yet."
						hint="Add a bill to see what needs paying."
					/>
				)}
				{statusGroup("overdue")}
				{statusGroup("due")}
				{statusGroup("upcoming")}
				{unpaidPlans.length > 0 && (
					<section class="mt-4">
						<PlannedHeading totalCents={plannedThisMonthCents} />
						<ul class="divide-y divide-rule">
							{unpaidPlans.map((plan) => (
								<PlannedRow
									plan={plan}
									month={month}
									today={today}
									href={`/plans/${plan.id}/edit`}
									autofocus={focus === `plan-${plan.id}`}
								/>
							))}
						</ul>
					</section>
				)}
				{statusGroup(
					"paid",
					plansPaidThisMonth.map((plan) => (
						<PlannedRow
							plan={plan}
							month={month}
							today={today}
							href={`/plans/${plan.id}/edit`}
							autofocus={focus === `plan-${plan.id}`}
						/>
					)),
				)}
				{inactive.length > 0 && (
					<details class="group mt-2 border-t border-rule">
						<summary class="flex min-h-11 cursor-pointer list-none items-center gap-2 text-accent [&::-webkit-details-marker]:hidden">
							<span class="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none">
								<Icon name="chevron-right" class="size-5" />
							</span>
							Inactive ({inactive.length})
						</summary>
						<ul class="divide-y divide-rule">
							{inactive.map((bill) => (
								<BillRow bill={bill} today={today} href={`/bills/${bill.id}`} />
							))}
						</ul>
					</details>
				)}
				<HowFoot section="bills" />
			</div>
			<div id="sheet">
				{sheet?.plan ??
					(sheet && (
						<BillSheet
							{...sheet}
							categories={await activeBillCategories(c.env.DB)}
							today={today}
							keptCents={
								sheet.bill
									? await earlierPrice(c.env.DB, sheet.bill.id, today)
									: undefined
							}
						/>
					))}
			</div>
		</Layout>,
	);
}

listBills.get("/bills", (c) => page(c));

listBills.get("/bills/find", async (c) => {
	const suggestions = await loadBillSuggestions(
		c.env.DB,
		await householdToday(c.env.DB),
	);

	// The Add sheet closes back to its finding (?focus=, #87), unless that finding has gone.
	const focus = c.req.query("focus");

	const focusRawName = suggestions.some((s) => s.rawName === focus)
		? focus
		: undefined;

	return c.html(
		<Layout
			title="Possible bills · Tally"
			active="bills"
			demo={c.env.DEMO === "true"}
			currentPath={addressOf(c)}
		>
			<div class="max-w-2xl">
				<a href="/bills" class="inline-flex min-h-11 items-center">
					Bills
				</a>
				<h1 class="font-serif text-5xl font-semibold tracking-tight">
					Possible bills
				</h1>
				<p class="mt-2 text-muted">
					About the same amount, about a month apart. Nothing becomes a bill
					until you add it.
				</p>
				{billFindingList(suggestions, focusRawName)}
				<HowFoot section="bills" />
			</div>
		</Layout>,
	);
});

function billFindingList(suggestions: BillSuggestion[], focusRawName?: string) {
	return suggestions.length ? (
		<ul
			id="bill-finding-list"
			class="mt-4 divide-y divide-rule border-y border-rule"
		>
			{suggestions.map((suggestion) => (
				<BillFindingRow
					suggestion={suggestion}
					focusAdd={suggestion.rawName === focusRawName}
				/>
			))}
		</ul>
	) : (
		<div id="bill-finding-list">
			<h2 tabindex={-1} autofocus={focusRawName != null} class="sr-only">
				Possible bills review complete
			</h2>
			<EmptyState
				kind="done"
				sentence="No possible bills to review."
				hint="New repeat charges will appear here."
			/>
		</div>
	);
}

listBills.post("/bills/find/:merchant/dismiss", async (c) => {
	// Hono has already decoded the name once.
	const merchant = c.req.param("merchant");
	const today = await householdToday(c.env.DB);
	const before = await loadBillSuggestions(c.env.DB, today);
	const dismissedIndex = before.findIndex((row) => row.rawName === merchant);

	const asked = decided(
		markNotABill.decide({ merchant }, { listed: dismissedIndex >= 0 }),
	);

	if (asked.kind !== "write") return c.notFound();

	if (!(await markMerchantNotABill(c.env.DB, asked.save.merchant)))
		return c.notFound();

	const headers = {
		"HX-Trigger": hxTrigger({
			toast: { message: "Marked as not a bill", type: "success" },
			announce: "Suggestion removed",
		}),
	};

	if (c.req.header("HX-Request")) {
		const remaining = await loadBillSuggestions(c.env.DB, today);
		const focus = remaining[dismissedIndex] ?? remaining[0];

		return c.html(
			billFindingList(remaining, focus?.rawName ?? ""),
			200,
			headers,
		);
	}

	return c.redirect("/bills/find", 303);
});
