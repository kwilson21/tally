import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { cleanLine } from "../../src/ai/lookup-store";
import { summarizeMonth } from "../../src/budget";
import { daysBefore } from "../../src/dates";
import { merchantKeySql } from "../../src/db/merchant-key";
import { loadMonth } from "../../src/db/month";
import { suggestionQueue } from "../../src/db/suggestions-queue";
import { getTransaction } from "../../src/db/transactions";
import { resetDemo } from "../../src/demo/reset";
import {
	buildSeed,
	monthOffset,
	RENT_PAYEE,
	SEED_LINE_GUESSES,
	seedMerchantKey,
} from "../../src/demo/seed";
import { lookupTextOf, privateTextReason } from "../../src/lookup/lookup-text";
import { chartStart, netWorthSeries, netWorthView } from "../../src/net-worth";
import { merchantNames } from "../helpers/merchants";

describe("buildSeed", () => {
	// The demo's spending is paced through the month (#322), so a month's designed totals are whole only on its last day.
	// Childcare is Daycare's $240 on each Friday of the month (paid, so spent and not set aside).
	it.each([
		["2026-09-30", 96000],
		["2026-02-28", 96000],
		["2027-01-31", 120000],
	])("designed totals hold on the last day, %s", (today, childcareCents) => {
		const seed = buildSeed(today);
		const month = today.slice(0, 7);

		// A linked refund counts in its purchase's month (spec §6). The late Rent part is dated this month's 1st but
		// reset links it to last month's bill, so it counts in last month (spec §6), not this one.
		const lateRent = (t: (typeof seed.transactions)[number]) =>
			t.rawName === RENT_PAYEE &&
			t.amountCents === 50000 &&
			t.date === `${month}-01`;

		const countedDate = (t: (typeof seed.transactions)[number]) =>
			lateRent(t)
				? `${monthOffset(today, 1)}-01`
				: (seed.transactions.find((p) => p.id === t.refundOfId)?.date ??
					t.date);

		const counted = seed.transactions.filter(
			(t) => countedDate(t).startsWith(month) && !t.excluded && !t.isSplit,
		);

		const summary = summarizeMonth({
			month,
			categories: seed.categories,
			amounts: seed.budgetAmounts,
			transactions: counted.map((t) => ({
				categoryId: t.categoryId,
				amountCents: t.amountCents,
				income: t.flagIncome,
			})),
			unpaidDueBillsCents: 0,
		});

		const spent = Object.fromEntries(
			summary.categories.map((c) => [c.name, c.spentCents]),
		);

		expect(spent).toEqual({
			Groceries: 39458,
			"Eating Out": 34800,
			Gas: 18600,
			Kids: 21000,
			Household: 15041,
			Childcare: childcareCents,
			// Rent's $600 this month, against its own $1,200 budget (#205).
			Rent: 60000,
		});
		expect(summary.uncategorized).toEqual({ spentCents: 12152, count: 12 });
		expect(summary.incomeCents).toBe(490000);
		// Childcare's $1,200 budget adds to what is budgeted; its paid Fridays are spent. Rent's $1,200 budget adds
		// too, less its $600 spent. This month's Groceries budget is $950, $250 above the $700 it was (#631). The $245
		// is the designed rest with Eating Out at $286 and the uncategorized rows at $228.01; they are $348 and $121.52
		// now (#322), and Safe to spend moves by what they moved.
		expect(summary.safeToSpendCents).toBe(
			24500 +
				(28600 - 34800) +
				(22801 - 12152) +
				120000 +
				120000 -
				childcareCents -
				60000 +
				25000,
		);
	});

	it.each(["2026-09-22", "2026-09-01", "2026-03-31", "2027-01-31"])(
		"links the Target refund to a purchase last month on %s",
		(today) => {
			const seed = buildSeed(today);
			const refund = seed.transactions.find((t) => t.refundOfId);

			const purchase = seed.transactions.find(
				(t) => t.id === refund?.refundOfId,
			);

			expect(refund).toMatchObject({
				rawName: "TARGET T-1432",
				amountCents: -2499,
			});
			expect(purchase).toMatchObject({
				rawName: "TARGET T-1432",
				amountCents: 8499,
				categoryId: 4,
			});
			expect(purchase?.date.slice(0, 7)).toBe(monthOffset(today, 1));
			expect(refund?.date).toBe(daysBefore(today, 5));
			expect((purchase?.date ?? "") >= daysBefore(today, 31)).toBe(true);
		},
	);

	it("never dates a transaction after today", () => {
		const seed = buildSeed("2026-09-03");
		expect(seed.transactions.every((t) => t.date <= "2026-09-03")).toBe(true);
	});

	// The e2e steps and the screenshots use these rows by raw name and by id (#322). Every id stays put on every day,
	// because the rows after today are dropped only once ids are given.
	it.each(Array.from({ length: 7 }, (_, i) => `2026-10-0${i + 1}`))(
		"has Local Bakery and the other uncategorized rows from the 1st, and the same ids, on %s",
		(today) => {
			const seed = buildSeed(today);

			const uncategorized = [
				"SQ *LOCAL BAKERY 4432",
				"PAYPAL *XYZSHOP",
				"SQ *FARMERS MKT",
				"VENMO *J RIVERA",
				"TST* CORNER DELI",
				"AMZN MKTP US*2K4",
				"SP * CRAFTSUPPLY",
				"POS 4417 CITY PARKING",
				"CHECKCARD 0921 CVS",
				"APPLE.COM/BILL",
				"GOOGLE *YOUTUBE",
				"DD *DOORDASH TACO",
			];

			for (const rawName of uncategorized)
				expect(
					seed.transactions.some(
						(t) =>
							t.rawName === rawName &&
							t.categoryId === null &&
							t.date.startsWith("2026-10"),
					),
					rawName,
				).toBe(true);
			expect(seed.transactions.filter((t) => t.id === 94)[0]?.rawName).toBe(
				"TRADER JOE'S #552",
			);
			expect(seed.transactions.filter((t) => t.id === 110)[0]?.rawName).toBe(
				"SQ *LOCAL BAKERY 4432",
			);
			expect(seed.transactions.filter((t) => t.id === 116)[0]?.rawName).toBe(
				"SP * CRAFTSUPPLY",
			);
			expect(seed.transactions.filter((t) => t.id === 118)[0]?.rawName).toBe(
				"CHECKCARD 0921 CVS",
			);
		},
	);

	it("keeps earlier months' category totals as the history says, whatever the day", () => {
		for (const today of ["2026-10-01", "2026-10-15", "2026-10-31"]) {
			const seed = buildSeed(today);

			// A linked refund counts in its purchase's month, as Trends counts it (spec §6).
			const countedDate = (t: (typeof seed.transactions)[number]) =>
				seed.transactions.find((p) => p.id === t.refundOfId)?.date ?? t.date;

			const totals = (categoryId: number) =>
				[5, 4, 3, 2, 1].map((monthsAgo) =>
					seed.transactions
						.filter(
							(t) =>
								countedDate(t).startsWith(monthOffset(today, monthsAgo)) &&
								t.categoryId === categoryId,
						)
						.reduce((sum, t) => sum + t.amountCents, 0),
				);

			// The history table in src/demo/seed.ts, oldest month first, plus what else those months hold: Kids' last
			// month has P19's Target purchase ($84.99) less its refund ($24.99), and Household's last two months have
			// the repeat services ($61.48, YouTube, Procreate and the gym), with Apple's $2.99 in the last.
			expect(totals(1), today).toEqual([64000, 65500, 61000, 69000, 67200]);
			expect(totals(3), today).toEqual([17000, 18200, 16500, 19000, 17600]);
			expect(totals(2), today).toEqual([17000, 19500, 21500, 24000, 26200]);
			expect(totals(4), today).toEqual([24000, 31000, 20500, 28000, 32000]);
			expect(totals(5), today).toEqual([12000, 21000, 14000, 15648, 24447]);
		}
	});

	// The designed totals above include Netflix's $17.99 in Household, and Safe to spend is $17.99 lower.
	it.each(["2026-09-22", "2026-09-01", "2026-03-31", "2027-01-31"])(
		"has Netflix's one $17.99 charge, last, in this month, on %s",
		(today) => {
			const seed = buildSeed(today);

			const netflix = seed.transactions.filter(
				(t) => t.rawName === "NETFLIX.COM",
			);

			expect(netflix).toHaveLength(1);
			expect(netflix[0]).toMatchObject({ amountCents: 1799, categoryId: 5 });
			expect(netflix[0]?.date.slice(0, 7)).toBe(today.slice(0, 7));
			expect((netflix[0]?.date ?? "9") <= today).toBe(true);
			// Appended after everything else, so the ids the screenshots use don't move.
			expect(seed.transactions.at(-1)?.rawName).toBe("NETFLIX.COM");
			expect(seed.merchants.find((m) => m.key === "NETFLIX.COM")).toMatchObject(
				{ displayName: "Netflix" },
			);
		},
	);

	it("gives the unpaid Electric and Internet bills' merchants no charges to offer", async () => {
		const seed = buildSeed("2026-09-22");

		for (const rawName of ["METRO ELECTRIC CO", "RIVERSIDE FIBER INTERNET"])
			expect(seed.transactions.some((t) => t.rawName === rawName)).toBe(false);
		await resetDemo(env.DB, "2026-09-22");

		const bills = (
			await env.DB.prepare(
				"SELECT name, merchant_raw_name AS merchant FROM bills WHERE name IN ('Electric','Internet','Netflix') ORDER BY id",
			).all<{ name: string; merchant: string }>()
		).results;

		expect(bills).toEqual([
			{ name: "Electric", merchant: "METRO ELECTRIC CO" },
			{ name: "Netflix", merchant: "NETFLIX.COM" },
			{ name: "Internet", merchant: "RIVERSIDE FIBER INTERNET" },
		]);
	});

	it("includes six months of history with Eating Out creeping up", () => {
		const seed = buildSeed("2026-09-22");

		const eatingOut = (month: string) =>
			seed.transactions
				.filter((t) => t.date.startsWith(month) && t.categoryId === 2)
				.reduce((sum, t) => sum + t.amountCents, 0);

		expect(
			["2026-04", "2026-05", "2026-06", "2026-07", "2026-08"].map(eatingOut),
		).toEqual([17000, 19500, 21500, 24000, 26200]);
	});

	it("has exactly one merchant row per merchant key, covering every transaction", () => {
		const seed = buildSeed("2026-09-22");
		const keys = seed.merchants.map((m) => m.key);
		expect(new Set(keys).size).toBe(keys.length);

		for (const t of seed.transactions)
			expect(keys).toContain(t.merchantName ?? t.rawName);
	});

	it("gives a few transactions Plaid's merchant name, two raw names sharing one", () => {
		const seed = buildSeed("2026-09-22");
		const named = seed.transactions.filter((t) => t.merchantName);
		expect(named.length).toBeGreaterThan(5);
		expect(
			new Set(
				named.filter((t) => t.merchantName === "Amazon").map((t) => t.rawName),
			),
		).toEqual(new Set(["AMAZON.COM*RT4K2", "AMZN MKTP US*2K4"]));
		// Most of the demo, and every cash transaction, has none.
		expect(
			seed.transactions.filter((t) => !t.merchantName).length,
		).toBeGreaterThan(named.length);
		expect(
			seed.transactions.find((t) => t.accountId === 4)?.merchantName ?? null,
		).toBeNull();
	});

	it("changes the Eating Out budget two months ago", () => {
		const seed = buildSeed("2026-09-22");
		expect(seed.budgetAmounts.filter((a) => a.categoryId === 2)).toEqual([
			{ categoryId: 2, effectiveMonth: "2026-04", amountCents: 20000 },
			{ categoryId: 2, effectiveMonth: "2026-07", amountCents: 25000 },
		]);
	});
});

describe("buildSeed's balance history (spec §9, feature 7)", () => {
	const TODAYS = ["2026-10-05", "2026-09-01", "2026-03-31", "2027-01-31"];

	/** The seed's Plaid accounts: the Cash account has no balance history. */
	const bankAccounts = (today: string) =>
		buildSeed(today).accounts.filter((a) => a.bankId !== null);

	it.each(TODAYS)(
		"has every bank account's balance on every day from the chart's first day to today, on %s",
		(today) => {
			const { balanceHistory } = buildSeed(today);
			const dates = [...new Set(balanceHistory.map((r) => r.date))];
			expect(dates[0]).toBe(chartStart(today));
			expect(dates.at(-1)).toBe(today);

			// No day is missing, and no day is after today.
			for (const [i, date] of dates.entries())
				if (i > 0) expect(daysBefore(date, 1)).toBe(dates[i - 1]);
			const accountIds = bankAccounts(today).map((a) => a.id);
			expect(accountIds).toEqual([1, 2, 3]);
			expect(balanceHistory).toHaveLength(dates.length * accountIds.length);
			expect(
				balanceHistory.every((r) => accountIds.includes(r.accountId)),
			).toBe(true);
			expect(
				balanceHistory.every(
					(r) => Number.isInteger(r.balanceCents) && r.balanceCents > 0,
				),
			).toBe(true);
		},
	);

	it.each(TODAYS)(
		"ends on each account's balance today, so the line meets the headline, on %s",
		(today) => {
			const { balanceHistory } = buildSeed(today);

			for (const account of bankAccounts(today)) {
				expect(
					balanceHistory.find(
						(r) => r.accountId === account.id && r.date === today,
					)?.balanceCents,
				).toBe(account.balanceCents);
			}
		},
	);

	it.each(TODAYS)(
		"moves each seeded transfer's money from Checking to Savings, so a transfer never changes net worth, on %s",
		(today) => {
			const seed = buildSeed(today);
			const transfers = seed.transactions.filter((t) => t.flagTransfer);
			expect(transfers.length).toBeGreaterThan(3);

			const balance = (accountId: number, date: string) =>
				seed.balanceHistory.find(
					(r) => r.accountId === accountId && r.date === date,
				)?.balanceCents ?? Number.NaN;

			for (const t of transfers) {
				const before = daysBefore(t.date, 1);
				// Savings gains exactly the transfer.
				expect(balance(2, t.date) - balance(2, before)).toBe(t.amountCents);
				// Checking loses it, give or take its ordinary day-to-day drift (under $60): had it not,
				// net worth would jump by the whole transfer.
				const checking = balance(1, t.date) - balance(1, before);
				expect(Math.abs(checking + t.amountCents)).toBeLessThan(6000);
			}
		},
	);

	it("is the same every time it is built", () => {
		expect(buildSeed("2026-10-05").balanceHistory).toEqual(
			buildSeed("2026-10-05").balanceHistory,
		);
	});

	it.each(TODAYS)(
		"makes a net-worth line that rose, ending on today's net worth, on %s",
		(today) => {
			const seed = buildSeed(today);

			const liability = new Map(
				seed.accounts.map((a) => [a.id, a.isLiability]),
			);

			const points = netWorthSeries(
				seed.balanceHistory.map((r) => ({
					...r,
					isLiability: liability.get(r.accountId) ?? false,
				})),
				chartStart(today),
				bankAccounts(today).map((a) => a.id),
			);

			// $4,210.55 + $12,400.00 − $842.17
			expect(points.at(-1)).toEqual({ date: today, cents: 1576838 });
			const view = netWorthView(points, today);
			expect(view.kind).toBe("line");
			expect(view).toMatchObject({ sentence: expect.stringMatching(/^Up \$/) });
		},
	);
});

describe("resetDemo", () => {
	it("clears category archive dates on reset", async () => {
		await resetDemo(env.DB, "2026-10-05");
		await env.DB.prepare(
			"UPDATE categories SET archived = 1, archived_on = '2026-10-04' WHERE id = 1",
		).run();
		await resetDemo(env.DB, "2026-10-05");

		const row = await env.DB.prepare(
			"SELECT archived, archived_on FROM categories WHERE id = 1",
		).first<{ archived: number; archived_on: string | null }>();

		expect(row).toEqual({ archived: 0, archived_on: null });
	});

	it("removes custom household people and restores the seeded Everyone row", async () => {
		await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Kids')",
		).run();
		await resetDemo(env.DB, "2026-10-05");

		const { results } = await env.DB.prepare(
			"SELECT name FROM household_people ORDER BY id",
		).all<{ name: string }>();

		expect(results).toEqual([{ name: "Everyone" }]);
	});

	it("stores the seed's balance history, and running it twice gives the same rows", async () => {
		const history = buildSeed("2026-10-05").balanceHistory;
		await resetDemo(env.DB, "2026-10-05", { categoryExample: true });
		await resetDemo(env.DB, "2026-10-05", { categoryExample: true });

		const { results } = await env.DB.prepare(
			"SELECT account_id AS accountId, date, balance_cents AS balanceCents FROM balance_history ORDER BY date, account_id",
		).all();

		expect(results).toEqual(history);
	});

	it("gives Local Bakery id 110, which the edit-sheet screenshot uses", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const row = await env.DB.prepare(
			"SELECT raw_name FROM transactions WHERE id = 110",
		).first<{ raw_name: string }>();

		expect(row?.raw_name).toBe("SQ *LOCAL BAKERY 4432");
	});

	it("gives the Craft Supply charge id 116, whose merchant has guessed names, which the names edit-sheet screenshot uses", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const row = await env.DB.prepare(
			"SELECT raw_name FROM transactions WHERE id = 116",
		).first<{ raw_name: string }>();

		expect(row?.raw_name).toBe("SP * CRAFTSUPPLY");
	});

	it("gives the CVS Pharmacy merchant row number 24, which the review's Skip screenshot uses", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const row = await env.DB.prepare(
			"SELECT raw_name FROM merchants WHERE rowid = 24",
		).first<{ raw_name: string }>();

		expect(row?.raw_name).toBe("CVS Pharmacy");
	});

	it("gives the CVS charge id 118, whose merchant has the bank's own name suggested, which the bank-name edit-sheet screenshot uses", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const row = await env.DB.prepare(
			"SELECT raw_name, merchant_name FROM transactions WHERE id = 118",
		).first<{ raw_name: string; merchant_name: string }>();

		expect(row).toEqual({
			raw_name: "CHECKCARD 0921 CVS",
			merchant_name: "CVS Pharmacy",
		});
	});

	it("gives a Jev-picked Trader Joe's id 94, which the Jev edit-sheet screenshot uses", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const row = await env.DB.prepare(
			"SELECT raw_name, category_source FROM transactions WHERE id = 94",
		).first<{ raw_name: string; category_source: string }>();

		expect(row).toEqual({
			raw_name: "TRADER JOE'S #552",
			category_source: "jev",
		});
	});

	it("reset adds the repeatable Pet Care suggestion from old posted none-fit charges without shifting this month's numbers", async () => {
		await resetDemo(env.DB, "2026-10-05");
		const before = await loadMonth(env.DB, "2026-10");

		const totalsBefore = summarizeMonth({
			month: "2026-10",
			...before,
			unpaidDueBillsCents: 0,
		});

		await resetDemo(env.DB, "2026-10-05", { categoryExample: true });

		const suggestion = await env.DB.prepare(
			"SELECT name, status FROM category_suggestions WHERE name = 'Pet Care'",
		).first<{ name: string; status: string }>();

		expect(suggestion).toEqual({ name: "Pet Care", status: "pending" });

		const rows = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM transactions WHERE category_suggestion_id = (SELECT id FROM category_suggestions WHERE name = 'Pet Care') AND amount_cents > 0 AND pending = 0 AND category_id IS NULL AND jev_none_fit = 1 AND category_confidence >= 0.8",
		).first<{ n: number }>();

		expect(rows?.n).toBeGreaterThanOrEqual(3);

		const dates = await env.DB.prepare(
			"SELECT MIN(date) AS earliest FROM transactions WHERE category_suggestion_id = (SELECT id FROM category_suggestions WHERE name = 'Pet Care')",
		).first<{ earliest: string }>();

		expect(dates?.earliest?.slice(0, 7)).toBe("2026-08");
		const data = await loadMonth(env.DB, "2026-10");

		const summary = summarizeMonth({
			month: "2026-10",
			...data,
			unpaidDueBillsCents: 0,
		});

		expect(summary.uncategorized).toEqual(totalsBefore.uncategorized);
		expect(summary.totalSpentCents).toBe(totalsBefore.totalSpentCents);
		await resetDemo(env.DB, "2026-10-05", { categoryExample: true });

		const repeated = await env.DB.prepare(
			"SELECT name, status FROM category_suggestions WHERE name = 'Pet Care'",
		).first<{ name: string; status: string }>();

		expect(repeated).toEqual(suggestion);
	});

	it("stores the seed's merchant names, and every bill's key is its linked payment's merchant key", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const named = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM transactions WHERE merchant_name IS NOT NULL",
		).first<{ n: number }>();

		expect(named?.n).toBeGreaterThan(5);

		const { results } = await env.DB.prepare(
			`SELECT b.merchant_raw_name AS billKey, ${merchantKeySql("t")} AS paymentKey
			FROM bill_payments bp
			JOIN bills b ON b.id = bp.bill_id
			JOIN transactions t ON t.id = bp.transaction_id
			WHERE bp.status = 'linked'`,
		).all<{ billKey: string; paymentKey: string }>();

		expect(results.length).toBeGreaterThan(0);

		for (const row of results) expect(row.billKey).toBe(row.paymentKey);

		// Every transaction's display name is found under its key, so names resolve for both Amazons.
		const unresolved = await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM transactions t
			WHERE NOT EXISTS (SELECT 1 FROM merchants m WHERE m.raw_name = ${merchantKeySql("t")})`,
		).first<{ n: number }>();

		expect(unresolved?.n).toBe(0);
	});

	it("seeds a few names Tally guessed, waiting for a person, on merchants nobody named (the demo never calls Workers AI)", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const { results } = await env.DB.prepare(
			"SELECT raw_name, display_name FROM merchants WHERE suggestion_status = 'pending' ORDER BY raw_name",
		).all<{
			raw_name: string;
			display_name: string | null;
		}>();

		const names = new Map<string, string[]>();

		for (const m of results)
			names.set(m.raw_name, await merchantNames(env.DB, m.raw_name));
		expect(results.map((m) => m.raw_name)).toEqual([
			// Plaid names the CVS charge, so its merchant is keyed by that name and its suggestion is the bank's (#194).
			"CVS Pharmacy",
			"POS 4417 CITY PARKING",
			"SP * CRAFTSUPPLY",
			"TST* CORNER DELI",
		]);

		// Up to three names, and none of them chosen.
		for (const m of results) {
			expect(m.display_name).toBeNull();
			expect(names.get(m.raw_name)?.length).toBeLessThanOrEqual(3);
		}

		expect(names.get("CVS Pharmacy")).toEqual(["CVS Pharmacy"]);
		expect(names.get("SP * CRAFTSUPPLY")).toEqual([
			"Craft Supply Co",
			"Craft Supply",
		]);
	});

	it("gives the seed's Jev-categorized rows a matching Jev pick", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const mismatched = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM transactions WHERE category_source = 'jev' AND jev_category_id IS NOT category_id",
		).first<{ n: number }>();

		const others = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM transactions WHERE COALESCE(category_source, '') != 'jev' AND jev_category_id IS NOT NULL",
		).first<{ n: number }>();

		expect(mismatched?.n).toBe(0);
		expect(others?.n).toBe(0);
	});

	it("seeds the Costco split parts as the person's own picks, with no Jev confidence", async () => {
		await resetDemo(env.DB, "2026-09-22");

		const { results } = await env.DB.prepare(
			"SELECT category_source AS source, category_confidence AS confidence FROM transactions WHERE parent_id IS NOT NULL ORDER BY id",
		).all<{ source: string | null; confidence: number | null }>();

		expect(results).toHaveLength(2);

		for (const part of results)
			expect(part).toEqual({ source: "user", confidence: null });
	});

	it("replaces all data with the seed, and running it twice gives the same result", async () => {
		await resetDemo(env.DB, "2026-09-30");
		await resetDemo(env.DB, "2026-09-30");

		const data = await loadMonth(env.DB, "2026-09");

		const summary = summarizeMonth({
			month: "2026-09",
			...data,
			unpaidDueBillsCents: 0,
		});

		// Childcare's $1,200 budget less the four Fridays paid in September ($960), and Rent's $1,200 budget less the
		// $600 paid this month, on the last day when the month's spending is all in (#322). The $245 rest is as above,
		// and this month's Groceries budget ($950) is $250 above the $700 it was (#631).
		expect(summary.safeToSpendCents).toBe(
			24500 +
				(28600 - 34800) +
				(22801 - 12152) +
				120000 +
				120000 -
				96000 -
				60000 +
				25000,
		);
		expect(summary.uncategorized.count).toBe(10);

		const { results } = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM merchants WHERE raw_name = 'SQ *LOCAL BAKERY 4432'",
		).all<{ n: number }>();

		expect(results[0]?.n).toBe(1);
	});
});

// #988: the demo's store lookups, written by the scheduled reset only (storeLookups), so the line shows after a reset.
describe("resetDemo's store lookups (#988)", () => {
	const monthOf = async (month: string) =>
		summarizeMonth({
			month,
			...(await loadMonth(env.DB, month)),
			unpaidDueBillsCents: 0,
		});

	it("gives La Coop id 900 and Maple Street Hardware id 901, each a held Maybe the review asks about with its line", async () => {
		await resetDemo(env.DB, "2026-10-05", {
			categoryExample: true,
			storeLookups: true,
		});

		const queue = await suggestionQueue(env.DB);
		const coop = queue.find((item) => item.id === "category-900");
		const hardware = queue.find((item) => item.id === "category-901");

		expect(coop).toMatchObject({
			kind: "category",
			category: "Eating Out",
			sure: 88,
			lookupLine: "Coffee shop in Arlington, VA",
		});
		expect(hardware).toMatchObject({
			kind: "category",
			category: "Household",
			sure: 64,
			lookupLine: SEED_LINE_GUESSES[1]?.line,
		});
		expect(queue[0]?.id).toBe("category-900");

		const tx = await getTransaction(env.DB, 901);

		expect(tx?.lineGuess).toBe(true);
		expect(tx?.lookupLine).toBe(SEED_LINE_GUESSES[1]?.line);
	});

	it("stores each text as the key's own lookup text, not private", async () => {
		await resetDemo(env.DB, "2026-10-05", {
			categoryExample: true,
			storeLookups: true,
		});

		for (const guess of SEED_LINE_GUESSES) {
			const key = seedMerchantKey(guess.rawName);

			const row = await env.DB.prepare(
				"SELECT lookup_text AS lookupText, private AS isPrivate FROM merchant_lookup_texts WHERE merchant_key = ?",
			)
				.bind(key)
				.first<{ lookupText: string; isPrivate: number }>();

			expect(row?.lookupText).toBe(lookupTextOf(key));
			expect(row?.lookupText).not.toBe("");
			expect(row?.isPrivate).toBe(0);
			expect(privateTextReason(key)).toBeNull();
		}
	});

	it("seeds only lines the lookup would keep, and the long one is 80 characters", () => {
		for (const guess of SEED_LINE_GUESSES) {
			expect(cleanLine(guess.line)).toBe(guess.line);
		}

		expect(SEED_LINE_GUESSES[1]?.line).toHaveLength(80);
	});

	it("holds three stored lookups, one with no guess (Blue Bottle)", async () => {
		await resetDemo(env.DB, "2026-10-05", {
			categoryExample: true,
			storeLookups: true,
		});

		const { results } = await env.DB.prepare(
			"SELECT lookup_text FROM merchant_lookups",
		).all<{ lookup_text: string }>();

		expect(results).toHaveLength(3);

		const blue = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM lookup_answers la JOIN merchant_lookups ml ON ml.lookup_text = la.lookup_text WHERE ml.lookup_text = ?",
		)
			.bind(lookupTextOf(seedMerchantKey("BLUE BOTTLE COFFEE")))
			.first<{ n: number }>();

		expect(blue?.n).toBe(0);
	});

	it("does not shift this month's numbers", async () => {
		await resetDemo(env.DB, "2026-10-05");
		const before = await monthOf("2026-10");

		await resetDemo(env.DB, "2026-10-05", {
			categoryExample: true,
			storeLookups: true,
		});
		const after = await monthOf("2026-10");

		expect(after.uncategorized).toEqual(before.uncategorized);
		expect(after.totalSpentCents).toBe(before.totalSpentCents);
	});

	it("runs twice to the same rows", async () => {
		const options = { categoryExample: true, storeLookups: true };
		await resetDemo(env.DB, "2026-10-05", options);

		const first = await env.DB.prepare(
			"SELECT lookup_text, status, line FROM merchant_lookups ORDER BY lookup_text",
		).all();

		await resetDemo(env.DB, "2026-10-05", options);

		const second = await env.DB.prepare(
			"SELECT lookup_text, status, line FROM merchant_lookups ORDER BY lookup_text",
		).all();

		expect(second.results).toEqual(first.results);
	});

	it("without the option no lookup table has a row, and ids 900 and 901 do not exist", async () => {
		await resetDemo(env.DB, "2026-10-05", { categoryExample: true });

		for (const table of [
			"merchant_lookups",
			"merchant_lookup_texts",
			"lookup_answers",
		]) {
			const row = await env.DB.prepare(
				`SELECT COUNT(*) AS n FROM ${table}`,
			).first<{ n: number }>();

			expect(row?.n).toBe(0);
		}

		const ids = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM transactions WHERE id IN (900, 901)",
		).first<{ n: number }>();

		expect(ids?.n).toBe(0);
	});
});
