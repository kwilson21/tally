import { z } from "zod";
import { parseStoredWith } from "../db/stored-shape";
import type { Json } from "../json";

export {
	cashDeleteUndoExpiresInMs,
	holdCashDelete,
	restoreCashDelete,
} from "../db/cash-undo";

type Row = { [key: string]: Json };

export type Snapshot = {
	transaction: Row;
	parts: Row[];
	payments: Row[];
	refunds: Row[];
	plans: { id: number; transaction_id: number }[];
};

const StoredRow = z.record(z.string(), z.unknown());

const StoredRows = z.array(StoredRow);

const StoredPlans = z.array(
	z.looseObject({
		id: z.custom<number>((v) => typeof v === "number"),
		transaction_id: z.custom<number>((v) => typeof v === "number"),
	}),
);

/**
 * The snapshot the five stored columns hold, as they are stored. Text that is not JSON throws its SyntaxError (as JSON.parse
 * always did), and every column is parsed before any shape is judged. A column of the wrong shape makes the whole snapshot
 * null, which the restore answers as "cannot restore", so nothing is written (#1120, decision 233).
 */
export function snapshotOf(hold: {
	transaction_row: string;
	split_rows: string;
	payment_rows: string;
	refund_rows: string;
	plan_rows: string;
}): Snapshot | null {
	const transaction = parseStoredWith(StoredRow, hold.transaction_row);
	const parts = parseStoredWith(StoredRows, hold.split_rows);
	const payments = parseStoredWith(StoredRows, hold.payment_rows);
	const refunds = parseStoredWith(StoredRows, hold.refund_rows);
	const plans = parseStoredWith(StoredPlans, hold.plan_rows);

	if (
		transaction === null ||
		parts === null ||
		payments === null ||
		refunds === null ||
		plans === null
	)
		return null;

	// SAFETY: each text was JSON.parse'd above, so every value in these is a Json value; the Schemas checked only the shape.
	return {
		transaction: transaction as Row,
		parts: parts as Row[],
		payments: payments as Row[],
		refunds: refunds as Row[],
		plans,
	};
}
