import { type Context, Hono } from "hono";
import { householdToday } from "../../dates";
import { activeCategories } from "../../db/active-categories";
import { householdPeopleList } from "../../db/household-people";
import { dontUse } from "../../db/lookup-saves";
import {
	type RefundPurchase,
	refundPurchases,
	type TransactionDetail,
} from "../../db/transactions";
import { numberOfPosted, textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { centsToAmount } from "../../money";
import { dontUseReply } from "../../rules/lookups";
import { type Edit, postedCredit, safeBack } from "../../transactions/edit";
import { parseFilters } from "../../transactions/filters";
import {
	type Category,
	CategoryChoice,
	countsWithPurchase,
	EditSheet,
	linkedPurchases,
} from "../../views/transactions/edit-panel";
import {
	cashValuesOf,
	noteLeftAloneOf,
	offeredNamePick,
	postedValues,
	savePanel,
} from "./panel";
import {
	type App,
	asksFromThisPage,
	isDemo,
	jevAnswersCategories,
	listHref,
	postedRefundOf,
	postedRuleCategoryName,
	postedRuleNamed,
	renderList,
	ruleMatches,
	transactionAt,
} from "./shared";

export const edit = new Hono<App>();

// The edit panel over the list. A real URL: reloading or sharing it keeps the list's filters.
edit.get("/transactions/:id{[0-9]+}", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();
	const today = await householdToday(c.env.DB);
	const thisMonth = today.slice(0, 7);

	const filters = parseFilters(
		new URL(c.req.url).searchParams,
		thisMonth,
		isDemo(c),
	);

	const back = listHref(filters, thisMonth);

	const values: Edit = {
		categoryId: tx.categoryId,
		alwaysForMerchant: ruleMatches(tx),
		alwaysWas: ruleMatches(tx),
		merchantRuleWas: tx.merchantRuleCategoryId,
		// Nothing is typed yet: "Type your own" starts empty (decision 101).
		displayName: null,
		note: tx.note,
		excluded: tx.excluded,
		excludedWas: tx.excluded,
		income: tx.income,
		incomeWas: tx.income,
		creditReviewed: tx.creditReviewedByUser,
		creditReviewedWas: tx.creditReviewedByUser,
		refundOfId: tx.refundOfId ?? null,
		kind: tx.kind,
		forPersonId: tx.forPersonId,
	};

	const people = await householdPeopleList(c.env.DB);

	const refunds = await refundPurchases(c.env.DB, tx);
	const jevCategories = await jevAnswersCategories(c);

	return renderList(c, today, filters, {
		sheet: (categories, today) => (
			<EditSheet
				tx={tx}
				back={back}
				categories={categories}
				people={people}
				values={values}
				cashValues={
					tx.accountType === "cash" && tx.parentId === null
						? { date: tx.date, amount: centsToAmount(tx.amountCents) }
						: undefined
				}
				refunds={refunds}
				today={today}
				still={asksFromThisPage(c)}
				jevCategories={jevCategories}
			/>
		),
	});
});

/**
 * The category part as a posted form leaves it: the pick the person made kept, the rule tick as they set it, and the
 * merchant rule named by its category. The lock route answers with it.
 */
async function categoryChoiceFrom(
	c: Context<App>,
	tx: TransactionDetail,
	form: FormData,
	categories: Category[],
	locked: RefundPurchase | undefined,
) {
	// A locked choice is disabled, so the browser posts none of its radios: it carries the last pick in hidden
	// fields (CategoryChoice), and the row's own category is drawn only when nothing is posted.
	const posted = form.get("category");

	// The rule the panel was drawn with, named by its category: the posted id is a number, not a name.
	const ruleName =
		form.get("always_was") === "1"
			? ((await postedRuleCategoryName(
					c.env.DB,
					numberOfPosted(form.get("rule_category_was")) || null,
				)) ??
				tx.merchantRuleCategoryName ??
				undefined)
			: undefined;

	return (
		<CategoryChoice
			tx={tx}
			categories={categories}
			values={{
				categoryId:
					posted === null ? tx.categoryId : numberOfPosted(posted) || null,
				newCategory: posted === "new",
				newCategoryName: textOf(form.get("new_category_name")),
			}}
			purchase={locked}
			back={safeBack(form.get("back")?.toString())}
			rule={
				tx.refundOfId == null
					? { checked: form.get("always") === "1", ruleCategory: ruleName }
					: undefined
			}
		/>
	);
}

/**
 * A linked credit's category choice, drawn again as its Count as income or Reviewed toggle changes (decision 99): the
 * purchase's category while the credit counts with it, open otherwise. The reply is the choice alone, so the toggle
 * keeps focus, and the lock is announced in words.
 */
edit.post("/transactions/:id{[0-9]+}/category/lock", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();
	const form = await c.req.formData();

	const { linked, locked } = linkedPurchases(
		tx,
		{ refundOfId: postedRefundOf(tx, form), ...postedCredit(form) },
		await refundPurchases(c.env.DB, tx),
	);

	const categories = await activeCategories(c.env.DB);

	if (linked)
		c.header(
			"HX-Trigger",
			hxTrigger({
				announce: locked
					? countsWithPurchase(locked, categories, tx.date)
					: "Pick a category.",
			}),
		);

	return c.html(await categoryChoiceFrom(c, tx, form, categories, locked));
});

// "Don't use this" on a store's lookup line in the edit panel (#988, P146 B). The panel stays open and is drawn again with no
// guess line: its Category part takes focus, since it is not a control, and its heading and Name row are swapped out of band,
// so a withdrawn name leaves them too (#1191). Without JavaScript the press is a plain redirect back to the panel. A store with
// several lookup texts keeps the lines of its other texts; the toast names the store. The store's name and the line are never logged.
edit.post("/transactions/:id{[0-9]+}/lookup-line/dont-use", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());

	const asked = await dontUse(c.env.DB, tx.id);

	const reply = dontUseReply(tx.storeName, asked);

	if (!c.req.header("HX-Request")) {
		const query = back.includes("?") ? back.slice(back.indexOf("?")) : "";

		return c.redirect(`/transactions/${tx.id}${query}`, 303);
	}

	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: { message: reply.message, type: reply.type },
			announce: reply.message,
		}),
	);

	// The sheet as the panel now stands (#1191): drawn from the row as it is after the press and from the form as it was
	// posted, the way a save's 422 draws it, so the answer's Category part keeps the person's picks and notes.
	const after = (await transactionAt(c)) ?? tx;
	const today = await householdToday(c.env.DB);

	const values = postedValues(after, form, {
		category: form.get("category"),
		newCategoryName: textOf(form.get("new_category_name")),
		refundOfId: postedRefundOf(after, form),
		noteLeftAlone: noteLeftAloneOf(form),
	});

	const pick = offeredNamePick(form, after.nameChoices.names);

	const postedRule = await postedRuleNamed(c.env.DB, values);

	return c.html(
		<EditSheet
			tx={after}
			back={back}
			categories={await activeCategories(c.env.DB)}
			people={await householdPeopleList(c.env.DB)}
			values={values}
			refunds={await refundPurchases(c.env.DB, after)}
			today={today}
			namePick={pick || null}
			nameWas={form.get("merchant_was")?.toString() ?? null}
			nameScope={form.get("name_scope") === "all" ? "all" : "one"}
			jevCategories={await jevAnswersCategories(c)}
			ruleCategoryName={postedRule}
			cashValues={cashValuesOf(after, form)}
			focusCategory
		/>,
	);
});

// Saving the edit panel. htmx gets the updated list back with a toast; plain browsers are redirected to it.
edit.post("/transactions/:id{[0-9]+}", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();

	return savePanel(c, tx, await c.req.formData());
});
