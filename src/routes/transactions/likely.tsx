import { type Context, Hono } from "hono";
import { actor } from "../../actor";
import { householdToday } from "../../dates";
import { addLikely, likelyStill } from "../../db/likely-transactions";
import {
	listedCategory,
	merchantDisplayName,
	setMerchantRule,
} from "../../db/transactions";
import { numberOfPosted, textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { decided } from "../../rules/terms";
import {
	addLikely as addLikelyRule,
	alwaysUseCategory,
} from "../../rules/transactions";
import { safeBack } from "../../transactions/edit";
import { ruleOfferForTransaction } from "../../transactions/rule-offer";
import { tidyName } from "../../transactions/tidy-name";
import { withFocus } from "../../views/transactions/edit-panel";
import { LikelyAdd } from "../../views/transactions/likely-transactions";
import { type App, filtersFrom, renderList, transactionAt } from "./shared";

export const likely = new Hono<App>();

/** A live category a likely-transactions form names, or null. */
async function liveCategory(db: D1Database, value: string | File | null) {
	const id = numberOfPosted(value);

	if (!Number.isInteger(id) || id <= 0) return null;

	return listedCategory(db, id);
}

// The likely transactions after a new category (decision 76): Add files the ticked ones, and only them.
likely.post("/transactions/:id{[0-9]+}/likely", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);
	const filters = filtersFrom(c, today, back);
	const category = await liveCategory(c.env.DB, form.get("category"));

	// A category archived or renamed since the panel opened moves nothing, as when every ticked row has changed.
	const asked = decided(addLikelyRule.decide({}, { category }));

	const filed =
		asked.kind === "write"
			? await addLikely(c.env.DB, {
					savedId: tx.id,
					categoryId: asked.save.categoryId,
					categoryName: form.get("category_name")?.toString() ?? "",
					ticked: form.getAll("ids").map((value) => numberOfPosted(value)),
					today,
					actor: actor(c),
				})
			: { moved: 0, name: null };

	if (!c.req.header("HX-Request")) return c.redirect(back, 303);

	// Nothing moves when every ticked row changed since the panel opened (addLikely files only the ticked rows
	// the panel's rules still allow). The toast names the category as it is stored, not as the panel showed it.
	const message =
		filed.name === null
			? "Nothing moved: those transactions changed since the panel opened."
			: `Set ${filed.moved} ${filed.moved === 1 ? "transaction" : "transactions"} to ${filed.name}.`;

	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: { message, type: filed.name === null ? "info" : "success" },
			announce: message,
		}),
	);
	c.header("HX-Push-Url", back);

	return renderList(c, today, filters, { focusId: tx.id });
});

// A tick on the likely panel redraws only its Add count, so the number follows the ticks: the ticked rows Add
// would file now, not the six the panel lists.
likely.post("/transactions/:id{[0-9]+}/likely/count", async (c) => {
	const tx = await transactionAt(c);

	if (!tx) return c.notFound();
	const form = await c.req.formData();
	const today = await householdToday(c.env.DB);
	const category = await liveCategory(c.env.DB, form.get("category"));

	if (!category) return c.notFound();

	const count = (
		await likelyStill(c.env.DB, {
			savedId: tx.id,
			categoryId: category.id,
			categoryName: form.get("category_name")?.toString() ?? "",
			today,
			ticked: form.getAll("ids").map((value) => numberOfPosted(value)),
		})
	).length;

	return c.html(<LikelyAdd count={count} categoryName={category.name} />);
});

async function respondToRuleOffer(c: Context<App>, yes: boolean) {
	const form = await c.req.formData();
	const merchantKey = form.get("merchant_key")?.toString() ?? "";
	const categoryId = numberOfPosted(form.get("category"));
	const back = safeBack(form.get("back")?.toString());
	// The row that was saved, when a save named one: its answer returns focus to that row (#87).
	const saved = numberOfPosted(form.get("saved"));
	const savedId = Number.isInteger(saved) && saved > 0 ? saved : undefined;
	// The trip the question was asked about (decision 113): Yes makes the rule only while it still counts as this store's
	// pick of this category and doesn't look mixed, the test that asked the question.
	const trip = numberOfPosted(form.get("trip"));
	const today = await householdToday(c.env.DB);

	const validCategory = await listedCategory(c.env.DB, categoryId);

	const askedName = textOf(form.get("merchant"));

	const displayName = merchantKey
		? await merchantDisplayName(c.env.DB, merchantKey)
		: null;

	const offer =
		yes && validCategory && merchantKey && Number.isInteger(trip) && trip > 0
			? await ruleOfferForTransaction(c.env.DB, trip, categoryId)
			: null;

	// No only says the category was saved; Yes asks the rule, which saves while the question would still be asked.
	const asked = yes
		? decided(
				alwaysUseCategory.decide(
					{ merchantKey, categoryId },
					{
						categoryListed: validCategory !== null,
						offeredFor: offer?.merchantKey ?? null,
					},
				),
			)
		: null;

	const always = asked?.kind === "write" ? asked.save : null;

	const message =
		always && validCategory
			? `Always use ${validCategory.name} for ${askedName || displayName || tidyName(merchantKey)}.`
			: validCategory
				? `Saved as ${validCategory.name}.`
				: "Saved.";

	if (always)
		await setMerchantRule(
			c.env.DB,
			always.merchantKey,
			always.categoryId,
			actor(c),
		);

	if (!c.req.header("HX-Request"))
		return c.redirect(
			savedId === undefined ? back : withFocus(back, savedId),
			303,
		);
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "success" }, announce: message }),
	);
	c.header("HX-Push-Url", back);

	return renderList(c, today, filtersFrom(c, today, back), {
		focusId: savedId,
		focusHeading: savedId === undefined,
	});
}

likely.post("/transactions/rule-offer", (c) => respondToRuleOffer(c, true));

likely.post("/transactions/rule-offer/dismiss", (c) =>
	respondToRuleOffer(c, false),
);
