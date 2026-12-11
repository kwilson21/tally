import { type Context, Hono } from "hono";
import { BIG_BILL_CENTS } from "../../bills/guards";
import { matchBillPayments } from "../../bills/match";
import {
	activateBill,
	type BillFields,
	insertBill,
	updateBill,
} from "../../bills/write";
import { householdToday, isRealDate } from "../../dates";
import {
	activeBillNames,
	deactivateBillInDb,
	hasLinkedPayments,
	isActiveCategory,
	loadBill,
} from "../../db/bills";
import { merchantKeyOfBankText } from "../../db/merchant-key";
import { readAtEdge } from "../../edge";
import { BillAmount, numberOf, textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { formatCents } from "../../money";
import {
	deactivateBill,
	type Frequency,
	nameRepeats,
	reactivateBill,
	type SaveBillFacts,
	type SaveBillRequest,
	saveBill,
	scheduleChanged,
} from "../../rules/bills";
import { decided, everyRefusal } from "../../rules/terms";
import {
	type App,
	alreadyCalled,
	type BigAmount,
	billIdOf,
	isFrequency,
	nameTaken,
	page,
	type Values,
	valuesOf,
} from "./list";
import { billPage } from "./payments";

export const manageBills = new Hono<App>();

manageBills.get("/bills/new", (c) => {
	const q = c.req.query();

	const values = q.name
		? {
				name: q.name,
				amount: q.amount ?? "",
				due_day: q.due_day ?? "",
				frequency: "monthly" as const,
				anchor_month: "1",
				anchor_date: "",
				category_id: q.category_id ?? "",
				merchant_raw_name: q.merchant_raw_name ?? "",
			}
		: undefined;

	return page(c, { values, finding: q.finding || undefined });
});

manageBills.get("/bills/:id", async (c) => {
	const id = billIdOf(c);

	return id === undefined ? c.notFound() : billPage(c, id);
});

manageBills.get("/bills/:id/edit", async (c) => {
	const id = billIdOf(c);
	const bill = id === undefined ? null : await loadBill(c.env.DB, id);

	return bill ? page(c, { bill }) : c.notFound();
});

/** The field a refused change of schedule is said under, and what the sentence says would change. */
function scheduleError(
	from: string,
	to: Frequency,
): [field: string, what: string] {
	if (from !== to) return ["frequency", "how often it's due"];

	if (to === "weekly") return ["due_day", "when it's due"];

	return [to === "biweekly" ? "anchor_date" : "anchor_month", "when it's due"];
}

async function save(c: Context<App>, id?: number) {
	const form = await c.req.parseBody();
	const raw = (name: string) => String(form[name] ?? "").trim();
	// The possible bill a new bill was added from: a redrawn sheet keeps it, so its close still goes there (#87).
	const finding = raw("finding") || undefined;
	const frequency = raw("frequency");

	const values: Values = {
		name: textOf(form.name).trim(),
		amount: raw("amount"),
		due_day: raw(raw("frequency") === "weekly" ? "weekly_day" : "due_day"),
		frequency: isFrequency(frequency) ? frequency : "monthly",
		anchor_month: raw("anchor_month"),
		anchor_date: raw("anchor_date"),
		category_id: raw("category_id"),
		merchant_raw_name: textOf(form.merchant_raw_name).trim(),
	};

	const errors: Record<string, string> = {};
	// The amount is read at the edge: its cents, or the sentence the sheet shows under the field. The cap keeps a bill
	// from holding an occurrence the set-aside refuses (docs/verification.md, "Numbers").
	const amount = readAtEdge(BillAmount, values.amount);
	const cents = amount.ok ? amount.value : 0;

	if (!amount.ok) errors.amount = amount.say;

	const anchorDate = values.anchor_date;
	const validAnchorDate = isRealDate(anchorDate);

	const due =
		values.frequency === "biweekly" && validAnchorDate
			? ((new Date(`${anchorDate}T00:00:00Z`).getUTCDay() + 6) % 7) + 1
			: numberOf(values.due_day);

	// A biweekly bill has no due day field: its weekday comes from its date, so only that date is checked.
	if (
		values.frequency !== "biweekly" &&
		(!Number.isInteger(due) ||
			due < 1 ||
			due > (values.frequency === "weekly" ? 7 : 31))
	)
		errors.due_day =
			values.frequency === "weekly"
				? "Choose a day of the week."
				: "Enter a day from 1 to 31.";

	if (values.frequency === "biweekly" && !validAnchorDate)
		errors.anchor_date = "Choose a date.";

	if (!values.name) errors.name = "Enter a name.";

	if (!values.merchant_raw_name)
		errors.merchant_raw_name = "Enter the bank's text.";

	if (!values.category_id) errors.category_id = "Choose a category.";

	const anchor = numberOf(values.anchor_month);

	if (
		(values.frequency === "yearly" || values.frequency === "quarterly") &&
		(!Number.isInteger(anchor) || anchor < 1 || anchor > 12)
	)
		errors.anchor_month = "Choose a month.";
	// The edge is done: what follows is the rule's (src/rules/bills.ts), asked for every refusal at once, since the
	// form shows all of its errors together.
	const bill = id ? await loadBill(c.env.DB, id) : undefined;

	const yearlyOrQuarterly =
		values.frequency === "yearly" || values.frequency === "quarterly";

	const request: SaveBillRequest = {
		id: id ?? null,
		read: Object.keys(errors).length === 0,
		name: values.name,
		cents: errors.amount ? null : cents,
		confirmedCents: raw("confirm_amount"),
		schedule: {
			frequency: values.frequency,
			dueDay: due,
			anchorMonth: yearlyOrQuarterly ? anchor : null,
			anchorDate: values.frequency === "biweekly" ? anchorDate : null,
		},
		categoryId: numberOf(values.category_id),
		bankText: values.merchant_raw_name,
	};

	const facts: SaveBillFacts = {
		bill: bill ?? null,
		bills: await activeBillNames(c.env.DB),
		// Any category that was chosen is looked up, so one that isn't a number reads as not listed.
		categoryListed: values.category_id
			? await isActiveCategory(c.env.DB, numberOf(values.category_id))
			: null,
		// Linked payments are budget history, so a bill that has them keeps its schedule; read only when it would change.
		hasLinkedPayments:
			bill && scheduleChanged(bill, request.schedule)
				? await hasLinkedPayments(c.env.DB, bill.id)
				: false,
	};

	const asked = decided(saveBill.decide(request, facts));

	if (asked.kind === "refuse" && asked.refusal._tag === "BillGone")
		return c.notFound();

	// P45 A: a very large amount, added or edited, is saved only once its own "Yes, $X is right" chip is ticked. The
	// chip is drawn whenever the amount is that large, ticked or not.
	const refused = everyRefusal(saveBill, request, facts);

	const bigAmount: BigAmount | undefined =
		request.cents !== null && request.cents > BIG_BILL_CENTS
			? {
					cents: request.cents,
					confirmed: !refused.some((r) => r._tag === "BigAmountNotConfirmed"),
				}
			: undefined;

	// Each refusal's sentence goes under its own field, after the edge's, so the schedule's replaces a field's own error.
	for (const refusal of refused) {
		if (refusal._tag === "BillCategoryGone") errors.category_id = refusal.say;
		else if (refusal._tag === "BillNameTaken")
			errors.name = alreadyCalled(nameRepeats(request, facts) ?? values.name);
		else if (refusal._tag === "BigAmountNotConfirmed")
			errors.amount = `${formatCents(cents)} is a lot for a bill.`;
		else if (refusal._tag === "ScheduleHasPayments" && bill) {
			const [field, what] = scheduleError(bill.frequency, values.frequency);

			errors[field] =
				`This bill has payments linked. To change ${what}, deactivate it and add a new bill.`;
		}
	}

	if (asked.kind !== "write")
		return page(c, {
			bill: bill ?? undefined,
			values,
			errors,
			bigAmount,
			finding,
		});

	const saved = asked.save;

	// Typed bank text saves its transaction's merchant key, so the bill's payments match it (spec §6.1). Only a
	// text the bill already has keeps the bill's old bank-text flag, so an unchanged legacy bill keeps matching
	// by bank text (write.ts).
	const merchantRawName =
		bill?.merchant_raw_name === saved.bankText
			? saved.bankText
			: await merchantKeyOfBankText(c.env.DB, saved.bankText);

	const fields: BillFields = {
		name: saved.name,
		amountCents: saved.amountCents,
		dueDay: saved.schedule.dueDay,
		frequency: saved.schedule.frequency,
		anchorMonth: saved.schedule.anchorMonth,
		anchorDate: saved.schedule.anchorDate,
		categoryId: saved.categoryId,
		merchantRawName,
		typedMerchantText: saved.bankText,
	};

	// Old dismissals have no meaning once the schedule changes (links can't exist here, checked above).
	// The household's date is read once, here, and its month is what a changed amount applies from.
	const today = await householdToday(c.env.DB);
	const month = today.slice(0, 7);

	const written = id
		? await updateBill(c.env.DB, id, fields, saved.scheduleChanged, month)
		: await insertBill(c.env.DB, fields, today);

	// Another save took the name since the check above, and the write refused it.
	if (!written)
		return nameTaken(c, {
			bill: bill ?? undefined,
			values,
			bigAmount,
			finding,
		});
	await matchBillPayments(c.env.DB, today);
	const message = id ? "Bill saved" : "Bill added";

	// A saved edit returns to its bill's page, with focus on Edit bill, as the sheet's Cancel does (#87).
	if (c.req.header("HX-Request")) {
		const res = id
			? await billPage(
					c,
					id,
					undefined,
					undefined,
					undefined,
					today,
					false,
					undefined,
					true,
				)
			: await page(c, undefined, today);

		res.headers.set(
			"HX-Trigger",
			hxTrigger({
				toast: { message, type: "success" },
				announce: message,
			}),
		);
		res.headers.set("HX-Push-Url", id ? `/bills/${id}` : "/bills");

		return res;
	}

	return c.redirect(id ? `/bills/${id}?focus=edit-bill` : "/bills", 303);
}

manageBills.post("/bills", (c) => save(c));

// A refused id is no bill: 404 before save, which would insert a new bill for an undefined id.
manageBills.post("/bills/:id", (c) => {
	const id = billIdOf(c);

	return id === undefined ? c.notFound() : save(c, id);
});

/** What a person gets after a bill is switched on or off: Bills again, with the toast. */
async function activeChanged(c: Context<App>, message: string) {
	if (!c.req.header("HX-Request")) return c.redirect("/bills", 303);
	const res = await page(c);
	res.headers.set(
		"HX-Trigger",
		hxTrigger({
			toast: { message, type: "success" },
			announce: message,
		}),
	);
	res.headers.set("HX-Push-Url", "/bills");

	return res;
}

manageBills.post("/bills/:id/deactivate", async (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const bill = await loadBill(c.env.DB, id);

	const asked = decided(
		deactivateBill.decide(
			{},
			{ bill: bill ? { active: Boolean(bill.active) } : null },
		),
	);

	if (asked.kind === "refuse") return c.notFound();

	// A bill already off has nothing to save, and the answer is the same.
	if (asked.kind === "write") await deactivateBillInDb(c.env.DB, id);

	return activeChanged(c, "Bill deactivated");
});

manageBills.post("/bills/:id/reactivate", async (c) => {
	const id = billIdOf(c);

	if (id === undefined) return c.notFound();
	const bill = await loadBill(c.env.DB, id);

	if (!bill) return c.notFound();

	// After a refusal the sheet's Reactivate sends ?rename=1: the Name field is then the way out, so
	// what it holds is the name the bill comes back under. Otherwise the bill keeps its own name.
	const name =
		c.req.query("rename") === "1"
			? textOf((await c.req.parseBody()).name).trim()
			: bill.name;

	const values = { ...valuesOf(bill), name };

	const asked = decided(
		reactivateBill.decide({ name }, { bill: { active: Boolean(bill.active) } }),
	);

	if (asked.kind === "refuse")
		return asked.refusal._tag === "NameBlank"
			? page(c, { bill, values, errors: { name: asked.refusal.say } })
			: c.notFound();

	// A bill that would repeat an active bill's name comes back as the same Name error as adding. A bill already on
	// has nothing to save.
	if (
		asked.kind === "write" &&
		!(await activateBill(c.env.DB, id, asked.save.name))
	)
		return nameTaken(c, { bill, values });
	// A payment that arrived while the bill was off links now, as a save does (spec §6.1).
	await matchBillPayments(c.env.DB);

	return activeChanged(c, "Bill reactivated");
});
