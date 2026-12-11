import type { Context } from "hono";
import { actor } from "../../actor";
import { askAgain } from "../../categorize-pending";
import { householdToday } from "../../dates";
import { activeCategories } from "../../db/active-categories";
import {
	categoryNames,
	makeCategory,
	unmakeCategory,
} from "../../db/categories";
import { isIncluded } from "../../db/counted-month";
import { householdPeopleList } from "../../db/household-people";
import { likelyTransactions } from "../../db/likely-transactions";
import {
	type CashSplitEdit,
	type CashSplitRefusal,
	cashSplitBounds,
	getTransaction,
	refundPurchases,
	saveEdit,
	type TransactionDetail,
} from "../../db/transactions";
import { numberOfPosted, textOf, textOrNull } from "../../edge-kinds";
import { hxTrigger } from "../../htmx";
import { centsToAmount, formatCents } from "../../money";
import { decided } from "../../rules/terms";
import { editTransaction } from "../../rules/transactions";
import { nameForm, parseCategory } from "../../settings/category-form";
import { parseCashDateAmount } from "../../transactions/cash";
import {
	type Edit,
	type EditErrors,
	excludedAfterSave,
	FOR_PERSON_ERROR,
	followsPurchaseAfterSave,
	parseEdit,
	postedCredit,
	safeBack,
} from "../../transactions/edit";
import {
	refundPartTooBigMessage,
	refundPurchaseLabel,
	refundTooBigMessage,
} from "../../transactions/refund-guards";
import { oneOffGuessesAgain } from "../../transactions/rename";
import { ruleOfferForTransaction } from "../../transactions/rule-offer";
import { tidyName } from "../../transactions/tidy-name";
import type { HouseholdPerson } from "../../views/settings/household-people";
import { EditSheet } from "../../views/transactions/edit-panel";
import {
	OWN_VALUE,
	pickValue,
	STORE_VALUE,
} from "../../views/transactions/name-choices";
import { ruleOfferAnnouncement } from "../../views/transactions/rule-offer";
import {
	type App,
	filtersFrom,
	isText,
	jevAnswersCategories,
	postedRefundOf,
	postedRuleNamed,
	renderLikely,
	renderList,
	renderRuleOffer,
} from "./shared";
import { changePartsList } from "./split-sheet";

const GUESSES_AGAIN = "Tally guesses its category again.";

export type PanelCorrection = {
	split: CashSplitEdit;
	refused: (refusal: CashSplitRefusal) => Promise<Response>;
};

function pendingEditOf(form: FormData): string {
	const fields = new URLSearchParams();
	form.forEach((value, key) => {
		if (key !== "change_parts" && key !== "note_not_posted" && isText(value))
			fields.append(key, value);
	});

	if (form.get("note") instanceof File || form.get("note_not_posted") === "1")
		fields.set("note_not_posted", "1");

	return fields.toString();
}

export function postedValues(
	tx: TransactionDetail,
	form: FormData,
	{
		category,
		newCategoryName,
		refundOfId,
		noteLeftAlone,
	}: {
		category: string | File | null;
		newCategoryName: string;
		refundOfId: number | null;
		noteLeftAlone: boolean;
	},
): Edit {
	return {
		categoryId: numberOfPosted(category) || null,
		newCategory: category === "new",
		newCategoryName,
		alwaysForMerchant: form.get("always") === "1",
		alwaysWas: form.get("always_was") === "1",
		merchantRuleWas: numberOfPosted(form.get("rule_category_was")) || null,
		displayName: textOrNull(form.get("merchant")),
		note: noteLeftAlone
			? (tx.note ?? "")
			: (form.get("note")?.toString() ?? null),
		noteWas:
			noteLeftAlone || form.get("note_was") instanceof File
				? (tx.note ?? "")
				: (form.get("note_was")?.toString() ?? null),
		excluded: form.get("excluded") === "1",
		excludedWas: form.has("excluded_was")
			? form.get("excluded_was") === "1"
			: undefined,
		income: form.get("income") === "1",
		incomeWas: form.get("income_was") === "1",
		creditReviewed: form.get("creditReviewed") === "1",
		creditReviewedWas: form.get("creditReviewed_was") === "1",
		creditReviewedProvided:
			form.get("creditReviewedVisible") === "1" || form.has("creditReviewed"),
		refundOfId,
		// SAFETY: the panel posts kind from its radio inputs, one per TRANSACTION_KINDS value (edit-panel.tsx), so it is an Edit["kind"].
		kind: form.has("kind")
			? (form.get("kind")?.toString() as Edit["kind"])
			: tx.kind,
		// SAFETY: kind_was is the panel's hidden copy of the kind it drew, a TRANSACTION_KINDS value or empty for a row with none (edit-panel.tsx).
		kindWas: form.get("kind_was")?.toString() as Edit["kindWas"],
		forPersonId: form.has("for_person_id")
			? numberOfPosted(form.get("for_person_id")) || null
			: tx.forPersonId,
		forPersonIdWas: numberOfPosted(form.get("for_person_id_was")) || null,
	};
}

export function cashValuesOf(
	tx: TransactionDetail,
	form: FormData,
): { date: string; amount: string } | undefined {
	return tx.accountType === "cash" && tx.parentId === null
		? {
				date: form.get("date")?.toString() ?? tx.date,
				amount: form.get("amount")?.toString() ?? centsToAmount(tx.amountCents),
			}
		: undefined;
}

export function noteLeftAloneOf(form: FormData): boolean {
	return (
		form.get("note") instanceof File ||
		form.get("note_not_posted") === "1" ||
		(form.get("details_visible") === "0" &&
			form.get("note_was") instanceof File &&
			!(form.get("note")?.toString() ?? "").trim())
	);
}

export function offeredNamePick(
	form: FormData,
	offered: readonly string[],
): string {
	const pick = form.get("name_pick")?.toString() ?? "";

	const stillOffered =
		pick === STORE_VALUE ||
		pick === OWN_VALUE ||
		offered.some((name) => pickValue(name) === pick);

	if (pick && !stillOffered) form.delete("name_pick");

	return stillOffered ? pick : "";
}

export async function savePanel(
	c: Context<App>,
	tx: TransactionDetail,
	form: FormData,
	correction?: PanelCorrection,
) {
	const pendingEdit = pendingEditOf(form);
	const keptDetails = form.get("details_action") === "keep";
	const back = safeBack(form.get("back")?.toString());
	const today = await householdToday(c.env.DB);
	const filters = filtersFrom(c, today, back);
	const categories = await activeCategories(c.env.DB);
	const people = await householdPeopleList(c.env.DB);
	const refunds = await refundPurchases(c.env.DB, tx);
	const cashValues = cashValuesOf(tx, form);

	const cashParsed = cashValues
		? parseCashDateAmount(cashValues.date, cashValues.amount, today)
		: undefined;

	const current = tx.refundOfId ?? null;
	const refundOfId = postedRefundOf(tx, form);

	const refundOk =
		refundOfId === null || refunds.some((p) => p.id === refundOfId);

	const linkedPurchase = refunds.find(
		(p) => p.id === refundOfId && !p.excluded,
	);

	const postedCategory = form.get("category");
	const postedNewCategoryName = textOf(form.get("new_category_name"));

	if (
		linkedPurchase &&
		followsPurchaseAfterSave(tx, { refundOfId, ...postedCredit(form) })
	) {
		form.delete("category");
		form.delete("new_category_name");

		if (form.get("always_was") !== "1") form.delete("always");
	}

	const offered = tx.nameChoices.names;
	const pick = offeredNamePick(form, offered);

	if (keptDetails && !form.has("name_pick")) {
		const displayedGuess = form.get("displayed_name_guess")?.toString() ?? "";

		if (displayedGuess && offered.includes(displayedGuess)) {
			form.set("name_pick", pickValue(displayedGuess));
			form.set("name_scope", "all");
		}
	}

	const parsed = parseEdit(
		form,
		categories.map((cat) => cat.id),
		people.map((person) => person.id),
	);

	if (parsed.ok && offered.length === 0) parsed.value.keepBankName = false;
	const jevCategories = await jevAnswersCategories(c);

	if (parsed.ok) parsed.value.jevCategories = jevCategories;

	if (
		parsed.ok &&
		pick === OWN_VALUE &&
		parsed.value.nameScope === "all" &&
		tx.nameChoices.thisOwn !== null
	)
		parsed.value.nameChanged = true;

	if (
		parsed.ok &&
		parsed.value.nameScope === "one" &&
		parsed.value.nameChanged !== false &&
		tx.ownName !== null &&
		(parsed.value.displayName ?? tidyName(tx.rawName)) === tx.ownName
	)
		parsed.value.nameChanged = false;

	const noteLeftAlone = noteLeftAloneOf(form);

	const showErrors = async (
		errors: EditErrors,
		changePartsTotalCents?: number,
		shownPeople: HouseholdPerson[] = people,
	) => {
		const values = postedValues(tx, form, {
			category: postedCategory,
			newCategoryName: postedNewCategoryName,
			refundOfId,
			noteLeftAlone,
		});

		const postedRuleName = await postedRuleNamed(c.env.DB, values);

		return renderList(c, today, filters, {
			status: 422,
			sheet: (all, today) => (
				<EditSheet
					tx={tx}
					back={back}
					categories={all}
					people={shownPeople}
					values={values}
					refunds={refunds}
					errors={errors}
					today={today}
					namePick={form.get("name_pick")?.toString() ?? null}
					nameWas={form.get("merchant_was")?.toString() ?? null}
					nameScope={form.get("name_scope") === "all" ? "all" : "one"}
					jevCategories={jevCategories}
					ruleCategoryName={postedRuleName}
					cashValues={cashValues}
					changePartsTotalCents={changePartsTotalCents}
				/>
			),
		});
	};

	const partsBroken = (amountCents: number, partsCents: number) =>
		form.get("change_parts") === "1"
			? changePartsList(c, tx, back, today, amountCents, pendingEdit)
			: showErrors(
					{
						amount: `The parts add up to ${formatCents(partsCents)}. Change them to match ${formatCents(amountCents)}.`,
					},
					amountCents,
				);

	const choseNew = form.get("category") === "new";

	const named = choseNew
		? parseCategory(
				nameForm(form.get("new_category_name")),
				await categoryNames(c.env.DB),
				null,
			)
		: null;

	const newCategoryError = named && !named.ok ? named.errors.name : undefined;

	const formErrors = () =>
		showErrors(
			Object.assign(
				{},
				parsed.ok ? {} : parsed.errors,
				refundOk ? {} : { refund: "Pick a purchase from the list." },
				newCategoryError ? { newCategory: newCategoryError } : {},
				cashParsed?.errors ?? {},
			),
		);

	const read =
		parsed.ok &&
		refundOk &&
		!newCategoryError &&
		!(cashParsed && Object.keys(cashParsed.errors).length);

	const cashAmountCents =
		read && cashParsed && tx.isSplit && !correction
			? cashParsed.amountCents
			: undefined;

	const bounds =
		cashAmountCents === undefined
			? null
			: await cashSplitBounds(c.env.DB, tx.id, cashAmountCents);

	const cashSplit =
		cashAmountCents === undefined || bounds === null
			? null
			: {
					amountCents: cashAmountCents,
					linkedRefundsCents: bounds.linkedRefundsCents,
					partsCents: bounds.partsCents,
				};

	const asked = decided(editTransaction.decide({ read, cashSplit }, null));

	if (asked.kind === "refuse") {
		if (cashSplit && asked.refusal._tag === "RefundsExceedAmount")
			return showErrors({
				amount: `Linked refunds add up to ${formatCents(cashSplit.linkedRefundsCents)}, so the amount can't be less than that.`,
			});

		if (cashSplit && asked.refusal._tag === "PartsDontAddUp")
			return partsBroken(cashSplit.amountCents, cashSplit.partsCents);

		return formErrors();
	}

	if (!parsed.ok) return formErrors();

	let edit: Edit = parsed.value;
	let made: { id: number; name: string } | null = null;

	if (named?.ok) {
		const created = await makeCategory(c.env.DB, named.value);

		if (!created.ok) return showErrors({ newCategory: created.error });
		edit = { ...parsed.value, categoryId: created.id };
		made = { id: created.id, name: named.value.name };
	}

	const editToSave = {
		...edit,
		refundOfId: refundOfId === current ? undefined : refundOfId,
	};

	if (cashParsed) {
		Object.assign(editToSave, {
			cashDate: cashValues?.date,
			cashAmountCents: cashParsed.amountCents,
		});
	}

	const result = await saveEdit(
		c.env.DB,
		tx.id,
		editToSave,
		actor(c),
		correction?.split,
	).catch(async (error) => {
		if (made) await unmakeCategory(c.env.DB, made.id);
		throw error;
	});

	if (!result.saved) {
		if (made) await unmakeCategory(c.env.DB, made.id);

		if ("split" in result)
			return correction ? correction.refused(result.split) : c.notFound();

		if ("personMissing" in result)
			return showErrors(
				{ forPerson: FOR_PERSON_ERROR },
				undefined,
				await householdPeopleList(c.env.DB),
			);

		return "refundLeftCents" in result
			? showErrors({
					refund:
						result.refundPurchase && result.refundPurchase.id !== refundOfId
							? refundPartTooBigMessage(
									result.refundLeftCents,
									refundPurchaseLabel(result.refundPurchase, tx.date),
								)
							: refundTooBigMessage(result.refundLeftCents),
				})
			: result.cashError === "split"
				? partsBroken(cashParsed?.amountCents ?? 0, result.amountCents)
				: showErrors({
						amount: `Linked refunds add up to ${formatCents(result.refundCents)}, so the amount can't be less than that.`,
					});
	}

	const turnsDownSuggestions =
		parsed.value.keepBankName === true &&
		parsed.value.nameChanged !== false &&
		parsed.value.nameScope !== "one";

	const storeName =
		(parsed.value.nameChanged === false || parsed.value.nameScope === "one"
			? tx.merchantName
			: parsed.value.displayName) ??
		(turnsDownSuggestions ? tidyName(tx.rawName) : tx.storeName);

	const excludedNow = excludedAfterSave(tx, { ...parsed.value, refundOfId });
	const paysBillOrPlan = tx.paysBill === true || tx.paysPlan === true;
	const countedBefore = isIncluded(tx.excluded, paysBillOrPlan);
	const countsNow = isIncluded(excludedNow, paysBillOrPlan);
	const putBackInBudget = tx.markedTransfer && countsNow && !countedBefore;

	const ruleOfferRecord =
		parsed.value.categoryId === null ||
		(parsed.value.categoryId === tx.categoryId && !putBackInBudget)
			? null
			: await ruleOfferForTransaction(c.env.DB, tx.id, parsed.value.categoryId);

	const offerCategory = categories.find(
		(cat) => cat.id === parsed.value.categoryId,
	);

	const ruleOffer =
		ruleOfferRecord && offerCategory
			? {
					...ruleOfferRecord,
					merchant: storeName,
					category: offerCategory.name,
					back,
					transactionId: tx.id,
				}
			: undefined;

	const addedName =
		parsed.value.nameChanged !== false &&
		parsed.value.displayName !== null &&
		parsed.value.displayName !== tx.merchantName;

	const addedNote = parsed.value.note !== null && parsed.value.note !== tx.note;

	const changedDetails =
		(parsed.value.kind !== undefined && parsed.value.kind !== tx.kind) ||
		(parsed.value.forPersonId !== undefined &&
			parsed.value.forPersonId !== tx.forPersonId);

	const after = await getTransaction(c.env.DB, tx.id);

	const guessAgain = oneOffGuessesAgain({
		edit,
		current: {
			categoryId: tx.categoryId,
			categorySource: tx.categorySource,
		},
		postedCategory: edit.categoryId,
		row: {
			included: isIncluded(excludedNow, paysBillOrPlan),
			isSplit: tx.isSplit === true,
			income: after?.income ?? parsed.value.income,
			followsPurchase:
				refunds.some((p) => p.id === refundOfId && !p.excluded) &&
				followsPurchaseAfterSave(tx, { ...parsed.value, refundOfId }),
		},
	});

	if (
		((addedName || addedNote || changedDetails) &&
			tx.categoryId === null &&
			edit.categoryId === null) ||
		guessAgain
	)
		c.executionCtx.waitUntil(askAgain(c.env, tx.id));

	const likely = made
		? {
				savedId: tx.id,
				savedDate: cashValues?.date ?? tx.date,
				savedCents: cashParsed?.amountCents ?? tx.amountCents,
				back,
				categoryId: made.id,
				categoryName: made.name,
				rows: await likelyTransactions(c.env.DB, tx.id, made.name, today),
			}
		: null;

	const panel = likely && likely.rows.length > 0 ? likely : null;

	if (!c.req.header("HX-Request")) {
		if (ruleOffer) return renderRuleOffer(c, today, back, ruleOffer, tx.id);

		if (panel) return renderLikely(c, today, filters, panel);

		return c.redirect(back, 303);
	}

	const name = after?.displayName ?? tx.displayName;
	const unnamed = after?.nameSuggested === true;

	const category =
		made?.name ?? categories.find((cat) => cat.id === edit.categoryId)?.name;

	const saved = unnamed
		? "Saved."
		: guessAgain
			? `Saved ${name}. ${GUESSES_AGAIN}`
			: category
				? `Saved. ${name} is now ${category}.`
				: `Saved ${name}.`;

	const exclusion =
		excludedNow && !tx.excluded
			? tx.paysBill
				? " It still counts while it pays a bill."
				: tx.paysPlan
					? " It still counts while it pays a planned expense."
					: " It's excluded from the budget."
			: countsNow && !countedBefore
				? " It counts in the budget again."
				: "";

	const keptWords = unnamed
		? "Kept the details."
		: guessAgain
			? `Kept the details for ${name}. ${GUESSES_AGAIN}`
			: `Kept the details for ${name}.`;

	const planWords = result.planUnlinked
		? " Its payment is no longer linked."
		: "";

	const saveWords = (keptDetails ? keptWords : saved) + exclusion + planWords;

	const toastWords = unnamed
		? keptDetails
			? "Kept details."
			: "Saved."
		: keptDetails
			? `Kept details for ${name}`
			: `Saved ${name}`;

	const toastMessage = result.planUnlinked
		? `${unnamed ? toastWords : `${toastWords}.`}${planWords}`
		: toastWords;

	c.header(
		"HX-Trigger",
		hxTrigger({
			toast: {
				message: toastMessage,
				type: "success",
			},
			announce: ruleOffer
				? ruleOfferAnnouncement(ruleOffer, saveWords)
				: saveWords,
		}),
	);
	c.header("HX-Push-Url", back);

	if (ruleOffer)
		return renderRuleOffer(c, today, back, ruleOffer, tx.id, tx.id);

	if (panel) return renderLikely(c, today, filters, panel, tx.id, Date.now());

	return renderList(c, today, filters, { focusId: tx.id, savedId: tx.id });
}

export function pendingEditForm(
	pendingEdit: string,
	totalCents: number,
): FormData {
	const form = new FormData();
	new URLSearchParams(pendingEdit).forEach((value, key) => {
		form.append(key, value);
	});
	form.set("amount", centsToAmount(totalCents));

	return form;
}
