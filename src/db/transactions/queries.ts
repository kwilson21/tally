import { and, asc, count, desc, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { STILL_UNPAID_BILLS_SQL } from "../../bills/unpaid";
import type { ExcludedBreakdown } from "../../how-it-works/examples";
import { centsToAmount } from "../../money";
import {
	type AmountSearch,
	type Filters,
	likePattern,
	type SearchMatch,
	type Show,
	searchAmount,
} from "../../transactions/filters";
import { shownName } from "../../transactions/name-suggestions";
import type { SplitValue } from "../../views/transactions/split-form";
import { readAiSwitches } from "../ai-switches";
import {
	COUNTED_JOINS,
	COUNTED_SPENDING,
	countedCategorySql,
	countedMonthSql,
	FOLLOWS_PURCHASE,
	INCLUDED,
	markedTransferSql,
	paysBillOrPlanSql,
	paysBillSql,
	paysPlanSql,
} from "../counted-month";
import { maybeIncomeConfidenceSql } from "../income";
import {
	merchantColumnSql,
	merchantKeySql,
	merchantNamesJsonSql,
} from "../merchant-key";
import { neverSuggestedSql } from "../never-suggest";
import { ownNameSql } from "../own-name";
import {
	categories as categoryTable,
	merchants,
	transactions,
} from "../schema";
import { categoryMaybeSql } from "../suggestions-queue";
import { NEEDS_CATEGORY, OLDER_NEEDS_CATEGORY_SQL } from "../transactions";

const COUNTED_MONTH = countedMonthSql();
const COUNTED_CATEGORY = countedCategorySql();

// A split part is its own row, stored as posted; it is as pending as its parent (the purchase), read
// from the parent so there's nothing to keep in sync. Needs the parent joined as `p`.
export const PENDING_SQL =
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

export type NameSuggestionColumns = {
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

/**
 * A credit a person still has to review (decision 70): money in, not reviewed, not income, not a split parent, and in the
 * budget (INCLUDED). Monthly counts and the night's needs-you count both read it. Needs `t` only, so it is self-contained.
 * It needs no "not a refund that follows its purchase" check: a follows-purchase refund is always reviewed, so it can't be here.
 * An included credit flagged as a transfer is held too: the person included it on purpose (#870 and the design issue).
 */
export const HELD_FOR_REVIEW_SQL = `t.amount_cents < 0 AND COALESCE(t.credit_reviewed, 0) = 0 AND t.flag_income = 0 AND t.is_split = 0 AND ${INCLUDED}`;

const bankRowSql = (sqlText: string) =>
	sqlText.replaceAll(" AND t.is_split = 0", "");

/**
 * What each Show choice holds (spec §8.4, decision 74), once COUNTED_JOINS and the split parent `p`
 * are joined.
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

	// Stays raw: dynamic filterMatch joins, MAYBE_CATEGORY_COLUMNS, COUNTED_MONTH, and optional json_each over ids.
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

	// Stays raw: shares filterMatch's SQL joins and conditions.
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

	// Stays raw: json_each avoids D1's 100-bind cap on arbitrarily large selections.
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
		const row = await drizzle(db)
			.select({ n: count() })
			.from(transactions)
			.where(
				month === "all"
					? isNull(transactions.parentId)
					: and(
							sql`substr(${transactions.date}, 1, 7) = ${month}`,
							isNull(transactions.parentId),
						),
			)
			.get();

		return row?.n ?? 0;
	}

	const inMonth = month === "all" ? "" : `${COUNTED_MONTH} = ? AND `;

	// Stays raw: shares COUNTED_JOINS, COUNTED_MONTH and NEEDS_CATEGORY SQL fragments.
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

	// Stays raw: shares OLDER_NEEDS_CATEGORY_SQL (COUNTED_JOINS + NEEDS_CATEGORY).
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
	// Stays raw: shares COUNTED_JOINS and COUNTED_MONTH.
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
 * so this is one cheap batch over everything; run it only when the list on screen is empty.
 */
export async function firstVisitState(
	db: D1Database,
): Promise<FirstVisit | null> {
	// Stays raw: single scalar dual-EXISTS check returning 'no-bank' | 'importing' | NULL in one statement.
	const row = await db
		.prepare(
			"SELECT CASE WHEN EXISTS (SELECT 1 FROM transactions) THEN NULL WHEN EXISTS (SELECT 1 FROM plaid_items WHERE disconnected_at IS NULL) THEN 'importing' ELSE 'no-bank' END AS state",
		)
		.first<{ state: FirstVisit | null }>();

	return row?.state ?? null;
}

/**
 * Whether the Transactions list shows the "Add the people in your household" band:
 * true when at least one transaction has a guessed `for_person` and only one person is in the household.
 */
export async function peoplePromptNeeded(db: D1Database): Promise<boolean> {
	// Stays raw: single scalar EXISTS + COUNT query so renderList stays within a single statement.
	const row = await db
		.prepare(
			"SELECT (EXISTS (SELECT 1 FROM transactions WHERE for_person_guessed = 1) AND (SELECT COUNT(*) FROM household_people) = 1) AS needed",
		)
		.first<{ needed: number }>();

	return row?.needed === 1;
}

/** A category by id, archived or not: its name, or undefined. */
export async function categoryNamed(
	db: D1Database,
	id: number,
): Promise<string | undefined> {
	return (
		await drizzle(db)
			.select({ name: categoryTable.name })
			.from(categoryTable)
			.where(eq(categoryTable.id, id))
			.get()
	)?.name;
}

/** A category on the list (not archived) by id, or null: the only one a form may name. */
export async function listedCategory(
	db: D1Database,
	id: number,
): Promise<{ id: number; name: string } | null> {
	return (
		(await drizzle(db)
			.select({ id: categoryTable.id, name: categoryTable.name })
			.from(categoryTable)
			.where(and(eq(categoryTable.id, id), eq(categoryTable.archived, 0)))
			.get()) ?? null
	);
}

/** A merchant's chosen display name, or null when unnamed / missing. */
export async function merchantDisplayName(
	db: D1Database,
	merchantKey: string,
): Promise<string | null> {
	const row = await drizzle(db)
		.select({ displayName: merchants.displayName })
		.from(merchants)
		.where(eq(merchants.rawName, merchantKey))
		.get();

	return row?.displayName ?? null;
}

/**
 * Change the parts: each saved part of the entry whose category is archived, by part id. That category
 * is the part's own to keep (src/transactions/split.ts), so it is read from the saved part, never from
 * the form.
 */
export async function archivedPartCategories(db: D1Database, parentId: number) {
	const rows = await drizzle(db)
		.select({
			partId: transactions.id,
			id: categoryTable.id,
			name: categoryTable.name,
		})
		.from(transactions)
		.innerJoin(categoryTable, eq(categoryTable.id, transactions.categoryId))
		.where(
			and(eq(transactions.parentId, parentId), eq(categoryTable.archived, 1)),
		)
		.all();

	return new Map(
		rows.map((row) => [row.partId, { id: row.id, name: row.name }]),
	);
}

/**
 * Change the parts: the entry's saved parts, each with its id and, when its category is archived, the
 * category it keeps. The sheet's values for a correction.
 */
export async function savedPartValues(
	db: D1Database,
	parentId: number,
): Promise<SplitValue[]> {
	const saved = await drizzle(db)
		.select({
			id: transactions.id,
			categoryId: transactions.categoryId,
			amountCents: transactions.amountCents,
		})
		.from(transactions)
		.where(eq(transactions.parentId, parentId))
		.orderBy(asc(transactions.id))
		.all();

	const archived = await archivedPartCategories(db, parentId);

	return saved.map((part) => ({
		category: part.categoryId === null ? "" : String(part.categoryId),
		amount: centsToAmount(part.amountCents),
		partId: part.id,
		kept: archived.get(part.id),
	}));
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

	// Stays raw: one json_each bind for the whole list (D1 takes 100 binds at most), plus paysBillSql/paysPlanSql.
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
 * first.
 */
export async function excludedBreakdown(
	db: D1Database,
	month: string,
): Promise<ExcludedBreakdown> {
	// Stays raw: uses COUNTED_JOINS, COUNTED_MONTH, SHOW_SQL.excluded, and markedTransferSql.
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
 * need a category (the same set Home counts), and who categorized the rest.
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
	// Stays raw: uses COUNTED_JOINS, COUNTED_MONTH, NEEDS_CATEGORY, HELD_FOR_REVIEW_SQL, FOLLOWS_PURCHASE, COUNTED_BY.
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
