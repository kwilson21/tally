import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TIME_ZONE, monthName, todayIn } from "../../src/dates";
import { merchantRules } from "../../src/db/merchant-rules";
import { resetDemo } from "../../src/demo/reset";
import { seedMerchant } from "../helpers/merchants";
import { isMethod } from "../helpers/present";

const BASE = "http://tally.test";

const get = async (path: string) => {
	const res = await exports.default.fetch(BASE + path);

	return { res, html: await res.text() };
};

async function post(path: string, fields: Record<string, string>, htmx = true) {
	const headers = new Headers({
		Origin: BASE,
		"content-type": "application/x-www-form-urlencoded",
	});

	if (htmx) headers.set("HX-Request", "true");

	const res = await exports.default.fetch(BASE + path, {
		method: "POST",
		redirect: "manual",
		headers,
		body: new URLSearchParams(fields).toString(),
	});

	return { res, html: await res.text() };
}

type HxTrigger = {
	toast?: { message: string };
	announce?: string;
};

const trigger = (res: Response): HxTrigger => {
	const header: HxTrigger = JSON.parse(res.headers.get("HX-Trigger") ?? "{}");

	return header;
};

/** The page's text, without markup. */
const textOf = (html: string) =>
	html.replace(/<[^>]+>/g, "").replaceAll("&#39;", "'");

const THIS_MONTH = () => monthName(todayIn(DEFAULT_TIME_ZONE).slice(0, 7));

/** The names in the Categories list, in order. */
const rowNames = (html: string) =>
	[
		...html.matchAll(
			/<summary[^>]*data-category="\d+"[^>]*>[\s\S]*?<span class="[^"]*font-medium[^"]*">([^<]+)<\/span>/g,
		),
	].map((m) => m[1]);

beforeEach(async () => {
	await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));
});

describe("GET /settings", () => {
	it("lists the categories with this month's budget, each opening in place to rename", async () => {
		const { res, html } = await get("/settings/categories");
		expect(res.status).toBe(200);
		expect(html).toMatch(/<h1[^>]*>Categories<\/h1>/);
		expect(html).toMatch(/<section id="categories"/);
		expect(rowNames(html)).toEqual([
			"Groceries",
			"Eating Out",
			"Gas",
			"Kids",
			"Household",
			"Childcare",
			"Rent",
		]);
		expect(textOf(html)).toContain("$950 a month");
		// Budgets are changed on Home (decision 38); each row links there.
		expect(html).not.toContain(`Budget from ${THIS_MONTH()} on`);
		expect(html).not.toContain('name="budget"');
		expect(html).toMatch(
			/<a href="\/budget\/1"[^>]*>Change its budget on Home<\/a>/,
		);
		expect(html).toContain("Add category");
		// Nothing is archived yet, so there's no Archived section.
		expect(html).not.toContain("Archived (");
		// Every row starts closed.
		expect(html).not.toMatch(/<details[^>]*data-row[^>]*\bopen/);
	});

	it("lists merchant rules under one Tally's rules heading in A to Z order", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE Z', 'Zed', 1), ('RULE A', 'Acme', 2)",
		).run();
		const { html } = await get("/settings/rules");
		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect((html.match(/<h1[^>]*>Tally&#39;s rules<\/h1>/g) ?? []).length).toBe(
			1,
		);
		expect(rules.indexOf("Acme")).toBeLessThan(rules.indexOf("Zed"));
		expect(rules).toContain("Always for these merchants");
	});

	it("uses the transaction display name for rule order and searches display and bank names", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = 1 WHERE raw_name = 'SQ *LOCAL BAKERY 4432'",
		).run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('BANK CAFE 1234', 'Café', 1), ('OLD SHOP', 'Zed Chosen', 1)",
		).run();

		const extra = Array.from(
			{ length: 21 },
			(_, i) => `('EXTRA RULE ${i}', 'Extra Rule ${i}', 1)`,
		).join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${extra}`,
		).run();
		const html = (await get("/settings/rules")).html;
		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect(rules.indexOf("Local Bakery")).toBeLessThan(
			rules.indexOf("Zed Chosen"),
		);

		for (const query of ["CAFÉ", "café", "cafe", "Cafe"]) {
			const searched = (
				await get(`/settings/rules?rules_search=${encodeURIComponent(query)}`)
			).html;

			expect(searched).toContain("Café");
			expect(searched).not.toContain("Zed Chosen");
		}

		const byBank = (await get("/settings/rules?rules_search=BAKERY")).html;
		expect(byBank).toContain("Local Bakery");
	});

	it("shows an empty state for an empty merchant rule list", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		const { html } = await get("/settings/rules");
		expect(html).toContain("No merchants have an Always rule yet.");
	});

	it("shows paused rules and a transaction count, with search only above 20 merchants", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"UPDATE categories SET archived = 1 WHERE id = 1",
		).run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE Costco', 'Costco', 1)",
		).run();

		const twenty = Array.from(
			{ length: 19 },
			(_, i) =>
				`('RULE ${String(i).padStart(2, "0")}', 'Merchant ${String(i).padStart(2, "0")}', 2)`,
		).join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${twenty}`,
		).run();
		const exactlyTwenty = await get("/settings/rules");
		expect(exactlyTwenty.html).not.toContain('name="rules_search"');
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE 20', 'Cobalt', 2)",
		).run();
		const twentyOne = await get("/settings/rules");
		expect(twentyOne.html).toContain('name="rules_search"');
		// The count's figure is its own tabular span; the words after it are normal (#676, decision 128).
		expect(twentyOne.html).toContain(
			'<span class="tabular-nums">21</span> merchants, A to Z',
		);

		const countLine = twentyOne.html.match(
			/<p id="merchant-rules-count"[^>]*>/,
		)?.[0];

		expect(countLine).toBeDefined();
		expect(countLine).not.toContain("tabular-nums");
		const narrowed = await get("/settings/rules?rules_search=co");
		expect(narrowed.html).toContain('value="co"');
		expect(narrowed.html).toContain(
			'<span class="tabular-nums">2</span> merchants matching “co”',
		);
		expect(narrowed.html).toContain("Paused while Groceries is archived");
		expect(narrowed.html).not.toContain("Merchant 01");
	});

	it("shows each merchant's real database transaction count", async () => {
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE COUNT TEST', 'Count Test', 1)",
		).run();
		await env.DB.prepare(
			"INSERT INTO transactions (account_id, date, amount_cents, raw_name, merchant_name) VALUES (1, '2026-09-01', -100, 'COUNT BANK TEXT', 'RULE COUNT TEST'), (1, '2026-09-02', -200, 'COUNT BANK TEXT', 'RULE COUNT TEST'), (1, '2026-09-03', -300, 'COUNT BANK TEXT', 'RULE COUNT TEST')",
		).run();

		const { html } = await get("/settings/rules");
		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect(rules).toMatch(/Count Test[\s\S]*Always Groceries · 3 transactions/);
	});

	it("counts only the searched merchant after filtering 300 rules and 1,200 transactions", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();

		const values = Array.from(
			{ length: 300 },
			(_, i) =>
				`('RULE LOAD ${String(i).padStart(3, "0")}', 'Load Merchant ${String(i).padStart(3, "0")}', 1)`,
		).join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${values}`,
		).run();

		for (let start = 0; start < 1200; start += 100) {
			const transactions = Array.from({ length: 100 }, (_, offset) => {
				const i = (start + offset) % 300;

				return `(1, '2026-09-01', -100, 'LOAD BANK TEXT ${start + offset}', 'RULE LOAD ${String(i).padStart(3, "0")}')`;
			}).join(",");

			await env.DB.prepare(
				`INSERT INTO transactions (account_id, date, amount_cents, raw_name, merchant_name) VALUES ${transactions}`,
			).run();
		}

		const prepared: { sql: string; values: unknown[] }[] = [];

		const db = new Proxy(env.DB, {
			get(target, property) {
				const member: unknown = Object(target)[property];

				if (property !== "prepare")
					return isMethod(member) ? member.bind(target) : member;

				return (sql: string) => {
					const values: unknown[] = [];
					const captured = { sql, values };

					prepared.push(captured);

					const statement = target.prepare(sql);

					return new Proxy(statement, {
						get(query, method) {
							if (method === "bind")
								return (...bound: unknown[]) => {
									captured.values = bound;

									return query.bind(...bound);
								};

							const forwarded: unknown = Object(query)[method];

							return isMethod(forwarded) ? forwarded.bind(query) : forwarded;
						},
					});
				};
			},
		});

		const result = await merchantRules(db, false, "Load Merchant 007");
		expect(result.rules).toHaveLength(1);
		expect(result.rules[0]?.transactions).toBe(4);
		expect(prepared).toHaveLength(3);
		const counts = prepared.find(({ sql }) => sql.includes("json_each"));
		expect(counts?.values[0]).toBe('["RULE LOAD 007"]');
		prepared.length = 0;
		const all = await merchantRules(db);
		expect(all.rules).toHaveLength(300);
		expect(
			all.rules.reduce((total, rule) => total + rule.transactions, 0),
		).toBe(1200);
		expect(prepared).toHaveLength(3);
		const allCounts = prepared.find(({ sql }) => sql.includes("json_each"));
		expect(JSON.parse(String(allCounts?.values[0]))).toHaveLength(300);

		const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${allCounts?.sql}`)
			.bind(...(allCounts?.values ?? []))
			.all<{ detail: string }>();

		expect(plan.results.map(({ detail }) => detail).join(" ")).toContain(
			"transactions_merchant_history",
		);
	});

	it("removing an Always rule leaves already sorted transactions unchanged", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		const merchant = "RULE REMOVE TEST";
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES (?, 'Remove Test', 1)",
		)
			.bind(merchant)
			.run();

		const transaction = await env.DB.prepare(
			"INSERT INTO transactions (account_id, date, amount_cents, raw_name, merchant_name, category_id, category_source) VALUES (1, '2026-09-14', -1200, ?, ?, 1, 'merchant_rule') RETURNING id",
		)
			.bind(merchant, merchant)
			.first<{ id: number }>();

		const { res } = await post("/settings/merchant-rules/remove", { merchant });
		expect(res.status).toBe(200);
		expect(trigger(res).announce).toBe(
			"Removed Remove Test. 0 merchants left.",
		);
		expect(
			await env.DB.prepare(
				"SELECT default_category_id FROM merchants WHERE raw_name = ?",
			)
				.bind(merchant)
				.first(),
		).toEqual({ default_category_id: null });
		expect(
			await env.DB.prepare(
				"SELECT category_id, category_source FROM transactions WHERE id = ?",
			)
				.bind(transaction?.id)
				.first(),
		).toEqual({ category_id: 1, category_source: "merchant_rule" });
	});

	it("moves focus to the next Remove button after a rule is removed", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE FOCUS A', 'Focus A', 1), ('RULE FOCUS B', 'Focus B', 1), ('RULE FOCUS C', 'Focus C', 1)",
		).run();

		const { html } = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FOCUS B",
		});

		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect(rules).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Focus C/,
		);

		const last = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FOCUS C",
		});

		const remaining = last.html.slice(last.html.indexOf('id="merchant-rules"'));
		expect(remaining).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Focus A/,
		);

		const empty = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FOCUS A",
		});

		expect(empty.html).toMatch(
			/<h2 id="merchant-rules-always" tabindex="-1" autofocus/,
		);
	});

	it("uses the displayed suggested-name order for removal focus", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('ai_names', 'on') ON CONFLICT(key) DO UPDATE SET value = 'on'",
		).run();
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW A",
			status: "pending",
			names: ["Zebra"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW B",
			status: "pending",
			names: ["Apple"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW C",
			status: "pending",
			names: ["Mango"],
			defaultCategoryId: 1,
		});

		const { html } = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FOCUS RAW B",
		});

		expect(html).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Mango/,
		);
	});

	it("uses bank-name order for removal focus when store-name suggestions are off", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('ai_names', 'off') ON CONFLICT(key) DO UPDATE SET value = 'off'",
		).run();
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW A",
			status: "pending",
			names: ["Zebra"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW B",
			status: "pending",
			names: ["Apple"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FOCUS RAW C",
			status: "pending",
			names: ["Mango"],
			defaultCategoryId: 1,
		});

		const { html } = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FOCUS RAW A",
		});

		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect(rules).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Rule focus raw b/,
		);
	});

	it("uses suggested-name order for removal focus in filtered results", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();
		await env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('ai_names', 'on') ON CONFLICT(key) DO UPDATE SET value = 'on'",
		).run();
		await seedMerchant(env.DB, {
			key: "RULE FILTER RAW A",
			status: "pending",
			names: ["Zebra Match"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FILTER RAW B",
			status: "pending",
			names: ["Apple Match"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FILTER RAW C",
			status: "pending",
			names: ["Mango Match"],
			defaultCategoryId: 1,
		});
		await seedMerchant(env.DB, {
			key: "RULE FILTER RAW D",
			status: "pending",
			names: ["Other"],
			defaultCategoryId: 1,
		});

		const otherRules = Array.from(
			{ length: 21 },
			(_, i) => `('RULE FILTER OTHER ${i}', 'Other ${i}', 1)`,
		).join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${otherRules}`,
		).run();

		const { html } = await post("/settings/merchant-rules/remove", {
			merchant: "RULE FILTER RAW B",
			rules_search: "Match",
		});

		expect(html).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Mango Match/,
		);
		expect(html).not.toMatch(/Remove<span class="sr-only"> Other/);
	});

	it("chooses the next Remove button from the full list after search falls below 21", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();

		const rows = Array.from(
			{ length: 21 },
			(_, i) =>
				`('RULE SEARCH ${String(i).padStart(2, "0")}', 'Merchant ${String(i).padStart(2, "0")}', 1)`,
		).join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${rows}`,
		).run();

		const { html } = await post("/settings/merchant-rules/remove", {
			merchant: "RULE SEARCH 00",
			rules_search: "Merchant 00",
		});

		const rules = html.slice(html.indexOf('id="merchant-rules"'));
		expect(rules).not.toContain('name="rules_search"');
		expect(rules).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Merchant 01/,
		);
	});

	it("keeps focus in the rendered search results while search remains", async () => {
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = NULL",
		).run();

		const rows = [
			...Array.from(
				{ length: 22 },
				(_, i) =>
					`('RULE OTHER ${String(i).padStart(2, "0")}', 'Other ${String(i).padStart(2, "0")}', 1)`,
			),
			...["A", "B", "C"].map(
				(name) => `('RULE MATCH ${name}', 'Match ${name}', 1)`,
			),
		].join(",");

		await env.DB.prepare(
			`INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ${rows}`,
		).run();

		const middle = await post("/settings/merchant-rules/remove", {
			merchant: "RULE MATCH B",
			rules_search: "Match",
		});

		expect(middle.html).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Match C/,
		);
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = 1 WHERE raw_name = 'RULE MATCH B'",
		).run();

		const last = await post("/settings/merchant-rules/remove", {
			merchant: "RULE MATCH C",
			rules_search: "Match",
		});

		expect(last.html).toMatch(
			/<button[^>]*autofocus[^>]*>Remove<span class="sr-only"> Match B/,
		);
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name, default_category_id) VALUES ('RULE MATCH ONLY', 'Unique', 1)",
		).run();

		const only = await post("/settings/merchant-rules/remove", {
			merchant: "RULE MATCH ONLY",
			rules_search: "Unique",
		});

		expect(only.html).toMatch(
			/<h2 id="merchant-rules-always" tabindex="-1" autofocus/,
		);
	});

	it("shows an announced alert for an invalid merchant and calmly updates for a missing one", async () => {
		const invalid = await post("/settings/merchant-rules/remove", {
			merchant: "",
		});

		expect(invalid.res.status).toBe(400);
		expect(invalid.html).toMatch(
			/<section id="merchant-rules"[\s\S]*role="alert"[^>]*>Choose a merchant to remove\.<\/p>/,
		);
		expect(trigger(invalid.res).announce).toBe("Choose a merchant to remove.");

		const missing = await post("/settings/merchant-rules/remove", {
			merchant: "RULE THAT DOES NOT EXIST",
		});

		expect(missing.res.status).toBe(200);
		expect(trigger(missing.res).announce).toBe("Merchant rules list updated.");
		expect(missing.html).toMatch(/<section id="merchant-rules"/);
	});

	it("shows an empty state when there are no active categories", async () => {
		await env.DB.prepare("UPDATE categories SET archived = 1").run();
		const { html } = await get("/settings/categories");
		expect(html).toContain("No active categories.");
		expect(html).toContain("Add one below, or restore an archived category.");
		expect(html).toContain("Archived (7)");
	});

	it("does not suggest restoring when there are no archived categories", async () => {
		await env.DB.prepare("DELETE FROM categories").run();
		const { html } = await get("/settings/categories");
		expect(html).toContain("No active categories.");
		expect(html).toContain("Add one below.");
		expect(html).not.toContain("restore an archived category");
		expect(html).not.toContain("Archived (");
	});
});

describe("GET /settings/categories?open=<id>", () => {
	it("opens that category's row", async () => {
		const { html } = await get("/settings/categories?open=3");
		expect(html).toMatch(/<details[^>]*data-row="3"[^>]*\bopen/);
		expect(html).not.toMatch(/<details[^>]*data-row="1"[^>]*\bopen/);
	});
});

describe("saving a category", () => {
	it("renames it and says so", async () => {
		const { res, html } = await post("/settings/categories/1", {
			name: "Food at home",
		});

		expect(res.status).toBe(200);
		expect(rowNames(html)[0]).toBe("Food at home");
		expect(trigger(res)).toMatchObject({
			toast: { message: "Saved Food at home" },
			announce: "Saved Food at home.",
		});
	});

	it("keeps the row open with the error and what was typed when the name is taken", async () => {
		const { res, html } = await post("/settings/categories/1", {
			name: "gas",
		});

		expect(res.status).toBe(422);
		expect(html).toMatch(/role="alert"[^>]*>That name is taken\./);
		expect(html).toMatch(/<details[^>]*data-row="1"[^>]*\bopen/);
		expect(html).toMatch(/name="name"[^>]*value="gas"/);
	});

	it("redirects back to Settings without JavaScript", async () => {
		const { res } = await post(
			"/settings/categories/1",
			{ name: "Groceries" },
			false,
		);

		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings/categories");
	});

	it("is a 404 for a category that doesn't exist", async () => {
		const { res } = await post("/settings/categories/999", {
			name: "X",
		});

		expect(res.status).toBe(404);
	});

	it("moves focus back to the saved row", async () => {
		const { html } = await post("/settings/categories/3", {
			name: "Fuel",
		});

		expect(html).toMatch(/<summary data-category="3"[^>]*autofocus/);
	});
});

describe("a page left open while someone else changed a category", () => {
	it.each([
		["save", "/settings/categories/2"],
		["move", "/settings/categories/2/move/up"],
	])(
		"shows the current list with a message on %s, instead of emptying the section",
		async (_, path) => {
			await post("/settings/categories/2/archive", {});

			const { res, html } = await post(path, {
				name: "Eating Out",
			});

			expect(res.status).toBe(404);
			expect(html).toMatch(/<section id="categories"/);
			expect(html).toMatch(/role="alert"[^>]*>That category was changed/);
			expect(textOf(html)).toContain(
				"That category was changed somewhere else. Here's the current list.",
			);
		},
	);

	it("does the same for a category that was never there", async () => {
		for (const path of ["archive", "restore", "move/down"]) {
			const { res, html } = await post(`/settings/categories/999/${path}`, {});

			expect(res.status).toBe(404);
			expect(html).toMatch(/<section id="categories"/);
			expect(html).toContain("That category was changed somewhere else.");
		}
	});

	it("shows the name's error on the open row for a name that can't be saved, and the message when the row is gone", async () => {
		const open = await post("/settings/categories/1", { name: " " });

		expect(open.res.status).toBe(422);
		expect(open.html).toMatch(/role="alert"[^>]*>Give the category a name\./);
		await post("/settings/categories/2/archive", {});
		const gone = await post("/settings/categories/2", { name: " " });

		expect(gone.res.status).toBe(404);
		expect(gone.html).toContain("That category was changed somewhere else.");
	});
});

// Every command is safe to repeat (decision 194): a second press of the same button gets the first press's answer.
describe("pressing a category's button again", () => {
	it("answers a second Archive as the first, and opens no second archive period", async () => {
		await post("/settings/categories/2/archive", {});
		const { res, html } = await post("/settings/categories/2/archive", {});

		expect(res.status).toBe(200);
		expect(html).toContain("Archived (1)");
		expect(trigger(res).announce).toBe(
			"Archived Eating Out. Its transactions keep their category.",
		);

		const periods = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM category_archive_periods WHERE category_id = 2",
		).first<{ n: number }>();

		expect(periods?.n).toBe(1);
	});

	it("answers a second Restore as the first, and leaves the category where it is", async () => {
		await post("/settings/categories/2/archive", {});
		await post("/settings/categories/2/restore", {});
		const { res, html } = await post("/settings/categories/2/restore", {});

		expect(res.status).toBe(200);
		expect(rowNames(html).at(-1)).toBe("Eating Out");
		expect(trigger(res).announce).toBe("Restored Eating Out.");
	});

	it("answers Restore on a category that was never archived the same way, even with the list full", async () => {
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 43)
			 INSERT INTO categories (name, icon, color) SELECT 'Extra ' || i, 'tag', 'cat-blue' FROM n`,
		).run();
		const { res } = await post("/settings/categories/2/restore", {});

		expect(res.status).toBe(200);
		expect(trigger(res).announce).toBe("Restored Eating Out.");
	});

	it("answers a rename to the name it has as a save", async () => {
		const { res } = await post("/settings/categories/3", { name: "Gas" });

		expect(res.status).toBe(200);
		expect(trigger(res).announce).toBe("Saved Gas.");
	});

	it("answers a move past the end of the list by saying where the category is", async () => {
		const { res, html } = await post("/settings/categories/1/move/up", {});

		expect(res.status).toBe(200);
		expect(rowNames(html)[0]).toBe("Groceries");
		expect(trigger(res).announce).toBe("Moved Groceries up. It's now 1 of 7.");
	});
});

describe("two category saves at the same moment", () => {
	it("lands both a move and a rename sent together", async () => {
		// Whichever save lands second finds the list changed: its guard raises, and its rule is asked again.
		const [moved, renamed] = await Promise.all([
			post("/settings/categories/3/move/up", {}),
			post("/settings/categories/1", { name: "Food at home" }),
		]);

		expect(moved.res.status).toBe(200);
		expect(renamed.res.status).toBe(200);
		const { html } = await get("/settings/categories");

		expect(rowNames(html).slice(0, 3)).toEqual([
			"Food at home",
			"Gas",
			"Eating Out",
		]);
	});
});

describe("Cancel", () => {
	it("closes the row and moves focus back to it, so the change is announced", async () => {
		const { html: open } = await get("/settings/categories?open=3");
		expect(open).toMatch(/href="\/settings\/categories"/);
		expect(open).toMatch(/hx-get="\/settings\/categories\?focus=3"/);
		const { html } = await get("/settings/categories?focus=3");
		expect(html).toMatch(/<summary data-category="3"[^>]*autofocus/);
		expect(html).not.toMatch(/<details[^>]*data-row="3"[^>]*\bopen/);
	});
});

// Characterisation (#963): the page reads and the People count stay as they were before the Drizzle conversion.
describe("household people reads (#963)", () => {
	it("counts the people besides Everyone on the Settings contents page", async () => {
		await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Person A'),('Person B')",
		).run();

		const { html } = await get("/settings");

		expect(html).toContain("2 people");
	});

	it("lists the people in id order, Everyone first, not by name", async () => {
		await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Zed'),('Amy')",
		).run();

		const { html } = await get("/settings/people");
		const people = html.slice(html.indexOf('id="household-people"'));

		expect(people.indexOf("Everyone")).toBeGreaterThan(-1);
		expect(people.indexOf("Everyone")).toBeLessThan(people.indexOf("Zed"));
		expect(people.indexOf("Zed")).toBeLessThan(people.indexOf("Amy"));
	});
});

describe("household people", () => {
	it.each(["", "x".repeat(61)])(
		"shows an invalid rename on that person's row",
		async (name) => {
			await env.DB.prepare(
				"INSERT INTO household_people(name) VALUES ('Person A'),('Person B')",
			).run();

			const person = await env.DB.prepare(
				"SELECT id FROM household_people WHERE name='Person A'",
			).first<{ id: number }>();

			const { res, html } = await post("/settings/people", {
				action: "rename",
				person_id: String(person?.id),
				name,
			});

			expect(res.status).toBe(422);
			const people = html.slice(html.indexOf('id="household-people"'));

			const row = people.slice(
				people.indexOf(`id="person-${person?.id}"`) - 300,
				people.indexOf('id="person-3"'),
			);

			expect(row).toContain('role="alert"');
			expect(
				people.slice(people.indexOf('id="person-3"')).match(/role="alert"/g) ??
					[],
			).toHaveLength(0);
		},
	);

	it("scopes a rejected rename error and value to its person", async () => {
		await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Person A'),('Person B')",
		).run();

		const a = await env.DB.prepare(
			"SELECT id FROM household_people WHERE name='Person A'",
		).first<{ id: number }>();

		const { res, html } = await post("/settings/people", {
			action: "rename",
			person_id: String(a?.id),
			name: "Everyone",
		});

		expect(res.status).toBe(422);
		const people = html.slice(html.indexOf('id="household-people"'));

		const b = people.slice(
			people.indexOf('id="person-3"'),
			people.indexOf('id="person-new"'),
		);

		expect(b).not.toContain("That name is already in your household.");
		expect(people.slice(people.indexOf('id="person-new"'))).not.toContain(
			"That name is already in your household.",
		);
		expect(people).toContain('id="person-new"');
	});

	it("Cancel returns the focused household people section", async () => {
		const { html } = await get("/settings/people?peopleFocus=1");
		const people = html.slice(html.indexOf('id="household-people"'));
		expect(people).toMatch(/<h1[^>]*id="people-title"[^>]*autofocus/);
	});
});

describe("a name taken by someone else at the same moment", () => {
	it("shows the usual error instead of failing", async () => {
		// The form's check passes, then the database refuses: the first save won.
		await env.DB.prepare(
			"CREATE TRIGGER sneak BEFORE INSERT ON categories BEGIN INSERT INTO categories (name, icon, color) VALUES ('travel', 'tag', 'cat-blue'); END",
		).run();

		const { res, html } = await post("/settings/categories", {
			name: "Travel",
		});

		await env.DB.prepare("DROP TRIGGER sneak").run();
		expect(res.status).toBe(422);
		expect(html).toContain("That name is taken.");
	});
});

describe("a name that differs only in accented capitals, saved at the same moment", () => {
	it("shows the usual error when a create loses to a create", async () => {
		// The form's check passes (the other save isn't there yet), then the database refuses by the name's key.
		await env.DB.prepare(
			"CREATE TRIGGER sneak_accent BEFORE INSERT ON categories WHEN NEW.name = 'CAFÉ' BEGIN INSERT INTO categories (name, name_key, icon, color) VALUES ('Café', 'café', 'tag', 'cat-blue'); END",
		).run();
		const { res, html } = await post("/settings/categories", { name: "CAFÉ" });
		await env.DB.prepare("DROP TRIGGER sneak_accent").run();
		expect(res.status).toBe(422);
		expect(html).toContain("That name is taken.");
	});

	it("shows the usual error when a rename loses to a create", async () => {
		await env.DB.prepare(
			"CREATE TRIGGER sneak_rename BEFORE UPDATE OF name ON categories WHEN NEW.name = 'CAFÉ' BEGIN INSERT INTO categories (name, name_key, icon, color) VALUES ('Café', 'café', 'tag', 'cat-blue'); END",
		).run();

		const gas = await env.DB.prepare(
			"SELECT id FROM categories WHERE name = 'Gas'",
		).first<{ id: number }>();

		const { res, html } = await post(`/settings/categories/${gas?.id}`, {
			name: "CAFÉ",
		});

		await env.DB.prepare("DROP TRIGGER sneak_rename").run();
		expect(res.status).toBe(422);
		expect(html).toContain("That name is taken.");
	});
});

describe("adding a category", () => {
	it("adds it at the end, with no budget yet", async () => {
		const { res, html } = await post("/settings/categories", {
			name: "Travel",
		});

		expect(res.status).toBe(200);
		expect(rowNames(html).at(-1)).toBe("Travel");
		expect(textOf(html)).toContain("No budget");

		// Focus lands on the new row, not back at the top of the page.
		const travel = await env.DB.prepare(
			"SELECT id FROM categories WHERE name = 'Travel'",
		).first<{ id: number }>();

		expect(html).toMatch(
			new RegExp(`<summary data-category="${travel?.id}"[^>]*autofocus`),
		);
		expect(html.match(/autofocus/g)).toHaveLength(1);
		expect(trigger(res).announce).toBe("Added Travel. Set its budget on Home.");
	});

	it("refuses Jev's reserved name, keeping the Add form open", async () => {
		const { res, html } = await post("/settings/categories", {
			name: "None of these fit",
		});

		expect(res.status).toBe(422);
		expect(html).toMatch(/<details[^>]*data-row="new"[^>]*\bopen/);
		expect(html).toContain("That name is reserved for Tally. Pick another.");
	});
});

describe("archiving, restoring and moving", () => {
	it("archives a category into Archived, and restores it", async () => {
		const archived = await post("/settings/categories/2/archive", {});
		expect(rowNames(archived.html)).not.toContain("Eating Out");
		expect(archived.html).toContain("Archived (1)");
		expect(trigger(archived.res).announce).toBe(
			"Archived Eating Out. Its transactions keep their category.",
		);
		// The archived row is gone, so focus goes to where it went.
		expect(archived.html).toMatch(
			/<summary[^>]*autofocus[^>]*><span class="min-w-0 flex-1">Archived \(1\)<\/span>/,
		);

		const restored = await post("/settings/categories/2/restore", {});
		expect(rowNames(restored.html)).toContain("Eating Out");
		expect(restored.html).not.toContain("Archived (");
		expect(restored.html).toMatch(/<summary data-category="2"[^>]*autofocus/);
		expect(trigger(restored.res)).toEqual({
			toast: { message: "Restored Eating Out", type: "success" },
			announce: "Restored Eating Out.",
		});
	});

	it("won't restore past 50 active categories, and says why", async () => {
		await post("/settings/categories/2/archive", {});
		// The demo has 4 active now; add 46 more.
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 46)
			 INSERT INTO categories (name, icon, color) SELECT 'Extra ' || i, 'tag', 'cat-blue' FROM n`,
		).run();
		const { res, html } = await post("/settings/categories/2/restore", {});
		expect(res.status).toBe(422);
		expect(html).toMatch(
			/role="alert"[^>]*>Tally has room for 50 categories\. Archive one to restore another\.</,
		);
		expect(rowNames(html)).not.toContain("Eating Out");
	});

	it("moves a category up, keeping its row open for another move", async () => {
		const { res, html } = await post("/settings/categories/3/move/up", {});
		expect(rowNames(html).slice(0, 3)).toEqual([
			"Groceries",
			"Gas",
			"Eating Out",
		]);
		expect(html).toMatch(/<details[^>]*data-row="3"[^>]*\bopen/);
		expect(html).toMatch(/<summary data-category="3"[^>]*autofocus/);
		expect(trigger(res).announce).toBe("Moved Gas up. It's now 2 of 7.");
	});
});
