import { and, eq, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { actor } from "../actor";
import { addressOf } from "../address";
import { appleCardNotice } from "../apple-card/stale";
import { billTotalsForRows } from "../bills/totals";
import { statusSentence } from "../budget";
import {
	MAX_BUDGET_CENTS,
	NudgeDirection,
	parseBudgetAmount,
} from "../budgets/amount";
import {
	daysInMonth,
	householdTimeZone,
	householdToday,
	isRealMonth,
	monthLabel,
	monthName,
} from "../dates";
import { appleCardUpload, bankSyncs } from "../db/accounts";
import {
	budgetFacts,
	budgetFactsOf,
	decideBudget,
	decideSavingsGoal,
} from "../db/budget-saves";
import {
	type BudgetCategory,
	budgetCategory,
	lastMonthSpentCents,
	threeMonthAverageSpentCents,
} from "../db/budgets";
import { COUNTED_JOINS, countedMonthSql } from "../db/counted-month";
import { runWith } from "../db/database";
import { homeForecastDays } from "../db/home-forecast";
import { firstCountedMonth, monthResults } from "../db/month";
import { householdMembers } from "../db/schema";
import { NEEDS_CATEGORY, olderNeedsCategoryCount } from "../db/transactions";
import { readAtEdge } from "../edge";
import { numberOfPosted } from "../edge-kinds";
import { HOME_SEEN_EVERY_MS } from "../first-tally/home-seen";
import { readSetup, type SetupView } from "../first-tally/setup";
import { FORECAST_START_DAY, forecastMonth } from "../home-forecast";
import { hxTrigger } from "../htmx";
import { centsToAmount, formatCents } from "../money";
import { readMonthSummary } from "../month-summary";
import { checkIn } from "../rules/accounts";
import {
	type BudgetFacts,
	nudgeBudget,
	saveBudget,
	saveSavingsGoal,
} from "../rules/budgets";
import { decided } from "../rules/terms";
import { CategoryId } from "../settings/category-form";
import {
	asOfDate,
	type FlaggedBank,
	flaggedBanks,
	homeBankNotice,
} from "../stale-bank";
import { AdjustLink } from "../views/adjust-link";
import { BillRow } from "../views/bill-row";
import { BottomSheet } from "../views/bottom-sheet";
import { BudgetSheet } from "../views/budget-sheet";
import { EmptyState } from "../views/empty-state";
import { HomeForecast } from "../views/home-forecast";
import { HomeSeenCheckIn, type ShownStep } from "../views/home-seen";
import { HomeTop } from "../views/home-top";
import { HowFoot } from "../views/how-link";
import { Layout } from "../views/layout";
import { MonthEnd, PastNotBudgeted } from "../views/month-end";
import { MonthNavigation, stripMonths } from "../views/month-navigation";
import { NotBudgetedRow } from "../views/not-budgeted-row";
import { ProgressRow } from "../views/progress-row";
import { SavingsGoalRow } from "../views/savings-goal-row";
import { SavingsGoalSheet } from "../views/savings-goal-sheet";
import { readingStatus, readingStep } from "../views/setup-reading";
import { YourBanks } from "../views/your-banks";
import { ReadingSwaps, readHomeSetup, redrawSetup } from "./setup";

type App = { Bindings: Env };

export const home = new Hono<App>();

/** "$650" or "$650.25": a budget as a sentence says it. */
const amount = (cents: number) =>
	formatCents(cents, { wholeDollars: cents % 100 === 0 });

/** The Band's amount: whole dollars like the budget rows, but cents under $1, so it never reads "$0" for 30¢. */
const bandAmount = (cents: number) =>
	formatCents(cents, { wholeDollars: cents >= 100 || cents === 0 });

// Opening a budget swaps in only the sheet, so Home keeps its place.
const openAttrs = (href: string) => ({
	"hx-get": href,
	"hx-target": "#sheet",
	"hx-select": "#sheet",
	"hx-swap": "outerHTML",
	"hx-push-url": "true",
});

// Where the savings goal sheet's close goes: Home, with focus on the Savings row. Its htmx close and its plain
// link (Cancel and the backdrop without JavaScript) both use it.
const SAVINGS_GOAL_CLOSE_HREF = "/?focus=savings-goal";

const closeSavingsGoalAttrs = {
	"hx-get": SAVINGS_GOAL_CLOSE_HREF,
	"hx-target": "#page",
	"hx-select": "#page",
	"hx-swap": "outerHTML",
	"hx-push-url": "/",
};

// Adjust mode (#94): Adjust, Done and each − or + swap Home in place. They share one queue on the
// body, so rapid taps apply one after another and Done waits for a tap still saving; focus stays on
// the tapped button by its id. htmx picks a request's target when it's tapped, so they all swap into
// #home, which is never replaced: a queued request would find the #page it picked already gone.
const inPlace = {
	"hx-target": "#home",
	"hx-select": "#page",
	"hx-swap": "innerHTML",
	"hx-sync": "body:queue all",
};

const adjustAttrs = (href: string) => ({
	id: "adjust-link",
	"hx-get": href,
	"hx-push-url": "true",
	...inPlace,
});

const nudgeAttrs = inPlace;

type HomeOptions = {
	/** A finished month selected from Home's month strip. */
	viewMonth?: string;
	/** First month with a counted transaction, already read by the root route. */
	firstMonth?: string;
	/** The budget sheet over Home, drawn with this month's numbers. */
	sheet?: (
		spentCents: (id: number) => number,
		savingsGoalCents: number | null,
		transactionCount: (id: number) => number,
	) => Child;
	/** Move focus to this category's row: after a save, or when the sheet closes. */
	focusId?: number;
	focusSavingsGoal?: boolean;
	/**
	 * A save's own reply (P119 A, #71): the budget or the savings goal it saved gets the pencil tick, and every bar is
	 * drawn still, so only the toast and the tick move. Cancel, Adjust's taps and a refused amount pass nothing.
	 */
	saved?: { categoryId?: number; savingsGoal?: boolean };
	/** Adjust mode: − and + on every budgeted row (#94). */
	adjusting?: boolean;
	/** After a tap reaches a limit, focus goes to the row's other button. */
	nudgeFocus?: { id: number; direction: "up" | "down" };
	/**
	 * The flagged banks the root route read for its setup redirect (decision 148), handed on so renderHome doesn't read them
	 * twice.
	 */
	setupRead?: { flagged: FlaggedBank[] };
	status?: 200 | 404 | 422;
};

// Home: what's safe to spend this month, and how each category is doing (spec §8, feature 1).
// Every htmx swap selects a part of this same page.
// `today` is the household's date, read once by the handler, so the whole request uses one month.
async function renderHome(
	c: Context<App>,
	today: string,
	{
		viewMonth,
		firstMonth: firstMonthOption,
		sheet,
		focusId,
		focusSavingsGoal,
		saved,
		adjusting,
		nudgeFocus,
		setupRead,
		status = 200,
	}: HomeOptions = {},
) {
	const currentMonth = today.slice(0, 7);
	const month = viewMonth ?? currentMonth;
	const current = month === currentMonth;

	// The month's numbers and Safe to spend, as readMonthSummary reads them (the setup finish reads it too).
	const { data, billData, activeBills, billTotals, summary } =
		await readMonthSummary(c.env.DB, today, month);

	// The list is the bills due soon, judged by the same totals Bills uses. Safe to spend sets aside only this month's
	// of them (decision 123), which billTotals.setAsideCents gives.
	const dueBills = current
		? activeBills.filter(
				(bill) => billTotalsForRows(month, [bill]).soonCount > 0,
			)
		: [];

	const looks = new Map(data.categories.map((cat) => [cat.id, cat]));

	const storedFirstMonth =
		firstMonthOption ?? (await firstCountedMonth(c.env.DB));

	const firstMonth =
		storedFirstMonth && storedFirstMonth < currentMonth
			? storedFirstMonth
			: currentMonth;

	const budgeted = new Set(summary.categories.map((cat) => cat.id));

	const notBudgeted = data.categories.filter((cat) => {
		if (budgeted.has(cat.id)) return false;

		const hasSpending = data.transactions.some(
			(t) => t.categoryId === cat.id && !t.income,
		);

		return current ? !cat.archived || hasSpending : hasSpending;
	});

	// Focus goes to the row asked for; if it isn't a link any more (archived on another screen while
	// its sheet was open), to the Budget heading, so focus is never lost.
	const linked = new Set(
		data.categories.filter((cat) => !cat.archived).map((cat) => cat.id),
	);

	const focusHeading = focusId !== undefined && !linked.has(focusId);
	// Adjust is offered when there's a budget it can change: a budgeted category that isn't archived.
	const canAdjust = summary.categories.some((cat) => linked.has(cat.id));
	const { spentCents } = summary.uncategorized;

	const needsCount = current
		? await c.env.DB.prepare(
				`SELECT COUNT(*) AS n FROM transactions t ${COUNTED_JOINS} WHERE ${countedMonthSql()} = ? AND ${NEEDS_CATEGORY}`,
			)
				.bind(month)
				.first<{ n: number }>()
		: null;

	const currentNeeds = needsCount?.n ?? 0;

	const olderNeeds = current
		? await olderNeedsCategoryCount(c.env.DB, `${month}-01`)
		: 0;

	const hasSavingsGoal = (data.savingsGoalCents ?? 0) > 0;

	const needs = (
		<>
			{currentNeeds}
			<span class="sr-only">
				{" "}
				{currentNeeds === 1 ? "transaction" : "transactions"}
			</span>{" "}
			{currentNeeds === 1 ? "needs" : "need"} a category
		</>
	);

	const demo = c.env.DEMO === "true";

	// The connected banks Home flags: one that stopped syncing, so Safe to spend may be too high (spec §8.5), or one that
	// needs signing in. Read once, and that one list is both the bank line and the setup's input (readSetupForHome), so the
	// two always agree. The demo has no real banks, so it never asks.
	const flagged =
		setupRead?.flagged ??
		(demo || !current
			? []
			: flaggedBanks(
					await bankSyncs(c.env.DB),
					today,
					await householdTimeZone(c.env.DB),
				));

	const bankNotice = homeBankNotice(flagged, today);

	// Apple Card's line (decision 138): the current month only, never in the demo. It is not a flagged bank, so it never
	// feeds `flagged` or setup, and its day joins the as-of tag below.
	const appleNotice =
		current && !demo
			? appleCardNotice(await appleCardUpload(c.env.DB), today)
			: null;

	const day = Number(today.slice(8, 10));

	const forecastDays = current
		? await homeForecastDays(c.env.DB, month, today)
		: [];

	const forecastSpentCents = forecastDays.reduce(
		(sum, row) => sum + row.spentCents,
		0,
	);

	const billPaymentsCents = forecastDays.reduce(
		(sum, row) => sum + row.billPaymentsCents,
		0,
	);

	const refundsCents = forecastDays.reduce(
		(sum, row) => sum + row.refundsCents,
		0,
	);

	const everydayCents = forecastDays.reduce(
		(sum, row) => sum + row.everydayCents,
		0,
	);

	const forecast = forecastMonth({
		day,
		daysInMonth: daysInMonth(month),
		totalBudgetCents: summary.totalBudgetCents,
		spentCents: forecastSpentCents,
		everydayCents,
		billPaymentsCents,
		refundsCents,
		billsStillDueCents: billTotals?.stillToPayCents ?? 0,
	});

	// Bills Bills lists as overdue, said on the status line (decision 167); a finished month says nothing of bills.
	const overdueBills = current ? (billTotals?.overdueCount ?? 0) : 0;
	// Any budget this month, the same test statusSentence uses. With none, Home is never over budget (#519).
	const hasBudgets = summary.categories.length > 0;

	// With no budget the forecast would measure spending against $0 and draw it over budget, so it waits for one.
	const showForecast =
		current && hasBudgets && day >= FORECAST_START_DAY && forecast.visible;

	const dailySpending = Array.from(
		{ length: day },
		(_, index) =>
			forecastDays.find((item) => item.day === index + 1)?.spentCents ?? 0,
	);

	const dailyAmount =
		current && day < FORECAST_START_DAY && summary.safeToSpendCents > 0
			? `About ${formatCents(Math.floor(summary.safeToSpendCents / (daysInMonth(month) - day + 1)))} a day for ${daysInMonth(month) - day + 1} days left.`
			: undefined;

	// Counted spending by category, income left out, as Home counts it (spec §6).
	const spent = (id: number) =>
		data.transactions
			.filter((t) => t.categoryId === id && !t.income)
			.reduce((sum, t) => sum + t.amountCents, 0);

	const transactionCount = (id: number) =>
		data.transactions.filter((t) => t.categoryId === id && !t.income).length;

	const pastNotBudgeted = notBudgeted.map((cat) => ({
		...cat,
		spentCents: spent(cat.id),
	}));

	// Every month the strip links to gets its result in one query (MonthEnd's number, read the same way).
	const results = await monthResults(
		c.env.DB,
		stripMonths(month, firstMonth, currentMonth),
	);

	return c.html(
		<Layout active="home" demo={demo} currentPath={addressOf(c)}>
			<div id="home">
				<div id="page">
					{/* One width for the top and the Budget list on desktop (#92, H6). */}
					<div class="lg:max-w-2xl">
						{current ? (
							<HomeTop
								month={monthName(month)}
								monthHeading={
									<MonthNavigation
										month={month}
										firstMonth={firstMonth}
										currentMonth={currentMonth}
										results={results}
									/>
								}
								safeToSpendCents={summary.safeToSpendCents}
								hasBudgets={hasBudgets}
								status={statusSentence(summary.categories, overdueBills)}
								overdueBills={overdueBills}
								bankLine={bankNotice?.words}
								appleLine={appleNotice?.words}
								bankDate={asOfDate(
									[bankNotice?.since, appleNotice?.since],
									today,
								)}
								dailyAmount={dailyAmount}
								forecast={
									showForecast && (
										<HomeForecast
											month={month}
											day={day}
											daysInMonth={daysInMonth(month)}
											spentByDay={dailySpending}
											budgetCents={summary.totalBudgetCents}
											endCents={forecast.endCents}
											differenceCents={
												summary.totalBudgetCents - forecast.endCents
											}
										/>
									)
								}
								band={
									currentNeeds > 0 || olderNeeds > 0
										? {
												href: "/transactions/organize",
												text:
													currentNeeds > 0
														? needs
														: `${olderNeeds} ${olderNeeds === 1 ? "transaction" : "transactions"} from earlier months ${olderNeeds === 1 ? "needs" : "need"} a category`,
												older: currentNeeds > 0 ? olderNeeds : undefined,
												// Refunds can outweigh the spending; it says so, as the budget sheet does.
												detail:
													currentNeeds === 0
														? undefined
														: spentCents < 0
															? `${bandAmount(-summary.uncategorized.spentCents)} more refunded than spent`
															: `${bandAmount(summary.uncategorized.spentCents)} of this month's spending`,
											}
										: undefined
								}
							/>
						) : (
							<>
								<MonthNavigation
									month={month}
									firstMonth={firstMonth}
									currentMonth={currentMonth}
									results={results}
								/>
								<MonthEnd
									chartId={month}
									monthName={monthLabel(month, currentMonth)}
									amountCents={
										summary.totalBudgetCents - summary.totalSpentCents
									}
									rows={summary.categories}
									unbudgeted={pastNotBudgeted}
									needsCategoryCents={summary.uncategorized.spentCents}
								/>
								<a
									href="/"
									class="mt-3 inline-flex min-h-11 items-center text-accent"
								>
									Back to {monthName(currentMonth)}
								</a>
							</>
						)}

						<section class="mt-8" aria-labelledby="budget-title">
							<div class="flex items-baseline justify-between gap-4">
								<h2
									id="budget-title"
									class="font-serif text-3xl font-semibold"
									tabindex={focusHeading ? -1 : undefined}
									autofocus={focusHeading}
								>
									Budget
								</h2>
								{current && canAdjust && (
									<AdjustLink
										adjusting={adjusting === true}
										attrs={adjustAttrs(adjusting ? "/" : "/?adjust=1")}
									/>
								)}
							</div>
							{(summary.categories.length > 0 || hasSavingsGoal) && (
								<ul class="mt-2 divide-y divide-rule">
									{hasSavingsGoal && current && (
										<SavingsGoalRow
											amountCents={data.savingsGoalCents}
											href="/savings-goal"
											attrs={openAttrs("/savings-goal")}
											autofocus={focusSavingsGoal}
											saved={saved?.savingsGoal ? "toast" : undefined}
										/>
									)}
									{hasSavingsGoal && !current && (
										<SavingsGoalRow amountCents={data.savingsGoalCents} />
									)}
									{summary.categories.map((cat) => {
										// An archived category shows for a month it has spending in (spec §7), but it
										// can't be budgeted, so its row isn't a link.
										const href =
											current && !looks.get(cat.id)?.archived
												? `/budget/${cat.id}`
												: undefined;

										return (
											<ProgressRow
												name={cat.name}
												icon={looks.get(cat.id)?.icon ?? "list"}
												color={looks.get(cat.id)?.color ?? ""}
												spentCents={cat.spentCents}
												budgetCents={cat.budgetCents}
												href={href}
												attrs={href ? openAttrs(href) : undefined}
												reserveArrow={current && !adjusting}
												autofocus={cat.id === focusId}
												saved={
													saved?.categoryId === cat.id ? "toast" : undefined
												}
												barsStill={saved !== undefined}
												nudge={
													current && adjusting && href
														? {
																href: `${href}/nudge`,
																id: `nudge-${cat.id}`,
																attrs: nudgeAttrs,
																focus:
																	nudgeFocus?.id === cat.id
																		? nudgeFocus.direction
																		: undefined,
															}
														: undefined
												}
											/>
										);
									})}
								</ul>
							)}
							{!current ? (
								<PastNotBudgeted
									chartId={month}
									items={pastNotBudgeted}
									needsCategory={summary.uncategorized}
								/>
							) : notBudgeted.length > 0 || !hasSavingsGoal ? (
								<>
									<h3 class="mt-6 text-sm text-muted">Not budgeted</h3>
									<ul class="divide-y divide-rule">
										{!hasSavingsGoal && (
											<SavingsGoalRow
												amountCents={data.savingsGoalCents}
												href="/savings-goal"
												attrs={openAttrs("/savings-goal")}
												autofocus={focusSavingsGoal}
											/>
										)}
										{notBudgeted.map((cat) => (
											<NotBudgetedRow
												name={cat.name}
												icon={cat.icon}
												color={cat.color}
												spentCents={spent(cat.id)}
												href={cat.archived ? undefined : `/budget/${cat.id}`}
												attrs={
													cat.archived
														? undefined
														: openAttrs(`/budget/${cat.id}`)
												}
												autofocus={cat.id === focusId}
											/>
										))}
									</ul>
								</>
							) : null}
							{current &&
								summary.categories.length === 0 &&
								notBudgeted.length === 0 &&
								!hasSavingsGoal && (
									<EmptyState
										kind="done"
										sentence="No categories to budget yet."
										hint="Add a category in Settings to get started."
										action={{ href: "/settings", label: "Open Settings" }}
									/>
								)}
						</section>
						{current && dueBills.length > 0 && (
							<section class="mt-8" aria-labelledby="home-bills-title">
								<div class="flex items-baseline justify-between">
									<h2
										id="home-bills-title"
										class="font-serif text-3xl font-semibold"
									>
										Bills due soon
									</h2>
									<a href="/bills" class="min-h-11 py-2 text-accent">
										All bills
									</a>
								</div>
								<ul class="divide-y divide-rule">
									{dueBills.slice(0, 3).map((bill) => (
										<BillRow
											bill={bill}
											today={billData?.today ?? today}
											href={`/bills/${bill.id}`}
										/>
									))}
								</ul>
							</section>
						)}
						<HowFoot section="budget" />
					</div>
					<div id="sheet">
						{sheet?.(spent, data.savingsGoalCents, transactionCount)}
					</div>
				</div>
			</div>
		</Layout>,
		status,
	);
}

// Closing a budget sheet goes back to Home with focus on that category's row: its plain link (Cancel and the
// backdrop without JavaScript) and its htmx swap, which announces the change.
const budgetCloseHref = (categoryId: number) => `/?focus=${categoryId}`;

const closeBudgetAttrs = (categoryId: number) => ({
	"hx-get": budgetCloseHref(categoryId),
	"hx-target": "#page",
	"hx-select": "#page",
	"hx-swap": "outerHTML",
	"hx-push-url": "/",
});

/**
 * The active category a budget route is about, or null, with the household's date and current
 * month. This is the one place a budget request reads the date; it passes it on to renderHome.
 */
async function activeCategory(c: Context<App>) {
	const id = readAtEdge(CategoryId, c.req.param("id"));

	if (!id.ok) return null;
	const today = await householdToday(c.env.DB);
	const month = today.slice(0, 7);
	const category = await budgetCategory(c.env.DB, id.value, month);

	return category && !category.archived ? { category, today, month } : null;
}

/**
 * The facts a budget rule decides from: first what the page already read with the category, then a fresh read each time
 * the save finds they changed (decideBudget asks again).
 */
function budgetFactsFrom(
	db: D1Database,
	category: BudgetCategory,
	month: string,
) {
	let read: BudgetFacts | null = budgetFactsOf(category);

	return async () => {
		const facts = read ?? (await budgetFacts(db, category.id, month));
		read = null;

		return facts;
	};
}

// ?focus=<id> puts focus on that row when the sheet closes.
// ?adjust=1 is Adjust mode (#94).
home.get("/", async (c) => {
	const today = await householdToday(c.env.DB);
	const currentMonth = today.slice(0, 7);
	const storedFirstMonth = await firstCountedMonth(c.env.DB);

	const firstMonth =
		storedFirstMonth && storedFirstMonth < currentMonth
			? storedFirstMonth
			: currentMonth;

	const requested = c.req.query("month");

	const viewMonth =
		requested &&
		isRealMonth(requested) &&
		requested >= firstMonth &&
		requested <= currentMonth
			? requested
			: currentMonth;

	// Setup (P142 A, decision 148): until setup is done (the budgets stroke is drawn), this month's Home is setup's: before a
	// bank, while the import is read, and once the questions are open, the family goes to /setup (a htmx request is sent with
	// HX-Redirect). Once it is done, Home is plain Home.
	// The read is handed to renderHome, so it isn't made twice. An earlier month is not sent.
	const demo = c.env.DEMO === "true";
	let setupRead: Awaited<ReturnType<typeof readSetupForHome>> | undefined;

	if (!demo && viewMonth === currentMonth) {
		setupRead = await readSetupForHome(c.env.DB, today);

		if (setupDue(setupRead.setup)) {
			if (c.req.header("HX-Request")) {
				c.header("HX-Redirect", "/setup");

				return c.body(null, 204);
			}

			return c.redirect("/setup", 303);
		}
	}

	const focus = numberOfPosted(c.req.query("focus"));

	if (c.req.query("focus") === "savings-goal" && c.req.header("HX-Request")) {
		const message = "Savings goal editing cancelled.";
		c.header(
			"HX-Trigger",
			hxTrigger({ toast: { message, type: "info" }, announce: message }),
		);
	}

	return renderHome(c, today, {
		viewMonth,
		firstMonth,
		focusSavingsGoal: c.req.query("focus") === "savings-goal",
		focusId: Number.isInteger(focus) && focus > 0 ? focus : undefined,
		adjusting: viewMonth === currentMonth && c.req.query("adjust") === "1",
		setupRead,
	});
});

/** The flagged banks Home's bank line and setup both read (flaggedBanks over the banks' syncs), with the setup they make. */
async function readSetupForHome(db: D1Database, today: string) {
	const flagged = flaggedBanks(
		await bankSyncs(db),
		today,
		await householdTimeZone(db),
	);

	return { flagged, setup: await readSetup(db, { today, flagged }) };
}

/** Setup is due (decision 148): before a bank, while the import is read, or once the questions are open; a set-up household (null) is Home. */
function setupDue(setup: SetupView | null): boolean {
	return (
		setup !== null &&
		(setup.phase === "before" ||
			setup.phase === "reading" ||
			setup.phase === "ready")
	);
}

/**
 * Decision 148: until setup is done, Home's routes are setup's, so they send the family there before doing
 * anything, a save included. Null when Home answers; otherwise the redirect to /setup (an htmx request gets HX-Redirect).
 */
async function setupFirst(c: Context<App>): Promise<Response | null> {
	if (c.env.DEMO === "true") return null;

	const { setup } = await readSetupForHome(
		c.env.DB,
		await householdToday(c.env.DB),
	);

	if (!setupDue(setup)) return null;

	if (c.req.header("HX-Request")) {
		c.header("HX-Redirect", "/setup");

		return c.body(null, 204);
	}

	return c.redirect("/setup", 303);
}

/** The steps the presence check-in may name (decisions 146 and 150). Any other value is no step at all. */
const SHOWN_STEPS: readonly ShownStep[] = ["reading", "sorting", "slow", "run"];

/**
 * The presence check-in (decision 146): a person whose setup's reading screen or questions page is open says they are still there,
 * on load, every 30 seconds, and again when the tab comes back (HomeSeenCheckIn). A tab that isn't on screen cancels it (home-seen.js,
 * decision 149), except that an open Plaid Link gets a quiet ping instead. Only the signed-in member's own row is written, and
 * only once its last check-in is 30 seconds old, so the page's repeats write once in each window. The demo writes nothing and
 * answers 204. The check-in sends the reading step its page shows (readingStep). While that step is still the step now, the
 * answer is 204 with no body. Once it has moved on, the page is answered as the Your banks poll answers (ReadingSwaps, the list
 * and the check-in out of band, and the new status announced once), and once the phase left reading, the page is redrawn or moved
 * on in place (redrawSetup). The questions page sends no step, so its answer is always 204.
 */
home.post("/home/seen", async (c) => {
	if (c.env.DEMO === "true") return c.body(null, 204);
	const request = { member: actor(c), now: Date.now() };

	const seen = await drizzle(c.env.DB)
		.select({
			member: sql<number>`${householdMembers.removedAt} IS NULL`,
			last_seen_ms: sql<
				number | null
			>`unixepoch(${householdMembers.homeSeenAt}) * 1000`,
		})
		.from(householdMembers)
		.where(eq(householdMembers.email, request.member))
		.get();

	const asked = decided(
		checkIn.decide(request, {
			member: seen?.member === 1,
			lastSeenMs: seen?.last_seen_ms ?? null,
		}),
	);

	// The save checks again what the rule read: the person is still a member, and no other tab's check-in landed inside
	// the window meanwhile, so one window is written once and an older request never overwrites a newer one.
	if (asked.kind === "write")
		await drizzle(c.env.DB)
			.update(householdMembers)
			.set({
				homeSeenAt: sql`datetime(${asked.save.now} / 1000, 'unixepoch')`,
			})
			.where(
				and(
					eq(householdMembers.email, asked.save.member),
					isNull(householdMembers.removedAt),
					or(
						isNull(householdMembers.homeSeenAt),
						sql`unixepoch(${householdMembers.homeSeenAt}) <= ${asked.save.now} / 1000 - ${HOME_SEEN_EVERY_MS / 1000}`,
					),
				),
			)
			.run();
	const form = await c.req.parseBody();
	const shown = SHOWN_STEPS.find((step) => step === form.step);

	if (shown === undefined) return c.body(null, 204);
	const read = await readHomeSetup(c.env.DB);
	const { today, timeZone, banks, flagged, setup } = read;

	// The phase left reading (or there is no setup): the page moves on, or is redrawn, in place (redrawSetup).
	if (setup?.phase !== "reading") return redrawSetup(c, read);
	// Still reading, at the step the page shows: nothing changes.
	const stepNow = readingStep(setup);

	if (stepNow === shown) return c.body(null, 204);
	// Still reading, and the step moved on: the status, the bar, the next line, the email line and the list change in place (the list names the
	// step it shows, and polls while Tally refreshes, as the poll draws it), the check-in moves to the new step, and the new
	// status is announced once (as the poll announces it).
	const message = readingStatus(setup);
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "info" }, announce: message }),
	);

	return c.html(
		<>
			<ReadingSwaps
				view={setup}
				bankLine={Boolean(homeBankNotice(flagged, today))}
			/>
			<YourBanks
				banks={banks}
				today={today}
				timeZone={timeZone}
				keepPolling={setup.refreshes}
				step={stepNow}
				oob
			/>
			<HomeSeenCheckIn step={stepNow} oob />
		</>,
	);
});

// A category's budget sheet over Home (#66). A real URL: it works without JavaScript and can be linked to.
home.get("/budget/:id{[0-9]+}", async (c) => {
	const toSetup = await setupFirst(c);

	if (toSetup) return toSetup;
	const active = await activeCategory(c);

	if (!active) return c.notFound();
	const { category, today, month } = active;
	const lastMonth = await lastMonthSpentCents(c.env.DB, category.id, month);

	const average = await threeMonthAverageSpentCents(
		c.env.DB,
		category.id,
		month,
	);

	const closeAttrs = closeBudgetAttrs(category.id);

	return renderHome(c, today, {
		sheet: (spent, _savingsGoal, transactionCount) => (
			<BottomSheet
				labelledBy="budget-sheet-title"
				closeHref={budgetCloseHref(category.id)}
				closeAttrs={closeAttrs}
			>
				<BudgetSheet
					category={category}
					value={
						category.budgetCents === null
							? ""
							: centsToAmount(category.budgetCents)
					}
					spentCents={spent(category.id)}
					lastMonthCents={lastMonth}
					averageCents={average}
					transactionCount={transactionCount(category.id)}
					month={month}
					closeHref={budgetCloseHref(category.id)}
					closeAttrs={closeAttrs}
				/>
			</BottomSheet>
		),
	});
});

home.get("/savings-goal", async (c) => {
	const toSetup = await setupFirst(c);

	if (toSetup) return toSetup;
	const today = await householdToday(c.env.DB);

	return renderHome(c, today, {
		sheet: (_spent, amountCents) => (
			<BottomSheet
				labelledBy="savings-goal-sheet-title"
				closeHref={SAVINGS_GOAL_CLOSE_HREF}
				closeAttrs={closeSavingsGoalAttrs}
			>
				<SavingsGoalSheet
					value={
						amountCents !== null && amountCents > 0
							? centsToAmount(amountCents)
							: ""
					}
					month={monthName(today.slice(0, 7))}
					closeHref={SAVINGS_GOAL_CLOSE_HREF}
					closeAttrs={closeSavingsGoalAttrs}
				/>
			</BottomSheet>
		),
	});
});

home.post("/savings-goal", async (c) => {
	const toSetup = await setupFirst(c);

	if (toSetup) return toSetup;
	const today = await householdToday(c.env.DB);
	const month = today.slice(0, 7);
	const typed = String((await c.req.formData()).get("goal") ?? "");
	const parsed = parseBudgetAmount(typed);

	if (!parsed.ok) {
		if (c.req.header("HX-Request")) {
			c.header(
				"HX-Trigger",
				hxTrigger({
					toast: { message: parsed.error, type: "error" },
					announce: parsed.error,
				}),
			);
		}

		return renderHome(c, today, {
			status: 422,
			sheet: () => (
				<BottomSheet
					labelledBy="savings-goal-sheet-title"
					closeHref={SAVINGS_GOAL_CLOSE_HREF}
					closeAttrs={closeSavingsGoalAttrs}
					still
				>
					<SavingsGoalSheet
						value={typed}
						error={parsed.error}
						month={monthName(month)}
						closeHref={SAVINGS_GOAL_CLOSE_HREF}
						closeAttrs={closeSavingsGoalAttrs}
					/>
				</BottomSheet>
			),
		});
	}

	// The rule has no refusal, and a goal already at that amount is saved as far as the family can tell.
	await runWith(
		c.env.DB,
		decideSavingsGoal(saveSavingsGoal, { cents: parsed.cents, month }, month),
	);

	if (!c.req.header("HX-Request")) return c.redirect("/", 303);
	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: { message: "Saved the savings goal", type: "success" },
			announce: `Savings is ${amount(parsed.cents)} a month from ${monthName(month)} on.`,
		}),
	);
	c.header("HX-Push-Url", "/");

	return renderHome(c, today, {
		focusSavingsGoal: true,
		saved: { savingsGoal: true },
	});
});

// Saving a budget, from this month on (spec §7). htmx gets Home back with a toast; plain browsers are redirected.
home.post("/budget/:id{[0-9]+}", async (c) => {
	const toSetup = await setupFirst(c);

	if (toSetup) return toSetup;
	const active = await activeCategory(c);

	if (!active) return c.notFound();
	const { category, today, month } = active;
	const typed = String((await c.req.formData()).get("budget") ?? "");
	const parsed = parseBudgetAmount(typed);

	if (!parsed.ok) {
		const lastMonth = await lastMonthSpentCents(c.env.DB, category.id, month);

		const average = await threeMonthAverageSpentCents(
			c.env.DB,
			category.id,
			month,
		);

		const closeAttrs = closeBudgetAttrs(category.id);

		// A refused amount draws the open sheet again, without its arrival.
		return renderHome(c, today, {
			status: 422,
			sheet: (spent, _savingsGoal, transactionCount) => (
				<BottomSheet
					labelledBy="budget-sheet-title"
					closeHref={budgetCloseHref(category.id)}
					closeAttrs={closeAttrs}
					still
				>
					<BudgetSheet
						category={category}
						value={typed}
						error={parsed.error}
						spentCents={spent(category.id)}
						lastMonthCents={lastMonth}
						averageCents={average}
						transactionCount={transactionCount(category.id)}
						month={month}
						closeHref={budgetCloseHref(category.id)}
						closeAttrs={closeAttrs}
					/>
				</BottomSheet>
			),
		});
	}

	// A category archived while its sheet was open is gone, as it is for a sheet opened afterwards. A budget already at
	// that amount is saved as far as the family can tell, so it answers as a save does.
	const saved = await runWith(
		c.env.DB,
		decideBudget(
			saveBudget,
			{ categoryId: category.id, cents: parsed.cents, month },
			budgetFactsFrom(c.env.DB, category, month),
		).pipe(
			Effect.as(true),
			Effect.catchTag("CategoryNotOnBudget", () => Effect.succeed(false)),
		),
	);

	if (!saved) return c.notFound();

	if (!c.req.header("HX-Request")) return c.redirect("/", 303);
	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: { message: `Saved the ${category.name} budget`, type: "success" },
			announce: `${category.name} is ${amount(parsed.cents)} a month from ${monthName(month)} on.`,
		}),
	);
	c.header("HX-Push-Url", "/");

	return renderHome(c, today, {
		focusId: category.id,
		saved: { categoryId: category.id },
	});
});

// One tap in Adjust mode (#94, decision 48): the budget moves to the next round $10, from this month
// on, as the sheet saves it. htmx gets Home back in Adjust mode; plain browsers are redirected there.
home.post("/budget/:id{[0-9]+}/nudge/:direction{up|down}", async (c) => {
	const toSetup = await setupFirst(c);

	if (toSetup) return toSetup;
	const active = await activeCategory(c);
	const way = readAtEdge(NudgeDirection, c.req.param("direction"));

	if (!active || !way.ok) return c.notFound();
	const { category, today, month } = active;
	const direction = way.value;

	// Two taps at once (two phones) both count: the one that saves second finds the budget changed, and decides again.
	// Only a budgeted category has buttons; one without a budget gets it from its sheet. The answer is the new amount,
	// null when the budget was already as far as it goes that way, or undefined when the rule refused.
	const cents = await runWith(
		c.env.DB,
		decideBudget(
			nudgeBudget,
			{ categoryId: category.id, direction, month },
			budgetFactsFrom(c.env.DB, category, month),
		).pipe(
			Effect.map(({ decided }) =>
				Option.isSome(decided) ? decided.value.cents : null,
			),
			Effect.catchTags({
				CategoryNotOnBudget: () => Effect.succeed(undefined),
				NoBudgetToAdjust: () => Effect.succeed(undefined),
			}),
		),
	);

	if (cents === undefined) return c.notFound();

	if (!c.req.header("HX-Request")) return c.redirect("/?adjust=1", 303);

	// At a limit nothing changes, and it still says so on screen and to screen readers.
	const limit =
		direction === "down" ? "already $0" : "already the largest budget";

	c.header(
		"HX-Trigger",
		hxTrigger(
			cents !== null
				? {
						toast: {
							message: `${category.name} is ${amount(cents)} a month`,
							type: "success",
						},
						announce: `${category.name} is ${amount(cents)} a month from ${monthName(month)} on.`,
					}
				: {
						toast: { message: `${category.name} is ${limit}`, type: "info" },
						announce: `${category.name} is ${limit}.`,
					},
		),
	);
	c.header("HX-Push-Url", "/?adjust=1");

	// Reaching a limit turns the tapped button off, so focus moves to the row's other one.
	const atLimit =
		cents === null ||
		(direction === "down" && cents === 0) ||
		(direction === "up" && cents === MAX_BUDGET_CENTS);

	return renderHome(c, today, {
		adjusting: true,
		nudgeFocus: atLimit
			? { id: category.id, direction: direction === "up" ? "down" : "up" }
			: undefined,
	});
});
