import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { JEV_THRESHOLD } from "../../src/ai/categorize";
import { decide, NONE_FIT } from "../../src/ai/decide";
import { categorizePending } from "../../src/categorize-pending";
import { DEFAULT_TIME_ZONE, todayIn } from "../../src/dates";
import { saveAiSwitches } from "../../src/db/ai-switches";
import { getTransaction, saveJevResult } from "../../src/db/transactions";
import { resetDemo } from "../../src/demo/reset";
import { transactions } from "../../src/routes/transactions";
import { isMethod, present } from "../helpers/present";

const BASE = "http://tally.test";

type TestApp = { Bindings: Env; Variables: { actor: string } };

/** A row the tests read back by column name. */
type Row = Record<string, string | number | null>;

const rowCount = (html: string) =>
	(html.match(/<li data-transaction=/g) ?? []).length;

async function get(path: string) {
	const res = await exports.default.fetch(BASE + path);

	return { res, html: await res.text() };
}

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

let bakery: number;

beforeEach(async () => {
	await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));
	await saveAiSwitches(env.DB, { details: false });

	const bakeryRow = await env.DB.prepare(
		"SELECT id FROM transactions WHERE raw_name = 'SQ *LOCAL BAKERY 4432'",
	).first<{ id: number }>();

	bakery = present(bakeryRow).id;
});

describe("a bank change's bill names end when a person sets the category (decision 99)", () => {
	it.each([
		["changes", "2"],
		["confirms", "1"],
	])(
		"clears the names when the edit panel %s the category of a purchase the bank took out of its split",
		async (_, category) => {
			await env.DB.prepare(
				"UPDATE transactions SET category_id = 1, category_source = 'jev', split_removed_from_cents = 5000, split_removed_bills = ? WHERE id = ?",
			)
				.bind('[{"name":"Water","period":"2026-09"}]', bakery)
				.run();

			await post(`/transactions/${bakery}`, {
				merchant: "Local Bakery",
				note: "",
				back: "/transactions",
				category,
			});

			expect(
				await env.DB.prepare(
					"SELECT split_removed_from_cents, split_removed_bills FROM transactions WHERE id = ?",
				)
					.bind(bakery)
					.first(),
			).toEqual({ split_removed_from_cents: null, split_removed_bills: null });

			const data: { transactions: Row[] } = await (
				await exports.default.fetch(`${BASE}/settings/export/tally.json`)
			).json();

			expect(data.transactions.find((row) => row.id === bakery)).toMatchObject({
				split_removed_bills: null,
			});
		},
	);
});

describe("row links", () => {
	it("open the edit sheet for that row, keeping the list's filters", async () => {
		const { html } = await get("/transactions?uncategorized=1");
		expect(html).toMatch(
			new RegExp(
				`<a href="/transactions/${bakery}\\?uncategorized=1"[^>]*hx-target="#sheet"`,
			),
		);
	});
});

describe("GET /transactions/:id", () => {
	it("offers both unsure category and income answers in the edit panel", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=0, jev_category_id=1, category_confidence=0.5, income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(
			/name="category" value="1"[^>]*aria-describedby="category-suggestion-confidence-\d+-1"[^>]*class="sr-only"\/><span class="min-w-0 overflow-hidden text-ellipsis">Groceries <span class="text-muted">· Suggested<\/span><\/span>/,
		);
		expect(sheet).toMatch(
			new RegExp(
				`<input type="checkbox" role="switch" id="edit-income" name="income" value="1"[^>]*aria-describedby="income-suggestion-confidence-${bakery}"`,
			),
		);
		expect(sheet).toContain(
			`id="income-suggestion-confidence-${bakery}" class="flex flex-wrap items-center gap-x-2 text-sm text-muted">Tally&#39;s guess · 50% sure`,
		);
	});

	it("links the income guess text to its checkbox with a transaction-specific id", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=0, income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);

		const describedBy = html.match(
			/<input type="checkbox" role="switch" id="edit-income" name="income" value="1"[^>]*aria-describedby="([^"]+)"/,
		)?.[1];

		expect(describedBy).toBe(`income-suggestion-confidence-${bakery}`);
		expect(html).toMatch(
			new RegExp(
				`<p[^>]*id="${describedBy}"[^>]*>Tally&#39;s guess · 50% sure`,
			),
		);
	});

	it("keeps an excluded transfer ahead of the income suggestion in the edit panel", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, excluded=1, credit_reviewed=0, income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toContain("Exclude from budget");
		expect(sheet).not.toContain("Tally&#39;s guess · 50% sure");
		expect(sheet).not.toContain('id="income-suggestion-confidence-');
	});

	it("drops the income guess style when the posted choice is checked on a validation error", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=0, income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();

		const { html } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			category: "invalid",
			income: "1",
			creditReviewedVisible: "1",
			creditReviewed: "0",
		});

		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(
			/<input type="checkbox" role="switch" id="edit-income" name="income" value="1" checked/,
		);
		expect(sheet).not.toContain("Tally&#39;s guess · 50% sure");

		const incomeLabel = sheet.match(
			/<label class="([^"]+)"[^>]*><input type="checkbox" role="switch" id="edit-income" name="income"/,
		);

		expect(incomeLabel?.[1]).not.toContain("border-dashed");
	});

	it("drops the income guess when a stored income choice is unchecked on a validation error", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, flag_income=1, income_source='user', credit_reviewed=1, credit_reviewed_by='user', income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();

		const { html } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			category: "invalid",
			creditReviewedVisible: "1",
			creditReviewed: "0",
		});

		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).not.toContain("Tally&#39;s guess · 50% sure");
		expect(sheet).not.toContain('id="income-suggestion-confidence-');
	});

	it("keeps the income guess when an unrelated field errors and income is untouched", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=0, income_confidence=0.5 WHERE id=?",
		)
			.bind(bakery)
			.run();

		const { html } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			category: "invalid",
			creditReviewedVisible: "1",
			creditReviewed: "0",
		});

		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toContain("Tally&#39;s guess · 50% sure");

		const incomeLabel = sheet.match(
			/<label class="([^"]+)"[^>]*><input type="checkbox" role="switch" id="edit-income" name="income"/,
		);

		expect(incomeLabel?.[1]).not.toContain("border-dashed");
	});

	it("renders a confident 0.8 income answer as applied, without Maybe income", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=1, flag_income=1, income_confidence=NULL, jev_category_id=NULL, category_confidence=NULL WHERE id=?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		expect(html).toContain("Count as income");
		expect(html).not.toContain("Maybe income");
		expect(html).not.toContain(`id="income-suggestion-confidence-${bakery}"`);
	});
	it("shows a below-threshold paycheck guess in the list and edit panel, held out of spending", async () => {
		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,credit_reviewed) VALUES (1,'2026-09-14',-71000,'PAYROLL CREDIT',0) RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		await categorizePending({ DB: env.DB, JEV_API_KEY: "jev" }, async () =>
			Response.json({
				answers: {
					category: {
						type: "choice",
						choice: "None of these fit",
						confidence: 0.5,
					},
					transfer: { type: "noul", noul: 0.1 },
					reimbursement: { type: "noul", noul: 0.1 },
					income: { type: "noul", noul: 0.71 },
				},
			}),
		);

		const saved = await env.DB.prepare(
			"SELECT flag_income, income_confidence, credit_reviewed FROM transactions WHERE id=?",
		)
			.bind(id)
			.first();

		expect(saved).toEqual({
			flag_income: 0,
			income_confidence: 0.71,
			credit_reviewed: 0,
		});

		const { html: list } = await get(
			"/transactions?show=all&month=all&q=PAYROLL",
		);

		const row = list.slice(list.indexOf(`data-transaction="${id}"`));
		expect(row.slice(0, row.indexOf("</li>"))).toContain("Maybe income");
		expect(row.slice(0, row.indexOf("</li>"))).not.toContain("Review credit");

		const { html: spending } = await get(
			"/transactions?show=spending&month=all&q=PAYROLL",
		);

		expect(spending).not.toContain(`data-transaction="${id}"`);
		const { html: panel } = await get(`/transactions/${id}`);
		const sheet = panel.slice(panel.indexOf('role="dialog"'));
		expect(sheet).toMatch(
			/<fieldset class="flex flex-col gap-2 group\/category"[^>]*><legend class="[^"]*">Category<\/legend>(?:<p class="text-sm text-muted">[\s\S]*?<\/p>)?<div class="grid grid-cols-2 gap-2">/,
		);
		expect(sheet).toContain("Count as income");
		// The income switch is described by Tally's guess line beneath it (P120 B: a switch, not a dashed chip).
		expect(sheet).toMatch(
			/id="edit-income"[^>]*aria-describedby="income-suggestion-confidence-/,
		);
		expect(sheet).toContain("Tally&#39;s guess · 71% sure");
		expect(sheet).toContain('aria-label="Why? income"');
		expect(sheet).toMatch(
			/<p id="income-suggestion-confidence-\d+" class="flex flex-wrap items-center gap-x-2 text-sm text-muted">Tally&#39;s guess · 71% sure<a href="\/how-it-works#categorization" aria-label="Why\? income" class="inline-flex min-h-11 min-w-11/,
		);

		const savedAsRefund = await post(`/transactions/${id}`, {
			merchant: "PAYROLL CREDIT",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewedVisible: "1",
			creditReviewed: "1",
		});

		expect(savedAsRefund.res.status).toBe(200);

		const { html: reviewedList } = await get(
			"/transactions?show=all&month=all&q=PAYROLL",
		);

		const reviewedRow = reviewedList.slice(
			reviewedList.indexOf(`data-transaction="${id}"`),
		);

		expect(reviewedRow.slice(0, reviewedRow.indexOf("</li>"))).not.toContain(
			"Maybe income",
		);
		const { html: reviewedPanel } = await get(`/transactions/${id}`);
		expect(reviewedPanel).not.toContain("Tally&#39;s guess · 71% sure");
	});

	it("asks about an excluded credit that pays a planned expense as Maybe income, in the list and the edit panel", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings(key,value) VALUES('ai_income','on') ON CONFLICT(key) DO UPDATE SET value='on'",
		).run();
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-2500, credit_reviewed=0, income_confidence=0.5, excluded=1 WHERE id=?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO planned_expenses(name,amount_cents,month,transaction_id,created_by) VALUES('Car registration',2500,'2026-10',?,'demo')",
		)
			.bind(bakery)
			.run();

		const { html: list } = await get(
			"/transactions?show=all&month=all&q=BAKERY",
		);

		const row = list.slice(list.indexOf(`data-transaction="${bakery}"`));
		expect(row.slice(0, row.indexOf("</li>"))).toContain("Maybe income");
		expect(row.slice(0, row.indexOf("</li>"))).not.toContain("Review credit");
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toContain("Tally&#39;s guess · 50% sure");

		const incomeLabel = sheet.match(
			/<label class="([^"]+)"[^>]*><input type="checkbox" role="switch" id="edit-income" name="income"/,
		);

		expect(incomeLabel?.[1]).not.toContain("border-dashed");
	});

	it.each([0.1999, 0.2, 0.2001, 0.7949, 0.795, 0.7999, 0.8, 0.8001])(
		"saves the income answer consistently at %s",
		async (score) => {
			const id = Number(
				(
					await env.DB.prepare(
						"INSERT INTO transactions (account_id,date,amount_cents,raw_name,credit_reviewed) VALUES (1,'2026-09-14',-71000,'BORDERLINE PAYROLL',0) RETURNING id",
					).first<{ id: number }>()
				)?.id,
			);

			const decision = decide(
				{
					category: { label: NONE_FIT, confidence: 0.5 },
					flags: { transfer: 0.1, reimbursement: 0.1, income: score },
				},
				[{ id: 1, name: "Groceries" }],
				JEV_THRESHOLD,
			);

			await saveJevResult(env.DB, id, decision, { switches: { income: true } });

			const stored = await env.DB.prepare(
				"SELECT flag_income, income_confidence, credit_reviewed FROM transactions WHERE id=?",
			)
				.bind(id)
				.first();

			expect(stored).toEqual({
				flag_income: score >= 0.8 ? 1 : 0,
				income_confidence: score >= 0.8 ? null : score,
				credit_reviewed: score >= 0.8 ? 1 : 0,
			});
		},
	);

	it("keeps the edit-panel income guess consistent with posted choices on validation errors", async () => {
		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,credit_reviewed,income_confidence) VALUES (1,'2026-09-14',-71000,'PAYROLL GUESS',0,0.71) RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		const panel = async (fields: Record<string, string>) => {
			const { res, html } = await post(`/transactions/${id}`, {
				category: "99",
				merchant: "PAYROLL GUESS",
				note: "",
				back: "/transactions",
				income: "0",
				creditReviewedVisible: "1",
				...fields,
			});

			expect(res.status).toBe(422);

			return html.includes("Tally&#39;s guess · 71% sure");
		};

		const { html: firstRender } = await get(`/transactions/${id}`);
		expect(firstRender).toContain("Tally&#39;s guess · 71% sure");
		expect(await panel({ creditReviewed: "1" })).toBe(false);
		expect(await panel({ income: "1" })).toBe(false);
		expect(await panel({})).toBe(true);

		await env.DB.prepare(
			"UPDATE transactions SET credit_reviewed = 1 WHERE id = ?",
		)
			.bind(id)
			.run();
		expect(await panel({ creditReviewed: "0" })).toBe(false);
	});

	it("hides an income guess when Spot paychecks is off", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('ai_income', 'off') ON CONFLICT(key) DO UPDATE SET value = 'off'",
		).run();

		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,credit_reviewed) VALUES (1,'2026-09-14',-95000,'OFF PAYCHECK',0) RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		await categorizePending({ DB: env.DB, JEV_API_KEY: "jev" }, async () =>
			Response.json({
				answers: {
					category: {
						type: "choice",
						choice: "None of these fit",
						confidence: 0.5,
					},
					transfer: { type: "noul", noul: 0.1 },
					reimbursement: { type: "noul", noul: 0.1 },
					income: { type: "noul", noul: 0.95 },
				},
			}),
		);

		const saved = await env.DB.prepare(
			"SELECT flag_income, income_confidence FROM transactions WHERE id=?",
		)
			.bind(id)
			.first();

		expect(saved).toEqual({ flag_income: 0, income_confidence: null });

		const { html: list } = await get(
			"/transactions?show=all&month=all&q=OFF%20PAYCHECK",
		);

		expect(list).not.toContain("Maybe income");
		const { html: panel } = await get(`/transactions/${id}`);
		expect(panel).not.toContain("Tally&#39;s guess · 95% sure");
	});

	it("points linked refund rule removal to Settings and keeps the ordinary row guidance", async () => {
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES ('RULE REFUND SHOP', 1)",
		).run();

		const purchase = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source) VALUES (1,'2026-09-10',1000,'RULE REFUND SHOP','RULE REFUND SHOP',1,'merchant_rule') RETURNING id",
		).first<{ id: number }>();

		const refund = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source,credit_reviewed,refund_of_id) VALUES (1,'2026-09-11',-200,'RULE REFUND SHOP','RULE REFUND SHOP',1,'merchant_rule',1,?) RETURNING id",
		)
			.bind(purchase?.id)
			.first<{ id: number }>();

		expect(
			await env.DB.prepare("SELECT refund_of_id FROM transactions WHERE id=?")
				.bind(refund?.id)
				.first(),
		).toEqual({ refund_of_id: purchase?.id });
		expect(await getTransaction(env.DB, present(refund).id)).toMatchObject({
			refundOfId: purchase?.id,
			merchantRuleCategoryId: 1,
			followsPurchase: true,
			categoryId: 1,
		});
		const linked = (await get(`/transactions/${refund?.id}`)).html;
		const sheet = linked.slice(linked.indexOf('role="dialog"'));
		expect(sheet).toContain("Remove it in Settings, under");
		expect(sheet).toContain('href="/settings/rules"');
		expect(sheet).not.toContain("Untick it and save to remove the rule.");
		expect(sheet).not.toContain("Use this category for");
		const ordinary = (await get(`/transactions/${purchase?.id}`)).html;
		expect(ordinary).toContain("Untick it and save to remove the rule.");
		// An archived category's rule is still listed in Settings (paused), so the linked refund still points there.
		await env.DB.prepare(
			"UPDATE categories SET archived = 1 WHERE id = 1",
		).run();
		const archived = (await get(`/transactions/${refund?.id}`)).html;
		expect(archived.slice(archived.indexOf('role="dialog"'))).toContain(
			"Remove it in Settings, under",
		);
	});
	it("shows a below-threshold Jev pick as the first suggested chip after the real save path", async () => {
		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name) VALUES (1,'2026-09-14',1200,'LOW CONFIDENCE SHOP') RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		await categorizePending({ DB: env.DB, JEV_API_KEY: "jev" }, async () =>
			Response.json({
				answers: {
					category: {
						type: "choice",
						choice: "Groceries",
						confidence: JEV_THRESHOLD - 0.01,
					},
					transfer: { type: "noul", noul: 0.01 },
					reimbursement: { type: "noul", noul: 0.01 },
					income: { type: "noul", noul: 0.01 },
				},
			}),
		);

		const saved = await env.DB.prepare(
			"SELECT category_id, category_source, jev_category_id FROM transactions WHERE id=?",
		)
			.bind(id)
			.first<{
				category_id: number | null;
				category_source: string | null;
				jev_category_id: number | null;
			}>();

		expect(saved).toMatchObject({
			category_id: null,
			category_source: null,
			jev_category_id: 1,
		});
		const { html } = await get(`/transactions/${id}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(
			/<span class="relative inline-flex rounded-full border border-dashed border-ink">[\s\S]*?<input type="radio" name="category" value="1"/,
		);
		expect(sheet.indexOf('value="1"')).toBeLessThan(sheet.indexOf('value="2"'));

		const describedBy = sheet.match(
			/<input type="radio" name="category" value="1"[^>]*aria-describedby="([^"]+)"/,
		)?.[1];

		expect(describedBy).toBeTruthy();
		expect(sheet).toMatch(
			new RegExp(
				`<span class="sr-only" id="${describedBy}">Tally&#39;s guess · 79% sure</span>`,
			),
		);
	});

	it("shows no existing-category chip behind a pending new-category suggestion", async () => {
		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name) VALUES (1,'2026-09-14',1200,'PENDING NEW CATEGORY') RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		const suggestion = await env.DB.prepare(
			"INSERT INTO category_suggestions (name,status) VALUES ('Pet Care','pending') RETURNING id",
		).first<{ id: number }>();

		await env.DB.prepare(
			"UPDATE transactions SET category_suggestion_id=? WHERE id=?",
		)
			.bind(suggestion?.id, id)
			.run();
		const { html: sheetHtml } = await get(`/transactions/${id}`);
		const sheet = sheetHtml.slice(sheetHtml.indexOf('role="dialog"'));
		expect(sheet).not.toContain("Suggested");

		const { html } = await get(
			"/transactions?month=all&q=PENDING%20NEW%20CATEGORY",
		);

		expect(html).toContain("Maybe new: Pet Care");
		expect(html).toContain("PENDING NEW CATEGORY");
	});

	it("hides a below-threshold Jev chip when its category is archived", async () => {
		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions(account_id,date,amount_cents,raw_name) VALUES(1,'2026-09-14',1200,'ARCHIVED GUESS') RETURNING id",
				).first<{ id: number }>()
			)?.id,
		);

		await env.DB.prepare(
			"UPDATE transactions SET jev_category_id=1,category_confidence=? WHERE id=?",
		)
			.bind(JEV_THRESHOLD - 0.01, id)
			.run();
		await env.DB.prepare("UPDATE categories SET archived=1 WHERE id=1").run();
		const { html } = await get(`/transactions/${id}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).not.toContain('type="radio" name="category" value="1"');
		expect(sheet).not.toContain("Tally&#39;s guess ·");
	});

	it("shows the list and the edit sheet, labeled and focused", async () => {
		const { res, html } = await get(`/transactions/${bakery}?uncategorized=1`);
		expect(res.status).toBe(200);
		expect(rowCount(html)).toBe(10);
		expect(html).toMatch(/<section role="dialog" aria-labelledby="edit-title"/);
		expect(html).toMatch(
			/<h2 id="edit-title"[^>]*autofocus[^>]*class="[^"]*\bmin-w-0\b[^"]*\bwrap-anywhere\b[^"]*">Local Bakery<\/h2>/,
		);
		expect(html).toContain("SQ *LOCAL BAKERY 4432");
		expect(html).toContain("$12.00");
		expect(html).toMatch(/Credit card ••9012/);
		expect(html).toMatch(/<fieldset[^>]*><legend[^>]*>Category<\/legend>/);
		// One radio for each of the demo's seven categories, Childcare and Rent included, and New category, which is one
		// of the choices (decision 101).
		expect(
			(html.match(/<input type="radio" name="category"/g) ?? []).length,
		).toBe(8);
		// The rule is a plain tick row above Save, unticked for a store with no rule (#353).
		expect(html).toContain("Use this category for Local Bakery from now on");
		expect(html).toContain("Leave it unticked to change just this one.");
		expect(html).not.toContain("Always for this merchant");
		expect(html).not.toContain("remove it in Settings first");
		expect(html).toContain("Count as income");
		// "Type your own" starts empty; the store's own name is the choice that shows what it is.
		expect(html).toMatch(/<input[^>]*name="merchant"[^>]*value=""/);
		expect(html).toContain('value="store"');
		expect(html).toMatch(/<label for="note"[^>]*>What it was<\/label>/);
		expect(html).toMatch(
			new RegExp(
				`<a href="/transactions\\?uncategorized=1&amp;focus=${bakery}"[^>]*>Cancel</a>`,
			),
		);
		expect(html).toMatch(
			/<button type="submit"[^>]*>[\s\S]*?Save[\s\S]*?<\/button>/,
		);
	});

	it("opens the Always toggle checked for its saved category, and unticking removes only the rule", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, 2) ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id",
		)
			.bind(merchantKey)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(/name="always" value="1" checked/);

		const savedName = (
			await env.DB.prepare("SELECT name FROM categories WHERE id = 2").first<{
				name: string;
			}>()
		)?.name;

		expect(sheet).toContain(
			`Local Bakery is always ${savedName}. Untick it and save to remove the rule.`,
		);
		expect(sheet).not.toContain("remove it in Settings first");

		const { res } = await post(`/transactions/${bakery}`, {
			category: "2",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
			always_was: "1",
			rule_category_was: "2",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT default_category_id FROM merchants WHERE raw_name = ?",
			)
				.bind(merchantKey)
				.first(),
		).toEqual({ default_category_id: null });
		expect(
			await env.DB.prepare("SELECT category_id FROM transactions WHERE id = ?")
				.bind(bakery)
				.first(),
		).toEqual({ category_id: 2 });
	});

	it("names an archived rule category in the tick's hint on the panel and on a refused save's redraw, since the chips list only active categories", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, 2) ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id",
		)
			.bind(merchantKey)
			.run();

		const archivedName = (
			await env.DB.prepare("SELECT name FROM categories WHERE id = 2").first<{
				name: string;
			}>()
		)?.name;

		await env.DB.prepare(
			"UPDATE categories SET archived = 1 WHERE id = 2",
		).run();
		const hint = `Local Bakery is always ${archivedName}. Untick it and save to remove the rule.`;

		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(/name="always" value="1" checked/);
		expect(sheet).toContain(hint);

		const { res, html: refused } = await post(`/transactions/${bakery}`, {
			category: "2",
			always: "1",
			always_was: "1",
			rule_category_was: "2",
			merchant: "Local Bakery",
			note: "x".repeat(501),
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
		});

		expect(res.status).toBe(422);
		expect(refused).toMatch(/name="always" value="1" checked/);
		expect(refused).toContain(hint);
	});

	it("redraws a refused save with the rule tick still ticked and its rule's hint, as the panel had it", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, 2) ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id",
		)
			.bind(merchantKey)
			.run();

		const { res, html } = await post(`/transactions/${bakery}`, {
			category: "2",
			always: "1",
			always_was: "1",
			rule_category_was: "2",
			merchant: "Local Bakery",
			note: "x".repeat(501),
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
		});

		const savedName = (
			await env.DB.prepare("SELECT name FROM categories WHERE id = 2").first<{
				name: string;
			}>()
		)?.name;

		expect(res.status).toBe(422);
		expect(html).toContain("Keep the note under 500 characters.");
		expect(html).toMatch(/name="always" value="1" checked/);
		expect(html).toContain(
			`Local Bakery is always ${savedName}. Untick it and save to remove the rule.`,
		);
	});

	it("a refused save's redraw names the rule the panel posted, not one another tab set since it opened", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, 2) ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id",
		)
			.bind(merchantKey)
			.run();
		// Another tab sets the store's rule to category 3 after this panel opened.
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = 3 WHERE raw_name = ?",
		)
			.bind(merchantKey)
			.run();

		const categoryName = async (id: number) =>
			(
				await env.DB.prepare("SELECT name FROM categories WHERE id = ?")
					.bind(id)
					.first<{ name: string }>()
			)?.name;

		const postedName = await categoryName(2);
		const otherTabName = await categoryName(3);
		expect(postedName).not.toBe(otherTabName);

		const { res, html } = await post(`/transactions/${bakery}`, {
			category: "2",
			always: "1",
			always_was: "1",
			rule_category_was: "2",
			merchant: "Local Bakery",
			note: "x".repeat(501),
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
		});

		expect(res.status).toBe(422);
		expect(html).toContain(
			`Local Bakery is always ${postedName}. Untick it and save to remove the rule.`,
		);
		expect(html).not.toContain(`Local Bakery is always ${otherTabName}.`);
		expect(html).toMatch(/name="always_was" value="1"/);
		expect(html).toMatch(/name="rule_category_was" value="2"/);
	});

	it("a ticked row saved with another category changes the rule to that category (decision 101)", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, 2) ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id",
		)
			.bind(merchantKey)
			.run();

		const { res } = await post(`/transactions/${bakery}`, {
			category: "3",
			always: "1",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
			always_was: "1",
			rule_category_was: "2",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT default_category_id FROM merchants WHERE raw_name = ?",
			)
				.bind(merchantKey)
				.first(),
		).toEqual({ default_category_id: 3 });
		expect(
			await env.DB.prepare("SELECT category_id FROM transactions WHERE id = ?")
				.bind(bakery)
				.first(),
		).toEqual({ category_id: 3 });
	});

	it("unticks the toggle for another selected category and ticking saves that category as the rule", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		await env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		await env.DB.prepare(
			"UPDATE merchants SET default_category_id = 1 WHERE raw_name = ?",
		)
			.bind(merchantKey)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).not.toMatch(/name="always" value="1" checked/);
		// The rule is for another category, so it doesn't match this transaction and the hint says nothing of it (#353).
		expect(sheet).toContain("Leave it unticked to change just this one.");
		expect(sheet).not.toContain("Untick it and save to remove the rule.");

		const { res } = await post(`/transactions/${bakery}`, {
			category: "2",
			always: "1",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
			merchant_rule_was: "1",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT default_category_id FROM merchants WHERE raw_name = ?",
			)
				.bind(merchantKey)
				.first(),
		).toEqual({ default_category_id: 2 });
	});

	it("an unticked save makes no rule, and a ticked one makes it (#353)", async () => {
		const merchantKey = (
			await env.DB.prepare(
				"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first<{ key: string }>()
		)?.key;

		const rule = () =>
			env.DB.prepare(
				"SELECT default_category_id FROM merchants WHERE raw_name = ?",
			)
				.bind(merchantKey)
				.first<{ default_category_id: number | null }>();

		const fields = {
			category: "2",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
		};

		await post(`/transactions/${bakery}`, fields);
		expect((await rule())?.default_category_id ?? null).toBeNull();

		const ticked = await post(`/transactions/${bakery}`, {
			...fields,
			always: "1",
		});

		expect(ticked.res.status).toBe(200);
		expect((await rule())?.default_category_id).toBe(2);
	});

	it("names the store in the rule tick and its hint, never a transaction's own name (#353)", async () => {
		const merchantRow = await env.DB.prepare(
			"SELECT COALESCE(NULLIF(merchant_name, ''), raw_name) AS key FROM transactions WHERE id = ?",
		)
			.bind(bakery)
			.first<{ key: string }>();

		const merchantKey = present(merchantRow).key;

		const savedName = (
			await env.DB.prepare("SELECT name FROM categories WHERE id = 2").first<{
				name: string;
			}>()
		)?.name;

		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO merchants (raw_name, display_name) VALUES (?, 'Amazon') ON CONFLICT(raw_name) DO UPDATE SET display_name = excluded.display_name",
			).bind(merchantKey),
			env.DB.prepare(
				"UPDATE transactions SET own_name = 'Dog bed', is_split = 1 WHERE id = ?",
			).bind(bakery),
		]);

		const part = present(
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name, parent_id) VALUES (1, '2026-10-02', 300, 'SQ *LOCAL BAKERY 4432', ?) RETURNING id",
			)
				.bind(bakery)
				.first<{ id: number }>(),
		);

		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toContain("Use this category for Amazon from now on");
		expect(sheet).not.toContain("Use this category for Dog bed");

		const partHtml = (await get(`/transactions/${part.id}`)).html;
		expect(partHtml.slice(partHtml.indexOf('role="dialog"'))).toContain(
			"Use this category for Amazon from now on",
		);

		await env.DB.batch([
			env.DB.prepare(
				"UPDATE transactions SET category_id = 2, category_source = 'merchant_rule' WHERE id = ?",
			).bind(bakery),
			env.DB.prepare(
				"UPDATE merchants SET default_category_id = 2 WHERE raw_name = ?",
			).bind(merchantKey),
		]);
		const matched = (await get(`/transactions/${bakery}`)).html;
		const matchedSheet = matched.slice(matched.indexOf('role="dialog"'));
		expect(matchedSheet).toContain(
			`Amazon is always ${savedName}. Untick it and save to remove the rule.`,
		);
		expect(matchedSheet).not.toContain("Dog bed is always");

		const { res, html: refused } = await post(`/transactions/${bakery}`, {
			category: "2",
			always: "1",
			always_was: "1",
			rule_category_was: "2",
			merchant: "Amazon",
			note: "x".repeat(501),
			back: "/transactions",
			income: "0",
			creditReviewed: "0",
		});

		expect(res.status).toBe(422);
		expect(refused).toContain("Use this category for Amazon from now on");
		expect(refused).not.toContain("Use this category for Dog bed");
	});

	it("tidies an unnamed merchant's raw text for the heading, showing the raw text underneath and as the input placeholder", async () => {
		const paypal = (
			await env.DB.prepare(
				"SELECT id FROM transactions WHERE raw_name = 'PAYPAL *XYZSHOP'",
			).first<{ id: number }>()
		)?.id;

		const { html } = await get(`/transactions/${paypal}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(/<h2 id="edit-title"[^>]*>Xyzshop<\/h2>/);
		// The raw text differs from the tidied heading, so it shows underneath and as the placeholder.
		expect(sheet.match(/PAYPAL \*XYZSHOP/g)).toHaveLength(2);
	});

	it("keeps an unbroken merchant name inside the edit-sheet heading", async () => {
		const longName = "x".repeat(48);

		const id = Number(
			(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name) VALUES (1,'2026-09-14',1200,?) RETURNING id",
				)
					.bind(longName)
					.first<{ id: number }>()
			)?.id,
		);

		const { html } = await get(`/transactions/${id}`);
		const heading = html.match(/<h2 id="edit-title"[^>]*>/)?.[0] ?? "";
		expect(heading).toMatch(/class="[^"]*\bmin-w-0\b[^"]*\bwrap-anywhere\b/);
		expect(html).toContain(`${heading}${longName}</h2>`);
	});

	it("is a 404 page for an unknown id", async () => {
		const { res, html } = await get("/transactions/999999");
		expect(res.status).toBe(404);
		expect(html).toContain('aria-label="Main"');
		// The app's own 404 page (spec §8.5), not a page of this route's own.
		expect(html).toContain("This page isn&#39;t here.");
		expect(html).not.toContain("Back to Transactions");
	});

	it("is that same 404 page for a missing split form and a missing cash delete", async () => {
		const split = await get("/transactions/999999/split");
		expect(split.res.status).toBe(404);
		expect(split.html).toContain("This page isn&#39;t here.");

		const gone = await post(
			"/transactions/999999/delete",
			{ back: "/transactions" },
			false,
		);

		expect(gone.res.status).toBe(404);
		expect(gone.html).toContain("This page isn&#39;t here.");
	});
});

describe("POST /transactions/:id", () => {
	const save = {
		category: "2",
		name_pick: "own",
		merchant: "Local Bakery",
		note: "",
		back: "/transactions?uncategorized=1",
		income: "0",
		creditReviewed: "0",
	};

	it.each([
		{ field: "note", submitted: "New note" },
		{ field: "kind", submitted: "one_off" },
		{ field: "for_person_id", submitted: "person B" },
	])(
		"keeps a hidden guessed $field edit across a validation retry",
		async ({ field, submitted }) => {
			const personA = await env.DB.prepare(
				"INSERT INTO household_people(name) VALUES ('Person A') RETURNING id",
			).first<{ id: number }>();

			const personB = await env.DB.prepare(
				"INSERT INTO household_people(name) VALUES ('Person B') RETURNING id",
			).first<{ id: number }>();

			const personAId = String(personA?.id);
			const personBId = String(personB?.id);
			await env.DB.prepare(
				"UPDATE transactions SET note='Old guess', note_guessed=1, note_state = 'guessed', kind='bill', kind_guessed=1, for_person_id=?, for_person_guessed=1 WHERE id=?",
			)
				.bind(personA?.id, bakery)
				.run();

			const fields = {
				...save,
				category: "invalid",
				details_visible: "0",
				note: field === "note" ? submitted : "Old guess",
				note_was: "Old guess",
				kind: field === "kind" ? submitted : "bill",
				kind_was: "bill",
				for_person_id: field === "for_person_id" ? personBId : personAId,
				for_person_id_was: personAId,
			};

			const error = await post(`/transactions/${bakery}`, fields);
			expect(error.res.status).toBe(422);

			for (const [name, value] of [
				["note_was", "Old guess"],
				["kind_was", "bill"],
				["for_person_id_was", personAId],
			])
				expect(
					error.html.match(new RegExp(`name="${name}" value="${value}"`, "g")),
				).toHaveLength(2);
			expect(error.html).toContain('name="details_visible" value="0"');

			if (field === "note")
				expect(error.html).toContain(">New note</textarea>");

			if (field === "kind")
				expect(error.html).toMatch(/name="kind" value="one_off" checked/);

			if (field === "for_person_id")
				expect(error.html).toContain(
					`name="for_person_id" value="${personBId}" checked`,
				);

			await post(`/transactions/${bakery}`, { ...fields, category: "2" });

			const saved = await env.DB.prepare(
				"SELECT note,note_guessed,kind,kind_guessed,for_person_id,for_person_guessed FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first<Row>();

			if (field === "note")
				expect(saved).toMatchObject({ note: "New note", note_guessed: 0 });

			if (field === "kind")
				expect(saved).toMatchObject({ kind: "one_off", kind_guessed: 0 });

			if (field === "for_person_id")
				expect(saved).toMatchObject({
					for_person_id: personB?.id,
					for_person_guessed: 0,
				});
		},
	);

	it("keeps hidden guesses on empty posts and saves explicit replacements as kept", async () => {
		const person = await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Person A') RETURNING id",
		).first<{ id: number }>();

		await env.DB.prepare(
			"UPDATE transactions SET note='Old guess', note_guessed=1, note_state = 'guessed', kind='bill', kind_guessed=1, for_person_id=?, for_person_guessed=1 WHERE id=?",
		)
			.bind(person?.id, bakery)
			.run();
		await post(`/transactions/${bakery}`, {
			...save,
			details_visible: "0",
			note: "Old guess",
			kind: "bill",
			for_person_id: String(person?.id),
		});
		expect(
			await env.DB.prepare(
				"SELECT note,note_guessed,kind,kind_guessed,for_person_id,for_person_guessed FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toMatchObject({
			note: "Old guess",
			note_guessed: 1,
			kind: "bill",
			kind_guessed: 1,
			for_person_id: person?.id,
			for_person_guessed: 1,
		});

		const another = await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Person B') RETURNING id",
		).first<{ id: number }>();

		await post(`/transactions/${bakery}`, {
			...save,
			details_visible: "0",
			note: "Lunch",
			note_was: "Old guess",
			kind: "one_off",
			kind_was: "bill",
			for_person_id: String(another?.id),
			for_person_id_was: String(person?.id),
		});
		expect(
			await env.DB.prepare(
				"SELECT note,note_guessed,kind,kind_guessed,for_person_id,for_person_guessed FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toMatchObject({
			note: "Lunch",
			note_guessed: 0,
			kind: "one_off",
			kind_guessed: 0,
			for_person_id: another?.id,
			for_person_guessed: 0,
		});
	});

	it("a Kind and For picked as the hidden guesses are the person's choices (#377)", async () => {
		const person = await env.DB.prepare(
			"INSERT INTO household_people(name) VALUES ('Person A') RETURNING id",
		).first<{ id: number }>();

		await env.DB.prepare(
			"UPDATE transactions SET note='', note_guessed=0, kind='subscription', kind_guessed=1, for_person_id=?, for_person_guessed=1 WHERE id=?",
		)
			.bind(person?.id, bakery)
			.run();
		// Details are off, so both guesses are drawn as Not known and No one: the picks post against those.
		await post(`/transactions/${bakery}`, {
			...save,
			details_visible: "0",
			note: "",
			note_was: "",
			kind: "subscription",
			kind_was: "",
			for_person_id: String(person?.id),
			for_person_id_was: "",
		});
		expect(
			await env.DB.prepare(
				"SELECT kind,kind_guessed,for_person_id,for_person_guessed FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toMatchObject({
			kind: "subscription",
			kind_guessed: 0,
			for_person_id: person?.id,
			for_person_guessed: 0,
		});
	});

	it("keeps a Jev income credit unchanged on a note-only save", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, category_id = NULL, category_source = NULL, category_confidence = 0.95, flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const sheet = await get(`/transactions/${bakery}`);
		expect(sheet.html).toContain('name="creditReviewedVisible"');
		expect(sheet.html).toContain('name="creditReviewed"');

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Synthetic Payroll",
			note: "Synthetic note",
			back: "/transactions",
			income: "1",
			creditReviewedVisible: "1",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT note, flag_income, income_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toEqual({
			note: "Synthetic note",
			flag_income: 1,
			income_source: "jev",
			credit_reviewed: 1,
			credit_reviewed_by: null,
		});
	});

	it.each([
		{
			name: "Jev-reviewed non-income",
			stored:
				"flag_income = 0, income_source = NULL, credit_reviewed = 1, credit_reviewed_by = NULL",
			form: {
				income: "0",
				creditReviewed: "0",
				income_was: "0",
				creditReviewed_was: "0",
			},
			expected: {
				flag_income: 0,
				income_source: null,
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
		},
		{
			name: "Jev income",
			stored:
				"flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL",
			form: {
				income: "1",
				creditReviewed: "0",
				income_was: "1",
				creditReviewed_was: "0",
			},
			expected: {
				flag_income: 1,
				income_source: "jev",
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
		},
	])(
		"keeps $name settled on a note-only save",
		async ({ stored, form, expected }) => {
			await env.DB.prepare(
				`UPDATE transactions SET amount_cents=-500, ${stored} WHERE id=?`,
			)
				.bind(bakery)
				.run();
			await post(`/transactions/${bakery}`, {
				merchant: "Local Bakery",
				note: "note",
				back: "/transactions",
				creditReviewedVisible: "1",
				...form,
			});
			expect(
				await env.DB.prepare(
					"SELECT flag_income, income_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id=?",
				)
					.bind(bakery)
					.first(),
			).toEqual(expected);
		},
	);

	it("keeps a Jev non-income credit counted in spending after a note-only save", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-500, category_id=1, category_source='user', flag_income=0, income_source=NULL, credit_reviewed=1, credit_reviewed_by=NULL WHERE id=?",
		)
			.bind(bakery)
			.run();
		await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "note",
			back: "/transactions",
			income: "0",
			income_was: "0",
			creditReviewed: "0",
			creditReviewed_was: "0",
			creditReviewedVisible: "1",
		});
		expect(
			await env.DB.prepare(
				"SELECT credit_reviewed FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toEqual({ credit_reviewed: 1 });
	});

	it.each([
		{
			state: "Jev non-income",
			stored:
				"flag_income=0, income_source=NULL, credit_reviewed=1, credit_reviewed_by=NULL",
			baseIncome: 0,
			baseReview: 0,
			choice: 0,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: null,
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
		},
		{
			state: "Jev non-income",
			stored:
				"flag_income=0, income_source=NULL, credit_reviewed=1, credit_reviewed_by=NULL",
			baseIncome: 0,
			baseReview: 0,
			choice: 1,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			},
		},
		{
			state: "Jev income",
			stored:
				"flag_income=1, income_source='jev', credit_reviewed=1, credit_reviewed_by=NULL",
			baseIncome: 1,
			baseReview: 0,
			choice: 0,
			nextIncome: 1,
			expected: {
				flag_income: 1,
				income_source: "jev",
				credit_reviewed: 1,
				credit_reviewed_by: null,
			},
		},
		{
			state: "Jev income",
			stored:
				"flag_income=1, income_source='jev', credit_reviewed=1, credit_reviewed_by=NULL",
			baseIncome: 1,
			baseReview: 0,
			choice: 1,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			},
		},
		{
			state: "person-reviewed non-income",
			stored:
				"flag_income=0, income_source='user', credit_reviewed=1, credit_reviewed_by='user'",
			baseIncome: 0,
			baseReview: 1,
			choice: 0,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 0,
				credit_reviewed_by: null,
			},
		},
		{
			state: "person-reviewed non-income",
			stored:
				"flag_income=0, income_source='user', credit_reviewed=1, credit_reviewed_by='user'",
			baseIncome: 0,
			baseReview: 1,
			choice: 1,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			},
		},
		{
			state: "person income",
			stored:
				"flag_income=1, income_source='user', credit_reviewed=0, credit_reviewed_by=NULL",
			baseIncome: 1,
			baseReview: 0,
			choice: 0,
			nextIncome: 1,
			expected: {
				flag_income: 1,
				income_source: "user",
				credit_reviewed: 0,
				credit_reviewed_by: null,
			},
		},
		{
			state: "person income",
			stored:
				"flag_income=1, income_source='user', credit_reviewed=0, credit_reviewed_by=NULL",
			baseIncome: 1,
			baseReview: 0,
			choice: 1,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			},
		},
		{
			state: "unreviewed",
			stored:
				"flag_income=0, income_source=NULL, credit_reviewed=0, credit_reviewed_by=NULL",
			baseIncome: 0,
			baseReview: 0,
			choice: 0,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: null,
				credit_reviewed: 0,
				credit_reviewed_by: null,
			},
		},
		{
			state: "unreviewed",
			stored:
				"flag_income=0, income_source=NULL, credit_reviewed=0, credit_reviewed_by=NULL",
			baseIncome: 0,
			baseReview: 0,
			choice: 1,
			nextIncome: 0,
			expected: {
				flag_income: 0,
				income_source: "user",
				credit_reviewed: 1,
				credit_reviewed_by: "user",
			},
		},
	])(
		"preserves the $state credit state for posted review choice $choice",
		async ({
			stored,
			baseIncome,
			baseReview,
			choice,
			nextIncome,
			expected,
		}) => {
			await env.DB.prepare(
				`UPDATE transactions SET amount_cents=-500, ${stored} WHERE id=?`,
			)
				.bind(bakery)
				.run();

			const fields = new Map([
				["merchant", "Local Bakery"],
				["note", "matrix"],
				["back", "/transactions"],
				["income_was", String(baseIncome)],
				["creditReviewed_was", String(baseReview)],
				["creditReviewedVisible", "1"],
			]);

			if (nextIncome) fields.set("income", "1");

			if (choice) fields.set("creditReviewed", "1");
			await post(`/transactions/${bakery}`, Object.fromEntries(fields));
			expect(
				await env.DB.prepare(
					"SELECT flag_income, income_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id=?",
				)
					.bind(bakery)
					.first(),
			).toEqual(expected);
		},
	);

	it("opens a Jev-settled income credit with income checked and person review unchecked", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(/name="income" value="1" checked/);
		expect(sheet).toMatch(/name="creditReviewed" value="1"(?! checked)/);
	});

	it("unticking Jev income alone leaves the credit unreviewed by a person and held", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
		)
			.bind(bakery)
			.run();

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewedVisible: "1",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT flag_income, income_source, credit_reviewed, credit_reviewed_by, excluded FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toEqual({
			flag_income: 0,
			income_source: "user",
			credit_reviewed: 0,
			credit_reviewed_by: null,
			excluded: 0,
		});
	});

	it("opens a person-reviewed credit with person review checked", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, flag_income = 0, income_source = NULL, credit_reviewed = 1, credit_reviewed_by = 'user' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		const sheet = html.slice(html.indexOf('role="dialog"'));
		expect(sheet).toMatch(/name="creditReviewed" value="1" checked/);
	});

	it("lets a person turn Jev income into a reviewed refund in one save", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, category_id = NULL, category_source = NULL, category_confidence = 0.95, flag_income = 1, income_source = 'jev', credit_reviewed = 1, credit_reviewed_by = NULL WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const sheet = await get(`/transactions/${bakery}`);
		expect(sheet.html).toContain('name="creditReviewedVisible"');
		expect(sheet.html).toContain(
			"Reviewed as a refund or other non-income credit",
		);

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			creditReviewedVisible: "1",
			creditReviewed: "1",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT flag_income, income_source, credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toEqual({
			flag_income: 0,
			income_source: "user",
			credit_reviewed: 1,
			credit_reviewed_by: "user",
		});
	});

	it("clears a newly marked Jev income when reviewed as non-income", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents = -500, category_id = NULL, category_source = NULL, flag_income = 0, income_source = NULL, income_confidence = 0.72, credit_reviewed = 0, credit_reviewed_by = NULL WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const sheet = await get(`/transactions/${bakery}`);
		await env.DB.prepare(
			"UPDATE transactions SET flag_income = 1, income_source = 'jev' WHERE id = ?",
		)
			.bind(bakery)
			.run();

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			income: "0",
			income_was: "0",
			creditReviewedVisible: "1",
			creditReviewed: "1",
			creditReviewed_was: "0",
		});

		expect(sheet.html).toContain("Count as income");
		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT flag_income, income_source, income_confidence, credit_reviewed, credit_reviewed_by FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toEqual({
			flag_income: 0,
			income_source: "user",
			income_confidence: 0.72,
			credit_reviewed: 1,
			credit_reviewed_by: "user",
		});
	});

	it("saves, closes the sheet, and confirms with a toast and announcement (htmx)", async () => {
		const { res, html } = await post(`/transactions/${bakery}`, save);
		expect(res.status).toBe(200);
		expect(rowCount(html)).toBe(9);
		expect(html).not.toContain('role="dialog"');
		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toEqual({
			toast: { message: "Saved Local Bakery", type: "success" },
			announce: "Saved. Local Bakery is now Eating Out.",
		});
		expect(res.headers.get("HX-Push-Url")).toBe(
			"/transactions?uncategorized=1",
		);
		// The saved row left this filtered list, so focus goes to the result count.
		expect(html).toMatch(/<p id="result-count"[^>]*autofocus/);
	});

	it("names an unnamed merchant by its tidied text in the toast and announcement, never the raw bank text", async () => {
		const paypal = (
			await env.DB.prepare(
				"SELECT id FROM transactions WHERE raw_name = 'PAYPAL *XYZSHOP'",
			).first<{ id: number }>()
		)?.id;

		const { res } = await post(`/transactions/${paypal}`, {
			...save,
			name_pick: "",
			merchant: "",
		});

		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toEqual({
			toast: { message: "Saved Xyzshop", type: "success" },
			announce: "Saved. Xyzshop is now Eating Out.",
		});
	});

	it("updates the Needs category count outside the swapped list after a save", async () => {
		const { html: sheet } = await get(
			`/transactions/${bakery}?uncategorized=1`,
		);

		expect(sheet).toMatch(
			/<form method="post"[^>]*hx-select-oob="#needs-count:innerHTML"/,
		);
		const { html } = await post(`/transactions/${bakery}`, save);
		expect(html).toMatch(
			/<span class="tabular-nums" id="needs-count">9<\/span>/,
		);
	});

	it("saves a person's income choice and preserves it when Jev runs again", async () => {
		const { res } = await post(`/transactions/${bakery}`, {
			...save,
			income: "1",
		});

		expect(res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT flag_income, income_source FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toMatchObject({ flag_income: 1, income_source: "user" });
	});

	it("returns focus to the saved row when it's still in the list", async () => {
		const { html } = await post(`/transactions/${bakery}`, {
			...save,
			back: "/transactions",
		});

		expect(html).toMatch(
			new RegExp(`<a href="/transactions/${bakery}"[^>]*autofocus`),
		);
	});

	it("redirects back to the list without JavaScript", async () => {
		const { res } = await post(`/transactions/${bakery}`, save, false);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/transactions?uncategorized=1");
	});

	it("never redirects off the Transactions list", async () => {
		const { res } = await post(
			`/transactions/${bakery}`,
			{ ...save, back: "https://evil.example" },
			false,
		);

		expect(res.headers.get("Location")).toBe("/transactions");
	});

	it("re-renders the sheet with the error and the typed values", async () => {
		const { res, html } = await post(`/transactions/${bakery}`, {
			...save,
			category: "99",
			note: "keep me",
		});

		expect(res.status).toBe(422);
		expect(html).toMatch(/role="alert"[^>]*>Pick a category from the list\./);
		expect(html).toContain("keep me");
		expect(html).toContain('role="dialog"');
	});

	it("updates Home", async () => {
		await post(`/transactions/${bakery}`, save);
		expect((await get("/")).html).toMatch(
			/9<span class="sr-only"> transactions<\/span> need a category/,
		);
	});
});

describe("who picked the category", () => {
	const setSource = (source: string | null, confidence: number | null) =>
		env.DB.prepare(
			"UPDATE transactions SET category_id = 2, category_source = ?, category_confidence = ? WHERE id = ?",
		)
			.bind(source, confidence, bakery)
			.run();

	it("says when Tally picked it, with how sure Tally was", async () => {
		await setSource("jev", 0.934);
		const { html } = await get(`/transactions/${bakery}`);
		expect(html).toContain("Picked by Tally · 93% sure");
	});

	it("says nothing for a person's choice or a merchant rule", async () => {
		await setSource("user", null);
		expect((await get(`/transactions/${bakery}`)).html).not.toContain(
			"Picked by Tally",
		);
		await setSource("merchant_rule", null);
		expect((await get(`/transactions/${bakery}`)).html).not.toContain(
			"Picked by Tally",
		);
	});

	it("explains a bill category beside Category, but not a person's choice", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET category_id=5, category_source='bill' WHERE id=?",
		)
			.bind(bakery)
			.run();
		let sheet = (await get(`/transactions/${bakery}`)).html;
		// The bill's Why? link sits in the category's own row (folded, P120 B), whose name comes first.
		expect(sheet).toMatch(
			/id="edit-category"[\s\S]*?<a[^>]*href="\/how-it-works#categorization"[^>]*aria-label="Why\? this category"/,
		);

		await setSource("user", null);
		sheet = (await get(`/transactions/${bakery}`)).html;
		expect(sheet).not.toContain('aria-label="Why? this category"');
	});

	it("lets an Always merchant rule replace a bill category without replacing a person's choice", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO transactions (id,account_id,date,amount_cents,raw_name,category_id,category_source) SELECT 9800,id,'2026-09-20',1200,'SQ *LOCAL BAKERY 4432',5,'bill' FROM accounts LIMIT 1",
			),
			env.DB.prepare(
				"INSERT INTO transactions (id,account_id,date,amount_cents,raw_name,category_id,category_source) SELECT 9801,id,'2026-09-19',1200,'SQ *LOCAL BAKERY 4432',4,'user' FROM accounts LIMIT 1",
			),
		]);
		await post(`/transactions/${bakery}`, {
			category: "2",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			always: "1",
		});

		const rows = await env.DB.prepare(
			"SELECT id,category_id AS categoryId,category_source AS categorySource FROM transactions WHERE id IN (9800,9801) ORDER BY id",
		).all();

		expect(rows.results).toEqual([
			{ id: 9800, categoryId: 2, categorySource: "merchant_rule" },
			{ id: 9801, categoryId: 4, categorySource: "user" },
		]);
	});

	it("goes away once a person chooses the category", async () => {
		await setSource("jev", 0.9);

		const { res } = await post(`/transactions/${bakery}`, {
			category: "1",
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
		});

		expect(res.status).toBe(200);
		expect((await get(`/transactions/${bakery}`)).html).not.toContain(
			"Picked by Tally",
		);
	});
});

describe("excluding a transaction (spec §6, #27)", () => {
	const transferId = async () =>
		present(
			await env.DB.prepare(
				"SELECT id FROM transactions WHERE raw_name = 'ONLINE TRANSFER TO SAV ...5678' ORDER BY date DESC",
			).first<{ id: number }>(),
		).id;

	// The edit form's box, not anything in the list's filters.
	const checkbox =
		/<form method="post"[\s\S]*<input type="checkbox" role="switch" id="edit-exclude" name="excluded" value="1"([^>]*)>/;

	it("shows a labeled exclude checkbox that reflects the transaction", async () => {
		const bakerySheet = (await get(`/transactions/${bakery}`)).html;
		expect(bakerySheet).toMatch(checkbox);
		expect(bakerySheet.match(checkbox)?.[1]).not.toContain("checked");
		expect(bakerySheet).toContain("Exclude from budget");

		const transferSheet = (await get(`/transactions/${await transferId()}`))
			.html;

		expect(transferSheet.match(checkbox)?.[1]).toContain("checked");
	});

	it("excludes on save, and says so", async () => {
		const { res, html } = await post(`/transactions/${bakery}`, {
			note: "",
			excluded: "1",
			back: "/transactions?uncategorized=1",
		});

		expect(rowCount(html)).toBe(9);
		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}").announce).toBe(
			"Saved Local Bakery. It's excluded from the budget.",
		);
		expect((await get("/")).html).toMatch(
			/9<span class="sr-only"> transactions<\/span> need a category/,
		);
	});

	it("includes an excluded transaction again when the box is cleared, and says so", async () => {
		const id = await transferId();

		const { res } = await post(`/transactions/${id}`, {
			merchant: "",
			note: "",
			back: "/transactions",
		});

		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}").announce).toMatch(
			/It counts in the budget again\.$/,
		);

		const row = await env.DB.prepare(
			"SELECT excluded FROM transactions WHERE id = ?",
		)
			.bind(id)
			.first<{ excluded: number }>();

		expect(row?.excluded).toBe(0);
	});

	it("keeps the box as typed when the form has an error", async () => {
		const { html } = await post(`/transactions/${bakery}`, {
			category: "99",
			merchant: "",
			note: "",
			excluded: "1",
			back: "/transactions",
		});

		expect(html.match(checkbox)?.[1]).toContain("checked");
	});
});

describe("the edit panel's layout (owner's pick C, #27)", () => {
	const reimbursement = async () =>
		present(
			await env.DB.prepare(
				"SELECT id FROM transactions WHERE raw_name = 'DR MARTIN FAMILY PRACTICE REFUND'",
			).first<{ id: number }>(),
		).id;

	it("keeps each transaction detail in its own closed row", async () => {
		const { html } = await get(`/transactions/${bakery}`);
		expect(html).not.toMatch(/<details[^>]*\bopen/);

		for (const row of [
			"detail-name",
			"detail-note",
			"detail-kind",
			"detail-for",
		])
			expect(html).toContain(`id="${row}"`);
	});

	it("shows an existing note in its detail row", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET note = 'birthday' WHERE id = ?",
		)
			.bind(bakery)
			.run();
		const { html } = await get(`/transactions/${bakery}`);
		expect(html).toContain("birthday");
		expect(html).not.toMatch(/<details[^>]*\bopen/);
	});

	it("opens the Name row when a failed save brings back a typed new name", async () => {
		const { res, html } = await post(`/transactions/${bakery}`, {
			category: "99",
			name_pick: "own",
			merchant: "Corner Bakery",
			note: "",
			back: "/transactions",
		});

		expect(res.status).toBe(422);
		expect(html).toMatch(/<details id="detail-name"[^>]*\bopen/);
		expect(html).toMatch(/name="merchant"[^>]*value="Corner Bakery"/);
	});

	it("says an excluded transaction is excluded, near the top", async () => {
		const excluded = (await get(`/transactions/${await reimbursement()}`)).html;
		expect(excluded).toContain("Excluded from the budget");
		expect(excluded.indexOf("Excluded from the budget")).toBeLessThan(
			excluded.indexOf('<form method="post"'),
		);
		expect((await get(`/transactions/${bakery}`)).html).not.toContain(
			"Excluded from the budget",
		);
	});

	it("says an excluded payment that pays a bill counts, instead of calling it excluded, in the panel and the list (spec §8.5)", async () => {
		const id = await reimbursement();
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO bills(id,name,amount_cents,due_day,frequency,category_id,merchant_raw_name) VALUES(9600,'Venmo',1000,5,'monthly',5,'VENMO')",
			),
			env.DB.prepare(
				"INSERT INTO bill_payments(bill_id,period,transaction_id,matched_by,status) SELECT 9600, substr(date,1,7), id, 'user', 'linked' FROM transactions WHERE id = ?",
			).bind(id),
		]);
		const panel = (await get(`/transactions/${id}`)).html;
		expect(panel).not.toContain("Excluded from the budget");
		expect(panel).toContain("It pays a bill, so it counts in the budget.");
		// The chip still shows the saved exclusion, so saving a note doesn't change it.
		expect(panel).toMatch(/name="excluded"[^>]*checked/);

		const list = (await get("/transactions?month=all&q=MARTIN")).html;
		expect(list).toContain(`data-transaction="${id}"`);
		const row = list.split(`data-transaction="${id}"`)[1]?.split("</li>")[0];
		expect(row).not.toContain("Excluded");
		const filtered = (await get("/transactions?month=all&excluded=1")).html;
		expect(filtered).not.toContain(`data-transaction="${id}"`);

		// Saving a note leaves the exclusion exactly as it was.
		const saved = await post(`/transactions/${id}`, {
			category: "",
			merchant: "",
			note: "rent",
			excluded: "1",
			back: "/transactions",
		});

		expect(saved.res.status).toBe(200);
		expect(
			await env.DB.prepare(
				"SELECT excluded, excluded_source FROM transactions WHERE id = ?",
			)
				.bind(id)
				.first(),
		).toMatchObject({ excluded: 1 });
	});

	// P120 B (decision 111, audit E5): the panel has no How this works link; edit-panel.test.ts checks that.
	// Decision 118: a sheet's foot has no keys' details, so the keys are only ever drawn on the page behind it.
	it("draws no Keyboard shortcuts disclosure in the edit sheet's foot", async () => {
		const html = (await get(`/transactions/${bakery}`)).html;

		const sheet = html.slice(
			html.indexOf('id="edit-title"'),
			html.indexOf("</section>", html.indexOf('id="edit-title"')),
		);

		expect(sheet).not.toContain("Keyboard shortcuts");
	});
});

describe("a For person removed while the panel is saving", () => {
	it("answers 422 on the For field and keeps what was typed, saving nothing", async () => {
		const person = await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Sam')",
		).run();

		const personId = Number(person.meta.last_row_id);

		const before = await env.DB.prepare(
			"SELECT note, for_person_id FROM transactions WHERE id = ?",
		)
			.bind(bakery)
			.first();

		// The panel's list still holds Sam when the save starts; Sam is removed just before the save's
		// batch writes, the way settings removes a person between this page's load and its write.
		let removed = false;

		const removingDb: D1Database = new Proxy(env.DB, {
			get(target, property) {
				// SAFETY: the code under test reads only D1 member names (batch, prepare, ...), each a key of D1Database.
				const value: unknown = target[property as keyof D1Database];

				if (property === "batch")
					return async (statements: D1PreparedStatement[]) => {
						if (!removed) {
							removed = true;
							await env.DB.batch([
								env.DB.prepare(
									"UPDATE transactions SET for_person_id = NULL, for_person_guessed = 0 WHERE for_person_id = ?",
								).bind(personId),
								env.DB.prepare(
									"DELETE FROM household_people WHERE id = ?",
								).bind(personId),
							]);
						}

						return target.batch(statements);
					};

				return isMethod(value) ? value.bind(target) : value;
			},
		});

		const editRoute = new Hono<TestApp>();
		editRoute.use("*", async (c, next) => {
			c.set("actor", "demo");
			await next();
		});
		editRoute.route("/", transactions);

		const res = await editRoute.request(
			`/transactions/${bakery}`,
			{
				method: "POST",
				headers: {
					Origin: BASE,
					"HX-Request": "true",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					back: "/transactions",
					note: "Kept note",
					for_person_id: String(personId),
					for_person_id_was: "",
				}).toString(),
			},
			{ ...env, DB: removingDb },
		);

		const html = await res.text();

		expect(removed).toBe(true);
		expect(res.status).toBe(422);
		expect(html).toMatch(
			/<p id="for-person-error" role="alert"[^>]*>Pick a person from the household list\.<\/p>/,
		);
		expect(html).toContain("Kept note");
		expect(
			await env.DB.prepare(
				"SELECT note, for_person_id FROM transactions WHERE id = ?",
			)
				.bind(bakery)
				.first(),
		).toEqual(before);
	});

	it("answers 422 when the panel's person is removed before the save, the order a person sees it in", async () => {
		const person = await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Sam')",
		).run();

		const personId = Number(person.meta.last_row_id);
		await env.DB.prepare(
			"UPDATE transactions SET for_person_id = ?, for_person_guessed = 0 WHERE id = ?",
		)
			.bind(personId, bakery)
			.run();

		const before = await env.DB.prepare(
			"SELECT note FROM transactions WHERE id = ?",
		)
			.bind(bakery)
			.first();

		await get(`/transactions/${bakery}`);

		const removed = await post("/settings/people", {
			action: "remove",
			person_id: String(personId),
		});

		expect(removed.res.status).toBe(200);

		const { res, html } = await post(`/transactions/${bakery}`, {
			back: "/transactions",
			note: "Typed after removal",
			for_person_id: String(personId),
			for_person_id_was: String(personId),
		});

		expect(res.status).toBe(422);
		expect(html).toMatch(
			/<p id="for-person-error" role="alert"[^>]*>Pick a person from the household list\.<\/p>/,
		);
		expect(html).toContain("Typed after removal");
		expect(
			await env.DB.prepare("SELECT note FROM transactions WHERE id = ?")
				.bind(bakery)
				.first(),
		).toEqual(before);
	});
});

describe("linking a refund in the same save and the store's Always rule (#356)", () => {
	const STORE = "RULE LINK SHOP";
	const RULE = 2;

	/** A purchase and an unlinked credit from one store, both on the card; the store's rule is `rule`. */
	async function linkFixture(rule: number | null) {
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, ?)",
		)
			.bind(STORE, rule)
			.run();

		const purchase = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source) VALUES (1,'2026-09-10',1000,?,?,?,'user') RETURNING id",
		)
			.bind(STORE, STORE, RULE)
			.first<{ id: number }>();

		const refund = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source) VALUES (1,'2026-09-11',-200,?,?,?,'user') RETURNING id",
		)
			.bind(STORE, STORE, RULE)
			.first<{ id: number }>();

		return { purchase: Number(purchase?.id), refund: Number(refund?.id) };
	}

	const ruleOf = () =>
		env.DB.prepare(
			"SELECT default_category_id FROM merchants WHERE raw_name = ?",
		)
			.bind(STORE)
			.first();

	const linkedTo = (refund: number) =>
		env.DB.prepare("SELECT refund_of_id FROM transactions WHERE id = ?")
			.bind(refund)
			.first();

	it("keeps the store's rule when Always was ticked and stays ticked in the save that links a refund", async () => {
		const { purchase, refund } = await linkFixture(RULE);

		const { res } = await post(`/transactions/${refund}`, {
			back: "/transactions",
			category: String(RULE),
			always: "1",
			always_was: "1",
			rule_category_was: String(RULE),
			merchant: STORE,
			merchant_was: STORE,
			refund_of: String(purchase),
		});

		expect(res.status).toBe(200);
		expect(await linkedTo(refund)).toEqual({ refund_of_id: purchase });
		expect(await ruleOf()).toEqual({ default_category_id: RULE });
	});

	it("clears the store's rule when Always is unticked in the save that links a refund", async () => {
		const { purchase, refund } = await linkFixture(RULE);

		const { res } = await post(`/transactions/${refund}`, {
			back: "/transactions",
			category: String(RULE),
			always_was: "1",
			rule_category_was: String(RULE),
			merchant: STORE,
			merchant_was: STORE,
			refund_of: String(purchase),
		});

		expect(res.status).toBe(200);
		expect(await linkedTo(refund)).toEqual({ refund_of_id: purchase });
		expect(await ruleOf()).toEqual({ default_category_id: null });
	});

	it("creates no rule when a refund is linked and Always was never ticked", async () => {
		const { purchase, refund } = await linkFixture(null);

		const { res } = await post(`/transactions/${refund}`, {
			back: "/transactions",
			always_was: "0",
			rule_category_was: "",
			merchant: STORE,
			merchant_was: STORE,
			refund_of: String(purchase),
		});

		expect(res.status).toBe(200);
		expect(await linkedTo(refund)).toEqual({ refund_of_id: purchase });
		expect(await ruleOf()).toEqual({ default_category_id: null });
	});

	it("creates no rule when Always is newly ticked in the save that links a refund", async () => {
		const { purchase, refund } = await linkFixture(null);

		const { res } = await post(`/transactions/${refund}`, {
			back: "/transactions",
			category: String(RULE),
			always: "1",
			always_was: "0",
			rule_category_was: "",
			merchant: STORE,
			merchant_was: STORE,
			refund_of: String(purchase),
		});

		expect(res.status).toBe(200);
		expect(await linkedTo(refund)).toEqual({ refund_of_id: purchase });
		expect(await ruleOf()).toEqual({ default_category_id: null });
	});
});

describe("a failed save that links a refund keeps what the panel posted (#476)", () => {
	const STORE = "REDRAW LINK SHOP";
	const CHECKING = 1;
	const CASH = 4;
	const GROCERIES = 1;
	const EATING_OUT = 2;
	const NEW_NAME = "Returns";

	/** A Groceries purchase on checking, and an unlinked refund from the same store filed in Eating Out. */
	async function linkFixture(refundAccount = CHECKING) {
		const purchase = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source) VALUES (?,'2026-09-10',1000,?,?,?,'user') RETURNING id",
		)
			.bind(CHECKING, STORE, STORE, GROCERIES)
			.first<{ id: number }>();

		const refund = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source) VALUES (?,'2026-09-11',-200,?,?,?,'user') RETURNING id",
		)
			.bind(refundAccount, STORE, STORE, EATING_OUT)
			.first<{ id: number }>();

		return { purchase: Number(purchase?.id), refund: Number(refund?.id) };
	}

	/** The panel's posted fields for a save that links the refund to `purchase`, with a new category typed in. */
	const linkingSave = (
		purchase: number,
		fields: Record<string, string> = {},
	) => ({
		back: "/transactions",
		category: "new",
		new_category_name: NEW_NAME,
		merchant: STORE,
		merchant_was: STORE,
		always_was: "0",
		rule_category_was: "",
		refund_of: String(purchase),
		...fields,
	});

	const storedRow = (id: number) =>
		env.DB.prepare(
			"SELECT category_id AS categoryId, refund_of_id AS refundOfId FROM transactions WHERE id = ?",
		)
			.bind(id)
			.first();

	/** The new category name input as a 422 draws it. */
	const nameInput = (html: string) =>
		html.match(/<input[^>]*name="new_category_name"[^>]*>/)?.[0] ?? "";

	it("keeps the typed new category name when a 501-character note sends the panel back, saving nothing", async () => {
		const { purchase, refund } = await linkFixture();

		const { res, html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase, { note: "x".repeat(501) }),
		);

		expect(res.status).toBe(422);
		expect(html).toContain("Keep the note under 500 characters.");
		expect(nameInput(html)).toContain(`value="${NEW_NAME}"`);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: null,
		});
	});

	it("keeps the purchase's category chip and the Always hint when a save that links a refund fails on a 501-character note", async () => {
		const { purchase, refund } = await linkFixture();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, default_category_id) VALUES (?, ?)",
		)
			.bind(STORE, EATING_OUT)
			.run();

		const { res, html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase, {
				note: "x".repeat(501),
				always: "1",
				always_was: "1",
				rule_category_was: String(EATING_OUT),
			}),
		);

		expect(res.status).toBe(422);
		expect(html).toContain("Keep the note under 500 characters.");
		expect(html).toMatch(/<input[^>]*name="category" value="1"[^>]*checked/);
		expect(html).toMatch(/<input[^>]*name="always" value="1"[^>]*checked/);
		expect(html).toContain(
			"Redraw link shop is always Eating Out. Untick it and save to remove the rule.",
		);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: null,
		});
	});

	it("keeps the typed new category name when a cash refund's amount is not a sum of money", async () => {
		const { purchase, refund } = await linkFixture(CASH);

		const { res, html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase, { date: "2026-09-11", amount: "abc" }),
		);

		expect(res.status).toBe(422);
		expect(html).toContain("Enter an amount in dollars and cents.");
		expect(nameInput(html)).toContain(`value="${NEW_NAME}"`);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: null,
		});
	});

	it("keeps the typed new category name when the refund is more than what is left of its purchase", async () => {
		const { purchase, refund } = await linkFixture();
		// Another refund already takes $9.00 of the $10.00 purchase, so this $2.00 refund doesn't fit.
		await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,merchant_name,category_id,category_source,refund_of_id) VALUES (?,'2026-09-11',-900,?,?,?,'user',?)",
		)
			.bind(CHECKING, STORE, STORE, EATING_OUT, purchase)
			.run();

		const { res, html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase),
		);

		expect(res.status).toBe(422);
		expect(html).toContain("more than what");
		expect(nameInput(html)).toContain(`value="${NEW_NAME}"`);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: null,
		});
	});

	it("keeps the typed new category name when the For person is removed during the save", async () => {
		const { purchase, refund } = await linkFixture();

		const person = await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Sam')",
		).run();

		const personId = Number(person.meta.last_row_id);
		// Sam is removed just before the save's batch writes, as settings removes a person mid-save.
		let removed = false;

		const removingDb: D1Database = new Proxy(env.DB, {
			get(target, property) {
				// SAFETY: the code under test reads only D1 member names (batch, prepare, ...), each a key of D1Database.
				const value: unknown = target[property as keyof D1Database];

				if (property === "batch")
					return async (statements: D1PreparedStatement[]) => {
						if (!removed) {
							removed = true;
							await env.DB.batch([
								env.DB.prepare(
									"UPDATE transactions SET for_person_id = NULL, for_person_guessed = 0 WHERE for_person_id = ?",
								).bind(personId),
								env.DB.prepare(
									"DELETE FROM household_people WHERE id = ?",
								).bind(personId),
							]);
						}

						return target.batch(statements);
					};

				return isMethod(value) ? value.bind(target) : value;
			},
		});

		const editRoute = new Hono<TestApp>();
		editRoute.use("*", async (c, next) => {
			c.set("actor", "demo");
			await next();
		});
		editRoute.route("/", transactions);

		const res = await editRoute.request(
			`/transactions/${refund}`,
			{
				method: "POST",
				headers: {
					Origin: BASE,
					"HX-Request": "true",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams(
					linkingSave(purchase, {
						for_person_id: String(personId),
						for_person_id_was: "",
					}),
				).toString(),
			},
			{ ...env, DB: removingDb },
		);

		const html = await res.text();

		expect(removed).toBe(true);
		expect(res.status).toBe(422);
		expect(html).toContain("Pick a person from the household list.");
		expect(nameInput(html)).toContain(`value="${NEW_NAME}"`);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: null,
		});
	});

	it("keeps the typed new category name when a save keeps a link that already follows its purchase", async () => {
		const { purchase, refund } = await linkFixture();
		await env.DB.prepare(
			"UPDATE transactions SET refund_of_id = ?, credit_reviewed = 1 WHERE id = ?",
		)
			.bind(purchase, refund)
			.run();

		const { res, html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase, { note: "x".repeat(501) }),
		);

		expect(res.status).toBe(422);
		expect(html).toContain("Keep the note under 500 characters.");
		expect(nameInput(html)).toContain(`value="${NEW_NAME}"`);
		expect(await storedRow(refund)).toEqual({
			categoryId: EATING_OUT,
			refundOfId: purchase,
		});
	});

	it("draws the category as the purchase's, locked, which is what the refund counts in", async () => {
		const { purchase, refund } = await linkFixture();

		const { html } = await post(
			`/transactions/${refund}`,
			linkingSave(purchase, { note: "x".repeat(501) }),
		);

		expect(html).toMatch(/<fieldset[^>]*disabled/);
		expect(html).toMatch(/<input[^>]*name="category" value="1"[^>]*checked/);
		expect(html).not.toMatch(
			/<input[^>]*name="category" value="2"[^>]*checked/,
		);
	});
});

describe("the edit panel posts whether Exclude was on when drawn (excluded_was)", () => {
	const plaidCredit = async (excluded: 0 | 1) =>
		env.DB.prepare(
			`UPDATE transactions SET amount_cents=-500, flag_transfer=0, plaid_category='TRANSFER_IN', excluded=?, excluded_source=?, flag_income=0, income_source=NULL, credit_reviewed=NULL, credit_reviewed_by=NULL, refund_of_id=NULL, is_split=0, parent_id=NULL WHERE id=?`,
		)
			.bind(excluded, excluded ? "plaid" : null, bakery)
			.run();

	const storedCredit = () =>
		env.DB.prepare(
			"SELECT flag_income, income_source, credit_reviewed, note FROM transactions WHERE id=?",
		)
			.bind(bakery)
			.first();

	it("draws excluded_was with the Exclude value the panel shows", async () => {
		await plaidCredit(1);
		const excludedPanel = (await get(`/transactions/${bakery}`)).html;
		expect(excludedPanel).toMatch(/name="excluded_was"[^>]*value="1"/);

		await plaidCredit(0);
		const includedPanel = (await get(`/transactions/${bakery}`)).html;
		expect(includedPanel).toMatch(/name="excluded_was"[^>]*value="0"/);
	});

	it("a stale panel that drew Exclude off saves its note and leaves a Plaid-excluded credit not income", async () => {
		await plaidCredit(1);

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "stale note",
			back: "/transactions",
			excluded_was: "0",
		});

		expect(res.status).toBeLessThan(400);
		expect(await storedCredit()).toMatchObject({
			flag_income: 0,
			income_source: null,
			credit_reviewed: null,
			note: "stale note",
		});
	});

	it("a real Exclude toggle, drawn on, still counts the Plaid-only credit as income", async () => {
		await plaidCredit(1);

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "",
			back: "/transactions",
			excluded_was: "1",
		});

		expect(res.status).toBeLessThan(400);
		expect(await storedCredit()).toMatchObject({
			flag_income: 1,
			income_source: "user",
			credit_reviewed: 1,
		});
	});

	it("a stale panel that drew Exclude off, saved after a sync excluded the credit, says nothing about Exclude and leaves it excluded (#1086)", async () => {
		await plaidCredit(1);

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "stale note",
			back: "/transactions",
			excluded_was: "0",
		});

		expect(res.status).toBeLessThan(400);
		const announce = JSON.parse(res.headers.get("HX-Trigger") ?? "{}").announce;
		expect(announce).not.toMatch(/exclud|counts in the budget/i);
		expect(
			await env.DB.prepare(
				"SELECT excluded, excluded_source FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toEqual({ excluded: 1, excluded_source: "plaid" });
	});

	it("a stale panel that drew Exclude on, saved after a sync included the credit, says nothing about Exclude and leaves it included (#1086)", async () => {
		await plaidCredit(0);

		const { res } = await post(`/transactions/${bakery}`, {
			merchant: "Local Bakery",
			note: "stale note",
			back: "/transactions",
			excluded: "1",
			excluded_was: "1",
		});

		expect(res.status).toBeLessThan(400);
		const announce = JSON.parse(res.headers.get("HX-Trigger") ?? "{}").announce;
		expect(announce).not.toMatch(/exclud|counts in the budget/i);
		expect(
			await env.DB.prepare(
				"SELECT excluded, excluded_source FROM transactions WHERE id=?",
			)
				.bind(bakery)
				.first(),
		).toEqual({ excluded: 0, excluded_source: null });
	});
});
