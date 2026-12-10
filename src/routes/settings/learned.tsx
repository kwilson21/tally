import { Hono } from "hono";
import {
	displayName,
	FORGET_UNDO_MIN_MS,
	loadLearnedLines,
} from "../../db/learned-lines";
import {
	changeLineFacts,
	changeLineStatements,
	decideSetting,
	forgetStatements,
	forgetUndoLeftMs,
	textVersion,
	undoForgetFacts,
	undoForgetStatements,
} from "../../db/settings-saves";
import { readAtEdge } from "../../edge";
import { rowIdOrZero, textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import {
	type ChangeLineWrite,
	changeLine,
	forgetLine,
	undoForget,
} from "../../rules/settings";
import type { Refusal } from "../../rules/terms";
import { CategoryId } from "../../settings/category-form";
import { type App, renderPage } from "./pages";

export const learnedRoutes = new Hono<App>();

learnedRoutes.post("/settings/learned/forget", async (c) => {
	const form = await c.req.formData();
	const text = textOf(form.get("text"));

	if (text === "") {
		const message = "Choose a line to forget.";

		if (c.req.header("HX-Request"))
			c.header("HX-Trigger", hxTrigger({ announce: message }));

		return renderPage(c, "learned", { learnedError: message, status: 400 });
	}

	const line = (await loadLearnedLines(c.env.DB)).find(
		(learned) => learned.cleanedText === text,
	);

	const name = line ? `${line.name} → ${line.categoryName}` : displayName(text);
	const message = `Forgot ${name}. Tally goes back to guessing.`;
	const forgottenAt = Date.now();

	const forgetResult = await decideSetting(
		c.env.DB,
		forgetLine,
		{ text, now: forgottenAt },
		async (db) => ({
			learned: line !== undefined,
			version: await textVersion(db, text),
		}),
		forgetStatements,
	);

	// The Forget's own statement answers with its row's number, which the Undo names.
	// SAFETY: that statement, the second of the batch, ends in RETURNING id, so its first row has an id.
	const id = forgetResult.ok
		? ((forgetResult.value.saved?.[1]?.results[0] as { id: number } | undefined)
				?.id ?? 0)
		: 0;

	if (!c.req.header("HX-Request")) return c.redirect("/settings/learned", 303);
	const left = id > 0 ? forgetUndoLeftMs(forgottenAt, Date.now()) : 0;

	const toast =
		left >= FORGET_UNDO_MIN_MS
			? {
					message,
					type: "success",
					undo: String(id),
					undoExpiresInMs: left,
					undoAction: "/settings/learned/undo",
				}
			: { message, type: "success" };

	c.header("HX-Trigger", hxTrigger({ toast, announce: message }));

	return renderPage(c, "learned");
});

learnedRoutes.post("/settings/learned/undo", async (c) => {
	const form = await c.req.formData();
	const token = textOf(form.get("token"));
	const id = rowIdOrZero(token);

	const undoResult = await decideSetting(
		c.env.DB,
		undoForget,
		{ id, now: Date.now() },
		(db) => undoForgetFacts(db, id),
		undoForgetStatements,
	);

	const refusal = undoResult.ok ? null : undoResult.error;

	if (!c.req.header("HX-Request")) return c.redirect("/settings/learned", 303);

	const toast = refusal
		? { message: refusal.say, type: "error", undoDone: token }
		: {
				message: "Forget undone. Tally has that line back.",
				type: "success",
				undoDone: token,
			};

	c.header("HX-Trigger", hxTrigger({ toast, announce: toast.message }));

	return renderPage(c, "learned");
});

learnedRoutes.post("/settings/learned/change", async (c) => {
	const form = await c.req.formData();
	const text = textOf(form.get("text"));
	const category = readAtEdge(CategoryId, textOf(form.get("category")));
	const htmx = Boolean(c.req.header("HX-Request"));

	const line =
		text === ""
			? undefined
			: (await loadLearnedLines(c.env.DB)).find(
					(learned) => learned.cleanedText === text,
				);

	const refuse = (message: string) => {
		if (htmx) c.header("HX-Trigger", hxTrigger({ announce: message }));

		return renderPage(c, "learned", { learnedError: message, status: 400 });
	};

	// A category that is no category is 0, which no category has: the rule refuses it beside its line.
	const chosen = category.ok ? category.value : 0;

	let answer: { saved: ChangeLineWrite } | { refused: Refusal };

	try {
		const res = await decideSetting(
			c.env.DB,
			changeLine,
			{ text, categoryId: chosen },
			(db) =>
				changeLineFacts(
					db,
					text,
					chosen,
					line ? { name: line.name, vague: line.vague } : null,
				),
			changeLineStatements,
		);

		answer = res.ok
			? res.value.decided.kind === "write"
				? { saved: res.value.decided.save }
				: (() => {
						throw new Error("Change line had nothing to do.");
					})()
			: { refused: res.error };
	} catch {
		const message =
			"Tally couldn't save that rule, so nothing changed. Try again.";

		if (htmx) c.header("HX-Trigger", hxTrigger({ announce: message }));

		return renderPage(c, "learned", { learnedError: message, status: 503 });
	}

	if ("refused" in answer) {
		const { refused } = answer;

		if (refused._tag === "NoCategoryChosen") {
			if (htmx) c.header("HX-Trigger", hxTrigger({ announce: refused.say }));

			return renderPage(c, "learned", {
				learnedChange: { cleanedText: text, error: refused.say },
				status: 400,
			});
		}

		return refuse(
			refused._tag === "LineTooVague" && line
				? `${line.name} covers more than one kind of purchase, so a rule can't be made for it.`
				: refused.say,
		);
	}

	if (!htmx) return c.redirect("/settings/learned", 303);
	const message = `${answer.saved.lineName} now goes to ${answer.saved.categoryName} every time.`;
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message, type: "success" }, announce: message }),
	);

	return renderPage(c, "learned");
});
