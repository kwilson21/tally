// The first week's record (spec §5, §8.8, decisions 114 and 148): one `household_settings` row, `first_tally`, holding JSON. It
// keeps the household day each of the four strokes was drawn, the budgets step's one-at-a-time answers (skips included),
// and the pay, bills and savings answers. Setup is done at the budgets stroke. A household set up before the feature
// shipped has its strokes drawn with no day (migration 0057, and 0061 takes the count stroke out), so it reads as set up.

import { and, count, eq, isNotNull, isNull, min, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import type { BillSuggestion } from "../bills/find";
import { insertBillStatements } from "../bills/write";
import { isRealMonth } from "../dates";
import type { BudgetAsk } from "../first-tally/budgets";
import type { PayDeposit } from "../first-tally/pay";
import type { Json } from "../json";
import {
	COUNTED_JOINS,
	COUNTED_SPENDING,
	countedCategorySql,
	countedMonthSql,
} from "./counted-month";
import { PERSON_INCOME_SET_SQL, storedIncomeGuessSql } from "./income";
import { merchantKeySql } from "./merchant-key";
import { currentGoalSql, savingsGoalStatement } from "./savings-goals";
import {
	accounts,
	bills,
	householdMembers,
	householdSettings,
	plaidItems,
	transactions,
} from "./schema";
import { askedSql, payAskedSql } from "./suggestions-queue";

/**
 * The four strokes of the first week (P125 E, decision 148): link a bank, your pay, your bills, and your budgets (the
 * savings question is part of that last step). Setup is done once all four are drawn.
 */
export const STROKES = ["bank", "pay", "bills", "budgets"] as const;

export type Stroke = (typeof STROKES)[number];

/**
 * One budgets answer, kept as it was given: the suggestion accepted, another amount typed, or the category skipped
 * (no amount). Keyed by category id in the record.
 */
export type BudgetAnswer =
	| { kind: "suggested" | "another"; cents: number }
	| { kind: "skipped"; cents: null };

/** The pay step's answer for one merchant: Yes, it's the family's pay, or No, it isn't (spec §8.8). */
export type PayAnswer = "yes" | "no";

/** The deposits one answer covered, each by its transaction id (a string key, since the record is JSON). */
export type PayDeposits = Record<string, PayDeposit>;

/**
 * One merchant's pay answers as recorded: the deposits answered Yes (`yes`) and the deposits answered No (`no`), each by
 * its transaction id, and `at`, the merchant's place in the order the merchants were first answered (0 for the first; a
 * merchant answered again keeps its place). The ledger reads the Yes deposits, so a change made later elsewhere adds
 * nothing to the line, and it sorts the lines by `at`.
 */
export type PayRecord = { yes?: PayDeposits; no?: PayDeposits; at: number };

/** What one answer writes into a merchant's record: its Yes deposits, or its No deposits (the other key is left as it is). */
export type PayAnswerRecord = Pick<PayRecord, "yes"> | Pick<PayRecord, "no">;

/** What the bills step kept: how many bills, and their monthly total in cents, added to as each bill is kept. */
export type BillsKept = { kept: number; cents: number };

export type FirstTally = {
	/**
	 * A stroke is drawn when it has a key here: its household day (YYYY-MM-DD), or null when drawn with no day known
	 * (a household set up before the feature shipped). A stroke drawn once keeps its first day.
	 */
	strokes: Partial<Record<Stroke, string | null>>;
	/** The budgets step's answers so far, by category id. */
	budgets: Record<string, BudgetAnswer>;
	/**
	 * The pay step's answers so far, by merchant key (the store's raw name): the deposits each merchant answered Yes or No,
	 * and its place (`at`). A merchant asked again adds its new deposits to them (payAnswerStatement).
	 */
	pay?: Record<string, PayRecord>;
	/** What the bills step kept so far, added to as each bill is kept (keptBillStatement); absent until one is. */
	bills?: BillsKept;
	/**
	 * The bank a setup link took the questions back for (takeBackQuestionStrokes): its institution name ("Wells Fargo linked:
	 * Tally asks again…" was its note on the step list, which decision 148 took out; nothing draws it now). Removed when the
	 * budgets stroke draws (the last of the three questions again) or when the last bank goes before setup is done
	 * (takeBackBankStrokes). Absent otherwise.
	 */
	reAsk?: { bank: string };
	/**
	 * Set when Sort right away is turned back on while setup isn't done and an import still waits for Jev (decision 150): the
	 * rows a sync left with the switch off wait for the daily run, so setup's reading screen keeps saying so. Removed by the
	 * daily run once nothing waits, and when the questions or the bank are taken back. Absent otherwise.
	 */
	waitsForRun?: true;
	/**
	 * The addresses the ready email (decision 134) has reached or is sending to. An address is added in the same statement
	 * that stores its email (heldReadyEmail) and its claim's stamp (readyClaimedAt), before its email goes; it is taken off
	 * again if neither provider delivers, so each person gets it once (src/first-tally/ready-email.tsx). Absent until one is added.
	 */
	readyEmailedTo?: string[];
	/**
	 * The addresses sent the ready push (decision 149): each address gets one push on each device it turned notifications on for,
	 * claimed before its pushes go and taken off again only when no device answered and some answer was transient, so a retry
	 * is a new minute's try. Absent until one is claimed. The push stops for an address once it is in readyEmailedTo, or once
	 * its kept email try is in heldReadyEmail (the email may already have reached it).
	 */
	readyPushedTo?: string[];
	/**
	 * readyPushedAt is written when the push claims the person (holding the email while the push is in flight), moved to the
	 * delivery's time when a device takes it, and removed when none does; if that removal fails, it keeps the claim's time and the
	 * email waits 8 minutes from the claim. Keyed by the address's hash as heldReadyEmail is (`YYYY-MM-DDTHH:MM:SSZ`), and the ready
	 * email waits EMAIL_AFTER_PUSH_MS from it (ready-email.tsx). Absent until a claim writes one (decision 149).
	 */
	readyPushedAt?: Record<string, string>;
	/**
	 * readyClaimedAt is written with the ready email's claim, under the address's hash, as `YYYY-MM-DDTHH:MM:SSZ`: the time the
	 * run claimed the address. Removed when the claim's email is delivered, or released with nothing kept or held. A stamp
	 * ten minutes old, with a kept try stored, is a run that was cut off: the next run sends that stored email again (decision
	 * 224). An address listed with no stamp was claimed before the stamp existed, and is not recovered. Absent until a claim writes one.
	 */
	readyClaimedAt?: Record<string, string>;
	/**
	 * The kept tries of the ready email (decisions 146, 147 and 224), keyed by the SHA-256 in hex of the lower-cased address: the
	 * whole email (subject, HTML and text) and the UTC time of its first try (`YYYY-MM-DDTHH:MM:SSZ`). An entry with `tried: false`
	 * was stored by a claim whose email no run has sent yet, so the first try may use Cloudflare's email as a fresh try does; an
	 * entry without it may already have reached Resend, so every later try sends that same email under the same key, through
	 * Resend only, until Resend answers or the entry is 23 hours old. An entry kept as only its read line (before the whole email
	 * was kept) is turned into that email by the next minute run (ready-email.tsx). Absent until one is kept.
	 */
	heldReadyEmail?: Record<
		string,
		{
			mail: { subject: string; html: string; text: string };
			at: string;
			tried?: false;
		}
	>;
	/**
	 * Per-address ready-email failure tracking keyed by the address's SHA-256 hash: how many attempts failed and the
	 * earliest UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) to try again, capping permanent failures so they do not hammer
	 * providers every minute. Cleared when delivery succeeds.
	 */
	readyFailed?: Record<string, { count: number; nextTryAt: string }>;
	/**
	 * The savings question's answer (decision 135, #721): the goal's cents the household kept, or "skipped" for Not now. Set
	 * once, when the question is answered or when the budgets stroke is drawn with a goal above $0 (savingsCopyStatement); a
	 * take-back keeps it, as it keeps the budgets. Absent until then.
	 */
	savings?: number | "skipped";
};

/** One kept try of the ready email, as the record types it (an older entry has only its read line; see parseFirstTally). */
export type HeldReadyEmail = NonNullable<FirstTally["heldReadyEmail"]>[string];

const KEY = "first_tally";

/** The record as it is stored, or null before the first week has anything written. */
export async function readFirstTally(
	db: D1Database,
): Promise<FirstTally | null> {
	const row = await drizzle(db)
		.select({ value: householdSettings.value })
		.from(householdSettings)
		.where(eq(householdSettings.key, KEY))
		.get();

	return row ? parseFirstTally(row.value) : null;
}

// The record is read with Zod (decision 206, #1181). Each schema below says what one part must be; a part of the wrong
// shape is left out and the rest is kept (see parseFirstTally), so no schema here is run over the whole record.

/** Whole cents, as the record keeps them (an integer of any size, as Number.isInteger says). */
const Cents = z.number().refine(Number.isInteger);

const BudgetAnswerSchema = z.union([
	z.looseObject({ kind: z.literal("skipped"), cents: z.null() }),
	z.looseObject({
		kind: z.enum(["suggested", "another"]),
		cents: Cents,
	}),
]);

const PayDepositSchema = z.looseObject({
	date: z.string(),
	cents: Cents,
});

const DayOrNull = z.string().nullable();

const BillsSchema = z.looseObject({ kept: Cents, cents: Cents });

const ReAskSchema = z.looseObject({ bank: z.string() });

const ReadyFailedSchema = z.looseObject({
	count: Cents,
	nextTryAt: z.string(),
});

const SavingsSchema = z.union([z.literal("skipped"), Cents]);

/** A part read as the schema's type, or undefined when it is not shaped like it. */
function partOf<S extends z.ZodType>(
	schema: S,
	value: Json | undefined,
): z.infer<S> | undefined {
	const read = schema.safeParse(value);

	return read.success ? read.data : undefined;
}

/** True for an object of stored entries: not null, not a number or text, and not a list. */
const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Keeps the entries of an object that `read` accepts, each as `read` returns it; the rest are left out. */
function pickEntries<T>(
	value: Json | undefined,
	read: (entry: Json | undefined) => T | undefined,
) {
	const kept = {};

	if (!isObject(value)) return kept;

	for (const [key, entry] of Object.entries(value)) {
		const result = read(entry);

		// defineProperty, not assignment: a key named __proto__ (a merchant's raw name can be) would set the prototype.
		if (result !== undefined)
			Object.defineProperty(kept, key, {
				value: result,
				enumerable: true,
				writable: true,
				configurable: true,
			});
	}

	return kept;
}

/** A list of stored texts with whatever is not text left out, or undefined when the part is not a list. */
const textList = (value: Json | undefined): string[] | undefined =>
	Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: undefined;

/** The deposits one answer covered: the entries that are deposits, or undefined when the part is not an object. */
function payDeposits(value: Json | undefined): PayDeposits | undefined {
	return isObject(value)
		? pickEntries(value, (deposit) => partOf(PayDepositSchema, deposit))
		: undefined;
}

/** One merchant's pay record, or undefined when its place (`at`) is not whole cents. */
function payRecord(entry: Json | undefined): PayRecord | undefined {
	if (!isObject(entry)) return undefined;

	const at = partOf(Cents, entry.at);

	if (at === undefined) return undefined;

	const record: PayRecord = { at };
	const yes = payDeposits(entry.yes);
	const no = payDeposits(entry.no);

	if (yes) record.yes = yes;

	if (no) record.no = no;

	return record;
}

/**
 * The first week's record from its stored text: the one place it is read from JSON. A good record comes back as it
 * was. A part of the wrong shape is left out and the rest is kept, so one damaged answer never sends a household back
 * through setup. Text that is not a JSON object at all throws: an empty record would read as "not set up yet", which
 * is not what happened, and a bug is better shown than hidden. The ready email's kept tries are passed through as
 * stored (an old shape is still in some of them, and `readReadyEmail` in src/first-tally/ready-email.tsx reads both).
 */
export function parseFirstTally(value: string): FirstTally {
	let parsed: Json;

	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error("first_tally is not JSON");
	}

	if (!isObject(parsed)) throw new Error("first_tally is not a JSON object");
	const strokes: FirstTally["strokes"] = {};

	if (isObject(parsed.strokes))
		for (const stroke of STROKES) {
			const day = partOf(DayOrNull, parsed.strokes[stroke]);

			if (day !== undefined) strokes[stroke] = day;
		}

	const record: FirstTally = {
		strokes,
		budgets: pickEntries(parsed.budgets, (entry) =>
			partOf(BudgetAnswerSchema, entry),
		),
	};

	if (isObject(parsed.pay)) record.pay = pickEntries(parsed.pay, payRecord);

	const bills = partOf(BillsSchema, parsed.bills);

	if (bills) record.bills = bills;

	const reAsk = partOf(ReAskSchema, parsed.reAsk);

	if (reAsk) record.reAsk = reAsk;

	if (parsed.waitsForRun === true) record.waitsForRun = true;
	const emailed = textList(parsed.readyEmailedTo);

	if (emailed) record.readyEmailedTo = emailed;
	const pushed = textList(parsed.readyPushedTo);

	if (pushed) record.readyPushedTo = pushed;

	if (isObject(parsed.readyPushedAt))
		record.readyPushedAt = pickEntries(parsed.readyPushedAt, (at) =>
			partOf(z.string(), at),
		);

	if (isObject(parsed.readyClaimedAt))
		record.readyClaimedAt = pickEntries(parsed.readyClaimedAt, (at) =>
			partOf(z.string(), at),
		);

	if (isObject(parsed.heldReadyEmail))
		record.heldReadyEmail = pickEntries(parsed.heldReadyEmail, (entry) =>
			// SAFETY: a stored heldReadyEmail entry is an object written by the ready-email code, and readReadyEmail reads that shape.
			isObject(entry) ? (entry as HeldReadyEmail) : undefined,
		);

	if (isObject(parsed.readyFailed))
		record.readyFailed = pickEntries(parsed.readyFailed, (entry) =>
			partOf(ReadyFailedSchema, entry),
		);

	const savings = partOf(SavingsSchema, parsed.savings);

	if (savings !== undefined) record.savings = savings;

	return record;
}

/**
 * The record before the first week has anything written: the shape migration 0057 and readFirstTally expect. Each setter
 * below starts from it on the first write, so the record is always the same shape.
 */
const EMPTY_RECORD = '{"strokes":{},"budgets":{}}';

/**
 * True once all four strokes are drawn, whether or not they carry a day: setup is done at the budgets stroke (decision
 * 148), and the budgets stroke can only be drawn once the other three are.
 */
export function isSetUp(record: FirstTally | null): boolean {
	return STROKES.every((stroke) => record?.strokes[stroke] !== undefined);
}

/** True once the three questions are answered (pay, bills and budgets drawn). */
export function questionsAnswered(record: FirstTally | null): boolean {
	return (["pay", "bills", "budgets"] as const).every(
		(stroke) => record?.strokes[stroke] !== undefined,
	);
}

/** The three questions' strokes, in the order the first page asks them. */
export const QUESTION_STROKES = ["pay", "bills", "budgets"] as const;

/** True once any of the three questions is drawn (a migrated record's null counts). The first page's check-in stops then. */
export function anyQuestionAnswered(record: FirstTally | null): boolean {
	return QUESTION_STROKES.some(
		(stroke) => record?.strokes[stroke] !== undefined,
	);
}

// Each setter is one upsert, so the json_* change is applied to what is stored when the write happens. Two writes that
// overlap then keep each other's fields, where a read-then-write of the whole record would lose one of them.

/**
 * The statement that draws a stroke on a household day (or with no day), for a batch with other writes (one transaction).
 * json_insert never overwrites, so a stroke already drawn keeps its first day. `guard` is an SQL condition checked in the
 * same statement, so a stroke is drawn only while it holds: the pay and bills strokes pass NO_PAY_LEFT_SQL, so a deposit
 * that arrived after the step's own read leaves them undrawn. It is code, never input (like EMPTY_RECORD). With no guard
 * the write is the same as before.
 */
export function strokeStatement(
	db: D1Database,
	stroke: Stroke,
	day: string | null,
	guard = "1",
): D1PreparedStatement {
	// The budgets stroke is drawn last of the three questions (its guard needs pay and bills, budgetsStrokeGuard), so its
	// write takes the re-ask marker away in the same statement (reAsk).
	const drawn =
		stroke === "budgets"
			? "json_remove(json_insert(value, '$.strokes.' || ?2, ?3), '$.reAsk')"
			: "json_insert(value, '$.strokes.' || ?2, ?3)";

	return (
		db
			// stays raw: the guard and EMPTY_RECORD are shared SQL fragments in a JSON upsert (decision 179)
			.prepare(
				`INSERT INTO household_settings (key, value) SELECT ?1, json_insert('${EMPTY_RECORD}', '$.strokes.' || ?2, ?3) WHERE ${guard}
			ON CONFLICT(key) DO UPDATE SET value = ${drawn}`,
			)
			.bind(KEY, stroke, day)
	);
}

/** Draws a stroke on a household day (or with no day); strokeStatement has the guard. */
export async function markStroke(
	db: D1Database,
	stroke: Stroke,
	day: string | null,
	guard = "1",
): Promise<void> {
	await strokeStatement(db, stroke, day, guard).run();
}

/**
 * The statement that marks the import as waiting for the daily run (decision 150), written with Sort right away's turn-on
 * (saveAiSwitches' `alongside`). It is an UPDATE, so the record must exist (stroke one is drawn before any sync's import can
 * be waiting), it writes nothing once setup is done (the budgets stroke is drawn), and it writes only while a row still waits
 * for Jev: `waitingSql` is waitingForJevSql's FROM and WHERE for the switches as they are once saved.
 */
export function waitsForRunStatement(
	db: D1Database,
	waitingSql: string,
): D1PreparedStatement {
	return (
		db
			// stays raw: waitingSql is a shared SQL fragment (decision 179)
			.prepare(
				`UPDATE household_settings SET value = json_set(value, '$.waitsForRun', json('true')) WHERE key = ?1 AND json_type(value, '$.strokes.budgets') IS NULL AND EXISTS (SELECT 1 ${waitingSql})`,
			)
			.bind(KEY)
	);
}

/**
 * The statement that removes the daily run's wait mark once nothing waits for Jev (decision 150). `waitingSql` is
 * waitingForJevSql's for the switches, so the mark stays while a row still waits; null (both switches off, so nothing can
 * wait) always removes it.
 */
export function clearWaitsForRunStatement(
	db: D1Database,
	waitingSql: string | null,
): D1PreparedStatement {
	const nothingWaiting =
		waitingSql === null ? "" : ` AND NOT EXISTS (SELECT 1 ${waitingSql})`;

	return (
		db
			// stays raw: nothingWaiting is built from the shared waitingSql fragment (decision 179)
			.prepare(
				`UPDATE household_settings SET value = json_remove(value, '$.waitsForRun') WHERE key = ?1${nothingWaiting}`,
			)
			.bind(KEY)
	);
}

/**
 * The statement that takes the strokes back when the last connected bank goes before setup is done (spec §8.8, #578): all
 * four, so the household is asked about its bank afresh. It writes only while setup isn't done (not all four drawn), so a
 * finished setup stays when its bank goes. `disconnectingId` is the bank being disconnected, which doesn't count as
 * connected for this check, so the statement is right whether it runs before or after that disconnect in the same batch.
 * The budget answers stay (§5).
 */
export function takeBackBankStrokes(
	db: D1Database,
	disconnectingId: number,
): D1PreparedStatement {
	const notSetUp = STROKES.map(
		(stroke) => `json_type(value, '$.strokes.${stroke}') IS NOT NULL`,
	).join(" AND ");

	return (
		db
			// stays raw: its path list and notSetUp are shared SQL fragments (decision 179)
			.prepare(
				`UPDATE household_settings SET value = json_remove(value, ${STROKES.map((s) => `'$.strokes.${s}'`).join(", ")}, '$.reAsk', '$.waitsForRun')
			WHERE key = ?1 AND NOT (${notSetUp})
				AND NOT EXISTS (SELECT 1 FROM plaid_items WHERE disconnected_at IS NULL AND id != ?2)`,
			)
			.bind(KEY, disconnectingId)
	);
}

/**
 * The Apple Card is kept while it is on: its rows are only removed (Remove Apple Card, spec §8.10) while this holds, so a
 * second submit, or a card that was removed in another tab, changes nothing.
 */
export const APPLE_CARD_KEPT =
	"EXISTS (SELECT 1 FROM accounts WHERE subtype = 'apple_card' AND removed_at IS NULL)";

/**
 * The shared body of the pay cleanups: the pay record's Yes and No copies of the deposits whose transactions `gone`
 * selects are taken out, while `guard` holds. A merchant left with neither answer loses its place, and one with
 * deposits left keeps only those, so a merchant the bank never paid comes out as it was. One UPDATE, so the read and the
 * write of the record happen in one statement. `binds` are the values of ?2 in `gone` and `guard`, when they take one.
 */
function forgetDepositsWhere(
	db: D1Database,
	gone: string,
	guard: string,
	binds: number[],
): D1PreparedStatement {
	const kept = (answer: "yes" | "no") =>
		`(SELECT json_group_object(d.key, json(d.value)) FROM json_each(m.value, '$.${answer}') AS d WHERE CAST(d.key AS INTEGER) NOT IN (SELECT id FROM gone))`;

	const hasKept = (answer: "yes" | "no") =>
		`EXISTS (SELECT 1 FROM json_each(m.value, '$.${answer}') AS d WHERE CAST(d.key AS INTEGER) NOT IN (SELECT id FROM gone))`;

	return (
		db
			// stays raw: a CTE over json_each of one column, with no cap on the set (decision 209)
			.prepare(
				`WITH gone AS (${gone})
			UPDATE household_settings SET value = json_set(value, '$.pay', json((
				SELECT json_group_object(m.key, json(json_patch(json_object('at', json_extract(m.value, '$.at')), json_patch(
					CASE WHEN ${hasKept("yes")} THEN json_object('yes', json(${kept("yes")})) ELSE '{}' END,
					CASE WHEN ${hasKept("no")} THEN json_object('no', json(${kept("no")})) ELSE '{}' END
				))))
				FROM json_each(household_settings.value, '$.pay') AS m
				WHERE ${hasKept("yes")} OR ${hasKept("no")}
			)))
			WHERE key = ?1 AND json_type(value, '$.pay') IS NOT NULL AND ${guard}`,
			)
			.bind(KEY, ...binds)
	);
}

/**
 * The statement that takes a bank's deposits out of the pay record when its history is deleted: each Yes and No deposit
 * whose transaction belongs to the bank goes, and a merchant left with neither loses its place. It runs while the bank
 * is still connected (as takeBackBankStrokes checks), so a second submit changes nothing.
 */
export function forgetPayDeposits(
	db: D1Database,
	itemId: number,
): D1PreparedStatement {
	return forgetDepositsWhere(
		db,
		"SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.plaid_item_id = ?2",
		"EXISTS (SELECT 1 FROM plaid_items WHERE id = ?2 AND disconnected_at IS NULL)",
		[itemId],
	);
}

/**
 * The same cleanup for Apple Card's rows, which Remove Apple Card deletes with its account (spec §8.10): it runs first in
 * that batch, while the card is still kept (APPLE_CARD_KEPT), so the deposits are found through the card's rows.
 */
export function forgetCardPayDeposits(db: D1Database): D1PreparedStatement {
	return forgetDepositsWhere(
		db,
		"SELECT t.id FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.subtype = 'apple_card'",
		APPLE_CARD_KEPT,
		[],
	);
}

/**
 * The statement that keeps the budgets step's answer for a category, for a batch with the budget it sets (keep all, a
 * Yes, another amount, a skip). The newest answer for a category replaces the one before it. One upsert: the json_set
 * changes only that category's entry in the record as it is when the write happens. `guard` is an SQL condition checked
 * in the same statement, as strokeStatement's is: a Yes, another amount or keep all records only when its budget landed
 * (`changes() > 0`), and a skip checks that its category is still asked. It is code, never input. A guard may name the
 * category as `?2`, which is bound as text (String(categoryId)): SQLite's numeric affinity compares it with the integer
 * id. With no guard the write is the same as before.
 */
export function keepBudgetStatement(
	db: D1Database,
	categoryId: number,
	answer: BudgetAnswer,
	guard = "1",
): D1PreparedStatement {
	return (
		db
			// stays raw: EMPTY_RECORD is a shared SQL string in a JSON upsert (decision 179)
			.prepare(
				`INSERT INTO household_settings (key, value) SELECT ?1, json_set('${EMPTY_RECORD}', '$.budgets."' || ?2 || '"', json(?3)) WHERE ${guard}
			ON CONFLICT(key) DO UPDATE SET value = json_set(value, '$.budgets."' || ?2 || '"', json(?3))`,
			)
			.bind(KEY, String(categoryId), JSON.stringify(answer))
	);
}

/**
 * The statement that takes the questions back when a second bank is linked during setup (#578): pay and bills lose their
 * strokes, so the questions are asked again once the new bank's history is in. The answers stay (only the strokes go), and
 * so does stroke one. It also sets `reAsk` to the new bank's name (`bankName`, bound as a value, never built into a path).
 * It is checked in the same batch as the new bank's INSERT, so no bank read is needed. It writes only while setup isn't
 * done (the budgets stroke isn't drawn) and a question is drawn or a re-ask is still open (so the newest bank names
 * itself), so a link that takes nothing back sets no marker, and a link after setup asks nothing again.
 */
export function takeBackQuestionStrokes(
	db: D1Database,
	bankName: string,
): D1PreparedStatement {
	return (
		db
			// stays raw: a json_set/json_remove on the stored record, batched with the plaid route's raw statements (decision 179)
			.prepare(
				`UPDATE household_settings SET value = json_set(json_remove(value, '$.strokes.pay', '$.strokes.bills', '$.waitsForRun'),
				'$.reAsk', json_object('bank', ?2))
			WHERE key = ?1 AND json_type(value, '$.strokes.budgets') IS NULL
				AND (json_type(value, '$.strokes.pay') IS NOT NULL OR json_type(value, '$.strokes.bills') IS NOT NULL
					OR json_type(value, '$.reAsk') IS NOT NULL)`,
			)
			.bind(KEY, bankName)
	);
}

/**
 * The record's write of one pay answer. It goes in the same batch, right after the answer's own UPDATE (answerPay), and
 * lands only when that UPDATE changed rows (`WHERE changes() > 0`), so a stale answer that changes nothing leaves the
 * record as the first answer set it, and the record and the flags always agree. The answer's deposits are bound as one
 * keyed object, `{"yes": {…}}` or `{"no": {…}}`, and json_patch merges it key by key: a deposit answered before keeps its
 * entry, a new one adds to it, and a No adds to `no` without touching `yes`. The merchant's key is bound as a value and
 * merged with json_patch, not written into a JSON path, so a bank text with a quote in it is safe; json_patch also
 * creates `pay` on a record that has none yet. `at` is the merchant's place: one past the highest place on the record for a
 * merchant new to it (a bank's history can take merchants off the record, forgetPayDeposits, so a count could repeat a
 * place), and the place it already has for one answered again.
 */
export function payAnswerStatement(
	db: D1Database,
	merchant: string,
	record: PayAnswerRecord,
): D1PreparedStatement {
	return (
		db
			// stays raw: a changes() guard in a JSON upsert, with the shared EMPTY_RECORD (decision 179)
			.prepare(
				`INSERT INTO household_settings (key, value) SELECT ?1, json_patch('${EMPTY_RECORD}', json_object('pay', json_object(?2, json_set(json(?3), '$.at', 0)))) WHERE changes() > 0
			ON CONFLICT(key) DO UPDATE SET value = json_patch(value, json_object('pay', json_object(?2, json_set(json(?3), '$.at', COALESCE(
				(SELECT json_extract(p.value, '$.at') FROM json_each(household_settings.value, '$.pay') AS p WHERE p.key = ?2),
				(SELECT COALESCE(MAX(json_extract(p.value, '$.at')) + 1, 0) FROM json_each(household_settings.value, '$.pay') AS p))))))`,
			)
			.bind(KEY, merchant, JSON.stringify(record))
	);
}

/**
 * The record's write of one kept bill, for keepBills' batch right after the bill's own INSERT: it adds one to the count
 * and the bill's amount to the total, and lands only when that INSERT added the bill (`WHERE changes() > 0`), so a
 * refused name adds nothing. The whole Keep is one batch, so the count and the bills land together or not at all.
 * The sum reads what is stored when the write happens, so two Keeps add up; a first bill on a record without
 * `bills` starts from zero (json_extract is NULL there).
 */
export function keptBillStatement(
	db: D1Database,
	cents: number,
): D1PreparedStatement {
	return (
		db
			// stays raw: a changes() guard in a JSON upsert, batched with raw keepBills statements (decision 179)
			.prepare(
				`INSERT INTO household_settings (key, value) SELECT ?1, json_set('${EMPTY_RECORD}', '$.bills', json_object('kept', 1, 'cents', ?2)) WHERE changes() > 0
			ON CONFLICT(key) DO UPDATE SET value = json_set(value, '$.bills', json_object('kept', COALESCE(json_extract(value, '$.bills.kept'), 0) + 1, 'cents', COALESCE(json_extract(value, '$.bills.cents'), 0) + ?2))`,
			)
			.bind(KEY, cents)
	);
}

/** True when the pay question has nothing left to ask: PAY_SQL's own predicate, so the strokes' guard can't drift from the page's query. */
export const NO_PAY_LEFT_SQL = `NOT EXISTS (SELECT 1 FROM transactions t WHERE ${payAskedSql("t")})`;

export type FirstPagePayRow = {
	id: number;
	key: string;
	displayName: string | null;
	date: string;
	cents: number;
};

/** The money in Tally marked as income that nobody has decided, in key and date order. */
export async function readPayRows(db: D1Database): Promise<FirstPagePayRow[]> {
	// Stays raw: uses payAskedSql and merchantKeySql SQL fragments.
	const { results } = await db
		.prepare(
			`SELECT t.id AS id, ${merchantKeySql("t")} AS key, m.display_name AS displayName, t.date AS date, -t.amount_cents AS cents
			FROM transactions t LEFT JOIN merchants m ON m.raw_name = ${merchantKeySql("t")}
			WHERE ${payAskedSql("t")} ORDER BY key, t.date`,
		)
		.all<FirstPagePayRow>();

	return results;
}

/**
 * Records a pay answer (Yes/No) over the shown deposits atomically in one D1 batch: records maybe_answers for
 * unsure guesses, updates transactions, and writes the first_tally pay record. Returns the rows changed.
 */
export async function savePayAnswer(
	db: D1Database,
	input: {
		merchantKey: string;
		deposits: Record<string, PayDeposit>;
		answer: PayAnswer;
		today: string;
		who: string;
		shownJson: string;
	},
): Promise<number> {
	const { merchantKey, deposits, answer, today, who, shownJson } = input;

	const shownWhere = `${payAskedSql("transactions")}
				AND transactions.id IN (SELECT json_extract(value, '$.id') FROM json_each(?))
				AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM transactions s
					WHERE s.id = json_extract(j.value, '$.id') AND s.date = json_extract(j.value, '$.date')
					AND -s.amount_cents = json_extract(j.value, '$.cents')
					AND ${merchantKeySql("s")} = json_extract(j.value, '$.key') AND ${payAskedSql("s")}))`;

	// Stays raw batch: json_each snapshot check + conditional maybe_answers + payAnswerStatement changes() guard.
	const [, changed] = await db.batch([
		db
			.prepare(
				`INSERT INTO maybe_answers (kind, confidence, answer, household_day)
				SELECT 'income', ${storedIncomeGuessSql("transactions")}, ?, ?
				FROM transactions WHERE ${shownWhere} AND ${askedSql("income", storedIncomeGuessSql("transactions"))}`,
			)
			.bind(answer, today, shownJson, shownJson),
		db
			.prepare(
				`UPDATE transactions SET ${PERSON_INCOME_SET_SQL} WHERE ${shownWhere}`,
			)
			.bind(answer === "yes" ? 1 : 0, who, shownJson, shownJson),
		payAnswerStatement(db, merchantKey, { [answer]: deposits }),
	]);

	return changed?.meta.changes ?? 0;
}

/**
 * True when a budget applies to the category row `alias` names in `month`: one set from that month or an earlier one, since
 * a budget takes effect from its month on. `month` is code (YYYY-MM), checked here.
 */
export function budgetAppliesSql(alias: string, month: string): string {
	if (!isRealMonth(month)) throw new Error(`not a month: ${month}`);

	return `EXISTS (SELECT 1 FROM budget_amounts b WHERE b.category_id = ${alias}.id AND b.effective_month <= '${month}')`;
}

/**
 * True when the category row `alias` names is still asked by the budgets step: active, with no budget that applies this
 * month, and no answer in first_tally. `month` is code (YYYY-MM), checked here.
 */
export function budgetAskedSql(alias: string, month: string): string {
	return `${alias}.archived = 0
		AND NOT ${budgetAppliesSql(alias, month)}
		AND NOT EXISTS (SELECT 1 FROM household_settings h WHERE h.key = 'first_tally' AND json_type(h.value, '$.budgets."' || ${alias}.id || '"') IS NOT NULL)`;
}

function noPayOrBudgetLeftSql(month: string): string {
	return `${NO_PAY_LEFT_SQL} AND NOT EXISTS (SELECT 1 FROM categories c WHERE ${budgetAskedSql("c", month)})`;
}

/**
 * The guard of the budgets stroke, as SQL: the pay and bills strokes are drawn, and no pay or budget question is left
 * (noPayOrBudgetLeftSql), and savings is answered or a goal already exists.
 */
export function budgetsStrokeGuard(month: string): string {
	return `EXISTS (SELECT 1 FROM household_settings h WHERE h.key = 'first_tally' AND json_type(h.value, '$.strokes.pay') IS NOT NULL AND json_type(h.value, '$.strokes.bills') IS NOT NULL)
		AND ${noPayOrBudgetLeftSql(month)}
		AND (EXISTS (SELECT 1 FROM household_settings h WHERE h.key = 'first_tally' AND json_type(h.value, '$.savings') IS NOT NULL) OR ${currentGoalSql(month)} IS NOT NULL)`;
}

const SAVINGS_RECORD_SQL = `json_type(value, '$.strokes.pay') IS NOT NULL AND json_type(value, '$.strokes.bills') IS NOT NULL
	AND json_type(value, '$.strokes.budgets') IS NULL AND json_type(value, '$.savings') IS NULL`;

function savingsOpenSql(month: string): string {
	return `${SAVINGS_RECORD_SQL} AND ${noPayOrBudgetLeftSql(month)}`;
}

/** True while the record has no savings answer and its budgets stroke isn't drawn. */
export async function savingsOpen(db: D1Database): Promise<boolean> {
	// Stays raw: uses json_type on household_settings.value.
	const row = await db
		.prepare(
			`SELECT EXISTS (SELECT 1 FROM household_settings WHERE key = 'first_tally' AND ${SAVINGS_RECORD_SQL}) AS open`,
		)
		.first<{ open: number }>();

	return row?.open === 1;
}

/** Copies a current goal above $0 into `first_tally.savings` while the savings question is open. */
export function savingsCopyStatement(
	db: D1Database,
	month: string,
): D1PreparedStatement {
	return db.prepare(
		`UPDATE household_settings SET value = json_set(value, '$.savings', ${currentGoalSql(month)})
		WHERE key = 'first_tally' AND ${savingsOpenSql(month)} AND ${currentGoalSql(month)} IS NOT NULL`,
	);
}

/** Writes the savings answer into `first_tally.savings` while the question is open. */
export function savingsAnswerStatement(
	db: D1Database,
	month: string,
	answer: number | "skipped",
): D1PreparedStatement {
	return db
		.prepare(
			`UPDATE household_settings SET value = json_set(value, '$.savings', COALESCE(${currentGoalSql(month)}, ?1))
			WHERE key = 'first_tally' AND ${savingsOpenSql(month)}`,
		)
		.bind(answer);
}

/** Saves the setup savings answer, optional goal row, and budgets stroke in one atomic D1 batch. */
export async function saveSetupSavingsAnswer(
	db: D1Database,
	input: {
		month: string;
		today: string;
		answer: "save" | "skip";
		cents: number;
	},
): Promise<boolean> {
	const { month, today, answer, cents } = input;

	// Stays raw batch: changes() guard between savingsAnswerStatement, savingsGoalStatement, and strokeStatement.
	const results = await db.batch([
		savingsAnswerStatement(db, month, answer === "save" ? cents : "skipped"),
		...(answer === "save"
			? [
					savingsGoalStatement(
						db,
						cents,
						month,
						`changes() > 0 AND ${currentGoalSql(month)} IS NULL`,
					),
				]
			: []),
		strokeStatement(db, "budgets", today, budgetsStrokeGuard(month)),
	]);

	return (results[0]?.meta.changes ?? 0) > 0;
}

/** Spent per category per month over `[first, last]` as Home's budget rows count it. */
export async function readMonthlySpent(
	db: D1Database,
	first: string,
	last: string,
): Promise<{ categoryId: number | null; month: string; cents: number }[]> {
	// Stays raw: uses COUNTED_JOINS, countedCategorySql, countedMonthSql, and COUNTED_SPENDING.
	const { results } = await db
		.prepare(
			`SELECT ${countedCategorySql()} AS categoryId, ${countedMonthSql()} AS month, SUM(t.amount_cents) AS cents
			FROM transactions t ${COUNTED_JOINS}
			WHERE ${COUNTED_SPENDING} AND ${countedMonthSql()} BETWEEN ?1 AND ?2
			GROUP BY categoryId, month`,
		)
		.bind(first, last)
		.all<{ categoryId: number | null; month: string; cents: number }>();

	return results;
}

/** Counts active categories and how many already have a budget applying in `month`. */
export async function readNothingAskedCounts(
	db: D1Database,
	month: string,
): Promise<{ active: number; budgeted: number } | null> {
	// Stays raw: uses budgetAppliesSql correlated EXISTS.
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS active, COALESCE(SUM(CASE WHEN ${budgetAppliesSql("c", month)} THEN 1 ELSE 0 END), 0) AS budgeted
			FROM categories c WHERE c.archived = 0`,
		)
		.first<{ active: number; budgeted: number }>();

	return row ?? null;
}

/** Active categories still asked by the budgets step, in sort order. */
export async function readBudgetsAskedCategories(
	db: D1Database,
	month: string,
): Promise<{ id: number; name: string; icon: string; color: string }[]> {
	// Stays raw: uses budgetAskedSql with json_type on first_tally.
	const { results } = await db
		.prepare(
			`SELECT c.id AS id, c.name AS name, c.icon AS icon, c.color AS color FROM categories c WHERE ${budgetAskedSql("c", month)}
			ORDER BY c.sort_order, c.id`,
		)
		.all<{ id: number; name: string; icon: string; color: string }>();

	return results;
}

/** The history's earliest transaction date, using Drizzle ORM. */
export async function readHistoryFirstDate(
	db: D1Database,
): Promise<string | null> {
	const row = await drizzle(db)
		.select({ first: min(transactions.date) })
		.from(transactions)
		.get();

	return row?.first ?? null;
}

const HISTORY_FIRST_SQL = "SELECT MIN(date) AS first FROM transactions";

function budgetWriteStatement(
	db: D1Database,
	ask: BudgetAsk,
	answer: Extract<BudgetAnswer, { cents: number }>,
	month: string,
	firstDate: string | null,
): D1PreparedStatement {
	const asked = `EXISTS (SELECT 1 FROM categories c WHERE c.id = ?1 AND ${budgetAskedSql("c", month)})`;

	const upsert =
		"ON CONFLICT (category_id, effective_month) DO UPDATE SET amount_cents = excluded.amount_cents";

	if (answer.kind === "another")
		return db
			.prepare(
				`INSERT INTO budget_amounts (category_id, effective_month, amount_cents) SELECT ?1, ?2, ?3 WHERE ${asked}
			${upsert}`,
			)
			.bind(ask.id, month, answer.cents);
	const n = Math.trunc(ask.months.length);

	const total = `SELECT COALESCE(SUM(t.amount_cents), 0) AS total FROM transactions t ${COUNTED_JOINS}
		WHERE ${COUNTED_SPENDING} AND ${countedCategorySql()} = ?1 AND ${countedMonthSql()} BETWEEN ?4 AND ?5`;

	return db
		.prepare(
			`INSERT INTO budget_amounts (category_id, effective_month, amount_cents) SELECT ?1, ?2, ?3 WHERE ${asked}
			AND (${HISTORY_FIRST_SQL}) IS ?6
			AND EXISTS (SELECT 1 FROM (${total}) s WHERE s.total > 0 AND (?3 - 1000) * ${n} < s.total AND s.total <= ?3 * ${n})
			${upsert}`,
		)
		.bind(
			ask.id,
			month,
			answer.cents,
			ask.months[0]?.month ?? "",
			ask.months[ask.months.length - 1]?.month ?? "",
			firstDate,
		);
}

/** Writes setup budget answers, optional savings copy, and the budgets stroke in one atomic D1 batch. */
export async function saveBudgetAnswersBatch(
	db: D1Database,
	today: string,
	firstDate: string | null,
	answers: { ask: BudgetAsk; answer: BudgetAnswer }[],
): Promise<number[]> {
	const month = today.slice(0, 7);
	const statements: D1PreparedStatement[] = [];
	const landings: { id: number; at: number }[] = [];

	for (const { ask, answer } of answers) {
		landings.push({ id: ask.id, at: statements.length });

		if (answer.cents === null) {
			statements.push(
				keepBudgetStatement(
					db,
					ask.id,
					answer,
					`EXISTS (SELECT 1 FROM categories c WHERE c.id = ?2 AND ${budgetAskedSql("c", month)})`,
				),
			);
		} else {
			statements.push(
				budgetWriteStatement(db, ask, answer, month, firstDate),
				keepBudgetStatement(db, ask.id, answer, "changes() > 0"),
			);
		}
	}

	statements.push(
		savingsCopyStatement(db, month),
		strokeStatement(db, "budgets", today, budgetsStrokeGuard(month)),
	);
	const results = await db.batch(statements);

	return landings.flatMap(({ at, id }) =>
		(results[at]?.meta.changes ?? 0) > 0 ? [id] : [],
	);
}

/** The active bills' names, read with Drizzle ORM. */
export async function readActiveBillNames(db: D1Database): Promise<string[]> {
	const results = await drizzle(db)
		.select({ name: bills.name })
		.from(bills)
		.where(eq(bills.active, 1))
		.all();

	return results.map((row) => row.name);
}

/** Atomically copies an existing savings goal and draws the budgets stroke if its guard holds. */
export async function settleBudgetsStroke(
	db: D1Database,
	today: string,
	month: string,
): Promise<void> {
	// Stays raw batch: savingsCopyStatement + guarded strokeStatement must run in one transaction.
	await db.batch([
		savingsCopyStatement(db, month),
		strokeStatement(db, "budgets", today, budgetsStrokeGuard(month)),
	]);
}

/** Inserts found bills and records their kept count/total in `first_tally` in one D1 batch. */
export async function saveKeptBillsBatch(
	db: D1Database,
	today: string,
	keep: BillSuggestion[],
): Promise<{ kept: number; cents: number }> {
	const statements = keep.flatMap((suggestion) => {
		const [bill, amounts] = insertBillStatements(
			db,
			{
				name: suggestion.displayName,
				amountCents: suggestion.amountCents,
				dueDay: suggestion.dueDay,
				frequency: "monthly",
				anchorMonth: null,
				// SAFETY: keepBills gets its charges from splitKeepable's `keep`, which holds only charges with a category.
				categoryId: suggestion.categoryId as number,
				merchantRawName: suggestion.rawName,
			},
			today,
		);

		return [bill, keptBillStatement(db, suggestion.amountCents), amounts];
	});

	// D1 refuses an empty batch.
	const results = statements.length > 0 ? await db.batch(statements) : [];

	const added = keep.filter(
		(_suggestion, index) => (results[index * 3]?.meta.changes ?? 0) > 0,
	);

	return {
		kept: added.length,
		cents: added.reduce((sum, bill) => sum + bill.amountCents, 0),
	};
}

/** Reads a household member's check-in state for `/home/seen` using Drizzle ORM. */
export async function readHomeSeenMember(db: D1Database, email: string) {
	return drizzle(db)
		.select({
			member: sql<number>`${householdMembers.removedAt} IS NULL`,
			last_seen_ms: sql<
				number | null
			>`unixepoch(${householdMembers.homeSeenAt}) * 1000`,
		})
		.from(householdMembers)
		.where(eq(householdMembers.email, email))
		.get();
}

/** Records a household member's `/home/seen` presence timestamp if not written within `windowMs`, using Drizzle ORM. */
export async function recordHomeSeen(
	db: D1Database,
	email: string,
	nowMs: number,
	windowMs: number,
): Promise<void> {
	await drizzle(db)
		.update(householdMembers)
		.set({
			homeSeenAt: sql`datetime(${nowMs} / 1000, 'unixepoch')`,
		})
		.where(
			and(
				eq(householdMembers.email, email),
				isNull(householdMembers.removedAt),
				or(
					isNull(householdMembers.homeSeenAt),
					sql`unixepoch(${householdMembers.homeSeenAt}) <= ${nowMs} / 1000 - ${windowMs / 1000}`,
				),
			),
		)
		.run();
}

/** Counts Plaid-sourced transactions on connected banks using Drizzle ORM. */
export async function countLivePlaidTransactions(
	db: D1Database,
): Promise<number> {
	const counted = await drizzle(db)
		.select({ total: count() })
		.from(transactions)
		.innerJoin(accounts, eq(accounts.id, transactions.accountId))
		.innerJoin(plaidItems, eq(plaidItems.id, accounts.plaidItemId))
		.where(
			and(
				isNull(plaidItems.disconnectedAt),
				isNotNull(transactions.plaidTransactionId),
			),
		)
		.get();

	return counted?.total ?? 0;
}

/** Upgrades legacy line-only `heldReadyEmail` entries to full rendered emails in one D1 batch. */
export async function upgradeLegacyHeldTries(
	db: D1Database,
	sqlText: string,
	entries: { hash: string; payloadJson: string }[],
): Promise<void> {
	if (entries.length === 0) return;

	// Stays raw batch: json_set + json_type conditional updates on household_settings.value.
	await db.batch(
		entries.map(({ hash, payloadJson }) =>
			db.prepare(sqlText).bind(hash, payloadJson),
		),
	);
}

/** Reads the `heldReadyEmail` JSON text from `first_tally`. */
export async function readHeldReadyEmailText(
	db: D1Database,
): Promise<string | null> {
	// Stays raw: json_extract on household_settings.value.
	const row = await db
		.prepare(
			"SELECT json_extract(value, '$.heldReadyEmail') AS held FROM household_settings WHERE key = 'first_tally'",
		)
		.first<{ held: string | null }>();

	return row?.held ?? null;
}

/** Runs a parameterized JSON update statement on `first_tally` (drop/release/recover/claim). */
export async function runFirstTallyJsonUpdate(
	db: D1Database,
	sqlText: string,
	...binds: (string | number | null)[]
): Promise<number> {
	// Stays raw: json_* updates on household_settings.value with dynamic guards.
	const res = await db
		.prepare(sqlText)
		.bind(...binds)
		.run();

	return res.meta.changes ?? 0;
}
