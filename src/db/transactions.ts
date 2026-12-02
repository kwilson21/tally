import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import * as Schema from "effect/Schema";
import type { JevInput } from "../ai/categorize";
import { confidenceBasisPoints } from "../ai/confidence";
import type { Decision } from "../ai/decide";
import { unsureBounds } from "../ai/maybe";
import {
	movePartDismissalsSql,
	purchaseDismissalsToPartsSql,
} from "../bills/split-dismissals";
import {
	parseUnpaidBills,
	STILL_UNPAID_BILLS_SQL,
	type UnpaidBill,
} from "../bills/unpaid";
import { householdToday } from "../dates";
import type { ExcludedBreakdown } from "../how-it-works/examples";
import { gaveUpSql, openSql } from "../machines/jev-retry";
import {
	type Edit,
	excludedAfterSave,
	excludeKept,
	followsPurchaseAfterSave,
	includedTransferCredit,
	merchantRuleChange,
} from "../transactions/edit";
import {
	type AmountSearch,
	type Filters,
	likePattern,
	type SearchMatch,
	type Show,
	searchAmount,
} from "../transactions/filters";
import type { TransactionKind } from "../transactions/kind";
import {
	type NameSource,
	nameSource,
	offeredNames,
	shownName,
	usableSuggestedNames,
} from "../transactions/name-suggestions";
import { type OwnedRow, oneOffGuessesAgain } from "../transactions/rename";
import { countedTransferSql } from "../transactions/rule-offer";
import type { SplitPart } from "../transactions/split";
import { tidyName } from "../transactions/tidy-name";
import { jevAnswerLogStatement, KEPT_NAME_LOG_SQL } from "./ai-log";
import {
	linesShown,
	readAiSwitches,
	STILL_ON_SQL,
	stillOnKeys,
} from "./ai-switches";
import {
	COUNTED_JOINS,
	COUNTED_SPENDING,
	countedCategorySql,
	countedMonthSql,
	FOLLOWS_PURCHASE,
	followsPurchase,
	INCLUDED,
	INCLUDED_ROW,
	includedSql,
	isIncluded,
	jevAsksAboutSql,
	markedTransferSql,
	PAYS_A_BILL_OR_PLAN,
	paysBillOrPlanSql,
	paysBillSql,
	paysPlanSql,
} from "./counted-month";
import { maybeIncomeConfidenceSql, plaidSetIncomeSql } from "./income";
import {
	merchantColumnSql,
	merchantKeySql,
	merchantNamesJsonSql,
	sameMerchantSql,
} from "./merchant-key";
import { SETTLE_SUGGESTION_SQL } from "./merchant-names";
import { CLEAR_MERCHANT_RULE_SQL } from "./merchant-rules";
import { jevSaysMixedSql } from "./mixed-trip";
import { neverSuggestedSql } from "./never-suggest";
import { afterNoteEvent, type NoteState, QUEUED_NOTE_SQL } from "./note-state";
import { ownNameSql } from "./own-name";
import { isPlaidTransferSql } from "./plaid-transfers";
import { unlinkUnfitCashPlanPaymentsSql } from "./planned-expenses";
import {
	movingSql,
	refundedByOthersSql,
	refundFitsSql,
	refundLeftCents,
	splitPartMisfitSql,
	unlinkSplitOverRefundedSql,
} from "./refunded";
import { leftEmpty } from "./refused";
import {
	billPayments,
	bills,
	householdPeople,
	plannedExpenses,
	transactions,
} from "./schema";
import { withTurnGuard } from "./sorting-turn";
import { parseStoredWith } from "./stored-shape";
import {
	categoryMaybeSql,
	lineGuessSql,
	shownLineSql,
} from "./suggestions-queue";

/** A note is empty only when it contains no non-space text; Jev, Workers AI and saves share this rule. */
/** Whether a value is a number, such as a purchase's or a person's id, before a rule branches on it. */
const isNumber = (value: unknown): value is number => typeof value === "number";

const EMPTY_NOTE = "(t.note IS NULL OR trim(t.note) = '')";

const COUNTED_MONTH = countedMonthSql();
const COUNTED_CATEGORY = countedCategorySql();

// A split part is its own row, stored as posted; it is as pending as its parent (the purchase), read
// from the parent so there's nothing to keep in sync. Needs the parent joined as `p`.
const PENDING_SQL =
	"CASE WHEN t.parent_id IS NOT NULL THEN p.pending ELSE t.pending END";

export type ListRow = {
	id: number;
	date: string;
	amountCents: number;
	rawName: string;
	displayName: string;
	note: string | null;
	noteGuessed?: boolean;
	/** As stored: a person's or a machine's exclusion. A payment linked to a bill counts all the same (`paysBill`). */
	excluded: boolean;
	/** Linked to a bill's occurrence: it counts in Spent whatever its exclusion, and isn't shown as excluded. */
	paysBill?: boolean;
	/** The linked bill whose payment this transaction is. */
	billName?: string | null;
	/** Linked to a planned expense: it counts whatever its exclusion, as a bill's payment does (decision 82), and `planName` says which. */
	paysPlan?: boolean;
	planName?: string | null;
	income: boolean;
	incomeConfidence?: number | null;
	creditReviewed: boolean;
	categoryId: number | null;
	categoryName: string | null;
	categoryIcon: string | null;
	categoryColor: string | null;
	countsInMonth?: string | null;
	parentId?: number | null;
	parentName?: string | null;
	parentBillName?: string | null;
	isSplit?: boolean;
	splitRemovedFromCents?: number | null;
	/** The bills a bank change's removed split unlinked, as JSON (decision 99); read with parseUnpaidBills. */
	splitRemovedBills?: string | null;
	refundOfId?: number | null;
	refundPurchaseDate?: string | null;
	/** The purchase's date when a bank change unlinked this refund, until a person links it again (decision 99). */
	refundUnlinkedPurchaseDate?: string | null;
	/** A linked refund whose purchase counts, so it takes that purchase's month and category. */
	followsPurchase?: boolean;
	refundedCents?: number;
	/** The bank hasn't finished it: it counts like any other, and says "Pending" (decision 67). */
	pending?: boolean;
	/** The name is a suggestion nobody has chosen yet, so the row draws it dashed (P29 A, decision 64). */
	nameSuggested?: boolean;
	maybeCategoryName?: string | null;
	maybeCategoryNew?: boolean;
	/** The suggested name is the bank's own, so it has no sparkles icon (P87 B, decision 80). */
	nameFromBank?: boolean;
};

/** What a row needs from its merchant to decide the name it shows (src/transactions/name-suggestions.ts). */
export const NAME_SUGGESTION_COLUMNS = `${merchantNamesJsonSql(merchantKeySql("t"))} AS suggestedNames, ${merchantColumnSql("t", "suggestion_status")} AS suggestionStatus, ${merchantKeySql("t")} AS merchantKey`;

type NameSuggestionColumns = {
	suggestedNames: string | null;
	suggestionStatus: string | null;
	merchantKey: string;
};

// What a row's Maybe chip and "$X refunded" caption read. The list, the edit panel and the likely
// transactions panel all draw rows from these, so a row looks the same in each (src/views/transaction-row.tsx).
/** The joins behind the Maybe chip: Tally's category guess, and the pending suggestion a new category came from. */
export const MAYBE_CATEGORY_JOINS = `LEFT JOIN categories maybeCat ON maybeCat.id = t.jev_category_id AND maybeCat.archived=0
	LEFT JOIN category_suggestions cs ON cs.id = t.category_suggestion_id AND cs.status = 'pending' AND NOT ${neverSuggestedSql("t", "new_category")}`;

/** The Maybe chip's category name (a new one as "new:name"), and whether it is a new one; needs MAYBE_CATEGORY_JOINS. */
export const MAYBE_CATEGORY_COLUMNS = `CASE WHEN cs.id IS NOT NULL AND t.category_id IS NULL AND t.category_source IS NULL THEN 'new:' || cs.name WHEN t.category_id IS NULL AND t.category_source IS NULL AND ${categoryMaybeSql("t")} THEN maybeCat.name END AS maybeCategoryName,
	CASE WHEN cs.id IS NOT NULL THEN 1 ELSE 0 END AS maybeCategoryNew`;

/** What the refunds linked to a purchase add up to, for its "$X refunded" caption. */
export const REFUNDED_COLUMN = `(SELECT COALESCE(-SUM(r.amount_cents),0) FROM transactions r WHERE r.refund_of_id=t.id AND r.is_split=0 AND r.excluded=0 AND r.amount_cents<0 AND r.flag_income=0 AND COALESCE(r.credit_reviewed,0)=1 AND t.excluded=0) AS refundedCents`;

/** The name of the planned expense whose payment this transaction is, on its own link or its split parent's (`paysPlanSql`). */
export const PLAN_NAME_COLUMN = `(SELECT pe.name FROM planned_expenses pe WHERE pe.transaction_id IN (t.id, t.parent_id) LIMIT 1) AS planName`;

/** The bill a payment is linked to, for its "paid … bill" caption; needs `t`. */
export const BILL_NAME_COLUMN = `(SELECT b.name FROM bill_payments bp JOIN bills b ON b.id=bp.bill_id WHERE bp.transaction_id=t.id AND bp.status='linked' LIMIT 1) AS billName`;

/** The month a bill moved the row into, for its "Counts in …" caption, when it isn't the row's own month; needs COUNTED_JOINS. */
export const COUNTS_IN_MONTH_COLUMN = `CASE WHEN ${COUNTED_MONTH} != substr(t.date,1,7) THEN ${COUNTED_MONTH} END AS countsInMonth`;

/**
 * True when a merchant's pending, unchosen suggested names (one per line) hold the search text; one `?`.
 * With the names switch off only the bank's own name is offered (a suggestion equal to the merchant's
 * key, src/transactions/name-suggestions.ts), so only that one can match.
 */
const suggestedNameMatch = (namesOn: boolean) => {
	// With the names switch off only the bank's own name counts: the one name, and it is the merchant's key.
	const bankOnly = `(SELECT COUNT(*) FROM merchant_suggested_names x WHERE x.merchant_key = m.raw_name) = 1 AND EXISTS (SELECT 1 FROM merchant_suggested_names x WHERE x.merchant_key = m.raw_name AND x.name = m.raw_name)`;

	return `EXISTS (SELECT 1 FROM merchants m WHERE m.raw_name = ${merchantKeySql("t")} AND m.suggestion_status = 'pending' AND m.display_name IS NULL${namesOn ? "" : ` AND ${bankOnly}`} AND EXISTS (SELECT 1 FROM merchant_suggested_names n WHERE n.merchant_key = m.raw_name AND n.name LIKE ? ESCAPE '\\'))`;
};

/** The note a row shows; with the details switch off a guessed note is hidden (#314). Needs `t`. */
export const visibleNoteSql = (detailsOn: boolean) =>
	detailsOn
		? "t.note"
		: "CASE WHEN t.note_state = 'guessed' THEN NULL ELSE t.note END";

export const PAGE_SIZE = 25;

// "Needs category" mirrors Home's effective category: linked refunds follow the purchase,
// while held credits and income stay out of spending classification.
/** A transaction that still needs a category (Home's count, Organize's list). Needs `t` and COUNTED_JOINS. */
export const NEEDS_CATEGORY = `${COUNTED_CATEGORY} IS NULL AND ${INCLUDED} AND t.is_split = 0 AND t.flag_income = 0 AND NOT ${FOLLOWS_PURCHASE} AND (t.amount_cents >= 0 OR t.credit_reviewed = 1)`;

/**
 * A credit a person still has to review (decision 70): money in, not reviewed, not income, not a split parent, and in the
 * budget (INCLUDED). Monthly counts and the night's needs-you count both read it. Needs `t` only, so it is self-contained.
 * It needs no "not a refund that follows its purchase" check: a follows-purchase refund is always reviewed, so it can't be here.
 * An included credit flagged as a transfer is held too: the person included it on purpose (#870 and the design issue).
 */
export const HELD_FOR_REVIEW_SQL = `t.amount_cents < 0 AND COALESCE(t.credit_reviewed, 0) = 0 AND t.flag_income = 0 AND t.is_split = 0 AND ${INCLUDED}`;

export const OLDER_NEEDS_CATEGORY_SQL = `SELECT COUNT(*) AS n FROM transactions t ${COUNTED_JOINS}
	WHERE (t.date < ?1 OR (t.date >= ?1 AND t.date < ?2 AND ${COUNTED_MONTH} < ?3))
	AND ${NEEDS_CATEGORY}`;

const bankRowSql = (sql: string) => sql.replaceAll(" AND t.is_split = 0", "");

// Jev must be allowed to classify a new credit as income or another known kind of credit.
export const NEEDS_JEV_CLASSIFICATION = `${INCLUDED} AND t.is_split = 0 AND t.flag_income = 0 AND (((COALESCE(t.income_source, '') != 'user' AND COALESCE(t.credit_reviewed_by, '') != 'user') AND ((t.category_id IS NULL AND t.category_source IS NULL) OR (t.amount_cents < 0 AND COALESCE(t.credit_reviewed, 0) = 0))) OR (t.category_id IS NULL AND t.category_source IS NULL AND t.amount_cents < 0 AND t.credit_reviewed = 1 AND (t.income_source = 'user' OR t.credit_reviewed_by = 'user')))`;

/**
 * What each Show choice holds (spec §8.4, decision 74), once COUNTED_JOINS and the split parent `p`
 * are joined. The kinds can overlap: a refund that follows its purchase is both Spending and a Refund.
 * "In the budget" is `INCLUDED` throughout: a payment linked to a bill counts whatever its exclusion
 * (decision 83), so it is never Excluded, and Refunds and Excluded never share a row.
 * - Spending: what Home counts, so the list adds up to Home's Spent.
 * - Income: flagged income.
 * - Refunds: money in (a negative amount) that isn't income or a transfer and is in the budget or
 *   waiting to be, so a refund nobody linked and a credit nobody has identified are here. A credit
 *   linked to a bill is here whatever its transfer flag or exclusion, since it is never Excluded
 *   (spec §8.5). A split refund shows by its parts, as it counts; a part doesn't carry its parent's
 *   income or transfer flag, so it is a refund only when its parent isn't income or a transfer either.
 * - Excluded: left out of the budget, where transfers and card payments go (the old Excluded chip),
 *   so not a payment linked to a bill (spec §8.5). A split shows by its parts, as the others do, so
 *   it lists exactly what How Tally works' excluded count counts (`excludedBreakdown`).
 */
const SHOW_SQL: Record<Show, string | null> = {
	all: null,
	spending: `(${COUNTED_SPENDING})`,
	income: "t.flag_income = 1",
	refunds: `(t.amount_cents < 0 AND t.flag_income = 0 AND COALESCE(p.flag_income, 0) = 0 AND t.is_split = 0
		AND (${paysBillOrPlanSql("t")} OR (t.excluded = 0 AND t.flag_transfer = 0 AND COALESCE(p.flag_transfer, 0) = 0)))`,
	excluded: `(NOT ${INCLUDED} AND t.is_split = 0)`,
};

const RAW_SHOW_SQL: Record<Show, string | null> = {
	...SHOW_SQL,
	spending: bankRowSql(SHOW_SQL.spending ?? ""),
	refunds: bankRowSql(SHOW_SQL.refunds ?? ""),
	excluded: bankRowSql(SHOW_SQL.excluded ?? ""),
};

/**
 * What the filters match, as SQL (#211, #321): the joins their terms read, and the terms with their binds,
 * in order, to be AND-ed. The list and Select all share it, so a filter added later reaches both.
 */
export function filterMatch(
	f: Filters,
	namesOn: boolean,
	detailsOn: boolean,
	ids?: number[],
	splitParents = false,
) {
	const where: string[] = [];
	const args: (string | number)[] = [];
	const rowMonth = f.raw ? "substr(t.date,1,7)" : COUNTED_MONTH;
	const rowCategory = f.raw ? "t.category_id" : COUNTED_CATEGORY;

	if (f.month !== "all") {
		where.push(`${rowMonth} = ?`);
		args.push(f.month);
	}

	if (f.category !== null) {
		where.push(`${rowCategory} = ?`);

		if (!f.raw) where.push("t.is_split = 0");
		args.push(f.category);
	}

	if (f.account !== null) {
		where.push("t.account_id = ?");
		args.push(f.account);
	}

	if (f.uncategorized && !f.raw) where.push(NEEDS_CATEGORY);

	// The bank sent one transaction; a split's parts are a person's own division of it (the demo's raw view).
	if (f.raw) where.push("t.parent_id IS NULL");

	// Ticked rows that are not in the list on screen (#350): split parents have no tick, and an unknown id drops out.
	// Start here names a split parent too, since its line is still the bank's (splitParents).
	if (ids) {
		where.push(
			`${splitParents ? "" : "t.is_split = 0 AND "}t.id IN (SELECT value FROM json_each(?))`,
		);
		args.push(JSON.stringify(ids));
	}

	const shown = (f.raw ? RAW_SHOW_SQL : SHOW_SQL)[f.show];

	if (shown) where.push(shown);
	// The search's pattern when it looks in categories too (#211), so the count can say whether one matched.
	let categoryPattern: string | null = null;
	// The search's amount, when it looks at amounts, so the count can say whether every row matched by one.
	let amountSearch: AmountSearch | null = null;

	if (f.q) {
		if (f.raw) {
			where.push("t.raw_name LIKE ? ESCAPE '\\'");
			args.push(likePattern(f.q));
		} else {
			// The raw text also matches with each * read as a space, as its tidied name shows it (#93):
			// "google youtube" finds "GOOGLE *YOUTUBE". A name the row shows as a suggestion matches too,
			// while it is offered (the bank's own always, Tally's guesses while the names switch is on), so what a
			// row says can be searched for. A row with its own name shows that instead (shownName), so neither its
			// suggestion nor its merchant's chosen name matches: the chosen name reads own name first, as the list does (#414).
			// A search also finds a category by its name (#211), and an amount (decision 79). A plain whole
			// number matches its amount and the words, so "42" finds "STORE 42" as well as $42.00 to $42.99;
			// with a "$" or a decimal point the search is the amount alone.
			const amount = searchAmount(f.q);
			amountSearch = amount;
			const pattern = likePattern(f.q);
			const alternatives: string[] = [];

			if (amount === null || amount.plain) {
				categoryPattern = pattern;
				alternatives.push(
					`(COALESCE(${ownNameSql("t")}, ${merchantColumnSql("t", "display_name")}, t.raw_name) LIKE ? ESCAPE '\\' OR t.raw_name LIKE ? ESCAPE '\\' OR REPLACE(REPLACE(REPLACE(t.raw_name, '*', ' '), '  ', ' '), '  ', ' ') LIKE ? ESCAPE '\\' OR COALESCE(${visibleNoteSql(detailsOn)}, '') LIKE ? ESCAPE '\\' OR (${ownNameSql("t")} IS NULL AND ${suggestedNameMatch(namesOn)}) OR c.name LIKE ? ESCAPE '\\')`,
				);
				args.push(pattern, pattern, pattern, pattern, pattern, pattern);
			}

			if (amount) {
				alternatives.push("ABS(t.amount_cents) BETWEEN ? AND ?");
				args.push(amount.low, amount.high);
			}

			where.push(`(${alternatives.join(" OR ")})`);
		}
	}

	return {
		joins: `${COUNTED_JOINS}
			LEFT JOIN categories c ON c.id = ${COUNTED_CATEGORY}
			${MAYBE_CATEGORY_JOINS}
			LEFT JOIN transactions p ON p.id = t.parent_id`,
		where,
		args,
		categoryPattern,
		amountSearch,
	};
}

/** One page of transactions matching the filters, newest first. A page past the end shows the last page. */
export async function listTransactions(
	db: D1Database,
	f: Filters,
	/** Only these transactions, unpaged and whatever the filters (see listRowsByIds). */
	ids?: number[],
	/** With `ids`, keep a split parent (Start here's bank line for transaction 110, which the list draws as split). */
	splitParents = false,
): Promise<{
	rows: ListRow[];
	total: number;
	page: number;
	pages: number;
	/** What the rows matched the search by, for the count's note (#211). */
	matched: SearchMatch;
}> {
	const {
		categories: categoriesOn,
		names: namesOn,
		details: detailsOn,
		income: incomeOn,
	} = await readAiSwitches(db);

	const { joins, where, args, categoryPattern, amountSearch } = filterMatch(
		f,
		namesOn,
		detailsOn,
		ids,
		splitParents,
	);

	// The row shows the category it counts in, so a linked refund shows its purchase's.
	const from = `FROM transactions t
			${joins}
			${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`;

	// What the rows matched, in the same statement as the count (#211): whether any counted row matched by its
	// category's name (an archived category counts too, as the search does), and, for a plain number, whether
	// every counted row matched by its amount. A row that matched by its words alone breaks the second; with no
	// row counted it holds, as it does for an amount-only search, so the count names the amount then.
	const countColumns = ["COUNT(*) AS n"];
	const countArgs: (string | number)[] = [];

	if (amountSearch?.plain) {
		countColumns.push(
			"COALESCE(MIN(CASE WHEN ABS(t.amount_cents) BETWEEN ? AND ? THEN 1 ELSE 0 END), 1) AS allAmount",
		);
		countArgs.push(amountSearch.low, amountSearch.high);
	}

	if (categoryPattern !== null) {
		countColumns.push(
			"MAX(CASE WHEN c.name LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END) AS categoryHit",
		);
		countArgs.push(categoryPattern);
	}

	const counted = await db
		.prepare(`SELECT ${countColumns.join(", ")} ${from}`)
		.bind(...countArgs, ...args)
		.first<{
			n: number;
			allAmount?: number | null;
			categoryHit?: number | null;
		}>();

	const total = counted?.n ?? 0;

	const matched: SearchMatch = {
		category: counted?.categoryHit === 1,
		allByAmount:
			amountSearch !== null &&
			(!amountSearch.plain || counted?.allAmount === 1),
	};

	const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	const page = Math.min(f.page, pages);

	const { results } = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.raw_name AS rawName,
				${merchantColumnSql("t", "display_name")} AS merchantName, ${ownNameSql("t")} AS ownName, ${NAME_SUGGESTION_COLUMNS}, ${f.raw ? "NULL" : visibleNoteSql(detailsOn)} AS note, ${f.raw ? "0" : `CASE WHEN t.note_state = 'guessed' AND ${detailsOn ? "1" : "0"} = 1 THEN 1 ELSE 0 END`} AS noteGuessed, t.parent_id AS parentId,
				t.is_split AS isSplit, ${merchantColumnSql("p", "display_name")} AS parentMerchantName, ${ownNameSql("p")} AS parentOwnName, ${merchantNamesJsonSql(merchantKeySql("p"))} AS parentSuggestedNames, ${merchantColumnSql("p", "suggestion_status")} AS parentSuggestionStatus, ${merchantKeySql("p")} AS parentMerchantKey, p.raw_name AS parentRawName,
				t.split_removed_from_cents AS splitRemovedFromCents, ${STILL_UNPAID_BILLS_SQL("t.split_removed_bills")} AS splitRemovedBills,
				t.refund_of_id AS refundOfId, rp.date AS refundPurchaseDate, t.refund_unlinked_purchase_date AS refundUnlinkedPurchaseDate, ${FOLLOWS_PURCHASE} AS followsPurchase,
				${REFUNDED_COLUMN},
				t.excluded, ${paysBillSql("t")} AS paysBill, ${paysPlanSql("t")} AS paysPlan, ${PLAN_NAME_COLUMN},
				${BILL_NAME_COLUMN},
				(SELECT b.name FROM bill_payments bp JOIN bills b ON b.id=bp.bill_id WHERE bp.transaction_id=p.id AND bp.status='linked' LIMIT 1) AS parentBillName,
				${PENDING_SQL} AS pending, t.flag_income AS income, t.credit_reviewed AS creditReviewed, ${maybeIncomeConfidenceSql("t")} AS incomeConfidence,
				c.id AS categoryId, c.name AS categoryName, c.icon AS categoryIcon, c.color AS categoryColor,
				${MAYBE_CATEGORY_COLUMNS},
				${COUNTS_IN_MONTH_COLUMN}
			${from}
			ORDER BY t.date DESC, t.id DESC
			${ids ? "" : `LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`}`,
		)
		.bind(...args)
		.all<
			Omit<
				ListRow,
				| "excluded"
				| "paysBill"
				| "paysPlan"
				| "planName"
				| "income"
				| "creditReviewed"
				| "noteGuessed"
				| "displayName"
				| "isSplit"
				| "followsPurchase"
				| "pending"
			> &
				NameSuggestionColumns & {
					merchantName: string | null;
					ownName: string | null;
					parentMerchantName: string | null;
					parentOwnName: string | null;
					parentSuggestedNames: string | null;
					parentSuggestionStatus: string | null;
					parentMerchantKey: string | null;
					parentRawName: string | null;
					excluded: number;
					paysBill: number;
					paysPlan: number;
					planName: string | null;
					income: number;
					creditReviewed: number;
					incomeConfidence: number | null;
					isSplit: number;
					followsPurchase: number;
					pending: number;
					noteGuessed: number;
				}
		>();

	// A person's chosen name wins; until then the first pending suggestion, shown dashed; otherwise the
	// bank's raw text, tidied for display (spec §7). A split part's "Split from" caption names its
	// parent the same way, so it reads as the parent's own row does.
	const rows = results.map(
		({
			merchantName,
			ownName,
			parentMerchantName,
			parentOwnName,
			parentSuggestedNames,
			parentSuggestionStatus,
			parentMerchantKey,
			parentRawName,
			suggestedNames,
			suggestionStatus,
			merchantKey,
			...r
		}) => {
			const shown = shownName({
				chosen: merchantName,
				ownName,
				stored: suggestedNames,
				status: suggestionStatus,
				key: merchantKey,
				rawName: r.rawName,
				namesOn,
			});

			return {
				...r,
				parentName: parentRawName
					? shownName({
							chosen: parentMerchantName,
							ownName: parentOwnName,
							stored: parentSuggestedNames,
							status: parentSuggestionStatus,
							key: parentMerchantKey ?? parentRawName,
							rawName: parentRawName,
							namesOn,
						}).name
					: null,
				excluded: r.excluded === 1,
				paysBill: r.paysBill === 1,
				paysPlan: r.paysPlan === 1,
				planName: r.planName,
				income: r.income === 1,
				incomeConfidence: incomeOn ? r.incomeConfidence : null,
				maybeCategoryName: categoriesOn ? r.maybeCategoryName : null,
				maybeCategoryNew: categoriesOn && Boolean(r.maybeCategoryNew),
				creditReviewed: r.creditReviewed === 1,
				isSplit: r.isSplit === 1,
				followsPurchase: r.followsPurchase === 1,
				pending: r.pending === 1,
				noteGuessed: r.noteGuessed === 1,
				displayName: shown.name,
				nameSuggested: shown.suggested,
				nameFromBank: shown.fromBank,
			};
		},
	);

	return { rows, total, page, pages, matched };
}

/**
 * The given transactions as list rows, whatever the filters: the ticks that aren't on the list on screen
 * (#350). A split parent and an unknown id drop out, so only what the bar can act on is counted.
 */
export async function listRowsByIds(
	db: D1Database,
	ids: number[],
): Promise<ListRow[]> {
	if (ids.length === 0) return [];

	const { rows } = await listTransactions(
		db,
		{
			q: "",
			month: "all",
			category: null,
			account: null,
			show: "all",
			uncategorized: false,
			page: 1,
			raw: false,
		},
		ids,
	);

	return rows;
}

/** Transaction 110 is Local Bakery after a reset (test/seed.test.ts keeps that true); the demo's Start here and Things to try use it. */
export const DEMO_BAKERY_ID = 110;

/** Start here's bank lines (spec §8.8): each is Tally's own row as the list draws it, or null when there is none. */
export type StartHereLines = {
	/** The month the lines are from: transaction 110's, the seed's, or the caller's when 110 is gone. */
	month: string;
	/** The month's latest paycheck. */
	paycheck: ListRow | null;
	/** The month's latest transfer. */
	transfer: ListRow | null;
	/** Transaction 110, Local Bakery after a reset (a split parent keeps its place). */
	bakery: ListRow | null;
	/** The month's bank-dated count, as /transactions?raw=1&month=<month> shows it. */
	lineCount: number;
};

/**
 * The demo's Start here lines (spec §8.8), for the month of transaction 110, which the seed dates in the
 * month it was made for; `fallbackMonth` (today's) is used when 110 is gone, with no bakery line. A line the
 * month doesn't have is null, so the page never shows a made-up row.
 */
export async function startHereRows(
	db: D1Database,
	fallbackMonth: string,
): Promise<StartHereLines> {
	const orm = drizzle(db);

	const bakeryDate = await orm
		.select({ date: transactions.date })
		.from(transactions)
		.where(eq(transactions.id, DEMO_BAKERY_ID))
		.get();

	const month = bakeryDate?.date.slice(0, 7) ?? fallbackMonth;

	const latest = (
		flag: typeof transactions.flagIncome | typeof transactions.flagTransfer,
	) =>
		orm
			.select({ id: transactions.id })
			.from(transactions)
			.where(
				and(
					eq(flag, 1),
					isNull(transactions.parentId),
					sql`substr(${transactions.date}, 1, 7) = ${month}`,
				),
			)
			.orderBy(desc(transactions.date), desc(transactions.id))
			.limit(1)
			.get();

	const [paycheck, transfer] = await Promise.all([
		latest(transactions.flagIncome),
		latest(transactions.flagTransfer),
	]);

	const ids = [paycheck?.id, transfer?.id, DEMO_BAKERY_ID].filter(
		(id): id is number => id !== undefined,
	);

	const [{ rows }, { total }] = await Promise.all([
		listTransactions(
			db,
			{
				q: "",
				month: "all",
				category: null,
				account: null,
				show: "all",
				uncategorized: false,
				page: 1,
				raw: false,
			},
			ids,
			true,
		),
		listTransactions(db, {
			q: "",
			month,
			category: null,
			account: null,
			show: "all",
			uncategorized: false,
			page: 1,
			raw: true,
		}),
	]);

	const line = (id?: number) => rows.find((row) => row.id === id) ?? null;

	return {
		month,
		paycheck: line(paycheck?.id),
		transfer: line(transfer?.id),
		bakery: line(DEMO_BAKERY_ID),
		lineCount: total,
	};
}

/**
 * The rows a bulk action can change (no split parent) that the filters match, whatever the page (#321): what
 * Select all means. Counted on every request, so a changed filter or a new transaction changes the set.
 */
export async function selectableMatchIds(
	db: D1Database,
	f: Filters,
): Promise<number[]> {
	const { names: namesOn, details: detailsOn } = await readAiSwitches(db);
	const match = filterMatch(f, namesOn, detailsOn);

	const { results } = await db
		.prepare(
			`SELECT t.id FROM transactions t ${match.joins} WHERE ${["t.is_split = 0", ...match.where].join(" AND ")}`,
		)
		.bind(...match.args)
		.all<{ id: number }>();

	return results.map((row) => row.id);
}

/**
 * The given ids that are still rows a bulk action can change (not deleted, not a split parent), in the order
 * given: the rule listTransactions' `ids` uses, so a stale tick drops out before anything reads it (#350).
 * One bind for the whole list, so there is no cap on how many.
 */
export async function selectableTickIds(
	db: D1Database,
	ids: number[],
): Promise<number[]> {
	if (ids.length === 0) return [];

	const { results } = await db
		.prepare(
			"SELECT id FROM transactions WHERE is_split = 0 AND id IN (SELECT value FROM json_each(?))",
		)
		.bind(JSON.stringify(ids))
		.all<{ id: number }>();

	const selectable = new Set(results.map((row) => row.id));

	return ids.filter((id) => selectable.has(id));
}

/** How many transactions need a category in a month ('YYYY-MM' or 'all'): the chip and Home's band. */
export async function needsCategoryCount(
	db: D1Database,
	month: string,
	raw = false,
): Promise<number> {
	if (raw) {
		const inMonth = month === "all" ? "" : "substr(t.date,1,7) = ? AND ";

		const statement = db.prepare(
			`SELECT COUNT(*) AS n FROM transactions t ${COUNTED_JOINS} WHERE ${inMonth}t.parent_id IS NULL`,
		);

		const row = await (month === "all"
			? statement
			: statement.bind(month)
		).first<{ n: number }>();

		return row?.n ?? 0;
	}

	const inMonth = month === "all" ? "" : `${COUNTED_MONTH} = ? AND `;

	const statement = db.prepare(
		`SELECT COUNT(*) AS n FROM transactions t ${COUNTED_JOINS} WHERE ${inMonth}${NEEDS_CATEGORY}`,
	);

	const row = await (month === "all"
		? statement
		: statement.bind(month)
	).first<{
		n: number;
	}>();

	return row?.n ?? 0;
}

/** How many uncategorized transactions count before this month, using bounded transaction-date ranges. */
export async function olderNeedsCategoryCount(
	db: D1Database,
	monthStart: string,
): Promise<number> {
	const [year = 0, month = 1] = monthStart.slice(0, 7).split("-").map(Number);
	const nextMonthStart = `${month === 12 ? year + 1 : year}-${String(month === 12 ? 1 : month + 1).padStart(2, "0")}-01`;

	const row = await db
		.prepare(OLDER_NEEDS_CATEGORY_SQL)
		.bind(monthStart, nextMonthStart, monthStart.slice(0, 7))
		.first<{ n: number }>();

	return row?.n ?? 0;
}

/** Months that have transactions, newest first, for the month filter. */
export async function monthsWithTransactions(
	db: D1Database,
): Promise<string[]> {
	const { results } = await db
		.prepare(
			`SELECT DISTINCT ${COUNTED_MONTH} AS month FROM transactions t
			 ${COUNTED_JOINS} ORDER BY month DESC`,
		)
		.all<{ month: string }>();

	return results.map((r) => r.month);
}

/** What the household's empty list means before anything has arrived (spec §8.5). */
export type FirstVisit = "no-bank" | "importing";

/**
 * Null once the household has a transaction in any month. With none at all, "importing" when a
 * connected bank (not disconnected) is linked and "no-bank" when not. Rows aren't scoped to a user,
 * so this is one cheap statement over everything; run it only when the list on screen is empty.
 */
export async function firstVisitState(
	db: D1Database,
): Promise<FirstVisit | null> {
	// stays SQL: one row whose CASE reads two EXISTS over two tables; as a builder query the EXISTS wrappers say less.
	const row = await db
		.prepare(
			`SELECT CASE
				WHEN EXISTS (SELECT 1 FROM transactions) THEN NULL
				WHEN EXISTS (SELECT 1 FROM plaid_items WHERE disconnected_at IS NULL) THEN 'importing'
				ELSE 'no-bank'
			END AS state`,
		)
		.first<{ state: FirstVisit | null }>();

	return row?.state ?? null;
}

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
 * The purchases a refund can link to: same merchant (by merchant key, so a "TARGET 1234" purchase is
 * offered for a "TARGET 5678" refund; or by raw name when either has no merchant name, as before Plaid's
 * merchant name was stored, never across two different merchant names), on or before it, within 90 days; a split purchase gives way to its parts. A purchase
 * with nothing left to refund (other refunds already took every cent) isn't offered, since no refund
 * fits it (spec §8.5). The purchase it's linked to now is always included, so it can be kept.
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
const OwnedNamesSchema = Schema.mutable(
	Schema.Array(
		Schema.Struct({
			name: Schema.String,
			date: Schema.String,
			part: Schema.Number,
		}),
	),
);

/**
 * The other own-named transactions from a merchant, newest first, from the SELECT's json_group_array of json_object rows
 * (name, date and part, 0 or 1). Read with Effect Schema (#1180). The SQL always writes that shape, so text that is not a
 * list of such rows is a bug to show: JSON that does not parse throws the SyntaxError it always threw, and any other shape
 * throws a plain Error with a fixed sentence.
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
					/** 1 when Jev says the trip looks mixed (#233), whoever chose the category (`jevSaysMixedSql`). */
					jevSaysMixed: number;
					markedTransfer: number;
					/** 1 when the row still holds the line-backed guess (lineGuessSql). */
					lineGuess: number;
					/** The line while it is shown, from shownLineSql (the switches are read below). */
					lookupLine: string | null;
					merchantTotal: number;
					/** A JSON array of the other own-named transactions from this merchant (parts included): name, date and whether a part. */
					ownedJson: string;
					/** This row's own name only (a split part's inherited name is not its own), read for the Rename list. */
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

	// A person's chosen name wins; until then the first pending suggestion, shown dashed; otherwise the
	// bank's raw text is tidied for display (spec §7). The panel offers every pending suggestion.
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
 * Sets `excluded`, recording a person as its source only when the value changes. Binds the kept flag (1 when the
 * save leaves Exclude as stored, excludeKept), the posted value, the kept flag again, then the posted value: kept
 * leaves both columns alone.
 */
const EXCLUDE =
	"excluded_source = CASE WHEN ? = 1 OR excluded = ? THEN excluded_source ELSE 'user' END, excluded = CASE WHEN ? = 1 THEN excluded ELSE ? END";

/**
 * Gives a merchant's rule category to every transaction a person hasn't chosen (§7), except a split
 * purchase and a purchase a bank change sent back to its earlier category (§6.1, decision 99). Binds
 * the category, the actor, then what `keyCondition` binds (`= ?` for one key); callers add their own
 * last condition.
 */
export function applyMerchantRuleSql(keyCondition: string): string {
	return `UPDATE transactions SET category_id = ?, category_source = 'merchant_rule', category_confidence = NULL,
	updated_by = ?, updated_at = datetime('now')
WHERE ${merchantKeySql("transactions")} ${keyCondition} AND COALESCE(category_source, '') != 'user'
	AND is_split = 0 AND NOT (split_removed_from_cents IS NOT NULL AND category_id IS NOT NULL)`;
}

export const APPLY_MERCHANT_RULE_SQL = applyMerchantRuleSql("= ?");

/**
 * What saving the edit panel did. A refund link that is more than what's left of its purchase is
 * refused (spec §8.5) with nothing saved, and `refundLeftCents` is what the purchase has left. A split
 * refund with a part that doesn't fit its own purchase (a review as not income makes it count) is refused
 * the same way: `refundPurchase` is the purchase of the first such part, and `refundLeftCents` is what that
 * purchase has left for the whole split. A cash amount is refused when it breaks its parts (`amountCents`
 * is the parts' total) or its linked refunds (`refundCents` is their total, the smallest amount that would
 * fit). With a split correction (saveEdit's splitEdit), a refused correction is `split`, and nothing was saved.
 * `planUnlinked` says a cash date moved its plan's payment out of the plan's month, so the plan is set aside again.
 */
export type SaveEditResult =
	| { saved: true; planUnlinked?: true }
	| {
			saved: false;
			refundLeftCents: number;
			refundPurchase?: {
				id: number;
				date: string;
				amountCents: number;
				categoryName: string | null;
			};
	  }
	| { saved: false; personMissing: true }
	| { saved: false; cashError: "split"; amountCents: number }
	| { saved: false; cashError: "refund"; refundCents: number }
	| { saved: false; split: CashSplitRefusal };

/**
 * Saves the edit panel in one atomic batch: the category (marked as a person's choice when it
 * changes), the note, whether it's excluded, the merchant's display name, and, if asked, the merchant rule, which also
 * recategorizes the merchant's other transactions except ones a person chose (spec §7).
 *
 * Linking a refund to a purchase (spec §6, §8.5) is the one write that can be refused, and so is
 * turning off "Count as income", or reviewing the credit as not income, on a credit that stays linked,
 * which makes it count against its purchase. The check is an UPDATE that changes nothing unless what moves
 * with the refund fits what's left of the purchase (src/db/refunded.ts), so two saves at once can't both
 * fit. A split credit reviewed as not income is checked part by part, each linked part against its own
 * purchase (splitPartMisfitSql), since each part counts there. Every other write in the batch applies only
 * once that has, so a refusal saves nothing, and an error anywhere rolls the link back too. A person
 * linking a refund includes it in the budget, even when it was excluded
 * (`excluded = 0`, `excluded_source = 'user'`); a link that isn't changing is left alone. A For person
 * removed since the panel loaded the household list is refused the same way (`personMissing`).
 *
 * With `splitEdit` (Change the parts, #365), the split's correction shares the batch: its parent and part
 * statements run before the edit's, and its new parts after them. The edit's statements carry the correction's
 * gate (correctCashSplit's), so a refused correction saves nothing of the edit either, and it is returned as
 * `split`. An error anywhere in the batch rolls both back.
 *
 * A cash entry's new date that takes its plan's payment out of the plan's month unlinks the plan in the same batch
 * (`planUnlinked`); the unlink is gated like the rest, so a refused save unlinks nothing.
 */
export async function saveEdit(
	db: D1Database,
	id: number,
	posted: Edit,
	actor: string,
	splitEdit?: CashSplitEdit,
): Promise<SaveEditResult> {
	const current = await db
		.prepare(
			`SELECT ${merchantKeySql("transactions")} AS merchantKey, raw_name AS rawName, amount_cents AS amountCents, category_id AS categoryId, category_source AS categorySource, flag_income AS income, income_source AS incomeSource, credit_reviewed AS creditReviewed, credit_reviewed_by AS creditReviewedBy, flag_transfer AS flagTransfer, COALESCE(${isPlaidTransferSql("transactions.plaid_category")}, 0) AS plaidTransfer, excluded, excluded_source AS excludedSource, parent_id AS parentId, ${paysBillSql("transactions")} AS paysBill, ${paysPlanSql("transactions")} AS paysPlan, (SELECT CASE WHEN ${includedSql("rp")} THEN 0 ELSE 1 END FROM transactions rp WHERE rp.id = transactions.refund_of_id) AS purchaseExcluded, refund_of_id AS refundOfId, is_split AS isSplit, note, note_state AS noteState, kind, kind_guessed AS kindGuessed, for_person_id AS forPersonId, for_person_guessed AS forPersonGuessed FROM transactions WHERE id = ?`,
		)
		.bind(id)
		.first<{
			merchantKey: string;
			rawName: string;
			amountCents: number;
			categoryId: number | null;
			categorySource: string | null;
			income: number;
			incomeSource: string | null;
			creditReviewed: number | null;
			creditReviewedBy: string | null;
			flagTransfer: number;
			/** 1 when Plaid's category is a transfer one (isPlaidTransferSql), whatever Tally's own mark says. */
			plaidTransfer: number;
			excluded: number;
			excludedSource: string | null;
			parentId: number | null;
			paysBill: number;
			paysPlan: number;
			/** The linked purchase's exclusion (1 or 0), or null when nothing is linked. */
			purchaseExcluded: number | null;
			refundOfId: number | null;
			isSplit: number;
			note: string | null;
			noteState: NoteState;
			kind: string | null;
			kindGuessed: number;
			forPersonId: number | null;
			forPersonGuessed: number;
		}>();

	if (!current) throw new Error(`No transaction ${id}`);

	// Turning Exclude off on a transfer credit counts it as income, reviewed by the person (#878). The rest of
	// this save is checked and written from that edit.
	const edit = includedTransferCredit(posted, {
		amountCents: current.amountCents,
		flagTransfer: current.flagTransfer,
		plaidTransfer: current.plaidTransfer === 1,
		excluded: current.excluded,
		income: current.income,
		isSplit: current.isSplit,
		parentId: current.parentId,
		refundOfId: current.refundOfId,
		incomeSource: current.incomeSource,
		creditReviewedByUser: current.creditReviewedBy === "user",
	});

	// The split's correction, when there is one. Its gate is the edit's gate for a split cash entry (below), and its
	// first statements run before the edit's, its new parts after them.
	const splitPrepared = splitEdit
		? await prepareCashSplitCorrection(db, id, splitEdit, actor)
		: null;

	// A correction whose entry or parts changed since its sheet was drawn is refused before any statement runs.
	if (splitPrepared && "refused" in splitPrepared)
		return { saved: false, split: splitPrepared.refused };

	// The purchase this refund is being linked to now: undefined when its link stays as it is, null
	// when it's being unlinked.
	const noteChanged =
		edit.noteProvided !== false &&
		edit.note !== current.note &&
		(current.noteState !== "guessed" ||
			edit.detailsVisible !== false ||
			edit.noteProvided === true);

	// The note's state after this save: a person's words, a person's keeping of a guess, or no change.
	const noteEvent = noteChanged
		? (edit.note ?? "").trim() === ""
			? "person_emptied"
			: "person_wrote"
		: edit.keepDetails
			? "person_kept"
			: null;

	const nextNote: NoteState = noteEvent
		? afterNoteEvent(current.noteState, noteEvent)
		: current.noteState;

	const newLink =
		edit.refundOfId !== undefined && edit.refundOfId !== current.refundOfId
			? edit.refundOfId
			: undefined;

	const linking = isNumber(newLink);

	const incomeChanged =
		edit.incomeWas === undefined
			? (edit.income ? 1 : 0) !== current.income
			: edit.income !== edit.incomeWas;

	const creditReviewChoice = edit.creditReviewed ? 1 : 0;

	const creditReviewChanged =
		edit.creditReviewedProvided === false
			? false
			: edit.creditReviewedWas === undefined
				? edit.creditReviewed !== (current.creditReviewedBy === "user")
				: edit.creditReviewed !== edit.creditReviewedWas;

	const creditReviewByUser =
		creditReviewChanged && !edit.income && creditReviewChoice === 1;

	// A linked credit counts with its purchase once it is reviewed and not income (followsPurchase), so a save
	// that makes it start counting, with the link staying, is checked like a link. followsPurchaseAfterSave says
	// whether it counts once saved, whether by a review as not income or by clearing its income. A save that
	// clears a linked credit's income is checked as it always was, even when the review leaves it uncounted. A
	// panel that still shows income off, saving only a note, clears nothing. (A split parent never counts, only
	// its parts do, and the cap ignores whether a refund is excluded or reviewed.)
	const storedCredit = {
		amountCents: current.amountCents,
		excluded: current.excluded === 1,
		excludedSource: current.excludedSource,
		refundOfId: current.refundOfId,
		income: current.income === 1,
		incomeSource: current.incomeSource,
		creditReviewed: current.creditReviewed === 1,
		creditReviewedByUser: current.creditReviewedBy === "user",
	};

	const startsCounting =
		!followsPurchase(storedCredit) &&
		followsPurchaseAfterSave(storedCredit, edit);

	const recounting =
		newLink === undefined &&
		current.refundOfId !== null &&
		current.isSplit === 0 &&
		(startsCounting ||
			(current.income === 1 &&
				(incomeChanged || creditReviewByUser) &&
				!edit.income))
			? current.refundOfId
			: null;

	// Every other write waits on that check and on the parts check below (baseGate), so a refusal writes
	// nothing at all, and an error anywhere in the batch rolls everything back, link included. For a link, once
	// it has taken the refund's `refund_of_id` is the new purchase, and when it was refused it is not. For a
	// credit that counts again, the same amount check is made by each write. The check's two parameters are
	// numbered from `n`, after the statement's own.
	const linkGate: { sql: (n: number) => string; args: unknown[] } = linking
		? {
				sql: (n) =>
					` AND EXISTS (SELECT 1 FROM transactions WHERE id = ?${n} AND refund_of_id = ?${n + 1})`,
				args: [id, newLink],
			}
		: recounting !== null
			? {
					sql: (n) => ` AND ${refundFitsSql(`?${n}`, `?${n + 1}`)}`,
					args: [id, recounting],
				}
			: { sql: () => "", args: [] };

	// The cash check on its own: the entry is still a cash entry at the amount it's given, its parts add up
	// to it, and its refunds fit within it. The two linking writes wait on this check and the parts check
	// (baseGate), but not on the link check, because the link check reads the link they set. The cash check's
	// answer is the same before or after they run, since it counts refunds of this entry, not of the purchase
	// it links to. With a split correction, the correction's gate is the check instead: the new parts are not in
	// yet when the edit's statements run, so the parts' sum can't match the new amount here.
	const cashGate: { sql: (n: number) => string; args: unknown[] } =
		splitPrepared
			? splitPrepared.gate
			: edit.cashAmountCents === undefined
				? { sql: () => "", args: [] }
				: {
						sql: (n) =>
							` AND EXISTS (SELECT 1 FROM transactions cash WHERE cash.id = ?${n} AND cash.parent_id IS NULL AND cash.account_id IN (SELECT id FROM accounts WHERE type='cash') AND (cash.is_split = 0 OR (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions part WHERE part.parent_id = cash.id) = ?${n + 1}) AND COALESCE((SELECT SUM(ABS(refund.amount_cents)) FROM transactions refund WHERE refund.refund_of_id = cash.id AND refund.is_split = 0 AND refund.amount_cents < 0 AND refund.flag_income = 0), 0) <= ?${n + 1})`,
						args: [id, edit.cashAmountCents],
					};

	// A split credit reviewed as not income makes each of its linked parts count against its own purchase, so
	// each one is checked (splitPartMisfitSql). The parts on the parent's old link are left out, since they move
	// with the parent, and the link statement checks what moves against what is left of the new purchase, counting
	// the parts already there. The parts already on the new purchase are checked here as they stand. So the gate
	// gives the same answer at every statement of the batch: the move runs only when it fits what is left,
	// counting those parts, and if it is refused nothing changes.
	const splitReview = creditReviewByUser && current.isSplit === 1;

	const partsGate: { sql: (n: number) => string; args: unknown[] } = splitReview
		? {
				sql: (n) =>
					` AND NOT EXISTS (SELECT 1 FROM transactions kid WHERE ${splitPartMisfitSql(`?${n}`, `?${n + 1}`)})`,
				args: [id, newLink === undefined ? null : current.refundOfId],
			}
		: { sql: () => "", args: [] };

	// Every write waits on the parts check and the cash check, and on the link's check too (gate).
	const baseGate = {
		sql: (n: number) =>
			`${partsGate.sql(n)}${cashGate.sql(n + partsGate.args.length)}`,
		args: [...partsGate.args, ...cashGate.args],
	};

	const gate = {
		sql: (n: number) =>
			`${linkGate.sql(n)}${baseGate.sql(n + linkGate.args.length)}`,
		args: [...linkGate.args, ...baseGate.args],
	};

	/** A statement with the gate on its WHERE (before `tail`), binding `args` and then the gate's. */
	const gated = (sql: string, args: unknown[], tail = "") =>
		db
			.prepare(`${sql}${gate.sql(args.length + 1)}${tail}`)
			.bind(...args, ...gate.args);

	/** A statement with the parts and cash checks on its WHERE, binding `args` and then their own. */
	const cashGated = (sql: string, args: unknown[]) =>
		db
			.prepare(`${sql}${baseGate.sql(args.length + 1)}`)
			.bind(...args, ...baseGate.args);

	const changed =
		edit.categoryId !== null && edit.categoryId !== current.categoryId;

	// Changing the exclusion makes it a person's choice, which Jev never overrides. A refund being
	// linked counts, whatever the panel's Exclude chip held (it was drawn from the old state).
	const excluded = edit.excluded && !linking ? 1 : 0;
	const kept = excludeKept(edit, linking);
	const excludeArgs = [kept ? 1 : 0, excluded, kept ? 1 : 0, excluded];

	// The review and income parameters the panel's own UPDATE shares between its two forms.
	const reviewArgs = [
		creditReviewByUser || incomeChanged ? 1 : 0,
		incomeChanged && edit.income ? 1 : 0,
		incomeChanged || creditReviewByUser ? 1 : 0,
		creditReviewByUser ? 1 : 0,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		incomeChanged ? 1 : 0,
		creditReviewChoice,
		creditReviewByUser ? 1 : 0,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		actor,
		id,
	];

	const statements: D1PreparedStatement[] = [];

	if (linking) {
		// First, so what follows can depend on it. The parts of a split refund move with it, only while
		// they still follow its old link; one a person linked to another purchase keeps its own choice.
		// That runs before the refund's own update, which changes the link they are compared with. Both
		// check that what moves fits what is left of the purchase, and both wait on the cash check like
		// the panel's other writes, so a refused save links nothing.
		statements.push(
			cashGated(
				`UPDATE transactions SET refund_of_id = ?1, refund_unlinked_purchase_date = NULL
					WHERE parent_id = ?2 AND refund_of_id IS (SELECT refund_of_id FROM transactions WHERE id = ?2)
						AND ${refundFitsSql("?2", "?1")}`,
				[newLink, id],
			),
			// A person linking it makes it a reviewed refund that counts, as their choice. This is the
			// statement whose result says whether the link was refused.
			cashGated(
				`UPDATE transactions SET refund_of_id = ?1, refund_unlinked_purchase_date = NULL,
						credit_reviewed = CASE WHEN amount_cents < 0 THEN 1 ELSE credit_reviewed END,
						credit_reviewed_by = CASE WHEN amount_cents < 0 THEN 'user' ELSE credit_reviewed_by END,
						excluded_source = CASE WHEN excluded = 1 THEN 'user' ELSE excluded_source END,
						excluded = 0
					WHERE id = ?2 AND ${refundFitsSql("?2", "?1")}`,
				[newLink, id],
			),
		);
	}

	// The panel's own update comes next, so for a credit that counts again its result says whether it
	// was refused (it is the first statement then).
	statements.push(
		changed
			? gated(
					`UPDATE transactions SET category_id = ?, category_source = 'user', category_confidence = NULL, split_removed_from_cents = NULL, split_removed_bills = NULL,
						note = CASE WHEN ? = 1 THEN ? ELSE note END, note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END, ${EXCLUDE}, flag_income = CASE WHEN ? = 1 THEN ? ELSE flag_income END,
						income_source = CASE WHEN ? = 1 OR ? = 1 THEN 'user' ELSE income_source END,
						credit_reviewed = CASE WHEN amount_cents < 0 AND ? = 1 AND ? = 1 THEN 1 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN 0 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND income_source = 'jev' THEN 0 ELSE credit_reviewed END,
						credit_reviewed_by = CASE WHEN ? = 1 AND amount_cents < 0 THEN 'user' WHEN ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN NULL ELSE credit_reviewed_by END,
						updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
					[
						edit.categoryId,
						noteChanged ? 1 : 0,
						edit.note,
						noteChanged ? 1 : 0,
						noteChanged ? 1 : 0,
						current.noteState,
						nextNote,
						...excludeArgs,
						...reviewArgs,
					],
				)
			: gated(
					`UPDATE transactions SET note = CASE WHEN ? = 1 THEN ? ELSE note END, note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END, ${edit.categoryId !== null ? "split_removed_from_cents = NULL, split_removed_bills = NULL," : ""} ${EXCLUDE}, flag_income = CASE WHEN ? = 1 THEN ? ELSE flag_income END,
				income_source = CASE WHEN ? = 1 OR ? = 1 THEN 'user' ELSE income_source END,
					credit_reviewed = CASE WHEN amount_cents < 0 AND ? = 1 AND ? = 1 THEN 1 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN 0 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND income_source = 'jev' THEN 0 ELSE credit_reviewed END,
					credit_reviewed_by = CASE WHEN ? = 1 AND amount_cents < 0 THEN 'user' WHEN ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN NULL ELSE credit_reviewed_by END,
					updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
					[
						noteChanged ? 1 : 0,
						edit.note,
						noteChanged ? 1 : 0,
						noteChanged ? 1 : 0,
						current.noteState,
						nextNote,
						...excludeArgs,
						...reviewArgs,
					],
				),
	);

	// A guessed name a person keeps is logged before the merchant's suggestion settles (spec §8.6).
	if (
		edit.nameChanged !== false &&
		edit.displayName &&
		nameSource([edit.displayName], current.merchantKey) === "tally"
	)
		statements.push(
			gated(KEPT_NAME_LOG_SQL, [
				await householdToday(db),
				current.merchantKey,
				edit.displayName,
			]),
		);
	// A name a person gives settles the merchant's pending suggestion: accepted when it is one of the
	// suggested names, rejected when it is their own (spec §7). A form that gave no name leaves the
	// merchant's name and suggestion alone; its row is still made, which a rule needs.
	// "This one only" (decision 101) names just this transaction: its own_name is set, and the merchant's
	// name and suggestions wait as they are. "All" renames the merchant, and this transaction's own name
	// (if it has one) is replaced too, while other transactions' own names stay.
	const oneOnly = edit.nameChanged !== false && edit.nameScope === "one";
	const renamesMerchant = edit.nameChanged !== false && !oneOnly;
	statements.push(
		renamesMerchant
			? gated(
					"INSERT INTO merchants (raw_name, display_name) SELECT ?, ? WHERE 1",
					[current.merchantKey, edit.displayName],
					` ON CONFLICT(raw_name) DO UPDATE SET display_name = excluded.display_name, ${SETTLE_SUGGESTION_SQL}`,
				)
			: gated(
					"INSERT INTO merchants (raw_name) SELECT ? WHERE 1",
					[current.merchantKey],
					" ON CONFLICT(raw_name) DO NOTHING",
				),
	);

	// The store's own name has no displayName, so this row takes the bank's text tidied, which is what it
	// shows and what the save's toast names; the merchant's own name stays as it was.
	if (oneOnly)
		statements.push(
			gated(
				"UPDATE transactions SET own_name = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
				[edit.displayName ?? tidyName(current.rawName), actor, id],
			),
		);

	if (renamesMerchant)
		statements.push(
			gated(
				"UPDATE transactions SET own_name = NULL, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND own_name IS NOT NULL",
				[actor, id],
			),
		);

	// "Keep the bank's name": the tidied text stays and the suggestions are turned down, never offered again.
	if (edit.keepBankName && edit.displayName === null && renamesMerchant)
		statements.push(
			gated(
				"UPDATE merchants SET suggestion_status = 'rejected' WHERE raw_name = ? AND suggestion_status = 'pending'",
				[current.merchantKey],
			),
		);

	// A credit a person newly marks as income, or newly reviews as a refund or other non-income credit,
	// is theirs to count (decision 70), so an exclusion Plaid put on it (a transfer category) comes off,
	// even though the panel sends its Exclude chip as it was drawn, on. "Newly" is against the income the
	// panel showed (incomeChanged), so a stale panel that drew income on does not lift it (#1090). This runs
	// after the panel's own update: a chip the person turned off already made the exclusion theirs, and a
	// person's or Jev's exclusion is never Plaid's to lift.
	if ((edit.income && incomeChanged) || creditReviewByUser)
		statements.push(
			gated(
				`UPDATE transactions SET excluded = 0, excluded_source = NULL, updated_by = ?, updated_at = datetime('now')
				WHERE id = ? AND amount_cents < 0 AND excluded_source = 'plaid'`,
				[actor, id],
			),
		);

	// A split credit is one bank transaction and only its parts count, so a person reviewing it from
	// the split's own panel reviews its parts too, and Plaid's exclusion comes off them. A part that is
	// income keeps that, and so does one a person or Jev excluded.
	if (creditReviewByUser && current.isSplit === 1)
		statements.push(
			gated(
				`UPDATE transactions SET credit_reviewed = 1, credit_reviewed_by = 'user',
					excluded = CASE WHEN excluded_source = 'plaid' THEN 0 ELSE excluded END,
					excluded_source = CASE WHEN excluded_source = 'plaid' THEN NULL ELSE excluded_source END,
					updated_by = ?, updated_at = datetime('now')
				WHERE parent_id = ? AND amount_cents < 0 AND flag_income = 0`,
				[actor, id],
			),
		);

	if (newLink === null) {
		// Unlinking: the parts of a split refund that still follow its link go too, before its own
		// update changes it; one a person linked to another purchase keeps its own choice. The
		// credit's review stays as it was.
		statements.push(
			gated(
				"UPDATE transactions SET refund_of_id = NULL WHERE parent_id = ?1 AND refund_of_id IS (SELECT refund_of_id FROM transactions WHERE id = ?1)",
				[id],
			),
			gated("UPDATE transactions SET refund_of_id = NULL WHERE id = ?", [id]),
		);
	} else if (linking) {
		// An explicit human link is also a review of this credit as a refund. The link was written
		// first, with that review, but the category update after it applies the panel's review chip,
		// which a person linking a refund hasn't ticked, so the review is made again here. It stays on
		// a split parent, so its parts inherit the reviewed link as one bank transaction.
		statements.push(
			gated(
				`UPDATE transactions SET credit_reviewed = 1, credit_reviewed_by = 'user'
					WHERE id = ? AND amount_cents < 0 AND refund_of_id = ?`,
				[id, newLink],
			),
		);
	}

	// A one-off name makes Tally guess the category again, from the purchase's own name (decision 101): a category
	// Tally picked, or no category at all (an unsure answer included), is cleared so the next answer can take its
	// place, unless the same save ticks the merchant rule, which settles the category (oneOffGuessesAgain).
	// A pending new-category suggestion the row is behind is released with it, so the row leaves the
	// suggestion and Jev is asked again. Only on a row Jev can be asked about (jevAsksAboutSql, as the row stands
	// once the writes above have run), which is the same test as oneOffGuessesAgain's, so the clear and the words agree.
	const askable = {
		included: isIncluded(
			excludedAfterSave(storedCredit, edit),
			current.paysBill === 1 || current.paysPlan === 1,
		),
		isSplit: current.isSplit === 1,
		income:
			incomeChanged || creditReviewByUser
				? incomeChanged && edit.income
				: current.income === 1,
		// A new link is taken as one that counts (the route refuses an excluded purchase); a kept link counts
		// while its purchase isn't excluded.
		followsPurchase:
			(newLink === undefined
				? current.refundOfId !== null && current.purchaseExcluded === 0
				: newLink !== null) && followsPurchaseAfterSave(storedCredit, edit),
	};

	if (
		oneOffGuessesAgain({
			edit,
			current: {
				categoryId: current.categoryId,
				categorySource: current.categorySource,
			},
			postedCategory: edit.categoryId,
			row: askable,
		})
	)
		statements.push(
			gated(
				`UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = NULL,
					category_suggestion_id = NULL, jev_category_id = NULL, jev_none_fit = 0, jev_mixed = NULL, jev_also_category_id = NULL, updated_by = ?, updated_at = datetime('now')
				WHERE id = ? AND (category_source = 'jev' OR (category_id IS NULL AND category_source IS NULL))
					AND ${jevAsksAboutSql("transactions")}`,
				[actor, id],
			),
		);

	// A split is one bank transaction: excluding any part of it excludes the purchase and
	// all its parts. Child audit fields change only when the choice does.
	// A Kind or For that differs from the stored one changes it and clears Jev's category confidence
	// (kindChanged, personChanged). A pick is the person's choice even when it is the stored guess (kindTaken,
	// personTaken, #377): with Details hidden the panel drew the guess as Not known, so a posted value that
	// differs from what was drawn (detailsFieldChanged) is a pick, whatever the stored value is.
	const kindChanged =
		edit.kind !== undefined &&
		edit.kind !== current.kind &&
		(current.kindGuessed === 0 ||
			edit.detailsVisible !== false ||
			edit.detailsFieldChanged === true);

	const kindTaken =
		kindChanged ||
		(edit.kind !== undefined &&
			current.kindGuessed === 1 &&
			edit.detailsFieldChanged === true);

	const personChanged =
		edit.forPersonId !== undefined &&
		edit.forPersonId !== current.forPersonId &&
		(current.forPersonGuessed === 0 ||
			edit.detailsVisible !== false ||
			edit.detailsFieldChanged === true);

	const personTaken =
		personChanged ||
		(edit.forPersonId !== undefined &&
			current.forPersonGuessed === 1 &&
			edit.detailsFieldChanged === true);

	if (noteChanged || kindTaken || personTaken || edit.keepDetails) {
		statements.push(
			gated(
				`UPDATE transactions SET
					kind = CASE WHEN ? = 1 THEN ? ELSE kind END,
					kind_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE kind_guessed END,
					kind_cleared = CASE WHEN ? = 1 THEN ? ELSE kind_cleared END,
					for_person_id = CASE WHEN ? = 1 THEN ? ELSE for_person_id END,
					for_person_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE for_person_guessed END,
					for_person_cleared = CASE WHEN ? = 1 THEN ? ELSE for_person_cleared END,
					note = CASE WHEN ? = 1 THEN ? ELSE note END,
					note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END,
					note_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE note_guessed END,
					note_tried_at = CASE WHEN ? = 1 AND trim(COALESCE(?, '')) = '' THEN datetime('now') ELSE note_tried_at END,
					note_dismissed = CASE WHEN ? = 1 AND ? = 1 AND trim(COALESCE(?, '')) = '' THEN 1 ELSE note_dismissed END,
					category_confidence = CASE WHEN ? = 1 OR ? = 1 THEN NULL ELSE category_confidence END,
					updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
				[
					kindChanged ? 1 : 0,
					edit.kind ?? null,
					kindTaken ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					kindChanged ? 1 : 0,
					edit.kind === null ? 1 : 0,
					personChanged ? 1 : 0,
					edit.forPersonId ?? null,
					personTaken ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					personChanged ? 1 : 0,
					edit.forPersonId === null ? 1 : 0,
					noteChanged ? 1 : 0,
					edit.note,
					// Written only when the machine moves the note, and, when the text is untouched, only if the stored state is still
					// the one this save read, so a save that raced a clear cannot turn an empty note into "written".
					nextNote !== current.noteState ? 1 : 0,
					noteChanged ? 1 : 0,
					current.noteState,
					nextNote,
					noteChanged ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					noteChanged ? 1 : 0,
					edit.note,
					noteChanged ? 1 : 0,
					current.noteState === "guessed" ? 1 : 0,
					edit.note,
					kindChanged ? 1 : 0,
					personChanged ? 1 : 0,
					actor,
					id,
				],
			),
		);
	}

	if (!kept && excluded !== current.excluded)
		statements.push(
			gated(
				`UPDATE transactions SET excluded = ?1, excluded_source = 'user', updated_by = ?2, updated_at = datetime('now')
				WHERE id != ?3 AND (
					parent_id = ?3
					OR id = (SELECT parent_id FROM transactions WHERE id = ?3)
					OR parent_id = (SELECT parent_id FROM transactions WHERE id = ?3)
				)`,
				[excluded, actor, id],
			),
		);

	const ruleChange = merchantRuleChange(
		edit.alwaysWas ?? false,
		edit.alwaysForMerchant,
		edit.merchantRuleWas,
		edit.categoryId,
	);

	if (ruleChange.action === "set" && edit.categoryId !== null) {
		statements.push(
			gated("UPDATE merchants SET default_category_id = ? WHERE raw_name = ?", [
				edit.categoryId,
				current.merchantKey,
			]),
		);

		if (ruleChange.recategorize)
			statements.push(
				gated(`${APPLY_MERCHANT_RULE_SQL} AND id != ?`, [
					edit.categoryId,
					actor,
					current.merchantKey,
					id,
				]),
			);
	} else if (ruleChange.action === "clear" && edit.merchantRuleWas != null) {
		statements.push(
			gated(`${CLEAR_MERCHANT_RULE_SQL} AND default_category_id = ?`, [
				current.merchantKey,
				edit.merchantRuleWas,
			]),
		);
	}

	let cashChangeIndex: number | null = null;

	if (edit.cashDate !== undefined && edit.cashAmountCents !== undefined) {
		cashChangeIndex = statements.length;
		statements.push(
			gated(
				"UPDATE transactions SET date = ?, amount_cents = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
				[edit.cashDate, edit.cashAmountCents, actor, id],
			),
			gated(
				"UPDATE transactions SET date = ?, updated_by = ?, updated_at = datetime('now') WHERE parent_id = ?",
				[edit.cashDate, actor, id],
			),
			// A plan paid by this entry or a part of it keeps its link only while the new date still fits its month
			// (decision 82). It runs after the dates are written; its gate is the edit's, so a refused save unlinks nothing.
			gated(unlinkUnfitCashPlanPaymentsSql(), [id], " RETURNING id"),
		);
	}

	// A For person removed after the panel's household list loaded fails the details write on its foreign
	// key. The batch is atomic, so that failure saved nothing: it is a refusal, and the person is named.
	const correctionBefore = splitPrepared?.before ?? [];
	const correctionAfter = splitPrepared?.after ?? [];

	const results = await db
		.batch([...correctionBefore, ...statements, ...correctionAfter])
		.catch(async (error) => {
			if (
				personChanged &&
				isNumber(edit.forPersonId) &&
				!(await drizzle(db)
					.select({ id: householdPeople.id })
					.from(householdPeople)
					.where(eq(householdPeople.id, edit.forPersonId))
					.get())
			)
				return null;
			throw error;
		});

	if (!results) return { saved: false, personMissing: true };

	if (splitPrepared) {
		// The correction's first statement (the parent's amount) says whether it saved, and it is the batch's first.
		const correction = await splitPrepared.finish(results);

		if (!correction.saved) return { saved: false, split: correction };
	}

	// Once the correction has saved, the edit's own gates pass for a split cash entry: its gate is the correction's,
	// which the edit's statements shared, a split can't be linked as a refund, and a cash entry is money out, so the
	// split review (splitReview) never refuses its parts.
	// The edit's own results, between the correction's statements before and after them.
	const own = results.slice(
		correctionBefore.length,
		correctionBefore.length + statements.length,
	);

	// A split review with a part that doesn't fit its own purchase is refused by the parts check, which leaves
	// the statement that decides unchanged (the link's, for a link; the panel's otherwise). The first such part
	// names its purchase; with none, the cash and link checks below say why.
	if (splitReview && !own[linking ? 1 : 0]?.meta.changes) {
		const part = await db
			.prepare(
				`SELECT kid.refund_of_id AS id, buy.date AS date, buy.amount_cents AS amountCents, c.name AS categoryName
				FROM transactions kid JOIN transactions buy ON buy.id = kid.refund_of_id
				LEFT JOIN categories c ON c.id = buy.category_id
				WHERE ${splitPartMisfitSql("?1", "?2")} ORDER BY kid.id LIMIT 1`,
			)
			.bind(...partsGate.args)
			.first<{
				id: number;
				date: string;
				amountCents: number;
				categoryName: string | null;
			}>();

		if (part)
			return {
				saved: false,
				refundLeftCents: await refundLeftCents(db, part.id, id),
				refundPurchase: part,
			};
	}

	if (cashChangeIndex !== null && !own[cashChangeIndex]?.meta.changes) {
		const cash = alias(transactions, "cash");
		const part = alias(transactions, "part");
		const refund = alias(transactions, "refund");
		// Each sum is its own builder query, so the outer row's id is written as a qualified column.

		const partsSum = drizzle(db)
			.select({ total: sql<number>`COALESCE(SUM(${part.amountCents}), 0)` })
			.from(part)
			.where(eq(part.parentId, cash.id));

		const refundsSum = drizzle(db)
			.select({
				total: sql<number>`COALESCE(SUM(ABS(${refund.amountCents})), 0)`,
			})
			.from(refund)
			.where(
				and(
					eq(refund.refundOfId, cash.id),
					eq(refund.isSplit, 0),
					sql`${refund.amountCents} < 0`,
					eq(refund.flagIncome, 0),
				),
			);

		const state = await drizzle(db)
			.select({
				parts: sql<number>`(${partsSum})`,
				refunds: sql<number>`(${refundsSum})`,
			})
			.from(cash)
			.where(eq(cash.id, id))
			.get();

		// The row is there unless it was deleted during the save, and then nothing says why it was refused.
		if (!state) throw new Error(`No transaction ${id}`);

		if (current.isSplit && state.parts !== edit.cashAmountCents)
			return { saved: false, cashError: "split", amountCents: state.parts };

		return { saved: false, cashError: "refund", refundCents: state.refunds };
	}

	// The statement that decides is the refund's own link, the second one, when there is a link; for a
	// credit that counts again it is the panel's own update, the first. No change means the amount
	// didn't fit, and then none of the others applied either.
	const purchase = linking ? newLink : recounting;

	if (isNumber(purchase) && !own[linking ? 1 : 0]?.meta.changes)
		return {
			saved: false,
			refundLeftCents: await refundLeftCents(db, purchase, id),
		};

	// The unlink's statement returns its row when it set a plan aside.
	if (cashChangeIndex !== null && own[cashChangeIndex + 2]?.results.length)
		return { saved: true, planUnlinked: true };

	return { saved: true };
}

/**
 * Sets a merchant's category rule the way the edit panel's tick does, for a save that has no
 * row of its own to skip: the rule reaches every transaction a person hasn't chosen.
 */
export async function setMerchantRule(
	db: D1Database,
	merchantKey: string,
	categoryId: number,
	actor: string,
): Promise<void> {
	await db.batch([
		db
			.prepare(
				`INSERT INTO merchants (raw_name, default_category_id) VALUES (?, ?)
			ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id`,
			)
			.bind(merchantKey, categoryId),
		db.prepare(APPLY_MERCHANT_RULE_SQL).bind(categoryId, actor, merchantKey),
	]);
}

/**
 * A refund linked to a purchase or one of its parts. A split refund's own row is `isSplit`; a part of a split refund
 * has that refund's id as `parentId` (null for a top-level row). `follows` is FOLLOWS_PURCHASE: a credit that still
 * counts against its purchase. `movesWithParent` is a part whose link is its split refund's own link, so it moves
 * with the refund (decision 99). `movingCents` is the absolute cents a change of link moves (movingSql, the rule
 * refundFitsSql checks): a split refund's parts that still follow its link, or a plain refund's whole amount.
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
 * The dates of the refunds a split change unlinked, each refund once. A split refund's parts share its date, and a
 * change can return its own row, one part or several, so each row is keyed by its root (its parent, or its own id
 * for a top-level row): a split refund is named once, however many of its rows were unlinked.
 */
function unlinkedDates(
	rows: { id: number; date: string; parentId: number | null }[],
): string[] {
	const byRoot = new Map<number, string>();

	for (const row of [...rows].sort(
		(a, b) => a.date.localeCompare(b.date) || a.id - b.id,
	)) {
		const root = row.parentId ?? row.id;

		if (!byRoot.has(root)) byRoot.set(root, row.date);
	}

	return [...byRoot.values()];
}

/**
 * Whether the split sheet asks which part a linked refund goes with, and saveSplit moves it (decision 99): a refund
 * that still follows its purchase, a plain one or a split one (its own row; its parts move with it). A split refund's
 * parts are never offered, since the split refund is one unit with them. A split refund with no part still following
 * its link refunds nothing, so it isn't offered either: a save unlinks it, and the toast names it. A credit that no
 * longer follows (income, unreviewed, or on an excluded purchase) isn't asked about: a split unlinks it, and the toast
 * names it.
 */
export const offeredToSplit = (refund: LinkedRefund) =>
	refund.parentId === null &&
	refund.follows &&
	(!refund.isSplit || refund.movingCents > 0);

/**
 * The bills the linked payments of a purchase's parts pay, oldest payment first. Read before a change
 * removes the parts, which unlinks those payments (decision 99).
 */
async function partBills(
	db: D1Database,
	parentId: number,
): Promise<PartPayment[]> {
	const part = alias(transactions, "part");

	return drizzle(db)
		.select({
			paymentId: billPayments.id,
			billId: bills.id,
			name: bills.name,
			period: billPayments.period,
			transactionId: billPayments.transactionId,
			amountCents: part.amountCents,
			categoryId: part.categoryId,
		})
		.from(billPayments)
		.innerJoin(bills, eq(bills.id, billPayments.billId))
		.innerJoin(part, eq(part.id, billPayments.transactionId))
		.where(and(eq(part.parentId, parentId), eq(billPayments.status, "linked")))
		.orderBy(asc(billPayments.id))
		.all();
}

/**
 * A planned expense on a part, with the part's amount and category: what a replacement can keep it by. `transactionId` is
 * the part it was on when read, so a save can tell whether it has since moved to another part.
 */
type PartPlan = {
	id: number;
	transactionId: number;
	amountCents: number;
	categoryId: number | null;
};

/** The planned expenses paid by a part of a split, read before a change deletes the parts (decision 82). */
async function partPlans(
	db: D1Database,
	parentId: number,
): Promise<PartPlan[]> {
	const part = alias(transactions, "part");

	return drizzle(db)
		.select({
			id: plannedExpenses.id,
			// The inner join keeps only plans on a part, so the id is set; the column itself is nullable.
			transactionId: sql<number>`${plannedExpenses.transactionId}`,
			amountCents: part.amountCents,
			categoryId: part.categoryId,
		})
		.from(plannedExpenses)
		.innerJoin(part, eq(part.id, plannedExpenses.transactionId))
		.where(eq(part.parentId, parentId))
		.orderBy(asc(part.id))
		.all();
}

/**
 * A linked payment on a part, with the part's amount and category: what a replacement can keep it by. `transactionId` is
 * the part it was on when read, so a save can tell whether it has since moved (decision 99). A save checks paymentId,
 * transactionId, billId and period together, since a deleted payment's id can be handed out again (#638).
 */
type PartPayment = UnpaidBill & {
	billId: number;
	paymentId: number;
	transactionId: number;
	amountCents: number;
	categoryId: number | null;
};

/**
 * Pairs each linked payment or planned expense with the first unused new part of the same amount and category, oldest
 * first (decision 99). `used` holds the parts already taken, so a bill and a plan never share one. An item with no such
 * part is lost: a bill's is unpaid and named, a plan's is set aside.
 */
function keepParts<
	T extends { amountCents: number; categoryId: number | null },
>(items: T[], parts: SplitPart[], used: Set<number>) {
	const kept: { item: T; index: number }[] = [];
	const lost: T[] = [];

	for (const item of items) {
		const index = parts.findIndex(
			(part, i) =>
				!used.has(i) &&
				part.amountCents === item.amountCents &&
				part.categoryId === item.categoryId,
		);

		if (index === -1) {
			lost.push(item);
		} else {
			used.add(index);
			kept.push({ item, index });
		}
	}

	return { kept, lost };
}

/**
 * The occurrences a change's lost payments paid, once each: two parts' payments can pay one occurrence (decision
 * 101), and that is still one bill. Bound as the JSON stillUnpaidStatement reads.
 */
const lostOccurrences = (bills: PartPayment[]) => [
	...new Map(
		bills.map(({ billId, name, period }) => [
			`${billId}:${period}`,
			{ billId, name, period },
		]),
	).values(),
];

/**
 * The last statement of a split change's batch: which of the lost occurrences are still unpaid once the batch's
 * writes are in (STILL_UNPAID_BILLS_SQL), so a payment the change kept, or one the rest of the payments still
 * covers, names nothing (decisions 74 and 105). It must follow every write it reads.
 */
const stillUnpaidStatement = (db: D1Database, lost: PartPayment[]) =>
	db
		.prepare(`SELECT ${STILL_UNPAID_BILLS_SQL("?")} AS bills`)
		.bind(JSON.stringify(lostOccurrences(lost)));

/** The bills a batch's stillUnpaidStatement returned, as the toast names them: a name and an occurrence. */
function unpaidBillsFrom(result: D1Result | undefined): UnpaidBill[] {
	// SAFETY: the batch's stillUnpaidStatement is a SELECT of one column, bills, so its first row (if any) has bills.
	const row = result?.results[0] as { bills: string | null } | undefined;

	return parseUnpaidBills(row?.bills).map(({ name, period }) => ({
		name,
		period,
	}));
}

/**
 * Creates every child and marks its parent in one D1 batch. A human-confirmed refund link follows
 * each new part, if the whole refund still fits its purchase (src/db/refunded.ts), and is dropped if
 * not; refunds linked to replaced parts are unlinked in the same batch. A refund a bank change unlinked
 * keeps its unlink date on each new part, so the parts still say why (decision 99). The bill payments
 * of replaced parts are unlinked, with no dismissal left, so the matcher may link a bill again; the bills still
 * unpaid after the change are returned by name (decisions 99 and 105). A planned expense on a replaced part moves to a
 * new part of its amount and category, as a bill's payment does, and is set aside otherwise (decision 99). A person's
 * own Not this one is kept on the purchase, and each new part starts with it.
 *
 * `choices` says which part each linked refund goes with (decision 99): the part's index in `parts`, or null for
 * Not linked. Only an offered refund (offeredToSplit) can be chosen; the others are unlinked, and named. A refund left
 * out of `choices`, or whose part is not among `parts`, is unlinked, as before. A chosen refund is parked on the
 * purchase before the old parts are deleted, so it is checked where it is in the batch: it moves to its part only if
 * it is still linked to the purchase or its parts, still a top-level refund of the same kind (a split refund stays
 * split) that follows the purchase (FOLLOWS_PURCHASE), and the whole refund still fits that part (refundFitsSql),
 * counting the refunds already moved there in this batch. A split refund's parts that still follow its link are
 * parked with it and move to the same part right after it, so they count there once each; a part linked elsewhere
 * keeps its link. A split refund with no part still following its link isn't offered, so a save unlinks it and names
 * it. Only a split refund offered on the read, whose parts a competing save moved since, is refused by the move, like
 * any other, and unlinked and named. A chosen refund that a competing save relinked or unlinked since the read stays
 * as it is, and is named in neither list. One that was parked but doesn't move is unlinked, and is listed in
 * `unlinked` like any other. `moved` lists the chosen refunds that moved, by the date the save wrote them; `unlinked`
 * lists the refunds this save unlinked, by date, each refund once: a split refund's parts share its date, so it is
 * listed once however many of its rows were unlinked (its own row, a part, or both).
 *
 * A plan linked to a part after the read, or moved from one part of the purchase to another since the read, refuses the
 * whole change: nothing is written, and `planLinked` says so, since the read never saw that plan where it is and a write
 * would unlink, move or pair it unseen. A plan read on a part and still on it is carried to the new part of its amount
 * and category, as a bill's payment is (decision 99).
 *
 * A bill payment on a part that a competing save moved, linked, unlinked or deleted since the read, or replaced by a new
 * link with its id, refuses the whole change the same way, and `billLinked` says so: a write would pair it by the values
 * the read saw (#638).
 */
export async function saveSplit(
	db: D1Database,
	parentId: number,
	parts: SplitPart[],
	by: string,
	choices: Record<number, number | null> = {},
): Promise<{
	saved: boolean;
	/** Set (true) only when a plan linked to a part, or moved between parts, after the read refused the change; absent otherwise. */
	planLinked?: true;
	/** Set (true) only when a bill payment on a part moved, was linked, unlinked or deleted after the read, or was replaced by a new link with its id, and so refused the change; absent otherwise. */
	billLinked?: true;
	unlinked: string[];
	bills: UnpaidBill[];
	moved: { date: string; part: number }[];
}> {
	const parent = await drizzle(db)
		.select({ id: transactions.id })
		.from(transactions)
		.where(and(eq(transactions.id, parentId), isNull(transactions.parentId)))
		.get();

	if (!parent) throw new Error(`No transaction ${parentId}`);
	// Every child reads its parent inside the atomic batch, so date, exclusion and review edits
	// made after the route validation are reflected in the children.
	const total = parts.reduce((sum, part) => sum + part.amountCents, 0);
	// Every plan on a part of this purchase, kept or lost, as the read sees it, each on the part it was read on. A plan the
	// read didn't see there (linked after the read, or moved to another part of this purchase since) is on a part no write
	// saw: refuseMovedPlan, the batch's first statement, fails on it before anything is written. The ids are whole numbers
	// from the database, and the purchase id is a number too, so all are inlined.
	const readPlans = await partPlans(db, parentId);

	const readOnItsPart =
		readPlans
			.map(
				(plan) =>
					`(pe.id = ${Number(plan.id)} AND pe.transaction_id = ${Number(plan.transactionId)})`,
			)
			.join(" OR ") || "0";

	const plansMovedSinceRead = `EXISTS (SELECT 1 FROM planned_expenses pe JOIN transactions part ON part.id = pe.transaction_id
		WHERE part.parent_id = ${Number(parentId)} AND NOT (${readOnItsPart}))`;

	const plansLinkedElsewhere = `EXISTS (SELECT 1 FROM planned_expenses pe JOIN transactions part ON part.id = pe.transaction_id
		WHERE part.parent_id = ${Number(parentId)} AND pe.id NOT IN (${readPlans.map((plan) => Number(plan.id)).join(", ")}))`;

	const unchanged = `EXISTS (SELECT 1 FROM transactions WHERE id = ? AND amount_cents = ?) AND NOT ${plansLinkedElsewhere}`;
	// The same check with numbered parameters, for the statements that keep a person's Not this one (decision 105).
	const unchangedNumbered = `EXISTS (SELECT 1 FROM transactions WHERE id = ?1 AND amount_cents = ?2) AND NOT ${plansLinkedElsewhere}`;
	const reviewColumns = ", income_source, credit_reviewed, credit_reviewed_by";

	const reviewValues =
		", (SELECT income_source FROM transactions WHERE id = ?), (SELECT credit_reviewed FROM transactions WHERE id = ?), (SELECT credit_reviewed_by FROM transactions WHERE id = ?)";

	const linked = await linkedRefunds(db, parentId, true);

	// A chosen refund goes with its part: only an offered refund can move. Each move is checked in the batch
	// (refundFitsSql), and only the ones that fit move.
	const moves = linked.flatMap((refund) => {
		const part = choices[refund.id] ?? null;

		return offeredToSplit(refund) &&
			part !== null &&
			Number.isInteger(part) &&
			part >= 0 &&
			part < parts.length
			? [{ refundId: refund.id, isSplit: refund.isSplit, part }]
			: [];
	});

	// Each chosen refund with the parts of it that still follow its link: they are parked, kept, and moved or swept
	// together (decision 99). A part linked elsewhere is not in the list, so it keeps its link.
	const movedIds = JSON.stringify(
		moves.flatMap((move) => [
			move.refundId,
			...linked
				.filter((row) => row.parentId === move.refundId && row.movesWithParent)
				.map((row) => row.id),
		]),
	);

	const payments = await partBills(db, parentId);
	// Bills are paired first. A plan on a part is paired the same way (decision 99): with a new part of its amount and
	// category that no bill took. A plan with no such part is unlinked when its part goes (ON DELETE SET NULL), and set aside.
	const used = new Set<number>();
	const { kept, lost } = keepParts(payments, parts, used);
	const { kept: keptPlans } = keepParts(readPlans, parts, used);

	const inheritedRefundLink =
		"CASE WHEN refund_of_id IS NOT NULL AND EXISTS (SELECT 1 FROM transactions rp WHERE rp.id = transactions.refund_of_id) THEN refund_of_id ELSE NULL END";

	// A kept payment is parked on the purchase as dismissed, out of the way of the parts it leaves, and moved to its
	// new part last. Only linked rows are unique, so the parked row can't clash (decision 99).
	const park =
		kept.length > 0
			? [
					db
						.prepare(
							`UPDATE bill_payments SET transaction_id = ?, status = 'dismissed'
							WHERE id IN (SELECT value FROM json_each(?)) AND status = 'linked' AND ${unchanged}`,
						)
						.bind(
							parentId,
							JSON.stringify(kept.map((keep) => keep.item.paymentId)),
							parentId,
							total,
						),
				]
			: [];

	// The purchase's own refund link is cleared only when the refund no longer fits (unlinkSplitOverRefundedSql), and the
	// new parts keep it otherwise. RETURNING names it when it goes, alongside the refunds unlinked from the purchase and parts.
	// A part that a kept plan still holds here has no refund link left: unlinkLinked, earlier in this batch, has cleared
	// every refund link on the purchase's parts, so no refund counts it.
	const unlinkRefund = db
		.prepare(
			`${unlinkSplitOverRefundedSql("?1")} AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total);

	// Each kept payment moves to the new part at its position in the sheet, which the new parts' ids follow.
	const restore = kept.map((keep) =>
		db
			.prepare(
				`UPDATE bill_payments SET transaction_id = (SELECT id FROM transactions WHERE parent_id = ? ORDER BY id LIMIT 1 OFFSET ?), status = 'linked'
				WHERE id = ? AND transaction_id = ? AND status = 'dismissed' AND ${unchanged}`,
			)
			.bind(
				parentId,
				keep.index,
				keep.item.paymentId,
				parentId,
				parentId,
				total,
			),
	);

	// Each kept plan moves to the new part it was paired with, as a kept payment does (decision 99). It moves only while it
	// is still on a part of this purchase, so a plan unlinked after the read stays unlinked. The new parts hold no plan yet,
	// so any match is an old part, and the new part is found by its place from the newest, since the old parts that held a
	// plan still have lower ids.
	const restorePlans = keptPlans.map((keep) =>
		db
			.prepare(
				`UPDATE planned_expenses SET transaction_id = (SELECT id FROM transactions WHERE parent_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)
				WHERE id = ?3 AND transaction_id IN (SELECT id FROM transactions WHERE parent_id = ?1)
				AND EXISTS (SELECT 1 FROM transactions WHERE id = ?1 AND amount_cents = ?4) AND NOT ${plansLinkedElsewhere}`,
			)
			.bind(parentId, parts.length - 1 - keep.index, keep.item.id, total),
	);

	// The old parts that held a kept plan, which the first delete left for restorePlans: every part but the newest n, which
	// are the new parts. Guarded like the others, so a change whose amount moved removes nothing.
	const leftoverParts = db
		.prepare(
			`DELETE FROM transactions WHERE parent_id = ?1 AND id NOT IN (SELECT id FROM transactions WHERE parent_id = ?1 ORDER BY id DESC LIMIT ?3)
			AND ${unchangedNumbered}`,
		)
		.bind(parentId, total, parts.length);

	const markParent = db
		.prepare(
			`UPDATE transactions SET is_split = 1, category_suggestion_id=NULL, jev_none_fit=0, jev_mixed=NULL, jev_also_category_id=NULL, split_removed_from_cents = NULL, split_removed_bills = NULL, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND amount_cents = ? AND NOT ${plansLinkedElsewhere}`,
		)
		.bind(by, parentId, total);

	const stillUnpaid = stillUnpaidStatement(db, lost);

	// The new part at a sheet index (its id order, as restore finds a kept payment's part). ?1 is the purchase.
	const partAt = (index: string) =>
		`(SELECT id FROM transactions WHERE parent_id = ?1 ORDER BY id LIMIT 1 OFFSET ${index})`;

	// The chosen refunds, and the parts that follow them, are parked on the purchase before the old parts go, so a part's
	// delete can't unlink them, and the moves below check they are still there. Only a link that is still on the purchase
	// or its parts parks (changes a row): one a competing save moved or unlinked since the read doesn't, and stays as it is.
	const parkMoved = db
		.prepare(
			`UPDATE transactions SET refund_of_id = ?1
			WHERE id IN (SELECT value FROM json_each(?3)) AND refund_of_id IN (SELECT id FROM transactions WHERE parent_id = ?1 OR id = ?1) AND ${unchangedNumbered}`,
		)
		.bind(parentId, total, movedIds);

	// A chosen refund moves onto its part once the parts exist. It moves only if it is still on the purchase (parked
	// above), still a top-level refund of the kind it was read as (a split refund stays split) that follows the purchase
	// (a competing save can split or change the credit after the read), and the whole refund still fits that part
	// (refundFitsSql), counting the refunds moved before it in this batch. A split refund also needs one of its parts
	// still on the purchase (?5 = 0 for a plain refund, which has no parts), so it never moves for no cents. A refusal
	// leaves it on the purchase, where the sweep below unlinks it. RETURNING gives the row it moved, with the date the
	// save wrote it.
	const moveStatements = moves.map((move) => ({
		move,
		statement: db
			.prepare(
				`UPDATE transactions SET refund_of_id = ${partAt("?4")}
				WHERE id = ?3 AND refund_of_id = ?1 AND ${refundFitsSql("?3", partAt("?4"))} AND ${unchangedNumbered}
				AND EXISTS (SELECT 1 FROM transactions t JOIN transactions rp ON rp.id = t.refund_of_id WHERE t.id = ?3 AND ${FOLLOWS_PURCHASE} AND t.is_split = ?5 AND t.parent_id IS NULL)
				AND (?5 = 0 OR EXISTS (SELECT 1 FROM transactions WHERE parent_id = ?3 AND refund_of_id = ?1))
				RETURNING id, date, parent_id AS parentId`,
			)
			.bind(parentId, total, move.refundId, move.part, move.isSplit ? 1 : 0),
		// A split refund's parts that were parked with it move to its part right after it, and only once it has moved: its
		// own check counted them, so they aren't checked again.
		partsStatement: move.isSplit
			? db
					.prepare(
						`UPDATE transactions SET refund_of_id = ${partAt("?4")}
						WHERE parent_id = ?3 AND refund_of_id = ?1 AND ${unchangedNumbered}
						AND EXISTS (SELECT 1 FROM transactions WHERE id = ?3 AND refund_of_id = ${partAt("?4")})`,
					)
					.bind(parentId, total, move.refundId, move.part)
			: null,
	}));

	// A chosen refund that parked and didn't move is still on the purchase, with its parts: they are unlinked, and named
	// once. One that moved is not.
	const sweepRefused = db
		.prepare(
			`UPDATE transactions SET refund_of_id = NULL
			WHERE id IN (SELECT value FROM json_each(?3)) AND refund_of_id = ?1 AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total, movedIds);

	// Every refund still linked to the purchase or its parts is unlinked, except the chosen ones and the parts that follow
	// them, which are parked above and move below. RETURNING names each one it unlinks, including one a competing save
	// linked after the read.
	const unlinkLinked = db
		.prepare(
			`UPDATE transactions SET refund_of_id = NULL
			WHERE refund_of_id IN (SELECT id FROM transactions WHERE parent_id = ?1 OR id = ?1) AND id NOT IN (SELECT value FROM json_each(?3)) AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total, movedIds);

	// refuseMovedPlan fails on planned_expenses.amount_cents, and no other statement in the batch writes that column, so a
	// NOT NULL failure there is refuseMovedPlan's alone. refuseMovedBill fails on bill_payments.bill_id, and no other
	// statement writes a NULL bill_id (the bill-copying inserts take it from a row), so that failure is its alone.
	const movedPlanRefused = leftEmpty("planned_expenses", "amount_cents");
	const movedBillRefused = leftEmpty("bill_payments", "bill_id");

	// Runs before any write. A plan the read didn't see on its part fails this statement (amount_cents is NOT NULL), and D1
	// rolls the whole batch back, so nothing is written and the catch below says planLinked. RAISE(ABORT) works only inside
	// a trigger, and no trigger covers this, so the batch is stopped by a NOT NULL failure the catch recognises by its
	// message. With no such plan it changes no row. The statements after it keep their own gate, plansLinkedElsewhere, which the batch's own moves
	// of read plans never trip, since those plans keep their ids.
	const refuseMovedPlan = db.prepare(
		`UPDATE planned_expenses SET amount_cents = NULL WHERE ${plansMovedSinceRead}`,
	);

	// The save goes on only while the parts' linked bill payments are exactly the ones the read saw, each on its part,
	// bill and period (#638). A payment moved, linked, unlinked or deleted since the read (a Not this one deletes the link
	// and adds a dismissal), or a new link that took a deleted payment's id (bill_payments ids can be handed out again),
	// makes this statement add a bill payment with no bill. bill_id is NOT NULL, so the insert fails whatever other rows
	// exist, and D1 rolls the whole batch back. It runs before any write.
	const paymentsOnParts = `FROM bill_payments bp JOIN transactions part ON part.id = bp.transaction_id
		WHERE part.parent_id = ?1 AND bp.status = 'linked'`;

	const refuseMovedBill = db
		.prepare(
			`INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status)
			SELECT NULL, '2000', ?1, 'user', 'dismissed'
			WHERE (SELECT COUNT(*) ${paymentsOnParts}) <> ?3
				OR EXISTS (SELECT 1 ${paymentsOnParts} AND NOT EXISTS (SELECT 1 FROM json_each(?2) r
					WHERE json_extract(r.value, '$.paymentId') = bp.id AND json_extract(r.value, '$.transactionId') = bp.transaction_id
					AND json_extract(r.value, '$.billId') = bp.bill_id AND json_extract(r.value, '$.period') = bp.period))`,
		)
		.bind(parentId, JSON.stringify(payments), payments.length);

	const statements = [
		refuseMovedPlan,
		refuseMovedBill,
		parkMoved,
		unlinkLinked,
		// A person's own Not this one on a part moves onto the purchase before the parts go (decision 105). It runs before
		// park, since a payment a person linked by hand is parked as a dismissal on the purchase and would hide that one.
		db
			.prepare(movePartDismissalsSql("?1", "?1", unchangedNumbered))
			.bind(parentId, total),
		...park,
		// The replaced parts go with their bill payments, which are unlinked with no dismissal left (decision 105).
		// Kept ones moved above. A part holding a plan this save keeps stays until its new part exists, so the plan moves
		// straight across, and a plan someone unlinked meanwhile has nothing to move.
		db
			.prepare(`DELETE FROM transactions WHERE parent_id = ?1 AND id NOT IN (SELECT transaction_id FROM planned_expenses
				WHERE id IN (SELECT value FROM json_each(?3)) AND transaction_id IS NOT NULL) AND ${unchangedNumbered}`)
			.bind(
				parentId,
				total,
				JSON.stringify(keptPlans.map((keep) => keep.item.id)),
			),
		// With the old parts gone and before the new ones take the parent's link: if the whole refund
		// no longer fits its purchase, the link goes, and the new parts start unlinked.
		unlinkRefund,
		...parts.map((part) =>
			db
				.prepare(`INSERT INTO transactions
			(account_id, date, amount_cents, raw_name, merchant_name, category_id, category_source, excluded, excluded_source${reviewColumns}, refund_of_id, refund_unlinked_purchase_date, parent_id, plaid_transaction_id, updated_by)
			SELECT account_id, date, ?, raw_name, merchant_name, ?, 'user', excluded, excluded_source${reviewValues},
				${inheritedRefundLink}, refund_unlinked_purchase_date, id, NULL, ?
			FROM transactions WHERE id = ? AND amount_cents = ? AND NOT ${plansLinkedElsewhere}`)
				.bind(
					part.amountCents,
					part.categoryId,
					parentId,
					parentId,
					parentId,
					by,
					parentId,
					total,
				),
		),
		...restorePlans,
		leftoverParts,
		...restore,
		...moveStatements.flatMap(({ statement, partsStatement }) =>
			partsStatement ? [statement, partsStatement] : [statement],
		),
		sweepRefused,
		// Each new part starts with the purchase's own Not this one (decision 105), once the kept payments are restored.
		db
			.prepare(purchaseDismissalsToPartsSql("?1", unchangedNumbered))
			.bind(parentId, total),
		markParent,
		stillUnpaid,
	];

	let results: D1Result[];

	try {
		results = await db.batch(statements);
	} catch (error) {
		// A NOT NULL failure on planned_expenses.amount_cents is refuseMovedPlan's, for a plan that moved since the read, and
		// one on bill_payments.bill_id is refuseMovedBill's, for a bill payment that did. Each is refused. Any other error
		// is rethrown unchanged.
		if (error instanceof Error && movedPlanRefused(error))
			return {
				saved: false,
				planLinked: true,
				unlinked: [],
				bills: [],
				moved: [],
			};

		if (error instanceof Error && movedBillRefused(error))
			return {
				saved: false,
				billLinked: true,
				unlinked: [],
				bills: [],
				moved: [],
			};
		throw error;
	}

	const saved =
		(results[statements.indexOf(markParent)]?.meta.changes ?? 0) > 0;

	// The rows a statement returned with RETURNING: the refunds it changed, a refund's own row or one of its parts
	// (parentId is the refund's id for a part). unlinkedDates counts each refund once.
	// SAFETY: every statement passed here ends in RETURNING id, date, parent_id AS parentId (see the statements above).
	const returnedRows = (statement: D1PreparedStatement) =>
		(results[statements.indexOf(statement)]?.results ?? []) as {
			id: number;
			date: string;
			parentId: number | null;
		}[];

	return {
		saved,
		unlinked: !saved
			? []
			: unlinkedDates([
					...returnedRows(unlinkRefund),
					...returnedRows(unlinkLinked),
					...returnedRows(sweepRefused),
				]),
		// Only the bills a person's split change unlinked and that are still unpaid are named (decisions 99 and 105).
		bills: saved
			? unpaidBillsFrom(results[statements.indexOf(stillUnpaid)])
			: [],
		// A chosen refund that moved returned its row, which it does only once it passed every check in the batch.
		moved: saved
			? moveStatements.flatMap(({ move, statement }) =>
					returnedRows(statement).map((row) => ({
						date: row.date,
						part: move.part,
					})),
				)
			: [],
	};
}

/** One part of a split cash entry's correction: `id` is the saved part it updates, null for a new one. */
export type CashSplitPart = {
	id: number | null;
	categoryId: number;
	amountCents: number;
};

/** A split cash entry's corrected total, the amount its saved parts were drawn with, and its parts (correctCashSplit). */
export type CashSplitEdit = {
	totalCents: number;
	amountWasCents: number;
	parts: CashSplitPart[];
};

export type CashSplitResult =
	| { saved: true }
	| { saved: false; refundTotalCents: number }
	| { saved: false; refundPart: { part: number; refundCents: number } }
	| { saved: false; changed: true };

/** A refused correction: what correctCashSplit returns when nothing was saved. */
export type CashSplitRefusal = Exclude<CashSplitResult, { saved: true }>;

/**
 * Change the parts (spec §8.4): saves a split cash entry's new total and its corrected parts in one
 * atomic batch. Saved parts are updated in place by id and new ones are added, so the split and every
 * refund linked to a part stay linked (decision 79: a cash entry's split is never reset). Unlike saveSplit,
 * nothing is deleted or unlinked; a new part starts with the purchase's own Not this one (decision 105).
 *
 * Every statement carries the same gate, so a refusal writes nothing, except the copy of the Not this one
 * to the new parts, which guards on the parts' count instead (see below). The gate checks that the entry is
 * still the split it was drawn as (`amountWasCents`, or the new total once the parent statement has set
 * it), that every posted saved part is still one of its parts, that the refunds linked to the entry and to
 * its parts together fit the new total, that the refunds linked to each part still fit its new amount
 * (src/db/refunded.ts), and that the entry has no parts but the saved ones. The parent's amount is set
 * first and the new parts are inserted last among the gated statements, in one statement, so nothing the
 * gate reads changes under an earlier statement: a part another save added in the meantime refuses every
 * statement, and no statement can pass after an earlier one refused. Returns `refundTotalCents` (what the
 * refunds linked to the entry and its parts together take) when those are more than the new total, which
 * moving the parts can't fix.
 * Returns `refundPart` (the part's 1-based position and what its refunds take) when a part's refunds don't
 * fit. Returns `changed` when the entry or its parts are no longer as they were drawn (the amount or the saved
 * parts differ from the sheet's): nothing is saved, and the sheet is drawn again to say so.
 */
export async function correctCashSplit(
	db: D1Database,
	parentId: number,
	edit: CashSplitEdit,
	by: string,
): Promise<CashSplitResult> {
	const prepared = await prepareCashSplitCorrection(db, parentId, edit, by);

	if ("refused" in prepared) return prepared.refused;

	return prepared.finish(
		await db.batch([...prepared.before, ...prepared.after]),
	);
}

/**
 * correctCashSplit's statements, not yet run, so the edit panel's pending save can share their batch (saveEdit).
 * The batch is `before`, then the edit's own statements, which carry `gate`, then `after`, which adds the new
 * parts. The gate's check that no saved part is missing from the posted parts only holds until the new parts are
 * added, so the edit's statements run before them: a refused correction refuses them too. `finish` takes the
 * batch's results in order (the parent's first) and says what was saved, or why not. When the saved parts aren't the
 * entry's parts as they are now, there is no batch: `refused` says so (`changed`), and nothing runs.
 */
async function prepareCashSplitCorrection(
	db: D1Database,
	parentId: number,
	edit: CashSplitEdit,
	by: string,
): Promise<
	| { refused: CashSplitRefusal }
	| {
			before: D1PreparedStatement[];
			gate: { sql: (n: number) => string; args: unknown[] };
			after: D1PreparedStatement[];
			finish(results: D1Result[]): Promise<CashSplitResult>;
	  }
> {
	const { totalCents, amountWasCents, parts } = edit;
	const partsTotal = parts.reduce((sum, part) => sum + part.amountCents, 0);

	if (partsTotal !== totalCents)
		throw new Error(`The parts of ${parentId} don't add up to ${totalCents}`);

	const savedParts = parts.flatMap((part, index) =>
		part.id === null
			? []
			: [{ id: part.id, cents: part.amountCents, position: index + 1 }],
	);

	const savedJson = JSON.stringify(savedParts);

	const current = await drizzle(db)
		.select({ id: transactions.id })
		.from(transactions)
		.where(eq(transactions.parentId, parentId))
		.orderBy(asc(transactions.id))
		.all();

	const savedIds = savedParts.map((part) => part.id).sort((x, y) => x - y);
	const currentIds = current.map((row) => row.id);

	if (
		savedIds.length !== currentIds.length ||
		savedIds.some((id, index) => id !== currentIds[index])
	)
		return { refused: { saved: false, changed: true } };

	// The gate's parameters are numbered from `n`, after the statement's own. Its entry amount is either the
	// drawn one or the new total, which the parent statement sets first, so the gate reads the same thing
	// before and after every statement that can pass. No statement adds a part before the last one.
	const gate = (n: number) => `EXISTS (SELECT 1 FROM transactions cash
			WHERE cash.id = ?${n} AND cash.parent_id IS NULL AND cash.is_split = 1 AND cash.amount_cents IN (?${n + 1}, ?${n + 2})
				AND cash.account_id IN (SELECT id FROM accounts WHERE type = 'cash'))
		AND NOT EXISTS (SELECT 1 FROM json_each(?${n + 3}) AS saved
			WHERE (SELECT parent_id FROM transactions WHERE id = json_extract(saved.value, '$.id')) IS NOT ?${n})
		AND NOT EXISTS (SELECT 1 FROM json_each(?${n + 3}) AS saved
			WHERE ${refundedByOthersSql("json_extract(saved.value, '$.id')", "0")} > json_extract(saved.value, '$.cents'))
		AND (${refundedByOthersSql(`?${n}`, "0")}
			+ COALESCE((SELECT SUM(${refundedByOthersSql("json_extract(saved.value, '$.id')", "0")}) FROM json_each(?${n + 3}) AS saved), 0)) <= ?${n + 2}
		AND NOT EXISTS (SELECT 1 FROM transactions WHERE parent_id = ?${n}
			AND id NOT IN (SELECT json_extract(saved.value, '$.id') FROM json_each(?${n + 3}) AS saved))`;

	const gateArgs = [parentId, amountWasCents, totalCents, savedJson];

	const gated = (sql: string, args: unknown[]) =>
		db
			.prepare(`${sql} AND ${gate(args.length + 1)}`)
			.bind(...args, ...gateArgs);

	const parentStatement = gated(
		"UPDATE transactions SET amount_cents = ?1, updated_by = ?2, updated_at = datetime('now') WHERE id = ?3",
		[totalCents, by, parentId],
	);

	const partStatements = parts.flatMap((part) =>
		part.id === null
			? []
			: [
					gated(
						"UPDATE transactions SET amount_cents = ?1, category_id = ?2, category_source = 'user', updated_by = ?3, updated_at = datetime('now') WHERE id = ?4 AND parent_id = ?5",
						[part.amountCents, part.categoryId, by, part.id, parentId],
					),
				],
	);

	// Every new part in one statement, so the count the gate reads is still the saved parts' count until it runs.
	// The copy of the purchase's Not this one below is the one statement after it, and it is not gated.
	const newParts = parts.flatMap((part) =>
		part.id === null
			? [{ cents: part.amountCents, categoryId: part.categoryId }]
			: [],
	);

	const insertStatements =
		newParts.length === 0
			? []
			: [
					gated(
						`INSERT INTO transactions
					(account_id, date, amount_cents, raw_name, merchant_name, category_id, category_source, excluded, excluded_source, income_source, credit_reviewed, credit_reviewed_by, refund_of_id, refund_unlinked_purchase_date, parent_id, plaid_transaction_id, updated_by)
				SELECT t.account_id, t.date, json_extract(p.value, '$.cents'), t.raw_name, t.merchant_name, json_extract(p.value, '$.categoryId'), 'user', t.excluded, t.excluded_source, t.income_source, t.credit_reviewed, t.credit_reviewed_by, NULL, t.refund_unlinked_purchase_date, t.id, NULL, ?1
				FROM json_each(?2) AS p, transactions t
				WHERE t.id = ?3`,
						[by, JSON.stringify(newParts), parentId],
					),
				];

	// The copy of the purchase's Not this one to the new parts (decision 105) follows the insert and is not gated: the
	// gate's last check fails once the new parts exist. It guards on the parts' count instead, which is the posted count
	// only if the insert ran, so a refused batch still writes nothing.
	const purchaseDismissals =
		newParts.length === 0
			? []
			: [
					db
						.prepare(
							purchaseDismissalsToPartsSql(
								"?1",
								"EXISTS (SELECT 1 FROM transactions cash WHERE cash.id = ?1 AND cash.is_split = 1 AND cash.amount_cents = ?3) AND (SELECT COUNT(*) FROM transactions WHERE parent_id = ?1) = ?2",
							),
						)
						.bind(parentId, parts.length, totalCents),
				];

	// The parent's amount is set first, so a refusal by any statement leaves the batch with nothing written. The
	// new parts come after the edit's statements (see the doc above), and the purchase's Not this one copy after them,
	// only when a part was added.
	return {
		before: [parentStatement, ...partStatements],
		gate: { sql: (n) => ` AND ${gate(n)}`, args: gateArgs },
		after: [...insertStatements, ...purchaseDismissals],
		finish: async (results) => {
			if ((results[0]?.meta.changes ?? 0) > 0) return { saved: true };

			// Nothing changed. If the entry is still as it was drawn, or already has the posted total (the gate's two
			// amounts), the refunds linked to the entry and to its parts together come first, since moving its parts
			// can't make them fit; then the first part whose refunds no longer fit (in the sheet's order) is the reason.
			// Otherwise the entry changed since the sheet was drawn: refused, with nothing saved.
			const linked = await db
				.prepare(
					`SELECT ${refundedByOthersSql("?1", "0")} + COALESCE((SELECT SUM(${refundedByOthersSql("json_extract(saved.value, '$.id')", "0")}) FROM json_each(?2) AS saved), 0) AS refundCents
			FROM transactions cash
			WHERE cash.id = ?1 AND cash.parent_id IS NULL AND cash.is_split = 1 AND cash.amount_cents IN (?3, ?4)`,
				)
				.bind(parentId, savedJson, amountWasCents, totalCents)
				.first<{ refundCents: number }>();

			if (linked && linked.refundCents > totalCents)
				return { saved: false, refundTotalCents: linked.refundCents };
			const misfit = `${refundedByOthersSql("json_extract(saved.value, '$.id')", "0")} > json_extract(saved.value, '$.cents')`;

			const refused = await db
				.prepare(
					`SELECT json_extract(saved.value, '$.position') AS part,
				${refundedByOthersSql("json_extract(saved.value, '$.id')", "0")} AS refundCents
			FROM json_each(?1) AS saved
			WHERE EXISTS (SELECT 1 FROM transactions cash WHERE cash.id = ?2 AND cash.parent_id IS NULL AND cash.is_split = 1 AND cash.amount_cents IN (?3, ?4))
				AND ${misfit}
			ORDER BY json_extract(saved.value, '$.position') LIMIT 1`,
				)
				.bind(savedJson, parentId, amountWasCents, totalCents)
				.first<{ part: number; refundCents: number }>();

			if (refused)
				return {
					saved: false,
					refundPart: { part: refused.part, refundCents: refused.refundCents },
				};

			return { saved: false, changed: true };
		},
	};
}

/**
 * Deletes a split and restores its parent atomically, unlinking refunds of its parts and unlinking the bill
 * payments of its parts with no dismissal left, so the matcher may link them to the purchase again. The planned
 * expenses its parts pay are set aside, as the bills are unlinked (decisions 99 and 105). A person's own Not this one
 * on a part is kept on the purchase. Returns the refunds' dates and
 * the bills still unpaid after it, by name (decision 105). A split refund's parent is whole again and counts by
 * its own link, so that link is checked like a new one (src/db/refunded.ts) and dropped if the refund no longer
 * fits; its date is returned too. A split refund is returned once, however many of its rows were linked to the split.
 */
export async function removeSplit(
	db: D1Database,
	parentId: number,
	by: string,
): Promise<{ unlinked: string[]; bills: UnpaidBill[] }> {
	const unlinked = unlinkedDates(await linkedRefunds(db, parentId, false));
	const bills = await partBills(db, parentId);

	const parent = await drizzle(db)
		.select({ date: transactions.date })
		.from(transactions)
		.where(eq(transactions.id, parentId))
		.get();

	const unlinkRefund = db
		.prepare(unlinkSplitOverRefundedSql("?1"))
		.bind(parentId);

	const stillUnpaid = stillUnpaidStatement(db, bills);

	const statements = [
		db
			.prepare(
				"UPDATE transactions SET refund_of_id=NULL WHERE refund_of_id IN (SELECT id FROM transactions WHERE parent_id=?)",
			)
			.bind(parentId),
		// A person's own Not this one on a part moves onto the purchase before the parts go (decision 105).
		db.prepare(movePartDismissalsSql("?1", "?1", "1")).bind(parentId),
		// The parts go with their bill payments; a plan on a part is set aside by ON DELETE SET NULL, as a bill's is unlinked.
		db.prepare("DELETE FROM transactions WHERE parent_id = ?").bind(parentId),
		db
			.prepare(
				"UPDATE transactions SET is_split = 0, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
			)
			.bind(by, parentId),
		unlinkRefund,
		stillUnpaid,
	];

	const results = await db.batch(statements);

	const refundUnlinked =
		(results[statements.indexOf(unlinkRefund)]?.meta.changes ?? 0) > 0;

	return {
		unlinked: parent && refundUnlinked ? [...unlinked, parent.date] : unlinked,
		bills: unpaidBillsFrom(results[statements.indexOf(stillUnpaid)]),
	};
}

/**
 * Applies merchant rules to uncategorized transactions and bill categories (spec §7: a merchant
 * rule replaces a bill category). A person's choice, or a Jev category, is never touched.
 * A rule whose category is archived is skipped, and works again once the category is restored.
 * A rule saved under the merchant key wins over one saved under the raw name (spec §6.1).
 */
export async function applyMerchantRules(db: D1Database): Promise<void> {
	await merchantRuleStatement(db).run();
}

/** The statement applyMerchantRules runs, so a batch can run it with others (a Change, decision 163). */
export function merchantRuleStatement(db: D1Database): D1PreparedStatement {
	const rule = `SELECT c.id FROM categories c
		WHERE c.archived = 0 AND c.id = ${merchantColumnSql("transactions", "default_category_id")}`;

	return db.prepare(
		`UPDATE transactions SET
			category_id = (${rule}),
			category_source = 'merchant_rule', category_confidence = NULL, updated_at = datetime('now')
		WHERE is_split = 0 AND (category_id IS NULL AND category_source IS NULL OR category_source = 'bill')
			AND NOT (split_removed_from_cents IS NOT NULL AND category_id IS NOT NULL) AND EXISTS (${rule})`,
	);
}

/**
 * The category Jev is told for a row (`plaid_category` in its question): Plaid's, or Apple Card's own category for an
 * uploaded row (spec §8.10). The read and the save guard share it, so a row's save checks the category it was asked
 * with (decision 143). Every other reader keeps `plaid_category` alone. It is NULL for a row with neither, as before.
 */
export const jevCategoryHintSql = (alias: string) =>
	`COALESCE(${alias}.plaid_category, ${alias}.apple_category)`;

// A credit a person already decided about: Jev can only help with its category. The review columns
// are NULL on older rows, which SQL won't compare, so a missing review counts as no review: COALESCE
// makes this 0 rather than NULL, and `NOT` of it can't drop the row.
// A payment that pays a bill though it is excluded counts (spec §8.5) but is a transfer, a card payment or
// something a person left out: Jev may suggest its category, and its flags are never written, since they
// could only change what it is excluded as or take it out of Spent (income).
export const CATEGORY_ONLY = `(COALESCE(t.amount_cents < 0 AND t.credit_reviewed = 1 AND (t.income_source = 'user' OR t.credit_reviewed_by = 'user'), 0)
	OR (t.excluded = 1 AND ${paysBillOrPlanSql("t")}))`;

/**
 * Transactions to ask Jev about, newest first: uncategorized counted transactions and all
 * unreviewed negative credits, even when a category was selected already. A user-reviewed
 * uncategorized credit is eligible for category help only, so it's left out when the household's
 * categories switch is off (spec §8.6): that answer would go unused. An excluded payment that pays a
 * bill counts, so it is asked about too, and likewise for its category only. A stored category confidence means Jev
 * already looked at the category and wasn't sure (decision 27); it doesn't stop the income question.
 *
 * `categoryAsked` is false when no category is active. Then a category question isn't asked, so its category
 * confidence is never stored. A credit is asked for its income answer while the income switch is on, and not a credit a person reviewed for its
 * category alone, which would also have no category question to answer. An outgoing purchase (more than zero) is
 * asked once for its transfer and reimbursement flags, while the categories switch is on, and its answer marks it
 * asked: a low one is stored as its `transfer_confidence`, and a confident one sets the flag and excludes it, so it
 * leaves the queue. A purchase a person put back into the budget (`excluded_source = 'user'`) is not asked. Credits
 * come first, so newest purchases can't crowd out older credits. Once a category is active, a row is pending again for
 * its category question. A credit answered while Spot paychecks was off is asked again for its income once the switch
 * is on (decision 79), since its category confidence doesn't stop that question.
 *
 * With `ids`, only those rows are considered: the ones a sync just brought in, or the one a person
 * just added a note to. They go in as one JSON array read by `json_each`, since D1 allows 100 bound
 * values in a statement and a bank's first sync brings in thousands.
 */

export async function pendingForJev(
	db: D1Database,
	limit: number,
	{
		categories = true,
		income = true,
		details = false,
		categoryAsked = true,
		ids,
		exceptIds,
	}: {
		categories?: boolean;
		income?: boolean;
		details?: boolean;
		categoryAsked?: boolean;
		ids?: number[];
		/** Rows already sent to Jev in this sorting run (decision 139), left out of a later group. */
		exceptIds?: number[];
	} = {},
): Promise<
	(JevInput & {
		id: number;
		categoryOnly: boolean;
		merchantKey: string;
		detailsAsked: boolean;
		/** The transaction's source before this run, so the log counts only what Tally applies now (spec §8.6). */
		categorySource: string | null;
		incomeSource: string | null;
		/** The fields Jev's question was built from, which a save checks before it applies the answer (decision 143). */
		seen: JevSeen;
		/** The row's kind and person were cleared by a person, so Jev's details never fill them (#304). */
		kindCleared: boolean;
		forPersonCleared: boolean;
		/** A category, its source or its confidence is already stored, so Jev's category answer is not stored for it. */
		categoryAnswered: boolean;
	})[]
> {
	const { results } = await db
		.prepare(
			`SELECT t.id, ${jevSeenColumnsSql()},
				t.details_asked AS detailsAsked,
				t.kind_cleared AS kindCleared, t.for_person_cleared AS forPersonCleared,
				(t.category_id IS NOT NULL OR t.category_source IS NOT NULL OR t.category_confidence IS NOT NULL) AS categoryAnswered,
				t.category_source AS categorySource, t.income_source AS incomeSource,
				${CATEGORY_ONLY} AS categoryOnly
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			LEFT JOIN household_people hp ON hp.id = t.for_person_id
			${COUNTED_JOINS}
			WHERE NOT ${gaveUpSql("t")} AND NOT ${FOLLOWS_PURCHASE} AND (
				(? = 1 AND ${NEEDS_JEV_CLASSIFICATION} AND (
					(t.category_confidence IS NULL AND (? = 1 OR (NOT ${CATEGORY_ONLY} AND ? = 1 AND t.amount_cents > 0 AND t.transfer_confidence IS NULL AND COALESCE(t.excluded_source, '') != 'user')))
					OR (? = 1 AND NOT ${CATEGORY_ONLY} AND t.amount_cents < 0 AND t.income_confidence IS NULL)
				))
				OR (? = 1 AND ${INCLUDED} AND t.flag_income = 0 AND t.details_asked = 0 AND (${EMPTY_NOTE} OR t.kind IS NULL OR t.for_person_id IS NULL))
			)
				AND (? = 1 OR NOT ${CATEGORY_ONLY})
				${ids ? "AND t.id IN (SELECT value FROM json_each(?))" : ""}
				${exceptIds ? "AND t.id NOT IN (SELECT value FROM json_each(?))" : ""}
			-- Never-failed first, then longest-ago failures, so a failing one can't block the rest. With no active
			-- category, credits come before purchases, so the newest purchases can't crowd out older credits.
			ORDER BY t.jev_failed_at IS NOT NULL, t.jev_failed_at,
				CASE WHEN ? = 0 THEN t.amount_cents > 0 ELSE 0 END, t.date DESC, t.id DESC
			LIMIT ?`,
		)
		.bind(
			categories || income ? 1 : 0,
			categoryAsked ? 1 : 0,
			categories ? 1 : 0,
			income ? 1 : 0,
			details ? 1 : 0,
			categories || details ? 1 : 0,
			...(ids ? [JSON.stringify(ids)] : []),
			...(exceptIds ? [JSON.stringify(exceptIds)] : []),
			categoryAsked ? 1 : 0,
			limit,
		)
		.all<
			JevInput & {
				id: number;
				categoryOnly: number;
				kindCleared: number;
				forPersonCleared: number;
				categoryAnswered: number;
				merchantKey: string;
				detailsAsked: number;
				categorySource: string | null;
				incomeSource: string | null;
				suggestedNames: string | null;
				suggestionStatus: string | null;
				ownName: string | null;
				merchantName: string | null;
				accountId: number;
				forPersonId: number | null;
			}
		>();

	return results.map(
		({
			suggestedNames,
			suggestionStatus,
			ownName,
			merchantName,
			accountId,
			forPersonId,
			...transaction
		}) => {
			const seen = jevSeenOf({
				...transaction,
				suggestedNames,
				suggestionStatus,
				ownName,
				merchantName,
				accountId,
				forPersonId,
			});

			return {
				...transaction,
				...jevInputOf(seen),
				categoryOnly: transaction.categoryOnly === 1,
				detailsAsked: transaction.detailsAsked === 1,
				kindCleared: transaction.kindCleared === 1,
				forPersonCleared: transaction.forPersonCleared === 1,
				categoryAnswered: transaction.categoryAnswered === 1,
				seen,
			};
		},
	);
}

/**
 * The transactions still waiting for Jev, as one FROM … WHERE, so the gate's count and the wait mark's guards read the same
 * rows. Null when both categories and income are off, as nothing can wait then. The fragments bind nothing, so the string
 * inlines into a subquery.
 */
export function waitingForJevSql({
	categories,
	income,
}: {
	categories: boolean;
	income: boolean;
}): string | null {
	if (!categories && !income) return null;

	const categoryWork = `(t.category_confidence IS NULL AND (EXISTS (SELECT 1 FROM categories WHERE archived = 0)
		OR (NOT ${CATEGORY_ONLY} AND t.amount_cents > 0 AND t.transfer_confidence IS NULL AND COALESCE(t.excluded_source, '') != 'user')))`;

	const incomeWork = `(NOT ${CATEGORY_ONLY} AND t.amount_cents < 0 AND t.income_confidence IS NULL)`;

	const asked = [categories ? categoryWork : null, income ? incomeWork : null]
		.filter((part) => part !== null)
		.join(" OR ");

	return `FROM transactions t
		${COUNTED_JOINS}
		WHERE t.plaid_transaction_id IS NOT NULL AND t.jev_failed_at IS NULL
			AND NOT EXISTS (
				SELECT 1 FROM accounts wa JOIN plaid_items wpi ON wpi.id = wa.plaid_item_id
				WHERE wa.id = t.account_id AND wpi.disconnected_at IS NOT NULL
			)
			AND NOT ${FOLLOWS_PURCHASE} AND ${NEEDS_JEV_CLASSIFICATION}
			AND (${asked})`;
}

/**
 * How many imported transactions still wait for Jev's category or income answer (the first week's question gate,
 * spec §8.8, decision 114): the rows pendingForJev would ask about for these switches, minus any Jev failed on
 * (`jev_failed_at`, which counts as sorted) and any answered below the threshold (its confidence is stored, so it isn't
 * NULL). Details-only work never counts. With categories off, category work is ignored, and a purchase waits for nothing;
 * income work still counts while income is on. With no active category, a purchase waits for its transfer answer while
 * categories are on, as pendingForJev asks it. It shares NEEDS_JEV_CLASSIFICATION and CATEGORY_ONLY with pendingForJev.
 * The category guard (`category_confidence IS NULL`) applies to category work only, as it does in pendingForJev: a credit
 * whose category Jev answered with income off still waits for its income answer once income is on (decision 79).
 */
export async function countWaitingForJev(
	db: D1Database,
	{ categories, income }: { categories: boolean; income: boolean },
): Promise<number> {
	const sql = waitingForJevSql({ categories, income });

	if (sql === null) return 0;

	const row = await db
		.prepare(`SELECT COUNT(*) AS waiting ${sql}`)
		.first<{ waiting: number }>();

	return row?.waiting ?? 0;
}

/**
 * The fields of a transaction that Jev's question was built from, read with the row by `pendingForJev` (decision 143).
 * A save applies its answer only while the transaction still reads as these: an answer about a changed transaction is
 * never written, so the transaction waits and is asked afresh.
 */
export type JevSeen = {
	rawName: string;
	ownName: string | null;
	merchantKey: string;
	merchantName: string | null;
	/** The merchant's bank-name suggestion, which Jev is told when no name is set (usableSuggestedNames). */
	suggestedNames: string | null;
	suggestionStatus: string | null;
	amountCents: number;
	accountId: number;
	/** The account's type, which Jev is told as `account_type`: a Plaid sync rewrites it on the same account (decision 143). */
	accountType: string;
	/** What Jev is told as `plaid_category`: Plaid's category, or Apple Card's for an uploaded row (jevCategoryHintSql). */
	plaidCategory: string | null;
	note: string | null;
	kind: string | null;
	forPersonId: number | null;
	/** The name of that person, which Jev is told as `for_person`: a rename since the read changes the question. */
	forPersonName: string | null;
};

/** The columns that make up what Jev is told about a transaction (JevSeen), read the same way wherever a row is read for Jev. */
export function jevSeenColumnsSql(): string {
	return `${merchantKeySql("t")} AS merchantKey, t.raw_name AS rawName, ${ownNameSql("t")} AS ownName, ${merchantColumnSql("t", "display_name")} AS merchantName,
		${merchantNamesJsonSql(merchantKeySql("t"))} AS suggestedNames, ${merchantColumnSql("t", "suggestion_status")} AS suggestionStatus,
		t.amount_cents AS amountCents, t.account_id AS accountId, a.type AS accountType,
		${jevCategoryHintSql("t")} AS plaidCategory, t.note, t.kind, hp.name AS forPerson, t.for_person_id AS forPersonId`;
}

/** The columns jevSeenColumnsSql reads, by their names. */
export type JevSeenColumns = {
	rawName: string;
	ownName: string | null;
	merchantKey: string;
	merchantName: string | null;
	suggestedNames: string | null;
	suggestionStatus: string | null;
	amountCents: number;
	accountId: number;
	accountType: string;
	plaidCategory?: string | null;
	note?: string | null;
	kind?: string | null;
	forPerson?: string | null;
	forPersonId: number | null;
};

/** What Jev is told of a row, from its jevSeenColumnsSql columns: the one reading of it. */
export function jevSeenOf(row: JevSeenColumns): JevSeen {
	return {
		rawName: row.rawName,
		ownName: row.ownName,
		merchantKey: row.merchantKey,
		merchantName: row.merchantName,
		suggestedNames: row.suggestedNames,
		suggestionStatus: row.suggestionStatus,
		amountCents: row.amountCents,
		accountId: row.accountId,
		accountType: row.accountType,
		plaidCategory: row.plaidCategory ?? null,
		note: row.note ?? null,
		kind: row.kind ?? null,
		forPersonId: row.forPersonId,
		forPersonName: row.forPerson ?? null,
	};
}

/**
 * What Jev is told of a row (the request's facts, without the learned line), from its JevSeen: the one place the name Jev
 * is told is chosen. With no own name, the chosen name, then a suggestion Jev may be told (usableSuggestedNames with names
 * off, so only the bank's own name, never one Tally guessed, decision 103). The store lookup's mark is hashed from this too.
 */
export function jevInputOf(seen: JevSeen): JevInput {
	return {
		rawName: seen.rawName,
		displayName:
			seen.ownName ??
			seen.merchantName ??
			usableSuggestedNames({
				stored: seen.suggestedNames,
				status: seen.suggestionStatus,
				key: seen.merchantKey,
				namesOn: false,
			})[0] ??
			null,
		amountCents: seen.amountCents,
		accountType: seen.accountType,
		plaidCategory: seen.plaidCategory,
		note: seen.note,
		kind: seen.kind,
		forPerson: seen.forPersonName,
	};
}

/**
 * What Jev is told of each of these transactions, read the way pendingForJev reads it. The store lookup's mark is
 * fingerprinted from this, and the tests compare it with what Jev was sent.
 */
export async function seenOf(
	db: D1Database,
	ids: number[],
): Promise<Map<number, JevSeen>> {
	const { results } = await db
		.prepare(
			`SELECT t.id, ${jevSeenColumnsSql()} FROM transactions t
				JOIN accounts a ON a.id = t.account_id
				LEFT JOIN household_people hp ON hp.id = t.for_person_id
				WHERE t.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<JevSeenColumns & { id: number }>();

	return new Map(results.map((row) => [row.id, jevSeenOf(row)]));
}

/**
 * The guard that holds while a transaction still reads as Jev was asked (decision 143), for an UPDATE of `transactions`.
 * `value(field)` is the SQL that holds a field's seen value. A nullable column matches with IS, a NOT NULL one with =.
 */
function seenMatchSql(value: (field: keyof JevSeen) => string): string {
	return `(transactions.raw_name = ${value("rawName")}
		AND ${ownNameSql("transactions")} IS ${value("ownName")}
		AND ${merchantKeySql("transactions")} = ${value("merchantKey")}
		AND ${merchantColumnSql("transactions", "display_name")} IS ${value("merchantName")}
		AND ${merchantNamesJsonSql(merchantKeySql("transactions"))} IS ${value("suggestedNames")}
		AND ${merchantColumnSql("transactions", "suggestion_status")} IS ${value("suggestionStatus")}
		AND transactions.amount_cents = ${value("amountCents")}
		AND transactions.account_id = ${value("accountId")}
		AND (SELECT type FROM accounts WHERE id = transactions.account_id) IS ${value("accountType")}
		AND ${jevCategoryHintSql("transactions")} IS ${value("plaidCategory")}
		AND transactions.note IS ${value("note")}
		AND transactions.kind IS ${value("kind")}
		AND transactions.for_person_id IS ${value("forPersonId")}
		AND (SELECT name FROM household_people WHERE id = transactions.for_person_id) IS ${value("forPersonName")})`;
}

/** The guard a save adds for `seen`: its SQL and the values it binds, in order. */
type SeenSaveGuard = { sql: string; binds: (string | number | null)[] };

/** A save's guard for `seen`: its values are bound in the order the guard takes them. */
export function seenSaveGuard(seen: JevSeen): SeenSaveGuard {
	const binds: (string | number | null)[] = [];

	const sql = seenMatchSql((field) => {
		binds.push(seen[field]);

		return "?";
	});

	return { sql, binds };
}

/**
 * The statement that records Jev failed on this one transaction, so the next run asks about it last (decision 31).
 * A failure counts toward the cap while the row is waiting or unsure (JEV_FAILED in src/machines/jev-retry.ts,
 * decision 182). A filed row that is still asked, for its details or its income question, is stamped but not counted,
 * so it goes behind the rows that have not failed. A row that has given up is left as it is. `turnId` guards it to the sorting turn (decision 139).
 */
export function markJevFailedStatement(
	db: D1Database,
	id: number,
	turnId?: string,
): D1PreparedStatement {
	const guarded = withTurnGuard(
		`UPDATE transactions SET jev_failed_at = datetime('now'),
			jev_attempts = CASE WHEN ${openSql("transactions")} THEN jev_attempts + 1 ELSE jev_attempts END
		WHERE id = ? AND NOT ${gaveUpSql("transactions")}`,
		turnId,
	);

	return db.prepare(guarded.sql).bind(id, ...guarded.binds);
}

/**
 * The failure mark of a re-ask's row: as markJevFailedStatement, but only on the transaction the run holds under this id,
 * by its Plaid id and amount (#831), so a replacement that reused the id is never stamped.
 */
export function markReaskFailedStatement(
	db: D1Database,
	row: { id: number; plaidTransactionId: string | null; amountCents: number },
	turnId: string,
): D1PreparedStatement {
	const guarded = withTurnGuard(
		`UPDATE transactions SET jev_failed_at = datetime('now'),
			jev_attempts = CASE WHEN ${openSql("transactions")} THEN jev_attempts + 1 ELSE jev_attempts END
		WHERE id = ? AND plaid_transaction_id IS ? AND amount_cents = ? AND NOT ${gaveUpSql("transactions")}`,
		turnId,
	);

	return db
		.prepare(guarded.sql)
		.bind(row.id, row.plaidTransactionId, row.amountCents, ...guarded.binds);
}

/**
 * Stores only Jev's valid detail choices, and records that this transaction was asked once. A Kind or For a
 * person cleared (`kind_cleared`, `for_person_cleared`) is a deliberate empty choice, so Jev doesn't fill it (#304).
 * Jev's what-it-was answer (`note_worth_writing`, decision 103) is written with that first ask, and never again.
 */
export function saveJevDetailsStatement(
	db: D1Database,
	details: {
		id: number;
		kind: string | null;
		forPersonId: number | null;
		noteWorthWriting: number | null;
		/** What the row read as when Jev was asked (decision 143). Without it the row's details are applied as before. */
		seen?: JevSeen;
	}[],
	options: { stillOn?: string; turnId?: string } = {},
): D1PreparedStatement | undefined {
	if (details.length === 0) return undefined;
	// The save is guarded by the switches it was asked under (`stillOn`, decision 139) and the sorting turn.
	const still = options.stillOn === undefined ? "" : ` AND ${STILL_ON_SQL}`;

	// A row's details are applied only while it still reads as its `seen` (decision 143). Jev's own kind and
	// forPersonId sit beside `seen` in each answer, so the seen values are read from `$.seen`.
	const seenIntact = `NOT EXISTS (SELECT 1 FROM answers a WHERE a.id = transactions.id AND a.seen IS NOT NULL
		AND NOT ${seenMatchSql((field) => `json_extract(a.seen, '$.${field}')`)})`;

	const guarded = withTurnGuard(
		`WITH answers AS (
				SELECT json_extract(value, '$.id') AS id,
					json_extract(value, '$.kind') AS kind,
					json_extract(value, '$.forPersonId') AS forPersonId,
					json_extract(value, '$.noteWorthWriting') AS noteWorthWriting,
					json_extract(value, '$.seen') AS seen
				FROM json_each(?)
			)
			UPDATE transactions SET
				kind = CASE WHEN kind IS NULL AND kind_cleared = 0 THEN (SELECT kind FROM answers WHERE answers.id = transactions.id) ELSE kind END,
				kind_guessed = CASE WHEN kind IS NULL AND kind_cleared = 0 AND (SELECT kind FROM answers WHERE answers.id = transactions.id) IS NOT NULL THEN 1 ELSE kind_guessed END,
				for_person_id = CASE WHEN for_person_id IS NULL AND for_person_cleared = 0 AND EXISTS (SELECT 1 FROM household_people WHERE id = (SELECT forPersonId FROM answers WHERE answers.id = transactions.id)) THEN (SELECT forPersonId FROM answers WHERE answers.id = transactions.id) ELSE for_person_id END,
				for_person_guessed = CASE WHEN for_person_id IS NULL AND for_person_cleared = 0 AND EXISTS (SELECT 1 FROM household_people WHERE id = (SELECT forPersonId FROM answers WHERE answers.id = transactions.id)) THEN 1 ELSE for_person_guessed END,
				note_worth_writing = (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id),
				note_state = CASE WHEN note_state != 'unasked' THEN note_state
					WHEN (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id) = 1 THEN 'queued'
					WHEN (SELECT noteWorthWriting FROM answers WHERE answers.id = transactions.id) = 0 THEN 'no_call'
					ELSE 'unanswered' END,
				-- A call that came back is a success, so the run of failures ends on a row with no category (decision 182).
				jev_attempts = CASE WHEN category_id IS NULL AND category_source IS NULL THEN 0 ELSE jev_attempts END,
				details_asked = 1, updated_at = datetime('now')
			WHERE details_asked = 0 AND id IN (SELECT id FROM answers) AND NOT ${gaveUpSql("transactions")}${still} AND ${seenIntact}`,
		options.turnId,
	);

	return db
		.prepare(guarded.sql)
		.bind(
			JSON.stringify(details),
			...(options.stillOn === undefined ? [] : [options.stillOn]),
			...guarded.binds,
		);
}

/** The columns a note is checked against, read the way the list reads a row's name (#426, #412). */
const NOTE_NAME_COLUMNS = `t.raw_name AS rawName, t.merchant_name AS merchantName,
	${merchantColumnSql("t", "display_name")} AS displayName, ${ownNameSql("t")} AS ownName, ${NAME_SUGGESTION_COLUMNS}`;

export type NoteNameRow = {
	id: number;
	rawName: string;
	merchantName: string | null;
	displayName: string | null;
	ownName: string | null;
	suggestedNames: string | null;
	suggestionStatus: string | null;
	merchantKey: string;
};

/**
 * The bounded set of note guesses for this run: the rows whose note is queued or failed (`note_state`, see
 * src/db/note-state.ts). Only a transaction Jev said a what-it-was line could help with (decision 103) is queued, so a
 * no, an unanswered one and a note a person emptied are never sent. Each row carries the names a guess is checked
 * against: the bank text, Plaid's merchant name, the names the row can show, and its own name (`ownName`, #426).
 * Only the bank text is sent. A failed row (`note_failed_at`) stays in, but after the rows that never failed.
 */
export async function transactionsNeedingNoteGuess(
	db: D1Database,
	limit: number,
): Promise<NoteNameRow[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, ${NOTE_NAME_COLUMNS}
			 FROM transactions t
			 WHERE t.note_state IN (${QUEUED_NOTE_SQL})
			 -- Never-failed first, then longest-ago failures, so a failing one can't block the rest.
			 ORDER BY t.note_state = 'failed', t.note_failed_at, t.date DESC, t.id DESC LIMIT ?`,
		)
		.bind(limit)
		.all<NoteNameRow>();

	return results;
}

/**
 * The same name columns as `transactionsNeedingNoteGuess`, for these charges as they stand now. A person may name
 * a charge or its merchant while a note's call is out, so a note is checked against these, read just before it is
 * saved (#412). One query for any number of ids.
 */
export async function noteNameRows(
	db: D1Database,
	ids: number[],
): Promise<NoteNameRow[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, ${NOTE_NAME_COLUMNS}
			 FROM transactions t
			 WHERE t.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<NoteNameRow>();

	return results;
}

/**
 * Stores successful note guesses, and moves each queued or failed note by the answer: a guess is `guessed`, an
 * empty answer is `tried_empty`, and a failed call is stamped in `note_failed_at` and stays `failed`, so it is asked
 * again after the queued notes (`transactionsNeedingNoteGuess`). A note in any other state is left alone. One JSON parameter for each stays below
 * D1's bind limit, and the whole save is one statement.
 */
export async function saveNoteAttempts(
	db: D1Database,
	attempted: number[],
	notes: { id: number; note: string }[],
	failed: number[],
): Promise<void> {
	if (attempted.length === 0 && failed.length === 0) return;
	await db
		.prepare(
			`WITH attempted AS (SELECT value AS id FROM json_each(?)),
				failed AS (SELECT value AS id FROM json_each(?)),
				guesses AS (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.note') AS note FROM json_each(?))
			UPDATE transactions AS t SET
				note = CASE WHEN t.note_state IN (${QUEUED_NOTE_SQL}) AND ${EMPTY_NOTE} AND EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN (SELECT note FROM guesses WHERE guesses.id = t.id) ELSE note END,
				note_state = CASE WHEN t.note_state NOT IN (${QUEUED_NOTE_SQL}) THEN t.note_state
					-- A person typed a note while the call was out: the note is theirs, and the guess is dropped.
					WHEN NOT ${EMPTY_NOTE} THEN 'written'
					WHEN EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN 'guessed'
					WHEN t.id IN (SELECT id FROM attempted) THEN 'tried_empty'
					WHEN t.id IN (SELECT id FROM failed) THEN 'failed'
					ELSE t.note_state END,
				note_guessed = CASE WHEN t.note_state IN (${QUEUED_NOTE_SQL}) AND ${EMPTY_NOTE} AND EXISTS (SELECT 1 FROM guesses WHERE guesses.id = t.id) THEN 1 ELSE note_guessed END,
				note_tried_at = CASE WHEN t.id IN (SELECT id FROM attempted) THEN datetime('now') ELSE note_tried_at END,
				note_failed_at = CASE WHEN t.id IN (SELECT id FROM failed) THEN datetime('now') ELSE note_failed_at END,
				updated_at = CASE WHEN t.id IN (SELECT id FROM attempted) THEN datetime('now') ELSE updated_at END
			WHERE t.id IN (SELECT id FROM attempted) OR t.id IN (SELECT id FROM failed)`,
		)
		.bind(
			JSON.stringify(attempted),
			JSON.stringify(failed),
			JSON.stringify(notes),
		)
		.run();
}

/**
 * The statements that save one Jev answer: its update, then its What AI did row when one applies (spec §8.6),
 * the row right after the update, since it re-checks the source the update sets. `turnId` (decision 139) guards both.
 */
function answerStatements(
	db: D1Database,
	update: D1PreparedStatement,
	id: number,
	log: { day: string; category: boolean; income: boolean } | undefined,
	turnId: string | undefined,
): JevAnswerStatements {
	if (!log || (!log.category && !log.income)) return { update };

	return {
		update,
		log: jevAnswerLogStatement(
			db,
			{ day: log.day, id, category: log.category, income: log.income },
			turnId,
		),
	};
}

/** The statements of one Jev answer's save: its update, and its What AI did row when one applies. */
export type JevAnswerStatements = {
	update: D1PreparedStatement;
	log?: D1PreparedStatement;
};

/** How a Jev answer is saved: the switches it was asked under, and the sorting turn that guards the save. */
export type JevAnswerSave = {
	categoryOnly?: boolean;
	/**
	 * A re-sort's re-ask (decision 160): writes only the category answer, the eight columns Undo keeps (resort-run.ts), for
	 * a row that the re-ask cleared. Never its flags, exclusion, income or details, whatever the answer said.
	 */
	reask?: {
		runId: string;
		/** The row's identity as the run holds it: the save writes only to that transaction (#831). */
		plaidTransactionId: string | null;
		amountCents: number;
	};
	/**
	 * A re-ask's follower (decision 158): written only when its leader's category was filed by this same batch (the
	 * leader's own save ran first). A leader that was edited, decided or reused meanwhile is not filed, so nothing here.
	 * This reads the leader's state in the same batch, which is safe because the leader was waiting when the group read
	 * and the batch is turn-guarded: no other group can file it in between.
	 */
	leaderFiled?: { id: number; categoryId: number };
	categoryAsked?: boolean;
	switches?: { income: boolean; categories?: boolean; sortOnArrival?: boolean };
	/** What this answer applies, for its What AI did row (spec §8.6); `day` is the household's day when the answer is saved. */
	log?: { day: string; category: boolean; income: boolean };
	/** The sorting group's turn (decision 139): the save writes only while this turn is held. */
	turn?: string;
	/** The fields Jev was asked from (decision 143): the save writes only while they still read as they did. */
	seen?: JevSeen;
};

/**
 * Stores what code decided from Jev's answer. It only writes to a transaction that is still
 * uncategorized with no source, so a person's choice made in the meantime always wins. A credit whose stored category
 * confidence is set, since Jev answered its category unsure with income off, is still written for its income answer
 * while income is on (decision 79). Such a credit has only its income fields written; its stored category answer
 * (category, suggestion, mixed reading, transfer answer and exclusion) is kept as it was.
 * A transfer or reimbursement flag also excludes the transaction (spec §6), which a person can undo
 * with the edit panel's exclude toggle (#27); it never overrides a person's exclusion or income choice, and it never
 * clears or takes over an income flag Plaid set at sync (decision 67; the flag keeps `income_source` null). It writes
 * only while every switch the answer was asked under is still on, so a late answer is thrown away and the transaction
 * waits for the next run. Returns the statements that do it (the update, then its log row): a caller runs them in
 * one batch, so a sorting group can save all of its answers together (decision 139). A save from sorting (given `seen` or
 * a turn) also writes only while every category the answer names is still active (decision 143): one archived or removed
 * since Jev was asked is left waiting, so the batch never breaks on a missing category.
 */
export function saveJevResultStatements(
	db: D1Database,
	id: number,
	d: Decision,
	options: JevAnswerSave = {},
): JevAnswerStatements {
	const stillOn = stillOnKeys({
		categories: options.switches?.categories,
		income: options.switches?.income,
		sortOnArrival: options.switches?.sortOnArrival,
	});

	// The answer is applied only while the transaction still reads as Jev was asked (decision 143). A caller without
	// `seen` (a plan cached before that, or a test) skips the guard.
	const seenGuard = options.seen ? seenSaveGuard(options.seen) : undefined;
	const seenSql = seenGuard ? ` AND ${seenGuard.sql}` : "";
	// What the answer writes to its categories: none when the category question wasn't asked.
	const categoryWritten = options.categoryAsked === false ? null : d.categoryId;

	const suggestionWritten =
		options.categoryAsked === false ? null : d.suggestedCategoryId;

	const alsoWritten = d.alsoCategoryId ?? null;
	// A save from sorting also writes only while every category the answer names is still there and active (decision 143):
	// a category archived or removed since Jev was asked leaves the transaction waiting. A null names none, so it never
	// blocks. Each name's two binds are its id, once for the null test and once for the lookup.
	const fromSorting = options.seen !== undefined || options.turn !== undefined;

	const activeNamed =
		"(? IS NULL OR EXISTS (SELECT 1 FROM categories WHERE id = ? AND archived = 0))";

	const activeSql = fromSorting
		? ` AND ${activeNamed} AND ${activeNamed} AND ${activeNamed}`
		: "";

	const activeBinds = fromSorting
		? [
				categoryWritten,
				categoryWritten,
				suggestionWritten,
				suggestionWritten,
				alsoWritten,
				alsoWritten,
			]
		: [];

	if (options.reask) {
		// The re-ask writes only the category answer. It has no classification check: the row was cleared on purpose, and
		// its Maybe mark (confidence NULL) is what the guard reads (decision 160). It writes only while its run is still the
		// household's current run and running (#828): a run closed or finalized meanwhile writes nothing here.
		const guarded = withTurnGuard(
			`UPDATE transactions SET
					category_id = ?, category_source = ?, category_confidence = ?, jev_category_id = ?, jev_none_fit = ?,
					jev_mixed = ?, jev_also_category_id = ?, jev_attempts = 0, updated_at = datetime('now')
				 WHERE id = ? AND flag_income = 0 AND is_split = 0 AND ${INCLUDED_ROW}
					AND category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL
					AND ${STILL_ON_SQL}${seenSql}${activeSql}
					AND EXISTS (SELECT 1 FROM household_settings WHERE key = 'resort_run'
						AND json_extract(value, '$.id') = ? AND json_extract(value, '$.status') = 'running')
					AND NOT ${gaveUpSql("transactions")} AND plaid_transaction_id IS ? AND amount_cents = ?${options.leaderFiled ? " AND EXISTS (SELECT 1 FROM transactions g WHERE g.id = ? AND g.category_id = ? AND g.category_source = 'jev')" : ""}`,
			options.turn,
		);

		const category = db
			.prepare(guarded.sql)
			.bind(
				categoryWritten,
				options.categoryAsked === false || d.categoryId === null ? null : "jev",
				options.categoryAsked === false ? null : d.confidence,
				suggestionWritten,
				options.categoryAsked === false || !d.noneFit ? 0 : 1,
				d.mixedProbability ?? null,
				alsoWritten,
				id,
				stillOn,
				...(seenGuard?.binds ?? []),
				...activeBinds,
				options.reask?.runId ?? "",
				options.reask?.plaidTransactionId ?? null,
				options.reask?.amountCents ?? 0,
				...(options.leaderFiled
					? [options.leaderFiled.id, options.leaderFiled.categoryId]
					: []),
				...guarded.binds,
			);

		return answerStatements(
			db,
			category,
			id,
			options.log && { ...options.log, income: false },
			options.turn,
		);
	}

	if (options.categoryOnly) {
		// A person already decided what this credit means. Jev may help with its category only.
		// It never writes income, so its log row carries no income.
		const guarded = withTurnGuard(
			`UPDATE transactions SET
					category_id = ?, category_source = ?, category_confidence = ?, jev_category_id = ?, jev_none_fit = ?,
					jev_mixed = ?, jev_also_category_id = ?, jev_attempts = 0, updated_at = datetime('now')
				 WHERE id = ? AND flag_income = 0
					AND ((amount_cents < 0 AND credit_reviewed = 1 AND (income_source = 'user' OR credit_reviewed_by = 'user'))
						OR (excluded = 1 AND ${PAYS_A_BILL_OR_PLAN}))
					AND category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL
					AND ${INCLUDED_ROW} AND is_split = 0 AND NOT ${gaveUpSql("transactions")} AND ${STILL_ON_SQL}${seenSql}${activeSql}`,
			options.turn,
		);

		const category = db
			.prepare(guarded.sql)
			.bind(
				categoryWritten,
				options.categoryAsked === false || d.categoryId === null ? null : "jev",
				options.categoryAsked === false ? null : d.confidence,
				suggestionWritten,
				options.categoryAsked === false || !d.noneFit ? 0 : 1,
				d.mixedProbability ?? null,
				alsoWritten,
				id,
				stillOn,
				...(seenGuard?.binds ?? []),
				...activeBinds,
				...guarded.binds,
			);

		return answerStatements(
			db,
			category,
			id,
			options.log && { ...options.log, income: false },
			options.turn,
		);
	}

	// A transfer or reimbursement flag excludes the transaction, unless a person decided otherwise. A payment
	// that pays a bill counts all the same (it is read as counted, spec §8.5), so it needs no exception here.
	// One that is excluded and pays a bill only gets a category (`categoryOnly` above), never these flags.
	const excludes = d.flags.transfer || d.flags.reimbursement ? 1 : 0;
	const income = options.switches?.income === false ? false : d.flags.income;
	const incomeOn = options.switches?.income !== false;

	const incomeConfidence = incomeOn
		? (d.flagConfidence?.income ?? (income ? 1 : null))
		: null;

	// The Maybe range's edges (src/ai/maybe.ts), so this save and the review queue read the same bounds.
	const { above, below } = unsureBounds();

	const guarded = withTurnGuard(
		`UPDATE transactions SET
				-- A credit asked only for its income (its category confidence is set, decision 79) keeps its stored category answer.
				category_id = CASE WHEN category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL THEN ? ELSE category_id END,
				category_source = CASE WHEN category_id IS NULL AND category_source IS NULL AND category_confidence IS NULL THEN ? ELSE category_source END,
			category_confidence = COALESCE(category_confidence, ?),
			income_confidence = CASE WHEN ${plaidSetIncomeSql("transactions")} OR income_source IN ('user', 'jev') OR credit_reviewed_by = 'user' THEN NULL WHEN ? = 1 AND amount_cents <= 0 AND ? < ? THEN ? ELSE NULL END,
			transfer_confidence = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN transfer_confidence WHEN ? = 1 AND ? < ? THEN ? ELSE NULL END,
			-- A credit counts only after a confident category (non-income classification) or an income decision.
			credit_reviewed = CASE WHEN amount_cents < 0 AND COALESCE(credit_reviewed, 0) = 0 AND credit_reviewed_by IS NULL AND ((category_confidence IS NULL AND ? = 1 AND ? >= ? AND (? IS NULL OR ? <= ?)) OR ? = 1) THEN 1 ELSE credit_reviewed END,
				jev_category_id = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_category_id END,
				jev_none_fit = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_none_fit END,
				jev_mixed = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_mixed END,
				jev_also_category_id = CASE WHEN category_confidence IS NULL THEN ? ELSE jev_also_category_id END,
				flag_transfer = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN flag_transfer ELSE MAX(flag_transfer, ?) END, flag_reimbursement = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN flag_reimbursement ELSE MAX(flag_reimbursement, ?) END,
				-- Income is money coming in: Jev's income answer never marks money out (a positive amount).
				flag_income = CASE WHEN income_source = 'user' OR credit_reviewed_by = 'user' OR (income_source IS NULL AND flag_income = 1) THEN flag_income WHEN amount_cents > 0 THEN 0 ELSE ? END,
				income_source = CASE WHEN credit_reviewed_by = 'user' AND income_source IS NULL THEN 'user' WHEN ${plaidSetIncomeSql("transactions")} THEN NULL WHEN income_source = 'user' OR (income_source IS NULL AND flag_income = 1) THEN COALESCE(income_source, 'user') WHEN ? = 1 AND amount_cents <= 0 THEN 'jev' ELSE NULL END,
				excluded = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL THEN excluded ELSE MAX(excluded, ?) END,
				excluded_source = CASE WHEN excluded_source = 'user' OR category_confidence IS NOT NULL OR ? = 0 THEN excluded_source ELSE 'jev' END,
				jev_attempts = CASE WHEN category_id IS NULL AND category_source IS NULL THEN 0 ELSE jev_attempts END,
				updated_at = datetime('now')
			WHERE id = ? AND NOT ${gaveUpSql("transactions")} AND (category_confidence IS NULL OR (? = 1 AND amount_cents < 0 AND income_confidence IS NULL))
				AND excluded = 0 AND is_split = 0
				AND COALESCE(income_source, '') != 'user' AND COALESCE(credit_reviewed_by, '') != 'user'
				AND (
					(category_id IS NULL AND category_source IS NULL)
					OR (amount_cents < 0 AND COALESCE(credit_reviewed, 0) = 0
						AND credit_reviewed_by IS NULL AND COALESCE(income_source, '') != 'user')
				)
				AND ${STILL_ON_SQL}${seenSql}${activeSql}`,
		options.turn,
	);

	const update = db.prepare(guarded.sql).bind(
		categoryWritten,
		options.categoryAsked === false || d.categoryId === null ? null : "jev",
		options.categoryAsked === false ? null : d.confidence,
		incomeOn ? 1 : 0,
		confidenceBasisPoints(incomeConfidence ?? 0),
		below,
		incomeConfidence ?? 0,
		options.switches?.categories === false ? 0 : 1,
		confidenceBasisPoints(
			d.flagConfidence?.transfer ?? (d.flags.transfer ? 1 : 0),
		),
		below,
		d.flagConfidence?.transfer ?? (d.flags.transfer ? 1 : 0),
		d.categoryId !== null ? 1 : 0,
		confidenceBasisPoints(d.confidence),
		below,
		incomeConfidence,
		confidenceBasisPoints(incomeConfidence ?? 0),
		above,
		income ? 1 : 0,
		suggestionWritten,
		options.categoryAsked === false || !d.noneFit ? 0 : 1,
		d.mixedProbability ?? null,
		alsoWritten,
		d.flags.transfer ? 1 : 0,
		d.flags.reimbursement ? 1 : 0,
		income ? 1 : 0,
		income ? 1 : 0,

		excludes,
		excludes,
		id,
		incomeOn ? 1 : 0,
		stillOn,
		...(seenGuard?.binds ?? []),
		...activeBinds,
		...guarded.binds,
	);

	return answerStatements(db, update, id, options.log, options.turn);
}

/**
 * Saves one Jev answer on its own (one batch when it has a log row), and says whether the answer was written. Callers
 * that save a group of answers at once use `saveJevResultStatements` instead. Production sorting saves through the
 * group's turn-guarded batch (sort-groups.ts writeGroup); this one is for tests.
 */
export async function saveJevResult(
	db: D1Database,
	id: number,
	d: Decision,
	options: JevAnswerSave = {},
): Promise<boolean> {
	const { update, log } = saveJevResultStatements(db, id, d, options);

	if (!log) return (await update.run()).meta.changes > 0;
	const [saved] = await db.batch([update, log]);

	return (saved?.meta.changes ?? 0) > 0;
}

/**
 * How many of these transactions pay a bill or a planned expense, each row once, and how many pay each kind, on their
 * own link or their split parent's (`paysBillSql`, `paysPlanSql`). The exclude toast's sentence reads it.
 */
export async function payingCounts(
	db: D1Database,
	ids: number[],
): Promise<{ paying: number; bills: number; plans: number }> {
	if (ids.length === 0) return { paying: 0, bills: 0, plans: 0 };

	// One bind for the whole list (D1 takes 100 binds at most), so Select all can count past 100 (#321).
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS paying, COALESCE(SUM(${paysBillSql("t")}), 0) AS bills, COALESCE(SUM(${paysPlanSql("t")}), 0) AS plans
			 FROM transactions t WHERE t.id IN (SELECT value FROM json_each(?)) AND ${paysBillOrPlanSql("t")}`,
		)
		.bind(JSON.stringify(ids))
		.first<{ paying: number; bills: number; plans: number }>();

	return row ?? { paying: 0, bills: 0, plans: 0 };
}

/**
 * This month's excluded transactions by why (How Tally works, spec §9): a person's choice when a
 * person excluded it (even if it's also flagged) or it has no flag; otherwise its flag, transfer
 * first. One Plaid excluded as a transfer or card payment counts as a transfer. A payment linked to a
 * bill counts, so it isn't listed here (spec §8.5). It counts the rows Show Excluded lists for the
 * month (split parents aside, in the month the list puts them), so the two always agree.
 */
export async function excludedBreakdown(
	db: D1Database,
	month: string,
): Promise<ExcludedBreakdown> {
	const row = await db
		.prepare(
			`SELECT COALESCE(SUM(NOT person AND moved), 0) AS transfer,
				COALESCE(SUM(NOT person AND NOT moved AND reimbursement), 0) AS reimbursement,
				COALESCE(SUM(person OR (NOT moved AND NOT reimbursement)), 0) AS byPerson
			FROM (SELECT COALESCE(t.excluded_source = 'user', 0) AS person,
					${markedTransferSql("t")} AS moved,
					t.flag_reimbursement = 1 AS reimbursement
				FROM transactions t
				${COUNTED_JOINS}
				WHERE ${COUNTED_MONTH} = ? AND ${SHOW_SQL.excluded})`,
		)
		.bind(month)
		.first<ExcludedBreakdown>();

	return row ?? { transfer: 0, reimbursement: 0, byPerson: 0 };
}

// Who categorized a transaction, read from where its category comes from: a linked refund's purchase.
const countedBy = (column: string) =>
	`CASE WHEN ${FOLLOWS_PURCHASE} THEN rp.${column} ELSE t.${column} END`;

const COUNTED_BY = {
	source: countedBy("category_source"),
	confidence: countedBy("category_confidence"),
	jev: countedBy("jev_category_id"),
};

/** How many transactions the bank dated in a month, wherever they count (a refund or late payment can count earlier). */
export async function bankDatedCount(
	db: D1Database,
	month: string,
): Promise<number> {
	const row = await drizzle(db)
		.select({ n: sql<number>`COUNT(*)` })
		.from(transactions)
		.where(sql`substr(${transactions.date}, 1, 7) = ${month}`)
		.get();

	return row?.n ?? 0;
}

/**
 * This month's numbers for the How Tally works page (spec §9): counted transactions, how many
 * need a category (the same set Home counts), and who categorized the rest. A linked refund goes
 * with its purchase: categorized the same way, or waiting with it (linkedWaiting).
 */
export async function monthCounts(
	db: D1Database,
	month: string,
): Promise<{
	counted: number;
	needsCategory: number;
	user: number;
	merchantRule: number;
	bill: number;
	jev: number;
	unsure: number;
	noneFit: number;
	notYetAsked: number;
	/** Income with no category: it needs none, so it isn't waiting. */
	income: number;
	/** Negative credits that still need a person to review them. */
	heldForReview: number;
	/** Linked refunds waiting with a purchase that has no category; the purchase is the one to categorize. */
	linkedWaiting: number;
}> {
	const row = await db
		.prepare(
			`SELECT COALESCE(SUM(t.amount_cents >= 0 OR t.credit_reviewed = 1 OR t.flag_income = 1 OR ${FOLLOWS_PURCHASE}), 0) AS counted,
				COALESCE(SUM(CASE WHEN ${NEEDS_CATEGORY} THEN 1 ELSE 0 END), 0) AS needsCategory,
				COALESCE(SUM((t.amount_cents >= 0 OR t.credit_reviewed = 1 OR t.flag_income = 1 OR ${FOLLOWS_PURCHASE}) AND ${COUNTED_BY.source} = 'user'), 0) AS user,
				COALESCE(SUM((t.amount_cents >= 0 OR t.credit_reviewed = 1 OR t.flag_income = 1 OR ${FOLLOWS_PURCHASE}) AND ${COUNTED_BY.source} = 'merchant_rule'), 0) AS merchantRule,
				COALESCE(SUM((t.amount_cents >= 0 OR t.credit_reviewed = 1 OR t.flag_income = 1 OR ${FOLLOWS_PURCHASE}) AND ${COUNTED_BY.source} = 'bill'), 0) AS bill,
				COALESCE(SUM((t.amount_cents >= 0 OR t.credit_reviewed = 1 OR t.flag_income = 1 OR ${FOLLOWS_PURCHASE}) AND ${COUNTED_BY.source} = 'jev'), 0) AS jev,
				COALESCE(SUM(${NEEDS_CATEGORY} AND ${COUNTED_BY.source} IS NULL AND ${COUNTED_BY.confidence} IS NOT NULL AND ${COUNTED_BY.jev} IS NOT NULL), 0) AS unsure,
				COALESCE(SUM(${NEEDS_CATEGORY} AND ${COUNTED_BY.source} IS NULL AND ${COUNTED_BY.confidence} IS NOT NULL AND ${COUNTED_BY.jev} IS NULL), 0) AS noneFit,
				COALESCE(SUM(${NEEDS_CATEGORY} AND ${COUNTED_BY.source} IS NULL AND ${COUNTED_BY.confidence} IS NULL), 0) AS notYetAsked,
				COALESCE(SUM(t.category_id IS NULL AND t.flag_income = 1), 0) AS income,
				COALESCE(SUM(${HELD_FOR_REVIEW_SQL}), 0) AS heldForReview,
				COALESCE(SUM(${FOLLOWS_PURCHASE} AND ${COUNTED_CATEGORY} IS NULL AND t.flag_income = 0), 0) AS linkedWaiting
			FROM transactions t
			${COUNTED_JOINS}
			WHERE ${COUNTED_MONTH} = ? AND ${INCLUDED} AND t.is_split = 0`,
		)
		.bind(month)
		.first<{
			counted: number;
			needsCategory: number;
			user: number;
			merchantRule: number;
			bill: number;
			jev: number;
			unsure: number;
			noneFit: number;
			notYetAsked: number;
			income: number;
			heldForReview: number;
			linkedWaiting: number;
		}>();

	return (
		row ?? {
			counted: 0,
			needsCategory: 0,
			user: 0,
			merchantRule: 0,
			bill: 0,
			jev: 0,
			unsure: 0,
			noneFit: 0,
			notYetAsked: 0,
			income: 0,
			heldForReview: 0,
			linkedWaiting: 0,
		}
	);
}
