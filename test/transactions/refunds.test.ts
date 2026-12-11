import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { summarizeMonth } from "../../src/budget";
import { lastMonthSpentCents } from "../../src/db/budgets";
import {
	billPaymentMonth,
	COUNTED_JOINS,
	type CountedBill,
	countedCategorySql,
	countedMonthSql,
	FOLLOWS_PURCHASE,
	followsPurchase,
} from "../../src/db/counted-month";
import { loadMonth } from "../../src/db/month";
import {
	getTransaction,
	listTransactions,
	monthCounts,
	needsCategoryCount,
	pendingForJev,
	refundPurchases,
	type SaveEditResult,
	saveEdit,
	saveSplit,
} from "../../src/db/transactions";
import { resetDemo } from "../../src/demo/reset";
import { parseFilters } from "../../src/transactions/filters";
import { organizeGroups } from "../../src/transactions/organize";
import { itemAt, present } from "../helpers/present";
import { fileOrganizeGroup } from "./organize-group";

const db = env.DB;
const BASE = "http://tally.test";
const GROCERIES = 1;
const EATING_OUT = 2;
const GAS = 3;
const KIDS = 4;
const HOUSEHOLD = 5;

// The purchase (Aug 20), the refund (Sep 10, its own category Groceries), and the purchases around them.
const PURCHASE = 9001;
const REFUND = 9002;
const TOO_OLD = 9003;
const OTHER_MERCHANT = 9004;
const SPLIT = 9005;
const PART_KIDS = 9006;
const PART_HOUSEHOLD = 9007;
const AFTER_REFUND = 9008;
const OLDEST_IN_WINDOW = 9009;
const SECOND_REFUND = 9010;

beforeEach(async () => {
	await resetDemo(db, "2026-09-22");
	await db.batch([
		db.prepare(
			"INSERT INTO merchants (raw_name, display_name) VALUES ('REFUND SHOP', 'Refund Shop')",
		),
		db.prepare(`INSERT INTO transactions
			(id, account_id, date, amount_cents, raw_name, category_id, category_source, is_split, parent_id) VALUES
			(${PURCHASE}, 3, '2026-08-20', 5000, 'REFUND SHOP', ${KIDS}, 'jev', 0, NULL),
			(${REFUND}, 3, '2026-09-10', -2000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL),
			(${TOO_OLD}, 3, '2026-06-11', 700, 'REFUND SHOP', ${KIDS}, 'jev', 0, NULL),
			(${OTHER_MERCHANT}, 3, '2026-09-01', 1000, 'OTHER SHOP', ${KIDS}, 'jev', 0, NULL),
			(${SPLIT}, 3, '2026-09-01', 3000, 'REFUND SHOP', NULL, NULL, 1, NULL),
			(${PART_KIDS}, 3, '2026-09-01', 1000, 'REFUND SHOP', ${KIDS}, 'user', 0, ${SPLIT}),
			(${PART_HOUSEHOLD}, 3, '2026-09-01', 2000, 'REFUND SHOP', ${HOUSEHOLD}, 'user', 0, ${SPLIT}),
			(${AFTER_REFUND}, 3, '2026-09-15', 800, 'REFUND SHOP', ${KIDS}, 'jev', 0, NULL),
			(${OLDEST_IN_WINDOW}, 3, '2026-06-12', 900, 'REFUND SHOP', ${KIDS}, 'jev', 0, NULL),
			(${SECOND_REFUND}, 3, '2026-09-12', -500, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL)`),
	]);
});

async function get(path: string) {
	const res = await exports.default.fetch(BASE + path);

	return { res, html: await res.text() };
}

async function post(path: string, fields: [string, string][]) {
	const res = await exports.default.fetch(BASE + path, {
		method: "POST",
		headers: {
			Origin: BASE,
			"HX-Request": "true",
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams(fields),
	});

	// SAFETY: the app writes HX-Trigger as this toast and announce object, and a response without the header parses as null.
	const trigger = JSON.parse(res.headers.get("HX-Trigger") ?? "null") as {
		toast: { message: string };
		announce: string;
	} | null;

	return { res, html: await res.text(), trigger };
}

/** The edit panel's save, as the form posts it. */
const save = (id: number, fields: [string, string][]) =>
	post(`/transactions/${id}`, [
		["back", "/transactions"],
		["merchant", "Refund Shop"],
		...fields,
	]);

const link = (refund: number, purchase: number | "") =>
	save(refund, [["refund_of", String(purchase)]]);

const refundOf = async (id: number) =>
	(
		await db
			.prepare("SELECT refund_of_id AS r FROM transactions WHERE id = ?")
			.bind(id)
			.first<{ r: number | null }>()
	)?.r;

/** The opening tag of the open edit panel's Category fieldset: `disabled` there means the purchase's category is locked. */
function categoryFieldsetTag(html: string) {
	const sheet = html.slice(html.indexOf('aria-labelledby="edit-title"'));
	const legend = sheet.search(/<legend[^>]*>\s*Category\b/);
	const start = sheet.lastIndexOf("<fieldset", legend);

	return sheet.slice(start, sheet.indexOf(">", start) + 1);
}

/** The fields the inputs in `fragment` post: every named input, and each checked box or radio. */
function inputsOf(fragment: string): [string, string][] {
	return (fragment.match(/<input\b[^>]*>/g) ?? []).flatMap((tag) => {
		const name = /\sname="([^"]*)"/.exec(tag)?.[1];

		if (!name) return [];

		const value = (/\svalue="([^"]*)"/.exec(tag)?.[1] ?? "").replace(
			/&amp;/g,
			"&",
		);

		const type = /\stype="([^"]*)"/.exec(tag)?.[1];

		const posted =
			type === "checkbox" || type === "radio"
				? /\schecked(=""|=|\s|\/|>)/.test(tag)
				: true;

		return posted ? [[name, value] satisfies [string, string]] : [];
	});
}

/** The edit panel's form in `html`, for transaction `id`. */
function panelForm(html: string, id: number) {
	const start = html.indexOf(
		`<form method="post" action="/transactions/${id}"`,
	);

	return html.slice(start, html.indexOf("</form>", start));
}

/**
 * The fields the open edit panel posts as drawn, the way a browser sends its form: every hidden and text
 * input, and each checked box or radio. Fields in a disabled fieldset are not skipped, so use this only for
 * a panel whose fieldsets are open.
 */
function drawnFields(html: string, id: number): [string, string][] {
	return inputsOf(panelForm(html, id));
}

/** The drawn fields with some changed: a name in `changes` takes its new value, or is not posted when undefined. */
function edited(
	drawn: [string, string][],
	changes: Record<string, string | undefined>,
): [string, string][] {
	const kept = drawn.filter(([name]) => !(name in changes));

	const changed = Object.entries(changes).flatMap(([name, value]) =>
		value === undefined ? [] : [[name, value] satisfies [string, string]],
	);

	return [...kept, ...changed];
}

const ruleCategoryOf = async (merchant: string) =>
	(
		await db
			.prepare(
				"SELECT default_category_id AS c FROM merchants WHERE raw_name = ?",
			)
			.bind(merchant)
			.first<{ c: number | null }>()
	)?.c;

const ownCategory = async (id: number) =>
	(
		await db
			.prepare("SELECT category_id AS c FROM transactions WHERE id = ?")
			.bind(id)
			.first<{ c: number | null }>()
	)?.c;

/** Counted spending in a category for a month, as Home and Budget add it up. */
async function spent(month: string, categoryId: number | null) {
	const data = await loadMonth(db, month);

	return data.transactions
		.filter((t) => !t.income && t.categoryId === categoryId)
		.reduce((sum, t) => sum + t.amountCents, 0);
}

/** A transaction as the edit panel loads it. */
async function detail(id: number) {
	const tx = await getTransaction(db, id);

	if (!tx) throw new Error(`No transaction ${id}`);

	return tx;
}

/** One row of the list, from its <li> to the next. */
function rowHtml(html: string, id: number) {
	const start = html.indexOf(`data-transaction="${id}"`);
	expect(start).toBeGreaterThan(-1);

	return html.slice(start, html.indexOf("</li>", start));
}

describe("counted month and category (one shared expression)", () => {
	type Side = {
		date: string;
		category: number | null;
		amount?: number;
		income?: boolean;
		period?: string | null;
		frequency?: CountedBill["frequency"];
		anchor?: number | null;
		excluded?: boolean;
		reviewed?: boolean;
	};

	/** Evaluates the expressions over one transaction and the purchase it refunds (if any), no tables. */
	async function counted(t: Side, purchase?: Side) {
		const row = (side: Side | undefined, id: number | null) =>
			side
				? `SELECT ${id} AS id, NULL AS parent_id, '${side.date}' AS date, ${side.amount ?? -2000} AS amount_cents, ${side.category ?? "NULL"} AS category_id, ${side.income ? 1 : 0} AS flag_income, ${purchase && id === 1 ? 2 : "NULL"} AS refund_of_id, ${side.excluded ? 1 : 0} AS excluded, ${side.reviewed ? 1 : 0} AS credit_reviewed, ${side.reviewed ? "'user'" : "NULL"} AS credit_reviewed_by`
				: "SELECT NULL AS id, NULL AS parent_id, NULL AS date, NULL AS amount_cents, NULL AS category_id, 0 AS flag_income, NULL AS refund_of_id, NULL AS excluded, 0 AS credit_reviewed, NULL AS credit_reviewed_by";

		const pay = (side: Side | undefined) =>
			side?.period
				? `SELECT '${side.period}' AS period`
				: "SELECT NULL AS period";

		const bill = (side: Side | undefined) =>
			`SELECT '${side?.frequency ?? "monthly"}' AS frequency, ${side?.anchor ?? "NULL"} AS anchor_month`;

		return db
			.prepare(
				`SELECT ${countedMonthSql()} AS month, ${countedCategorySql()} AS category, ${FOLLOWS_PURCHASE} AS follows
				FROM (${row(t, 1)}) t
				CROSS JOIN (${pay(t)}) bp CROSS JOIN (${bill(t)}) b
				CROSS JOIN (${row(purchase, purchase ? 2 : null)}) rp
				CROSS JOIN (${pay(purchase)}) rbp CROSS JOIN (${bill(purchase)}) rb`,
			)
			.first<{ month: string; category: number | null; follows: number }>();
	}

	it("an unlinked transaction counts in its own month and category", async () => {
		expect(await counted({ date: "2026-09-10", category: 1 })).toMatchObject({
			month: "2026-09",
			category: 1,
		});
	});

	it("a refund of an excluded purchase counts on its own date and category", async () => {
		expect(
			await counted(
				{ date: "2026-09-10", category: 1 },
				{ date: "2026-08-20", category: 4, excluded: true },
			),
		).toMatchObject({ month: "2026-09", category: 1 });
	});

	it("a linked refund counts in its purchase's month and category", async () => {
		expect(
			await counted(
				{ date: "2026-09-10", category: 1, reviewed: true },
				{ date: "2026-08-20", category: 4, reviewed: true },
			),
		).toMatchObject({ month: "2026-08", category: 4, follows: 1 });
	});

	it("a linked credit stops following an AI-owned purchase after Plaid invalidates review", async () => {
		expect(
			await counted(
				{ date: "2026-09-10", category: 1, reviewed: false },
				{ date: "2026-08-20", category: 4 },
			),
		).toMatchObject({ month: "2026-09", category: 1, follows: 0 });
	});

	it.each([
		{ amount: -2000, income: true },
		{ amount: 2000, income: false },
	])(
		"a linked transaction does not follow its purchase after its role changes: $amount, income $income",
		async ({ amount, income }) => {
			expect(
				await counted(
					{ date: "2026-09-10", category: 1, amount, income, reviewed: true },
					{ date: "2026-08-20", category: 4, reviewed: true },
				),
			).toMatchObject({ month: "2026-09", category: 1, follows: 0 });
		},
	);

	it("a refund linked to a reviewed split part takes that part's category", async () => {
		expect(
			await counted(
				{ date: "2026-09-10", category: null, reviewed: true },
				{ date: "2026-09-01", category: 5, reviewed: true },
			),
		).toMatchObject({ month: "2026-09", category: 5, follows: 1 });
	});

	it("a refund of an uncategorized purchase has no counted category", async () => {
		expect(
			await counted(
				{ date: "2026-09-10", category: 1, reviewed: true },
				{ date: "2026-08-20", category: null, reviewed: true },
			),
		).toMatchObject({ month: "2026-08", category: null, follows: 1 });
	});

	it("follows a purchase that is a late bill payment into its bill's month", async () => {
		expect(
			await counted(
				{ date: "2026-10-12", category: 1, reviewed: true },
				{ date: "2026-10-02", category: 4, period: "2026-09", reviewed: true },
			),
		).toMatchObject({ month: "2026-09", category: 4 });
		expect(
			await counted(
				{ date: "2026-10-12", category: 1, reviewed: true },
				{
					date: "2026-10-02",
					category: 4,
					reviewed: true,
					period: "2026",
					frequency: "yearly",
					anchor: 9,
				},
			),
		).toMatchObject({ month: "2026-09", category: 4 });
	});

	it("keeps a bill payment's own rule when it isn't a linked refund", async () => {
		expect(
			await counted({ date: "2026-10-02", category: 4, period: "2026-09" }),
		).toMatchObject({ month: "2026-09", category: 4 });
	});

	// The bills page explains a payment's month with billPaymentMonth, the TypeScript twin of countedMonthSql().
	// Each frequency, paid late (counts in its bill's month) and early (counts in its bank month), must agree.
	it.each<{
		label: string;
		schedule: CountedBill;
		period: string;
		bankDate: string;
		month: string;
	}>([
		{
			label: "monthly, late",
			schedule: { frequency: "monthly", anchorMonth: null },
			period: "2026-08",
			bankDate: "2026-09-03",
			month: "2026-08",
		},
		{
			label: "monthly, early",
			schedule: { frequency: "monthly", anchorMonth: null },
			period: "2026-10",
			bankDate: "2026-09-28",
			month: "2026-09",
		},
		{
			label: "yearly anchored in March, late",
			schedule: { frequency: "yearly", anchorMonth: 3 },
			period: "2026",
			bankDate: "2026-04-02",
			month: "2026-03",
		},
		{
			label: "yearly anchored in March, early",
			schedule: { frequency: "yearly", anchorMonth: 3 },
			period: "2027",
			bankDate: "2026-12-20",
			month: "2026-12",
		},
		{
			label: "weekly, late",
			schedule: { frequency: "weekly", anchorMonth: null },
			period: "2026-09-25",
			bankDate: "2026-10-02",
			month: "2026-09",
		},
		{
			label: "weekly, early",
			schedule: { frequency: "weekly", anchorMonth: null },
			period: "2026-11-06",
			bankDate: "2026-10-30",
			month: "2026-10",
		},
		{
			label: "biweekly, late",
			schedule: { frequency: "biweekly", anchorMonth: null },
			period: "2026-09-18",
			bankDate: "2026-10-01",
			month: "2026-09",
		},
		{
			label: "biweekly, early",
			schedule: { frequency: "biweekly", anchorMonth: null },
			period: "2026-11-13",
			bankDate: "2026-10-30",
			month: "2026-10",
		},
		{
			label: "quarterly from January, late",
			schedule: { frequency: "quarterly", anchorMonth: 1 },
			period: "2026-Q2",
			bankDate: "2026-05-02",
			month: "2026-04",
		},
		{
			label: "quarterly from January, early",
			schedule: { frequency: "quarterly", anchorMonth: 1 },
			period: "2026-Q4",
			bankDate: "2026-09-30",
			month: "2026-09",
		},
		{
			label: "quarterly from February, wrapping into the next year, late",
			schedule: { frequency: "quarterly", anchorMonth: 11 },
			period: "2026-Q1",
			bankDate: "2026-03-02",
			month: "2026-02",
		},
	])(
		"counts a $label payment as countedMonthSql() does, and the TypeScript twin agrees",
		async ({ schedule, period, bankDate, month }) => {
			const sql = await counted({
				date: bankDate,
				category: 4,
				period,
				frequency: schedule.frequency,
				anchor: schedule.anchorMonth,
			});

			expect(sql?.month).toBe(month);
			expect(billPaymentMonth(schedule, period, bankDate.slice(0, 7))).toBe(
				sql?.month,
			);
		},
	);

	it("names every alias its joins provide", () => {
		for (const alias of ["bp", "b", "rp", "rbp", "rb"])
			expect(COUNTED_JOINS).toMatch(new RegExp(`\\b${alias} ON`));
	});
});

describe("which purchases a refund can link to", () => {
	it("lists same-merchant purchases in the 90 days up to the refund, parts not parents, newest first", async () => {
		const refund = await detail(REFUND);
		const ids = (await refundPurchases(db, refund)).map((p) => p.id);
		expect(ids).toEqual([
			PART_HOUSEHOLD,
			PART_KIDS,
			PURCHASE,
			OLDEST_IN_WINDOW,
		]);
		expect(ids).not.toContain(SPLIT);
		expect(ids).not.toContain(TOO_OLD);
		expect(ids).not.toContain(OTHER_MERCHANT);
		expect(ids).not.toContain(AFTER_REFUND);
	});

	it("offers nothing for a purchase or income", async () => {
		const purchase = await detail(PURCHASE);
		expect(await refundPurchases(db, purchase)).toEqual([]);
		await db
			.prepare("UPDATE transactions SET flag_income = 1 WHERE id = ?")
			.bind(REFUND)
			.run();
		const income = await detail(REFUND);
		expect(await refundPurchases(db, income)).toEqual([]);
	});

	it("shows chips with date, amount and category in a labeled fieldset", async () => {
		const { html } = await get(`/transactions/${REFUND}`);
		expect(html).toContain("This refunds…");
		expect(html).toContain("Refund Shop purchases in the last 90 days");
		expect(html).toMatch(
			/<fieldset[^>]*>\s*<legend class="sr-only">Purchase this refunds<\/legend>/,
		);
		expect(html).toContain("Aug 20 · $50.00 · Kids");
		expect(html).toContain("Sep 1 · $20.00 · Household");
		expect(html).toMatch(/name="refund_of" value=""[^>]*checked/);
		expect(html).not.toContain("Today,");
	});

	it("always shows the linked purchase, checked, even once it no longer qualifies", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare("UPDATE transactions SET date = '2026-05-01' WHERE id = ?")
			.bind(PURCHASE)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		expect(html).toMatch(
			new RegExp(`name="refund_of" value="${PURCHASE}"[^>]*checked`),
		);
		const { res } = await link(REFUND, PURCHASE);
		expect(res.status).toBe(200);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});
});

describe("linking a refund", () => {
	it("a note-only save keeps Jev ownership of an unchanged reviewed refund link", async () => {
		await db
			.prepare(
				"UPDATE transactions SET refund_of_id = ?, category_source = 'jev', category_confidence = 0.95, flag_income = 0, income_source = NULL, credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(PURCHASE, REFUND)
			.run();

		const { res } = await post(`/transactions/${REFUND}`, [
			["merchant", "Refund Shop"],
			["note", "Reviewed refund note"],
			["back", "/transactions"],
			["income", "0"],
			["creditReviewedVisible", "1"],
			["creditReviewed", "0"],
			["creditReviewed_was", "0"],
			["income_was", "0"],
			["refund_of", String(PURCHASE)],
		]);

		expect(res.status).toBe(200);
		expect(
			await db
				.prepare(
					"SELECT note, income_source, credit_reviewed, credit_reviewed_by, refund_of_id FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({
			note: "Reviewed refund note",
			income_source: null,
			credit_reviewed: 1,
			credit_reviewed_by: null,
			refund_of_id: PURCHASE,
		});
	});

	it("moves its spending into the purchase's month and category, and unlinking moves it back", async () => {
		const before = {
			augKids: await spent("2026-08", KIDS),
			sepGroceries: await spent("2026-09", GROCERIES),
			budgetKids: await lastMonthSpentCents(db, KIDS, "2026-09"),
		};

		const { res, trigger } = await link(REFUND, PURCHASE);
		expect(res.status).toBe(200);
		expect(
			await db
				.prepare(
					"SELECT credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ credit_reviewed: 1, credit_reviewed_by: "user" });
		expect(trigger?.toast.message).toBeTruthy();
		expect(trigger?.announce).toBeTruthy();
		expect(await spent("2026-08", KIDS)).toBe(before.augKids - 2000);
		expect(await spent("2026-09", GROCERIES)).toBe(before.sepGroceries);
		expect(await lastMonthSpentCents(db, KIDS, "2026-09")).toBe(
			before.budgetKids - 2000,
		);
		// Its own category is kept, untouched.
		expect(await ownCategory(REFUND)).toBe(GROCERIES);

		await link(REFUND, "");
		expect(await refundOf(REFUND)).toBeNull();
		expect(await spent("2026-08", KIDS)).toBe(before.augKids);
		expect(await spent("2026-09", GROCERIES)).toBe(before.sepGroceries - 2000);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
	});

	it("a manual refund link takes ownership after Jev reviewed the credit", async () => {
		await db
			.prepare(
				"UPDATE transactions SET category_source = 'jev', category_confidence = 0.95, credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const beforeSeptember = await spent("2026-09", GROCERIES);
		const beforeAugust = await spent("2026-08", KIDS);
		await link(REFUND, PURCHASE);
		expect(
			await db
				.prepare(
					"SELECT credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ credit_reviewed: 1, credit_reviewed_by: "user" });
		expect(await spent("2026-09", GROCERIES)).toBe(beforeSeptember + 2000);
		expect(await spent("2026-08", KIDS)).toBe(beforeAugust - 2000);
	});

	it("lists the refund under the purchase's month and category filter", async () => {
		await link(REFUND, PURCHASE);

		const august = (
			await get("/transactions?month=2026-08&category=4&q=refund")
		).html;

		expect(august).toContain(`data-transaction="${REFUND}"`);
		const september = (await get("/transactions?month=2026-09&q=refund")).html;
		expect(september).not.toContain(`data-transaction="${REFUND}"`);
	});

	it("follows the purchase when it's recategorized in its edit panel", async () => {
		await link(REFUND, PURCHASE);
		const kids = await spent("2026-08", KIDS);
		const gas = await spent("2026-08", GAS);
		await save(PURCHASE, [["category", String(GAS)]]);
		expect(await spent("2026-08", KIDS)).toBe(kids - 3000);
		expect(await spent("2026-08", GAS)).toBe(gas + 3000);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
	});

	it("follows the purchase when Organize or a merchant rule categorizes it", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET category_id = NULL, category_source = NULL WHERE id = ?",
			)
			.bind(PURCHASE)
			.run();
		await fileOrganizeGroup(
			db,
			["REFUND SHOP"],
			EATING_OUT,
			null,
			"Refund Shop",
			"test",
		);
		expect(await ownCategory(PURCHASE)).toBe(EATING_OUT);
		const august = await loadMonth(db, "2026-08");
		expect(
			august.transactions.filter(
				(t) => t.categoryId === EATING_OUT && t.amountCents === -2000,
			),
		).toHaveLength(1);

		// A merchant rule saved from another of its purchases recategorizes this one too.
		await db
			.prepare("UPDATE transactions SET category_source = 'jev' WHERE id = ?")
			.bind(PURCHASE)
			.run();
		await saveEdit(
			db,
			OLDEST_IN_WINDOW,
			{
				categoryId: GAS,
				alwaysForMerchant: true,
				displayName: "Refund Shop",
				note: null,
				excluded: false,
				income: false,
				creditReviewed: false,
			},
			"test",
		);
		expect(await ownCategory(PURCHASE)).toBe(GAS);
		const after = await loadMonth(db, "2026-08");
		expect(
			after.transactions.filter(
				(t) => t.categoryId === GAS && t.amountCents === -2000,
			),
		).toHaveLength(1);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
	});

	it("leaves the category to its purchase when that has none", async () => {
		await link(REFUND, PURCHASE);
		const before = await needsCategoryCount(db, "2026-08");
		await db
			.prepare(
				"UPDATE transactions SET category_id = NULL, category_source = NULL WHERE id = ?",
			)
			.bind(PURCHASE)
			.run();
		// Only the purchase needs one; categorizing it covers the refund too.
		expect(await needsCategoryCount(db, "2026-08")).toBe(before + 1);

		// Home's count agrees with the list.
		const home = summarizeMonth({
			...(await loadMonth(db, "2026-08")),
			month: "2026-08",
			unpaidDueBillsCents: 0,
		});

		expect(home.uncategorized.count).toBe(before + 1);
		const { html } = await get("/transactions?month=2026-08&uncategorized=1");
		expect(rowHtml(html, PURCHASE)).toContain("Needs category");
		expect(html).not.toContain(`/transactions/${REFUND}`);
		const all = await get("/transactions?month=2026-08&q=refund");
		const row = rowHtml(all.html, REFUND);
		expect(row).toContain("Refund for Aug 20");
		expect(row).not.toContain("Needs category");
		// How Tally works still adds up.
		const counts = await monthCounts(db, "2026-08");
		expect(counts.needsCategory).toBe(before + 1);
		expect(counts.notYetAsked + counts.unsure + counts.noneFit).toBe(
			counts.needsCategory,
		);
		// The refund waits with its purchase, so the categories still add up.
		expect(counts.linkedWaiting).toBe(1);
		expect(
			counts.user +
				counts.merchantRule +
				counts.bill +
				counts.jev +
				counts.needsCategory +
				counts.linkedWaiting,
		).toBe(counts.counted - counts.income);
	});

	it("counts on its own, with its own prompt, once its purchase is excluded", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET category_id = NULL, category_source = NULL WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const before = await needsCategoryCount(db, "2026-09");
		await db
			.prepare(
				"UPDATE transactions SET excluded = 1, excluded_source = 'user' WHERE id = ?",
			)
			.bind(PURCHASE)
			.run();
		// Back in its own month (September), waiting for a category of its own.
		expect(await needsCategoryCount(db, "2026-09")).toBe(before + 1);

		const home = summarizeMonth({
			...(await loadMonth(db, "2026-09")),
			month: "2026-09",
			unpaidDueBillsCents: 0,
		});

		expect(home.uncategorized.count).toBe(before + 1);
		const { html } = await get("/transactions?month=2026-09&q=refund");
		expect(rowHtml(html, REFUND)).toContain("Needs category");
		// Its category can be set again, and it counts there.
		const sheet = await get(`/transactions/${REFUND}`);
		expect(sheet.html).not.toMatch(/<fieldset[^>]*disabled/);
		const gasBefore = await spent("2026-09", GAS);
		await save(REFUND, [["category", String(GAS)]]);
		expect(await ownCategory(REFUND)).toBe(GAS);
		expect(await spent("2026-09", GAS)).toBe(
			gasBefore + (await detail(REFUND)).amountCents,
		);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("doesn't offer an excluded purchase", async () => {
		await db
			.prepare("UPDATE transactions SET excluded = 1 WHERE id = ?")
			.bind(PURCHASE)
			.run();

		const offered = (await refundPurchases(db, await detail(REFUND))).map(
			(p) => p.id,
		);

		expect(offered).not.toContain(PURCHASE);
	});

	it("isn't sent to Jev or listed in Organize while linked", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = NULL WHERE id IN (?, ?)",
			)
			.bind(PURCHASE, REFUND)
			.run();
		const pending = (await pendingForJev(db, 500)).map((row) => row.id);
		expect(pending).toContain(PURCHASE);
		expect(pending).not.toContain(REFUND);

		const group = (await organizeGroups(db)).find((g) =>
			g.merchantKeys.includes("REFUND SHOP"),
		);

		const uncategorized = await db
			.prepare(
				"SELECT COUNT(*) AS n FROM transactions WHERE raw_name = 'REFUND SHOP' AND category_id IS NULL AND excluded = 0 AND is_split = 0 AND flag_income = 0",
			)
			.first<number>("n");

		// Every uncategorized REFUND SHOP row but the linked refund.
		expect(group?.count).toBe((uncategorized ?? 0) - 1);
	});

	it("counts in the bill month of a purchase that paid an earlier bill", async () => {
		// An October payment for September's bill, refunded later in October.
		await db.batch([
			db
				.prepare("UPDATE transactions SET date = '2026-10-02' WHERE id = ?")
				.bind(PURCHASE),
			db
				.prepare("UPDATE transactions SET date = '2026-10-12' WHERE id = ?")
				.bind(REFUND),
			db.prepare(
				"INSERT INTO bills (id, name, amount_cents, due_day, frequency, merchant_raw_name) VALUES (95, 'Shop plan', 5000, 28, 'monthly', 'REFUND SHOP')",
			),
			db.prepare(
				`INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (95, '2026-09', ${PURCHASE}, 'user', 'linked')`,
			),
			db.prepare(
				`UPDATE transactions SET refund_of_id = ${PURCHASE}, credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ${REFUND}`,
			),
		]);
		const september = await loadMonth(db, "2026-09");
		const october = await loadMonth(db, "2026-10");
		expect(
			september.transactions.filter((t) => t.amountCents === -2000),
		).toEqual([
			{ categoryId: KIDS, amountCents: -2000, income: false, linked: true },
		]);
		expect(october.transactions.some((t) => t.amountCents === -2000)).toBe(
			false,
		);
	});

	it("rejects a purchase that isn't in the list, saving nothing", async () => {
		const { res, html } = await save(REFUND, [
			["refund_of", String(TOO_OLD)],
			["note", "should not save"],
		]);

		expect(res.status).toBe(422);
		expect(html).toMatch(
			/<fieldset[^>]*aria-describedby="refund-error"[^>]*>\s*<legend class="sr-only">Purchase this refunds/,
		);
		expect(html).toMatch(
			/<p id="refund-error" role="alert"[^>]*>Pick a purchase from the list\.<\/p>/,
		);

		const row = await db
			.prepare("SELECT refund_of_id, note FROM transactions WHERE id = ?")
			.bind(REFUND)
			.first();

		expect(row).toEqual({ refund_of_id: null, note: null });
	});

	it("keeps the link when the form has no refund_of field", async () => {
		await link(REFUND, PURCHASE);
		await save(REFUND, [["note", "kept"]]);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("shows the purchase's category, locked, and ignores a posted category while linked", async () => {
		await link(REFUND, PURCHASE);
		const { html } = await get(`/transactions/${REFUND}`);
		const at = html.search(/<fieldset[^>]*disabled/);
		expect(at).toBeGreaterThan(-1);
		const fieldset = html.slice(at, html.indexOf("</fieldset>", at));
		expect(fieldset).toContain("<legend");
		expect(fieldset).toMatch(/name="category" value="4"[^>]*checked/);
		expect(fieldset).not.toMatch(/name="category" value="1"[^>]*checked/);
		expect(html).toContain("Counts in Kids with the Aug 20 purchase.");
		// A linked refund has no rule tick at all (#353), so no "from now on" row either.
		expect(html).not.toContain("from now on");

		await save(REFUND, [["category", String(GAS)]]);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("says it counts with an uncategorized purchase, without naming a category", async () => {
		await db
			.prepare("UPDATE transactions SET category_id = NULL WHERE id = ?")
			.bind(PURCHASE)
			.run();
		await link(REFUND, PURCHASE);
		const { html } = await get(`/transactions/${REFUND}`);
		expect(html).toContain("Counts with the Aug 20 purchase.");
	});

	it("a linked credit marked as income is unlocked, with no Counts in line", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET flag_income = 1, income_source = 'user' WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		expect(categoryFieldsetTag(html)).not.toContain("disabled");
		expect(html).toMatch(/name="category" value="1"[^>]*checked/);
		expect(html).not.toContain("with the Aug 20 purchase.");
	});

	it("a linked credit no longer reviewed is unlocked, with no Counts in line", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET credit_reviewed = 0, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		expect(categoryFieldsetTag(html)).not.toContain("disabled");
		expect(html).toMatch(/name="category" value="1"[^>]*checked/);
		expect(html).not.toContain("with the Aug 20 purchase.");
	});

	it("saves the category of a linked credit marked as income", async () => {
		await save(REFUND, [
			["refund_of", String(PURCHASE)],
			["income", "1"],
			["category", String(GAS)],
		]);
		expect(await ownCategory(REFUND)).toBe(GAS);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("saves the category of a linked credit once it's no longer reviewed", async () => {
		await link(REFUND, PURCHASE);
		await save(REFUND, [
			["creditReviewedVisible", "1"],
			["creditReviewed_was", "1"],
			["category", String(GAS)],
		]);
		expect(await ownCategory(REFUND)).toBe(GAS);
	});

	it("a plain save of a linked credit marked as income keeps the merchant rule the panel showed", async () => {
		await db
			.prepare(
				"UPDATE merchants SET default_category_id = ? WHERE raw_name = 'REFUND SHOP'",
			)
			.bind(GROCERIES)
			.run();
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET flag_income = 1, income_source = 'user' WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		await post(`/transactions/${REFUND}`, drawnFields(html, REFUND));
		expect(await ruleCategoryOf("REFUND SHOP")).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("saves the category of a linked Jev-income credit unticked as income and not reviewed", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		await post(
			`/transactions/${REFUND}`,
			edited(drawnFields(html, REFUND), {
				income: undefined,
				category: String(GAS),
			}),
		);
		expect(await ownCategory(REFUND)).toBe(GAS);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
		expect(
			await db
				.prepare(
					"SELECT flag_income AS income, credit_reviewed AS reviewed FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ income: 0, reviewed: 0 });
	});

	it("a stale panel that unticks income and ticks the review drops its category, as the credit now counts with its purchase", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET flag_income = 1, income_source = 'user', credit_reviewed = 0, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		// The panel was drawn before income was marked, so it had income off and the review unticked; the
		// person then ticks the review, and the posted panel is what `edited` builds below.
		const { html } = await get(`/transactions/${REFUND}`);
		await post(
			`/transactions/${REFUND}`,
			edited(drawnFields(html, REFUND), {
				income: undefined,
				income_was: "0",
				creditReviewed: "1",
				creditReviewed_was: "0",
				category: String(GAS),
			}),
		);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
		expect(
			await db
				.prepare(
					"SELECT flag_income AS income, credit_reviewed AS reviewed FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ income: 0, reviewed: 1 });
	});

	it("linking a reviewed credit with its review unticked still reviews it, so its category is dropped", async () => {
		await db
			.prepare(
				"UPDATE transactions SET credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		await post(
			`/transactions/${REFUND}`,
			edited(drawnFields(html, REFUND), {
				refund_of: String(PURCHASE),
				creditReviewed: undefined,
				creditReviewed_was: "1",
				category: String(GAS),
			}),
		);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(
			await db
				.prepare(
					"SELECT credit_reviewed AS reviewed FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ reviewed: 1 });
	});

	it("a stale panel that unticks a review Jev now holds drops its category, as the credit still counts with its purchase", async () => {
		await link(REFUND, PURCHASE);
		// The person's review is now Jev's: the row stays reviewed, and the save leaves it so.
		await db
			.prepare("UPDATE transactions SET credit_reviewed_by = NULL WHERE id = ?")
			.bind(REFUND)
			.run();
		const { html } = await get(`/transactions/${REFUND}`);
		await post(
			`/transactions/${REFUND}`,
			edited(drawnFields(html, REFUND), {
				creditReviewed: undefined,
				creditReviewed_was: "1",
				category: String(GAS),
			}),
		);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
		expect(
			await db
				.prepare(
					"SELECT credit_reviewed AS reviewed FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ reviewed: 1 });
	});

	it("the counting rule in TypeScript agrees with FOLLOWS_PURCHASE", async () => {
		await link(REFUND, PURCHASE);

		for (const amountCents of [-2000, 2000]) {
			for (const flagIncome of [0, 1]) {
				for (const creditReviewed of [0, 1]) {
					await db
						.prepare(
							"UPDATE transactions SET amount_cents = ?, flag_income = ?, credit_reviewed = ? WHERE id = ?",
						)
						.bind(amountCents, flagIncome, creditReviewed, REFUND)
						.run();

					const row = await db
						.prepare(
							`SELECT ${FOLLOWS_PURCHASE} AS follows FROM transactions t LEFT JOIN transactions rp ON rp.id = t.refund_of_id WHERE t.id = ?`,
						)
						.bind(REFUND)
						.first<{ follows: number }>();

					expect(
						Boolean(row?.follows),
						`amount ${amountCents}, income ${flagIncome}, reviewed ${creditReviewed}`,
					).toBe(
						followsPurchase({
							amountCents,
							income: flagIncome === 1,
							creditReviewed: creditReviewed === 1,
						}),
					);
				}
			}
		}
	});
});

describe("a refund a bank change unlinked", () => {
	it("stops saying so once a person links it again", async () => {
		await db
			.prepare(
				"UPDATE transactions SET refund_unlinked_purchase_date = '2026-09-10' WHERE id = ?",
			)
			.bind(REFUND)
			.run();
		await link(REFUND, PURCHASE);
		expect(
			await db
				.prepare(
					"SELECT refund_of_id AS r, refund_unlinked_purchase_date AS d FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toEqual({ r: PURCHASE, d: null });
	});

	it("relinks a split refund's parts with it and clears their dates, but not a part linked to another purchase", async () => {
		// The bank's change unlinked a split refund: the refund and its parts each say so.
		await db.batch([
			db
				.prepare(
					"UPDATE transactions SET is_split = 1, refund_unlinked_purchase_date = '2026-09-10' WHERE id = ?",
				)
				.bind(REFUND),
			db.prepare(`INSERT INTO transactions
				(id, account_id, date, amount_cents, raw_name, category_id, category_source, is_split, parent_id, refund_of_id, refund_unlinked_purchase_date) VALUES
				(9011, 3, '2026-09-10', -1000, 'REFUND SHOP', ${KIDS}, 'user', 0, ${REFUND}, NULL, '2026-09-10'),
				(9012, 3, '2026-09-10', -1000, 'REFUND SHOP', ${GAS}, 'user', 0, ${REFUND}, ${OTHER_MERCHANT}, NULL)`),
		]);

		await saveEdit(
			db,
			REFUND,
			{
				categoryId: null,
				alwaysForMerchant: false,
				displayName: "Refund Shop",
				note: null,
				excluded: false,
				income: false,
				creditReviewed: false,
				refundOfId: PURCHASE,
			},
			"test",
		);

		const linkOf = (id: number) =>
			db
				.prepare(
					"SELECT refund_of_id AS r, refund_unlinked_purchase_date AS d FROM transactions WHERE id = ?",
				)
				.bind(id)
				.first();

		expect(await linkOf(REFUND)).toEqual({ r: PURCHASE, d: null });
		expect(await linkOf(9011)).toEqual({ r: PURCHASE, d: null });
		expect(await linkOf(9012)).toEqual({ r: OTHER_MERCHANT, d: null });
	});

	it("keeps saying so on the parts a person splits it into", async () => {
		await db
			.prepare(
				"UPDATE transactions SET refund_unlinked_purchase_date = '2026-09-10' WHERE id = ?",
			)
			.bind(REFUND)
			.run();

		await saveSplit(
			db,
			REFUND,
			[
				{ amountCents: -1000, categoryId: KIDS },
				{ amountCents: -1000, categoryId: GAS },
			],
			"test",
		);

		const parts = await db
			.prepare(
				"SELECT refund_unlinked_purchase_date AS d FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all<{ d: string | null }>();

		expect(parts.results).toEqual([{ d: "2026-09-10" }, { d: "2026-09-10" }]);

		// The list pages at 25 rows, so each part is found under its own category.
		const listedUnder = async (category: number) =>
			(
				await listTransactions(
					db,
					parseFilters(
						new URLSearchParams({ category: String(category) }),
						"2026-09",
					),
				)
			).rows
				.filter((row) => row.parentId === REFUND)
				.map((row) => row.refundUnlinkedPurchaseDate);

		expect(await listedUnder(KIDS)).toEqual(["2026-09-10"]);
		expect(await listedUnder(GAS)).toEqual(["2026-09-10"]);
	});

	it("gives a split refund's parts no unlink date when the refund carries none", async () => {
		await saveSplit(
			db,
			REFUND,
			[
				{ amountCents: -1000, categoryId: KIDS },
				{ amountCents: -1000, categoryId: GAS },
			],
			"test",
		);

		const parts = await db
			.prepare(
				"SELECT refund_unlinked_purchase_date AS d FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all<{ d: string | null }>();

		expect(parts.results).toEqual([{ d: null }, { d: null }]);
	});
});

describe("captions on the linked pair", () => {
	it("names the purchase on the refund, and the refunded amount on the purchase", async () => {
		await link(REFUND, PURCHASE);
		const { html } = await get("/transactions?month=2026-08&q=refund");
		const refund = rowHtml(html, REFUND);
		expect(refund).toContain("Kids · Refund for Aug 20");
		expect(refund).not.toContain("Counts in");
		expect(rowHtml(html, PURCHASE)).toContain("Kids · $20.00 refunded");
	});

	it("shows the refunded amount on a split part", async () => {
		// The $20 refund fits the $20 Household part (it would not fit the $10 Kids part).
		await link(REFUND, PART_HOUSEHOLD);
		const { html } = await get("/transactions?month=2026-09&q=refund");
		expect(rowHtml(html, PART_HOUSEHOLD)).toContain(
			"Household · Split from Refund Shop · $20.00 refunded",
		);
		expect(rowHtml(html, REFUND)).toContain("Household · Refund for Sep 1");
	});
});

describe("splits unlink their refunds", () => {
	it("removing a split unlinks a refund of a part and says so", async () => {
		await link(REFUND, PART_HOUSEHOLD);

		const { trigger } = await post(`/transactions/${SPLIT}/split/remove`, [
			["back", "/transactions"],
		]);

		expect(await refundOf(REFUND)).toBeNull();
		expect(trigger?.toast.message).toBe(
			"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
		);
		expect(trigger?.announce).toBe(
			"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
		);
		// It counts on its own date and category again.
		expect(
			(await loadMonth(db, "2026-09")).transactions.filter(
				(t) => t.amountCents === -2000,
			),
		).toEqual([
			{
				categoryId: GROCERIES,
				amountCents: -2000,
				income: false,
				linked: false,
			},
		]);
	});

	it("counts several refunds in the toast", async () => {
		await link(REFUND, PART_HOUSEHOLD);
		await link(SECOND_REFUND, PART_KIDS);

		const { trigger } = await post(`/transactions/${SPLIT}/split/remove`, [
			["back", "/transactions"],
		]);

		expect(trigger?.toast.message).toBe(
			"Removed split from Refund Shop. 2 refunds are no longer linked.",
		);
		expect(await refundOf(SECOND_REFUND)).toBeNull();
	});

	it("names a split refund once, not once for each of its parts, when removing a split unlinks it", async () => {
		// The $20 refund is split in two $10 parts, all three linked to one part of the split purchase.
		await link(REFUND, PART_HOUSEHOLD);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const { trigger } = await post(`/transactions/${SPLIT}/split/remove`, [
			["back", "/transactions"],
		]);

		expect(await refundOf(REFUND)).toBeNull();
		expect(trigger?.toast.message).toBe(
			"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
		);
	});

	it("names a split refund linked only through one of its parts when removing a split", async () => {
		// The $20 refund is split in two $10 parts, linked to the Household part of the split purchase.
		await link(REFUND, PART_HOUSEHOLD);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const { results } = await db
			.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
			.bind(REFUND)
			.all<{ id: number }>();

		const [kids, gas] = results.map((row) => row.id);
		// Only the Gas part still points at the Household part; the refund's own row and its Kids part do not.
		await db.batch([
			db
				.prepare(
					"UPDATE transactions SET refund_of_id = NULL WHERE id IN (?, ?)",
				)
				.bind(REFUND, kids),
			db
				.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
				.bind(PART_HOUSEHOLD, gas),
		]);

		const { trigger } = await post(`/transactions/${SPLIT}/split/remove`, [
			["back", "/transactions"],
		]);

		expect(trigger?.toast.message).toBe(
			"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
		);
	});

	it("names a split refund once, not once for each of its parts, when a purchase split unlinks it", async () => {
		// The $20 refund is split in two $10 parts, and both stay linked to the $50 purchase.
		await link(REFUND, PURCHASE);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		// Splitting the purchase, with the split refund answered Not linked: its own row and each part are unlinked.
		const { res, trigger } = await post(`/transactions/${PURCHASE}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "30"],
			["part_amount", "20"],
			[`refund_${REFUND}`, "none"],
			["back", "/transactions"],
		]);

		expect(res.status).toBe(200);
		expect(await refundOf(REFUND)).toBeNull();
		expect(trigger?.toast.message).toBe(
			"Split Refund Shop. The refund on Sep 10 is no longer linked.",
		);
		expect(trigger?.announce).toBe(
			"Saved split for Refund Shop. The refund on Sep 10 is no longer linked.",
		);
	});

	it("names the refund a purchase split unlinks when the purchase keeps a dormant refund link of its own", async () => {
		// PURCHASE was a refund of another purchase before its amount turned positive, so its own link is dormant.
		await link(REFUND, PURCHASE);
		await db
			.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
			.bind(OTHER_MERCHANT, PURCHASE)
			.run();

		const { res, trigger } = await post(`/transactions/${PURCHASE}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "30"],
			["part_amount", "20"],
			[`refund_${REFUND}`, "none"],
			["back", "/transactions"],
		]);

		expect(res.status).toBe(200);
		expect(await refundOf(REFUND)).toBeNull();
		expect(trigger?.toast.message).toBe(
			"Split Refund Shop. The refund on Sep 10 is no longer linked.",
		);
		expect(trigger?.announce).toBe(
			"Saved split for Refund Shop. The refund on Sep 10 is no longer linked.",
		);
	});

	it("re-splitting replaces the parts and unlinks their refunds", async () => {
		await link(REFUND, PART_HOUSEHOLD);

		const { res, trigger } = await post(`/transactions/${SPLIT}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "15"],
			["part_amount", "15"],
			["refund_9002", "none"],
			["back", "/transactions"],
		]);

		expect(res.status).toBe(200);
		expect(await refundOf(REFUND)).toBeNull();
		expect(trigger?.toast.message).toBe(
			"Split Refund Shop. The refund on Sep 10 is no longer linked.",
		);
		expect(trigger?.announce).toBe(
			"Saved split for Refund Shop. The refund on Sep 10 is no longer linked.",
		);
	});

	it("splitting a linked refund transfers its purchase link to each part", async () => {
		await link(REFUND, PURCHASE);
		const before = await spent("2026-08", KIDS);
		const linkedRefund = await refundOf(REFUND);
		expect(linkedRefund).toBe(PURCHASE);

		const { trigger } = await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		expect(await refundOf(PURCHASE)).toBeNull();
		expect(
			await db
				.prepare(
					"SELECT id, amount_cents, is_split, refund_of_id FROM transactions WHERE id = ?",
				)
				.bind(REFUND)
				.first(),
		).toMatchObject({
			id: REFUND,
			amount_cents: -2000,
			is_split: 1,
			refund_of_id: PURCHASE,
		});

		const parts = await db
			.prepare(
				"SELECT id, refund_of_id, credit_reviewed, credit_reviewed_by FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all<{
				refund_of_id: number | null;
				credit_reviewed: number;
				credit_reviewed_by: string | null;
			}>();

		expect(parts.results).toHaveLength(2);

		for (const part of parts.results) {
			expect(part.refund_of_id).toBe(linkedRefund);
			expect(part.credit_reviewed).toBe(1);
			expect(part.credit_reviewed_by).toBe("user");
		}

		expect(await refundOf(REFUND)).toBe(linkedRefund);
		// The budget and the purchase caption count the two $10 parts, never the split parent too.
		expect(await spent("2026-08", KIDS)).toBe(before);
		const { html } = await get("/transactions?month=2026-08&q=refund");
		expect(rowHtml(html, PURCHASE)).toContain("Kids · $20.00 refunded");
		expect(rowHtml(html, PURCHASE)).not.toContain("$40.00 refunded");
		expect(trigger?.toast.message).toBe("Split Refund Shop");
		await post(`/transactions/${REFUND}/split/remove`, [
			["back", "/transactions"],
		]);
		expect(await refundOf(REFUND)).toBe(linkedRefund);
		expect(await spent("2026-08", KIDS)).toBe(before);
	});

	it("unlinks every split part when a linked refund is marked not linked", async () => {
		await link(REFUND, PURCHASE);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);
		const beforeKids = await spent("2026-09", KIDS);
		const beforeGas = await spent("2026-09", GAS);
		const { res } = await link(REFUND, "");
		expect(res.status).toBe(200);
		expect(await refundOf(REFUND)).toBeNull();

		const parts = await db
			.prepare(
				"SELECT refund_of_id, credit_reviewed, credit_reviewed_by FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(parts.results).toEqual([
			{ refund_of_id: null, credit_reviewed: 1, credit_reviewed_by: "user" },
			{ refund_of_id: null, credit_reviewed: 1, credit_reviewed_by: "user" },
		]);
		expect(await spent("2026-09", KIDS)).toBe(beforeKids - 1000);
		expect(await spent("2026-09", GAS)).toBe(beforeGas - 1000);
	});

	it("keeps a split part's own purchase link when the refund parent is unlinked", async () => {
		await link(REFUND, PURCHASE);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
			.bind(REFUND)
			.all<{ id: number }>();

		const firstPart = parts.results[0];

		if (!firstPart) throw new Error("Expected first refund part");
		// A person linked this part to a different purchase of their own.
		await db
			.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
			.bind(AFTER_REFUND, firstPart.id)
			.run();
		await link(REFUND, "");

		const links = await db
			.prepare(
				"SELECT refund_of_id FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(links.results).toEqual([
			{ refund_of_id: AFTER_REFUND },
			{ refund_of_id: null },
		]);
	});

	it("preserves each split part's review when unlinking the refund parent", async () => {
		await link(REFUND, PURCHASE);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
			.bind(REFUND)
			.all<{ id: number }>();

		expect(parts.results).toHaveLength(2);
		const firstPart = parts.results[0];

		if (!firstPart) throw new Error("Expected first refund part");
		const beforeKids = await spent("2026-09", KIDS);
		const beforeGas = await spent("2026-09", GAS);
		await save(firstPart.id, [
			["income", "0"],
			["creditReviewedVisible", "1"],
			["creditReviewed", "0"],
		]);
		await link(REFUND, "");

		const review = await db
			.prepare(
				"SELECT refund_of_id, credit_reviewed, credit_reviewed_by FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(review.results).toEqual([
			{ refund_of_id: null, credit_reviewed: 0, credit_reviewed_by: null },
			{ refund_of_id: null, credit_reviewed: 1, credit_reviewed_by: "user" },
		]);
		expect(await spent("2026-09", KIDS)).toBe(beforeKids);
		expect(await spent("2026-09", GAS)).toBe(beforeGas - 1000);
	});

	it("splitting a formerly linked refund does not link parts to its split parent", async () => {
		await link(REFUND, PURCHASE);
		await link(REFUND, "");
		const beforeKids = await spent("2026-09", KIDS);
		const beforeGas = await spent("2026-09", GAS);

		const { trigger } = await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare(
				"SELECT refund_of_id, category_id FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(parts.results).toEqual([
			{ refund_of_id: null, category_id: KIDS },
			{ refund_of_id: null, category_id: GAS },
		]);
		expect(await refundOf(REFUND)).toBeNull();
		expect(await spent("2026-09", KIDS)).toBe(beforeKids - 1000);
		expect(await spent("2026-09", GAS)).toBe(beforeGas - 1000);
		expect(trigger?.toast.message).toBe("Split Refund Shop");
	});

	it("splitting a Jev-reviewed linked refund preserves its purchase link", async () => {
		await db
			.prepare(
				"UPDATE transactions SET refund_of_id = ?, category_source = 'jev', category_confidence = 0.95, credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(PURCHASE, REFUND)
			.run();
		const before = await spent("2026-08", KIDS);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare(
				"SELECT refund_of_id, credit_reviewed, credit_reviewed_by FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(parts.results).toEqual([
			{
				refund_of_id: PURCHASE,
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
			{
				refund_of_id: PURCHASE,
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
		]);
		expect(await spent("2026-08", KIDS)).toBe(before);
	});

	it("preserves a refund link when its purchase is temporarily excluded", async () => {
		await link(REFUND, PURCHASE);
		const before = await spent("2026-08", KIDS);
		await db
			.prepare(
				"UPDATE transactions SET excluded = 1, excluded_source = 'user' WHERE id = ?",
			)
			.bind(PURCHASE)
			.run();
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare(
				"SELECT refund_of_id FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all();

		expect(parts.results).toEqual([
			{ refund_of_id: PURCHASE },
			{ refund_of_id: PURCHASE },
		]);
		await db
			.prepare("UPDATE transactions SET excluded = 0 WHERE id = ?")
			.bind(PURCHASE)
			.run();
		expect(await spent("2026-08", KIDS)).toBe(before);
	});

	it("retains the link of an invalidated refund until its split parts are rereviewed", async () => {
		await db
			.prepare(
				"UPDATE transactions SET refund_of_id = ?, credit_reviewed = 0, credit_reviewed_by = NULL WHERE id = ?",
			)
			.bind(PURCHASE, REFUND)
			.run();
		const before = await spent("2026-08", KIDS);
		await post(`/transactions/${REFUND}/split`, [
			["part_category", String(KIDS)],
			["part_category", String(GAS)],
			["part_amount", "10"],
			["part_amount", "10"],
			["back", "/transactions"],
		]);

		const parts = await db
			.prepare(
				"SELECT id, refund_of_id, credit_reviewed FROM transactions WHERE parent_id = ? ORDER BY id",
			)
			.bind(REFUND)
			.all<{
				id: number;
				refund_of_id: number | null;
				credit_reviewed: number;
			}>();

		expect(parts.results).toEqual([
			{ id: expect.any(Number), refund_of_id: PURCHASE, credit_reviewed: 0 },
			{ id: expect.any(Number), refund_of_id: PURCHASE, credit_reviewed: 0 },
		]);
		expect(await spent("2026-08", KIDS)).toBe(before);

		for (const part of parts.results) {
			await saveEdit(
				db,
				part.id,
				{
					categoryId: null,
					alwaysForMerchant: false,
					displayName: null,
					note: null,
					excluded: false,
					income: false,
					creditReviewed: true,
				},
				"synthetic-person",
			);
		}

		expect(await spent("2026-08", KIDS)).toBe(before - 2000);
	});

	it("says nothing extra when no refund was linked", async () => {
		const { trigger } = await post(`/transactions/${SPLIT}/split/remove`, [
			["back", "/transactions"],
		]);

		expect(trigger?.toast.message).toBe("Removed split from Refund Shop");
	});

	describe("a split refund whose purchase has since been taken by another refund", () => {
		const ANOTHER = 9020;

		// A $20 refund linked to the $50 purchase and split in two $10 parts; one part is then moved off
		// the purchase, and a $40 refund takes most of it, so the whole $20 refund no longer fits.
		beforeEach(async () => {
			await link(REFUND, PURCHASE);
			await post(`/transactions/${REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "10"],
				["part_amount", "10"],
				["back", "/transactions"],
			]);
			await db.batch([
				db
					.prepare(
						"UPDATE transactions SET refund_of_id = NULL WHERE id = (SELECT MAX(id) FROM transactions WHERE parent_id = ?)",
					)
					.bind(REFUND),
				db.prepare(`INSERT INTO transactions
					(id, account_id, date, amount_cents, raw_name, category_id, category_source, refund_of_id, credit_reviewed, credit_reviewed_by)
					VALUES (${ANOTHER}, 3, '2026-09-13', -4000, 'REFUND SHOP', ${GROCERIES}, 'user', ${PURCHASE}, 1, 'user')`),
			]);
		});

		it("is unlinked when its split is removed, and says so", async () => {
			const { trigger } = await post(`/transactions/${REFUND}/split/remove`, [
				["back", "/transactions"],
			]);

			expect(await refundOf(REFUND)).toBeNull();
			expect(await refundOf(ANOTHER)).toBe(PURCHASE);
			expect(trigger?.toast.message).toBe(
				"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
			);
			expect(trigger?.announce).toBe(
				"Removed split from Refund Shop. The refund on Sep 10 is no longer linked.",
			);
		});

		it("is unlinked when it is split again, and says so", async () => {
			const { trigger } = await post(`/transactions/${REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "5"],
				["part_amount", "15"],
				["back", "/transactions"],
			]);

			expect(trigger?.toast.message).toBe(
				"Split Refund Shop. The refund on Sep 10 is no longer linked.",
			);
			expect(await refundOf(REFUND)).toBeNull();

			const linkedParts = await db
				.prepare(
					"SELECT COUNT(*) AS n FROM transactions WHERE parent_id = ? AND refund_of_id IS NOT NULL",
				)
				.bind(REFUND)
				.first<{ n: number }>();

			expect(linkedParts?.n).toBe(0);
		});
	});
});

describe("refund guards", () => {
	// A refund too big for the $50 purchase, two $30 ones, and a $6 one; a second $50 purchase.
	const BIG_REFUND = 9011;
	const THIRTY_A = 9012;
	const THIRTY_B = 9013;
	const SIX = 9014;
	const OTHER_PURCHASE = 9015;

	const TOO_BIG_50 =
		"This refund is more than what's left of that purchase ($50.00 left).";

	const tooBig = (left: string) =>
		`This refund is more than what's left of that purchase (${left} left).`;

	beforeEach(async () => {
		await db
			.prepare(`INSERT INTO transactions
			(id, account_id, date, amount_cents, raw_name, category_id, category_source, is_split, parent_id) VALUES
			(${BIG_REFUND}, 3, '2026-09-11', -6000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL),
			(${THIRTY_A}, 3, '2026-09-13', -3000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL),
			(${THIRTY_B}, 3, '2026-09-14', -3000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL),
			(${SIX}, 3, '2026-09-16', -600, 'REFUND SHOP', ${GROCERIES}, 'user', 0, NULL),
			(${OTHER_PURCHASE}, 3, '2026-09-02', 5000, 'REFUND SHOP', ${KIDS}, 'jev', 0, NULL)`)
			.run();
	});

	/** The edit panel's alert under "This refunds…", or undefined when there is none. */
	const refundAlert = (html: string) =>
		html
			.match(/<p id="refund-error" role="alert"[^>]*>([^<]*)<\/p>/)?.[1]
			?.replaceAll("&#39;", "'");

	const row = (id: number) =>
		db
			.prepare(
				"SELECT refund_of_id, note, excluded, excluded_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
			)
			.bind(id)
			.first<{
				refund_of_id: number | null;
				note: string | null;
				excluded: number;
				excluded_source: string | null;
				credit_reviewed: number | null;
				credit_reviewed_by: string | null;
			}>();

	const EDIT = {
		categoryId: null,
		alwaysForMerchant: false,
		displayName: "Refund Shop",
		note: null,
		excluded: false,
		income: false,
		creditReviewed: false,
	};

	describe("a refund can't be more than what's left of its purchase", () => {
		it("refuses a $60 refund of a $50 purchase, with an alert, status 422 and nothing saved", async () => {
			const { res, html, trigger } = await save(BIG_REFUND, [
				["refund_of", String(PURCHASE)],
				["note", "should not save"],
			]);

			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(TOO_BIG_50);
			// The panel is back, with the field and its error tied together and the section open.
			expect(html).toMatch(
				/<fieldset[^>]*aria-describedby="refund-error"[^>]*>\s*<legend class="sr-only">Purchase this refunds/,
			);
			expect(html).toMatch(
				/<details[^>]*\bopen\b[^>]*>\s*<summary[^>]*>[\s\S]*?This refunds…/,
			);
			// What the person chose and typed is still there to correct.
			expect(html).toMatch(
				new RegExp(`name="refund_of" value="${PURCHASE}"[^>]*checked`),
			);
			expect(html).toContain("should not save");
			expect(trigger).toBeNull();
			expect(await row(BIG_REFUND)).toMatchObject({
				refund_of_id: null,
				note: null,
			});
		});

		it("lets a refund be exactly what's left", async () => {
			await db
				.prepare("UPDATE transactions SET amount_cents = -5000 WHERE id = ?")
				.bind(BIG_REFUND)
				.run();
			const { res } = await link(BIG_REFUND, PURCHASE);
			expect(res.status).toBe(200);
			expect(await refundOf(BIG_REFUND)).toBe(PURCHASE);
		});

		it("refuses the second of two $30 refunds of a $50 purchase, saying $20.00 is left", async () => {
			const first = await link(THIRTY_A, PURCHASE);
			expect(first.res.status).toBe(200);

			const { res, html } = await save(THIRTY_B, [
				["refund_of", String(PURCHASE)],
				["note", "second"],
			]);

			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$20.00"));
			expect(await row(THIRTY_B)).toMatchObject({
				refund_of_id: null,
				note: null,
			});
			// The first is untouched.
			expect(await refundOf(THIRTY_A)).toBe(PURCHASE);
		});

		it("counts every refund linked to the purchase, then refuses anything once it's all refunded", async () => {
			await link(THIRTY_A, PURCHASE);
			expect((await link(REFUND, PURCHASE)).res.status).toBe(200);
			// Nothing is left, so the panel no longer offers it, and a save that names it anyway is refused.
			const { res, html } = await link(SECOND_REFUND, PURCHASE);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe("Pick a purchase from the list.");
			expect(await refundOf(SECOND_REFUND)).toBeNull();
			expect(
				await saveEdit(
					db,
					SECOND_REFUND,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({
				saved: false,
				refundLeftCents: 0,
			});
		});

		it("counts a refund that was excluded after it was linked", async () => {
			await link(THIRTY_A, PURCHASE);
			await db
				.prepare(
					"UPDATE transactions SET excluded = 1, excluded_source = 'user' WHERE id = ?",
				)
				.bind(THIRTY_A)
				.run();
			const { res, html } = await link(THIRTY_B, PURCHASE);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$20.00"));
		});

		it("counts the parts of a split refund once, not the parent too", async () => {
			await link(REFUND, PURCHASE);
			await post(`/transactions/${REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "10"],
				["part_amount", "10"],
				["back", "/transactions"],
			]);
			// $20 is refunded, as two $10 parts: $30 is left, so a $30 refund fits and then nothing does.
			expect((await link(THIRTY_A, PURCHASE)).res.status).toBe(200);
			expect(
				await saveEdit(
					db,
					SIX,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 0 });
		});

		it("says $0.00 left, never a negative, for a purchase that was already over-refunded", async () => {
			await db
				.prepare(
					"UPDATE transactions SET refund_of_id = ?, credit_reviewed = 1 WHERE id IN (?, ?)",
				)
				.bind(PURCHASE, BIG_REFUND, THIRTY_A)
				.run();
			expect(
				await saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 0 });
		});

		it("lets a refund be unlinked from an over-refunded purchase", async () => {
			await db
				.prepare(
					"UPDATE transactions SET refund_of_id = ?, credit_reviewed = 1 WHERE id IN (?, ?)",
				)
				.bind(PURCHASE, BIG_REFUND, THIRTY_A)
				.run();
			const { res } = await link(BIG_REFUND, "");
			expect(res.status).toBe(200);
			expect(await refundOf(BIG_REFUND)).toBeNull();
		});

		it("compares in integer cents: 334 + 334 + 333 is exactly $10.01", async () => {
			await db.batch([
				db
					.prepare("UPDATE transactions SET amount_cents = 1001 WHERE id = ?")
					.bind(PURCHASE),
				db
					.prepare("UPDATE transactions SET amount_cents = -334 WHERE id = ?")
					.bind(THIRTY_A),
				db
					.prepare("UPDATE transactions SET amount_cents = -334 WHERE id = ?")
					.bind(THIRTY_B),
				db
					.prepare("UPDATE transactions SET amount_cents = -333 WHERE id = ?")
					.bind(SIX),
			]);
			expect((await link(THIRTY_A, PURCHASE)).res.status).toBe(200);
			expect((await link(THIRTY_B, PURCHASE)).res.status).toBe(200);
			expect((await link(SIX, PURCHASE)).res.status).toBe(200);
		});

		it("refuses a refund one cent over what's left, and says so to the cent", async () => {
			await db.batch([
				db
					.prepare("UPDATE transactions SET amount_cents = 1001 WHERE id = ?")
					.bind(PURCHASE),
				db
					.prepare("UPDATE transactions SET amount_cents = -334 WHERE id = ?")
					.bind(THIRTY_A),
				db
					.prepare("UPDATE transactions SET amount_cents = -334 WHERE id = ?")
					.bind(THIRTY_B),
				db
					.prepare("UPDATE transactions SET amount_cents = -334 WHERE id = ?")
					.bind(SIX),
			]);
			await link(THIRTY_A, PURCHASE);
			await link(THIRTY_B, PURCHASE);
			const { res, html } = await link(SIX, PURCHASE);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$3.33"));
		});
	});

	describe("reviewing a linked credit as not income counts it against its purchase", () => {
		// SIX becomes a $20 credit linked to the $50 purchase and never reviewed, so it doesn't count yet.
		const REVIEW_AS_NOT_INCOME: [string, string][] = [
			["creditReviewed", "1"],
			["creditReviewed_was", "0"],
			["income", "0"],
			["income_was", "0"],
		];

		const unreviewedCredit = () =>
			db
				.prepare(
					"UPDATE transactions SET amount_cents = -2000, refund_of_id = ? WHERE id = ?",
				)
				.bind(PURCHASE, SIX)
				.run();

		it("refuses it when the purchase has nothing left, saying so, and saves nothing", async () => {
			await db
				.prepare("UPDATE transactions SET amount_cents = -5000 WHERE id = ?")
				.bind(BIG_REFUND)
				.run();
			expect((await link(BIG_REFUND, PURCHASE)).res.status).toBe(200);
			await unreviewedCredit();

			const { res, html, trigger } = await save(SIX, [
				["refund_of", String(PURCHASE)],
				...REVIEW_AS_NOT_INCOME,
				["note", "should not save"],
			]);

			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$0.00"));
			expect(trigger).toBeNull();
			expect(await row(SIX)).toMatchObject({
				refund_of_id: PURCHASE,
				note: null,
				credit_reviewed: null,
			});
		});

		it("saves it when the purchase still has $20 left", async () => {
			expect((await link(THIRTY_A, PURCHASE)).res.status).toBe(200);
			await unreviewedCredit();

			const { res, html } = await save(SIX, [
				["refund_of", String(PURCHASE)],
				...REVIEW_AS_NOT_INCOME,
			]);

			expect(res.status).toBe(200);
			expect(refundAlert(html)).toBeUndefined();
			expect(await row(SIX)).toMatchObject({
				refund_of_id: PURCHASE,
				credit_reviewed: 1,
			});
		});

		it("saves a note on a linked credit that already counts, even when its purchase is over-refunded", async () => {
			await db
				.prepare(
					"UPDATE transactions SET refund_of_id = ?, credit_reviewed = 1 WHERE id IN (?, ?)",
				)
				.bind(PURCHASE, BIG_REFUND, THIRTY_A)
				.run();

			const { res } = await save(THIRTY_A, [
				["refund_of", String(PURCHASE)],
				["note", "note only"],
			]);

			expect(res.status).toBe(200);
			expect(await row(THIRTY_A)).toMatchObject({
				refund_of_id: PURCHASE,
				note: "note only",
			});
		});

		describe("a linked split credit's parts count against the purchase too", () => {
			const PART_A = 9031;
			const PART_B = 9032;
			const OTHER_LABEL = "Sep 2 · $50.00 · Kids";

			const otherPurchase = {
				id: OTHER_PURCHASE,
				date: "2026-09-02",
				amountCents: 5000,
				categoryName: "Kids",
			};

			type Split = {
				parent: number | null;
				partA: number | null;
				partB: number | null;
			};

			// The alert when a part is refused for the purchase it is linked to (not the credit's own purchase).
			const partTooBig = (left: string, label: string) =>
				`Part of this refund is for the ${label} purchase and is more than what's left of it (${left} left).`;

			// SIX becomes a $20 split credit in two $10 parts, never reviewed, so nothing counts yet. Each link is
			// null for unlinked, or a purchase. An unreviewed part still takes up room on its purchase, so a
			// purchase is filled before its parts are made (fillUp, linkRefunds).
			const unreviewedSplitCredit = (
				links: {
					parent?: number | null;
					partA?: number | null;
					partB?: number | null;
				} = {},
			) => {
				const { parent = PURCHASE, partA = PURCHASE, partB = PURCHASE } = links;

				return db.batch([
					db
						.prepare(
							"UPDATE transactions SET amount_cents = -2000, category_id = NULL, category_source = NULL, is_split = 1, refund_of_id = ? WHERE id = ?",
						)
						.bind(parent, SIX),
					db
						.prepare(`INSERT INTO transactions
						(id, account_id, date, amount_cents, raw_name, category_id, category_source, is_split, parent_id, refund_of_id) VALUES
						(${PART_A}, 3, '2026-09-16', -1000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, ${SIX}, ?),
						(${PART_B}, 3, '2026-09-16', -1000, 'REFUND SHOP', ${GROCERIES}, 'user', 0, ${SIX}, ?)`)
						.bind(partA, partB),
				]);
			};

			/** Makes a purchase full: BIG_REFUND, the whole $50, is linked to it. */
			const fillUp = async (purchase: number) => {
				await db
					.prepare("UPDATE transactions SET amount_cents = -5000 WHERE id = ?")
					.bind(BIG_REFUND)
					.run();
				expect((await link(BIG_REFUND, purchase)).res.status).toBe(200);
			};

			/** Links refunds to a purchase one at a time, each of which must fit. */
			const linkRefunds = async (purchase: number, refunds: number[]) => {
				for (const refund of refunds)
					expect((await link(refund, purchase)).res.status).toBe(200);
			};

			const parts = async () =>
				(
					await db
						.prepare(
							"SELECT id, refund_of_id, credit_reviewed, credit_reviewed_by FROM transactions WHERE parent_id = ? ORDER BY id",
						)
						.bind(SIX)
						.all()
				).results;

			/** The parts as a row expects them: linked as `split` says, and reviewed or not. */
			const partsAs = (split: Split, reviewed: boolean) => [
				{
					id: PART_A,
					refund_of_id: split.partA,
					credit_reviewed: reviewed ? 1 : null,
					credit_reviewed_by: reviewed ? "user" : null,
				},
				{
					id: PART_B,
					refund_of_id: split.partB,
					credit_reviewed: reviewed ? 1 : null,
					credit_reviewed_by: reviewed ? "user" : null,
				},
			];

			/** Everything a save can change here: the credit, its parts, and Spent in both months. */
			const snapshot = async () => ({
				credit: await row(SIX),
				parts: await parts(),
				"2026-08": await spent("2026-08", KIDS),
				"2026-09": await spent("2026-09", KIDS),
			});

			type Outcome =
				| { alert: string }
				| { refused: SaveEditResult }
				| {
						links: Split;
						reviewed: boolean;
						dropped: { "2026-08": number; "2026-09": number };
				  };

			type Scenario = {
				name: string;
				arrange?: () => Promise<void>;
				split: Split;
				/** The purchase the refund is linked to after the save; null unlinks it. */
				linkTo: number | null;
				/** Whether the panel ticks "Count as not income" on the credit. */
				review: boolean;
				outcome: Outcome;
			};

			// A save that links the parent to a new purchase goes straight to saveEdit, as the panel offers a
			// split parent only its current link; every other save goes through the route, which shows the alert.
			const SCENARIOS: Scenario[] = [
				{
					name: "review only, parent and parts on PURCHASE, PURCHASE full",
					arrange: () => fillUp(PURCHASE),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: PURCHASE,
					review: true,
					outcome: { alert: tooBig("$0.00") },
				},
				{
					name: "review only, parent and parts on PURCHASE, SECOND_REFUND on it",
					arrange: () => linkRefunds(PURCHASE, [SECOND_REFUND]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: PURCHASE,
					review: true,
					outcome: {
						links: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
						reviewed: true,
						dropped: { "2026-08": 2000, "2026-09": 0 },
					},
				},
				{
					name: "review only, parent and parts on PURCHASE, $15 left on it",
					arrange: () => linkRefunds(PURCHASE, [THIRTY_A, SECOND_REFUND]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: PURCHASE,
					review: true,
					outcome: { alert: tooBig("$15.00") },
				},
				{
					name: "review only, parent and first part on PURCHASE, second part on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: { parent: PURCHASE, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: PURCHASE,
					review: true,
					outcome: { alert: partTooBig("$0.00", OTHER_LABEL) },
				},
				{
					name: "review only, parent unlinked, first part on PURCHASE, second part on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: { parent: null, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: null,
					review: true,
					outcome: { alert: partTooBig("$0.00", OTHER_LABEL) },
				},
				{
					name: "review only, parent unlinked, first part on PURCHASE, second part on OTHER_PURCHASE with room",
					split: { parent: null, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: null,
					review: true,
					outcome: {
						links: { parent: null, partA: PURCHASE, partB: OTHER_PURCHASE },
						reviewed: true,
						dropped: { "2026-08": 1000, "2026-09": 1000 },
					},
				},
				{
					name: "link only, parent and parts on PURCHASE, OTHER_PURCHASE with $15 left for this refund",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A, SECOND_REFUND]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: false,
					outcome: {
						refused: { saved: false, refundLeftCents: 1500 },
					},
				},
				{
					name: "link only, parent and parts on PURCHASE, an empty OTHER_PURCHASE",
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: false,
					outcome: {
						links: {
							parent: OTHER_PURCHASE,
							partA: OTHER_PURCHASE,
							partB: OTHER_PURCHASE,
						},
						reviewed: false,
						dropped: { "2026-08": 0, "2026-09": 0 },
					},
				},
				{
					name: "link and review, parent on PURCHASE, both parts on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: {
						parent: PURCHASE,
						partA: OTHER_PURCHASE,
						partB: OTHER_PURCHASE,
					},
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: {
							saved: false,
							refundLeftCents: 0,
							refundPurchase: otherPurchase,
						},
					},
				},
				{
					name: "link and review, parent unlinked, both parts on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: { parent: null, partA: OTHER_PURCHASE, partB: OTHER_PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: {
							saved: false,
							refundLeftCents: 0,
							refundPurchase: otherPurchase,
						},
					},
				},
				{
					name: "link and review, parent on PURCHASE, both parts on OTHER_PURCHASE with $15 left for this refund",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A, SECOND_REFUND]),
					split: {
						parent: PURCHASE,
						partA: OTHER_PURCHASE,
						partB: OTHER_PURCHASE,
					},
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: {
							saved: false,
							refundLeftCents: 1500,
							refundPurchase: otherPurchase,
						},
					},
				},
				{
					name: "link and review, parent on PURCHASE, both parts on OTHER_PURCHASE with $20 left for this refund",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A]),
					split: {
						parent: PURCHASE,
						partA: OTHER_PURCHASE,
						partB: OTHER_PURCHASE,
					},
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						links: {
							parent: OTHER_PURCHASE,
							partA: OTHER_PURCHASE,
							partB: OTHER_PURCHASE,
						},
						reviewed: true,
						dropped: { "2026-08": 0, "2026-09": 2000 },
					},
				},
				{
					name: "link and review, both parts on PURCHASE (they follow the parent), $15 left for this refund on OTHER_PURCHASE",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A, SECOND_REFUND]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: { saved: false, refundLeftCents: 1500 },
					},
				},
				{
					name: "link and review, both parts on PURCHASE (they follow the parent), $20 left for this refund on OTHER_PURCHASE",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						links: {
							parent: OTHER_PURCHASE,
							partA: OTHER_PURCHASE,
							partB: OTHER_PURCHASE,
						},
						reviewed: true,
						dropped: { "2026-08": 0, "2026-09": 2000 },
					},
				},
				{
					name: "link and review, first part on PURCHASE (it follows the parent), second part on OTHER_PURCHASE with $15 left for this refund",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A, SECOND_REFUND]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: { saved: false, refundLeftCents: 1500 },
					},
				},
				{
					name: "link and review, first part on PURCHASE (it follows the parent), second part on OTHER_PURCHASE with $20 left for this refund",
					arrange: () => linkRefunds(OTHER_PURCHASE, [THIRTY_A]),
					split: { parent: PURCHASE, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						links: {
							parent: OTHER_PURCHASE,
							partA: OTHER_PURCHASE,
							partB: OTHER_PURCHASE,
						},
						reviewed: true,
						dropped: { "2026-08": 0, "2026-09": 2000 },
					},
				},
				{
					name: "link and review, first part on PURCHASE (it follows the parent), second part on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: { parent: PURCHASE, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: OTHER_PURCHASE,
					review: true,
					outcome: {
						refused: {
							saved: false,
							refundLeftCents: 0,
							refundPurchase: otherPurchase,
						},
					},
				},
				{
					name: "unlink and review, parent and parts on a full PURCHASE",
					arrange: () => fillUp(PURCHASE),
					split: { parent: PURCHASE, partA: PURCHASE, partB: PURCHASE },
					linkTo: null,
					review: true,
					outcome: {
						links: { parent: null, partA: null, partB: null },
						reviewed: true,
						dropped: { "2026-08": 0, "2026-09": 0 },
					},
				},
				{
					name: "unlink and review, first part on PURCHASE, second part on a full OTHER_PURCHASE",
					arrange: () => fillUp(OTHER_PURCHASE),
					split: { parent: PURCHASE, partA: PURCHASE, partB: OTHER_PURCHASE },
					linkTo: null,
					review: true,
					outcome: { alert: partTooBig("$0.00", OTHER_LABEL) },
				},
			];

			/** Each row saves (or refuses) the split and checks the state it leaves behind. */
			it.each(SCENARIOS)("$name", async (s) => {
				await s.arrange?.();
				await unreviewedSplitCredit(s.split);
				const before = await snapshot();
				const note = "links" in s.outcome ? null : "should not save";

				if (s.linkTo !== null && s.linkTo !== s.split.parent) {
					const result = await saveEdit(
						db,
						SIX,
						{
							...EDIT,
							refundOfId: s.linkTo,
							note,
							creditReviewed: s.review,
							creditReviewedWas: false,
						},
						"test",
					);

					expect(result).toEqual(
						"refused" in s.outcome ? s.outcome.refused : { saved: true },
					);
				} else {
					const { res, html, trigger } = await save(SIX, [
						["refund_of", s.linkTo === null ? "" : String(s.linkTo)],
						...(s.review ? REVIEW_AS_NOT_INCOME : []),
						...(note === null
							? []
							: [["note", note] satisfies [string, string]]),
					]);

					if ("alert" in s.outcome) {
						expect(res.status).toBe(422);
						expect(refundAlert(html)).toBe(s.outcome.alert);
						expect(trigger).toBeNull();
					} else {
						expect(res.status).toBe(200);
						expect(refundAlert(html)).toBeUndefined();
					}
				}

				if ("links" in s.outcome) {
					expect(await refundOf(SIX)).toBe(s.outcome.links.parent);
					expect(await parts()).toEqual(
						partsAs(s.outcome.links, s.outcome.reviewed),
					);
					expect(await spent("2026-08", KIDS)).toBe(
						before["2026-08"] - s.outcome.dropped["2026-08"],
					);
					expect(await spent("2026-09", KIDS)).toBe(
						before["2026-09"] - s.outcome.dropped["2026-09"],
					);
				} else {
					expect(await snapshot()).toEqual(before);
				}
			});

			// The picker offers no purchase for an unlinked split, so this save is made directly, as the route would hold it.
			it("refuses linking and reviewing it together when a part on another purchase has nothing left there, and links nothing", async () => {
				await db
					.prepare("UPDATE transactions SET amount_cents = -5000 WHERE id = ?")
					.bind(BIG_REFUND)
					.run();
				expect((await link(BIG_REFUND, OTHER_PURCHASE)).res.status).toBe(200);
				await unreviewedSplitCredit({
					parent: null,
					partA: null,
					partB: OTHER_PURCHASE,
				});

				const result = await saveEdit(
					db,
					SIX,
					{
						...EDIT,
						refundOfId: PURCHASE,
						note: "should not save",
						creditReviewed: true,
						creditReviewedWas: false,
					},
					"demo",
				);

				expect(result).toEqual({
					saved: false,
					refundLeftCents: 0,
					refundPurchase: otherPurchase,
				});
				expect(await row(SIX)).toMatchObject({
					refund_of_id: null,
					note: null,
					credit_reviewed: null,
				});
				expect(await refundOf(PART_A)).toBeNull();
				expect(await parts()).toEqual([
					{
						id: PART_A,
						refund_of_id: null,
						credit_reviewed: null,
						credit_reviewed_by: null,
					},
					{
						id: PART_B,
						refund_of_id: OTHER_PURCHASE,
						credit_reviewed: null,
						credit_reviewed_by: null,
					},
				]);
			});
		});
	});

	describe("a refund of a split part is checked against the part", () => {
		it("refuses a $20 refund of a $10 part, though the whole split is $30", async () => {
			const { res, html } = await link(REFUND, PART_KIDS);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$10.00"));
			expect(await refundOf(REFUND)).toBeNull();
		});

		it("takes a refund that fits the part, then counts it against that part only", async () => {
			expect((await link(SECOND_REFUND, PART_KIDS)).res.status).toBe(200);
			// $5 of the $10 part is refunded, so a $6 refund no longer fits, and says $5.00 is left.
			const { res, html } = await link(SIX, PART_KIDS);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$5.00"));
			// The other part still has all of its $20.
			expect((await link(REFUND, PART_HOUSEHOLD)).res.status).toBe(200);
		});
	});

	describe("re-linking and saving again", () => {
		it("re-saving the same link passes, even when the purchase is fully refunded", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);

			// $50 of $50 is refunded; saving the $30's own link again isn't asking for more.
			const { res, html } = await save(THIRTY_A, [
				["refund_of", String(PURCHASE)],
				["note", "same link"],
			]);

			expect(res.status).toBe(200);
			expect(refundAlert(html)).toBeUndefined();
			expect(await row(THIRTY_A)).toMatchObject({
				refund_of_id: PURCHASE,
				note: "same link",
			});
		});

		it("saveEdit with the link it already has is saved, not counted against itself", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			expect(
				await saveEdit(
					db,
					THIRTY_A,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: true });
			expect(await refundOf(THIRTY_A)).toBe(PURCHASE);
		});

		it("moving a refund to another purchase isn't held back by its old link, and frees the old one", async () => {
			// $50 is fully refunded by $30 and $20.
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			expect((await link(THIRTY_B, PURCHASE)).res.status).toBe(422);
			expect(await refundOf(THIRTY_B)).toBeNull();
			// The $30 moves to the other $50 purchase: its old link isn't counted there.
			const moved = await link(THIRTY_A, OTHER_PURCHASE);
			expect(moved.res.status).toBe(200);
			expect(await refundOf(THIRTY_A)).toBe(OTHER_PURCHASE);
			// And the first purchase has $30 left again.
			expect((await link(THIRTY_B, PURCHASE)).res.status).toBe(200);
		});

		it("is checked against the new purchase when it moves, and stays where it was if refused", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, OTHER_PURCHASE);
			await link(SIX, OTHER_PURCHASE);
			// $24 is left of the other purchase; moving a $30 refund there is too much.
			const { res, html } = await link(THIRTY_A, OTHER_PURCHASE);
			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$24.00"));
			expect(await refundOf(THIRTY_A)).toBe(PURCHASE);
		});
	});

	describe("linking a refund includes it in the budget", () => {
		const excludeAsJev = () =>
			db
				.prepare(
					"UPDATE transactions SET flag_reimbursement = 1, excluded = 1, excluded_source = 'jev' WHERE id = ?",
				)
				.bind(REFUND)
				.run();

		it("an excluded refund counts once it's linked, as the person's choice", async () => {
			await excludeAsJev();
			const before = await spent("2026-08", KIDS);

			// The panel posts the Exclude chip as it was drawn, checked.
			const { res, trigger } = await save(REFUND, [
				["refund_of", String(PURCHASE)],
				["excluded", "1"],
			]);

			expect(res.status).toBe(200);
			expect(await row(REFUND)).toMatchObject({
				refund_of_id: PURCHASE,
				excluded: 0,
				excluded_source: "user",
			});
			// It counts, in its purchase's month and category.
			expect(await spent("2026-08", KIDS)).toBe(before - 2000);
			expect(trigger?.announce).toContain("It counts in the budget again.");
		});

		it("includes it when the form says nothing about exclusion", async () => {
			await excludeAsJev();
			await link(REFUND, PURCHASE);
			expect(await row(REFUND)).toMatchObject({
				excluded: 0,
				excluded_source: "user",
			});
		});

		it("includes an excluded refund through saveEdit too, whatever it is asked to hold", async () => {
			await excludeAsJev();
			expect(
				await saveEdit(
					db,
					REFUND,
					{
						...EDIT,
						excluded: true,
						creditReviewed: true,
						refundOfId: PURCHASE,
					},
					"test",
				),
			).toEqual({ saved: true });
			expect(await row(REFUND)).toMatchObject({
				excluded: 0,
				excluded_source: "user",
			});
		});

		it("leaves an excluded refund excluded when the link is refused", async () => {
			await db
				.prepare(
					"UPDATE transactions SET flag_reimbursement = 1, excluded = 1, excluded_source = 'jev' WHERE id = ?",
				)
				.bind(BIG_REFUND)
				.run();

			const { res } = await save(BIG_REFUND, [
				["refund_of", String(PURCHASE)],
				["excluded", "1"],
			]);

			expect(res.status).toBe(422);
			expect(await row(BIG_REFUND)).toMatchObject({
				refund_of_id: null,
				excluded: 1,
				excluded_source: "jev",
			});
		});

		it("doesn't touch an included refund's exclusion source when it's linked", async () => {
			await link(REFUND, PURCHASE);
			expect(await row(REFUND)).toMatchObject({
				excluded: 0,
				excluded_source: null,
			});
		});

		it("respects excluding a linked refund afterwards, while the link is unchanged", async () => {
			await link(REFUND, PURCHASE);
			await save(REFUND, [
				["refund_of", String(PURCHASE)],
				["excluded", "1"],
			]);
			expect(await row(REFUND)).toMatchObject({
				refund_of_id: PURCHASE,
				excluded: 1,
				excluded_source: "user",
			});
		});

		it("marks the credit reviewed even when the panel's review chip is left unticked", async () => {
			await db
				.prepare(
					"UPDATE transactions SET credit_reviewed = 0, credit_reviewed_by = NULL WHERE id = ?",
				)
				.bind(REFUND)
				.run();
			const before = await spent("2026-08", KIDS);

			const { res } = await save(REFUND, [
				["refund_of", String(PURCHASE)],
				["creditReviewedVisible", "1"],
			]);

			expect(res.status).toBe(200);
			expect(await row(REFUND)).toMatchObject({
				refund_of_id: PURCHASE,
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			});
			expect(await spent("2026-08", KIDS)).toBe(before - 2000);
		});
	});

	describe("the write checks the amount itself", () => {
		it("saveEdit refuses a link that doesn't fit, returning what's left and writing nothing", async () => {
			const result = await saveEdit(
				db,
				BIG_REFUND,
				{
					...EDIT,
					note: "should not save",
					creditReviewed: true,
					refundOfId: PURCHASE,
				},
				"test",
			);

			expect(result).toEqual({ saved: false, refundLeftCents: 5000 });
			expect(await row(BIG_REFUND)).toMatchObject({
				refund_of_id: null,
				note: null,
				credit_reviewed: null,
			});
		});

		it("saveEdit leaves a split refund's parts where they were when the link is refused", async () => {
			// A $60 refund, split in two $30 parts, can't be moved to the $50 purchase.
			await post(`/transactions/${BIG_REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "30"],
				["part_amount", "30"],
				["back", "/transactions"],
			]);
			expect(
				await saveEdit(
					db,
					BIG_REFUND,
					{ ...EDIT, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 5000 });

			const { results } = await db
				.prepare("SELECT refund_of_id FROM transactions WHERE parent_id = ?")
				.bind(BIG_REFUND)
				.all();

			expect(results).toEqual([{ refund_of_id: null }, { refund_of_id: null }]);
		});

		it("of two saves at once, only the one that fits is saved", async () => {
			const [a, b] = await Promise.all([
				saveEdit(
					db,
					THIRTY_A,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"a",
				),
				saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, creditReviewed: true, refundOfId: PURCHASE },
					"b",
				),
			]);

			expect([a.saved, b.saved].sort()).toEqual([false, true]);
			const refused = a.saved ? b : a;
			expect(refused).toEqual({ saved: false, refundLeftCents: 2000 });

			const { results } = await db
				.prepare(
					"SELECT id FROM transactions WHERE refund_of_id = ? ORDER BY id",
				)
				.bind(PURCHASE)
				.all();

			expect(results).toHaveLength(1);
		});

		it("of two panel saves at once, only the one that fits is saved", async () => {
			const [a, b] = await Promise.all([
				link(THIRTY_A, PURCHASE),
				link(THIRTY_B, PURCHASE),
			]);

			expect([a.res.status, b.res.status].sort()).toEqual([200, 422]);

			const { results } = await db
				.prepare("SELECT id FROM transactions WHERE refund_of_id = ?")
				.bind(PURCHASE)
				.all();

			expect(results).toHaveLength(1);
		});
	});

	describe("the purchases a refund is offered", () => {
		const ids = async (id: number) =>
			(await refundPurchases(db, await detail(id))).map((p) => p.id);

		it("leaves out a purchase with nothing left to refund", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			expect(await ids(SECOND_REFUND)).not.toContain(PURCHASE);
			const { html } = await get(`/transactions/${SECOND_REFUND}`);
			expect(html).not.toContain("Aug 20 · $50.00");
			expect(html).toContain("Sep 2 · $50.00");
		});

		it("still offers a purchase with some left, even less than the refund", async () => {
			await link(THIRTY_A, PURCHASE);
			expect(await ids(BIG_REFUND)).toContain(PURCHASE);
			expect(await ids(THIRTY_B)).toContain(PURCHASE);
		});

		it("always offers the purchase a refund is linked to, even when that purchase is fully refunded", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			expect(await ids(THIRTY_A)).toContain(PURCHASE);
			expect(await ids(REFUND)).toContain(PURCHASE);
			const { html } = await get(`/transactions/${THIRTY_A}`);
			expect(html).toMatch(
				new RegExp(`name="refund_of" value="${PURCHASE}"[^>]*checked`),
			);
		});

		it("offers a purchase again once a refund is unlinked", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			await link(THIRTY_A, "");
			expect(await ids(SECOND_REFUND)).toContain(PURCHASE);
		});
	});

	describe("the panel is saved whole or not at all", () => {
		/** Everything a save of the panel can change, for one refund and the rest of its merchant. */
		const everything = async (id: number) => ({
			refund: await db
				.prepare(
					"SELECT refund_of_id, category_id, category_source, note, excluded, excluded_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
				)
				.bind(id)
				.first(),
			merchant: await db
				.prepare(
					"SELECT display_name, default_category_id FROM merchants WHERE raw_name = 'REFUND SHOP'",
				)
				.first(),
			others: (
				await db
					.prepare(
						"SELECT id, category_id, category_source FROM transactions WHERE raw_name = 'REFUND SHOP' AND id != ? ORDER BY id",
					)
					.bind(id)
					.all()
			).results,
		});

		it("a refused link saves none of the panel's other changes", async () => {
			const before = await everything(BIG_REFUND);
			expect(
				await saveEdit(
					db,
					BIG_REFUND,
					{
						categoryId: GAS,
						alwaysForMerchant: true,
						displayName: "Renamed",
						note: "should not save",
						excluded: true,
						income: false,
						creditReviewed: true,
						refundOfId: PURCHASE,
					},
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 5000 });
			// The refund, the merchant's name and rule, and the merchant's other transactions.
			expect(await everything(BIG_REFUND)).toEqual(before);
			expect(before.refund).toMatchObject({
				refund_of_id: null,
				category_id: GROCERIES,
				note: null,
				excluded: 0,
			});
			expect(before.merchant).toEqual({
				display_name: "Refund Shop",
				default_category_id: null,
			});
		});

		it("if the rest of the panel can't be saved, the link isn't saved either", async () => {
			const before = await everything(THIRTY_A);
			// A category that doesn't exist fails the panel's own UPDATE, after the link would have taken.
			await expect(
				saveEdit(
					db,
					THIRTY_A,
					{ ...EDIT, categoryId: 987654, refundOfId: PURCHASE },
					"test",
				),
			).rejects.toThrow();
			expect(await everything(THIRTY_A)).toEqual(before);
			expect(await refundOf(THIRTY_A)).toBeNull();
		});

		it("a refused link leaves the rest of a split's exclusion alone", async () => {
			await post(`/transactions/${BIG_REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "55"],
				["part_amount", "5"],
				["back", "/transactions"],
			]);

			const { results: parts } = await db
				.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
				.bind(BIG_REFUND)
				.all<{ id: number }>();

			const big = itemAt(parts, 0).id;
			// The $55 part can't link to the $50 purchase, and excluding it must not reach its parent
			// or its other part either.
			expect(
				await saveEdit(
					db,
					big,
					{ ...EDIT, excluded: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 5000 });

			const { results } = await db
				.prepare(
					"SELECT id, excluded, refund_of_id FROM transactions WHERE id = ?1 OR parent_id = ?1 ORDER BY id",
				)
				.bind(BIG_REFUND)
				.all();

			expect(results.map((r) => [r.excluded, r.refund_of_id])).toEqual([
				[0, null],
				[0, null],
				[0, null],
			]);
		});

		it("an accepted link saves all of the panel's changes", async () => {
			expect(
				await saveEdit(
					db,
					THIRTY_A,
					{
						categoryId: GAS,
						alwaysForMerchant: true,
						displayName: "Renamed",
						note: "all saved",
						excluded: false,
						income: false,
						creditReviewed: false,
						refundOfId: PURCHASE,
					},
					"test",
				),
			).toEqual({ saved: true });
			const after = await everything(THIRTY_A);
			expect(after.refund).toEqual({
				refund_of_id: PURCHASE,
				category_id: GAS,
				category_source: "user",
				note: "all saved",
				excluded: 0,
				excluded_source: null,
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			});
			expect(after.merchant).toEqual({
				display_name: "Renamed",
				default_category_id: GAS,
			});
			// The merchant's rule recategorized its other transactions, except a person's choices.
			const byId = new Map(after.others.map((r) => [r.id, r]));
			expect(byId.get(TOO_OLD)).toMatchObject({
				category_id: GAS,
				category_source: "merchant_rule",
			});
			expect(byId.get(REFUND)).toMatchObject({
				category_id: GROCERIES,
				category_source: "user",
			});
		});

		it("an accepted link of an excluded part includes the whole split", async () => {
			await post(`/transactions/${BIG_REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "20"],
				["part_amount", "40"],
				["back", "/transactions"],
			]);
			await db
				.prepare(
					"UPDATE transactions SET excluded = 1, excluded_source = 'jev' WHERE id = ?1 OR parent_id = ?1",
				)
				.bind(BIG_REFUND)
				.run();

			const { results: parts } = await db
				.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
				.bind(BIG_REFUND)
				.all<{ id: number }>();

			expect(
				await saveEdit(
					db,
					itemAt(parts, 0).id,
					{ ...EDIT, excluded: true, refundOfId: PURCHASE },
					"test",
				),
			).toEqual({ saved: true });

			const { results } = await db
				.prepare(
					"SELECT excluded, excluded_source FROM transactions WHERE id = ?1 OR parent_id = ?1 ORDER BY id",
				)
				.bind(BIG_REFUND)
				.all();

			expect(results).toEqual([
				{ excluded: 0, excluded_source: "user" },
				{ excluded: 0, excluded_source: "user" },
				{ excluded: 0, excluded_source: "user" },
			]);
		});
	});

	describe("moving a split refund checks only the parts that move", () => {
		// A $20 refund split in two $10 parts, linked (through its parent) to the $50 purchase.
		async function splitLinkedRefund() {
			await link(REFUND, PURCHASE);
			await post(`/transactions/${REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "10"],
				["part_amount", "10"],
				["back", "/transactions"],
			]);

			const { results } = await db
				.prepare("SELECT id FROM transactions WHERE parent_id = ? ORDER BY id")
				.bind(REFUND)
				.all<{ id: number }>();

			return results.map((r) => r.id);
		}

		// A purchase of $15, nothing refunded yet, so $15 is left.
		async function purchaseWith15Left() {
			await db
				.prepare(
					"UPDATE transactions SET amount_cents = 1500, category_id = ? WHERE id = ?",
				)
				.bind(KIDS, OTHER_PURCHASE)
				.run();

			return OTHER_PURCHASE;
		}

		it("moves the parts that still follow it, when a part linked elsewhere would not fit", async () => {
			const [first, second] = await splitLinkedRefund();
			// A person linked the first part to another purchase of its own.
			await db
				.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
				.bind(AFTER_REFUND, first)
				.run();
			const target = await purchaseWith15Left();
			// The whole $20 refund wouldn't fit $15, but only the $10 part that follows it moves.
			expect(
				await saveEdit(
					db,
					REFUND,
					{ ...EDIT, creditReviewed: true, refundOfId: target },
					"test",
				),
			).toEqual({ saved: true });
			expect(await refundOf(REFUND)).toBe(target);
			expect(await refundOf(present(second))).toBe(target);
			expect(await refundOf(present(first))).toBe(AFTER_REFUND);
		});

		it("still refuses it, moving nothing, when the parts that move don't fit", async () => {
			await splitLinkedRefund();
			const target = await purchaseWith15Left();
			// Both $10 parts follow the parent: $20 against $15.
			expect(
				await saveEdit(
					db,
					REFUND,
					{ ...EDIT, creditReviewed: true, refundOfId: target },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 1500 });
			expect(await refundOf(REFUND)).toBe(PURCHASE);

			const { results } = await db
				.prepare("SELECT refund_of_id FROM transactions WHERE parent_id = ?")
				.bind(REFUND)
				.all();

			expect(results).toEqual([
				{ refund_of_id: PURCHASE },
				{ refund_of_id: PURCHASE },
			]);
		});

		it("counts a part already linked to the target against it", async () => {
			const [first] = await splitLinkedRefund();
			const target = await purchaseWith15Left();
			// The first part is already linked to the $15 purchase; the other $10 would make $20.
			await db
				.prepare("UPDATE transactions SET refund_of_id = ? WHERE id = ?")
				.bind(target, first)
				.run();
			expect(
				await saveEdit(
					db,
					REFUND,
					{ ...EDIT, creditReviewed: true, refundOfId: target },
					"test",
				),
				// The split's own first part isn't left against it: all of the $15 is left for this refund.
			).toEqual({ saved: false, refundLeftCents: 1500 });
			expect(await refundOf(REFUND)).toBe(PURCHASE);
		});
	});

	describe("a linked credit marked as income doesn't use up the purchase", () => {
		it("isn't counted when another refund is linked", async () => {
			await link(THIRTY_A, PURCHASE);
			await db
				.prepare("UPDATE transactions SET flag_income = 1 WHERE id = ?")
				.bind(THIRTY_A)
				.run();
			// $50 is still left, as the income credit doesn't follow the purchase.
			expect((await link(THIRTY_B, PURCHASE)).res.status).toBe(200);
			const { res: refused, html } = await link(BIG_REFUND, PURCHASE);
			expect(refused.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$20.00"));
		});

		it("is offered again in the picker", async () => {
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			await db
				.prepare("UPDATE transactions SET flag_income = 1 WHERE id = ?")
				.bind(THIRTY_A)
				.run();

			const offered = (
				await refundPurchases(db, await detail(SECOND_REFUND))
			).map((p) => p.id);

			expect(offered).toContain(PURCHASE);
		});
	});

	describe("turning off Count as income on a linked credit is checked like a link", () => {
		// $40 of refunds on the $50 purchase, and a $30 credit linked to it that's marked as income.
		async function incomeCreditOnFullishPurchase() {
			await db
				.prepare("UPDATE transactions SET amount_cents = -2000 WHERE id = ?")
				.bind(THIRTY_A)
				.run();
			await link(REFUND, PURCHASE);
			await link(THIRTY_A, PURCHASE);
			await db
				.prepare(
					"UPDATE transactions SET refund_of_id = ?, flag_income = 1, income_source = 'user', credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ?",
				)
				.bind(PURCHASE, THIRTY_B)
				.run();
		}

		const flags = (id: number) =>
			db
				.prepare(
					"SELECT flag_income, income_source, note, refund_of_id FROM transactions WHERE id = ?",
				)
				.bind(id)
				.first();

		it("refuses a $30 credit that would join $40 of refunds on a $50 purchase, saving nothing", async () => {
			await incomeCreditOnFullishPurchase();

			// The panel, with Count as income unticked and a note typed.
			const { res, html } = await save(THIRTY_B, [
				["refund_of", String(PURCHASE)],
				["note", "should not save"],
				["creditReviewedVisible", "1"],
				["creditReviewed", "1"],
			]);

			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe(tooBig("$10.00"));
			expect(await flags(THIRTY_B)).toEqual({
				flag_income: 1,
				income_source: "user",
				note: null,
				refund_of_id: PURCHASE,
			});
		});

		it("saveEdit refuses it too, returning what's left", async () => {
			await incomeCreditOnFullishPurchase();
			expect(
				await saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, note: "should not save", creditReviewed: true },
					"test",
				),
			).toEqual({ saved: false, refundLeftCents: 1000 });
			expect(await flags(THIRTY_B)).toMatchObject({
				flag_income: 1,
				note: null,
			});
		});

		it("saves it when it fits, up to the purchase's amount exactly", async () => {
			await incomeCreditOnFullishPurchase();
			// $20 of refunds beside the $30 credit: $50 of $50.
			await link(THIRTY_A, "");
			expect(
				await saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, note: "counts now", creditReviewed: true },
					"test",
				),
			).toEqual({ saved: true });
			expect(await flags(THIRTY_B)).toMatchObject({
				flag_income: 0,
				note: "counts now",
				refund_of_id: PURCHASE,
			});
		});

		it("doesn't check a credit that stays income, or one that is being unlinked", async () => {
			await incomeCreditOnFullishPurchase();
			expect(
				await saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, income: true, note: "still income", creditReviewed: true },
					"test",
				),
			).toEqual({ saved: true });
			expect(
				await saveEdit(
					db,
					THIRTY_B,
					{ ...EDIT, creditReviewed: true, refundOfId: null },
					"test",
				),
			).toEqual({ saved: true });
			expect(await flags(THIRTY_B)).toMatchObject({
				flag_income: 0,
				refund_of_id: null,
			});
		});

		it("doesn't hold back a split refund's parent, whose parts are what count", async () => {
			// $30 and a $20 refund split in two $10 parts fill the $50 purchase.
			await link(THIRTY_A, PURCHASE);
			await link(REFUND, PURCHASE);
			await post(`/transactions/${REFUND}/split`, [
				["part_category", String(KIDS)],
				["part_category", String(GAS)],
				["part_amount", "10"],
				["part_amount", "10"],
				["back", "/transactions"],
			]);
			await db
				.prepare("UPDATE transactions SET flag_income = 1 WHERE id = ?")
				.bind(REFUND)
				.run();
			expect(
				await saveEdit(
					db,
					REFUND,
					{ ...EDIT, note: "parent", creditReviewed: true },
					"test",
				),
			).toEqual({ saved: true });
			expect(await flags(REFUND)).toMatchObject({
				flag_income: 0,
				note: "parent",
			});
		});
	});

	describe("a stale refund error stays visible", () => {
		it("shows the error under 'This refunds…' even when no purchase is offered any more", async () => {
			// One purchase from a merchant, fully refunded by one refund; a second refund finds nothing.
			await db.batch([
				db.prepare(`INSERT INTO transactions
					(id, account_id, date, amount_cents, raw_name, category_id, category_source, is_split, parent_id) VALUES
					(9101, 3, '2026-09-01', 1000, 'LONE SHOP', ${KIDS}, 'jev', 0, NULL),
					(9102, 3, '2026-09-10', -1000, 'LONE SHOP', ${GROCERIES}, 'user', 0, NULL),
					(9103, 3, '2026-09-11', -500, 'LONE SHOP', ${GROCERIES}, 'user', 0, NULL)`),
			]);
			await post("/transactions/9102", [
				["back", "/transactions"],
				["merchant", "Lone Shop"],
				["refund_of", "9101"],
			]);
			expect(await refundOf(9102)).toBe(9101);
			// Nothing is offered for the second refund: the panel has no "This refunds…" section.
			const empty = await get("/transactions/9103");
			expect(empty.html).not.toContain("This refunds…");

			// A save that still names the purchase (a panel opened before it was fully refunded).
			const { res, html } = await post("/transactions/9103", [
				["back", "/transactions"],
				["merchant", "Lone Shop"],
				["refund_of", "9101"],
			]);

			expect(res.status).toBe(422);
			expect(refundAlert(html)).toBe("Pick a purchase from the list.");
			expect(html).toMatch(
				/<details[^>]*\bopen\b[^>]*>\s*<summary[^>]*>[\s\S]*?This refunds…/,
			);
			expect(html).toMatch(
				/<fieldset[^>]*aria-describedby="refund-error"[^>]*>/,
			);
			expect(await refundOf(9103)).toBeNull();
		});
	});
});

describe("the category lock redraws when Count as income or Reviewed changes", () => {
	/**
	 * The fields a browser posts from HTML: a disabled fieldset posts none of its inputs, so a locked choice's
	 * radios and its name field are left out, and the hidden fields after the fieldset are kept.
	 */
	const browserFields = (html: string) =>
		inputsOf(
			html.replace(
				/<fieldset\b[^>]*\sdisabled\b[^>]*>[\s\S]*?<\/fieldset>/g,
				"",
			),
		);

	/** The open panel's fields as a browser posts them, whether its category is locked or not. */
	const panel = async (id: number) =>
		browserFields(panelForm((await get(`/transactions/${id}`)).html, id));

	const redraw = (id: number, fields: [string, string][]) =>
		post(`/transactions/${id}/category/lock`, fields);

	/** The panel's fields once a redraw's reply is in: the reply's posted fields replace the panel's category choice. */
	const withReply = (fields: [string, string][], reply: string) => [
		...fields.filter(
			([name]) => name !== "category" && name !== "new_category_name",
		),
		...browserFields(reply),
	];

	/**
	 * One redraw as the browser runs it: the form's fields with `changes` made are posted to the lock route, and
	 * the form then holds the reply's fields (`form`), as the swap leaves them.
	 */
	const step = async (
		id: number,
		form: [string, string][],
		changes: Record<string, string | undefined>,
	) => {
		const fields = edited(form, changes);
		const reply = await redraw(id, fields);

		return { ...reply, form: withReply(fields, reply.html) };
	};

	const newCategoryName = (html: string) =>
		/<input\b[^>]*\sid="new-category-name"[^>]*>/.exec(html)?.[0] ?? "";

	/** The Category fieldset's opening tag in a redraw, which is the reply's only fieldset. */
	const fieldsetTag = (html: string) =>
		html.slice(
			html.indexOf("<fieldset"),
			html.indexOf(">", html.indexOf("<fieldset")) + 1,
		);

	it("unlocks the category when Count as income is ticked on a linked credit, and says so", async () => {
		await link(REFUND, PURCHASE);

		const { res, html, trigger } = await redraw(
			REFUND,
			edited(await panel(REFUND), { income: "1" }),
		);

		expect(res.status).toBe(200);
		expect(fieldsetTag(html)).not.toContain("disabled");
		expect(html).toMatch(/name="category" value="1"[^>]*checked/);
		expect(html).not.toContain("with the Aug 20 purchase.");
		expect(trigger?.announce).toBe("Pick a category.");
		// Only the category part is drawn again, so the toggles and the rest of the sheet stay as they are.
		expect(html).toContain('id="edit-category"');
		expect(html).not.toContain('name="income"');
		expect(html).not.toContain("edit-title");
	});

	it("unlocks the category when Reviewed is unticked on a linked credit", async () => {
		await link(REFUND, PURCHASE);

		const { html, trigger } = await redraw(
			REFUND,
			edited(await panel(REFUND), {
				creditReviewed: undefined,
			}),
		);

		expect(fieldsetTag(html)).not.toContain("disabled");
		expect(html).toMatch(/name="category" value="1"[^>]*checked/);
		expect(trigger?.announce).toBe("Pick a category.");
	});

	it("locks the category again when Count as income is unticked, with the purchase's category and its Counts in line", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET flag_income = 1, income_source = 'user' WHERE id = ?",
			)
			.bind(REFUND)
			.run();

		const { html, trigger } = await redraw(
			REFUND,
			edited(await panel(REFUND), {
				income: undefined,
				category: String(GAS),
			}),
		);

		expect(fieldsetTag(html)).toContain("disabled");
		expect(html).toMatch(/name="category" value="4"[^>]*checked/);
		expect(html).not.toMatch(/name="category" value="3"[^>]*checked/);
		expect(html).toContain("Counts in Kids with the Aug 20 purchase.");
		expect(trigger?.announce).toBe("Counts in Kids with the Aug 20 purchase.");
	});

	it("saves the category picked after the redraw unlocks it", async () => {
		await link(REFUND, PURCHASE);

		const { html } = await redraw(
			REFUND,
			edited(await panel(REFUND), {
				creditReviewed: undefined,
			}),
		);

		expect(fieldsetTag(html)).not.toContain("disabled");

		const saved = await post(`/transactions/${REFUND}`, [
			["back", "/transactions"],
			["merchant", "Refund Shop"],
			...edited(await panel(REFUND), {
				creditReviewed: undefined,
				category: String(GAS),
			}),
		]);

		expect(saved.res.status).toBe(200);
		expect(await ownCategory(REFUND)).toBe(GAS);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("keeps a picked category when the lock comes and goes", async () => {
		await link(REFUND, PURCHASE);
		const opened = await step(REFUND, await panel(REFUND), { income: "1" });
		expect(fieldsetTag(opened.html)).not.toContain("disabled");

		// Gas is picked and Count as income is unticked: the choice locks on the purchase's Kids.
		const locked = await step(REFUND, opened.form, {
			category: String(GAS),
			income: undefined,
		});

		expect(fieldsetTag(locked.html)).toContain("disabled");
		expect(locked.html).toMatch(/name="category" value="4"[^>]*checked/);
		expect(locked.html).toContain("Counts in Kids with the Aug 20 purchase.");
		// The pick is carried after the disabled fieldset, where a browser still posts it.
		expect(locked.html.slice(locked.html.indexOf("</fieldset>"))).toContain(
			'<input type="hidden" name="category" value="3"',
		);
		const unlocked = await step(REFUND, locked.form, { income: "1" });
		expect(fieldsetTag(unlocked.html)).not.toContain("disabled");
		expect(unlocked.html).toMatch(/name="category" value="3"[^>]*checked/);
	});

	it("keeps a typed new category name when the lock comes and goes", async () => {
		await link(REFUND, PURCHASE);
		const opened = await step(REFUND, await panel(REFUND), { income: "1" });

		const locked = await step(REFUND, opened.form, {
			category: "new",
			new_category_name: "Returns",
			income: undefined,
		});

		expect(fieldsetTag(locked.html)).toContain("disabled");
		const carried = locked.html.slice(locked.html.indexOf("</fieldset>"));
		expect(carried).toContain(
			'<input type="hidden" name="category" value="new"',
		);
		expect(carried).toContain(
			'<input type="hidden" name="new_category_name" value="Returns"',
		);
		const unlocked = await step(REFUND, locked.form, { income: "1" });
		expect(fieldsetTag(unlocked.html)).not.toContain("disabled");
		expect(unlocked.html).toMatch(/name="category" value="new"[^>]*checked/);
		expect(newCategoryName(unlocked.html)).toContain('value="Returns"');
	});

	it("a save while locked doesn't change the category", async () => {
		await link(REFUND, PURCHASE);
		const opened = await step(REFUND, await panel(REFUND), { income: "1" });

		const locked = await step(REFUND, opened.form, {
			category: String(GAS),
			income: undefined,
		});

		expect(locked.html).toContain(
			'<input type="hidden" name="category" value="3"',
		);
		const saved = await save(REFUND, locked.form);
		expect(saved.res.status).toBe(200);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);
	});

	it("a save while locked doesn't make a category from a typed name", async () => {
		await link(REFUND, PURCHASE);
		const opened = await step(REFUND, await panel(REFUND), { income: "1" });

		const locked = await step(REFUND, opened.form, {
			category: "new",
			new_category_name: "Returns",
			income: undefined,
		});

		expect(locked.html).toContain(
			'<input type="hidden" name="new_category_name" value="Returns"',
		);
		const saved = await save(REFUND, locked.form);
		expect(saved.res.status).toBe(200);
		expect(await ownCategory(REFUND)).toBe(GROCERIES);
		expect(await refundOf(REFUND)).toBe(PURCHASE);

		const made = await db
			.prepare("SELECT COUNT(*) AS n FROM categories WHERE name = ?")
			.bind("Returns")
			.first<{ n: number }>();

		expect(made?.n).toBe(0);
	});

	it("a linked credit that looks mixed draws its split line only while its category is open", async () => {
		await link(REFUND, PURCHASE);
		await db
			.prepare(
				"UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = 0.6, jev_category_id = ?, jev_mixed = 0.9, jev_also_category_id = ? WHERE id = ?",
			)
			.bind(GROCERIES, HOUSEHOLD, REFUND)
			.run();
		expect((await get(`/transactions/${REFUND}`)).html).not.toContain(
			"This trip looks like",
		);
		const opened = await step(REFUND, await panel(REFUND), { income: "1" });
		expect(fieldsetTag(opened.html)).not.toContain("disabled");
		expect(opened.html).toContain(
			"This trip looks like Groceries and Household.",
		);
		expect(opened.html).toContain(`/transactions/${REFUND}/split?back=`);
		const locked = await step(REFUND, opened.form, { income: undefined });
		expect(fieldsetTag(locked.html)).toContain("disabled");
		expect(locked.html).not.toContain("This trip looks like");
	});

	it("draws the toggles that redraw the category, and only for a linked credit", async () => {
		await link(REFUND, PURCHASE);
		const linked = (await get(`/transactions/${REFUND}`)).html;
		const route = `hx-post="/transactions/${REFUND}/category/lock"`;
		expect(linked.split(route).length - 1).toBe(2);
		const unlinked = (await get(`/transactions/${OTHER_MERCHANT}`)).html;
		expect(unlinked).not.toContain("/category/lock");
	});

	it("morphs the redrawn choice, so a folded row keeps the open state the person set (#661)", async () => {
		await link(REFUND, PURCHASE);
		const linked = (await get(`/transactions/${REFUND}`)).html;
		const route = `hx-post="/transactions/${REFUND}/category/lock"`;

		// Each toggle's attributes run from its route to hx-include; the swap sits between them.
		const toggles = linked
			.split(route)
			.slice(1)
			.map((rest) => rest.slice(0, rest.indexOf("hx-include")));

		expect(toggles).toHaveLength(2);

		for (const toggle of toggles)
			expect(toggle).toContain('hx-swap="morph:innerHTML"');
	});

	it("is not found for a transaction that does not exist", async () => {
		const { res } = await redraw(999999, []);
		expect(res.status).toBe(404);
	});
});
