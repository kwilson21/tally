import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
	bankDatedCount,
	excludedBreakdown,
	monthCounts,
	needsCategoryCount,
	saveEdit,
	saveJevResult,
} from "../../src/db/transactions";
import { resetDemo } from "../../src/demo/reset";
import { present } from "../helpers/present";

const db = env.DB;
const TODAY = "2026-09-22";
const MONTH = "2026-09";

const idOf = async (rawName: string) =>
	present(
		(
			await db
				.prepare("SELECT id FROM transactions WHERE raw_name = ? LIMIT 1")
				.bind(rawName)
				.first<{ id: number }>()
		)?.id,
	);

const countWhere = async (where: string) =>
	(
		await db
			.prepare(
				// The demo's linked Target refund counts in its purchase's month (last month), not its own. So does a
				// monthly bill payment dated this month for an earlier month (the demo's late Rent part, #205).
				`SELECT COUNT(*) AS n FROM transactions WHERE substr(date, 1, 7) = ? AND excluded = 0 AND is_split = 0 AND refund_of_id IS NULL
				 AND NOT EXISTS (SELECT 1 FROM bill_payments bp WHERE bp.transaction_id = transactions.id AND bp.status = 'linked'
				   AND bp.period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND bp.period < ?) AND (${where})`,
			)
			.bind(MONTH, MONTH)
			.first<{ n: number }>()
	)?.n ?? 0;

beforeEach(async () => {
	await resetDemo(db, TODAY);
});

describe("monthCounts", () => {
	it("counts a late payment in its bill month for both totals and needs-category", async () => {
		await db.batch([
			db.prepare(
				"INSERT INTO bills(id,name,amount_cents,due_day,frequency,merchant_raw_name) VALUES(93,'Moved',1000,30,'monthly','COUNT MOVED')",
			),
			db.prepare(
				"INSERT INTO transactions(id,account_id,date,amount_cents,raw_name) SELECT 903,id,'2026-10-02',1000,'COUNT MOVED' FROM accounts LIMIT 1",
			),
			db.prepare(
				"INSERT INTO bill_payments(bill_id,period,transaction_id,matched_by,status) VALUES(93,'2026-09',903,'user','linked')",
			),
		]);
		const before = await monthCounts(db, MONTH);
		expect(await needsCategoryCount(db, MONTH)).toBe(before.needsCategory);
		expect(before.counted).toBe((await countWhere("1 = 1")) + 1);
		expect(before.needsCategory).toBe(
			(await countWhere("category_id IS NULL AND flag_income=0")) + 1,
		);
		expect((await monthCounts(db, "2026-10")).counted).toBe(0);
	});

	it("counts a bill category in the Categorization section", async () => {
		await db.batch([
			db.prepare(
				"INSERT INTO bills(id,name,amount_cents,due_day,frequency,category_id,merchant_raw_name) VALUES(94,'Rent',1000,30,'monthly',5,'COUNT BILL')",
			),
			db.prepare(
				"INSERT INTO transactions(id,account_id,date,amount_cents,raw_name) SELECT 904,id,'2026-09-02',1000,'COUNT BILL' FROM accounts LIMIT 1",
			),
			db.prepare(
				"INSERT INTO bill_payments(bill_id,period,transaction_id,matched_by,status) VALUES(94,'2026-09',904,'user','linked')",
			),
		]);
		expect(
			await db
				.prepare("SELECT category_source FROM transactions WHERE id=904")
				.first(),
		).toEqual({ category_source: "bill" });
		// The demo's three Daycare Fridays and its Rent payment this month are linked to bills too, so they add to the two others.
		expect(await monthCounts(db, MONTH)).toMatchObject({ bill: 7 });
	});
	it("counts the month's transactions and who categorized them, matching Home", async () => {
		const counts = await monthCounts(db, MONTH);
		expect(counts).toEqual({
			counted: await countWhere("1 = 1"),
			needsCategory: await needsCategoryCount(db, MONTH),
			// The Farmers market cash row and the Costco split's two parts are the person's own picks.
			user: 3,
			merchantRule: 0,
			// Two seeded bill payments, the three Daycare Fridays this month, and Rent's payment this month.
			bill: 6,
			jev: await countWhere("category_source = 'jev'"),
			unsure: 0,
			noneFit: 0,
			notYetAsked: 10,
			income: await countWhere("category_id IS NULL AND flag_income = 1"),
			heldForReview: 0,
			linkedWaiting: 0,
		});
		expect(counts.income).toBeGreaterThan(0);
		expect(counts.needsCategory).toBe(10);
		expect(counts.jev).toBeGreaterThan(0);
	});

	it("follows a person's choice, a merchant rule, and Jev being unsure", async () => {
		await saveEdit(
			db,
			await idOf("SQ *LOCAL BAKERY 4432"),
			{
				categoryId: 2,
				alwaysForMerchant: false,
				displayName: null,
				note: null,
				excluded: false,
				creditReviewed: true,
				income: false,
			},
			"demo",
		);
		await db
			.prepare(
				"UPDATE transactions SET category_id = 1, category_source = 'merchant_rule' WHERE raw_name = 'SQ *FARMERS MKT'",
			)
			.run();

		const unsure = {
			categoryId: null,
			suggestedCategoryId: 1,
			confidence: 0.5,
			flags: { transfer: false, reimbursement: false, income: false },
		};

		await saveJevResult(db, await idOf("VENMO *J RIVERA"), unsure);
		// "None of these fit": a confidence but no pick.
		await saveJevResult(db, await idOf("POS 4417 CITY PARKING"), {
			...unsure,
			suggestedCategoryId: null,
			confidence: 0.9,
		});

		const counts = await monthCounts(db, MONTH);
		expect(counts).toMatchObject({
			needsCategory: 8,
			// The local bakery pick, the Farmers market row and the Costco split's two parts.
			user: 4,
			merchantRule: 1,
			unsure: 1,
			noneFit: 1,
			notYetAsked: 6,
		});
	});

	it("reports held-for-review credits outside the counted transaction total", async () => {
		const id = await idOf("SQ *LOCAL BAKERY 4432");
		await db
			.prepare(
				"UPDATE transactions SET amount_cents = -1200, credit_reviewed = 0 WHERE id = ?",
			)
			.bind(id)
			.run();
		const counts = await monthCounts(db, MONTH);
		expect(counts.heldForReview).toBe(1);
		expect(counts.counted).toBe(
			await countWhere(
				"amount_cents >= 0 OR credit_reviewed = 1 OR flag_income = 1",
			),
		);
	});
});

describe("excludedBreakdown", () => {
	const exclude = (rawName: string, flags: string) =>
		db
			.prepare(
				`UPDATE transactions SET excluded = 1, ${flags} WHERE raw_name = ? AND substr(date, 1, 7) = ?`,
			)
			.bind(rawName, MONTH)
			.run();

	it("splits this month's excluded transactions by why: a transfer, a reimbursement, or a person", async () => {
		const before = await excludedBreakdown(db, MONTH);
		await exclude(
			"SQ *FARMERS MKT",
			"flag_transfer = 1, flag_reimbursement = 1",
		);
		await exclude(
			"VENMO *J RIVERA",
			"flag_transfer = 0, flag_reimbursement = 1",
		);
		await exclude(
			"POS 4417 CITY PARKING",
			"flag_transfer = 0, flag_reimbursement = 0",
		);

		const n = async (rawName: string) =>
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS n FROM transactions WHERE raw_name = ? AND substr(date, 1, 7) = ? AND is_split = 0",
					)
					.bind(rawName, MONTH)
					.first<{ n: number }>()
			)?.n ?? 0;

		// Both flags count once, as a transfer.
		expect(await excludedBreakdown(db, MONTH)).toEqual({
			transfer: before.transfer + (await n("SQ *FARMERS MKT")),
			reimbursement: before.reimbursement + (await n("VENMO *J RIVERA")),
			byPerson: before.byPerson + (await n("POS 4417 CITY PARKING")),
		});
	});

	it("counts a transaction Plaid excluded as a transfer, not a person's choice", async () => {
		const before = await excludedBreakdown(db, MONTH);
		// A card payment with no flag, and one Jev also flagged as a reimbursement.
		await db.batch([
			db.prepare(
				"INSERT INTO transactions (id, account_id, date, amount_cents, raw_name, excluded, excluded_source, flag_reimbursement) SELECT 9101, id, '2026-09-10', 50000, 'CARD PAYMENT', 1, 'plaid', 0 FROM accounts LIMIT 1",
			),
			db.prepare(
				"INSERT INTO transactions (id, account_id, date, amount_cents, raw_name, excluded, excluded_source, flag_reimbursement) SELECT 9102, id, '2026-09-11', 20000, 'TRANSFER OUT', 1, 'plaid', 1 FROM accounts LIMIT 1",
			),
		]);
		// Plaid's word puts both with the transfers, ahead of a reimbursement flag.
		expect(await excludedBreakdown(db, MONTH)).toEqual({
			transfer: before.transfer + 2,
			reimbursement: before.reimbursement,
			byPerson: before.byPerson,
		});
	});

	it("counts a flagged transaction a person excluded as the person's choice", async () => {
		const before = await excludedBreakdown(db, MONTH);
		await db
			.prepare(
				"UPDATE transactions SET excluded = 1, excluded_source = 'user', flag_transfer = 1 WHERE raw_name = 'POS 4417 CITY PARKING' AND substr(date, 1, 7) = ?",
			)
			.bind(MONTH)
			.run();
		const after = await excludedBreakdown(db, MONTH);
		expect(after.transfer).toBe(before.transfer);
		expect(after.byPerson).toBeGreaterThan(before.byPerson);
	});
});

describe("the held count (Home) counts a credit flagged as a transfer that the person included", () => {
	it("counts an ordinary held credit, and also counts an included credit flagged as a transfer (#870)", async () => {
		const insertCredit = (rawName: string, flagTransfer: 0 | 1) =>
			db
				.prepare(
					`INSERT INTO transactions (account_id, date, amount_cents, raw_name, flag_income, credit_reviewed, flag_transfer, excluded, is_split)
					VALUES ((SELECT id FROM accounts WHERE type != 'cash' ORDER BY id LIMIT 1), ?, -700, ?, 0, 0, ?, 0, 0)`,
				)
				.bind(`${MONTH}-15`, rawName, flagTransfer)
				.run();

		const before = (await monthCounts(db, MONTH)).heldForReview;

		await insertCredit("SYNTH ORDINARY HELD CREDIT", 0);
		expect((await monthCounts(db, MONTH)).heldForReview).toBe(before + 1);

		// Included on purpose, so it stays held until a person reviews it (see #870 and the design issue).
		await insertCredit("SYNTH TRANSFER CREDIT", 1);
		expect((await monthCounts(db, MONTH)).heldForReview).toBe(before + 2);
	});
});

describe("bankDatedCount", () => {
	it("counts the bank's lines dated in the month, and not a later month's", async () => {
		await db
			.prepare(
				"INSERT INTO transactions(id,account_id,date,amount_cents,raw_name) SELECT 9041,id,'2026-10-02',1000,'BANK DATED LATER' FROM accounts LIMIT 1",
			)
			.run();

		const dated = await db
			.prepare("SELECT COUNT(*) AS n FROM transactions WHERE date LIKE ?")
			.bind(`${MONTH}%`)
			.first<{ n: number }>();

		expect(await bankDatedCount(db, MONTH)).toBe(dated?.n);
	});
});
