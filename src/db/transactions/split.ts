import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import {
	movePartDismissalsSql,
	purchaseDismissalsToPartsSql,
} from "../../bills/split-dismissals";
import {
	parseUnpaidBills,
	STILL_UNPAID_BILLS_SQL,
	type UnpaidBill,
} from "../../bills/unpaid";
import type { SplitPart } from "../../transactions/split";
import { FOLLOWS_PURCHASE } from "../counted-month";
import {
	refundedByOthersSql,
	refundFitsSql,
	unlinkSplitOverRefundedSql,
} from "../refunded";
import { leftEmpty } from "../refused";
import { billPayments, bills, plannedExpenses, transactions } from "../schema";
import { linkedRefunds, offeredToSplit } from "./detail";

const lostOccurrences = (lost: PartPayment[]) => [
	...new Map(
		lost.map(({ billId, name, period }) => [
			`${billId}:${period}`,
			{ billId, name, period },
		]),
	).values(),
];

const stillUnpaidStatement = (db: D1Database, lost: PartPayment[]) =>
	db
		.prepare(`SELECT ${STILL_UNPAID_BILLS_SQL("?")} AS bills`)
		.bind(JSON.stringify(lostOccurrences(lost)));

/**
 * The dates of the refunds a split change unlinked, each refund once.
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
 * The bills the linked payments of a purchase's parts pay, oldest payment first.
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

type PartPayment = UnpaidBill & {
	billId: number;
	paymentId: number;
	transactionId: number;
	amountCents: number;
	categoryId: number | null;
};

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
 * Creates every child and marks its parent in one D1 batch.
 */
export async function saveSplit(
	db: D1Database,
	parentId: number,
	parts: SplitPart[],
	by: string,
	choices: Record<number, number | null> = {},
): Promise<{
	saved: boolean;
	planLinked?: true;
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

	const total = parts.reduce((sum, part) => sum + part.amountCents, 0);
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
	const unchangedNumbered = `EXISTS (SELECT 1 FROM transactions WHERE id = ?1 AND amount_cents = ?2) AND NOT ${plansLinkedElsewhere}`;
	const reviewColumns = ", income_source, credit_reviewed, credit_reviewed_by";

	const reviewValues =
		", (SELECT income_source FROM transactions WHERE id = ?), (SELECT credit_reviewed FROM transactions WHERE id = ?), (SELECT credit_reviewed_by FROM transactions WHERE id = ?)";

	const linked = await linkedRefunds(db, parentId, true);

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

	const movedIds = JSON.stringify(
		moves.flatMap((move) => [
			move.refundId,
			...linked
				.filter((row) => row.parentId === move.refundId && row.movesWithParent)
				.map((row) => row.id),
		]),
	);

	const payments = await partBills(db, parentId);
	const used = new Set<number>();
	const { kept, lost } = keepParts(payments, parts, used);
	const { kept: keptPlans } = keepParts(readPlans, parts, used);

	const inheritedRefundLink =
		"CASE WHEN refund_of_id IS NOT NULL AND EXISTS (SELECT 1 FROM transactions rp WHERE rp.id = transactions.refund_of_id) THEN refund_of_id ELSE NULL END";

	// Stays raw: atomic D1 batch with NOT NULL guard statements, json_each, json_extract, RETURNING, and STILL_UNPAID_BILLS_SQL.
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

	const unlinkRefund = db
		.prepare(
			`${unlinkSplitOverRefundedSql("?1")} AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total);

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

	const restorePlans = keptPlans.map((keep) =>
		db
			.prepare(
				`UPDATE planned_expenses SET transaction_id = (SELECT id FROM transactions WHERE parent_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)
				WHERE id = ?3 AND transaction_id IN (SELECT id FROM transactions WHERE parent_id = ?1)
				AND EXISTS (SELECT 1 FROM transactions WHERE id = ?1 AND amount_cents = ?4) AND NOT ${plansLinkedElsewhere}`,
			)
			.bind(parentId, parts.length - 1 - keep.index, keep.item.id, total),
	);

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

	const partAt = (index: string) =>
		`(SELECT id FROM transactions WHERE parent_id = ?1 ORDER BY id LIMIT 1 OFFSET ${index})`;

	const parkMoved = db
		.prepare(
			`UPDATE transactions SET refund_of_id = ?1
			WHERE id IN (SELECT value FROM json_each(?3)) AND refund_of_id IN (SELECT id FROM transactions WHERE parent_id = ?1 OR id = ?1) AND ${unchangedNumbered}`,
		)
		.bind(parentId, total, movedIds);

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

	const sweepRefused = db
		.prepare(
			`UPDATE transactions SET refund_of_id = NULL
			WHERE id IN (SELECT value FROM json_each(?3)) AND refund_of_id = ?1 AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total, movedIds);

	const unlinkLinked = db
		.prepare(
			`UPDATE transactions SET refund_of_id = NULL
			WHERE refund_of_id IN (SELECT id FROM transactions WHERE parent_id = ?1 OR id = ?1) AND id NOT IN (SELECT value FROM json_each(?3)) AND ${unchangedNumbered}
			RETURNING id, date, parent_id AS parentId`,
		)
		.bind(parentId, total, movedIds);

	const movedPlanRefused = leftEmpty("planned_expenses", "amount_cents");
	const movedBillRefused = leftEmpty("bill_payments", "bill_id");

	const refuseMovedPlan = db.prepare(
		`UPDATE planned_expenses SET amount_cents = NULL WHERE ${plansMovedSinceRead}`,
	);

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
		db
			.prepare(movePartDismissalsSql("?1", "?1", unchangedNumbered))
			.bind(parentId, total),
		...park,
		db
			.prepare(`DELETE FROM transactions WHERE parent_id = ?1 AND id NOT IN (SELECT transaction_id FROM planned_expenses
				WHERE id IN (SELECT value FROM json_each(?3)) AND transaction_id IS NOT NULL) AND ${unchangedNumbered}`)
			.bind(
				parentId,
				total,
				JSON.stringify(keptPlans.map((keep) => keep.item.id)),
			),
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
		bills: saved
			? unpaidBillsFrom(results[statements.indexOf(stillUnpaid)])
			: [],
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
 * atomic batch.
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
 */
export async function prepareCashSplitCorrection(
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

	// Stays raw: json_each, json_extract, and refundedByOthersSql in an atomic gated D1 batch.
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

	const gated = (sqlText: string, args: unknown[]) =>
		db
			.prepare(`${sqlText} AND ${gate(args.length + 1)}`)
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

	return {
		before: [parentStatement, ...partStatements],
		gate: { sql: (n) => ` AND ${gate(n)}`, args: gateArgs },
		after: [...insertStatements, ...purchaseDismissals],
		finish: async (results) => {
			if ((results[0]?.meta.changes ?? 0) > 0) return { saved: true };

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
 * Deletes a split and restores its parent atomically.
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

	// Stays raw: atomic D1 batch with unlinkSplitOverRefundedSql, movePartDismissalsSql, and STILL_UNPAID_BILLS_SQL.
	const statements = [
		db
			.prepare(
				"UPDATE transactions SET refund_of_id=NULL WHERE refund_of_id IN (SELECT id FROM transactions WHERE parent_id=?)",
			)
			.bind(parentId),
		db.prepare(movePartDismissalsSql("?1", "?1", "1")).bind(parentId),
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
 * Reads the linked-refund total and parts total for a split cash entry before saving an edit panel amount change.
 */
export async function cashSplitBounds(
	db: D1Database,
	parentId: number,
	fallbackPartsCents: number,
): Promise<{ linkedRefundsCents: number; partsCents: number }> {
	// Stays raw: refundedByOthersSql correlated subquery in a batch with SUM(amount_cents).
	const [linked, parts] = await db.batch<{ cents: number }>([
		db
			.prepare(
				`SELECT ${refundedByOthersSql("?1", "0")} + COALESCE((SELECT SUM(${refundedByOthersSql("part.id", "0")}) FROM transactions part WHERE part.parent_id = ?1), 0) AS cents`,
			)
			.bind(parentId),
		db
			.prepare(
				"SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM transactions WHERE parent_id = ?",
			)
			.bind(parentId),
	]);

	return {
		linkedRefundsCents: linked?.results[0]?.cents ?? 0,
		partsCents: parts?.results[0]?.cents ?? fallbackPartsCents,
	};
}
