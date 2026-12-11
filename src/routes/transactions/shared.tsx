import type { Context } from "hono";
import type { Child } from "hono/jsx";
import { addressOf } from "../../address";
import { dayLabel, monthLabel } from "../../dates";
import { accountChoices } from "../../db/accounts";
import { activeCategories } from "../../db/active-categories";
import { readAiSwitches } from "../../db/ai-switches";
import type { LikelyRow } from "../../db/likely-transactions";
import {
	categoryNamed,
	type FirstVisit,
	firstVisitState,
	getTransaction,
	type ListRow,
	listRowsByIds,
	listTransactions,
	monthsWithTransactions,
	needsCategoryCount,
	PAGE_SIZE,
	peoplePromptNeeded,
	selectableMatchIds,
	selectableTickIds,
	type TransactionDetail,
} from "../../db/transactions";
import { readAtEdge } from "../../edge";
import { DigitsUpTo15, numberOfPosted, rowIdOf } from "../../edge-kinds";
import { BANK_VIEW_NOTE, bankRow } from "../../transactions/bank-view";
import type { Edit } from "../../transactions/edit";
import {
	type Filters,
	filtersToQuery,
	parseFilters,
	SHOW_LABELS,
	SHOWS,
} from "../../transactions/filters";
import { resultCountParts } from "../../transactions/result-count";
import {
	NO_SELECTION,
	type Selection,
	selectedIds,
	settle,
	ticksFrom,
	unticksFrom,
} from "../../transactions/selection";
import { Band } from "../../views/layout/band";
import { HowFoot } from "../../views/layout/how-link";
import { Icon } from "../../views/layout/icons";
import { Layout } from "../../views/layout/layout";
import { ABOVE_TABS } from "../../views/layout/nav";
import { ViewLinks } from "../../views/layout/view-links";
import { WhyLink } from "../../views/layout/why-link";
import {
	type Category,
	listCloseAttrs,
	withFocus,
} from "../../views/transactions/edit-panel";
import { LikelySheet } from "../../views/transactions/likely-transactions";
import {
	RuleOffer,
	type RuleOfferValue,
} from "../../views/transactions/rule-offer";
import { SelectableTransactionRow } from "../../views/transactions/selectable-transaction-row";
import {
	FOCUS_FIRST_TICK,
	LIST_LOAD_PAUSE,
	limitWords,
	NOT_ON_PAGE_IDS_FIELD,
	SELECTION_BAR_OOB,
	SELECTION_FORM,
	SelectionActionBar,
	selectModeHref,
	submitsSelection,
	TICKS,
	TICKS_INCLUDE,
	TOO_MANY,
	TOO_MANY_UNTICKED,
} from "../../views/transactions/selection-action-bar";
import { TransactionRow } from "../../views/transactions/transaction-row";
import { BottomSheet } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import { Chip } from "../../views/ui/chip";
import { EmptyState } from "../../views/ui/empty-state";
import { FilterSelect } from "../../views/ui/filter-select";
import { FormField } from "../../views/ui/form-field";
import { listRowMark } from "../../views/ui/saved-tick";

export type App = { Bindings: Env & { JEV_API_KEY?: string } };

/** The `focus` value the Add cash sheet's close asks for: the list puts focus on its Add cash button (#87). */
export const FOCUS_ADD_CASH = "add-cash";

/** The `focus` value `/` asks for from another page: the list puts focus in its search field (decision 118). */
export const FOCUS_SEARCH = "search";

/** The demo, where "Without Tally" (`?raw=1`) lives; the family app has no such view (spec §8.6). */
export const isDemo = (c: Context<App>) => c.env.DEMO === "true";

/** Whether Jev answers categories now: its key is set and the categories switch is on, the test settings' Jev run makes too. */
export const jevAnswersCategories = async (c: Context<App>) =>
	Boolean(c.env.JEV_API_KEY) && (await readAiSwitches(c.env.DB)).categories;

/** Consecutive rows that share a date, in list order. */
function byDay(rows: ListRow[]): [string, ListRow[]][] {
	const groups: [string, ListRow[]][] = [];

	for (const row of rows) {
		const last = groups.at(-1);

		if (last && last[0] === row.date) last[1].push(row);
		else groups.push([row.date, [row]]);
	}

	return groups;
}

export type ListOptions = {
	sheet?: (categories: Category[], today: string) => Child;
	focusId?: number;
	savedId?: number;
	savedMark?: "toast" | "undo";
	restoredId?: number;
	countFocus?: boolean;
	status?: 200 | 404 | 422;
	pageTitle?: string;
	selecting?: boolean;
	selection?: Selection;
	selectPushBase?: string;
	selectionError?: string;
	focusHeading?: boolean;
	focusSetCategory?: boolean;
	focusFirstTick?: boolean;
	focusAddCash?: boolean;
	focusSearch?: boolean;
};

/** The list URL for these filters (the edit sheet's "back"). */
export function listHref(filters: Filters, thisMonth: string) {
	const query = filtersToQuery(filters, thisMonth);

	return `/transactions${query ? `?${query}` : ""}`;
}

/** The list URL for these filters with the month always named, even this month: the month on screen (#321). */
export function pinnedListHref(filters: Filters, thisMonth: string) {
	const query = new URLSearchParams(filtersToQuery(filters, thisMonth));
	query.set("month", filters.month);

	return `/transactions?${query}`;
}

export const filtersFrom = (c: Context<App>, today: string, url: string) =>
	parseFilters(
		new URL(url, "http://tally").searchParams,
		today.slice(0, 7),
		isDemo(c),
	);

export const listAddress = (c: Context<App>, today: string, back: string) =>
	listHref(filtersFrom(c, today, back), today.slice(0, 7));

/**
 * Whether the household has nothing at all yet, and what it is waiting for (spec §8.5).
 */
export async function firstVisitFor(
	c: Context<App>,
): Promise<FirstVisit | null> {
	return isDemo(c) ? null : firstVisitState(c.env.DB);
}

function FirstVisitList({ state }: { state: FirstVisit }) {
	return state === "no-bank" ? (
		<EmptyState
			kind="add"
			sentence="Link a bank to see transactions."
			hint="Tally can only read them; it can't move money."
			action={{ href: "/accounts", label: "Link a bank" }}
		/>
	) : (
		<EmptyState
			kind="search"
			sentence="Importing your transactions…"
			hint="Your bank sends about 90 days of them. It usually takes a few minutes."
		/>
	);
}

/**
 * The first visit's page has no search, filters or Select, and those sit outside #page. So a change
 * that ends it or brings it back swaps all of <main>, not only #page.
 */
export function swapWholePage(c: Context<App>) {
	c.header("HX-Retarget", "#main");
	c.header("HX-Reswap", "innerHTML");
	c.header("HX-Reselect", "#main > *");
}

const FILTER_FIELDS = "#filters input[name], #filters select[name]";

const LIST_OOB = [
	"#result-count:innerHTML",
	"#organize-link:innerHTML",
	"#add-cash:outerHTML",
	"#select-toggle:outerHTML",
	"#selection-back:outerHTML",
	SELECTION_BAR_OOB,
	"#view-links:outerHTML",
	"#month:outerHTML",
	"#only-month:innerHTML",
].join(", ");

/** "September", or "all months": the month the whole-set link names (#321). */
export function monthWordsFor(month: string, today: string) {
	return month === "all" ? "all months" : monthLabel(month, today);
}

/**
 * The whole Transactions page for these filters. Every htmx swap selects a part of this same page.
 */
export async function renderList(
	c: Context<App>,
	today: string,
	filters: Filters,
	{
		sheet,
		focusId,
		savedId,
		savedMark,
		restoredId,
		countFocus = false,
		status = 200,
		pageTitle,
		selecting: selectRequested = false,
		selection = NO_SELECTION,
		selectPushBase,
		selectionError,
		focusHeading = false,
		focusSetCategory = false,
		focusFirstTick = false,
		focusAddCash = false,
		focusSearch = false,
	}: ListOptions = {},
) {
	const [
		{ rows, total, page, pages, matched },
		months,
		needs,
		categories,
		accounts,
	] = await Promise.all([
		listTransactions(c.env.DB, filters),
		monthsWithTransactions(c.env.DB),
		needsCategoryCount(c.env.DB, filters.month, filters.raw),
		activeCategories(c.env.DB),
		accountChoices(c.env.DB),
	]);

	const peoplePrompt = filters.raw ? false : await peoplePromptNeeded(c.env.DB);

	const firstVisit = rows.length === 0 ? await firstVisitFor(c) : null;
	const selecting = selectRequested && firstVisit === null && !filters.raw;

	if (filters.month !== "all" && !months.includes(filters.month)) {
		months.push(filters.month);
		months.sort().reverse();
	}

	const first = (page - 1) * PAGE_SIZE + 1;
	let categoryName: string | null = null;

	if (filters.category !== null) {
		categoryName =
			categories.find((cat) => cat.id === filters.category)?.name ??
			(await categoryNamed(c.env.DB, filters.category)) ??
			`category ${filters.category}`;
	}

	const accountName =
		filters.account === null
			? null
			: (accounts.find((a) => a.id === filters.account)?.label ??
				`account ${filters.account}`);

	if (
		filters.account !== null &&
		!accounts.some((a) => a.id === filters.account)
	)
		accounts.push({
			id: filters.account,
			label: `account ${filters.account}`,
			disconnected: false,
		});

	const count = resultCountParts(
		{ total, first, shown: rows.length, pages },
		filters,
		categoryName,
		today,
		accountName,
		matched,
	);

	const listQuery = filtersToQuery({ ...filters, page }, today.slice(0, 7));

	const focusCount =
		firstVisit === null &&
		(countFocus ||
			(focusId !== undefined && !rows.some((r) => r.id === focusId)));

	const allCategorized =
		filters.uncategorized &&
		filters.q === "" &&
		filters.category === null &&
		filters.account === null &&
		filters.show === "all";

	const listUrl = (next: Filters) => {
		const params = new URLSearchParams(filtersToQuery(next, today.slice(0, 7)));

		if (selecting) params.set("select", "1");

		return `/transactions${params.size ? `?${params}` : ""}`;
	};

	const pageIds = rows.filter((row) => !row.isSplit).map((row) => row.id);
	const onPage = new Set(pageIds);

	const selectable = selecting
		? await selectableMatchIds(c.env.DB, filters)
		: [];

	const settled = settle(selection, new Set(selectable));

	const offPage = selecting
		? await listRowsByIds(
				c.env.DB,
				settled.ticks.filter((id) => !onPage.has(id)),
			)
		: [];

	const offIds = new Set(offPage.map((row) => row.id));
	const ticks = settled.ticks.filter((id) => onPage.has(id) || offIds.has(id));

	const current: Selection = {
		ticks,
		held: settled.held,
		all: settled.all,
		unticked: settled.unticked,
	};

	const picked = selecting ? selectedIds(current, selectable) : [];
	const pickedSet = new Set(picked);
	const unselected = selectable.filter((id) => !pickedSet.has(id)).length;
	const tickCount = picked.length;
	const tickedSet = new Set(current.ticks);
	const unticked = new Set(current.unticked);
	const monthWords = monthWordsFor(filters.month, today);

	const checkedOn = (id: number) =>
		current.all ? !unticked.has(id) : tickedSet.has(id);

	const pageHref = (n: number) => listUrl({ ...filters, page: n });

	const onlyMonthHref = listUrl({
		...filters,
		month: today.slice(0, 7),
		page: 1,
	});

	const onlyMonthRequest = `${onlyMonthHref}${onlyMonthHref.includes("?") ? "&" : "?"}focus=count`;

	const includeTicked = selecting
		? {
				...TICKS_INCLUDE,
				...LIST_LOAD_PAUSE,
			}
		: {};

	const filterForm = selecting ? SELECTION_FORM : undefined;

	const filtersInclude = selecting
		? {
				"hx-include": `${FILTER_FIELDS}, ${TICKS}`,
				...LIST_LOAD_PAUSE,
			}
		: {};

	const pageLink = (n: number, rel: "prev" | "next", label: string) => {
		const swap = {
			"hx-get": selecting
				? `${pageHref(n)}&focus=${FOCUS_FIRST_TICK}`
				: pageHref(n),
			"hx-sync": "#filters:replace",
			"hx-target": "#results",
			"hx-select": "#results > *",
			"hx-select-oob": LIST_OOB,
			"hx-swap": "innerHTML show:top",
			"hx-push-url": selecting ? pageHref(n) : "true",
			...includeTicked,
		};

		return selecting ? (
			<button
				{...submitsSelection("/transactions")}
				name="page"
				value={n}
				class="inline-flex min-h-11 cursor-pointer items-center px-2 -mx-2 text-accent"
				{...swap}
			>
				{label}
			</button>
		) : (
			<a
				href={pageHref(n)}
				rel={rel}
				class="inline-flex min-h-11 items-center px-2 -mx-2"
				{...swap}
			>
				{label}
			</a>
		);
	};

	const pageNav = pages > 1 && (
		<nav
			aria-label="Pages"
			class="mt-4 grid grid-cols-[1fr_auto_1fr] items-center border-t border-rule pt-2"
		>
			<span>{page > 1 && pageLink(page - 1, "prev", "Newer")}</span>
			<span class="text-sm text-muted">
				Page {page} of {pages}
			</span>
			<span class="justify-self-end">
				{page < pages && pageLink(page + 1, "next", "Older")}
			</span>
		</nav>
	);

	const back = listHref(filters, today.slice(0, 7));
	const selectionBack = pinnedListHref(filters, today.slice(0, 7));

	const clearFiltersHref = listHref(
		{
			...filters,
			q: "",
			month: today.slice(0, 7),
			category: null,
			account: null,
			show: "all",
			uncategorized: false,
			page: 1,
		},
		today.slice(0, 7),
	);

	const doneHref = `/transactions${listQuery ? `?${listQuery}` : ""}`;
	const selectHref = `/transactions?${listQuery ? `${listQuery}&` : ""}select=1`;
	const shown = (row: ListRow) => (filters.raw ? bankRow(row) : row);

	const suggestedNameNote = rows.some((row) => shown(row).nameSuggested) ? (
		<p class="mb-2 flex flex-wrap items-center gap-x-1 text-sm text-muted">
			Dashed names are suggestions.
			<WhyLink section="names" topic="suggested name" />
		</p>
	) : null;

	const firstTickId = focusFirstTick ? pageIds[0] : undefined;

	const offPageRows = byDay(offPage).map(([date, dayRows]) => (
		<>
			<h2 class="mt-3 text-sm tabular-nums text-muted">
				{dayLabel(date, today)}
			</h2>
			<ul class="divide-y divide-rule">
				{dayRows.map((row) => (
					<SelectableTransactionRow row={shown(row)} checked today={today} />
				))}
			</ul>
		</>
	));

	const htmx = c.req.header("HX-Request") === "true";
	const cashPath = `/transactions/cash/new?back=${encodeURIComponent(selecting ? selectionBack : back)}`;
	const cashGet = selecting ? selectModeHref(cashPath, NO_SELECTION) : cashPath;

	if (selecting && htmx && selectPushBase !== undefined) {
		const pushed = selectModeHref(selectPushBase, current);
		c.header(
			"HX-Push-Url",
			new URL(c.req.url).searchParams.has("keys") ? `${pushed}&keys` : pushed,
		);
	}

	return c.html(
		<Layout
			title={
				pageTitle ??
				(sheet ? "Edit transaction · Tally" : "Transactions · Tally")
			}
			active="transactions"
			currentPath={addressOf(c)}
			demo={isDemo(c)}
		>
			<div class="flex items-center justify-between gap-3 lg:max-w-3xl">
				<h1
					id="transactions-title"
					tabindex={focusHeading ? -1 : undefined}
					autofocus={focusHeading}
					class="min-w-0 max-w-full wrap-anywhere font-serif text-5xl font-semibold tracking-tight outline-none"
				>
					Transactions
				</h1>
				{firstVisit === null && !filters.raw && (
					<Button
						id="select-toggle"
						kind="text"
						class="-mr-2"
						href={selecting ? doneHref : selectHref}
					>
						{selecting ? "Done" : "Select"}
					</Button>
				)}
			</div>
			{firstVisit === null && peoplePrompt && (
				<Band
					href="/settings/people"
					detail="Add names Tally can suggest for who a purchase was for."
				>
					Add the people in your household
				</Band>
			)}
			{isDemo(c) && (
				<ViewLinks
					current={filters.raw ? "bank" : "made"}
					madeHref={listHref(
						{ ...filters, page: 1, raw: false },
						today.slice(0, 7),
					)}
					bankHref={listHref(
						{ ...filters, page: 1, raw: true },
						today.slice(0, 7),
					)}
				/>
			)}
			{selecting && (
				<p class="mt-2 text-sm text-muted">Tap rows to select them.</p>
			)}
			<div class="mt-3">
				{selecting && <button hidden {...submitsSelection("/transactions")} />}
				<Button
					id="add-cash"
					kind="secondary"
					href={selecting ? undefined : cashPath}
					{...(selecting ? submitsSelection("/transactions/cash/new") : {})}
					class="gap-2 cursor-pointer"
					autofocus={focusAddCash}
					hx-get={cashGet}
					{...(selecting ? TICKS_INCLUDE : {})}
					hx-target="#sheet"
					hx-select="#sheet"
					hx-swap="outerHTML"
					hx-push-url="true"
				>
					<Icon name="plus" class="size-5" /> Add cash
				</Button>
			</div>

			{firstVisit === null && (
				<form
					id="filters"
					method="get"
					action="/transactions"
					class="mt-4 flex flex-col gap-3 lg:max-w-3xl"
					hx-get="/transactions"
					hx-trigger={
						selecting
							? "input delay:300ms, submit, submit from:#selection-form"
							: "input delay:300ms, submit"
					}
					hx-sync="this:replace"
					hx-target="#results"
					hx-select="#results > *"
					hx-select-oob={`#needs-count:innerHTML, ${LIST_OOB}`}
					hx-swap="innerHTML"
					hx-push-url="true"
					{...filtersInclude}
				>
					{selecting && <input type="hidden" name="select" value="1" />}
					{filters.raw && <input type="hidden" name="raw" value="1" />}
					<FormField id="q" label="Search transactions" hideLabel>
						{(a11y) => (
							<div class="relative">
								<span class="pointer-events-none absolute inset-y-0 left-3 flex items-center text-muted">
									<Icon name="search" class="size-5" />
								</span>
								<input
									id="q"
									name="q"
									type="search"
									form={filterForm}
									value={filters.q}
									placeholder="Search transactions"
									autocomplete="off"
									aria-keyshortcuts="/"
									autofocus={focusSearch}
									class="min-h-11 w-full rounded-control border border-muted bg-band py-2 pl-10 pr-3 text-lg"
									{...a11y}
								/>
							</div>
						)}
					</FormField>
					<div class="flex flex-wrap gap-2">
						<FilterSelect
							id="month"
							name="month"
							label="Month"
							options={[
								...months.map((m) => ({
									value: m,
									label: monthLabel(m, today),
								})),
								{ value: "all", label: "All months" },
							]}
							selected={filters.month}
							form={filterForm}
						/>
						<FilterSelect
							id="category"
							name="category"
							label="Category"
							options={[
								{ value: "", label: "All categories" },
								...categories.map((cat) => ({
									value: cat.id,
									label: cat.name,
								})),
							]}
							selected={filters.category}
							form={filterForm}
						/>
						<FilterSelect
							id="account"
							name="account"
							label="Account"
							options={[
								{ value: "", label: "All accounts" },
								...accounts.map((a) => ({
									value: a.id,
									label: a.disconnected ? `${a.label} · Disconnected` : a.label,
								})),
							]}
							selected={filters.account}
							form={filterForm}
						/>
						<FilterSelect
							id="show"
							name="show"
							label="Show"
							options={SHOWS.map((s) => ({ value: s, label: SHOW_LABELS[s] }))}
							selected={filters.show}
							form={filterForm}
						/>
					</div>
					<div class="flex flex-wrap gap-2">
						<Chip
							type="checkbox"
							name="uncategorized"
							value="1"
							checked={filters.uncategorized}
							form={filterForm}
						>
							<span>
								Needs category (
								<span class="tabular-nums" id="needs-count">
									{needs}
								</span>
								)
							</span>
						</Chip>
					</div>
					<noscript>
						<Button
							class="self-start px-4"
							{...(selecting
								? submitsSelection("/transactions")
								: { type: "submit" as const })}
						>
							Apply filters
						</Button>
					</noscript>
				</form>
			)}

			<div id="page" class="lg:max-w-3xl">
				{firstVisit === null && (
					<p
						id="result-count"
						aria-live="polite"
						tabindex={focusCount ? -1 : undefined}
						autofocus={focusCount}
						class="mt-4 text-sm text-muted"
					>
						{count.before}
						<span class="tabular-nums">{count.figures}</span>
						{count.after}
					</p>
				)}
				{firstVisit === null && (
					<div id="only-month">
						{filters.q !== "" && filters.month === "all" && (
							<Button
								kind="text"
								href={onlyMonthHref}
								class="-ml-2"
								hx-get={onlyMonthRequest}
								hx-sync="#filters:replace"
								hx-target="#results"
								hx-select="#results > *"
								hx-select-oob={`#result-count:outerHTML, ${LIST_OOB}`}
								hx-swap="innerHTML show:top"
								hx-push-url={onlyMonthHref}
								{...includeTicked}
							>
								Only {monthLabel(today.slice(0, 7), today)}
							</Button>
						)}
					</div>
				)}
				{filters.raw && <p class="mt-1 text-muted">{BANK_VIEW_NOTE}</p>}
				{firstVisit === null && (
					<div id="organize-link">
						{filters.uncategorized && (
							<Button kind="text" href="/transactions/organize" class="-ml-2">
								Organize by merchant
							</Button>
						)}
					</div>
				)}
				{selecting ? (
					<form
						id="selection-form"
						aria-label="Select transactions"
						method="post"
						class="selection-list pb-40"
						hx-get="/transactions/select/count"
						hx-trigger="load, change"
						hx-sync="#filters:queue last"
						hx-indicator="#selected-count"
						hx-target="#selected-count"
						hx-swap="innerHTML"
					>
						<input
							id="selection-back"
							type="hidden"
							name="back"
							value={selectionBack}
						/>
						<noscript>
							<input type="hidden" name="select" value="1" />
						</noscript>
						<section id="results" class="mt-2" aria-label="Results">
							{suggestedNameNote}
							{selectionError &&
								selectionError !== TOO_MANY &&
								selectionError !== TOO_MANY_UNTICKED && (
									<p role="alert" class="my-3 text-sm text-over">
										{selectionError}
									</p>
								)}
							{rows.length === 0 ? (
								<EmptyState
									kind="search"
									sentence="No transactions match these filters."
									hint="Try a wider month, or clear the search."
									action={{
										href: selectModeHref(clearFiltersHref, current),
										label: "Clear filters",
									}}
								/>
							) : (
								byDay(rows).map(([date, dayRows]) => (
									<>
										<h2 class="mt-3 text-sm tabular-nums text-muted">
											{dayLabel(date, today)}
										</h2>
										<ul class="divide-y divide-rule">
											{dayRows.map((row) =>
												row.isSplit ? (
													<TransactionRow row={shown(row)} />
												) : (
													<SelectableTransactionRow
														row={shown(row)}
														checked={checkedOn(row.id)}
														today={today}
														autofocus={row.id === firstTickId}
													/>
												),
											)}
										</ul>
									</>
								))
							)}
							{pageNav}
						</section>
						<div
							id="selection-bar"
							class={`fixed inset-x-0 ${ABOVE_TABS} z-30 border-t border-ink bg-paper px-5 py-3 pl-[calc(1.25rem+var(--safe-area-left))] pr-[calc(1.25rem+var(--safe-area-right))] lg:inset-x-auto lg:bottom-0 lg:w-[min(48rem,calc(min(100%,72rem)-20.5rem))] lg:px-0`}
						>
							<SelectionActionBar
								label={
									htmx || tickCount > 0
										? undefined
										: "Choose rows, then an action"
								}
								count={tickCount}
								notOnPage={offPage.length}
								rows={offPageRows}
								notOnPageIds={offPage.map((row) => row.id)}
								back={selectionBack}
								pageIds={pageIds}
								selection={current}
								unselected={unselected}
								total={selectable.length}
								words={monthWords}
								disabled={
									htmx && (tickCount === 0 || limitWords(current) !== undefined)
								}
								focusSetCategory={focusSetCategory && tickCount > 0}
							/>
						</div>
						<HowFoot section="transactions" />
					</form>
				) : (
					<section id="results" class="mt-2" aria-label="Results">
						{suggestedNameNote}
						{rows.length === 0 ? (
							firstVisit !== null ? (
								<FirstVisitList state={firstVisit} />
							) : allCategorized ? (
								<EmptyState
									kind="done"
									sentence="Every transaction has a category."
									hint="New ones appear here as they come in."
								/>
							) : (
								<EmptyState
									kind="search"
									sentence="No transactions match these filters."
									hint="Try a wider month, or clear the search."
									action={{ href: clearFiltersHref, label: "Clear filters" }}
								/>
							)
						) : (
							byDay(rows).map(([date, dayRows]) => (
								<>
									<h2 class="mt-3 text-sm tabular-nums text-muted">
										{dayLabel(date, today)}
									</h2>
									<ul class="divide-y divide-rule">
										{dayRows.map((row) => {
											const href = `/transactions/${row.id}${listQuery ? `?${listQuery}` : ""}`;

											return (
												<TransactionRow
													row={shown(row)}
													href={href}
													autofocus={
														row.id === focusId || row.id === restoredId
													}
													saved={listRowMark(row.id, savedId, savedMark)}
													attrs={{
														"hx-get": href,
														"hx-target": "#sheet",
														"hx-select": "#sheet",
														"hx-swap": "outerHTML",
														"hx-push-url": "true",
													}}
												/>
											);
										})}
									</ul>
								</>
							))
						)}
						{pageNav}
						<HowFoot section="transactions" />
					</section>
				)}
				<div id="sheet">{sheet?.(categories, today)}</div>
			</div>
		</Layout>,
		status,
	);
}

/** Whether a form value is text (a file or a missing field is not). */
export const isText = (value: unknown): value is string =>
	typeof value === "string";

/** Positive whole-number ids, once each; each value may be one id or "1,2,3". */
export function parseIds(values: (string | File)[]) {
	const ids = new Set<number>();

	for (const value of values) {
		if (!isText(value)) continue;

		for (const part of value.split(",")) {
			const read = readAtEdge(DigitsUpTo15, part.trim());

			if (read.ok && read.value > 0) ids.add(read.value);
		}
	}

	return [...ids];
}

export type SelectionReadable = {
	get(name: string): string | File | null;
	getAll(name: string): (string | File)[];
};

export function selectionFields(fields: SelectionReadable) {
	const pageIds = fields.getAll("page-ids");
	const ids = parseIds(fields.getAll("ids"));
	const all = fields.get("all") === "1";
	const onPage = pageIds.length > 0 ? parseIds(pageIds) : undefined;
	const lineIds = parseIds(fields.getAll(NOT_ON_PAGE_IDS_FIELD));
	const drawn = [...(onPage ?? []), ...lineIds];

	return {
		ids,
		pageIds: onPage,
		all,
		ticks: ticksFrom(ids, all, onPage),
		unticked: unticksFrom(parseIds(fields.getAll("unticked")), ids, drawn),
		held: parseIds(fields.getAll("held")),
	};
}

export async function requestedSelection(
	db: D1Database,
	read: ReturnType<typeof selectionFields>,
	{ pageLink, wholeAgain }: { pageLink: boolean; wholeAgain: boolean },
): Promise<Selection> {
	const ids = [...read.ticks, ...(pageLink ? (read.pageIds ?? []) : [])];
	const ticks = await selectableTickIds(db, [...new Set(ids)]);
	const held = await selectableTickIds(db, read.held);

	if (!read.all)
		return {
			ticks: [...new Set([...ticks, ...held])],
			held: [],
			all: false,
			unticked: [],
		};

	return {
		ticks,
		held,
		all: true,
		unticked: wholeAgain ? [] : read.unticked,
	};
}

export function savedCloseAttrs(back: string, id: number, savedAt: number) {
	return {
		...listCloseAttrs(back, id),
		"hx-get": `${withFocus(back, id)}&saved=${id}&saved-at=${savedAt}`,
		"hx-swap": "morph:outerHTML",
	} satisfies Record<string, string>;
}

export function postedRefundOf(
	tx: TransactionDetail,
	form: FormData,
): number | null {
	const current = tx.refundOfId ?? null;
	const posted = form.get("refund_of");

	return posted === null
		? current
		: posted === ""
			? null
			: numberOfPosted(posted);
}

export async function postedRuleCategoryName(
	db: D1Database,
	id: number | null | undefined,
): Promise<string | undefined> {
	if (!id) return undefined;

	return categoryNamed(db, id);
}

export async function postedRuleNamed(
	db: D1Database,
	values: Edit,
): Promise<string | undefined> {
	return values.alwaysWas
		? postedRuleCategoryName(db, values.merchantRuleWas)
		: undefined;
}

export function asksFromThisPage(c: Context<App>) {
	const from = c.req.header("HX-Current-URL");

	if (!c.req.header("HX-Request") || !from) return false;

	try {
		return new URL(from).pathname === new URL(c.req.url).pathname;
	} catch {
		return false;
	}
}

export function ruleMatches(tx: TransactionDetail) {
	return (
		tx.merchantRuleCategoryId !== null &&
		tx.merchantRuleCategoryId === tx.categoryId
	);
}

export async function transactionAt(
	c: Context<App>,
): Promise<TransactionDetail | null> {
	const id = rowIdOf(c.req.param("id"));

	return id === undefined ? null : getTransaction(c.env.DB, id);
}

export function renderLikely(
	c: Context<App>,
	today: string,
	filters: Filters,
	panel: {
		savedId: number;
		savedDate: string;
		savedCents: number;
		back: string;
		categoryId: number;
		categoryName: string;
		rows: LikelyRow[];
	},
	saved?: number,
	savedAt?: number,
) {
	return renderList(c, today, filters, {
		savedId: saved,
		sheet: () => (
			<LikelySheet
				savedId={panel.savedId}
				savedDate={panel.savedDate}
				savedCents={panel.savedCents}
				back={panel.back}
				closeHref={withFocus(panel.back, panel.savedId)}
				closeAttrs={
					savedAt === undefined
						? listCloseAttrs(panel.back, panel.savedId)
						: savedCloseAttrs(panel.back, panel.savedId, savedAt)
				}
				categoryId={panel.categoryId}
				categoryName={panel.categoryName}
				rows={panel.rows}
				ticked={
					new Set(
						panel.rows.filter((row) => row.sameMerchant).map((row) => row.id),
					)
				}
				today={today}
			/>
		),
	});
}

export function renderRuleOffer(
	c: Context<App>,
	today: string,
	back: string,
	value: RuleOfferValue,
	savedId?: number,
	saved?: number,
) {
	return renderList(c, today, filtersFrom(c, today, back), {
		savedId: saved,
		sheet: () => (
			<BottomSheet
				labelledBy="rule-offer-title"
				closeHref={savedId === undefined ? back : withFocus(back, savedId)}
			>
				<RuleOffer value={value} focus savedId={savedId} />
			</BottomSheet>
		),
	});
}
