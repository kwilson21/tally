import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_TIME_ZONE,
	monthsBefore,
	shortDay,
	todayIn,
} from "../../src/dates";
import { makeCategory, unmakeCategory } from "../../src/db/categories";
import { resetDemo } from "../../src/demo/reset";
import { transactions } from "../../src/routes/transactions";
import { seedMerchant } from "../helpers/merchants";
import { present } from "../helpers/present";

const BASE = "http://tally.test";
const TODAY = todayIn(DEFAULT_TIME_ZONE);
const THIS = TODAY.slice(0, 7);
const LAST = monthsBefore(THIS, 1);
const GROCERIES = 1;

/** The opening tag of the Add button whose count is its own tabular span (#676, decision 128). */
const addButtonTag = (html: string) =>
	html.match(/<button[^>]*>Add <span/)?.[0];

async function get(path: string) {
	const res = await exports.default.fetch(BASE + path);

	return { res, html: await res.text() };
}

async function post(path: string, fields: Record<string, string>) {
	const res = await exports.default.fetch(BASE + path, {
		method: "POST",
		redirect: "manual",
		headers: {
			Origin: BASE,
			"content-type": "application/x-www-form-urlencoded",
			"HX-Request": "true",
		},
		body: new URLSearchParams(fields).toString(),
	});

	return { res, html: await res.text() };
}

/** A post from a browser with JavaScript off: no HX-Request header, so the answer is a page, not a fragment. */
async function postWithoutJs(path: string, fields: Record<string, string>) {
	const res = await exports.default.fetch(BASE + path, {
		method: "POST",
		redirect: "manual",
		headers: {
			Origin: BASE,
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams(fields).toString(),
	});

	return { res, html: await res.text() };
}

const categoryCount = async () =>
	(
		await env.DB.prepare("SELECT COUNT(*) AS n FROM categories").first<{
			n: number;
		}>()
	)?.n;

const categoryNamed = (name: string) =>
	env.DB.prepare(
		"SELECT id, sort_order AS sortOrder, archived FROM categories WHERE name = ? COLLATE NOCASE",
	)
		.bind(name)
		.first<{ id: number; sortOrder: number; archived: number }>();

/** The category and source a transaction is filed under right now. */
const filedAs = (id: number) =>
	env.DB.prepare(
		"SELECT category_id AS categoryId, category_source AS source FROM transactions WHERE id = ?",
	)
		.bind(id)
		.first<{ categoryId: number | null; source: string | null }>();

/** One row's markup in a page, from its item's opening tag to its closing tag. */
function rowHtml(html: string, id: number) {
	const start = html.indexOf(`data-transaction="${id}"`);
	expect(start).toBeGreaterThan(-1);

	return html.slice(start, html.indexOf("</li>", start));
}

let bakery: number;

/** The fields a save of the bakery panel posts, with the merchant name left as it is. */
const saveFields = (extra: Record<string, string>) => ({
	merchant: "Local Bakery",
	merchant_was: "Local Bakery",
	note: "",
	back: "/transactions",
	...extra,
});

beforeEach(async () => {
	await resetDemo(env.DB, TODAY);
	bakery = present(
		await env.DB.prepare(
			"SELECT id FROM transactions WHERE raw_name = 'SQ *LOCAL BAKERY 4432'",
		).first<{ id: number }>(),
	).id;
});

describe("the New category chip in the edit panel", () => {
	it("draws the chip among the categories, its name field closed until it is chosen", async () => {
		const { html } = await get(`/transactions/${bakery}`);
		expect(html).toMatch(/name="category" value="new"/);
		expect(html).toContain("New category");
		expect(html).toContain('id="new-category-name"');
		expect(html).toContain(
			"Added to your categories and used for this transaction.",
		);
	});

	it("a taken name, in any case, gives its error in the field and saves nothing", async () => {
		const before = await filedAs(bakery);
		const count = await categoryCount();

		const { res, html } = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "  groceries " }),
		);

		expect(res.status).toBe(422);
		expect(html).toMatch(
			/id="new-category-name-error" role="alert"[^>]*>That name is taken\./,
		);
		expect(html).toMatch(/name="category" value="new" checked/);
		expect(await categoryCount()).toBe(count);
		expect(await filedAs(bakery)).toEqual(before);
	});

	it("a 51st active category gives the full message and saves nothing", async () => {
		const active = present(
			await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM categories WHERE archived = 0",
			).first<{ n: number }>(),
		).n;

		for (let i = active; i < 50; i++)
			await env.DB.prepare(
				"INSERT INTO categories (name, icon, color, sort_order) VALUES (?, 'tag', 'cat-blue', ?)",
			)
				.bind(`Filler ${i}`, 100 + i)
				.run();
		const before = await filedAs(bakery);

		const { res, html } = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(res.status).toBe(422);
		expect(html).toContain(
			"Tally has room for 50 categories. Archive one to add another.",
		);
		expect(await categoryNamed("Pet Care")).toBeNull();
		expect(await filedAs(bakery)).toEqual(before);
	});

	it("Save makes the category last, and files the transaction in it as the person's pick", async () => {
		const { res } = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(res.status).toBe(200);
		const made = await categoryNamed("Pet Care");
		expect(made?.archived).toBe(0);

		const last = present(
			await env.DB.prepare(
				"SELECT MAX(sort_order) AS last FROM categories WHERE id <> ?",
			)
				.bind(made?.id)
				.first<{ last: number }>(),
		).last;

		expect(made?.sortOrder).toBeGreaterThan(last);
		expect(await filedAs(bakery)).toEqual({
			categoryId: made?.id,
			source: "user",
		});
	});

	it("a typed name counts only while New category is chosen", async () => {
		const { res } = await post(
			`/transactions/${bakery}`,
			saveFields({
				category: String(GROCERIES),
				new_category_name: "Pet Care",
			}),
		);

		expect(res.status).toBe(200);
		expect(await categoryNamed("Pet Care")).toBeNull();
		expect(await filedAs(bakery)).toEqual({
			categoryId: GROCERIES,
			source: "user",
		});
	});
});

describe("a refused save makes no category", () => {
	const insertRow = (
		accountSql: string,
		date: string,
		cents: number,
		rawName: string,
		refundOf: number | null = null,
	) =>
		env.DB.prepare(
			`INSERT INTO transactions (account_id, date, amount_cents, raw_name, refund_of_id, credit_reviewed)
			VALUES ((${accountSql}), ?, ?, ?, ?, ?) RETURNING id`,
		)
			.bind(date, cents, rawName, refundOf, refundOf === null ? 0 : 1)
			.first<{ id: number }>()
			.then((row) => present(row).id);

	it("a cash amount below its linked refunds saves nothing and makes no category", async () => {
		const entry = await insertRow(
			"SELECT id FROM accounts WHERE type = 'cash'",
			TODAY,
			2000,
			"Farmers market",
		);

		await insertRow(
			"SELECT id FROM accounts WHERE type = 'cash'",
			TODAY,
			-1500,
			"Cash refund",
			entry,
		);
		const count = await categoryCount();
		const before = await filedAs(entry);

		const { res, html } = await post(
			`/transactions/${entry}`,
			saveFields({
				merchant: "",
				merchant_was: "",
				date: TODAY,
				amount: "10.00",
				category: "new",
				new_category_name: "Pet Care",
			}),
		);

		expect(res.status).toBe(422);
		expect(html).toContain(
			"Linked refunds add up to $15.00, so the amount can&#39;t be less than that.",
		);
		expect(await categoryNamed("Pet Care")).toBeNull();
		expect(await categoryCount()).toBe(count);
		expect(await filedAs(entry)).toEqual(before);
	});

	// A refund counted as income doesn't follow its purchase, so the route keeps the category it would
	// otherwise drop, and the category is made before the link is refused.
	it("takes back only a made category nothing uses", async () => {
		const unused = await makeCategory(env.DB, { name: "Unused" });
		const used = await makeCategory(env.DB, { name: "Used" });

		if (!unused.ok || !used.ok) throw new Error("the test categories");
		await env.DB.prepare(
			"UPDATE transactions SET category_id = ?, category_source = 'user' WHERE id = ?",
		)
			.bind(used.id, bakery)
			.run();

		await unmakeCategory(env.DB, unused.id);
		await unmakeCategory(env.DB, used.id);

		expect(await categoryNamed("Unused")).toBeNull();
		expect(await categoryNamed("Used")).not.toBeNull();
	});

	it("a refund counted as income, linked past what is left of its purchase, makes no category", async () => {
		const purchase = await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			10000,
			"HOLIDAY SHOP",
		);

		await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			-9000,
			"HOLIDAY SHOP",
			purchase,
		);

		const refund = await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			-2000,
			"HOLIDAY SHOP",
		);

		const count = await categoryCount();

		const { res } = await post(
			`/transactions/${refund}`,
			saveFields({
				merchant: "",
				merchant_was: "",
				refund_of: String(purchase),
				income: "1",
				category: "new",
				new_category_name: "Pet Care",
			}),
		);

		expect(res.status).toBe(422);
		expect(await categoryNamed("Pet Care")).toBeNull();
		expect(await categoryCount()).toBe(count);
	});

	it("a refund linked past what is left of its purchase saves nothing and makes no category", async () => {
		const purchase = await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			10000,
			"HOLIDAY SHOP",
		);

		await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			-9000,
			"HOLIDAY SHOP",
			purchase,
		);

		const refund = await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			-2000,
			"HOLIDAY SHOP",
		);

		const count = await categoryCount();

		const { res, html } = await post(
			`/transactions/${refund}`,
			saveFields({
				merchant: "",
				merchant_was: "",
				refund_of: String(purchase),
				category: "new",
				new_category_name: "Pet Care",
			}),
		);

		expect(res.status).toBe(422);
		expect(html).toContain(
			"This refund is more than what&#39;s left of that purchase ($10.00 left).",
		);
		expect(await categoryNamed("Pet Care")).toBeNull();
		expect(await categoryCount()).toBe(count);
		expect(await filedAs(refund)).toEqual({ categoryId: null, source: null });
	});

	it("a save that throws makes no category, and the failure still reaches the person", async () => {
		const entry = await insertRow(
			"SELECT id FROM accounts WHERE type <> 'cash' LIMIT 1",
			TODAY,
			-1200,
			"Corner shop",
		);

		// Nothing references the entry, so it can go. Its own save then finds no transaction and throws.
		await env.DB.prepare(
			`CREATE TRIGGER drop_entry_on_pet_care AFTER INSERT ON categories WHEN NEW.name = 'Pet Care'
			BEGIN DELETE FROM transactions WHERE id = ${entry}; END`,
		).run();

		try {
			const { res } = await post(
				`/transactions/${entry}`,
				saveFields({
					merchant: "",
					merchant_was: "",
					category: "new",
					new_category_name: "Pet Care",
				}),
			);

			expect(res.status).toBe(500);
			expect(await categoryNamed("Pet Care")).toBeNull();
		} finally {
			await env.DB.prepare("DROP TRIGGER drop_entry_on_pet_care").run();
		}
	});
});

describe("the likely transactions after a new category", () => {
	let first: number;
	let second: number;

	beforeEach(async () => {
		// Two more bakery charges this month, still needing a category; one is the same merchant as the bakery.
		const insert = (date: string, cents: number) =>
			env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name) VALUES (1, ?, ?, 'SQ *LOCAL BAKERY 4432') RETURNING id",
			)
				.bind(date, cents)
				.first<{ id: number }>();

		first = present(await insert(`${THIS}-01`, 1200)).id;
		second = present(await insert(`${THIS}-02`, 900)).id;
	});

	it("are offered after Save, ticked, and Add files only the ticked ones into the new category", async () => {
		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(saved.html).toContain("Pet Care is made.");
		expect(saved.html).toContain("These might belong too:");
		expect(saved.html).toMatch(
			new RegExp(`name="ids" value="${first}" checked`),
		);
		expect(saved.html).toMatch(
			new RegExp(`name="ids" value="${second}" checked`),
		);
		expect(saved.html).toContain(
			'Add <span class="tabular-nums">2</span> to Pet Care</button>',
		);
		expect(addButtonTag(saved.html)).toBeDefined();
		expect(addButtonTag(saved.html)).not.toContain("tabular-nums");
		expect(saved.html).toContain("Same merchant as");
		// The panel posts the name its rows were matched by, so Add can check the category still has it.
		expect(saved.html).toContain('name="category_name" value="Pet Care"');

		const made = await categoryNamed("Pet Care");

		const { res, html } = await post(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("HX-Trigger")).toContain(
			"Set 1 transaction to Pet Care.",
		);
		expect(html).not.toContain("These might belong too:");
		expect(await filedAs(first)).toEqual({
			categoryId: made?.id,
			source: "user",
		});
		expect((await filedAs(second))?.categoryId).toBeNull();
	});

	it("redraw the Add count as the ticks change", async () => {
		await env.DB.prepare(
			"INSERT INTO categories (name, icon, color, sort_order) VALUES ('Pet Care', 'tag', 'cat-plum', 99)",
		).run();
		const made = await categoryNamed("Pet Care");

		const none = await post(`/transactions/${bakery}/likely/count`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
		});

		expect(none.html).toContain("Add to Pet Care");
		expect(none.html).toMatch(/<button[^>]*disabled[^>]*>Add to Pet Care/);

		const one = await post(`/transactions/${bakery}/likely/count`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		expect(one.html).toContain(
			'Add <span class="tabular-nums">1</span> to Pet Care</button>',
		);
		expect(addButtonTag(one.html)).not.toContain("tabular-nums");
	});

	it("count a ticked row the six shown no longer include, as Add files it", async () => {
		await env.DB.prepare(
			"INSERT INTO categories (name, icon, color, sort_order) VALUES ('Pet Care', 'tag', 'cat-plum', 99)",
		).run();
		const made = await categoryNamed("Pet Care");

		// Last month's charge ranks below every same-merchant row this month, so seven newer rows push it past the six.
		const older = present(
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name) VALUES (1, ?, 1500, 'SQ *LOCAL BAKERY 4432') RETURNING id",
			)
				.bind(`${LAST}-20`)
				.first<{ id: number }>(),
		).id;

		for (let day = 3; day <= 9; day++)
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name) VALUES (1, ?, 1000, 'SQ *LOCAL BAKERY 4432')",
			)
				.bind(`${THIS}-0${day}`)
				.run();

		const count = await post(`/transactions/${bakery}/likely/count`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(older),
		});

		expect(count.html).toContain(
			'Add <span class="tabular-nums">1</span> to Pet Care</button>',
		);
		expect(addButtonTag(count.html)).not.toContain("tabular-nums");
		expect(count.html).not.toContain("Add to Pet Care");
	});

	it("say nothing moved when a ticked row was categorized since the panel opened", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare(
			"UPDATE transactions SET category_id = ?, category_source = 'user' WHERE id = ?",
		)
			.bind(GROCERIES, first)
			.run();

		const { res } = await post(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		const trigger = JSON.parse(res.headers.get("HX-Trigger") ?? "{}");
		expect(trigger.toast.message).toBe(
			"Nothing moved: those transactions changed since the panel opened.",
		);
		expect(trigger.announce).toBe(
			"Nothing moved: those transactions changed since the panel opened.",
		);
		expect(await filedAs(first)).toEqual({
			categoryId: GROCERIES,
			source: "user",
		});
	});

	it("tie each row's reason to its checkbox, so a screen reader reads both", async () => {
		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		const described = saved.html.match(
			new RegExp(`name="ids" value="${first}"[^>]*aria-describedby="([^"]+)"`),
		)?.[1];

		expect(described).toBeTruthy();
		const reason = saved.html.indexOf(`id="${described}"`);
		expect(reason).toBeGreaterThan(-1);
		expect(saved.html.slice(reason, reason + 200)).toContain(
			"Same merchant as",
		);
	});

	it("name each row as the list does, with a guessed name marked as a guess", async () => {
		await seedMerchant(env.DB, {
			key: "SQ *LOCAL BAKERY 4432",
			status: "pending",
			names: ["Bakery Co"],
		});

		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(saved.html).toContain("Select Bakery Co (suggested name),");
	});

	it("show the year of a saved date from an earlier year", async () => {
		const prior = Number(TODAY.slice(0, 4)) - 1;
		await env.DB.prepare("UPDATE transactions SET date = ? WHERE id = ?")
			.bind(`${prior}-12-31`, bakery)
			.run();

		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(saved.html).toContain(`Same merchant as Dec 31, ${prior} (`);
	});

	it("show a guess with the Maybe chip the list shows, not the plain Needs category tag", async () => {
		const suggestion = present(
			await env.DB.prepare(
				"INSERT INTO category_suggestions (name, status) VALUES ('Pet Care', 'pending') RETURNING id",
			).first<{ id: number }>(),
		).id;

		const guess = present(
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name, category_suggestion_id) VALUES (1, ?, 2000, 'SQ *CORNER PETS', ?) RETURNING id",
			)
				.bind(`${THIS}-03`, suggestion)
				.first<{ id: number }>(),
		).id;

		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		const row = rowHtml(saved.html, guess);
		expect(row).toContain("Maybe new: Pet Care");
		expect(row).not.toContain("Needs category");
	});

	it("show a likely purchase's refunds in its caption, as the list does", async () => {
		await env.DB.prepare(
			"INSERT INTO transactions (account_id, date, amount_cents, raw_name, refund_of_id, credit_reviewed) VALUES (1, ?, -500, 'SQ *LOCAL BAKERY 4432', ?, 1)",
		)
			.bind(`${THIS}-05`, first)
			.run();

		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(rowHtml(saved.html, first)).toContain("$5.00 refunded");
	});

	it("show a likely refund's purchase date, as the list does", async () => {
		// The refund names a purchase that is excluded: a refund follows its purchase only while the purchase counts,
		// so this one still needs a category and is offered.
		await env.DB.prepare("UPDATE transactions SET excluded = 1 WHERE id = ?")
			.bind(first)
			.run();

		const refund = present(
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name, refund_of_id, credit_reviewed) VALUES (1, ?, -500, 'SQ *LOCAL BAKERY 4432', ?, 1) RETURNING id",
			)
				.bind(`${THIS}-05`, first)
				.first<{ id: number }>(),
		).id;

		const saved = await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(rowHtml(saved.html, refund)).toContain(
			`Refund for ${shortDay(`${THIS}-01`, `${THIS}-05`)}`,
		);
	});

	it.each([
		{ details: "off", shows: false },
		{ details: "on", shows: true },
	])(
		"hide a guessed note while details are $details, as the list does",
		async ({ details, shows }) => {
			const guessed = present(
				await env.DB.prepare(
					"INSERT INTO transactions (account_id, date, amount_cents, raw_name, note, note_guessed, note_state) VALUES (1, ?, 1500, 'SQ *LOCAL BAKERY 4432', 'Birthday cake', 1, 'guessed') RETURNING id",
				)
					.bind(`${THIS}-04`)
					.first<{ id: number }>(),
			).id;

			await env.DB.prepare(
				"INSERT OR REPLACE INTO household_settings (key, value) VALUES ('ai_details', ?)",
			)
				.bind(details)
				.run();

			const saved = await post(
				`/transactions/${bakery}`,
				saveFields({ category: "new", new_category_name: "Pet Care" }),
			);

			const row = rowHtml(saved.html, guessed);

			if (shows) {
				expect(row).toContain("Birthday cake");
				expect(row).toContain("decoration-dashed");
				expect(row).toContain("Tally&#39;s guess:");
			} else {
				expect(row).not.toContain("Birthday cake");
				expect(row).not.toContain("decoration-dashed");
				expect(row).not.toContain("Tally&#39;s guess:");
			}
		},
	);

	it("name the date and amount a cash entry was saved with in the reason, not the ones it had", async () => {
		// A cash entry has no merchant name, so it is the same merchant as the bakery's bank rows by its raw name.
		const entry = present(
			await env.DB.prepare(
				"INSERT INTO transactions (account_id, date, amount_cents, raw_name) VALUES ((SELECT id FROM accounts WHERE type = 'cash'), ?, 2000, 'SQ *LOCAL BAKERY 4432') RETURNING id",
			)
				.bind(`${LAST}-15`)
				.first<{ id: number }>(),
		).id;

		const saved = await post(
			`/transactions/${entry}`,
			saveFields({
				date: TODAY,
				amount: "25.00",
				category: "new",
				new_category_name: "Pet Care",
			}),
		);

		expect(saved.res.status).toBe(200);
		expect(saved.html).toContain(
			`Same merchant as ${shortDay(TODAY, TODAY)} ($25.00)`,
		);
		expect(saved.html).not.toContain(
			`Same merchant as ${shortDay(`${LAST}-15`, TODAY)}`,
		);
	});

	it("with JavaScript off, a new category draws the likely panel as a page, without a toast", async () => {
		const saved = await postWithoutJs(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(saved.res.status).toBe(200);
		expect(saved.res.headers.get("HX-Trigger")).toBeNull();
		expect(saved.html).toContain("Pet Care is made.");
		expect(saved.html).toContain(`action="/transactions/${bakery}/likely"`);
		expect(saved.html).toMatch(
			new RegExp(`name="ids" value="${first}" checked`),
		);
	});

	it("with JavaScript off, the panel's backdrop and Not now both go back to the saved row", async () => {
		const saved = await postWithoutJs(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		const back = `/transactions?focus=${bakery}`;
		expect(saved.html.match(/<a href="([^"]*)" aria-label="Close"/)?.[1]).toBe(
			back,
		);
		expect(saved.html.split(`href="${back}"`).length - 1).toBe(2);
	});

	it("with JavaScript off and nothing likely, a new category answers 303 back", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET category_id = ?, category_source = 'user' WHERE raw_name = 'SQ *LOCAL BAKERY 4432' AND id <> ?",
		)
			.bind(GROCERIES, bakery)
			.run();

		const saved = await postWithoutJs(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);

		expect(saved.res.status).toBe(303);
		expect(saved.res.headers.get("location")).toBe("/transactions");
	});

	it("with the new category archived since the panel opened, Add moves nothing and says so", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare("UPDATE categories SET archived = 1 WHERE id = ?")
			.bind(made?.id)
			.run();

		const { res } = await post(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		const message =
			"Nothing moved: those transactions changed since the panel opened.";

		expect(res.status).toBe(200);
		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toEqual({
			toast: { message, type: "info" },
			announce: message,
		});
		expect(res.headers.get("HX-Push-Url")).toBe("/transactions");
		expect(await filedAs(first)).toEqual({ categoryId: null, source: null });
	});

	it("with the new category archived since the panel opened, a save without JavaScript goes back", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare("UPDATE categories SET archived = 1 WHERE id = ?")
			.bind(made?.id)
			.run();

		const { res } = await postWithoutJs(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		expect(res.status).toBe(303);
		expect(res.headers.get("location")).toBe("/transactions");
		expect(await filedAs(first)).toEqual({ categoryId: null, source: null });
	});

	it("with the new category renamed since the panel opened, Add moves nothing and says so", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare(
			"UPDATE categories SET name = 'Vet Visits', name_key = 'vet visits' WHERE id = ?",
		)
			.bind(made?.id)
			.run();

		const { res } = await post(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		const message =
			"Nothing moved: those transactions changed since the panel opened.";

		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toEqual({
			toast: { message, type: "info" },
			announce: message,
		});
		expect(await filedAs(first)).toEqual({ categoryId: null, source: null });
	});

	it("with the new category's capitals changed since the panel opened, Add files the rows and names it as stored", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare(
			"UPDATE categories SET name = 'PET CARE', name_key = 'pet care' WHERE id = ?",
		)
			.bind(made?.id)
			.run();

		const { res } = await post(`/transactions/${bakery}/likely`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		expect(res.headers.get("HX-Trigger")).toContain(
			"Set 1 transaction to PET CARE.",
		);
		expect(await filedAs(first)).toEqual({
			categoryId: made?.id,
			source: "user",
		});
	});

	it("with the new category renamed since the panel opened, the Add count says nothing would move", async () => {
		await post(
			`/transactions/${bakery}`,
			saveFields({ category: "new", new_category_name: "Pet Care" }),
		);
		const made = await categoryNamed("Pet Care");
		await env.DB.prepare(
			"UPDATE categories SET name = 'Vet Visits', name_key = 'vet visits' WHERE id = ?",
		)
			.bind(made?.id)
			.run();

		const count = await post(`/transactions/${bakery}/likely/count`, {
			back: "/transactions",
			category: String(made?.id),
			category_name: "Pet Care",
			ids: String(first),
		});

		expect(count.html).toMatch(/<button[^>]*disabled[^>]*>Add to Vet Visits/);
	});
});

describe("a one-off name with a New category, on a row Jev categorized", () => {
	/**
	 * The edit panel posted the way a browser with JavaScript posts it, with Jev's key bound so the route asks
	 * Jev whether it answers categories. Work queued after the answer is awaited here, so the test sees it finished.
	 */
	async function saveWithJev(id: number, fields: Record<string, string>) {
		const queued: Promise<unknown>[] = [];

		const response = await transactions.request(
			`/transactions/${id}`,
			{
				method: "POST",
				headers: {
					"HX-Request": "true",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams(fields).toString(),
			},
			{ ...env, JEV_API_KEY: "jev-key" },
			{
				waitUntil: (work: Promise<unknown>) => {
					queued.push(work);
				},
				passThroughOnException() {},
				props: {},
			},
		);

		await Promise.all(queued);

		return response;
	}

	beforeEach(async () => {
		// Jev filed the bakery row in Groceries, so a one-off name asks Jev again unless the save files it elsewhere.
		await env.DB.prepare(
			"UPDATE transactions SET category_id = ?, category_source = 'jev', category_confidence = 0.95 WHERE id = ?",
		)
			.bind(GROCERIES, bakery)
			.run();
		// Nothing here may reach the network: a Jev call would fail the test.
		vi.stubGlobal("fetch", async () => {
			throw new Error("the test makes no network call");
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("announces the category the save made, not that Tally guesses it again, and files the row in it with its own name", async () => {
		const response = await saveWithJev(
			bakery,
			saveFields({
				merchant: "Grandma's birthday cake",
				name_pick: "own",
				name_scope: "one",
				category: "new",
				new_category_name: "Birthdays",
			}),
		);

		const made = await categoryNamed("Birthdays");
		expect(response.status).toBe(200);
		expect(
			JSON.parse(response.headers.get("HX-Trigger") ?? "{}").announce,
		).toBe("Saved. Grandma's birthday cake is now Birthdays.");
		expect(await filedAs(bakery)).toEqual({
			categoryId: made?.id,
			source: "user",
		});
		expect(
			(
				await env.DB.prepare(
					"SELECT own_name AS ownName FROM transactions WHERE id = ?",
				)
					.bind(bakery)
					.first<{ ownName: string | null }>()
			)?.ownName,
		).toBe("Grandma's birthday cake");
	});
});
