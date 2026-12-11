import { type Context, Hono } from "hono";
import { householdTimeZone, householdToday, todayIn } from "../../dates";
import { readAiSwitches } from "../../db/ai-switches";
import { categoryNames, settingsCategories } from "../../db/categories";
import {
	addCategoryStatements,
	archiveCategoryStatements,
	decideCategory,
	moveCategoryStatements,
	renameCategoryStatements,
	restoreCategoryStatements,
	saveNamedCategory,
} from "../../db/category-saves";
import { isUniqueViolation } from "../../db/errors";
import { merchantRules } from "../../db/merchant-rules";
import {
	type NeverSuggestRule,
	neverSuggestRuleLine,
	neverSuggestRules,
} from "../../db/never-suggest";
import {
	alwaysRuleFacts,
	decideSetting,
	neverSuggestLineFacts,
	removeAlwaysRuleStatements,
	removeNeverSuggestStatements,
} from "../../db/settings-saves";
import { readAtEdge } from "../../edge";
import { rowIdOrZero, textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import {
	addCategory,
	archiveCategory,
	type CategoryFacts,
	moveCategory,
	renameCategory,
	restoreCategory,
} from "../../rules/categories";
import { removeAlwaysRule, removeNeverSuggestLine } from "../../rules/settings";
import {
	type CategoryErrors,
	CategoryId,
	CategoryName,
	MoveDirection,
} from "../../settings/category-form";
import { type App, done, renderPage } from "./pages";

export const categoryRoutes = new Hono<App>();

const ruleFocus = (
	renderedRules: { merchantKey: string }[],
	removedKey: string,
) => {
	const index = renderedRules.findIndex(
		(rule) => rule.merchantKey === removedKey,
	);

	return {
		focusRuleIndex:
			renderedRules.length > 1
				? Math.min(
						index < renderedRules.length - 1 ? index : index - 1,
						renderedRules.length - 2,
					)
				: undefined,
		focusMerchantHeading: renderedRules.length <= 1,
	};
};

/** Settings' rules, with the Always search kept in the address (a Remove without script returns here). */
function rulesAddress(search: string): string {
	return `/settings/rules${search ? `?rules_search=${encodeURIComponent(search)}` : ""}`;
}

categoryRoutes.post("/settings/merchant-rules/remove", async (c) => {
	const form = await c.req.formData();
	const merchantKey = textOf(form.get("merchant"));
	const search = String(form.get("rules_search") ?? "");

	if (!merchantKey) {
		const message = "Choose a merchant to remove.";

		if (c.req.header("HX-Request"))
			c.header("HX-Trigger", hxTrigger({ announce: message }));

		return renderPage(c, "rules", {
			rulesSearch: search,
			merchantRuleError: message,
			status: 400,
		});
	}

	const switches = await readAiSwitches(c.env.DB);
	const before = await merchantRules(c.env.DB, switches.names, search, true);
	const focusRules = before;

	const removedResult = await decideSetting(
		c.env.DB,
		removeAlwaysRule,
		{ merchantKey },
		(db) => alwaysRuleFacts(db, merchantKey),
		removeAlwaysRuleStatements,
	);

	const removed =
		removedResult.ok && removedResult.value.decided.kind === "write"
			? removedResult.value.decided.save.merchant
			: null;

	const view = { rulesSearch: search };

	if (!removed) {
		if (c.req.header("HX-Request"))
			c.header(
				"HX-Trigger",
				hxTrigger({ announce: "Merchant rules list updated." }),
			);

		return renderPage(c, "rules", view);
	}

	const message = `Removed the Always rule for ${removed}`;

	if (c.req.header("HX-Request")) {
		c.header(
			"HX-Trigger",
			hxTrigger({
				toast: { message, type: "success" },
				announce: `Removed ${removed}. ${Math.max(0, before.total - 1)} merchant${before.total === 2 ? "" : "s"} left.`,
			}),
		);

		return renderPage(c, "rules", {
			...view,
			...ruleFocus(focusRules.rules, merchantKey),
		});
	}

	return c.redirect(rulesAddress(search), 303);
});

const removeNeverSuggest = removeNeverSuggestLine<NeverSuggestRule>();

categoryRoutes.post("/settings/never-suggest/remove", async (c) => {
	const form = await c.req.formData();
	// A refused id is 0, which no line has: the rule finds no line, as for a number that is no line's.
	const id = rowIdOrZero(textOf(form.get("id")));
	const merchantKey = String(form.get("merchant_key") ?? "");
	const kind = String(form.get("kind") ?? "");
	const search = String(form.get("rules_search") ?? "");
	const lines = await neverSuggestRules(c.env.DB);

	// A number that is no line's finds no line, so the rule has nothing to do, as for a line already gone.
	const removedResult = await decideSetting(
		c.env.DB,
		removeNeverSuggest,
		{ id },
		(db) => neverSuggestLineFacts(db, { id, merchantKey, kind }),
		removeNeverSuggestStatements,
	);

	const removed =
		removedResult.ok && removedResult.value.decided.kind === "write"
			? { rule: removedResult.value.decided.save.line }
			: null;

	if (!removed) {
		// A line that is already gone: a plain form goes back to the rules, as a Remove that worked does.
		if (!c.req.header("HX-Request"))
			return c.redirect(rulesAddress(search), 303);
		c.header(
			"HX-Trigger",
			hxTrigger({ announce: "Tally's rules list updated." }),
		);

		return renderPage(c, "rules", {
			rulesSearch: search,
			focusNever: lines.length === 0 ? { heading: true } : { index: 0 },
		});
	}

	const message = "Removed. Tally can suggest that again.";

	if (c.req.header("HX-Request")) {
		c.header(
			"HX-Trigger",
			hxTrigger({
				toast: { message, type: "success" },
				announce: `${message} ${neverSuggestRuleLine(removed.rule)} is gone.`,
			}),
		);
		const after = await neverSuggestRules(c.env.DB);
		const keep = new Set(after.map((line) => line.id));
		const index = lines.findIndex((line) => line.id === removed.rule.id);

		const above = lines
			.slice(0, Math.max(index, 0))
			.filter((line) => keep.has(line.id)).length;

		return renderPage(c, "rules", {
			rulesSearch: search,
			focusNever:
				after.length === 0
					? { heading: true }
					: { index: Math.min(above, after.length - 1) },
		});
	}

	return c.redirect(rulesAddress(search), 303);
});

/** The form again, open, with what was typed and why it wasn't saved. */
function retry(
	c: Context<App>,
	open: number | "new",
	form: FormData,
	errors: CategoryErrors,
) {
	return renderPage(c, "categories", {
		open,
		values: { name: textOf(form.get("name")) },
		errors,
		status: 422,
	});
}

/** The database refused a name that differs only in capitals: someone saved it a moment earlier. */
export const nameTaken = (cause: unknown) => isUniqueViolation(cause);

const gone = (c: Context<App>) =>
	renderPage(c, "categories", {
		listError:
			"That category was changed somewhere else. Here's the current list.",
		status: 404,
	});

async function find(c: Context<App>, id: number) {
	const all = await categoryNames(c.env.DB);

	return { all, category: all.find((x) => x.id === id) };
}

/** The typed name, read at the edge (decision 206): the tidied name, or the sentence to show under the field. */
const typedName = (form: FormData) =>
	readAtEdge(CategoryName, textOf(form.get("name")));

categoryRoutes.post("/settings/categories", async (c) => {
	const form = await c.req.formData();
	const typed = typedName(form);

	if (!typed.ok) return retry(c, "new", form, { name: typed.say });

	const res = await decideCategory(
		c.env.DB,
		addCategory,
		{ name: typed.value },
		addCategoryStatements,
		saveNamedCategory,
	);

	// Every refusal of an add is about the name, and is shown under it with the form kept open.
	if (!res.ok) return retry(c, "new", form, { name: res.error.say });

	const { saved } = res.value;
	const id = Number(saved?.[1]?.meta.last_row_id);

	return done(
		c,
		`Added ${typed.value}`,
		`Added ${typed.value}. Set its budget on Home.`,
		{ page: "categories", focus: id, saved: { kind: "category", id } },
	);
});

categoryRoutes.post("/settings/categories/:id{[0-9]+}", async (c) => {
	const id = readAtEdge(CategoryId, c.req.param("id"));

	if (!id.ok) return gone(c);
	const form = await c.req.formData();
	const typed = typedName(form);

	if (!typed.ok) {
		// A category that is no longer in the list has no row to show the sentence on.
		const { category } = await find(c, id.value);

		return category && !category.archived
			? retry(c, id.value, form, { name: typed.say })
			: gone(c);
	}

	const res = await decideCategory(
		c.env.DB,
		renameCategory,
		{ id: id.value, name: typed.value },
		renameCategoryStatements,
		saveNamedCategory,
	);

	if (!res.ok) {
		if (res.error._tag === "CategoryChanged") return gone(c);

		return retry(c, id.value, form, { name: res.error.say });
	}

	return done(c, `Saved ${typed.value}`, `Saved ${typed.value}.`, {
		page: "categories",
		focus: id.value,
		saved: { kind: "category", id: id.value },
	});
});

/** The name of the category a rule was asked about, from the list it decided on. */
const nameIn = (facts: CategoryFacts, id: number) =>
	facts.categories.find((x) => x.id === id)?.name ?? "";

categoryRoutes.post("/settings/categories/:id{[0-9]+}/archive", async (c) => {
	const id = readAtEdge(CategoryId, c.req.param("id"));

	if (!id.ok) return gone(c);
	const today = await householdToday(c.env.DB);

	const res = await decideCategory(
		c.env.DB,
		archiveCategory,
		{ id: id.value, today },
		archiveCategoryStatements,
	);

	if (!res.ok) return gone(c);

	const name = nameIn(res.value.facts, id.value);

	return done(
		c,
		`Archived ${name}`,
		`Archived ${name}. Its transactions keep their category.`,
		// Its row is gone, so focus goes to the Archived list it moved to.
		{ page: "categories", focus: "archived" },
	);
});

categoryRoutes.post("/settings/categories/:id{[0-9]+}/restore", async (c) => {
	const id = readAtEdge(CategoryId, c.req.param("id"));

	if (!id.ok) return gone(c);
	const today = await householdToday(c.env.DB);

	const res = await decideCategory(
		c.env.DB,
		restoreCategory,
		{ id: id.value, today },
		restoreCategoryStatements,
	);

	if (!res.ok) {
		if (res.error._tag === "CategoryChanged") return gone(c);

		return renderPage(c, "categories", {
			restoreError: res.error.say,
			status: 422,
		});
	}

	const name = nameIn(res.value.facts, id.value);

	return done(c, `Restored ${name}`, `Restored ${name}.`, {
		page: "categories",
		focus: id.value,
	});
});

categoryRoutes.post(
	"/settings/categories/:id{[0-9]+}/move/:direction{up|down}",
	async (c) => {
		const id = readAtEdge(CategoryId, c.req.param("id"));
		const direction = readAtEdge(MoveDirection, c.req.param("direction"));

		if (!id.ok || !direction.ok) return gone(c);

		const moved = async (name: string) => {
			const timeZone = await householdTimeZone(c.env.DB);
			const today = todayIn(timeZone);
			const { active } = await settingsCategories(c.env.DB, today.slice(0, 7));
			const position = active.findIndex((x) => x.id === id.value) + 1;

			return done(
				c,
				`Moved ${name}`,
				`Moved ${name} ${direction.value}. It's now ${position} of ${active.length}.`,
				{
					page: "categories",
					open: id.value,
					focus: id.value,
					today,
					timeZone,
				},
			);
		};

		const res = await decideCategory(
			c.env.DB,
			moveCategory,
			{ id: id.value, direction: direction.value },
			moveCategoryStatements,
		);

		if (!res.ok) return gone(c);

		return moved(nameIn(res.value.facts, id.value));
	},
);
