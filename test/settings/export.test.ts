import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TIME_ZONE, todayIn } from "../../src/dates";
import { resetDemo } from "../../src/demo/reset";

const BASE = "http://tally.test";

/** A value the export writes for one column: text, a whole number or a decimal, or null. */
type Cell = string | number | null;

/** One exported row: its columns by name. */
type Row = Record<string, Cell>;

/** The JSON export: a list of rows per table, plus the file's version and time (both scalar). */
type ExportJson = Record<string, Cell | Row[]>;

/** The rows of one table in the JSON export; throws when the table is not a list. */
function rowsOf(data: ExportJson, table: string): Row[] {
	const rows = data[table];

	if (!Array.isArray(rows)) throw new Error(`expected ${table} to be a list`);

	return rows;
}

beforeEach(async () => {
	await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));
});

describe("data exports", () => {
	it("includes category suggestion decisions and transaction links in the JSON export", async () => {
		await env.DB.prepare(
			"INSERT INTO category_suggestions (name,status) VALUES ('Pet Care','dismissed')",
		).run();

		const suggestion = await env.DB.prepare(
			"SELECT id FROM category_suggestions WHERE name='Pet Care'",
		).first<{ id: number }>();

		await env.DB.prepare(
			"UPDATE transactions SET jev_none_fit=1,category_suggestion_id=? WHERE id=1",
		)
			.bind(suggestion?.id)
			.run();

		const data: { category_suggestions: Row[]; transactions: Row[] } = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).json();

		expect(data.category_suggestions).toContainEqual(
			expect.objectContaining({ name: "Pet Care", status: "dismissed" }),
		);
		expect(data.transactions[0]).toMatchObject({
			jev_none_fit: 1,
			category_suggestion_id: suggestion?.id,
		});
	});

	it("includes income and credit review decisions in the JSON transaction export", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET income_source = 'jev', credit_reviewed = 0, credit_reviewed_by = NULL, income_confidence = 0.71, transfer_confidence = 0.62 WHERE id = 1",
		).run();

		const response = await exports.default.fetch(
			`${BASE}/settings/export/tally.json`,
		);

		const data: { transactions: Row[] } = await response.json();

		expect(data.transactions[0]).toMatchObject({
			income_source: "jev",
			income_confidence: 0.71,
			transfer_confidence: 0.62,
			credit_reviewed: 0,
			credit_reviewed_by: null,
		});
	});
	it("reports transaction columns omitted from the JSON export", async () => {
		const columns = await env.DB.prepare(
			"PRAGMA table_info(transactions)",
		).all<{ name: string }>();

		const data: { transactions: Row[] } = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).json();

		const exported = new Set(Object.keys(data.transactions[0] ?? {}));
		expect(
			columns.results
				.map(({ name }) => name)
				.filter((name) => !exported.has(name)),
		).toEqual(["entry_key"]);
	});

	it("includes Plaid's merchant name and the pending flag in the JSON transaction export", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET merchant_name = 'Target', pending = 1 WHERE id = 1",
		).run();

		const data: { transactions: Row[] } = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).json();

		expect(data.transactions[0]).toMatchObject({
			merchant_name: "Target",
			pending: 1,
		});
	});

	it("shows a merchant's chosen name beside every raw name that shares its merchant name in the CSV", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"UPDATE transactions SET raw_name = 'ZETA MART 1234', merchant_name = 'Zeta Mart' WHERE id = 1",
			),
			env.DB.prepare(
				"UPDATE transactions SET raw_name = 'ZETA MART 5678', merchant_name = 'Zeta Mart' WHERE id = 2",
			),
			env.DB.prepare(
				"INSERT INTO merchants (raw_name, display_name) VALUES ('Zeta Mart', 'Zeta Stores')",
			),
		]);

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		expect(csv).toMatch(/ZETA MART 1234,Zeta Stores,/);
		expect(csv).toMatch(/ZETA MART 5678,Zeta Stores,/);
	});

	it("gives the CSV an own_name column right after merchant: the name a person gave that one transaction, empty otherwise", async () => {
		await env.DB.prepare("UPDATE transactions SET raw_name = ? WHERE id = 1")
			.bind("AMAZON MKTPL*2K4")
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name) VALUES (?, ?)",
		)
			.bind("AMAZON MKTPL*2K4", "Amazon")
			.run();
		await env.DB.prepare("UPDATE transactions SET own_name = ? WHERE id = 1")
			.bind("Dog bed")
			.run();

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		const [header = "", ...rows] = csv.split("\r\n");

		expect(header).toBe(
			"date,bank name,merchant,own_name,amount (USD; positive = money out),category,excluded,kind,for,note,account",
		);
		expect(csv).toMatch(/,AMAZON MKTPL\*2K4,Amazon,Dog bed,/);
		expect(rows.filter((row) => row.includes("Dog bed"))).toHaveLength(1);
	});

	it("neutralizes formulas in CSV text fields without changing numeric amounts", async () => {
		await env.DB.prepare("UPDATE accounts SET name = ? WHERE id = 1")
			.bind("@checking")
			.run();
		await env.DB.prepare("UPDATE categories SET name = ? WHERE id = 1")
			.bind("\rcategory")
			.run();
		await env.DB.prepare(
			"UPDATE transactions SET raw_name = ?, amount_cents = -1234, category_id = 1, note = ? WHERE id = 1",
		)
			.bind("=bank", "\tnote")
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name) VALUES (?, ?)",
		)
			.bind("=bank", "+merchant")
			.run();
		await env.DB.prepare("UPDATE transactions SET raw_name = ? WHERE id = 2")
			.bind("-bank")
			.run();

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		expect(csv).toContain("'=bank");
		expect(csv).toContain("'+merchant");
		expect(csv).toContain("'-bank");
		expect(csv).toContain("'\rcategory");
		expect(csv).toContain("'\tnote");
		expect(csv).toContain("'@checking");
		expect(csv).toContain(",-12.34,");
		expect(csv).not.toContain(",'-12.34,");
	});

	it("exports split children but not their parent transaction", async () => {
		await env.DB.prepare(
			`INSERT INTO transactions (id, account_id, date, amount_cents, raw_name, is_split, parent_id)
			 VALUES (9001, 1, '2026-09-20', 3000, 'SPLIT PARENT', 1, NULL),
			        (9002, 1, '2026-09-20', 3000, 'SPLIT CHILD', 0, 9001)`,
		).run();

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		expect(csv).not.toContain("SPLIT PARENT");
		expect(csv).toContain("SPLIT CHILD");
	});

	it("own_name is the name a person gave that row, so a split part without one of its own leaves it empty; merchant still says the store", async () => {
		await env.DB.prepare(
			`INSERT INTO transactions (id, account_id, date, amount_cents, raw_name, is_split, parent_id, own_name)
			 VALUES (9011, 1, '2026-09-20', 3000, 'SPLIT PURCHASE PARENT', 1, NULL, 'Dog bed'),
			        (9012, 1, '2026-09-20', 1000, 'SPLIT PART PLAIN', 0, 9011, NULL),
			        (9013, 1, '2026-09-20', 2000, 'SPLIT PART NAMED', 0, 9011, 'Cat food')`,
		).run();

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		const row = (raw: string) =>
			csv.split("\r\n").find((line) => line.includes(raw)) ?? "";

		expect(csv).not.toContain("SPLIT PURCHASE PARENT");
		// The parent's name is not this part's own name (decision 79), so the column is empty for it.
		expect(row("SPLIT PART PLAIN").split(",")[3]).toBe("");
		expect(row("SPLIT PART NAMED").split(",")[3]).toBe("Cat food");
	});

	it("downloads RFC 4180 CSV with dollar amounts in Plaid's sign convention", async () => {
		await env.DB.prepare(
			"UPDATE transactions SET raw_name = ?, amount_cents = 12345, note = ? WHERE id = 1",
		)
			.bind('BANK, "NAME"', "first line\nsecond line")
			.run();
		await env.DB.prepare(
			"INSERT INTO merchants (raw_name, display_name) VALUES (?, ?)",
		)
			.bind('BANK, "NAME"', 'Shown, "merchant"')
			.run();

		const res = await exports.default.fetch(
			`${BASE}/settings/export/transactions.csv`,
		);

		const csv = await res.text();

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/csv");
		expect(res.headers.get("content-disposition")).toBe(
			`attachment; filename="tally-transactions-${todayIn(DEFAULT_TIME_ZONE)}.csv"`,
		);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(csv).toContain("amount (USD; positive = money out)");
		expect(csv).toContain('"BANK, ""NAME"""');
		expect(csv).toContain('"Shown, ""merchant"""');
		expect(csv).toContain('"first line\nsecond line"');
		expect(csv).toContain("123.45");
		expect(csv).toMatch(/\r\n/);
	});

	it("includes each kept Maybe name with its transaction, its time and categories key, and never its claim token", async () => {
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO maybe_names (transaction_id, name, claim, categories_key, created_at) VALUES (1, 'Pet Supplies', 'claim-token-one', 'abcdef0123456789', '2026-11-01 09:00:00')",
			),
			env.DB.prepare(
				"INSERT INTO maybe_names (transaction_id, name, claim, categories_key, created_at) VALUES (2, NULL, 'claim-token-two', NULL, '2026-11-01 09:05:00')",
			),
		]);

		const text = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).text();

		const data: { maybe_names: Row[] } = JSON.parse(text);

		expect(data.maybe_names).toHaveLength(2);
		expect(data.maybe_names).toEqual(
			expect.arrayContaining([
				{
					transaction_id: 1,
					name: "Pet Supplies",
					created_at: "2026-11-01 09:00:00",
					categories_key: "abcdef0123456789",
				},
				{
					transaction_id: 2,
					name: null,
					created_at: "2026-11-01 09:05:00",
					categories_key: null,
				},
			]),
		);
		expect(text).not.toContain("claim-token");
	});

	it("includes every specified table while exposing only safe bank and document fields", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email, session_issued_at) VALUES ('person@example.com', 1)",
		).run();
		await env.DB.prepare(
			"INSERT INTO never_suggest_rules (merchant_key, kind, decided_on) VALUES ('VENMO', 'income', '2026-10-03')",
		).run();
		await env.DB.prepare(
			"INSERT INTO savings_goal_amounts (effective_month, amount_cents) VALUES ('2026-10', 50000)",
		).run();
		await env.DB.prepare(
			"INSERT INTO merchant_name_failures (raw_name, failed_at) VALUES ('FAILED SHOP', '2026-10-01 09:25:00')",
		).run();
		await env.DB.batch([
			env.DB.prepare("DELETE FROM bill_payments"),
			env.DB.prepare("DELETE FROM bills"),
		]);
		const secret = "never-export-this-token";
		await env.DB.prepare(
			"UPDATE plaid_items SET access_token_encrypted = ? WHERE id = 1",
		)
			.bind(secret)
			.run();
		await env.DB.prepare(
			"INSERT INTO documents (r2_key, filename, size_bytes, uploaded_by, uploaded_at, note) VALUES ('secret-key', 'statement.pdf', 42, 'person@example.com', '2026-09-12 10:30:00', 'private')",
		).run();
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO balance_history (account_id, date, balance_cents) VALUES (1, '2020-01-01', 12345)",
			),
			env.DB.prepare(
				"INSERT INTO bills (id, name, amount_cents, due_day, frequency, merchant_raw_name, added_on) VALUES (1, 'Internet', 5000, 1, 'monthly', 'ISP', '2026-09-01')",
			),
			env.DB.prepare(
				"INSERT INTO bill_amounts (bill_id, effective_month, amount_cents) VALUES (1, '2026-09', 5000)",
			),
			env.DB.prepare(
				"INSERT INTO bill_payments (id, bill_id, period, transaction_id, matched_by, status) VALUES (1, 1, '2026-09', 1, 'user', 'linked')",
			),
			env.DB.prepare(
				"INSERT INTO category_archive_periods (category_id, archived_on, restored_on) VALUES (1, '2026-08-20', '2026-10-05')",
			),
		]);
		await env.DB.prepare(
			"INSERT INTO category_suggestions(name,status) VALUES('Archived idea','dismissed')",
		).run();

		const res = await exports.default.fetch(
			`${BASE}/settings/export/tally.json`,
		);

		const body = await res.text();
		const data: ExportJson = JSON.parse(body);

		expect(res.headers.get("content-type")).toContain("application/json");
		expect(res.headers.get("content-disposition")).toBe(
			`attachment; filename="tally-${todayIn(DEFAULT_TIME_ZONE)}.json"`,
		);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(data).toHaveProperty("schema_version", 1);
		expect(data).toHaveProperty("exported_at");

		for (const table of [
			"categories",
			"category_archive_periods",
			"category_suggestions",
			"budget_amounts",
			"savings_goal_amounts",
			"merchants",
			"merchant_name_failures",
			"accounts",
			"balance_history",
			"transactions",
			"bills",
			"bill_amounts",
			"bill_payments",
			"plaid_items",
			"documents",
			"household_settings",
			"household_members",
			"household_people",
			"never_suggest_rules",
			"maybe_names",
		]) {
			expect(data[table], table).toBeInstanceOf(Array);
		}

		const exportedColumns = {
			categories: [
				"archived",
				"archived_on",
				"color",
				"icon",
				"id",
				"name",
				"sort_order",
			],
			category_suggestions: [
				"created_at",
				"decided_at",
				"id",
				"name",
				"status",
			],
			category_archive_periods: ["archived_on", "category_id", "restored_on"],
			budget_amounts: ["amount_cents", "category_id", "effective_month"],
			bill_amounts: ["amount_cents", "bill_id", "effective_month"],
			savings_goal_amounts: ["amount_cents", "effective_month"],
			merchants: [
				"default_category_id",
				"display_name",
				"names_asked",
				"raw_name",
				"suggestion_status",
				"not_a_bill",
			],
			merchant_suggested_names: ["merchant_key", "name", "position"],
			merchant_name_failures: ["failed_at", "raw_name"],
			accounts: [
				"balance_cents",
				"balance_on",
				"bank",
				"bank_disconnected",
				"counted_from",
				"id",
				"is_liability",
				"mask",
				"name",
				"plaid_account_id",
				"plaid_item_id",
				"removed_at",
				"subtype",
				"type",
				"updated_at",
				"uploaded_on",
			],
			balance_history: ["account_id", "balance_cents", "date"],
			transactions: [
				"account_id",
				"amount_cents",
				"apple_category",
				"category_confidence",
				"category_id",
				"category_source",
				"category_suggestion_id",
				"details_asked",
				"credit_reviewed",
				"credit_reviewed_by",
				"date",
				"excluded",
				"excluded_source",
				"flag_income",
				"flag_reimbursement",
				"flag_transfer",
				"id",
				"income_confidence",
				"income_source",
				"is_split",
				"jev_category_id",
				"jev_failed_at",
				"jev_attempts",
				"jev_none_fit",
				"jev_mixed",
				"jev_also_category_id",
				"merchant_name",
				"note",
				"note_guessed",
				"note_tried_at",
				"note_failed_at",
				"note_dismissed",
				"note_worth_writing",
				"note_state",
				"kind",
				"kind_guessed",
				"kind_cleared",
				"for_person_id",
				"for_person_guessed",
				"own_name",
				"for_person_cleared",
				"income_maybe_declined",
				"transfer_maybe_declined",
				"parent_id",
				"pending",
				"plaid_category",
				"plaid_detailed_category",
				"plaid_transaction_id",
				"raw_name",
				"refund_of_id",
				"refund_unlinked_purchase_date",
				"split_removed_bills",
				"split_removed_from_cents",
				"transfer_confidence",
				"updated_at",
				"updated_by",
				"upload_key",
				"upload_twin",
			],
			bills: [
				"active",
				"added_on",
				"amount_cents",
				"anchor_month",
				"anchor_date",
				"category_id",
				"due_day",
				"frequency",
				"id",
				"merchant_raw_name",
				"merchant_raw_text",
				"name",
			],
			bill_payments: [
				"bill_id",
				"created_at",
				"id",
				"matched_by",
				"period",
				"status",
				"transaction_id",
			],
			plaid_items: ["institution_name", "status"],
			documents: ["filename", "uploaded_at"],
			household_settings: ["key", "value"],
			household_members: [
				"email",
				"first_seen_at",
				"last_seen_at",
				"session_issued_at",
				"removed_at",
				"home_seen_at",
			],
			household_people: ["id", "name"],
			never_suggest_rules: [
				"created_at",
				"decided_on",
				"id",
				"kind",
				"merchant_key",
			],
		} as const;

		for (const [table, columns] of Object.entries(exportedColumns)) {
			expect(Object.keys(rowsOf(data, table)[0] ?? {}).sort(), table).toEqual(
				[...columns].sort(),
			);
		}

		expect(rowsOf(data, "bills")[0]).toMatchObject({
			id: 1,
			added_on: "2026-09-01",
		});
		expect(rowsOf(data, "documents")[0]).toEqual({
			filename: "statement.pdf",
			uploaded_at: "2026-09-12 10:30:00",
		});
		expect(data.household_settings).toEqual([
			{ key: "time_zone", value: "America/New_York" },
		]);
		expect(body).not.toContain(secret);
		expect(body).not.toContain("access_token_encrypted");
		expect(body).not.toContain("sync_cursor");
		expect(body).not.toContain("secret-key");
	});

	it("leaves each device's push subscription out of the download: its endpoint and keys never appear (decision 149)", async () => {
		await env.DB.prepare(
			"INSERT INTO push_subscriptions (member_email, endpoint, p256dh, auth) VALUES ('dana@example.com', 'https://push.example.test/send/never-export-this-endpoint', 'p256dh-never-export', 'auth-never-export')",
		).run();

		const response = await exports.default.fetch(
			`${BASE}/settings/export/tally.json`,
		);

		const body = await response.text();
		const data: ExportJson = JSON.parse(body);
		expect(data).not.toHaveProperty("push_subscriptions");
		expect(body).not.toContain("push_subscriptions");
		expect(body).not.toContain("never-export-this-endpoint");
		expect(body).not.toContain("p256dh-never-export");
		expect(body).not.toContain("auth-never-export");
	});

	it("exports each Maybe answer's kind, confidence, answer and day, and no transaction (decision 155)", async () => {
		await env.DB.prepare(
			"INSERT INTO maybe_answers (kind, confidence, answer, household_day) VALUES ('transfer', 0.5, 'yes', '2026-10-03')",
		).run();

		const body = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).text();

		const data: ExportJson = JSON.parse(body);
		expect(data.maybe_answers).toEqual([
			{
				id: 1,
				kind: "transfer",
				confidence: 0.5,
				answer: "yes",
				household_day: "2026-10-03",
				created_at: expect.any(String),
				with_line: 0,
			},
		]);
	});

	it("links both downloads from the Your data section", async () => {
		const html = await (
			await exports.default.fetch(`${BASE}/settings/data`)
		).text();

		expect(html).toContain("Your data");
		expect(html).toContain(
			"Everything Tally has stored, to keep or open elsewhere. Bank logins are never included.",
		);
		expect(html).toMatch(
			/<a href="\/settings\/export\/transactions\.csv"[^>]*>Download transactions \(CSV\)<\/a>/,
		);
		expect(html).toMatch(
			/<a href="\/settings\/export\/tally\.json"[^>]*>Download everything \(JSON\)<\/a>/,
		);
	});

	it("exports transaction details and named people in JSON and CSV, including removed people as no one", async () => {
		const person = await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Kids') RETURNING id",
		).first<{ id: number }>();

		await env.DB.prepare(
			"UPDATE transactions SET note = 'Soccer shoes', note_guessed = 1, note_state = 'guessed', kind = 'one_off', kind_guessed = 1, for_person_id = ?, for_person_guessed = 1, details_asked = 1, note_tried_at = '2026-10-06 09:00:00' WHERE id = 1",
		)
			.bind(person?.id)
			.run();

		const json: {
			transactions: Row[];
			household_people: { id: number; name: string }[];
		} = await (
			await exports.default.fetch(`${BASE}/settings/export/tally.json`)
		).json();

		expect(json.household_people).toContainEqual({
			id: person?.id,
			name: "Kids",
		});
		expect(json.transactions.find((row) => row.id === 1)).toMatchObject({
			note: "Soccer shoes",
			note_guessed: 1,
			details_asked: 1,
			note_tried_at: "2026-10-06 09:00:00",
			note_dismissed: 0,
			kind: "one_off",
			kind_guessed: 1,
			for_person_id: person?.id,
			for_person_guessed: 1,
		});

		const csv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		expect(csv).toContain("kind,for,note");
		expect(csv).toContain("One-off,Kids,Soccer shoes");

		await env.DB.prepare("DELETE FROM household_people WHERE id = ?")
			.bind(person?.id)
			.run();

		const removedCsv = await (
			await exports.default.fetch(`${BASE}/settings/export/transactions.csv`)
		).text();

		expect(removedCsv).toContain("One-off,no one,Soccer shoes");
	});

	it("exports a disconnected bank's status as disconnected", async () => {
		await env.DB.prepare(
			"UPDATE plaid_items SET disconnected_at = datetime('now') WHERE id = 1",
		).run();

		const response = await exports.default.fetch(
			`${BASE}/settings/export/tally.json`,
		);

		const data: {
			plaid_items: { status: string }[];
		} = await response.json();

		expect(data.plaid_items[0]?.status).toBe("disconnected");
	});

	it("marks the accounts of a disconnected bank, so kept balances can be told apart", async () => {
		await env.DB.prepare(
			"UPDATE plaid_items SET disconnected_at = datetime('now') WHERE id = 1",
		).run();

		const response = await exports.default.fetch(
			`${BASE}/settings/export/tally.json`,
		);

		const data: {
			accounts: {
				plaid_item_id: number;
				bank: string;
				bank_disconnected: number;
			}[];
		} = await response.json();

		const first = data.accounts.find((a) => a.plaid_item_id === 1);
		const other = data.accounts.find((a) => a.plaid_item_id !== 1);
		expect(first?.bank_disconnected).toBe(1);
		expect(first?.bank).toEqual(expect.any(String));

		if (other) expect(other.bank_disconnected).toBe(0);
	});

	it("names Apple Card as an uploaded card's bank, which can't be disconnected, and leaves Plaid's accounts as they were (spec §8.10)", async () => {
		type ExportedAccount = {
			plaid_item_id: number | null;
			subtype: string | null;
			bank: string | null;
			bank_disconnected: number | null;
		};

		const accounts = async (): Promise<ExportedAccount[]> => {
			const data: { accounts: ExportedAccount[] } = await (
				await exports.default.fetch(`${BASE}/settings/export/tally.json`)
			).json();

			return data.accounts;
		};

		const plaidBefore = (await accounts()).find((a) => a.plaid_item_id === 1);
		// Inserted as import.ts does: no plaid_item_id, so the bank comes from the card's own name.
		await env.DB.prepare(
			"INSERT INTO accounts (name, type, subtype, is_liability) VALUES ('Apple Card', 'credit', 'apple_card', 1)",
		).run();
		const afterInsert = await accounts();
		expect(afterInsert.find((a) => a.plaid_item_id === 1)).toEqual(plaidBefore);
		expect(afterInsert.find((a) => a.subtype === "apple_card")).toMatchObject({
			bank: "Apple Card",
			bank_disconnected: 0,
		});

		await env.DB.prepare(
			"UPDATE plaid_items SET disconnected_at = datetime('now') WHERE id = 1",
		).run();
		const afterDisconnect = await accounts();
		expect(afterDisconnect.find((a) => a.plaid_item_id === 1)).toMatchObject({
			bank: plaidBefore?.bank,
			bank_disconnected: 1,
		});
		expect(
			afterDisconnect.find((a) => a.subtype === "apple_card"),
		).toMatchObject({ bank: "Apple Card", bank_disconnected: 0 });
	});
});
