import { Hono } from "hono";
import { householdToday } from "../../dates";
import { numberOfPosted } from "../../edge-kinds";
import {
	filtersToQuery,
	monthFor,
	monthParam,
	pageBefore,
	parseFilters,
} from "../../transactions/filters";
import { NO_SELECTION } from "../../transactions/selection";
import {
	FOCUS_FIRST_TICK,
	FOCUS_SET_CATEGORY,
	FOCUS_SET_CATEGORY_BACK,
} from "../../views/transactions/selection-action-bar";
import { SAVED_TOAST_MS } from "../../views/ui/saved-tick";
import {
	type App,
	FOCUS_ADD_CASH,
	FOCUS_SEARCH,
	isDemo,
	renderList,
	requestedSelection,
	selectionFields,
} from "./shared";

export const list = new Hono<App>();

// Transactions: search and filter every transaction (spec §8, feature 3).
// Cancelling the edit panel asks for ?focus=<id> so focus returns to that row (the pushed URL stays clean).
list.get("/transactions", async (c) => {
	const params = new URL(c.req.url).searchParams;
	const focus = numberOfPosted(params.get("focus"));
	const selecting = params.get("select") === "1";
	const today = await householdToday(c.env.DB);
	const thisMonth = today.slice(0, 7);
	const asked = parseFilters(params, thisMonth, isDemo(c));
	// A search typed into an empty box looks in every month, and emptying the box goes back to this month (#211).
	const before = pageBefore(c.req.header("HX-Current-URL"));
	const month = monthFor(asked, before, thisMonth);
	// Select all's reply ticks the page's rows too: they come as page-ids, since htmx would replace the
	// ids in its own address with the ticks it includes (SelectAllOnPage).
	const selectAll = params.get("focus") === FOCUS_SET_CATEGORY;
	// Every tick is kept, past 100 too: the bar refuses to act on more than 100, but never trims them (#350).
	// A tick to a row that is gone, or is now a split, drops out here, before the address and the list read it (#350).
	// The whole-set link ticks every match again, so its request clears the unticked rows (#321).
	const read = selectionFields(params);

	const selection = selecting
		? await requestedSelection(c.env.DB, read, {
				pageLink: selectAll && !read.all,
				wholeAgain: selectAll && read.all,
			})
		: NO_SELECTION;

	const filters = { ...asked, month };
	// The row a Likely sheet's close names, while its toast can still be up (P119 A, #71). Both times are the server's
	// Date.now(), so the window overstates the toast's real age by the round trip, and the tick can only end early,
	// never late. Don't "fix" this with client time.
	const savedAt = numberOfPosted(params.get("saved-at"));
	const saved = numberOfPosted(params.get("saved"));
	const age = Date.now() - savedAt;

	const savedId =
		c.req.header("HX-Request") === "true" &&
		Number.isInteger(saved) &&
		saved > 0 &&
		Number.isInteger(savedAt) &&
		age >= 0 &&
		age < SAVED_TOAST_MS
			? saved
			: undefined;

	let selectPushBase: string | undefined;

	if (c.req.header("HX-Request") === "true") {
		const named = monthParam(asked, before, month, thisMonth);

		if (selecting) {
			// In Select mode the address is written clean (#350): the filters, and the month it names (set even when that
			// is this month, which filtersToQuery leaves out). renderList adds the settled selection to it (#321).
			const query = new URLSearchParams(filtersToQuery(filters, thisMonth));

			if (named !== null) query.set("month", named);
			selectPushBase = `/transactions${query.size ? `?${query}` : ""}`;
		} else {
			// htmx shows this address, so a reload shows the list it shows: the month it names, and no focus marker.
			// It is written only when the request's own address names a different month (htmx sends the form's month).
			const address = new URL(c.req.url);

			if (named !== address.searchParams.get("month")) {
				address.searchParams.delete("focus");
				address.searchParams.delete("saved");
				address.searchParams.delete("saved-at");

				if (named === null) address.searchParams.delete("month");
				else address.searchParams.set("month", named);
				c.header("HX-Push-Url", `${address.pathname}${address.search}`);
			}
		}
	}

	return renderList(c, today, filters, {
		focusId: Number.isInteger(focus) && focus > 0 ? focus : undefined,
		savedId,
		countFocus: params.get("focus") === "count",
		selecting,
		focusSetCategory:
			selecting &&
			(selectAll || params.get("focus") === FOCUS_SET_CATEGORY_BACK),
		focusAddCash: params.get("focus") === FOCUS_ADD_CASH,
		focusSearch: params.get("focus") === FOCUS_SEARCH,
		focusFirstTick: selecting && params.get("focus") === FOCUS_FIRST_TICK,
		selection,
		selectPushBase,
	});
});
