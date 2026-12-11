import { z } from "zod";
import { STILL_UNPAID_BILLS_SQL } from "../../bills/unpaid";
import type { TransactionKind } from "../../transactions/kind";
import {
	type NameSource,
	nameSource,
	offeredNames,
	shownName,
} from "../../transactions/name-suggestions";
import type { OwnedRow } from "../../transactions/rename";
import { countedTransferSql } from "../../transactions/rule-offer";
import { tidyName } from "../../transactions/tidy-name";
import { linesShown, readAiSwitches } from "../ai-switches";
import {
	COUNTED_JOINS,
	countedMonthSql,
	FOLLOWS_PURCHASE,
	includedSql,
	paysBillSql,
	paysPlanSql,
} from "../counted-month";
import { maybeIncomeConfidenceSql } from "../income";
import {
	merchantColumnSql,
	merchantKeySql,
	sameMerchantSql,
} from "../merchant-key";
import { jevSaysMixedSql } from "../mixed-trip";
import { ownNameSql } from "../own-name";
import { movingSql, refundedByOthersSql } from "../refunded";
import { parseStoredWith } from "../stored-shape";
import { lineGuessSql, shownLineSql } from "../suggestions-queue";
import {
	BILL_NAME_COLUMN,
	type ListRow,
	MAYBE_CATEGORY_COLUMNS,
	MAYBE_CATEGORY_JOINS,
	NAME_SUGGESTION_COLUMNS,
	type NameSuggestionColumns,
	PENDING_SQL,
	PLAN_NAME_COLUMN,
	REFUNDED_COLUMN,
} from "./queries";

const COUNTED_MONTH = countedMonthSql();

export type TransactionDetail = ListRow & {
	detailsVisible: boolean;
	noteGuessed: boolean;
	kind: TransactionKind | null;
	kindGuessed: boolean;
	forPersonId: number | null;
	forPersonName: string | null;
	forPersonGuessed: boolean;
	/** A person explicitly reviewed this credit as non-income; Jev's settled state is separate. */
	creditReviewedByUser: boolean;
	/** Who set the exclusion ("plaid", "jev" or "user"), or null when none did; a review as non-income lifts only Plaid's. */
	excludedSource: string | null;
	/** Who last settled the income answer ("user" or "jev"), or null when nothing has. */
	incomeSource: string | null;
	accountName: string;
	bankName: string | null;
	accountMask: string | null;
	accountType: string;
	/** The merchant's chosen display name, or null when it falls back to the raw name. */
	merchantName: string | null;
	/** The name given to this transaction alone (decision 101), or null; a split part shows its purchase's. */
	ownName: string | null;
	/** What the store's rows read without a name of their own. */
	storeName: string;
	categorySource: "user" | "merchant_rule" | "bill" | "jev" | null;
	merchantRuleCategoryId: number | null;
	/** The rule's category name, archived or not (the edit panel's chips list only active ones), or null. */
	merchantRuleCategoryName: string | null;
	/** Jev's confidence when Jev picked (or looked at) the category; null otherwise. */
	categoryConfidence: number | null;
	suggestedCategoryId: number | null;
	suggestedCategoryName: string | null;
	/** Jev says the trip looks mixed (#233, decision 113), whoever chose the category; the panel adds looksMixed. */
	jevSaysMixed: boolean;
	/** A transfer for the rule offer (`countedTransferSql`): put back in the budget, it can become a counted pick (#372). */
	markedTransfer: boolean;
	/** The store lookup's line-backed guess is the one the row holds (lineGuessSql, decision 225): the Maybe chip and the edit panel read it. */
	lineGuess: boolean;
	/** The store's line the guess was asked with, while the line is shown (#988); null otherwise. The edit panel draws it under Tally's guess. */
	lookupLine?: string | null;
	/** The other category Jev named, when it is active (#233); the mixed line names it after the pick. */
	alsoCategoryId: number | null;
	alsoCategoryName: string | null;
	/** What the Name row offers (P29 A, decision 101): the suggestions, the store's own name, and the Rename list's counts. */
	nameChoices: NameChoices;
};

export type NameChoices = {
	/** The suggested names still waiting (up to three), in order. */
	names: string[];
	/** Where the names came from: the bank sent them, or Tally guessed (P87 B). */
	source: NameSource;
	/** The store's own name: the bank's text as the list shows it without a choice. */
	tidied: string;
	/** The bank's text as it was sent, which the store's own name line quotes. */
	rawName: string;
	/** The merchant's name as the list shows it: its chosen name, else the store's own name. */
	merchantLabel: string;
	/** Transactions from the merchant, split purchases counted once, this one included unless it is a split part (its purchase is counted). */
	total: number;
	/**
	 * The other transactions from the merchant that have a name of their own (decision 79), newest first;
	 * a split part with its own name is among them, marked `part`.
	 */
	owned: OwnedRow[];
	/** This transaction's own name, or null. */
	thisOwn: string | null;
	/** Tally picked this transaction's category, or it has none and no one set one: a one-off name makes Tally guess again (oneOffGuessesAgain). */
	tallyCategory: boolean;
};

export type RefundPurchase = {
	id: number;
	date: string;
	amountCents: number;
	categoryId: number | null;
	categoryName: string | null;
	/** An excluded purchase isn't offered, and a refund stops following it (it counts on its own). */
	excluded: number;
};

/**
 * The purchases a refund can link to: same merchant (by merchant key, or by raw name), on or before it,
 * within 90 days; a split purchase gives way to its parts. A purchase with nothing left to refund isn't offered.
 * The purchase it's linked to now is always included, so it can be kept.
 */
export async function refundPurchases(
	db: D1Database,
	refund: Pick<
		TransactionDetail,
		"id" | "date" | "amountCents" | "income" | "isSplit" | "refundOfId"
	>,
): Promise<RefundPurchase[]> {
	const isRefund = refund.amountCents < 0 && !refund.income && !refund.isSplit;

	if (!isRefund && refund.refundOfId == null) return [];

	// Stays raw: uses includedSql, sameMerchantSql, refundedByOthersSql, and SQLite date(..., '-90 days').
	const { results } = await db
		.prepare(`SELECT t.id,t.date,t.amount_cents AS amountCents,t.category_id AS categoryId,c.name AS categoryName,CASE WHEN ${includedSql("t")} THEN 0 ELSE 1 END AS excluded
		FROM transactions t LEFT JOIN categories c ON c.id=t.category_id
		WHERE t.id = ?1 OR (?2 AND t.amount_cents>0 AND t.is_split=0 AND ${includedSql("t")}
			AND EXISTS (SELECT 1 FROM transactions r WHERE r.id=?4 AND ${sameMerchantSql("t", "r")})
			AND t.date<=?3 AND t.date>=date(?3,'-90 days') AND t.id!=?4
			AND t.amount_cents > ${refundedByOthersSql("t.id", "?4")})
		ORDER BY t.date DESC,t.id DESC`)
		.bind(refund.refundOfId ?? null, isRefund ? 1 : 0, refund.date, refund.id)
		.all<RefundPurchase>();

	return results;
}

/** The rows the SELECT's json_group_array of json_object writes: name, date and part (0 or 1). */
const OwnedNamesSchema = z.array(
	z.looseObject({
		name: z.string(),
		date: z.string(),
		part: z.custom<number>((v) => typeof v === "number"),
	}),
);

/**
 * The other own-named transactions from a merchant, newest first, from the SELECT's json_group_array of json_object rows
 * (name, date and part, 0 or 1).
 */
export function ownedNamesOf(ownedJson: string): OwnedRow[] {
	const rows = parseStoredWith(OwnedNamesSchema, ownedJson);

	if (rows === null)
		throw new Error("the owned names are not a list of name, date and part");

	return rows
		.map(({ name, date, part }) => ({ name, date, part: part === 1 }))
		.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** One transaction with what the edit panel shows: account, merchant name, and category source. */
export async function getTransaction(
	db: D1Database,
	id: number,
): Promise<TransactionDetail | null> {
	// Stays raw: json_group_array(json_object(...)), MAYBE_CATEGORY_JOINS, COUNTED_JOINS, STILL_UNPAID_BILLS_SQL.
	const r = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.raw_name AS rawName,
				${merchantColumnSql("t", "display_name")} AS merchantName, ${ownNameSql("t")} AS ownName, t.own_name AS thisOwnName, ${merchantColumnSql("t", "default_category_id")} AS merchantRuleCategoryId, (SELECT rc.name FROM categories rc WHERE rc.id = ${merchantColumnSql("t", "default_category_id")}) AS merchantRuleCategoryName, ${NAME_SUGGESTION_COLUMNS}, t.note, t.parent_id AS parentId,
				(SELECT COUNT(*) FROM transactions m WHERE m.parent_id IS NULL AND ${merchantKeySql("m")} = ${merchantKeySql("t")}) AS merchantTotal,
				(SELECT json_group_array(json_object('name', o.own_name, 'date', o.date, 'part', o.parent_id IS NOT NULL)) FROM transactions o WHERE o.id != t.id AND o.own_name IS NOT NULL AND ${merchantKeySql("o")} = ${merchantKeySql("t")}) AS ownedJson,
				(t.note_state = 'guessed') AS noteGuessed, t.kind, t.kind_guessed AS kindGuessed,
				t.for_person_id AS forPersonId, (SELECT name FROM household_people WHERE id = t.for_person_id) AS forPersonName, t.for_person_guessed AS forPersonGuessed,
				t.is_split AS isSplit, NULL AS parentName,
				t.split_removed_from_cents AS splitRemovedFromCents, ${STILL_UNPAID_BILLS_SQL("t.split_removed_bills")} AS splitRemovedBills,
				t.refund_of_id AS refundOfId, rp.date AS refundPurchaseDate, t.refund_unlinked_purchase_date AS refundUnlinkedPurchaseDate, ${FOLLOWS_PURCHASE} AS followsPurchase,
				${REFUNDED_COLUMN},
				t.excluded, t.excluded_source AS excludedSource, ${paysBillSql("t")} AS paysBill, ${paysPlanSql("t")} AS paysPlan, ${PLAN_NAME_COLUMN},
				${BILL_NAME_COLUMN},
				${PENDING_SQL} AS pending, t.flag_income AS income, ${maybeIncomeConfidenceSql("t")} AS incomeConfidence, t.category_source AS categorySource, t.category_confidence AS categoryConfidence,
				t.credit_reviewed AS creditReviewed, (t.credit_reviewed_by = 'user') AS creditReviewedByUser, t.income_source AS incomeSource,
				c.id AS categoryId, c.name AS categoryName, c.icon AS categoryIcon, c.color AS categoryColor,
				t.jev_category_id AS suggestedCategoryId, maybeCat.name AS suggestedCategoryName,
				alsoCat.id AS alsoCategoryId, alsoCat.name AS alsoCategoryName, CASE WHEN ${jevSaysMixedSql("t")} THEN 1 ELSE 0 END AS jevSaysMixed,
				${countedTransferSql("t")} AS markedTransfer,
				${MAYBE_CATEGORY_COLUMNS},
				(${lineGuessSql("t")}) AS lineGuess,
				${shownLineSql("t")} AS lookupLine,
				CASE WHEN ${COUNTED_MONTH} != substr(t.date,1,7) THEN ${COUNTED_MONTH} END AS countsInMonth,
				a.name AS accountName, a.mask AS accountMask, a.type AS accountType, pi.institution_name AS bankName
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			LEFT JOIN plaid_items pi ON pi.id = a.plaid_item_id
			-- The panel edits the transaction's own category; a linked refund's purchase's is shown separately.
			LEFT JOIN categories c ON c.id = t.category_id
			${MAYBE_CATEGORY_JOINS}
			LEFT JOIN categories alsoCat ON alsoCat.id = t.jev_also_category_id AND alsoCat.archived = 0
			LEFT JOIN transactions p ON p.id = t.parent_id
			${COUNTED_JOINS}
			WHERE t.id = ?`,
		)
		.bind(id)
		.first<
			Omit<
				TransactionDetail,
				| "excluded"
				| "paysBill"
				| "paysPlan"
				| "planName"
				| "income"
				| "creditReviewed"
				| "noteGuessed"
				| "kindGuessed"
				| "forPersonGuessed"
				| "creditReviewedByUser"
				| "displayName"
				| "storeName"
				| "nameChoices"
				| "isSplit"
				| "followsPurchase"
				| "pending"
				| "jevSaysMixed"
				| "markedTransfer"
				| "lineGuess"
				| "lookupLine"
			> &
				NameSuggestionColumns & {
					jevSaysMixed: number;
					markedTransfer: number;
					lineGuess: number;
					lookupLine: string | null;
					merchantTotal: number;
					ownedJson: string;
					thisOwnName: string | null;
					excluded: number;
					paysBill: number;
					paysPlan: number;
					planName: string | null;
					income: number;
					creditReviewed: number;
					creditReviewedByUser: number;
					incomeConfidence: number | null;
					isSplit: number;
					followsPurchase: number;
					pending: number;
					noteGuessed: number;
					kindGuessed: number;
					forPersonGuessed: number;
				}
		>();

	if (!r) return null;

	const {
		suggestedNames,
		suggestionStatus,
		merchantKey,
		merchantTotal,
		ownedJson,
		thisOwnName,
		...row
	} = r;

	const switches = await readAiSwitches(db);

	const {
		categories: categoriesOn,
		names: namesOn,
		details: detailsOn,
		income: incomeOn,
	} = switches;

	const merchant = {
		stored: suggestedNames,
		status: suggestionStatus,
		key: merchantKey,
		namesOn,
	};

	const shown = shownName({
		...merchant,
		chosen: r.merchantName,
		ownName: r.ownName,
		rawName: r.rawName,
	});

	const storeName = shownName({
		...merchant,
		chosen: r.merchantName,
		rawName: r.rawName,
	}).name;

	const offered = r.merchantName ? [] : offeredNames(merchant, r.rawName);
	const tidied = tidyName(r.rawName);

	const owned = ownedNamesOf(ownedJson);

	return {
		...row,
		detailsVisible: detailsOn,
		excluded: r.excluded === 1,
		paysBill: r.paysBill === 1,
		paysPlan: r.paysPlan === 1,
		planName: r.planName,
		income: r.income === 1,
		incomeConfidence: incomeOn ? r.incomeConfidence : null,
		maybeCategoryName: categoriesOn ? row.maybeCategoryName : null,
		maybeCategoryNew: categoriesOn && Boolean(row.maybeCategoryNew),
		suggestedCategoryId: categoriesOn ? row.suggestedCategoryId : null,
		suggestedCategoryName: categoriesOn ? row.suggestedCategoryName : null,
		creditReviewed: r.creditReviewed === 1,
		note: r.noteGuessed === 1 && !detailsOn ? null : r.note,
		noteGuessed: r.noteGuessed === 1 && detailsOn,
		kind: r.kindGuessed === 1 && !detailsOn ? null : r.kind,
		kindGuessed: r.kindGuessed === 1 && detailsOn,
		forPersonId: r.forPersonGuessed === 1 && !detailsOn ? null : r.forPersonId,
		forPersonName:
			r.forPersonGuessed === 1 && !detailsOn ? null : r.forPersonName,
		forPersonGuessed: r.forPersonGuessed === 1 && detailsOn,
		creditReviewedByUser: r.creditReviewedByUser === 1,
		isSplit: r.isSplit === 1,
		followsPurchase: r.followsPurchase === 1,
		pending: r.pending === 1,
		jevSaysMixed: categoriesOn && r.jevSaysMixed === 1,
		markedTransfer: r.markedTransfer === 1,
		lineGuess: r.lineGuess === 1,
		lookupLine: linesShown(switches) ? (r.lookupLine ?? null) : null,
		displayName: shown.name,
		storeName,
		nameSuggested: shown.suggested,
		nameFromBank: shown.fromBank,
		nameChoices: {
			names: offered,
			source: nameSource(offered, merchantKey),
			tidied,
			rawName: r.rawName,
			merchantLabel: r.merchantName ?? tidied,
			total: merchantTotal,
			owned,
			thisOwn: thisOwnName,
			tallyCategory:
				r.categorySource === "jev" ||
				(r.categoryId === null && r.categorySource === null),
		},
	};
}

/**
 * A refund linked to a purchase or one of its parts.
 */
export type LinkedRefund = {
	id: number;
	date: string;
	amountCents: number;
	isSplit: boolean;
	parentId: number | null;
	follows: boolean;
	movesWithParent: boolean;
	movingCents: number;
};

/**
 * The refunds linked to a purchase or its parts, oldest first: the ones a split change affects.
 * `self` includes refunds of the purchase itself.
 */
export async function linkedRefunds(
	db: D1Database,
	id: number,
	self: boolean,
): Promise<LinkedRefund[]> {
	// Stays raw: uses FOLLOWS_PURCHASE, movingSql, and SQLite IS comparison.
	const { results } = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.is_split AS isSplit,
				t.parent_id AS parentId, ${FOLLOWS_PURCHASE} AS follows,
				t.refund_of_id IS (SELECT p.refund_of_id FROM transactions p WHERE p.id = t.parent_id) AS movesWithParent,
				${movingSql("t.id")} AS movingCents
			FROM transactions t JOIN transactions rp ON rp.id = t.refund_of_id
			WHERE t.refund_of_id IN (SELECT id FROM transactions WHERE parent_id = ?1${self ? " OR id = ?1" : ""})
			ORDER BY t.date, t.id`,
		)
		.bind(id)
		.all<{
			id: number;
			date: string;
			amountCents: number;
			isSplit: number;
			parentId: number | null;
			follows: number;
			movesWithParent: number;
			movingCents: number;
		}>();

	return results.map((row) => ({
		id: row.id,
		date: row.date,
		amountCents: row.amountCents,
		isSplit: row.isSplit === 1,
		parentId: row.parentId,
		follows: row.follows === 1,
		movesWithParent: row.movesWithParent === 1,
		movingCents: row.movingCents,
	}));
}

/**
 * Whether the split sheet asks which part a linked refund goes with, and saveSplit moves it (decision 99).
 */
export const offeredToSplit = (refund: LinkedRefund) =>
	refund.parentId === null &&
	refund.follows &&
	(!refund.isSplit || refund.movingCents > 0);
