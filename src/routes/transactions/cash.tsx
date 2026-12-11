import { Hono } from "hono";
import { actor } from "../../actor";
import { householdToday } from "../../dates";
import { activeCategories } from "../../db/active-categories";
import { householdPeopleList } from "../../db/household-people";
import { getTransaction, refundPurchases } from "../../db/transactions";
import { textOf } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { formatCents } from "../../money";
import { decided } from "../../rules/terms";
import {
	addCash,
	deleteCashEntry,
	undoCashDelete,
} from "../../rules/transactions";
import {
	type CashErrors,
	type CashValues,
	entryKeyOf,
	parseCash,
	saveCash,
} from "../../transactions/cash";
import {
	cashDeleteUndoExpiresInMs,
	holdCashDelete,
	restoreCashDelete,
} from "../../transactions/cash-undo";
import type { Edit } from "../../transactions/edit";
import { safeBack } from "../../transactions/edit";
import { ruleOfferForTransaction } from "../../transactions/rule-offer";
import type { Selection } from "../../transactions/selection";
import { tidyName } from "../../transactions/tidy-name";
import { undoWords } from "../../undo";
import { CashForm } from "../../views/transactions/cash-form";
import {
	type Category,
	EditSheet,
	withFocus,
} from "../../views/transactions/edit-panel";
import {
	type RuleOfferValue,
	ruleOfferAnnouncement,
} from "../../views/transactions/rule-offer";
import { selectModeHref } from "../../views/transactions/selection-action-bar";
import { BottomSheet } from "../../views/ui/bottom-sheet";
import {
	type App,
	FOCUS_ADD_CASH,
	filtersFrom,
	firstVisitFor,
	isText,
	jevAnswersCategories,
	listAddress,
	renderList,
	renderRuleOffer,
	requestedSelection,
	ruleMatches,
	selectionFields,
	swapWholePage,
	transactionAt,
} from "./shared";

export const cash = new Hono<App>();

const cashValues = (today: string, form?: FormData): CashValues => ({
	date: form?.get("date")?.toString() ?? today,
	// Opens blank, as Add a bill does: a missing amount is refused with its error, not saved as $20.00 (#342).
	amount: form?.get("amount")?.toString() ?? "",
	merchant: textOf(form?.get("merchant")),
	category: form?.get("category")?.toString() ?? "",
	note: textOf(form?.get("note")),
});

function CashSheet({
	categories,
	values,
	errors,
	back,
	selection,
	today,
}: {
	categories: Category[];
	values: CashValues;
	errors?: CashErrors;
	back: string;
	/** The selection, when the sheet is open over Select mode (#350, #321): Cancel and the backdrop go back with it. */
	selection?: Selection;
	today: string;
}) {
	// Closing (the backdrop or Cancel) returns to the list the sheet was opened from, with Select mode's selection.
	const closeHref = withFocus(
		selection ? selectModeHref(back, selection) : back,
		FOCUS_ADD_CASH,
	);

	return (
		// A field's error draws the open sheet again.
		<BottomSheet
			labelledBy="cash-title"
			closeHref={closeHref}
			still={errors !== undefined && Object.keys(errors).length > 0}
		>
			<h2
				id="cash-title"
				tabindex={-1}
				autofocus
				class="font-serif text-4xl font-semibold tracking-tight outline-none"
			>
				Add cash spending
			</h2>
			<CashForm
				categories={categories}
				values={values}
				errors={errors}
				today={today}
				back={back}
				cancelHref={closeHref}
				selection={selection}
				// Made each time the form is drawn: posting this form again records one transaction.
				entryKey={crypto.randomUUID()}
			/>
		</BottomSheet>
	);
}

cash.get("/transactions/cash/new", async (c) => {
	const params = new URL(c.req.url).searchParams;
	const back = safeBack(params.get("back") ?? undefined);
	// In Select mode the selection rides in the address (or, from a tap, in the request), and the sheet's close link
	// and Cancel keep it, so closing the sheet leaves the selection as it was (#350, #321).
	const selecting = params.get("select") === "1";

	const selection = selecting
		? await requestedSelection(c.env.DB, selectionFields(params), {
				pageLink: false,
				wholeAgain: false,
			})
		: undefined;

	const today = await householdToday(c.env.DB);

	return renderList(c, today, filtersFrom(c, today, back), {
		pageTitle: "Add cash · Tally",
		selecting,
		selection,
		sheet: (categories, today) => (
			<CashSheet
				categories={categories}
				values={cashValues(today)}
				back={back}
				selection={selection}
				today={today}
			/>
		),
	});
});

/** A cash entry as the form's reader gives it. */
type CashEntry = Extract<ReturnType<typeof parseCash>, { ok: true }>["value"];

const cashRule = addCash<CashEntry>();

cash.post("/transactions/cash", async (c) => {
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	// A form drawn in Select mode posts its selection back, so a refused form keeps it (#350, #321).
	const selecting = form.get("select") === "1";

	const selection = selecting
		? await requestedSelection(c.env.DB, selectionFields(form), {
				pageLink: false,
				wholeAgain: false,
			})
		: undefined;

	const today = await householdToday(c.env.DB);
	const values = cashValues(today, form);

	const categories = await activeCategories(c.env.DB);

	const parsed = parseCash(
		values,
		today,
		categories.map((x) => x.id),
	);

	const asked = decided(
		cashRule.decide({ entry: parsed.ok ? parsed.value : null }, null),
	);

	if (asked.kind !== "write" || !parsed.ok)
		return renderList(c, today, filtersFrom(c, today, back), {
			pageTitle: "Add cash · Tally",
			status: 422,
			selecting,
			selection,
			sheet: () => (
				<CashSheet
					categories={categories}
					values={values}
					errors={parsed.ok ? {} : parsed.errors}
					back={back}
					selection={selection}
					today={today}
				/>
			),
		});
	const wasFirstVisit = (await firstVisitFor(c)) !== null;

	// The same form posted again (a lost reply, a failed render) changes nothing and saves once. The
	// reply names the entry as stored, not as the form now says, so it tells the truth about it.
	const saved = await saveCash(
		c.env.DB,
		asked.save.entry,
		actor(c),
		entryKeyOf(form.get("entry_key")),
	);

	// In Select mode the reply's address is the list's own, keeping a month that has turned over on screen (#321);
	// otherwise it is the back as sent, as it always was.
	const address = selecting ? listAddress(c, today, back) : back;

	// A repost of an entry already saved stores nothing new, so it asks nothing: only a row this
	// save stored can be the pick.
	const offerRecord = saved.inserted
		? await ruleOfferForTransaction(c.env.DB, saved.id, saved.categoryId)
		: null;

	const categoryName = categories.find(
		(category) => category.id === saved.categoryId,
	)?.name;

	// The question names the merchant as the family named it, as the Select save does: the name the list
	// shows for the saved entry, or its tidied bank text when no name is chosen.
	const savedTx = offerRecord ? await getTransaction(c.env.DB, saved.id) : null;

	const offer: RuleOfferValue | null =
		offerRecord && categoryName
			? {
					...offerRecord,
					merchant: savedTx?.displayName || tidyName(saved.merchant),
					category: categoryName,
					back: address,
					transactionId: saved.id,
				}
			: null;

	// With JavaScript off the reply is a whole page, so the question is drawn as one; a save with no question redirects.
	if (!c.req.header("HX-Request"))
		return offer
			? renderRuleOffer(c, today, address, offer, saved.id)
			: c.redirect(address, 303);
	// The save's own words come first in the announcement, with or without the question after them.
	const savedWords = `Added ${formatCents(saved.amountCents)} cash spending at ${saved.merchant}.`;

	if (offer) {
		c.header(
			"HX-Trigger",
			hxTrigger({
				toast: { message: `Added ${saved.merchant}`, type: "success" },
				announce: ruleOfferAnnouncement(offer, savedWords),
			}),
		);
		c.header("HX-Push-Url", address);

		return renderRuleOffer(c, today, address, offer, saved.id);
	}

	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: { message: `Added ${saved.merchant}`, type: "success" },
			announce: savedWords,
		}),
	);
	c.header("HX-Push-Url", address);

	// The pressed button leaves with the swap, so focus goes to the title instead.
	if (wasFirstVisit) swapWholePage(c);

	return renderList(c, today, filtersFrom(c, today, address), {
		focusHeading: wasFirstVisit,
	});
});

cash.post("/transactions/:id{[0-9]+}/delete", async (c) => {
	const tx = await transactionAt(c);

	// Only a cash entry of its own can be deleted, so any other row is refused before the form is read.
	if (tx?.accountType !== "cash" || tx.parentId !== null) return c.notFound();
	const form = await c.req.formData();
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);

	const asked = decided(
		deleteCashEntry.decide(
			{ confirmed: form.get("confirm") === "1" },
			{ cashEntry: true },
		),
	);

	if (asked.kind === "refuse") return c.notFound();

	// Not confirmed yet: the sheet that asks, and nothing saved.
	if (asked.kind === "nothingToDo") {
		const people = await householdPeopleList(c.env.DB);

		const values: Edit = {
			categoryId: tx.categoryId,
			income: tx.income,
			creditReviewed: tx.creditReviewedByUser,
			alwaysForMerchant: ruleMatches(tx),
			alwaysWas: ruleMatches(tx),
			merchantRuleWas: tx.merchantRuleCategoryId,
			displayName: null,
			note: tx.note,
			excluded: tx.excluded,
			refundOfId: tx.refundOfId ?? null,
			kind: tx.kind,
			forPersonId: tx.forPersonId,
		};

		const refunds = await refundPurchases(c.env.DB, tx);
		const jevCategories = await jevAnswersCategories(c);

		return renderList(c, today, filtersFrom(c, today, back), {
			sheet: (categories, today) => (
				<EditSheet
					tx={tx}
					back={back}
					categories={categories}
					people={people}
					values={values}
					refunds={refunds}
					deleteConfirm
					today={today}
					jevCategories={jevCategories}
				/>
			),
		});
	}

	const undoToken = await holdCashDelete(c.env.DB, tx.id, tx.displayName);

	if (!undoToken) return c.notFound();
	const undoExpiresInMs = await cashDeleteUndoExpiresInMs(c.env.DB, undoToken);

	if (!c.req.header("HX-Request")) return c.redirect(back, 303);
	const deleted = `Deleted ${tx.displayName}, ${formatCents(tx.amountCents)}.`;
	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: {
				message: deleted,
				type: "success",
				undo: undoToken,
				undoExpiresInMs,
			},
			// The Undo window is the token's life (src/undo.ts), so the words say so (#342).
			announce: undoWords(deleted),
		}),
	);
	c.header("HX-Push-Url", back);
	const nowFirstVisit = (await firstVisitFor(c)) !== null;

	if (nowFirstVisit) swapWholePage(c);

	return renderList(c, today, filtersFrom(c, today, back), {
		focusHeading: nowFirstVisit,
	});
});

cash.post("/transactions/undo-cash-delete", async (c) => {
	const form = await c.req.formData();
	const token = form.get("token");
	const back = safeBack(form.get("back")?.toString());
	const wasFirstVisit = (await firstVisitFor(c)) !== null;

	const asked = decided(
		undoCashDelete.decide({ token: isText(token) ? token : null }, null),
	);

	// Text that is not a token is not looked up, and is answered as an Undo that expired.
	const restored =
		asked.kind === "write"
			? await restoreCashDelete(c.env.DB, asked.save.token)
			: null;

	const today = await householdToday(c.env.DB);

	if (!c.req.header("HX-Request")) return c.redirect(back, 303);
	// The restored entry, when this Undo restored it (not an earlier one, nor an expired one).
	const restoredNow = restored && !restored.alreadyRestored ? restored : null;
	// Every answer ends the Deleted toast it answers, so undoDone names the posted token on each one (#397, #444).
	// JSON drops it when the token is missing, since there is no Undo to name.
	const undoDone = isText(token) ? token : undefined;
	c.header(
		"HX-Trigger",
		hxTrigger(
			restoredNow
				? {
						toast: {
							message:
								restoredNow.lostLinks.length > 0
									? `Restored ${restoredNow.name}. ${restoredNow.lostLinks.join(", ")} no longer fits and was left off.`
									: `Restored ${restoredNow.name}.`,
							type: "success",
							undoDone,
						},
						announce: `${restoredNow.name} is back.`,
					}
				: restored?.alreadyRestored
					? {
							toast: {
								message: "That cash entry is already back.",
								type: "success",
								undoDone,
							},
							announce: `${restored.name} is already back.`,
						}
					: {
							toast: {
								message: "Undo expired. The cash entry stays deleted.",
								type: "error",
								undoDone,
							},
							announce: "Undo expired. The cash entry stays deleted.",
						},
		),
	);
	c.header("HX-Push-Url", back);

	if (wasFirstVisit && restoredNow) swapWholePage(c);

	// The restored row takes focus when this list shows it, and the saved tick (P119 A); otherwise toast.js moves focus to the heading as the Undo toast ends (#397).
	return renderList(c, today, filtersFrom(c, today, back), {
		restoredId: restoredNow?.id,
		savedId: restoredNow?.id,
	});
});
