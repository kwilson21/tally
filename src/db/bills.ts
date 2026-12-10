import { and, asc, desc, eq, gt, gte, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { liftNotThisOneSql } from "../bills/split-dismissals";
import { linkPaymentSql, occurrenceUnpaidSql } from "../bills/unpaid";
import { householdMonth, householdToday } from "../dates";
import { PaysAPlannedExpense } from "../rules/bills";
import { occurrenceAmountSql } from "./bill-amounts";
import { paysBillGroupSql, paysPlanGroupSql } from "./counted-month";
import {
	isMerchantTextOfSql,
	merchantColumnOfSql,
	merchantKeySql,
	merchantNotABillSql,
} from "./merchant-key";
import { databaseRefusal, isTriggerRaised } from "./refused";
import {
	billPayments,
	bills as billsTable,
	categories as categoriesTable,
	merchants as merchantsTable,
	transactions as transactionsTable,
} from "./schema";

export type DbBill = {
	id: number;
	name: string;
	amount_cents: number;
	due_day: number;
	frequency: "monthly" | "yearly" | "weekly" | "biweekly" | "quarterly";
	anchor_month: number | null;
	anchor_date: string | null;
	category_id: number | null;
	merchant_raw_name: string;
	merchant_raw_text: number;
	active: number;
	added_on: string | null;
	icon: string | null;
	color: string | null;
	payment_period?: string | null;
	payment_date?: string | null;
	payment_amount_cents?: number | null;
};

export type BillFields = {
	name: string;
	amountCents: number;
	dueDay: number;
	frequency: "monthly" | "yearly" | "weekly" | "biweekly" | "quarterly";
	anchorMonth: number | null;
	anchorDate?: string | null;
	categoryId: number;
	merchantRawName: string;
	/**
	 * The bank text as the person typed it, before it became a key; a bill from before Phase 3.5 keeps its
	 * merchant_raw_text flag only when this is its stored text. Defaults to merchantRawName.
	 */
	typedMerchantText?: string;
};

export type BillFindingChargeRow = {
	rawName: string;
	bankText: string;
	displayName: string | null;
	date: string;
	amountCents: number;
	categoryId: number | null;
	defaultCategoryId?: number | null;
};

export type MatchCandidateRow = {
	id: number;
	date: string;
	amountCents: number;
};

export type MatchBillKey = {
	merchant_raw_name: string;
	merchant_raw_text: number;
};

export type PriceOfferCandidateRow = {
	id: number;
	date: string;
	amountCents: number;
	rawName: string;
	displayName: string | null;
};

const merchantKeyExpr = sql`COALESCE(NULLIF(transactions.merchant_name, ''), transactions.raw_name)`;

const ownNameExpr = sql<
	string | null
>`COALESCE(transactions.own_name, (SELECT o.own_name FROM transactions o WHERE o.id = transactions.parent_id))`;

const merchantDisplayNameExpr = sql<
	string | null
>`(SELECT m.display_name FROM merchants m WHERE m.raw_name = ${merchantKeyExpr})`;

const displayNameExpr = sql<
	string | null
>`COALESCE(${ownNameExpr}, ${merchantDisplayNameExpr})`;

const merchantMatchesBill = (bill: MatchBillKey) =>
	bill.merchant_raw_text === 0
		? eq(merchantKeyExpr, bill.merchant_raw_name)
		: bill.merchant_raw_text === 1
			? eq(transactionsTable.rawName, bill.merchant_raw_name)
			: sql`0`;

const paysBillGroupCondition = () =>
	sql`EXISTS (SELECT 1 FROM bill_payments group_bill WHERE group_bill.status = 'linked' AND group_bill.transaction_id IN (SELECT g.id FROM transactions g WHERE g.id IN (transactions.id, transactions.parent_id) OR g.parent_id = transactions.id))`;

const paysPlanCondition = () =>
	sql`EXISTS (SELECT 1 FROM planned_expenses linked_plan WHERE linked_plan.transaction_id IN (transactions.id, transactions.parent_id))`;

const paysPlanGroupCondition = () =>
	sql`EXISTS (SELECT 1 FROM planned_expenses group_plan WHERE group_plan.transaction_id IN (SELECT g.id FROM transactions g WHERE g.id IN (transactions.id, transactions.parent_id) OR g.parent_id = transactions.id))`;

function previousMonth(today: string) {
	const year = Number(today.slice(0, 4));
	const month = Number(today.slice(5, 7));

	return month === 1
		? `${year - 1}-12`
		: `${year}-${String(month - 1).padStart(2, "0")}`;
}

/** Every bill joined with its category and recent linked payments, in bill id order. */
export async function loadBillWithPaymentsRows(
	db: D1Database,
	today: string,
): Promise<DbBill[]> {
	const prevMonth = previousMonth(today);
	const prevYear = String(Number(today.slice(0, 4)) - 1);
	const prevQuarter = `${Number(today.slice(0, 4)) - 1}-Q1`;

	return drizzle(db)
		.select({
			id: billsTable.id,
			name: billsTable.name,
			amount_cents: billsTable.amountCents,
			due_day: billsTable.dueDay,
			frequency: billsTable.frequency,
			anchor_month: billsTable.anchorMonth,
			anchor_date: billsTable.anchorDate,
			category_id: billsTable.categoryId,
			merchant_raw_name: billsTable.merchantRawName,
			merchant_raw_text: billsTable.merchantRawText,
			active: billsTable.active,
			added_on: billsTable.addedOn,
			icon: categoriesTable.icon,
			color: categoriesTable.color,
			payment_period: billPayments.period,
			payment_date: transactionsTable.date,
			payment_amount_cents: transactionsTable.amountCents,
		})
		.from(billsTable)
		.leftJoin(categoriesTable, eq(categoriesTable.id, billsTable.categoryId))
		.leftJoin(
			billPayments,
			and(
				eq(billPayments.billId, billsTable.id),
				eq(billPayments.status, "linked"),
				or(
					gte(billPayments.period, prevMonth),
					and(
						sql`length(${billPayments.period}) = 4`,
						gte(billPayments.period, prevYear),
					),
					and(
						eq(billsTable.frequency, "quarterly"),
						gte(billPayments.period, prevQuarter),
					),
				),
			),
		)
		.leftJoin(
			transactionsTable,
			eq(transactionsTable.id, billPayments.transactionId),
		)
		.orderBy(asc(billsTable.id))
		.all();
}

export async function loadBill(
	db: D1Database,
	id: number,
): Promise<DbBill | null> {
	const row = await drizzle(db)
		.select({
			id: billsTable.id,
			name: billsTable.name,
			amount_cents: billsTable.amountCents,
			due_day: billsTable.dueDay,
			frequency: billsTable.frequency,
			anchor_month: billsTable.anchorMonth,
			anchor_date: billsTable.anchorDate,
			category_id: billsTable.categoryId,
			merchant_raw_name: billsTable.merchantRawName,
			merchant_raw_text: billsTable.merchantRawText,
			active: billsTable.active,
			added_on: billsTable.addedOn,
			icon: categoriesTable.icon,
			color: categoriesTable.color,
		})
		.from(billsTable)
		.leftJoin(categoriesTable, eq(categoriesTable.id, billsTable.categoryId))
		.where(eq(billsTable.id, id))
		.get();

	return row ?? null;
}

export async function activeBillCategories(db: D1Database) {
	return drizzle(db)
		.select({
			id: categoriesTable.id,
			name: categoriesTable.name,
			icon: categoriesTable.icon,
			color: categoriesTable.color,
		})
		.from(categoriesTable)
		.where(eq(categoriesTable.archived, 0))
		.orderBy(asc(categoriesTable.sortOrder), asc(categoriesTable.name))
		.all();
}

export async function activeBillNames(db: D1Database) {
	return drizzle(db)
		.select({
			id: billsTable.id,
			name: billsTable.name,
			active: billsTable.active,
		})
		.from(billsTable)
		.where(eq(billsTable.active, 1))
		.all();
}

export async function isActiveCategory(
	db: D1Database,
	id: number,
): Promise<boolean> {
	const row = await drizzle(db)
		.select({ id: categoriesTable.id })
		.from(categoriesTable)
		.where(and(eq(categoriesTable.id, id), eq(categoriesTable.archived, 0)))
		.get();

	return Boolean(row);
}

const linkedPaymentsOf = (billId: number) =>
	and(eq(billPayments.billId, billId), eq(billPayments.status, "linked"));

export async function hasLinkedPayments(
	db: D1Database,
	billId: number,
): Promise<boolean> {
	const row = await drizzle(db)
		.select({ one: sql<number>`1` })
		.from(billPayments)
		.where(linkedPaymentsOf(billId))
		.limit(1)
		.get();

	return Boolean(row);
}

export async function deactivateBillInDb(
	db: D1Database,
	id: number,
): Promise<void> {
	await drizzle(db)
		.update(billsTable)
		.set({ active: 0 })
		.where(eq(billsTable.id, id))
		.run();
}

export async function linkedBillPeriods(db: D1Database, billId: number) {
	return drizzle(db)
		.select({ period: billPayments.period })
		.from(billPayments)
		.where(linkedPaymentsOf(billId))
		.all();
}

export async function linkedBillPaymentsWithAmounts(
	db: D1Database,
	billId: number,
) {
	return drizzle(db)
		.select({
			period: billPayments.period,
			amount_cents: transactionsTable.amountCents,
		})
		.from(billPayments)
		.innerJoin(
			transactionsTable,
			eq(transactionsTable.id, billPayments.transactionId),
		)
		.where(linkedPaymentsOf(billId))
		.all();
}

export async function getTransactionDate(
	db: D1Database,
	id: number,
): Promise<string | null> {
	const row = await drizzle(db)
		.select({ date: transactionsTable.date })
		.from(transactionsTable)
		.where(eq(transactionsTable.id, id))
		.get();

	return row?.date ?? null;
}

export async function linkedBillPaymentTransactionIds(
	db: D1Database,
	billId: number,
	period: string,
): Promise<number[]> {
	const rows = await drizzle(db)
		.select({ transactionId: billPayments.transactionId })
		.from(billPayments)
		.where(and(linkedPaymentsOf(billId), eq(billPayments.period, period)))
		.all();

	return rows.map((row) => row.transactionId);
}

export async function unlinkBillPaymentInDb(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
	undoToken: string,
): Promise<void> {
	const orm = drizzle(db);
	await orm.batch([
		orm
			.delete(billPayments)
			.where(
				and(
					linkedPaymentsOf(billId),
					eq(billPayments.period, period),
					eq(billPayments.transactionId, transactionId),
				),
			),
		orm.insert(billPayments).values({
			billId,
			period,
			transactionId,
			matchedBy: "user",
			status: "dismissed",
			undoToken,
		}),
	]);
}

export async function unlinkUndoMs(
	db: D1Database,
	token: string,
	undoMs: number,
): Promise<number> {
	const row = await drizzle(db)
		.select({
			ms: sql<number>`CAST(MAX(0, MIN(${undoMs}, (julianday(${billPayments.createdAt}) - julianday('now')) * 86400000 + ${undoMs})) AS INTEGER)`,
		})
		.from(billPayments)
		.where(eq(billPayments.undoToken, token))
		.get();

	return row?.ms ?? 0;
}

export async function findDismissedUndoHold(
	db: D1Database,
	billId: number,
	transactionId: number,
	token: string,
	undoMs: number,
) {
	return drizzle(db)
		.select({
			transactionId: billPayments.transactionId,
			period: billPayments.period,
			fresh: sql<number>`(julianday('now')-julianday(${billPayments.createdAt}))*86400000<${undoMs}`,
		})
		.from(billPayments)
		.where(
			and(
				eq(billPayments.undoToken, token),
				eq(billPayments.transactionId, transactionId),
				eq(billPayments.billId, billId),
				eq(billPayments.status, "dismissed"),
				eq(billPayments.matchedBy, "user"),
			),
		)
		.get();
}

export async function markMerchantNotABill(
	db: D1Database,
	merchant: string,
): Promise<boolean> {
	const result = await drizzle(db)
		.insert(merchantsTable)
		.values({ rawName: merchant, notABill: 1 })
		.onConflictDoUpdate({
			target: merchantsTable.rawName,
			set: { notABill: 1 },
		})
		.run();

	return result.meta.changes > 0;
}

export async function dismissedBillPaymentKeys(db: D1Database, billId: number) {
	return drizzle(db)
		.select({
			period: billPayments.period,
			transaction_id: billPayments.transactionId,
		})
		.from(billPayments)
		.where(
			and(
				eq(billPayments.billId, billId),
				eq(billPayments.status, "dismissed"),
				eq(billPayments.matchedBy, "user"),
			),
		)
		.all();
}

export async function loadFoundCharges(
	db: D1Database,
	bill: MatchBillKey,
	minDue: string,
	maxDue: string,
	window: number,
) {
	return drizzle(db)
		.select({
			transaction_id: transactionsTable.id,
			date: transactionsTable.date,
			amount_cents: transactionsTable.amountCents,
		})
		.from(transactionsTable)
		.where(
			and(
				sql`${transactionsTable.date} >= date(${minDue}, ${`-${window} days`})`,
				sql`${transactionsTable.date} <= date(${maxDue}, ${`+${window} days`})`,
				eq(transactionsTable.isSplit, 0),
				eq(transactionsTable.flagIncome, 0),
				gt(transactionsTable.amountCents, 0),
				merchantMatchesBill(bill),
				sql`NOT ${paysBillGroupCondition()}`,
				sql`NOT ${paysPlanGroupCondition()}`,
			),
		)
		.orderBy(asc(transactionsTable.date), asc(transactionsTable.id))
		.all();
}

export async function loadLinkedPaymentsForPeriods(
	db: D1Database,
	billId: number,
	periods: string[],
) {
	if (periods.length === 0) return [];

	return drizzle(db)
		.select({
			period: billPayments.period,
			transaction_id: billPayments.transactionId,
			matched_by: billPayments.matchedBy,
			date: transactionsTable.date,
			amount_cents: transactionsTable.amountCents,
			raw_name: transactionsTable.rawName,
			display_name: displayNameExpr,
		})
		.from(billPayments)
		.innerJoin(
			transactionsTable,
			eq(transactionsTable.id, billPayments.transactionId),
		)
		.where(
			and(
				eq(billPayments.billId, billId),
				eq(billPayments.status, "linked"),
				sql`${billPayments.period} IN (SELECT value FROM json_each(${JSON.stringify(periods)}))`,
			),
		)
		.orderBy(asc(transactionsTable.date), asc(billPayments.id))
		.all();
}

export async function loadManualLinkCandidates(
	db: D1Database,
	bill: MatchBillKey & { id: number },
	pickerPeriod: string,
	due: string,
	pickerLeftCents: number,
	window: number,
) {
	const sameMerchantExpr = sql<number>`CASE WHEN ${merchantMatchesBill(bill)} THEN 1 ELSE 0 END`;
	const turnedAwayExpr = sql<number>`EXISTS(SELECT 1 FROM bill_payments dismissed WHERE dismissed.bill_id=${bill.id} AND dismissed.period=${pickerPeriod} AND dismissed.transaction_id=transactions.id AND dismissed.status='dismissed' AND dismissed.matched_by='user')`;

	return drizzle(db)
		.select({
			transaction_id: transactionsTable.id,
			date: transactionsTable.date,
			amount_cents: transactionsTable.amountCents,
			raw_name: transactionsTable.rawName,
			display_name: displayNameExpr,
			excluded: transactionsTable.excluded,
			sameMerchant: sameMerchantExpr,
			turnedAway: turnedAwayExpr,
		})
		.from(transactionsTable)
		.where(
			and(
				sql`abs(julianday(${transactionsTable.date}) - julianday(${due})) <= ${window}`,
				eq(transactionsTable.isSplit, 0),
				eq(transactionsTable.flagIncome, 0),
				gt(transactionsTable.amountCents, 0),
				sql`NOT ${paysBillGroupCondition()}`,
				sql`NOT ${paysPlanGroupCondition()}`,
			),
		)
		.orderBy(
			turnedAwayExpr,
			desc(sameMerchantExpr),
			sql`abs(${transactionsTable.amountCents} - ${pickerLeftCents})`,
			sql`abs(julianday(${transactionsTable.date}) - julianday(${due}))`,
			asc(transactionsTable.id),
		)
		.all();
}

export async function loadMatchCandidates(
	db: D1Database,
	bill: MatchBillKey,
	start: string,
	finish: string,
): Promise<MatchCandidateRow[]> {
	return drizzle(db)
		.select({
			id: transactionsTable.id,
			date: transactionsTable.date,
			amountCents: transactionsTable.amountCents,
		})
		.from(transactionsTable)
		.where(
			and(
				merchantMatchesBill(bill),
				eq(transactionsTable.isSplit, 0),
				eq(transactionsTable.flagIncome, 0),
				sql`NOT (${transactionsTable.excluded} = 1 AND COALESCE(${transactionsTable.excludedSource}, '') = 'user')`,
				gte(transactionsTable.date, start),
				lte(transactionsTable.date, finish),
				sql`NOT ${paysBillGroupCondition()}`,
				sql`NOT ${paysPlanCondition()}`,
			),
		)
		.all();
}

function priceOfferCandidatesQuery(
	orm: ReturnType<typeof drizzle>,
	bill: {
		id: number;
		merchantRawName: string;
		merchantRawText: number;
		period: string;
	},
	startDate: string,
	endDate: string,
) {
	return orm
		.select({
			id: transactionsTable.id,
			date: transactionsTable.date,
			amountCents: transactionsTable.amountCents,
			rawName: transactionsTable.rawName,
			displayName: displayNameExpr,
		})
		.from(transactionsTable)
		.where(
			and(
				merchantMatchesBill({
					merchant_raw_name: bill.merchantRawName,
					merchant_raw_text: bill.merchantRawText,
				}),
				eq(transactionsTable.isSplit, 0),
				eq(transactionsTable.flagIncome, 0),
				gte(transactionsTable.date, startDate),
				lte(transactionsTable.date, endDate),
				sql`NOT ${paysBillGroupCondition()}`,
				sql`NOT ${paysPlanCondition()}`,
				sql`NOT EXISTS (SELECT 1 FROM bill_payments dismissed WHERE dismissed.bill_id = ${bill.id} AND dismissed.period = ${bill.period} AND dismissed.transaction_id = transactions.id AND dismissed.status = 'dismissed')`,
			),
		);
}

export async function loadPriceOfferCandidatesForBill(
	db: D1Database,
	bill: {
		id: number;
		merchantRawName: string;
		merchantRawText: number;
		period: string;
	},
	startDate: string,
	endDate: string,
): Promise<PriceOfferCandidateRow[]> {
	return priceOfferCandidatesQuery(drizzle(db), bill, startDate, endDate).all();
}

export async function loadPriceOfferCandidatesBatch(
	db: D1Database,
	items: {
		bill: {
			id: number;
			merchantRawName: string;
			merchantRawText: number;
			period: string;
		};
		startDate: string;
		endDate: string;
	}[],
): Promise<PriceOfferCandidateRow[][]> {
	if (!items.length) return [];
	const orm = drizzle(db);
	const queries = items.map((item) =>
		priceOfferCandidatesQuery(orm, item.bill, item.startDate, item.endDate),
	);
	const [first, ...rest] = queries;

	if (!first) return [];

	return orm.batch([first, ...rest]);
}

/** Stays raw SQL: atomic duplicate-name guard on reactivation (matched by race tests). */
export async function activateBillInDb(
	db: D1Database,
	id: number,
	name: string,
): Promise<boolean> {
	const { meta } = await db
		.prepare(`UPDATE bills SET active=1,name=? WHERE id=? AND ${FREE}`)
		.bind(name, id, id, name)
		.run();

	return meta.changes > 0;
}

// --- SQLite-specific raw SQL queries/batches (CTEs, json_each, atomic conditional batches) ---

/** A charge's merchant key and raw name; a split part has its purchase's. */
const CHARGE_KEY = `COALESCE(${merchantKeySql("p")},${merchantKeySql("t")})`;
const CHARGE_RAW = "COALESCE(p.raw_name,t.raw_name)";
const CHARGE_PLAID = "COALESCE(p.plaid_category,t.plaid_category)";
const CHARGE_PLAID_DETAILED =
	"COALESCE(p.plaid_detailed_category,t.plaid_detailed_category)";

const chargeMerchant = (column: "display_name" | "default_category_id") =>
	merchantColumnOfSql(CHARGE_KEY, column);

/** Stays raw SQL: uses WITH last_linked CTE over transactions and bill_payments. */
export async function loadBillFindingCharges(
	db: D1Database,
	from: string,
	today: string,
): Promise<BillFindingChargeRow[]> {
	const { results } = await db
		.prepare(`WITH last_linked AS (SELECT ${CHARGE_KEY} AS rawName, MAX(t.date) AS date
	  FROM transactions t LEFT JOIN transactions p ON p.id=t.parent_id
	  JOIN bill_payments bp ON bp.transaction_id=t.id AND bp.status='linked'
	  WHERE t.date >= ? AND t.date <= ? AND t.amount_cents > 0 AND t.is_split=0 GROUP BY 1)
	SELECT ${CHARGE_KEY} AS rawName,
	  ${CHARGE_RAW} AS bankText,
	  ${chargeMerchant("display_name")} AS displayName,
	  t.date, t.amount_cents AS amountCents,
	  CASE WHEN tc.archived=0 THEN t.category_id END AS categoryId,
	  CASE WHEN dc.archived=0 THEN dc.id END AS defaultCategoryId
	  FROM transactions t LEFT JOIN transactions p ON p.id=t.parent_id
	  LEFT JOIN categories tc ON tc.id=t.category_id
	  LEFT JOIN categories dc ON dc.id=${chargeMerchant("default_category_id")}
	  WHERE t.date >= ? AND t.date <= ? AND t.amount_cents > 0 AND t.flag_income=0
	   AND (t.excluded=0 OR (t.excluded_source='plaid' AND ${CHARGE_PLAID}='LOAN_PAYMENTS' AND ${CHARGE_PLAID_DETAILED} IS NOT NULL AND ${CHARGE_PLAID_DETAILED}<>'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'))
	   AND t.is_split=0 AND NOT ${merchantNotABillSql(CHARGE_KEY)}
	   AND t.date > COALESCE((SELECT l.date FROM last_linked l WHERE l.rawName=${CHARGE_KEY}), '')
	   AND NOT EXISTS (SELECT 1 FROM bills b WHERE ${isMerchantTextOfSql(CHARGE_KEY, CHARGE_RAW, "b.merchant_raw_name", "b.merchant_raw_text")})
	  ORDER BY ${CHARGE_KEY},t.date`)
		.bind(from, today, from, today)
		.all<BillFindingChargeRow>();

	return results;
}

/** Stays raw SQL: bulk INSERT OR IGNORE ... SELECT ... FROM json_each(?) with atomic trigger-safe guards. */
export async function insertAutoMatchedPayments(
	db: D1Database,
	assignments: { billId: number; period: string; transactionId: number }[],
): Promise<number> {
	if (!assignments.length) return 0;

	const result = await db
		.prepare(
			`INSERT OR IGNORE INTO bill_payments(bill_id,period,transaction_id,matched_by,status) SELECT json_extract(value,'$.billId'),json_extract(value,'$.period'),json_extract(value,'$.transactionId'),'auto','linked' FROM json_each(?) WHERE EXISTS (SELECT 1 FROM bills ab WHERE ab.id=json_extract(value,'$.billId') AND ab.active=1)
			 AND NOT EXISTS (SELECT 1 FROM bill_payments l WHERE l.bill_id=json_extract(value,'$.billId') AND l.period=json_extract(value,'$.period') AND l.status='linked')
			 AND NOT EXISTS (SELECT 1 FROM bill_payments d WHERE d.bill_id=json_extract(value,'$.billId') AND d.period=json_extract(value,'$.period') AND d.transaction_id=json_extract(value,'$.transactionId') AND d.status='dismissed')
			 AND EXISTS (SELECT 1 FROM transactions pt WHERE pt.id=json_extract(value,'$.transactionId') AND pt.is_split=0 AND pt.flag_income=0 AND NOT (pt.excluded=1 AND COALESCE(pt.excluded_source,'')='user') AND NOT ${paysBillGroupSql("pt")} AND NOT ${paysPlanGroupSql("pt")})`,
		)
		.bind(JSON.stringify(assignments))
		.run();

	return result.meta.changes ?? 0;
}

const stillOffered = (charge: string, seen: string) =>
	`NOT EXISTS (SELECT 1 FROM bill_payments linked WHERE linked.status = 'linked'
	   AND (linked.transaction_id = ?1 OR (linked.bill_id = ?2 AND linked.period = ?3)))
	 AND NOT EXISTS (SELECT 1 FROM transactions pt WHERE pt.id = ?1 AND (${paysBillGroupSql("pt")} OR ${paysPlanGroupSql("pt")}))
	 AND EXISTS (SELECT 1 FROM transactions WHERE id = ?1 AND amount_cents = ${charge})
	 AND ${occurrenceAmountSql("?2", "?6")} IN (${charge}, ${seen})
	 AND EXISTS (SELECT 1 FROM bills WHERE id = ?2 AND amount_cents IN (${charge}, ?7))`;

/** Stays raw SQL: atomic 3-statement conditional batch sharing `stillOffered` + `occurrenceAmountSql`. */
export async function acceptPriceOfferInDb(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
	chargeCents: number,
	seenBillCents: number,
	dueMonth: string,
	seenCurrentCents: number,
	month?: string,
): Promise<boolean> {
	const effectiveMonth = month ?? (await householdMonth(db));

	const binds = [
		transactionId,
		billId,
		period,
		chargeCents,
		seenBillCents,
		dueMonth,
		seenCurrentCents,
		effectiveMonth,
	];

	const results = await db.batch([
		db
			.prepare(
				`INSERT INTO bill_amounts (bill_id, effective_month, amount_cents)
				 SELECT ?2, ?8, ?4 WHERE ${stillOffered("?4", "?5")}
				 ON CONFLICT (bill_id, effective_month) DO UPDATE SET amount_cents = excluded.amount_cents`,
			)
			.bind(...binds),
		db
			.prepare(
				`UPDATE bills SET amount_cents = ?4 WHERE id = ?2 AND ${stillOffered("?4", "?5")}`,
			)
			.bind(...binds.slice(0, 7)),
		db
			.prepare(
				`INSERT OR IGNORE INTO bill_payments(bill_id,period,transaction_id,matched_by,status)
				 SELECT ?2, ?3, ?1, 'user', 'linked' WHERE ${stillOffered("?4", "?5")}`,
			)
			.bind(...binds.slice(0, 7)),
	]);

	return (results[2]?.meta.changes ?? 0) > 0;
}

/** Stays raw SQL: INSERT ... SELECT WHERE NOT EXISTS (no unique key covers dismissed rows). */
export async function dismissPriceOfferInDb(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO bill_payments(bill_id,period,transaction_id,matched_by,status)
			 SELECT ?1,?2,?3,'user','dismissed'
			 WHERE NOT EXISTS (SELECT 1 FROM bill_payments WHERE bill_id = ?1 AND period = ?2 AND transaction_id = ?3 AND status = 'dismissed')`,
		)
		.bind(billId, period, transactionId)
		.run();
}

const FREE =
	"NOT EXISTS (SELECT 1 FROM bills other WHERE other.active=1 AND other.id IS NOT ? AND lower(trim(other.name))=lower(trim(?)))";

const OWN_OR_FREE = `(lower(trim(name))=lower(trim(?)) OR ${FREE})`;

/** Stays raw SQL: atomic two-statement bill + bill_amounts insert with duplicate-name guard. */
export function insertBillStatements(
	db: D1Database,
	f: BillFields,
	day: string,
): [D1PreparedStatement, D1PreparedStatement] {
	const at = day.slice(0, 7);

	return [
		db
			.prepare(
				`INSERT INTO bills(name,amount_cents,due_day,frequency,anchor_month,anchor_date,category_id,merchant_raw_name,merchant_raw_text,added_on)
				 SELECT ?,?,?,?,?,?,?,?,0,? WHERE ${FREE}`,
			)
			.bind(
				f.name,
				f.amountCents,
				f.dueDay,
				f.frequency,
				f.anchorMonth,
				f.anchorDate ?? null,
				f.categoryId,
				f.merchantRawName,
				day,
				null,
				f.name,
			),
		db
			.prepare(
				`INSERT INTO bill_amounts (bill_id, effective_month, amount_cents)
				 SELECT id, ?, ? FROM bills WHERE active=1 AND lower(trim(name))=lower(trim(?))
				   AND NOT EXISTS (SELECT 1 FROM bill_amounts WHERE bill_id=bills.id)`,
			)
			.bind(at, f.amountCents, f.name),
	];
}

export async function insertBillInDb(
	db: D1Database,
	f: BillFields,
	today?: string,
): Promise<boolean> {
	const day = today ?? (await householdToday(db));
	const [added] = await db.batch(insertBillStatements(db, f, day));

	return (added?.meta.changes ?? 0) > 0;
}

/** Stays raw SQL: atomic multi-statement batch sharing OWN_OR_FREE condition across bill_amounts, bills, and bill_payments. */
export async function updateBillInDb(
	db: D1Database,
	id: number,
	f: BillFields,
	dropDismissals: boolean,
	month?: string,
): Promise<boolean> {
	const at = month ?? (await householdMonth(db));

	const amountRow = db
		.prepare(
			`INSERT INTO bill_amounts (bill_id, effective_month, amount_cents)
			 SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM bills WHERE id=? AND amount_cents<>? AND ${OWN_OR_FREE})
			 ON CONFLICT (bill_id, effective_month) DO UPDATE SET amount_cents = excluded.amount_cents`,
		)
		.bind(id, at, f.amountCents, id, f.amountCents, f.name, id, f.name);

	const update = db
		.prepare(
			`UPDATE bills SET name=?,amount_cents=?,due_day=?,frequency=?,anchor_month=?,anchor_date=?,category_id=?,
			   merchant_raw_text=CASE WHEN merchant_raw_name=? THEN merchant_raw_text ELSE 0 END,merchant_raw_name=?
			 WHERE id=? AND ${OWN_OR_FREE}`,
		)
		.bind(
			f.name,
			f.amountCents,
			f.dueDay,
			f.frequency,
			f.anchorMonth,
			f.anchorDate ?? null,
			f.categoryId,
			f.typedMerchantText ?? f.merchantRawName,
			f.merchantRawName,
			id,
			f.name,
			id,
			f.name,
		);

	const statements = [amountRow, update];

	if (dropDismissals)
		statements.push(
			db
				.prepare(
					"DELETE FROM bill_payments WHERE bill_id=? AND EXISTS (SELECT 1 FROM bills WHERE id=? AND name=?)",
				)
				.bind(id, id, f.name),
		);
	const results = await db.batch(statements);

	return (results[1]?.meta.changes ?? 0) > 0;
}

/** Stays raw SQL: atomic 3-statement snapshot read using occurrenceUnpaidSql and paysPlanGroupSql. */
export async function checkManualLinkFacts(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
	due: string,
	manualWindow: number,
): Promise<{
	monthUnpaid: boolean;
	paysAPlan: boolean;
	withinWindow: boolean;
}> {
	const [unpaid, plannedAlready, eligible] = await db.batch<{ answer: number }>(
		[
			db
				.prepare(`SELECT ${occurrenceUnpaidSql("?1", "?2")} AS answer`)
				.bind(billId, period),
			db
				.prepare(
					`SELECT 1 AS answer FROM transactions t WHERE t.id=? AND ${paysPlanGroupSql("t")}`,
				)
				.bind(transactionId),
			db
				.prepare(
					"SELECT 1 AS answer FROM transactions WHERE id=? AND is_split=0 AND flag_income=0 AND amount_cents>0 AND abs(julianday(date)-julianday(?))<=?",
				)
				.bind(transactionId, due, manualWindow),
		],
	);

	return {
		monthUnpaid: unpaid?.results[0]?.answer !== 0,
		paysAPlan: plannedAlready?.results.length !== 0,
		withinWindow: eligible?.results.length !== 0,
	};
}

const unpaidSelect = `SELECT ${occurrenceUnpaidSql("?1", "?2")} AS unpaid`;

/** Stays raw SQL: atomic 3-statement batch using linkPaymentSql, liftNotThisOneSql, and unpaidSelect. */
export async function linkBillPaymentInDb(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
	due: string,
	manualWindow: number,
): Promise<
	{ ok: true } | { ok: false; reason: "planned" | "paid" | "already_linked" }
> {
	let batch: D1Result<{ unpaid: number }>[] | null = null;

	try {
		batch = await db.batch<{ unpaid: number }>([
			db
				.prepare(linkPaymentSql)
				.bind(billId, period, transactionId, due, manualWindow),
			db.prepare(liftNotThisOneSql).bind(billId, period, transactionId),
			db.prepare(unpaidSelect).bind(billId, period),
		]);
	} catch (error) {
		const refusal = error instanceof Error ? databaseRefusal(error) : null;

		if (
			!(
				isTriggerRaised(refusal) &&
				refusal.words === new PaysAPlannedExpense().say
			)
		)
			throw error;
	}

	if (!batch) return { ok: false, reason: "planned" };
	const [insert, , state] = batch;

	if (!insert?.meta.changes) {
		return {
			ok: false,
			reason: state?.results[0]?.unpaid === 0 ? "paid" : "already_linked",
		};
	}

	return { ok: true };
}

/** Stays raw SQL: atomic 2-statement batch with conditional INSERT..SELECT + liftNotThisOneSql. */
export async function undoUnlinkPaymentInDb(
	db: D1Database,
	billId: number,
	period: string,
	transactionId: number,
	token: string,
	undoMs: number,
): Promise<boolean> {
	const results = await db.batch([
		db
			.prepare(
				`INSERT INTO bill_payments(bill_id,period,transaction_id,matched_by,status)
				 SELECT ?1,?2,?3,'auto','linked' WHERE EXISTS(SELECT 1 FROM bill_payments WHERE undo_token=?4 AND transaction_id=?3 AND status='dismissed' AND matched_by='user' AND (julianday('now')-julianday(created_at))*86400000<?5)
				 AND NOT EXISTS(SELECT 1 FROM bill_payments WHERE transaction_id=?3 AND status='linked')
				 AND EXISTS(SELECT 1 FROM transactions t WHERE t.id=?3 AND t.is_split=0 AND t.flag_income=0 AND t.amount_cents>0 AND NOT ${paysPlanGroupSql("t")})`,
			)
			.bind(billId, period, transactionId, token, undoMs),
		db.prepare(liftNotThisOneSql).bind(billId, period, transactionId),
	]);

	return results[0]?.meta.changes === 1;
}
