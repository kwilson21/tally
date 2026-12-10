import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { isUnsure } from "../../src/ai/maybe";
import { AI_SWITCHES_ALL_ON, type AiSwitches } from "../../src/db/ai-switches";
import { addNeverSuggest } from "../../src/db/never-suggest";
import {
	categoryAskedSql,
	incomeAskedSql,
	suggestionQueue,
	transferAskedSql,
} from "../../src/db/suggestions-queue";
import { getTransaction } from "../../src/db/transactions";
import { resetDemo } from "../../src/demo/reset";
import { suggestions } from "../../src/routes/suggestions";
import { seedMerchant } from "../helpers/merchants";
import { isMethod } from "../helpers/present";

// The one review screen's queue (spec §8.6, decisions 79 and 101, issue #195): every "Maybe …" a person
// hasn't answered, one item at a time, in the order money first, then categories, new categories, names.
// The Band on Settings shows exactly this list's length.

const db = env.DB;

const ALL_OFF_CATEGORIES: AiSwitches = {
	...AI_SWITCHES_ALL_ON,
	categories: false,
};

let account = 0;
let eatingOut = 0;

async function transaction(fields: {
	date?: string;
	amount: number;
	raw: string;
	merchantName?: string | null;
	categoryId?: number | null;
	categorySource?: string | null;
	categoryConfidence?: number | null;
	jevCategoryId?: number | null;
	flagIncome?: number;
	incomeSource?: string | null;
	incomeConfidence?: number | null;
	creditReviewed?: number;
	creditReviewedBy?: string | null;
	flagTransfer?: number;
	excluded?: number;
	excludedSource?: string | null;
	transferConfidence?: number | null;
	suggestionId?: number | null;
}): Promise<number> {
	const row = await db
		.prepare(
			`INSERT INTO transactions (plaid_transaction_id, account_id, date, amount_cents, raw_name, merchant_name,
				category_id, category_source, category_confidence, jev_category_id, flag_income, income_source,
				income_confidence, credit_reviewed, credit_reviewed_by, flag_transfer, excluded, excluded_source,
				transfer_confidence, category_suggestion_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		)
		.bind(
			`plaid-${crypto.randomUUID()}`,
			account,
			fields.date ?? "2026-10-03",
			fields.amount,
			fields.raw,
			fields.merchantName ?? null,
			fields.categoryId ?? null,
			fields.categorySource ?? null,
			fields.categoryConfidence ?? null,
			fields.jevCategoryId ?? null,
			fields.flagIncome ?? 0,
			fields.incomeSource ?? null,
			fields.incomeConfidence ?? null,
			fields.creditReviewed ?? 0,
			fields.creditReviewedBy ?? null,
			fields.flagTransfer ?? 0,
			fields.excluded ?? 0,
			fields.excludedSource ?? null,
			fields.transferConfidence ?? null,
			fields.suggestionId ?? null,
		)
		.first<{ id: number }>();

	return row?.id ?? 0;
}

/** One of each kind: a paycheck guess, a transfer guess, a category guess, a new category and a name. */
async function oneOfEachKind() {
	const income = await transaction({
		amount: -250000,
		raw: "VENMO PAYMENT",
		incomeConfidence: 0.5,
		date: "2026-10-02",
	});

	const transfer = await transaction({
		amount: 20000,
		raw: "CHASE CARD PAYMENT",
		transferConfidence: 0.5,
		date: "2026-10-02",
	});

	const category = await transaction({
		amount: 2300,
		raw: "SQ *LUPITAS TAQ 2210",
		jevCategoryId: eatingOut,
		categoryConfidence: 0.5,
		date: "2026-10-02",
	});

	const suggestion = await db
		.prepare(
			"INSERT INTO category_suggestions (name, status) VALUES ('Pet Care', 'pending') RETURNING id",
		)
		.first<{ id: number }>();

	for (const raw of ["CHEWY.COM 1", "PETSMART 22"]) {
		await transaction({
			amount: 4500,
			raw,
			suggestionId: suggestion?.id ?? null,
			jevCategoryId: null,
		});
	}

	await seedMerchant(db, {
		key: "BLUE BOTTLE COF",
		status: "pending",
		names: ["Blue Bottle Coffee"],
	});
	await transaction({ amount: 600, raw: "BLUE BOTTLE COF" });

	return { income, transfer, category, suggestion: suggestion?.id ?? 0 };
}

beforeEach(async () => {
	await resetDemo(db, "2026-09-22");
	await db.batch([
		db.prepare("DELETE FROM never_suggest_rules"),
		db.prepare("DELETE FROM bill_payments"),
		db.prepare("DELETE FROM transactions"),
		db.prepare("DELETE FROM merchant_suggested_names"),
		db.prepare("DELETE FROM merchants"),
		db.prepare("DELETE FROM category_suggestions"),
	]);

	const acc = await db
		.prepare("SELECT id FROM accounts WHERE type != 'cash' ORDER BY id LIMIT 1")
		.first<{ id: number }>();

	account = acc?.id ?? 1;

	const cat = await db
		.prepare("SELECT id FROM categories WHERE name = 'Eating Out'")
		.first<{ id: number }>();

	eatingOut = cat?.id ?? 0;
});

describe("suggestionQueue", () => {
	it("holds one item of each kind, and the Band's count is the number of items", async () => {
		await oneOfEachKind();
		const queue = await suggestionQueue(db, AI_SWITCHES_ALL_ON);
		expect(queue.map((item) => item.kind)).toEqual([
			"income",
			"transfer",
			"category",
			"new_category",
			"name",
		]);
		expect(queue).toHaveLength(5);
	});

	it("asks every pending new category, not only the ten busiest, so the count covers them all", async () => {
		for (let n = 0; n < 11; n++) {
			const suggestion = await db
				.prepare(
					"INSERT INTO category_suggestions (name, status) VALUES (?, 'pending') RETURNING id",
				)
				.bind(`Club ${n}`)
				.first<{ id: number }>();

			await transaction({
				amount: 1000 + n,
				raw: `CLUB ${n}`,
				suggestionId: suggestion?.id ?? null,
				jevCategoryId: null,
			});
		}

		const queue = await suggestionQueue(db, AI_SWITCHES_ALL_ON);
		expect(queue.filter((item) => item.kind === "new_category")).toHaveLength(
			11,
		);
		expect(queue).toHaveLength(11);
	});

	it("orders money first: income, then transfers, categories, new categories and names", async () => {
		await oneOfEachKind();

		const kinds = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).map(
			(item) => item.kind,
		);

		expect(kinds.indexOf("income")).toBeLessThan(kinds.indexOf("transfer"));
		expect(kinds.indexOf("transfer")).toBeLessThan(kinds.indexOf("category"));
		expect(kinds.indexOf("category")).toBeLessThan(
			kinds.indexOf("new_category"),
		);
		expect(kinds.indexOf("new_category")).toBeLessThan(kinds.indexOf("name"));
	});

	it("lists the newest first within a kind", async () => {
		await transaction({
			amount: -1000,
			raw: "OLD PAYER",
			incomeConfidence: 0.5,
			date: "2026-09-10",
		});

		const newer = await transaction({
			amount: -1000,
			raw: "NEW PAYER",
			incomeConfidence: 0.5,
			date: "2026-09-20",
		});

		const incomes = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).filter(
			(item) => item.kind === "income",
		);

		expect(incomes[0]).toMatchObject({ transactionId: newer });
	});

	it("leaves out a Maybe the person already answered, and a sure guess", async () => {
		await transaction({
			amount: -1000,
			raw: "ANSWERED",
			incomeConfidence: 0.5,
			creditReviewedBy: "user",
			creditReviewed: 1,
		});
		await transaction({
			amount: -1000,
			raw: "SURE PAYER",
			incomeConfidence: 0.95,
		});
		await transaction({
			amount: 2000,
			raw: "SETTLED TRANSFER",
			transferConfidence: 0.5,
			excludedSource: "user",
		});
		expect(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).toEqual([]);
	});

	it("follows each switch: Guess categories hides categories, transfers and new categories; Spot paychecks hides income", async () => {
		await oneOfEachKind();

		const kinds = (await suggestionQueue(db, ALL_OFF_CATEGORIES)).map(
			(item) => item.kind,
		);

		expect(kinds).toEqual(["income", "name"]);

		const noIncome = await suggestionQueue(db, {
			...AI_SWITCHES_ALL_ON,
			income: false,
		});

		expect(noIncome.map((item) => item.kind)).not.toContain("income");
	});

	it("with Suggest store names off, a bank-sent name is still asked and no Tally guess is", async () => {
		await seedMerchant(db, {
			key: "BLUE BOTTLE COF",
			status: "pending",
			names: ["Blue Bottle Coffee"],
		});
		await seedMerchant(db, {
			key: "Petsmart",
			status: "pending",
			names: ["Petsmart"],
		});
		await transaction({ amount: 600, raw: "BLUE BOTTLE COF" });
		await transaction({
			amount: 1200,
			raw: "PETSMART*ONLINE 0022",
			merchantName: "Petsmart",
		});

		const queue = await suggestionQueue(db, {
			...AI_SWITCHES_ALL_ON,
			names: false,
		});

		const names = queue.filter((item) => item.kind === "name");
		expect(names).toHaveLength(1);
		expect(names[0]).toMatchObject({ merchantKey: "Petsmart" });
	});

	it("a Never-suggest income line hides that store's income guess only", async () => {
		await transaction({
			amount: -1000,
			raw: "VENMO PAYMENT",
			incomeConfidence: 0.5,
		});
		await transaction({
			amount: -1000,
			raw: "VENMO OTHER",
			incomeConfidence: 0.5,
		});
		await addNeverSuggest(db, {
			merchantKey: "VENMO PAYMENT",
			kind: "income",
			decidedOn: "2026-10-03",
		});
		const left = await suggestionQueue(db, AI_SWITCHES_ALL_ON);
		expect(
			left.map((item) => item.kind === "income" && item.merchantKey),
		).toEqual(["VENMO OTHER"]);
	});

	it("a new-category rule takes that store out of the suggestion, and drops it when no store is left", async () => {
		const { suggestion } = await oneOfEachKind();
		await addNeverSuggest(db, {
			merchantKey: "CHEWY.COM 1",
			kind: "new_category",
			decidedOn: "2026-10-03",
		});

		const kept = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).find(
			(item) => item.kind === "new_category",
		);

		expect(kept).toMatchObject({ suggestionId: suggestion });
		expect(
			kept?.kind === "new_category"
				? kept.stores.map((s) => s.merchantKey)
				: [],
		).toEqual(["PETSMART 22"]);
		await addNeverSuggest(db, {
			merchantKey: "PETSMART 22",
			kind: "new_category",
			decidedOn: "2026-10-03",
		});

		const gone = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).filter(
			(item) => item.kind === "new_category",
		);

		expect(gone).toEqual([]);
	});

	it("never asks about a refund linked to a purchase: its exclusion or income mark would change the purchase's refunds", async () => {
		const purchase = await transaction({ amount: 5000, raw: "SHOP PURCHASE" });
		await db
			.prepare(
				`INSERT INTO transactions (plaid_transaction_id, account_id, date, amount_cents, raw_name,
					income_confidence, transfer_confidence, refund_of_id)
				VALUES (?, ?, '2026-10-03', -5000, 'SHOP REFUND', 0.5, 0.5, ?)`,
			)
			.bind(`plaid-${crypto.randomUUID()}`, account, purchase)
			.run();
		expect(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).toEqual([]);
	});

	it("keeps a credit linked to a purchase out of the category queue, as its row shows no Maybe, and asks it once the purchase is left out", async () => {
		const purchase = await transaction({ amount: 5000, raw: "SHOP PURCHASE" });

		const refund = await transaction({
			amount: -2000,
			raw: "SHOP REFUND",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
			creditReviewed: 1,
		});

		await db
			.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
			.bind(purchase, refund)
			.run();

		const categories = async () =>
			(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap((item) =>
				item.kind === "category" ? [item.transactionId] : [],
			);

		expect(await categories()).toEqual([]);
		await db
			.prepare("UPDATE transactions SET excluded = 1 WHERE id = ?")
			.bind(purchase)
			.run();
		expect(await categories()).toEqual([refund]);
	});

	it("asks about an excluded credit that pays a bill, as its row shows it as Maybe income, and not one left out", async () => {
		const paying = await transaction({
			amount: -250000,
			raw: "CARD PAYMENT CREDIT",
			incomeConfidence: 0.5,
			excluded: 1,
		});

		await transaction({
			amount: -250000,
			raw: "LEFT OUT CREDIT",
			incomeConfidence: 0.5,
			excluded: 1,
		});

		const bill = await db
			.prepare(
				"INSERT INTO bills (name, amount_cents, due_day, frequency, merchant_raw_name) VALUES ('Card', 250000, 1, 'monthly', 'CARD PAYMENT CREDIT') RETURNING id",
			)
			.first<{ id: number }>();

		await db
			.prepare(
				"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
			.bind(bill?.id, paying)
			.run();

		const income = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap(
			(item) => (item.kind === "income" ? [item.transactionId] : []),
		);

		expect(income).toEqual([paying]);
	});

	it("asks about an excluded credit that pays a planned expense, as its row shows it as Maybe income", async () => {
		const paying = await transaction({
			amount: -250000,
			raw: "PLAN PAYMENT CREDIT",
			incomeConfidence: 0.5,
			excluded: 1,
		});

		await db
			.prepare(
				"INSERT INTO planned_expenses(name,amount_cents,month,transaction_id,created_by) VALUES('Car registration',250000,'2026-10',?,'demo')",
			)
			.bind(paying)
			.run();

		const income = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap(
			(item) => (item.kind === "income" ? [item.transactionId] : []),
		);

		expect(income).toEqual([paying]);
	});

	it("never asks a transfer about a payment linked to a bill, since leaving it out can't take it out of the budget", async () => {
		const paying = await transaction({
			amount: 20000,
			raw: "CHASE CARD PAYMENT",
			transferConfidence: 0.5,
		});

		const unlinked = await transaction({
			amount: 20000,
			raw: "CHASE CARD OTHER",
			transferConfidence: 0.5,
		});

		const bill = await db
			.prepare(
				"INSERT INTO bills (name, amount_cents, due_day, frequency, merchant_raw_name) VALUES ('Card', 20000, 1, 'monthly', 'CHASE CARD PAYMENT') RETURNING id",
			)
			.first<{ id: number }>();

		await db
			.prepare(
				"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
			.bind(bill?.id, paying)
			.run();

		const transfers = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap(
			(item) => (item.kind === "transfer" ? [item.transactionId] : []),
		);

		expect(transfers).toEqual([unlinked]);
	});

	it("never asks a category for a transaction a person or Tally left out of the budget", async () => {
		await transaction({
			amount: 2300,
			raw: "LEFT OUT TAQ",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
			excluded: 1,
		});
		expect(
			(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).filter(
				(item) => item.kind === "category",
			),
		).toEqual([]);
	});

	it("asks the category of an excluded transaction that pays a bill, as its row shows the Maybe, and not one left out", async () => {
		const paying = await transaction({
			amount: 2300,
			raw: "GYM MEMBERSHIP",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
			excluded: 1,
		});

		await transaction({
			amount: 2300,
			raw: "LEFT OUT TAQ",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
			excluded: 1,
		});

		const bill = await db
			.prepare(
				"INSERT INTO bills (name, amount_cents, due_day, frequency, merchant_raw_name) VALUES ('Gym', 2300, 1, 'monthly', 'GYM MEMBERSHIP') RETURNING id",
			)
			.first<{ id: number }>();

		await db
			.prepare(
				"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
			.bind(bill?.id, paying)
			.run();

		const categories = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap(
			(item) => (item.kind === "category" ? [item.transactionId] : []),
		);

		expect(categories).toEqual([paying]);
	});

	it("asks no category about a credit held for review until a person or Tally reviews it, as Organize leaves it out, but still asks money out", async () => {
		const held = await transaction({
			amount: -2500,
			raw: "VENMO 123",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		const spent = await transaction({
			amount: 2300,
			raw: "SQ *LUPITAS TAQ 2210",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		const categories = async () =>
			(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap((item) =>
				item.kind === "category" ? [item.transactionId] : [],
			);

		expect(await categories()).toEqual([spent]);
		expect(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).toHaveLength(1);
		await db
			.prepare("UPDATE transactions SET credit_reviewed = 1 WHERE id = ?")
			.bind(held)
			.run();
		expect((await categories()).sort()).toEqual([held, spent].sort());
	});

	it("is empty when nothing waits", async () => {
		expect(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).toEqual([]);
	});
});

describe("a card's label is the transaction's own name, else its store's (spec §5)", () => {
	async function amazon() {
		await db
			.prepare(
				"INSERT INTO merchants (raw_name, display_name) VALUES ('AMAZON', 'Amazon')",
			)
			.run();
	}

	it("labels an income, transfer and category item by its own name, and keeps its store and key", async () => {
		await amazon();

		const income = await transaction({
			amount: -250000,
			raw: "AMAZON",
			incomeConfidence: 0.5,
		});

		const transfer = await transaction({
			amount: 20000,
			raw: "AMAZON",
			transferConfidence: 0.5,
		});

		const category = await transaction({
			amount: 2300,
			raw: "AMAZON",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		for (const id of [income, transfer, category])
			await db
				.prepare(
					"UPDATE transactions SET own_name = 'Birthday gift' WHERE id = ?",
				)
				.bind(id)
				.run();
		const queue = await suggestionQueue(db, AI_SWITCHES_ALL_ON);
		expect(queue.map((item) => item.kind)).toEqual([
			"income",
			"transfer",
			"category",
		]);

		for (const item of queue)
			expect(item).toMatchObject({
				label: "Birthday gift",
				merchant: "Amazon",
				merchantKey: "AMAZON",
			});
	});

	it("labels a new category's row by its own name, and its stores by the store's name", async () => {
		await amazon();

		const suggestion = await db
			.prepare(
				"INSERT INTO category_suggestions (name, status) VALUES ('Gifts', 'pending') RETURNING id",
			)
			.first<{ id: number }>();

		const named = await transaction({
			amount: 4500,
			raw: "AMAZON",
			suggestionId: suggestion?.id ?? null,
			jevCategoryId: null,
		});

		const plain = await transaction({
			amount: 3100,
			raw: "AMAZON",
			suggestionId: suggestion?.id ?? null,
			jevCategoryId: null,
		});

		await db
			.prepare(
				"UPDATE transactions SET own_name = 'Birthday gift' WHERE id = ?",
			)
			.bind(named)
			.run();

		const newCategory = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).find(
			(item) => item.kind === "new_category",
		);

		if (newCategory?.kind !== "new_category")
			throw new Error("the new category was not asked");
		expect(newCategory.stores).toEqual([
			{ merchantKey: "AMAZON", merchant: "Amazon" },
		]);

		const rows = Object.fromEntries(
			newCategory.rows.map((row) => [row.transactionId, row]),
		);

		expect(rows[named]).toMatchObject({
			label: "Birthday gift",
			merchant: "Amazon",
			merchantKey: "AMAZON",
		});
		expect(rows[plain]).toMatchObject({ label: "Amazon", merchant: "Amazon" });
	});
});

describe("transferAskedSql", () => {
	it("matches only a plain unsure transfer, the same check the queue and the Yes and No writes share", async () => {
		const plain = await transaction({
			amount: 20000,
			raw: "PLAIN TRANSFER",
			transferConfidence: 0.5,
		});

		await transaction({
			amount: 20000,
			raw: "USER INCLUDED",
			transferConfidence: 0.5,
			excludedSource: "user",
		});
		await transaction({
			amount: 20000,
			raw: "LEFT OUT BY TALLY",
			transferConfidence: 0.5,
			excluded: 1,
		});
		await transaction({
			amount: 20000,
			raw: "FLAGGED TRANSFER",
			transferConfidence: 0.5,
			flagTransfer: 1,
		});
		await transaction({ amount: 20000, raw: "JEV SURE NOW" });
		await transaction({
			amount: 20000,
			raw: "INCOME ROW",
			transferConfidence: 0.5,
			flagIncome: 1,
		});

		const declined = await transaction({
			amount: 20000,
			raw: "DECLINED TRANSFER",
			transferConfidence: 0.5,
		});

		await db
			.prepare(
				"UPDATE transactions SET transfer_maybe_declined = 1 WHERE id = ?",
			)
			.bind(declined)
			.run();

		const bill = await db
			.prepare(
				"INSERT INTO bills (name, amount_cents, due_day, frequency, merchant_raw_name) VALUES ('Card', 20000, 1, 'monthly', 'LINKED PAYMENT') RETURNING id",
			)
			.first<{ id: number }>();

		const paying = await transaction({
			amount: 20000,
			raw: "LINKED PAYMENT",
			transferConfidence: 0.5,
		});

		await db
			.prepare(
				"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
			.bind(bill?.id, paying)
			.run();

		const asked = await db
			.prepare(
				`SELECT id FROM transactions WHERE ${transferAskedSql("transactions")} ORDER BY id`,
			)
			.all<{ id: number }>();

		expect(asked.results.map((row) => row.id)).toEqual([plain]);
	});

	it("never matches a store with a Never suggest transfer line, so a stale Yes or No can't answer it either", async () => {
		const lined = await transaction({
			amount: 20000,
			raw: "NEVER TRANSFER",
			transferConfidence: 0.5,
		});

		await addNeverSuggest(db, {
			merchantKey: "NEVER TRANSFER",
			kind: "transfer",
			decidedOn: "2026-10-03",
		});

		const asked = await db
			.prepare(
				`SELECT id FROM transactions WHERE ${transferAskedSql("transactions")}`,
			)
			.all<{ id: number }>();

		expect(asked.results.map((row) => row.id)).not.toContain(lined);
		expect(
			(await suggestionQueue(db, AI_SWITCHES_ALL_ON)).filter(
				(item) => item.kind === "transfer",
			),
		).toEqual([]);
	});

	it("never asks a held credit (not reviewed, so not spending yet) as a transfer, but asks a reviewed one (decision 70)", async () => {
		const held = await transaction({
			amount: -20000,
			raw: "HELD CREDIT",
			transferConfidence: 0.5,
		});

		const reviewed = await transaction({
			amount: -20000,
			raw: "REVIEWED CREDIT",
			transferConfidence: 0.5,
			creditReviewed: 1,
			creditReviewedBy: "user",
		});

		const asked = await db
			.prepare(
				`SELECT id FROM transactions WHERE ${transferAskedSql("transactions")}`,
			)
			.all<{ id: number }>();

		expect(asked.results.map((row) => row.id)).not.toContain(held);
		expect(asked.results.map((row) => row.id)).toContain(reviewed);

		const transfers = (await suggestionQueue(db, AI_SWITCHES_ALL_ON)).flatMap(
			(item) => (item.kind === "transfer" ? [item.transactionId] : []),
		);

		expect(transfers).toContain(reviewed);
		expect(transfers).not.toContain(held);
	});
});

describe("incomeAskedSql", () => {
	it("matches only a plain unsure credit, the same check the queue and the Yes and No writes share", async () => {
		const plain = await transaction({
			amount: -250000,
			raw: "PLAIN CREDIT",
			incomeConfidence: 0.5,
		});

		const reviewed = await transaction({
			amount: -250000,
			raw: "REVIEWED CREDIT",
			incomeConfidence: 0.5,
			creditReviewed: 1,
			creditReviewedBy: "user",
		});

		const leftOut = await transaction({
			amount: -250000,
			raw: "LEFT OUT CREDIT",
			incomeConfidence: 0.5,
			excluded: 1,
		});

		const declined = await transaction({
			amount: -250000,
			raw: "DECLINED CREDIT",
			incomeConfidence: 0.5,
		});

		await db
			.prepare("UPDATE transactions SET income_maybe_declined = 1 WHERE id = ?")
			.bind(declined)
			.run();

		const neverLine = await transaction({
			amount: -250000,
			raw: "NEVER INCOME",
			incomeConfidence: 0.5,
		});

		await addNeverSuggest(db, {
			merchantKey: "NEVER INCOME",
			kind: "income",
			decidedOn: "2026-10-01",
		});

		const jevSaid = await transaction({
			amount: -250000,
			raw: "JEV CREDIT",
			incomeConfidence: 0.5,
			incomeSource: "jev",
		});

		const userSaid = await transaction({
			amount: -250000,
			raw: "USER CREDIT",
			incomeConfidence: 0.5,
			incomeSource: "user",
		});

		const cleared = await transaction({
			amount: -250000,
			raw: "CLEARED CREDIT",
			incomeConfidence: null,
		});

		const purchase = await transaction({ amount: 2300, raw: "LUPITAS" });

		const refund = await transaction({
			amount: -2300,
			raw: "REFUND",
			incomeConfidence: 0.5,
		});

		await db
			.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
			.bind(purchase, refund)
			.run();

		const bill = await db
			.prepare(
				"INSERT INTO bills (name, amount_cents, due_day, frequency, merchant_raw_name) VALUES ('Card', 250000, 1, 'monthly', 'BILL CREDIT') RETURNING id",
			)
			.first<{ id: number }>();

		const paysBill = await transaction({
			amount: -250000,
			raw: "BILL CREDIT",
			incomeConfidence: 0.5,
			excluded: 1,
		});

		await db
			.prepare(
				"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
			.bind(bill?.id, paysBill)
			.run();

		const counted = async (id: number) =>
			(
				await db
					.prepare(
						`SELECT COUNT(*) AS n FROM transactions WHERE id = ? AND ${incomeAskedSql("transactions")}`,
					)
					.bind(id)
					.first<{ n: number }>()
			)?.n;

		const asked = Object.fromEntries(
			await Promise.all(
				Object.entries({
					plain,
					reviewed,
					leftOut,
					declined,
					neverLine,
					jevSaid,
					userSaid,
					cleared,
					refund,
					paysBill,
				}).map(async ([name, id]) => [name, await counted(id)]),
			),
		);

		expect(asked).toEqual({
			plain: 1,
			reviewed: 0,
			leftOut: 0,
			declined: 0,
			neverLine: 0,
			jevSaid: 0,
			userSaid: 0,
			cleared: 0,
			refund: 0,
			paysBill: 1,
		});
	});
});

describe("the Maybe range: the queue's SQL and the Yes and No writes agree with isUnsure at every edge", () => {
	// Each edge with the values either side of it: 0.2 and 0.8 are sure for income (the basis points floor to 2000 and
	// 8000), 0.20005 floors to 2000 too, and 0.2001 and 0.7999 are the first unsure values on each side. A transfer
	// is asked only from the 40% floor, so 0.3999 is unasked and 0.40 and 0.40005 are the first asked values.
	const EDGES = [
		0.1, 0.2, 0.20005, 0.2001, 0.3999, 0.4, 0.40005, 0.5, 0.7999, 0.8, 0.95,
	];

	it("asks an income or a transfer guess exactly when isUnsure does", async () => {
		for (const confidence of EDGES) {
			const credit = await transaction({
				amount: -250000,
				raw: `EDGE CREDIT ${confidence}`,
				incomeConfidence: confidence,
			});

			const transfer = await transaction({
				amount: 20000,
				raw: `EDGE TRANSFER ${confidence}`,
				transferConfidence: confidence,
			});

			const counted = async (sql: string, id: number) =>
				(
					await db
						.prepare(
							`SELECT COUNT(*) AS n FROM transactions WHERE id = ? AND ${sql}`,
						)
						.bind(id)
						.first<{ n: number }>()
				)?.n;

			expect(
				await counted(incomeAskedSql("transactions"), credit),
				`income at ${confidence}`,
			).toBe(isUnsure(confidence, "income") ? 1 : 0);
			expect(
				await counted(transferAskedSql("transactions"), transfer),
				`transfer at ${confidence}`,
			).toBe(isUnsure(confidence, "transfer") ? 1 : 0);
		}
	});

	// The review screen's own route, so the Yes and No writes run as they do in the app.
	const screen = new Hono<{ Bindings: Env; Variables: { actor: string } }>();
	screen.use("*", async (c, next) => {
		c.set("actor", "test@example.com");
		await next();
	});
	screen.route("/", suggestions);
	const BASE = "http://tally.test";
	const STALE = "That one was already answered.";

	const answerOn = (fields: Record<string, string>, DB: D1Database) =>
		screen.request(
			"/settings/suggestions",
			{
				method: "POST",
				headers: {
					Origin: BASE,
					"HX-Request": "true",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams(fields).toString(),
			},
			{ ...env, DB },
			{ waitUntil() {}, passThroughOnException() {}, props: {} },
		);

	const toastOf = (res: Response) => {
		const trigger: { toast?: { message: string } } = JSON.parse(
			res.headers.get("HX-Trigger") ?? "{}",
		);

		return trigger.toast?.message;
	};

	/** The four answers the screen writes (src/routes/suggestions.tsx): the statement each starts with, and the column it sets. */
	const WRITES = [
		{
			kind: "income",
			answer: "yes",
			amount: -250000,
			write: "UPDATE transactions SET flag_income = ?",
			column: "flag_income",
		},
		{
			kind: "income",
			answer: "no",
			amount: -250000,
			write: "UPDATE transactions SET income_maybe_declined = 1",
			column: "income_maybe_declined",
		},
		{
			kind: "transfer",
			answer: "yes",
			amount: 20000,
			write: "UPDATE transactions SET excluded = 1",
			column: "excluded",
		},
		{
			kind: "transfer",
			answer: "no",
			amount: 20000,
			write: "UPDATE transactions SET transfer_maybe_declined = 1",
			column: "transfer_maybe_declined",
		},
	] as const;

	/** The DB, with `rival` run just before the write whose SQL starts with `prefix`: the guess moves after the queue read. */
	function racing(prefix: string, rival: () => Promise<D1Result>): D1Database {
		let raced = false;
		// The statements a batch runs are the real ones, and a batch that holds a racing write fires the rival first.
		const real = new WeakMap<object, D1PreparedStatement>();
		const racingWrites = new WeakSet<object>();

		const fire = async () => {
			if (!raced) {
				raced = true;
				await rival();
			}
		};

		const guard = (
			statement: D1PreparedStatement,
			hit: boolean,
		): D1PreparedStatement => {
			const proxy = new Proxy(statement, {
				get(target, prop) {
					if (prop === "bind")
						return (...values: unknown[]) => guard(target.bind(...values), hit);

					if (prop === "run" || prop === "all")
						return async () => {
							if (hit) await fire();

							return prop === "run" ? target.run() : target.all();
						};

					const value: unknown = Object(target)[prop];

					return isMethod(value) ? value.bind(target) : value;
				},
			});

			real.set(proxy, statement);

			if (hit) racingWrites.add(proxy);

			return proxy;
		};

		return new Proxy(db, {
			get(target, prop) {
				if (prop === "prepare")
					return (sql: string) =>
						guard(target.prepare(sql), sql.startsWith(prefix));

				if (prop === "batch")
					return async (statements: D1PreparedStatement[]) => {
						if (statements.some((s) => racingWrites.has(s))) await fire();

						return target.batch(statements.map((s) => real.get(s) ?? s));
					};

				const value: unknown = Object(target)[prop];

				return isMethod(value) ? value.bind(target) : value;
			},
		});
	}

	it("a Yes or No writes an income or transfer guess exactly when isUnsure does, and a guess that has moved out of the range is stale", async () => {
		for (const confidence of EDGES) {
			for (const { kind, answer, amount, write, column } of WRITES) {
				// The queue reads the guess as 0.5, so the item is asked; the edge is set just before the write.
				const id = await transaction({
					amount,
					raw: `EDGE ${kind} ${answer} ${confidence}`,
					...(kind === "income"
						? { incomeConfidence: 0.5 }
						: { transferConfidence: 0.5 }),
				});

				const res = await answerOn(
					{ id: `${kind}-${id}`, answer },
					racing(write, () =>
						db
							.prepare(
								`UPDATE transactions SET ${kind}_confidence = ? WHERE id = ?`,
							)
							.bind(confidence, id)
							.run(),
					),
				);

				const saved = await db
					.prepare(`SELECT ${column} AS value FROM transactions WHERE id = ?`)
					.bind(id)
					.first<{ value: number }>();

				const label = `${kind} ${answer} at ${confidence}`;
				const unsure = isUnsure(confidence, kind);

				if (unsure) {
					expect(toastOf(res), label).not.toBe(STALE);
					expect(saved?.value, label).toBe(1);
				} else {
					expect(toastOf(res), label).toBe(STALE);
					expect(saved?.value, label).toBe(0);
				}

				// The answer record (maybe_answers) is written exactly when the answer changed the guess (decision 155).
				expect(
					await db
						.prepare(
							"SELECT COUNT(*) AS n FROM maybe_answers WHERE kind = ? AND answer = ? AND confidence = ?",
						)
						.bind(kind, answer, confidence)
						.first<{ n: number }>(),
					`record for ${label}`,
				).toEqual({ n: unsure ? 1 : 0 });
			}
		}
	});

	it("a row shows its category Maybe at 40% and above, and no Maybe below the floor", async () => {
		const below = await transaction({
			amount: 2300,
			raw: "ROW BELOW FLOOR",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.39,
		});

		const atFloor = await transaction({
			amount: 2300,
			raw: "ROW AT FLOOR",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.4,
		});

		expect((await getTransaction(db, below))?.maybeCategoryName).toBeNull();
		expect((await getTransaction(db, atFloor))?.maybeCategoryName).toBe(
			"Eating Out",
		);
	});

	it("a category Yes after Tally's guess moved below the 40% floor changes nothing and records nothing", async () => {
		const id = await transaction({
			amount: 2300,
			raw: "FLOOR MOVED",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		const res = await answerOn(
			{ id: `category-${id}`, answer: "yes" },
			racing("UPDATE transactions SET category_id = ?", () =>
				db
					.prepare(
						"UPDATE transactions SET category_confidence = ? WHERE id = ?",
					)
					.bind(0.39, id)
					.run(),
			),
		);

		expect(toastOf(res)).toBe(STALE);
		expect(
			await db
				.prepare(
					"SELECT category_id, category_source FROM transactions WHERE id = ?",
				)
				.bind(id)
				.first(),
		).toEqual({ category_id: null, category_source: null });
		expect(
			await db
				.prepare("SELECT COUNT(*) AS n FROM maybe_answers")
				.first<{ n: number }>(),
		).toEqual({ n: 0 });
	});
});

describe("categoryAskedSql", () => {
	it("matches only a plain unsure category guess, the same check the queue and the Something else and Yes writes share", async () => {
		const retired = await db
			.prepare(
				"INSERT INTO categories (name, icon, color, archived) VALUES ('Retired', 'gas', 'cat-slate', 1) RETURNING id",
			)
			.first<{ id: number }>();

		const plain = await transaction({
			amount: 2300,
			raw: "PLAIN SPEND",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		const userSet = await transaction({
			amount: 2300,
			raw: "USER SET",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
			categorySource: "user",
		});

		const sure = await transaction({
			amount: 2300,
			raw: "SURE SPEND",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.9,
		});

		const archived = await transaction({
			amount: 2300,
			raw: "RETIRED SPEND",
			jevCategoryId: retired?.id ?? null,
			categoryConfidence: 0.5,
		});

		const held = await transaction({
			amount: -2500,
			raw: "HELD CREDIT",
			jevCategoryId: eatingOut,
			categoryConfidence: 0.5,
		});

		const counted = async (id: number) =>
			(
				await db
					.prepare(
						`SELECT COUNT(*) AS n FROM transactions WHERE id = ? AND ${categoryAskedSql("transactions")}`,
					)
					.bind(id)
					.first<{ n: number }>()
			)?.n;

		const asked = Object.fromEntries(
			await Promise.all(
				Object.entries({ plain, userSet, sure, archived, held }).map(
					async ([name, id]) => [name, await counted(id)],
				),
			),
		);

		expect(asked).toEqual({
			plain: 1,
			userSet: 0,
			sure: 0,
			archived: 0,
			held: 0,
		});
	});

	it("asks a category guess from the 40% floor up to, not including, 80%, the same as isUnsure", async () => {
		const EXPECTED: [number, number][] = [
			[0.3999, 0],
			[0.4, 1],
			[0.40005, 1],
			[0.7999, 1],
			[0.8, 0],
		];

		for (const [confidence, asked] of EXPECTED) {
			const id = await transaction({
				amount: 2300,
				raw: `FLOOR CATEGORY ${confidence}`,
				jevCategoryId: eatingOut,
				categoryConfidence: confidence,
			});

			const counted = await db
				.prepare(
					`SELECT COUNT(*) AS n FROM transactions WHERE id = ? AND ${categoryAskedSql("transactions")}`,
				)
				.bind(id)
				.first<{ n: number }>();

			expect(counted?.n, `category at ${confidence}`).toBe(asked);
			expect(
				isUnsure(confidence, "category") ? 1 : 0,
				`isUnsure at ${confidence}`,
			).toBe(asked);
		}
	});
});
