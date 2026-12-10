import { type Context, Hono } from "hono";
import { actor } from "../../actor";
import { askAgainLeftOut, leftOutSentence } from "../../categorize-pending";
import { householdToday } from "../../dates";
import {
	createFromSuggestion,
	decideDismiss,
} from "../../db/category-suggestions";
import { startResortFor } from "../../db/resort-start";
import { readAtEdge } from "../../edge";
import { CardPlace, rowIdOf, rowIdsOf, textOf } from "../../edge-kinds";
import { MERCHANT_KEY_MAX } from "../../limits";
import { STARTED_ANNOUNCEMENT } from "../../resort-toast";
import { dismissNewCategory } from "../../rules/suggestions";
import { tidyName } from "../../transactions/tidy-name";
import {
	askedStores,
	CHANGED_SUGGESTION,
	neverSuggestedMessage,
	writeNeverSuggest,
} from "../suggestions";
import { type App, done, renderPage } from "./pages";

export const suggestionRoutes = new Hono<App>();

/** The categories page with the changed-suggestion list, at 404: a suggestion that is gone, or an id that is no row id. */
const changedSuggestion = (c: Context<App>) =>
	renderPage(c, "categories", {
		listError: CHANGED_SUGGESTION,
		status: 404,
	});

suggestionRoutes.post("/settings/suggestions/:id{[0-9]+}/create", async (c) => {
	const id = rowIdOf(c.req.param("id"));

	// An id that is no row id is no suggestion: the changed list answers, before anything is read or written.
	if (id === undefined) return changedSuggestion(c);
	const form = await c.req.formData();

	const ids = rowIdsOf(form.getAll("ids"));
	const shown = rowIdsOf(form.getAll("shown"));

	const notes = Object.fromEntries(
		shown.map((tx) => [tx, textOf(form.get(`note_${tx}`))]),
	);

	const result = await createFromSuggestion(
		c.env.DB,
		id,
		{ ticked: ids, shown, notes },
		actor(c),
	);

	if (!result.ok) {
		const current = await renderPage(
			c,
			"categories",
			result.reason === "gone"
				? {
						listError: CHANGED_SUGGESTION,
						status: 404,
					}
				: {
						suggestionError: result.error,
						suggestionValues: { id, ticked: ids, notes },
						status: 422,
					},
		);

		return current;
	}

	await askAgainLeftOut(c.env, result.leftOut, (work) =>
		c.executionCtx.waitUntil(work),
	);
	// Only a new category starts the re-check (decision 157): an Add to or a Restore changes nothing the run would sort.
	const created = !result.attached && !result.restored;
	const [filedId] = result.filed;

	const rechecking =
		created && filedId !== undefined
			? await startResortFor(c.env, c.env.DB, {
					filedId,
					excludeIds: [...result.leftOut, ...result.filed],
				})
			: null;

	const count = result.moved;
	const transactions = `${count} transaction${count === 1 ? "" : "s"}`;

	const message = result.restored
		? `Restored ${result.name} with ${transactions}`
		: result.attached
			? `Added ${transactions} to ${result.name}`
			: `Created ${result.name} with ${transactions}`;

	const left = leftOutSentence(result.leftOut.length);
	const started = rechecking ? ` ${STARTED_ANNOUNCEMENT}` : "";

	return done(c, message, `${message}.${left ? ` ${left}` : ""}${started}`, {
		page: "categories",
	});
});

async function answerQuestion(c: Context<App>, id: number, form: FormData) {
	const answer = form.get("answer")?.toString() ?? "";

	// Each store once, however often the form repeats it (#440).
	const stores = [
		...new Set(
			form
				.getAll("store")
				.map((store) => textOf(store))
				.filter(
					(store) => store.length > 0 && store.length <= MERCHANT_KEY_MAX,
				),
		),
	];

	const stale = () => changedSuggestion(c);

	if (
		form.get("id")?.toString() !== `new-${id}` ||
		form.get("kind")?.toString() !== "new_category" ||
		stores.length === 0
	)
		return stale();

	if (answer === "ask_not_now")
		return done(c, "Kept it as it is.", "Kept it as it is.", {
			page: "categories",
		});

	if (answer !== "ask_yes") return stale();

	const labels = await writeNeverSuggest(c.env.DB, {
		kind: "new_category",
		itemId: id,
		stores,
		today: await householdToday(c.env.DB),
	});

	if (labels === null) return stale();
	const message = neverSuggestedMessage("new_category", labels);

	return done(c, message, message, { page: "categories" });
}

suggestionRoutes.post(
	"/settings/suggestions/:id{[0-9]+}/dismiss",
	async (c) => {
		const db = c.env.DB;
		const id = rowIdOf(c.req.param("id"));
		const form = await c.req.formData();

		if (form.get("answer")) return answerQuestion(c, id ?? 0, form);

		if (id === undefined) return changedSuggestion(c);

		const dismissResult = await decideDismiss(db, dismissNewCategory, {
			suggestionId: id,
		});

		if (!dismissResult.ok) return changedSuggestion(c);
		const result = dismissResult.value;
		const name = tidyName(result.name);
		const stores = await askedStores(db, id);
		const placed = readAtEdge(CardPlace, textOf(form.get("place")));
		const place = placed.ok ? placed.value : undefined;

		if (stores.length > 0)
			return renderPage(c, "categories", {
				ask: { suggestionId: id, id: `new-${id}`, name, stores, place },
			});
		const message = `Tally won't suggest ${name} again.`;

		return done(c, message, message, { page: "categories" });
	},
);
