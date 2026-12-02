import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { actor } from "../actor";
import { addressOf } from "../address";
import { MAX_CENTS_PER_AMOUNT } from "../budget";
import { householdToday, monthName, monthsBefore, shortDay } from "../dates";
import { runWith } from "../db/database";
import {
	addPlanStatements,
	decideDeletePlan,
	decideEditPlan,
	decideLinkPayment,
	decideMovePlan,
	decidePlan,
	decideRestorePlan,
	decideUnlinkPayment,
} from "../db/plan-saves";
import {
	loadPlan,
	type PlannedExpense,
	planPaymentCandidates,
} from "../db/planned-expenses";
import { readAtEdge, readText } from "../edge";
import { RowId, Token, textOf } from "../edge-kinds";
import { hxTrigger } from "../htmx";
import { PLAN_NAME_MAX } from "../limits";
import { centsToAmount, formatCents, toCents } from "../money";
import {
	addPlan,
	deletePlan as deletePlanRule,
	editPlan,
	linkPayment,
	movePlan,
	type PlanFields,
	PlanGone,
	PlanMovedOrPaid,
	PlanUndoExpired,
	restorePlan,
	unlinkPayment,
} from "../rules/plans";
import { UNDO_MS, undoWords } from "../undo";
import { sheetAttrs } from "../views/bottom-sheet";
import { Button } from "../views/button";
import { Layout } from "../views/layout";
import {
	type PlanMonthOption,
	PlanPaymentPicker,
	PlanSheet,
	type PlanValues,
} from "../views/planned-expense";
import { page as billsPage } from "./bills";

type App = { Bindings: Env };

export const plans = new Hono<App>();

/** The months a plan can be set aside in: this month and the next eleven, plus the plan's own month when earlier. */
function monthOptions(current: string, own?: string): PlanMonthOption[] {
	const months = own && own < current ? [own] : [];

	for (let i = 0; i < 12; i++) months.push(monthsBefore(current, -i));

	return months.map((month) => ({
		value: month,
		label: `${monthName(month)} ${month.slice(0, 4)}`,
	}));
}

/** Sets the toast on a Bills response, and its announcement (which defaults to the toast's words). */
/** True for a posted value that is text (a file part is not text). */
function isText(value: unknown): value is string {
	return typeof value === "string";
}

/** The plan's id from the address, or undefined when it is not a row id: the route answers 404 before it reads or writes. */
function planIdOf(c: Context<App>): number | undefined {
	const read = readAtEdge(RowId, c.req.param("id"));

	return read.ok ? read.value : undefined;
}

/** A toast's words and kind, and the undo its delete or restore offers (the keys the toast listener reads). */
type Toast = {
	message: string;
	type: string;
	undo?: string;
	undoExpiresInMs?: number;
	undoAction?: string;
	undoDone?: string;
};

function withToast(response: Response, toast: Toast, announce = toast.message) {
	response.headers.set("HX-Trigger", hxTrigger({ toast, announce }));

	return response;
}

/** Bills' page as a plan's answer, whose address is Bills' (as a bill's answer sets it, #87). */
function atBills(response: Response) {
	response.headers.set("HX-Push-Url", "/bills");

	return response;
}

/** Bills' page with a plan's sheet over it. */
async function sheetPage(
	c: Context<App>,
	options: {
		plan?: PlannedExpense;
		values?: PlanValues;
		errors?: Record<string, string>;
		deleteConfirm?: boolean;
		/** Opened from the plan's own page, so the sheet closes back there (`opener=plan`). */
		opener?: boolean;
	},
	today: string,
) {
	const month = today.slice(0, 7);
	const { plan, errors = {}, deleteConfirm = false, opener = false } = options;

	const values: PlanValues =
		options.values ??
		(plan
			? {
					name: plan.name,
					amount: centsToAmount(plan.amountCents),
					month: plan.month,
				}
			: { name: "", amount: "", month });

	const paidBy =
		plan?.transactionId && plan.paidDate && plan.paidAmountCents != null
			? {
					name: plan.paidName ?? "Payment",
					date: shortDay(plan.paidDate, today),
					amountCents: plan.paidAmountCents,
				}
			: undefined;

	const sheet = (
		<PlanSheet
			plan={plan}
			values={values}
			months={monthOptions(month, plan?.month)}
			errors={errors}
			paidBy={paidBy}
			deleteConfirm={deleteConfirm}
			opener={opener}
		/>
	);

	// Opened from the plan's own page, the sheet stays over that page, so a redraw keeps the page under it.
	if (opener && plan)
		return planPage(c, plan.id, undefined, false, false, sheet);

	return billsPage(c, { plan: sheet }, today);
}

/** The form a plan's sheet posts: each field is text, or a file part when someone posts one. */
type PlanFormFields = {
	[field: string]: string | File | (string | File)[] | undefined;
};

/** A plan's name, already trimmed: a name is said, and at most PLAN_NAME_MAX characters (at the edge, #1006). */
const PlanName = Schema.String.pipe(
	Schema.decodeTo(Schema.String, {
		decode: readText<string>((text) => {
			if (text === "") return { say: "Say what it's for." };

			return text.length > PLAN_NAME_MAX
				? { say: `Keep the name under ${PLAN_NAME_MAX} characters.` }
				: { value: text };
		}),
		encode: SchemaGetter.passthrough(),
	}),
);

/** A plan's amount as integer cents: toCents's dollars, above $0 and small enough to hold in cents (at the edge). */
const PlanAmount = Schema.String.pipe(
	Schema.decodeTo(Schema.Number, {
		decode: readText<number>((text) => {
			let cents = 0;

			try {
				cents = toCents(text);
			} catch {
				return { say: "Enter an amount greater than $0." };
			}

			if (!Number.isSafeInteger(cents) || cents > MAX_CENTS_PER_AMOUNT)
				return { say: "Enter a smaller amount in dollars and cents." };

			return cents > 0
				? { value: cents }
				: { say: "Enter an amount greater than $0." };
		}),
		encode: SchemaGetter.transform((cents: number) => (cents / 100).toFixed(2)),
	}),
);

/** A month the sheet offers, one of `offered` (at the edge): the list depends on the household's today, so it is passed in. */
const planMonth = (offered: readonly string[]) =>
	Schema.String.pipe(
		Schema.decodeTo(Schema.String, {
			decode: readText<string>((text) =>
				offered.includes(text) ? { value: text } : { say: "Choose a month." },
			),
			encode: SchemaGetter.passthrough(),
		}),
	);

/**
 * The fields a plan's sheet sends, checked before the write: a name, an amount above $0, and a month on offer. `own` is
 * the plan's own month when it is being saved: an earlier one stays on offer, as it is on its sheet. A new plan has none,
 * so only this month to the next eleven can be chosen. Every wrong field is reported at once, and the values echo back.
 */
function planForm(form: PlanFormFields, month: string, own?: string) {
	const values: PlanValues = {
		name: textOf(form.name).trim(),
		amount: String(form.amount ?? "").trim(),
		month: String(form.month ?? "").trim(),
	};

	const errors: Record<string, string> = {};
	const name = readAtEdge(PlanName, values.name);
	const amount = readAtEdge(PlanAmount, values.amount);

	const offered = readAtEdge(
		planMonth(monthOptions(month, own).map((option) => option.value)),
		values.month,
	);

	if (!name.ok) errors.name = name.say;

	if (!amount.ok) errors.amount = amount.say;

	if (!offered.ok) errors.month = offered.say;

	return {
		values,
		errors,
		fields: {
			name: values.name,
			amountCents: amount.ok ? amount.value : 0,
			month: values.month,
		} satisfies PlanFields,
	};
}

// Specific paths first: /plans/new and /plans/undo-delete are not plan ids.
plans.get("/plans/new", async (c) => {
	const today = await householdToday(c.env.DB);

	return sheetPage(
		c,
		{ values: { name: "", amount: "", month: today.slice(0, 7) } },
		today,
	);
});

plans.post("/plans", async (c) => {
	const today = await householdToday(c.env.DB);

	const { values, errors, fields } = planForm(
		await c.req.parseBody(),
		today.slice(0, 7),
	);

	if (Object.keys(errors).length > 0)
		return sheetPage(c, { values, errors }, today);
	await runWith(
		c.env.DB,
		decidePlan(
			addPlan,
			{ ...fields, who: actor(c) },
			async () => null,
			addPlanStatements,
		),
	);

	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);

	return withToast(atBills(await billsPage(c, undefined, today)), {
		message: `Planned ${fields.name}, ${formatCents(fields.amountCents)}.`,
		type: "success",
	});
});

plans.post("/plans/undo-delete", async (c) => {
	const form = await c.req.parseBody();
	const posted = isText(form.token) ? form.token : undefined;
	const read = readAtEdge(Token, posted);

	// A token that is not one of Tally's names no held delete, so the rule refuses it as it refuses one that expired.
	const restored = read.ok
		? await runWith(
				c.env.DB,
				decideRestorePlan(restorePlan, {
					token: read.value,
					now: Date.now(),
				}).pipe(
					Effect.map(({ decided }) => Option.getOrNull(decided)),
					Effect.catchTag("PlanUndoExpired", () => Effect.succeed(null)),
				),
			)
		: null;

	const today = await householdToday(c.env.DB);

	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);

	// Every answer ends the Undo toast it answers, so undoDone names its token as it was posted (toast.js).
	return withToast(
		atBills(await billsPage(c, undefined, today)),
		restored
			? {
					message: `Restored ${restored.name}.${restored.unlinked ? " Its payment is no longer linked." : ""}`,
					type: "success",
					undoDone: posted,
				}
			: {
					message: new PlanUndoExpired().say,
					type: "error",
					undoDone: posted,
				},
	);
});

plans.get("/plans/:id/edit", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();

	return sheetPage(
		c,
		{ plan, opener: c.req.query("opener") === "plan" },
		await householdToday(c.env.DB),
	);
});

plans.get("/plans/:id/delete", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();

	return sheetPage(
		c,
		{
			plan,
			deleteConfirm: true,
			opener: c.req.query("opener") === "plan",
		},
		await householdToday(c.env.DB),
	);
});

/**
 * A plan's own page, where its payment is linked (P101). `focusEditPlan` and `focusLinkHeading` take focus when the page is
 * drawn: Edit planned expense after its sheet's save, the Link a payment heading after an Unlink that changed nothing (#87).
 * `sheet` is a plan's sheet drawn over the page (#87); the sheet takes focus, so neither of those focuses applies then.
 * `error` is a refused link's words: the picker shows them while the plan is unpaid, and the paid page above its Unlink (#623).
 */
async function planPage(
	c: Context<App>,
	id: number,
	error?: string,
	focusEditPlan = false,
	focusLinkHeading = false,
	sheet?: Child,
) {
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();
	const today = await householdToday(c.env.DB);

	const candidates = plan.transactionId
		? []
		: await planPaymentCandidates(c.env.DB, plan);

	return c.html(
		<Layout
			title={`${plan.name} · Tally`}
			active="bills"
			demo={c.env.DEMO === "true"}
			currentPath={addressOf(c)}
		>
			<div class="max-w-2xl">
				<a href="/bills" class="inline-flex min-h-11 items-center text-accent">
					Bills
				</a>
				<h1 class="font-serif text-5xl font-semibold tracking-tight">
					{plan.name}
				</h1>
				<p class="text-lg">
					{formatCents(plan.amountCents)} ·{" "}
					{plan.transactionId
						? `Paid ${shortDay(plan.paidDate ?? today, today)}`
						: `Set aside for ${monthName(plan.month)}`}
				</p>
				{plan.transactionId ? (
					<>
						{error && (
							<p role="alert" class="mt-2 text-over">
								{error}
							</p>
						)}
						<form
							method="post"
							action={`/plans/${plan.id}/unlink`}
							hx-post={`/plans/${plan.id}/unlink`}
							hx-target="body"
							hx-swap="outerHTML"
							class="mt-6 flex items-center justify-between gap-3 border-t border-rule pt-4"
						>
							<input type="hidden" name="from" value="plan" />
							<p>
								Paid by {plan.paidName} ·{" "}
								{shortDay(plan.paidDate ?? today, today)} ·{" "}
								{formatCents(plan.paidAmountCents ?? 0)}
							</p>
							<Button kind="secondary" type="submit">
								Unlink
							</Button>
						</form>
					</>
				) : (
					<PlanPaymentPicker
						planId={plan.id}
						name={plan.name}
						amountCents={plan.amountCents}
						error={error}
						focusHeading={focusLinkHeading && !sheet}
						candidates={candidates.map((candidate) => ({
							id: candidate.id,
							date: candidate.date,
							dateLabel: shortDay(candidate.date, today),
							amountCents: candidate.amountCents,
							displayName: candidate.displayName,
							excluded: candidate.excluded,
						}))}
					/>
				)}
				<div class="mt-3">
					<Button
						id="edit-plan"
						kind="secondary"
						href={`/plans/${plan.id}/edit?opener=plan`}
						autofocus={
							!sheet && (focusEditPlan || c.req.query("focus") === "edit-plan")
						}
						{...sheetAttrs(`/plans/${plan.id}/edit?opener=plan`)}
					>
						Edit planned expense
					</Button>
				</div>
				<div id="sheet">{sheet}</div>
			</div>
		</Layout>,
	);
}

plans.get("/plans/:id", (c) => {
	const id = planIdOf(c);

	return id === undefined ? c.notFound() : planPage(c, id);
});

plans.post("/plans/:id/link", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();
	const posted = (await c.req.parseBody()).transaction_id;
	// A payment's id is plain digits; any other text, or a file, is refused as 0 is, by the rule's own sentence.
	const payment = readAtEdge(RowId, isText(posted) ? posted : undefined);

	// The rule says why a link is refused, in the bill side's words (decision 82). A plan paid by the time its link is
	// sent says so first, as a paid bill month does (#623), and the page names the plan.
	const refusal = await runWith(
		c.env.DB,
		decideLinkPayment(linkPayment, {
			id,
			transactionId: payment.ok ? payment.value : 0,
		}).pipe(
			Effect.as(null),
			Effect.catchTag("PlanAlreadyPaid", () =>
				Effect.succeed({
					_tag: "paid" as const,
					say: `${plan.name} is already paid.`,
				}),
			),
			Effect.catch((refused) => Effect.succeed(refused)),
		),
	);

	if (refusal?._tag === "PlanGone") return c.notFound();

	if (refusal) return planPage(c, id, refusal.say);

	// Linking stays on the plan's page, which now shows it paid (decision 101), as the bill page's link does.
	if (!c.req.header("HX-Request")) return c.redirect(`/plans/${id}`, 303);

	return withToast(await planPage(c, id), {
		message: "Payment linked",
		type: "success",
	});
});

plans.post("/plans/:id/unlink", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();
	// The plan's own page and its sheet both unlink, and each answers with the view it came from (decision 101), as Link does.
	const form = await c.req.parseBody();
	const onPage = form.from === "plan";
	// The sheet's own form carries the opener, so its redrawn sheet still closes to the plan's page.
	const opener = form.opener === "plan";

	// A stale sheet's second Unlink finds the plan unpaid already, and the rule has nothing to do.
	const unlinked = await runWith(
		c.env.DB,
		decideUnlinkPayment(unlinkPayment, { id }).pipe(
			Effect.map(({ decided }) => Option.isSome(decided)),
			Effect.catchTag("PlanGone", () => Effect.succeed(false)),
		),
	);

	const today = await householdToday(c.env.DB);

	if (!c.req.header("HX-Request"))
		return c.redirect(onPage ? `/plans/${id}` : "/bills", 303);
	const toast = { message: "Payment unlinked", type: "success" };

	// A stale sheet's second Unlink finds the plan unpaid already: the redrawn page shows it, and no toast claims an unlink.
	// With no toast to say so, the page takes focus on its Link a payment heading instead.
	if (onPage) {
		const page = await planPage(c, id, undefined, false, !unlinked);

		return unlinked ? withToast(page, toast) : page;
	}

	// On the sheet, which stays open on the plan, now unpaid.
	const fresh = (await loadPlan(c.env.DB, id)) ?? plan;
	const sheet = await sheetPage(c, { plan: fresh, opener }, today);

	return unlinked ? withToast(sheet, toast) : sheet;
});

plans.post("/plans/:id/move", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const today = await householdToday(c.env.DB);
	const month = today.slice(0, 7);
	const plan = await loadPlan(c.env.DB, id);

	const moved = await runWith(
		c.env.DB,
		decideMovePlan(movePlan, { id, toMonth: month }).pipe(
			Effect.as(true),
			Effect.catchTag("PlanMovedOrPaid", () => Effect.succeed(false)),
		),
	);

	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);

	return withToast(
		atBills(await billsPage(c, undefined, today)),
		moved && plan
			? {
					message: `Moved ${plan.name} to ${monthName(month)}.`,
					type: "success",
				}
			: {
					message: new PlanMovedOrPaid().say,
					type: "error",
				},
	);
});

/** The answer for a plan that is gone when a person acts on it (a delete, or a save that finds it deleted). */
const PLAN_GONE = new PlanGone().say;

/** Deletes a plan, and offers Undo for ten seconds (decision 101), like a cash entry. */
async function deletePlan(c: Context<App>, verb: "Deleted" | "Dropped") {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();
	// The Undo's token and the time are made here and handed to the rule (decision 195).
	const token = crypto.randomUUID();

	const held = await runWith(
		c.env.DB,
		decideDeletePlan(deletePlanRule, { id, token, now: Date.now() }).pipe(
			Effect.as(true),
			Effect.catchTag("PlanGone", () => Effect.succeed(false)),
		),
	);

	const today = await householdToday(c.env.DB);

	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);
	const deleted = `${verb} ${plan.name}, ${formatCents(plan.amountCents)}.`;
	const response = atBills(await billsPage(c, undefined, today));

	if (!held) {
		return withToast(response, {
			message: PLAN_GONE,
			type: "error",
		});
	}

	// The announcement names the Undo's window, as the cash delete's does (#342).
	return withToast(
		response,
		{
			message: deleted,
			type: "success",
			undo: token,
			undoExpiresInMs: UNDO_MS,
			undoAction: "/plans/undo-delete",
		},
		undoWords(deleted),
	);
}

plans.post("/plans/:id/delete", (c) => deletePlan(c, "Deleted"));

// The Band's Drop: the answer deletes the plan, through the same Undo as a Delete.
plans.post("/plans/:id/drop", (c) => deletePlan(c, "Dropped"));

plans.post("/plans/:id", async (c) => {
	const id = planIdOf(c);

	if (id === undefined) return c.notFound();
	const plan = await loadPlan(c.env.DB, id);

	if (!plan) return c.notFound();
	const today = await householdToday(c.env.DB);
	const form = await c.req.parseBody();
	// A save from the plan's own page (Edit planned expense) answers with that page, as the sheet's close returns there (#87).
	const opener = form.opener === "plan";

	const { values, errors, fields } = planForm(
		form,
		today.slice(0, 7),
		plan.month,
	);

	if (Object.keys(errors).length > 0)
		return sheetPage(c, { plan, values, errors, opener }, today);

	// Deleted after this handler read it: the rule refuses, and the answer is the gone one a delete gives (#202).
	const { saved, unlinked } = await runWith(
		c.env.DB,
		decideEditPlan(editPlan, { id, fields }).pipe(
			Effect.map(({ decided }) => ({
				saved: true,
				unlinked: Option.getOrUndefined(decided)?.unlinked ?? false,
			})),
			Effect.catchTag("PlanGone", () =>
				Effect.succeed({ saved: false, unlinked: false }),
			),
		),
	);

	// Deleted after this save read it: the answer is the gone one a delete gives, never "Saved" or the plan's address (#202).
	if (!saved) {
		if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);

		return withToast(atBills(await billsPage(c, undefined, today)), {
			message: PLAN_GONE,
			type: "error",
		});
	}

	const message = `Saved ${fields.name}.${unlinked ? " Its payment is no longer linked." : ""}`;

	if (opener) {
		if (!c.req.header("HX-Request"))
			return c.redirect(`/plans/${id}?focus=edit-plan`, 303);
		const page = await planPage(c, id, undefined, true);
		page.headers.set("HX-Push-Url", `/plans/${id}`);

		return withToast(page, { message, type: "success" });
	}

	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);

	return withToast(atBills(await billsPage(c, undefined, today)), {
		message,
		type: "success",
	});
});
