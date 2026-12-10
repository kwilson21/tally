import { type Context, Hono } from "hono";
import { actor } from "../../actor";
import { householdToday, shortDay } from "../../dates";
import {
	excludeSelectionRows,
	getTransaction,
	listedCategory,
	payingCounts,
	selectableMatchIds,
	setSelectionCategoryRows,
} from "../../db/transactions";
import { numberOfPosted } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { decided } from "../../rules/terms";
import {
	CategoryNotOnTheList,
	excludeSelection,
	type SelectionFacts,
	setSelectionCategory,
} from "../../rules/transactions";
import { safeBack } from "../../transactions/edit";
import { firstRuleOfferAmong } from "../../transactions/rule-offer";
import {
	type Selection,
	selectedIds,
	setIds,
	settle,
} from "../../transactions/selection";
import { CategoryGrid } from "../../views/settings/category-grid";
import { type Category, withFocus } from "../../views/transactions/edit-panel";
import {
	type RuleOfferValue,
	ruleOfferAnnouncement,
} from "../../views/transactions/rule-offer";
import {
	FOCUS_SET_CATEGORY_BACK,
	limitWords,
	NOT_ON_PAGE_FIELD,
	NotOnPage,
	NotOnPageCount,
	SelectAllOnPage,
	SelectedCount,
	SelectionActionButtons,
	SelectionFields,
	SelectionLimit,
	selectAllOffer,
	selectModeHref,
} from "../../views/transactions/selection-action-bar";
import { BottomSheet } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import {
	type App,
	filtersFrom,
	listAddress,
	monthWordsFor,
	renderList,
	renderRuleOffer,
	requestedSelection,
	selectionFields,
} from "./shared";

export const select = new Hono<App>();

const NONE_SELECTED = "Select at least one transaction.";

/**
 * The sentence after a saved exclusion, for the rows that still count because they pay a bill or a planned expense
 * (`thing`). Empty when none of the selection pays one.
 */
function stillCountsSentence(selected: number, paying: number, thing: string) {
	if (paying === 0) return "";

	if (selected === 1) return ` It still counts while it pays a ${thing}.`;

	if (paying === 1) return ` 1 still counts while it pays a ${thing}.`;

	return ` ${paying} still count while they pay a ${thing}.`;
}

/** The page's #fragment (such as #main) from HX-Current-URL, kept on the count's replaced address only on the list and for an element id (#686). */
const keptFragment = (currentUrl = "") => {
	try {
		const url = new URL(currentUrl);

		return url.pathname === "/transactions" &&
			/^#[A-Za-z][\w-]{0,63}$/.test(url.hash)
			? url.hash
			: "";
	} catch {
		return "";
	}
};

/** The bar's count (swapped into the live region's text) and its buttons, out of band. */
select.get("/transactions/select/count", async (c) => {
	const params = new URL(c.req.url).searchParams;
	const read = selectionFields(params);
	const pageIds = read.pageIds ?? [];
	const onPage = new Set(pageIds);
	const back = safeBack(params.get("back"));
	const today = await householdToday(c.env.DB);
	const filters = filtersFrom(c, today, back);
	const matched = await selectableMatchIds(c.env.DB, filters);

	// The count counts the ticks the form posts, as it always has: an action is what drops a gone row (#350).
	const selection = settle(
		{
			ticks: read.ticks,
			held: read.held,
			all: read.all,
			unticked: read.unticked,
		},
		new Set(matched),
	);

	// What the actions act on, and the matched rows the bar doesn't select yet (the whole-set link's count, #321).
	const picked = selectedIds(selection, matched);
	const pickedSet = new Set(picked);
	const unselected = matched.filter((id) => !pickedSet.has(id)).length;
	const notOnPage = selection.ticks.filter((id) => !onPage.has(id)).length;
	// Each tap keeps the selection in the address, replacing its entry rather than adding one, so a reload keeps it (#350).
	// htmx sends the page's #fragment as HX-Current-URL, so the replaced address keeps it (#686).
	c.header(
		"HX-Replace-Url",
		selectModeHref(listAddress(c, today, back), selection) +
			keptFragment(c.req.header("HX-Current-URL")),
	);
	// The last tick off the page was unticked in its disclosure, so its line goes with the tick. Focus moves
	// into the bar then: Select all if it is drawn, else the count. Any other count keeps focus where it is.
	const lineGone = params.has(NOT_ON_PAGE_FIELD) && notOnPage === 0;

	const linkDrawn =
		selectAllOffer({
			pageIds,
			ticked: new Set(selection.ticks),
			all: selection.all,
			unselected,
		}) !== null;

	const focusSelectAll = lineGone && linkDrawn;
	const focusCount = lineGone && !focusSelectAll;

	return c.html(
		<>
			{/* With no link drawn, the count is the bar's focus stop: a focus the link had moves here (#455). */}
			<SelectedCount
				count={picked.length}
				notOnPage={notOnPage}
				focus={focusCount}
				fallback={!linkDrawn}
			/>
			<SelectionActionButtons
				disabled={picked.length === 0 || limitWords(selection) !== undefined}
				oob
			/>
			<SelectAllOnPage
				back={back}
				pageIds={pageIds}
				selection={selection}
				unselected={unselected}
				total={matched.length}
				words={monthWordsFor(filters.month, today)}
				autofocus={focusSelectAll}
				oob
			/>
			<SelectionLimit selection={selection} oob />
			{notOnPage > 0 ? (
				<NotOnPageCount count={notOnPage} oob />
			) : (
				// With none left off the page, the whole line goes, not just its words (#350).
				<NotOnPage count={0} oob />
			)}
		</>,
	);
});

/**
 * What a bar action acts on (#321): the selection the form posts, settled against the filters `back` lists, as
 * the rows the action changes. A tick to a gone or split row drops out first, and a refusal over 100 ticks keeps
 * every one and trims none (#350). The matches are read now, so the action changes what they are at this moment.
 * `set` is the rows the whole set holds (setIds), empty outside "all" mode: an all-mode Exclude changes those one by one.
 */
async function postedSelection(
	c: Context<App>,
	form: FormData,
	back: string,
	today: string,
) {
	const matched = await selectableMatchIds(
		c.env.DB,
		filtersFrom(c, today, back),
	);

	const selection = settle(
		await requestedSelection(c.env.DB, selectionFields(form), {
			pageLink: false,
			wholeAgain: false,
		}),
		new Set(matched),
	);

	// Over a limit the words win, even when every match is unticked (so NONE_SELECTED would say less).
	const limit = limitWords(selection);

	if (limit) return { ids: [], set: [], selection, error: limit };
	const ids = selectedIds(selection, matched);

	return {
		ids,
		set: setIds(selection, matched),
		selection,
		error: ids.length === 0 ? NONE_SELECTED : undefined,
	};
}

/** A posted selection as its rules count it (src/rules/transactions.ts). */
const selectionFacts = (posted: {
	ids: number[];
	selection: Selection;
}): SelectionFacts => ({
	ticks: posted.selection.ticks.length,
	unticked: posted.selection.unticked.length,
	chosen: posted.ids.length,
});

function SelectCategorySheet({
	ids,
	selection,
	back,
	categories,
	error,
	still,
}: {
	/** The rows the sheet's Save changes; the title counts them. */
	ids: number[];
	/** What Save posts back: the ticks, and in all mode the whole set and the rows unticked from it (#321). */
	selection: Selection;
	back: string;
	categories: Category[];
	error?: string;
	/** Its Save was refused, so the open sheet is drawn again where it is. */
	still?: boolean;
}) {
	// Cancel and the backdrop keep the ticks, and put focus back on Set category (#87).
	const cancelHref = withFocus(
		selectModeHref(back, selection),
		FOCUS_SET_CATEGORY_BACK,
	);

	const alert = error && (
		<p id="select-category-error" role="alert" class="text-sm text-over">
			{error}
		</p>
	);

	return (
		<BottomSheet
			labelledBy="select-category-title"
			closeHref={cancelHref}
			still={still}
		>
			<h2
				id="select-category-title"
				tabindex={-1}
				autofocus
				class="font-serif text-4xl font-semibold tracking-tight outline-none"
			>
				{ids.length ? `Set category for ${ids.length}` : "Set category"}
			</h2>
			{ids.length === 0 ? (
				// Nothing to save: say why, and go back to choosing rows.
				<div class="mt-4 flex flex-col gap-4">
					{alert}
					<Button kind="secondary" href={cancelHref} class="w-full">
						Cancel
					</Button>
				</div>
			) : (
				<form
					method="post"
					action="/transactions/select/category/save"
					class="mt-4 flex flex-col gap-4"
					hx-post="/transactions/select/category/save"
					hx-target="#main"
					hx-select="#main > *"
					hx-swap="innerHTML"
				>
					{selection.ticks.map((id) => (
						<input type="hidden" name="ids" value={id} />
					))}
					<SelectionFields selection={selection} />
					<input type="hidden" name="back" value={back} />
					<fieldset
						aria-describedby={error ? "select-category-error" : undefined}
					>
						<legend class="mb-2">Category</legend>
						<CategoryGrid categories={categories} required />
						{alert && <div class="mt-2">{alert}</div>}
					</fieldset>
					<div class="grid grid-cols-2 gap-3">
						<Button kind="secondary" href={cancelHref} class="w-full">
							Cancel
						</Button>
						<Button type="submit" class="w-full">
							Save
						</Button>
					</div>
				</form>
			)}
		</BottomSheet>
	);
}

/** The select-mode list with the Set category sheet over it; a problem shows inside the sheet. */
async function categorySheet(
	c: Context<App>,
	today: string,
	back: string,
	{
		ids,
		selection,
		error,
		still = false,
	}: {
		/** The rows the sheet's Save changes (see postedSelection). */
		ids: number[];
		/** Every tick and the all-mode fields the list keeps (see postedSelection). */
		selection: Selection;
		error?: string;
		/** Its Save was refused: the sheet is already open, so it isn't drawn arriving again. */
		still?: boolean;
	},
) {
	return renderList(c, today, filtersFrom(c, today, back), {
		selecting: true,
		selection,
		status: error ? 422 : 200,
		pageTitle: "Set category · Tally",
		sheet: (categories) => (
			<SelectCategorySheet
				ids={ids}
				selection={selection}
				back={back}
				categories={categories}
				error={error}
				still={still}
			/>
		),
	});
}

select.post("/transactions/select/category", async (c) => {
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);
	const { ids, selection, error } = await postedSelection(c, form, back, today);

	return categorySheet(c, today, back, { ids, selection, error });
});

/** The toast's sentence about purchases that moved with a refund: its date when one moved, "Their" when several did (#346). */
function movedSentence(dates: string[], today: string): string {
	const [date] = dates;

	if (dates.length === 1 && date)
		return ` Its ${shortDay(date, today)} purchase moved with it.`;

	return dates.length > 1 ? " Their purchases moved with them." : "";
}

async function finishSelection(
	c: Context<App>,
	today: string,
	back: string,
	message: string,
) {
	const address = listAddress(c, today, back);

	if (!c.req.header("HX-Request")) return c.redirect(address, 303);
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "success" }, announce: message }),
	);
	// The list is out of select mode, so the address bar is too.
	c.header("HX-Push-Url", address);

	return renderList(c, today, filtersFrom(c, today, address), {
		focusHeading: true,
	});
}

select.post("/transactions/select/category/save", async (c) => {
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);
	const posted = await postedSelection(c, form, back, today);
	const { ids, selection } = posted;
	const category = numberOfPosted(form.get("category"));

	// The category is looked up only for a selection that can be acted on; the rule refuses the others first.
	const cat =
		posted.error === undefined && Number.isInteger(category)
			? await listedCategory(c.env.DB, category)
			: null;

	const asked = decided(
		setSelectionCategory.decide(
			{ categoryId: category },
			{
				...selectionFacts(posted),
				categoryListed: posted.error === undefined ? cat !== null : null,
			},
		),
	);

	if (asked.kind !== "write" || !cat)
		return categorySheet(c, today, back, {
			ids,
			selection,
			error:
				asked.kind === "refuse"
					? asked.refusal.say
					: new CategoryNotOnTheList().say,
			still: true,
		});

	// One statement picks the rows and writes them (setSelectionCategoryRows), the same write as the edit panel's category change
	// (saveEdit), so the follow rule is read as the write runs. The count, the toast and the rule offer all come from
	// the rows it returns.
	const results = await setSelectionCategoryRows(
		c.env.DB,
		ids,
		cat.id,
		actor(c),
	);

	const changed = results.map((row) => row.id);
	// A returned row that was not ticked is a purchase that moved with a ticked refund (#346).
	const ticked = new Set(ids);

	const movedDates = results
		.filter((row) => !ticked.has(row.id))
		.map((row) => row.date);

	const message = `Set ${changed.length} ${changed.length === 1 ? "transaction" : "transactions"} to ${cat.name}.${movedSentence(movedDates, today)}`;
	// The first merchant in the selection to reach three picks of this category is asked (decision 79). A purchase that
	// moved with its refund is a pick now, so the offer reads the changed rows (#346).
	const found = await firstRuleOfferAmong(c.env.DB, changed, cat.id);
	const tx = found ? await getTransaction(c.env.DB, found.transactionId) : null;

	if (!found || !tx) return finishSelection(c, today, back, message);
	// The rule offer's address leaves this month out, as the list's does (listAddress).
	const address = listAddress(c, today, back);

	const value: RuleOfferValue = {
		merchantKey: found.merchantKey,
		categoryId: found.categoryId,
		count: found.count,
		merchant: tx.storeName,
		category: cat.name,
		back: address,
		transactionId: found.transactionId,
	};

	const announce = ruleOfferAnnouncement(value, message);
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "success" }, announce }),
	);
	c.header("HX-Push-Url", address);

	return renderRuleOffer(c, today, address, value);
});

select.post("/transactions/select/exclude", async (c) => {
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);

	const posted = await postedSelection(c, form, back, today);
	const { ids, set, selection } = posted;
	const asked = decided(excludeSelection.decide({}, selectionFacts(posted)));

	if (asked.kind === "refuse")
		return renderList(c, today, filtersFrom(c, today, back), {
			selecting: true,
			selection,
			status: 422,
			selectionError: asked.refusal.say,
		});

	const excluded = await excludeSelectionRows(
		c.env.DB,
		{
			all: selection.all,
			set,
			ticks: selection.ticks,
			ids,
		},
		actor(c),
	);

	// A payment linked to a bill counts whatever its exclusion (spec §8.5), so the message says so, as
	// the edit panel's does.
	// Bills and planned expenses share one count and one sentence; the noun names the kinds that are there.
	const { paying, bills, plans } = await payingCounts(c.env.DB, excluded);

	const stillCounts = stillCountsSentence(
		excluded.length,
		paying,
		bills && plans
			? "bill or a planned expense"
			: plans
				? "planned expense"
				: "bill",
	);

	return finishSelection(
		c,
		today,
		back,
		`Excluded ${excluded.length} ${excluded.length === 1 ? "transaction" : "transactions"}.${stillCounts}`,
	);
});
