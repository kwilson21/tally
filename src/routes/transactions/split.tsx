import { type Context, Hono } from "hono";
import { actor } from "../../actor";
import { type UnpaidBill, unpaidBillsSentence } from "../../bills/unpaid";
import { householdToday, shortDay } from "../../dates";
import { activeCategories } from "../../db/active-categories";
import { mixedCategories } from "../../db/mixed-trip";
import {
	archivedPartCategories,
	type CashSplitEdit,
	type CashSplitRefusal,
	correctCashSplit,
	getTransaction,
	linkedRefunds,
	offeredToSplit,
	removeSplit,
	saveSplit,
	type TransactionDetail,
} from "../../db/transactions";
import { readAtEdge } from "../../edge";
import { PartIdText, SafeCentsText, SheetToken } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { formatCents } from "../../money";
import { decided } from "../../rules/terms";
import {
	removeSplit as removeSplitRule,
	splitTransaction,
} from "../../rules/transactions";
import { safeBack } from "../../transactions/edit";
import {
	refundAnswersError,
	refundPartIndex,
	type SplitRefund,
} from "../../transactions/refund-guards";
import { parseSplit } from "../../transactions/split";
import type { Category } from "../../views/transactions/edit-panel";
import {
	isGuessedPart,
	PartCategory,
	RefundPartLabels,
	SplitLine,
	type SplitValue,
} from "../../views/transactions/split-form";
import { pendingEditForm, savePanel } from "./panel";
import { type App, filtersFrom, renderList, transactionAt } from "./shared";
import { changePartsList, SplitSheet } from "./split-sheet";

export const split = new Hono<App>();

/** The token a split sheet posts with its line requests (SplitForm's sheet), or null when it isn't one a sheet drew. */
function sheetToken(raw: string | null): string | null {
	const read = readAtEdge(SheetToken, raw ?? undefined);

	return read.ok ? read.value : null;
}

/** A posted amount in cents: a whole, positive number of cents, or null. */
function wholeCents(raw: string | null): number | null {
	const read = readAtEdge(SafeCentsText, raw ?? undefined);

	return read.ok ? read.value : null;
}

/**
 * The new total of a Change the parts sheet, in cents: only for a split top-level cash entry, and only
 * a whole, positive amount. Null otherwise, so the route answers 404 for it.
 */
function correctionTotal(
	tx: TransactionDetail,
	raw: string | null,
): number | null {
	const cents = wholeCents(raw);

	return cents !== null &&
		tx.accountType === "cash" &&
		tx.parentId === null &&
		tx.isSplit
		? cents
		: null;
}

/**
 * The posted part ids, in row order: undefined for a new part (an empty id), else the saved part's id.
 * Null when one isn't a whole number, which only a tampered sheet posts.
 */
function partIdsOf(raw: string[]): (number | undefined)[] | null {
	const ids: (number | undefined)[] = [];

	for (const value of raw) {
		if (value === "") {
			ids.push(undefined);
			continue;
		}

		const read = readAtEdge(PartIdText, value);

		if (!read.ok) return null;
		ids.push(read.value);
	}

	return ids;
}

/**
 * The split sheet's rows as the form posted them (#233): each row's category and amount, its saved part's id and
 * kept category (`archived`, for a correction), and Tally's guess while the trip still looks mixed. A save and the
 * live line both read the rows here, so a part is a guess the same way in each. A part stays a guess only while its
 * category is the one Tally guessed and its amount is empty (isGuessedPart), so typing or picking makes it solid.
 */
function postedSplitValues(
	tx: TransactionDetail,
	form: FormData,
	partIds: (number | undefined)[],
	archived: Map<number, { id: number; name: string }>,
): SplitValue[] {
	const guessing = mixedCategories(tx) !== null;
	const guesses = form.getAll("part_guess").map(String);
	const amounts = form.getAll("part_amount").map(String);

	return form
		.getAll("part_category")
		.map(String)
		.map((category, i) => {
			const partId = partIds[i];

			return {
				category,
				amount: amounts[i] ?? "",
				partId,
				kept: partId === undefined ? undefined : archived.get(partId),
				guess: guessing ? guesses[i] || undefined : undefined,
			};
		});
}

/**
 * The refunds a split sheet asks which part they go with (decision 99): the linked refunds offeredToSplit names. A
 * split refund is asked about as one refund, its parts are left out, and so is a credit that no longer counts (it is
 * unlinked, not asked about). A split refund's size is the cents of its parts that still follow its link (movingCents,
 * what the save moves), so the sheet's room check and its words use those, and not the split refund's full amount.
 */
async function splitRefundsOf(
	db: D1Database,
	parentId: number,
): Promise<SplitRefund[]> {
	return (await linkedRefunds(db, parentId, true))
		.filter(offeredToSplit)
		.map(({ id, date, movingCents }) => ({
			id,
			date,
			amountCents: -movingCents,
		}));
}

/**
 * What a split sheet posted for each refund's radio: "none" for Not linked, a part's index, or nothing when no part
 * was chosen. A redraw checks the same radios again.
 */
function refundAnswers(
	refunds: SplitRefund[],
	form: FormData,
): Record<number, string | undefined> {
	return Object.fromEntries(
		refunds.map((refund) => [
			refund.id,
			form.get(`refund_${refund.id}`)?.toString(),
		]),
	);
}

async function splitContext(c: Context<App>) {
	const tx = await transactionAt(c);

	const categories = await activeCategories(c.env.DB);

	return { tx, categories };
}

split.get("/transactions/:id{[0-9]+}/split", async (c) => {
	const { tx, categories } = await splitContext(c);

	if (!tx || tx.parentId !== null) return c.notFound();
	const url = new URL(c.req.url);
	const back = safeBack(url.searchParams.get("back"));
	const today = await householdToday(c.env.DB);
	// Change the parts: the saved parts filled in, each with its id, against the new total. Income is corrected
	// this way too (#366).
	const correcting = url.searchParams.has("total");

	const total = correcting
		? correctionTotal(tx, url.searchParams.get("total"))
		: null;

	if (correcting && total === null) return c.notFound();

	if (total !== null) return changePartsList(c, tx, back, today, total);

	// Income is never split (decision 62's review): no form for it either.
	if (tx.income) return c.notFound();
	// A trip that looks mixed opens with Jev's two categories as Tally's guess: dashed, amounts empty (#233).
	// The amounts are always a person's, so nothing here reads one from the database.
	const guess = mixedCategories(tx);

	const values: SplitValue[] = guess
		? [
				{
					category: String(guess.first.id),
					amount: "",
					guess: String(guess.first.id),
				},
				{
					category: String(guess.second.id),
					amount: "",
					guess: String(guess.second.id),
				},
			]
		: [
				{ category: "", amount: "" },
				{ category: "", amount: "" },
			];

	// The linked refunds ask which part they go with; nothing is chosen until a person picks (decision 99).
	const refunds = await splitRefundsOf(c.env.DB, tx.id);

	return renderList(c, today, filtersFrom(c, today, back), {
		sheet: (_categories, today) => (
			<SplitSheet
				tx={tx}
				back={back}
				categories={categories}
				values={values}
				today={today}
				refunds={refunds}
			/>
		),
	});
});

split.post("/transactions/:id{[0-9]+}/split/line", async (c) => {
	const { tx, categories } = await splitContext(c);

	if (!tx) return c.notFound();
	const form = await c.req.formData();
	// A Change the parts sheet counts against its new total, when the total posted is one for this entry.
	const total = correctionTotal(tx, form.get("total")?.toString() ?? null);
	const partIds = partIdsOf(form.getAll("part_id").map(String));

	if (partIds === null) return c.notFound();
	const amounts = form.getAll("part_amount").map(String);
	// A trip that looks mixed draws the parts a person has touched again out of band: one that was Tally's guess when the
	// sheet last drew it and is not one now turns solid, once, and its guess marker is cleared with it (#233). A part still
	// a guess, or already solid, is left as it is. Its parts are never saved ones, so none has a kept category.
	const values = postedSplitValues(tx, form, partIds, new Map());

	const touched = values.flatMap((value, index) =>
		value.guess !== undefined && !isGuessedPart(value)
			? [{ value, index }]
			: [],
	);

	// The refund chooser's part labels follow the parts' categories and amounts, out of band (decision 99). Only the
	// labels are redrawn, never the radios, so a pick made while this request is in flight stays checked and focused.
	// A Change the parts sheet keeps its links by part, so it has no chooser. The labels belong to the drawing of the
	// sheet that posted its token, so a reply with no valid token draws none.
	const sheet = sheetToken(form.get("sheet")?.toString() ?? null);

	const refunds =
		total === null && sheet !== null
			? await splitRefundsOf(c.env.DB, tx.id)
			: [];

	return c.html(
		<>
			<div id="split-line">
				<SplitLine parentCents={total ?? tx.amountCents} amounts={amounts} />
			</div>
			{touched.map(({ value, index }) => (
				<PartCategory index={index} value={value} categories={categories} oob />
			))}
			{sheet !== null && (
				<RefundPartLabels
					sheet={sheet}
					refunds={refunds}
					values={values}
					categories={categories}
				/>
			)}
		</>,
	);
});

split.post("/transactions/:id{[0-9]+}/split", async (c) => {
	const { tx, categories } = await splitContext(c);

	if (!tx || tx.parentId !== null) return c.notFound();
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);
	// Change the parts: the posted total, and the amount the saved parts were drawn with, which the save
	// checks. A posted total that doesn't qualify for this entry is not found.
	const correcting = form.has("total");

	const total = correcting
		? correctionTotal(tx, form.get("total")?.toString() ?? null)
		: null;

	const amountWas = correcting
		? wholeCents(form.get("amount_was")?.toString() ?? null)
		: null;

	if (correcting && (total === null || amountWas === null)) return c.notFound();

	const correction =
		total !== null && amountWas !== null
			? {
					totalCents: total,
					amountWas,
					pendingEdit: form.get("pending_edit")?.toString(),
				}
			: undefined;

	const categoryValues = form.getAll("part_category").map(String);
	const amountValues = form.getAll("part_amount").map(String);
	const partIds = partIdsOf(form.getAll("part_id").map(String));

	if (partIds === null) return c.notFound();

	const archived = correction
		? await archivedPartCategories(c.env.DB, tx.id)
		: new Map<number, Category>();

	const values = postedSplitValues(tx, form, partIds, archived);
	// Which part each linked refund goes with (decision 99). A Change the parts sheet keeps each part's links, so it
	// asks nothing; a new split asks about every linked refund, and a redraw keeps the answers given.
	const refunds = correction ? [] : await splitRefundsOf(c.env.DB, tx.id);
	const choices = refundAnswers(refunds, form);

	// The sheet again at the posted parts: with why the split was refused (422, nothing saved), or as it is.
	const sheetAgain = (error?: string) =>
		renderList(c, today, filtersFrom(c, today, back), {
			status: error === undefined ? undefined : 422,
			sheet: (_categories, today) => (
				<SplitSheet
					tx={tx}
					back={back}
					categories={categories}
					values={values}
					error={error}
					today={today}
					refunds={refunds}
					choices={choices}
					still
					correction={correction}
				/>
			),
		});

	const parsed = parseSplit(
		categoryValues,
		amountValues,
		total ?? tx.amountCents,
		categories.map((cat) => cat.id),
		values.map((value) => value.kept?.id),
	);

	// Each linked refund goes with a part or Not linked, and every part has room for what is chosen for it (decision
	// 99). It is read only once the parts are.
	const partNames = (parts: { categoryId: number; amountCents: number }[]) =>
		parts.map((part) => ({
			name: categories.find((cat) => cat.id === part.categoryId)?.name ?? "",
			amountCents: part.amountCents,
		}));

	const refundError = parsed.ok
		? refundAnswersError(refunds, choices, partNames(parsed.parts), today)
		: undefined;

	// Income is never split. A row that a bank change made income after the sheet opened gets the same
	// sheet back, refused in words, as the other split refusals do. A Change the parts correction (#366) is
	// not a new split: it keeps the entry's split, income or not, so only a new split is refused.
	const asked = decided(
		splitTransaction.decide(
			{
				addPart: form.get("add") === "1",
				correction: correction !== undefined,
				pendingEdit: Boolean(correction?.pendingEdit),
				partsRead: parsed.ok,
				refundAnswersFit: !refundError,
			},
			{ income: tx.income },
		),
	);

	if (asked.kind === "nothingToDo") {
		// Add a part: the open sheet again, with one more part.
		values.push({ category: "", amount: "" });

		return sheetAgain();
	}

	// Refused in words with nothing saved. The parts' and the refunds' sentences are the edge's, which name the part.
	if (asked.kind === "refuse") {
		const { refusal } = asked;

		if (!parsed.ok && refusal._tag === "SplitPartsNotRead")
			return sheetAgain(parsed.error);

		if (refundError && refusal._tag === "RefundAnswersWrong")
			return sheetAgain(refundError);

		return sheetAgain(refusal.say);
	}

	// The rule refused parts the edge could not read, so they are here.
	if (!parsed.ok) return sheetAgain(parsed.error);

	if (correction) {
		const splitEdit: CashSplitEdit = {
			totalCents: correction.totalCents,
			amountWasCents: correction.amountWas,
			parts: parsed.parts.map((part, i) => ({
				id: values[i]?.partId ?? null,
				categoryId: part.categoryId,
				amountCents: part.amountCents,
			})),
		};

		// The sheet again at the posted parts, with why the correction was refused (nothing saved).
		const refused = (refusal: CashSplitRefusal) => {
			const error =
				"changed" in refusal
					? "This split changed while you were editing it, so nothing was saved. Close this sheet and open it again to see it as it is now."
					: "refundPart" in refusal
						? `Linked refunds add up to ${formatCents(refusal.refundPart.refundCents)}, so part ${refusal.refundPart.part} can't be less than that.`
						: `Linked refunds add up to ${formatCents(refusal.refundTotalCents)}, so the amount can't be less than that.`;

			return sheetAgain(error);
		};

		// The panel's pending edit is checked first, and saved in the same batch as the parts (#365): an edit that
		// fails its checks saves nothing, and a refused correction saves none of the edit either.
		if (asked.save.save === "correctionWithEdit" && correction.pendingEdit)
			return savePanel(
				c,
				tx,
				pendingEditForm(correction.pendingEdit, correction.totalCents),
				{ split: splitEdit, refused },
			);
		const result = await correctCashSplit(c.env.DB, tx.id, splitEdit, actor(c));

		if (result.saved)
			return splitSaved(c, tx, today, back, { unlinked: [], bills: [] });

		return refused(result);
	}

	// The part each refund goes with, or null for Not linked (every answer was checked above).
	const result = await saveSplit(
		c.env.DB,
		tx.id,
		parsed.parts,
		actor(c),
		Object.fromEntries(
			refunds.map((refund) => [
				refund.id,
				refundPartIndex(choices[refund.id], parsed.parts.length),
			]),
		),
	);

	if (result.saved)
		return splitSaved(c, tx, today, back, {
			unlinked: result.unlinked,
			bills: result.bills,
			moved: result.moved.map((move) => ({
				date: move.date,
				category:
					categories.find(
						(cat) => cat.id === parsed.parts[move.part]?.categoryId,
					)?.name ?? "",
			})),
		});
	// Show the bank's new amount, so the next save checks against it.
	const fresh = (await getTransaction(c.env.DB, tx.id)) ?? tx;

	return renderList(c, today, filtersFrom(c, today, back), {
		status: 422,
		sheet: (_categories, today) => (
			<SplitSheet
				tx={fresh}
				back={back}
				categories={categories}
				values={values}
				error={splitRefusedError(
					result.planLinked === true,
					result.billLinked === true,
				)}
				today={today}
				refunds={refunds}
				choices={choices}
				still
			/>
		),
	});
});

/**
 * The words a refused split save says (saveSplit): a planned expense linked to a part, or moved between parts, after the
 * sheet was read, a bill payment on a part that changed since then, or the bank's amount changed. Only the amount change
 * says the bank's amount moved.
 *
 * The bill-payment sentence is the owner's pick for #638 (Oct 16).
 */
export const splitRefusedError = (planLinked: boolean, billLinked = false) =>
	planLinked
		? "A planned expense was just linked to one of these parts. Check the parts and save again."
		: billLinked
			? "A bill payment on one of these parts just changed. Check the parts and save again."
			: "The bank just changed this amount. Check the parts and save again.";

/** What a split change unlinked: refunds by the date of their purchase, and bill payments by bill (decision 99). */
type SplitChange = {
	unlinked: string[];
	bills: UnpaidBill[];
	/** The refunds a person chose a part for, with the category of that part (decision 99). */
	moved?: { date: string; category: string }[];
};

/** A saved split: the list again with its toast and announcement, or a redirect for a browser without htmx. */
function splitSaved(
	c: Context<App>,
	tx: TransactionDetail,
	today: string,
	back: string,
	change: SplitChange,
) {
	if (!c.req.header("HX-Request")) return c.redirect(back, 303);
	const sentence = unlinkedSentence(change, today);
	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: {
				message: `Split ${tx.displayName}${sentence ? `.${sentence}` : ""}`,
				type: "success",
			},
			announce: `Saved split for ${tx.displayName}.${sentence}`,
		}),
	);
	c.header("HX-Push-Url", back);

	return renderList(c, today, filtersFrom(c, today, back), {
		focusId: tx.id,
	});
}

/**
 * What a split change says about what it unlinked, after the toast's name: " The refund on Sep 26 is no longer
 * linked. The Costco membership bill for 2026 is no longer paid.", or "" for none (decisions 60 and 99).
 */
function unlinkedSentence(
	{ unlinked, bills, moved = [] }: SplitChange,
	today: string,
): string {
	const [first] = unlinked;

	const refunds =
		first === undefined
			? ""
			: unlinked.length === 1
				? `The refund on ${shortDay(first, today)} is no longer linked.`
				: `${unlinked.length} refunds are no longer linked.`;

	return [
		...moved.map(
			(refund) =>
				`The refund on ${shortDay(refund.date, today)} now counts with ${refund.category}.`,
		),
		refunds,
		unpaidBillsSentence(bills),
	]
		.flatMap((sentence) => (sentence ? [` ${sentence}`] : []))
		.join("");
}

split.post("/transactions/:id{[0-9]+}/split/remove", async (c) => {
	const tx = await transactionAt(c);

	const asked = decided(
		removeSplitRule.decide({}, { split: tx?.isSplit === true }),
	);

	if (!tx || asked.kind !== "write") return c.notFound();
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);

	const unlinked = unlinkedSentence(
		await removeSplit(c.env.DB, tx.id, actor(c)),
		today,
	);

	if (!c.req.header("HX-Request")) return c.redirect(back, 303);
	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: {
				message: `Removed split from ${tx.displayName}${unlinked ? `.${unlinked}` : ""}`,
				type: "success",
			},
			announce: `Removed split from ${tx.displayName}.${unlinked}`,
		}),
	);
	c.header("HX-Push-Url", back);

	return renderList(c, today, filtersFrom(c, today, back), { focusId: tx.id });
});
