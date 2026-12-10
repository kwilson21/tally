import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TIME_ZONE, todayIn } from "../../src/dates";
import { resetDemo } from "../../src/demo/reset";
import { transactions } from "../../src/routes/transactions";
import {
	cashDeleteUndoExpiresInMs,
	holdCashDelete,
	restoreCashDelete,
} from "../../src/transactions/cash-undo";
import { isMethod } from "../helpers/present";

const BASE = "http://tally.test";

const request = async (path: string, init?: RequestInit) => {
	const res = await exports.default.fetch(BASE + path, init);

	return { res, html: await res.text() };
};

type Row = Record<string, string | number | null>;

type Json = string | number | boolean | null | Json[] | JsonObject;

type JsonObject = { [key: string]: Json };

function isJsonObject(value: Json | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: Json | undefined): value is string {
	return typeof value === "string";
}

function rowOf(row: Row | null): Row {
	if (!row) throw new Error("row missing");

	return row;
}

function cashToken(token: string | null): string {
	if (token === null) throw new Error("cash delete token missing");

	return token;
}

/** A text field of a toast in a response's HX-Trigger header, which the Worker writes as JSON. */
function toastText(response: Response, field: "message" | "undo"): string {
	const parsed: Json = JSON.parse(response.headers.get("HX-Trigger") ?? "{}");
	const toast = isJsonObject(parsed) ? parsed.toast : undefined;
	const text = isJsonObject(toast) ? toast[field] : undefined;

	if (!isText(text)) throw new Error(`toast.${field} is not text`);

	return text;
}

/** A D1 binding's member under this name, bound to the binding when it is a method. */
function forward(target: D1Database, property: string | symbol) {
	// SAFETY: these proxies forward only names a D1 binding answers (prepare, batch and the other D1 methods the code under test calls); a name it lacks reads as undefined, as it would on the binding itself.
	const value = target[property as keyof D1Database];

	return isMethod(value) ? value.bind(target) : value;
}

beforeEach(() => resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE)));

async function cashEntry() {
	const row = await env.DB.prepare(
		"SELECT t.id FROM transactions t JOIN accounts a ON a.id=t.account_id WHERE a.type='cash' LIMIT 1",
	).first<{ id: number }>();

	if (!row) throw new Error("cash seed missing");

	return row.id;
}

function countingDb() {
	let statements = 0;

	const db = new Proxy(env.DB, {
		get(target, property) {
			if (property === "prepare")
				return (sql: string) => {
					statements++;

					return target.prepare(sql);
				};

			return forward(target, property);
		},
	});

	return { db, statements: () => statements };
}

type TestApp = { Bindings: Env; Variables: { actor: string } };

const deleteRoute = new Hono<TestApp>();

deleteRoute.use("*", async (c, next) => {
	c.set("actor", "demo");
	await next();
});

deleteRoute.route("/", transactions);

const deleteRequest = async (id: number, db: D1Database) =>
	deleteRoute.request(
		`/transactions/${id}/delete`,
		{
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "back=%2Ftransactions&confirm=1",
		},
		{ ...env, DB: db },
	);

describe("cash delete undo", () => {
	it("restores the deleted maximum id after another transaction takes it", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account) throw new Error("cash account missing");

		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1250, 'Latest cash', 'test')",
		)
			.bind(account.id)
			.run();

		const originalId = Number(inserted.meta.last_row_id);
		const token = await holdCashDelete(env.DB, originalId, "Latest cash");

		if (!token) throw new Error("cash delete token missing");

		const replacement = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 500, 'New cash', 'test')",
		)
			.bind(account.id)
			.run();

		expect(Number(replacement.meta.last_row_id)).toBe(originalId);

		expect(await restoreCashDelete(env.DB, token)).toMatchObject({
			name: "Latest cash",
			alreadyRestored: false,
		});
		expect(
			await env.DB.prepare("SELECT raw_name FROM transactions WHERE id=?")
				.bind(originalId)
				.first(),
		).toEqual({ raw_name: "New cash" });
		expect(
			await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM transactions WHERE raw_name='Latest cash'",
			).first(),
		).toEqual({ n: 1 });
	});

	it("remaps two reused ids and keeps split, refund, and bill links intact", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		const bank = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		const bill = await env.DB.prepare(
			"SELECT id FROM bills WHERE active=1 AND id NOT IN (SELECT bill_id FROM bill_payments WHERE period='2026-10' AND status='linked') LIMIT 1",
		).first<{ id: number }>();

		if (!account || !bank || !bill) throw new Error("undo fixture missing");

		const purchaseInsert = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-01', 1000, 'Collision purchase', 'test')",
		)
			.bind(bank.id)
			.run();

		const purchaseId = Number(purchaseInsert.meta.last_row_id);

		const parentInsert = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1000, 'Collision parent', 'test')",
		)
			.bind(account.id)
			.run();

		const oldParentId = Number(parentInsert.meta.last_row_id);
		await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
			.bind(oldParentId)
			.run();

		const partInsert = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,refund_of_id,updated_by) VALUES (?, '2026-10-06', -200, 'Collision refund', ?, ?, 'test')",
		)
			.bind(account.id, oldParentId, purchaseId)
			.run();

		const oldPartId = Number(partInsert.meta.last_row_id);
		await env.DB.prepare(
			"INSERT INTO bill_payments (bill_id,period,transaction_id,matched_by,status) VALUES (?, '2026-10', ?, 'user', 'linked')",
		)
			.bind(bill.id, oldParentId)
			.run();

		// A real Undo token is a random UUID, and sometimes it holds the old id's digits (#487). Make this one do so.
		const tokenSpy = vi
			.spyOn(crypto, "randomUUID")
			.mockReturnValueOnce(
				`${String(oldParentId).padStart(8, "0")}-0000-4000-8000-000000000000`,
			);

		const deleted = await deleteRequest(oldParentId, env.DB);
		tokenSpy.mockRestore();

		const token = toastText(deleted, "undo");

		// Guard: the stub took, so the Undo token really holds the old id's digits.
		expect(token).toContain(String(oldParentId));

		const replacements = await env.DB.batch(
			["Reuse parent id", "Reuse part id"].map((raw_name) =>
				env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 100, ?, 'test')",
				).bind(account.id, raw_name),
			),
		);

		expect(replacements.map((row) => Number(row.meta.last_row_id))).toEqual([
			oldParentId,
			oldPartId,
		]);

		const response = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		const parent = await env.DB.prepare(
			"SELECT id FROM transactions WHERE raw_name='Collision parent'",
		).first<{ id: number }>();

		const part = await env.DB.prepare(
			"SELECT id, parent_id, refund_of_id FROM transactions WHERE raw_name='Collision refund'",
		).first<{ id: number; parent_id: number; refund_of_id: number }>();

		expect(parent?.id).not.toBe(oldParentId);
		expect(part).toEqual({
			id: expect.any(Number),
			parent_id: parent?.id,
			refund_of_id: purchaseId,
		});
		expect(part?.id).not.toBe(oldPartId);
		expect(
			await env.DB.prepare(
				"SELECT transaction_id, status FROM bill_payments WHERE bill_id=? AND period='2026-10'",
			)
				.bind(bill.id)
				.first(),
		).toEqual({ transaction_id: parent?.id, status: "linked" });
		// The words a person sees, not the raw header: its undoDone token is random and can hold the old id's digits.
		const trigger = JSON.parse(response.res.headers.get("HX-Trigger") ?? "{}");
		expect(trigger.toast.message).toBe("Restored Collision parent.");
		expect(trigger.announce).toBe("Collision parent is back.");
	});

	it.each([
		{
			period: "2026-11",
			linkedPeriod: "2026-10",
		},
		// The month already holds the replacement's payment: a month takes more than one payment (decision 101).
		{
			period: "2026-10",
			linkedPeriod: "2026-10",
		},
	])(
		"checks a reused transaction id against its remapped bill payment id ($period)",
		async ({ period, linkedPeriod }) => {
			const account = await env.DB.prepare(
				"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
			).first<{ id: number }>();

			const bill = await env.DB.prepare(
				"SELECT id, name FROM bills WHERE id NOT IN (SELECT bill_id FROM bill_payments WHERE period IN ('2026-10', '2026-11') AND status='linked') LIMIT 1",
			).first<{ id: number; name: string }>();

			if (!account || !bill) throw new Error("undo fixture missing");

			const inserted = await env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1250, 'Remapped payment', 'test')",
			)
				.bind(account.id)
				.run();

			const originalId = Number(inserted.meta.last_row_id);
			await env.DB.prepare(
				"INSERT INTO bill_payments (bill_id,period,transaction_id,matched_by,status) VALUES (?, '2026-10', ?, 'user', 'linked')",
			)
				.bind(bill.id, originalId)
				.run();
			const deleted = await deleteRequest(originalId, env.DB);

			const token = toastText(deleted, "undo");

			const replacement = await env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 500, 'Replacement', 'test')",
			)
				.bind(account.id)
				.run();

			expect(Number(replacement.meta.last_row_id)).toBe(originalId);
			await env.DB.prepare(
				"INSERT INTO bill_payments (bill_id,period,transaction_id,matched_by,status) VALUES (?, ?, ?, 'user', 'linked')",
			)
				.bind(bill.id, period, originalId)
				.run();

			const response = await request("/transactions/undo-cash-delete", {
				method: "POST",
				headers: {
					Origin: BASE,
					"HX-Request": "true",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({ token, back: "/transactions" }),
			});

			const restoredRow = await env.DB.prepare(
				"SELECT id FROM transactions WHERE raw_name='Remapped payment'",
			).first<{ id: number }>();

			const payments = await env.DB.prepare(
				"SELECT period, transaction_id FROM bill_payments WHERE bill_id=? AND status='linked' ORDER BY period",
			)
				.bind(bill.id)
				.all<{ period: string; transaction_id: number }>();

			expect(restoredRow?.id).not.toBe(originalId);
			expect(payments.results).toContainEqual({
				period: linkedPeriod,
				transaction_id: restoredRow?.id,
			});
			expect(
				JSON.parse(response.res.headers.get("HX-Trigger") ?? "{}").toast
					.message,
			).toBe("Restored Remapped payment.");
		},
	);

	it("restores a cash payment beside a bank payment already linked in the same month", async () => {
		const id = await cashEntry();

		const bank = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		const bill = await env.DB.prepare(
			"SELECT id, name FROM bills WHERE active=1 AND id NOT IN (SELECT bill_id FROM bill_payments WHERE period='2026-10' AND status='linked') LIMIT 1",
		).first<{ id: number; name: string }>();

		if (!bank || !bill) throw new Error("bill seed missing");

		const bankPayment = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-02', 60000, 'Bank rent', 'test')",
		)
			.bind(bank.id)
			.run();

		await env.DB.prepare(
			"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
		)
			.bind(bill.id, Number(bankPayment.meta.last_row_id))
			.run();
		await env.DB.prepare(
			"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
		)
			.bind(bill.id, id)
			.run();
		const token = await holdCashDelete(env.DB, id, "Market");
		const restored = await restoreCashDelete(env.DB, cashToken(token));
		expect(restored).toMatchObject({ lostLinks: [] });
		expect(
			await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM bill_payments WHERE bill_id=? AND period='2026-10' AND status='linked'",
			)
				.bind(bill.id)
				.first("n"),
		).toBe(2);
	});

	it("sends the remaining server deadline computed from the stored hold time", async () => {
		const id = await cashEntry();

		const delayedDb = new Proxy(env.DB, {
			get(target, property) {
				if (property === "batch")
					return async (statements: D1PreparedStatement[]) => {
						const result = await target.batch(statements);

						const hold = await env.DB.prepare(
							"SELECT token FROM cash_delete_holds ORDER BY rowid DESC LIMIT 1",
						).first<{ token: string }>();

						if (hold)
							await env.DB.prepare(
								"UPDATE cash_delete_holds SET created_at=? WHERE token=?",
							)
								.bind(Date.now() - 3000, hold.token)
								.run();

						return result;
					};

				return forward(target, property);
			},
		});

		const deleted = await deleteRequest(id, delayedDb);
		const feedback = JSON.parse(deleted.headers.get("HX-Trigger") ?? "{}");
		expect(feedback.toast.undoExpiresInMs).toBeLessThanOrEqual(7000);
		expect(feedback.toast.undoExpiresInMs).toBeGreaterThan(6800);
	});

	it("says the restored entry is already back when its Undo token is reused", async () => {
		const id = await cashEntry();
		const deleted = await deleteRequest(id, env.DB);

		const token = toastText(deleted, "undo");

		const body = new URLSearchParams({ token, back: "/transactions" });

		let response = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body,
		});

		response = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body,
		});
		const feedback = JSON.parse(response.res.headers.get("HX-Trigger") ?? "{}");
		expect(feedback.toast.message).toBe("That cash entry is already back.");
		// The answer ends the Undo toast it answers, as a restore's does (#444).
		expect(feedback.toast.undoDone).toBe(token);
	});

	it("restores an entry whose For person was removed during the Undo window, with no person", async () => {
		const id = await cashEntry();

		const entry = await env.DB.prepare(
			"SELECT raw_name, date, amount_cents, account_id FROM transactions WHERE id = ?",
		)
			.bind(id)
			.first<{
				raw_name: string;
				date: string;
				amount_cents: number;
				account_id: number;
			}>();

		if (!entry) throw new Error("cash entry missing");

		const person = await env.DB.prepare(
			"INSERT INTO household_people (name) VALUES ('Sam')",
		).run();

		const personId = Number(person.meta.last_row_id);
		await env.DB.prepare(
			"UPDATE transactions SET for_person_id = ?, for_person_guessed = 1 WHERE id = ?",
		)
			.bind(personId, id)
			.run();
		const deleted = await deleteRequest(id, env.DB);

		const token = toastText(deleted, "undo");

		const removed = await request("/settings/people", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				action: "remove",
				person_id: String(personId),
			}),
		});

		expect(removed.res.status).toBe(200);

		const restored = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		const feedback = JSON.parse(restored.res.headers.get("HX-Trigger") ?? "{}");
		expect(feedback.announce).toMatch(/ is back\.$/);
		expect(feedback.toast.message).not.toBe(
			"Undo expired. The cash entry stays deleted.",
		);
		// A restore takes new ids, so the entry is found by what it was.
		expect(
			await env.DB.prepare(
				`SELECT for_person_id, for_person_guessed FROM transactions
				WHERE raw_name = ? AND date = ? AND amount_cents = ? AND account_id = ?`,
			)
				.bind(entry.raw_name, entry.date, entry.amount_cents, entry.account_id)
				.first(),
		).toEqual({ for_person_id: null, for_person_guessed: 0 });
	});

	it("clears undo holds on demo reset and leaves the deleted entry expired", async () => {
		const id = await cashEntry();
		const deleted = await deleteRequest(id, env.DB);

		const token = toastText(deleted, "undo");

		await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));

		const restored = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		const feedback = JSON.parse(restored.res.headers.get("HX-Trigger") ?? "{}");
		expect(feedback.toast.message).toBe(
			"Undo expired. The cash entry stays deleted.",
		);
		expect(
			await env.DB.prepare("SELECT token FROM cash_delete_holds WHERE token=?")
				.bind(token)
				.first(),
		).toBeNull();
		expect(
			(
				await env.DB.prepare(
					"SELECT COUNT(*) AS n FROM transactions WHERE id=?",
				)
					.bind(id)
					.first<{ n: number }>()
			)?.n,
		).toBe(1);
	});

	it("snapshots parts added immediately before the atomic delete batch", async () => {
		const id = await cashEntry();

		const cashAccount = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash'",
		).first<{ id: number }>();

		if (!cashAccount) throw new Error("cash account missing");
		let added = false;

		const interleavedDb = new Proxy(env.DB, {
			get(target, property) {
				if (property === "batch")
					return async (statements: D1PreparedStatement[]) => {
						if (!added) {
							added = true;
							await env.DB.prepare(
								"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,updated_by) VALUES (?, '2026-10-06', 100, 'Late split', ?, 'test')",
							)
								.bind(cashAccount.id, id)
								.run();
						}

						return target.batch(statements);
					};

				return forward(target, property);
			},
		});

		const token = await holdCashDelete(interleavedDb, id, "Market");

		if (!token) throw new Error("cash delete token missing");

		await restoreCashDelete(env.DB, token);
		expect(
			await env.DB.prepare(
				"SELECT raw_name FROM transactions WHERE raw_name='Late split'",
			).first(),
		).toEqual({ raw_name: "Late split" });
	});

	it("restores only the first of two individually fitting refunds when their sum exceeds the purchase", async () => {
		const id = await cashEntry();

		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash'",
		).first<{ id: number }>();

		const bankAccount = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account || !bankAccount) throw new Error("account seed missing");

		const purchase = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-01', 1000, 'Purchase', 'test')",
		)
			.bind(bankAccount.id)
			.run();

		const purchaseId = Number(purchase.meta.last_row_id);
		await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,refund_of_id,updated_by) VALUES (?, '2026-10-01', -500, 'Existing refund', ?, 'test')",
		)
			.bind(bankAccount.id, purchaseId)
			.run();
		await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
			.bind(id)
			.run();
		await env.DB.batch(
			["First deleted refund", "Second deleted refund"].map((raw_name) =>
				env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,refund_of_id,updated_by) VALUES (?, '2026-10-02', -400, ?, ?, ?, 'test')",
				).bind(account.id, raw_name, id, purchaseId),
			),
		);
		const deleted = await deleteRequest(id, env.DB);

		const token = toastText(deleted, "undo");

		const restored = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		expect(
			JSON.parse(restored.res.headers.get("HX-Trigger") ?? "{}").toast.message,
		).toBe(
			"Restored Farmers market. Second deleted refund no longer fits and was left off.",
		);
		expect(
			(
				await env.DB.prepare(
					"SELECT raw_name FROM transactions WHERE refund_of_id=? ORDER BY id",
				)
					.bind(purchaseId)
					.all()
			).results.map((row) => row.raw_name),
		).toEqual(["Existing refund", "First deleted refund"]);
	});

	it.each([
		{ left: 0, amounts: [400, 400], expected: 0 },
		{ left: 400, amounts: [400], expected: 1 },
		{ left: 500, amounts: [400, 400], expected: 1 },
		{ left: 800, amounts: [400, 400], expected: 2 },
	])(
		"restores $expected deleted refund links when $left cents remain",
		async ({ left, amounts, expected }) => {
			const id = await cashEntry();

			const account = await env.DB.prepare(
				"SELECT id FROM accounts WHERE type='cash'",
			).first<{ id: number }>();

			const bankAccount = await env.DB.prepare(
				"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
			).first<{ id: number }>();

			if (!account || !bankAccount) throw new Error("account seed missing");

			const purchase = await env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-01', 1000, 'Purchase', 'test')",
			)
				.bind(bankAccount.id)
				.run();

			const purchaseId = Number(purchase.meta.last_row_id);

			if (left < 1000)
				await env.DB.prepare(
					"INSERT INTO transactions (account_id,date,amount_cents,raw_name,refund_of_id,updated_by) VALUES (?, '2026-10-01', ?, 'Existing refund', ?, 'test')",
				)
					.bind(bankAccount.id, -(1000 - left), purchaseId)
					.run();
			await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
				.bind(id)
				.run();
			await env.DB.batch(
				amounts.map((amount, index) =>
					env.DB.prepare(
						"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,refund_of_id,updated_by) VALUES (?, '2026-10-02', ?, ?, ?, ?, 'test')",
					).bind(
						account.id,
						-amount,
						`Deleted refund ${index + 1}`,
						id,
						purchaseId,
					),
				),
			);
			const token = await holdCashDelete(env.DB, id, "Market");

			if (!token) throw new Error("cash delete token missing");
			await restoreCashDelete(env.DB, token);
			expect(
				(
					await env.DB.prepare(
						"SELECT COUNT(*) AS n FROM transactions WHERE refund_of_id=? AND raw_name LIKE 'Deleted refund %'",
					)
						.bind(purchaseId)
						.first<{ n: number }>()
				)?.n,
			).toBe(expected);
		},
	);
	it("restores every transaction and split field exactly as deleted", async () => {
		const id = await cashEntry();
		await env.DB.prepare(
			"UPDATE transactions SET category_source='user', note='parent note', excluded=1, flag_transfer=1, flag_reimbursement=1, flag_income=1 WHERE id=?",
		)
			.bind(id)
			.run();
		await env.DB.prepare(
			"UPDATE transactions SET category_source='merchant_rule', note='part note', excluded=1, flag_transfer=1, flag_reimbursement=1, flag_income=1 WHERE parent_id=?",
		)
			.bind(id)
			.run();

		const before = {
			parent: await env.DB.prepare("SELECT * FROM transactions WHERE id=?")
				.bind(id)
				.first<Row>(),
			parts: (
				await env.DB.prepare(
					"SELECT * FROM transactions WHERE parent_id=? ORDER BY id",
				)
					.bind(id)
					.all<Row>()
			).results,
		};

		const token = await holdCashDelete(env.DB, id, "Market");
		expect(token).toBeTruthy();
		expect(await restoreCashDelete(env.DB, cashToken(token))).not.toBeNull();

		const restoredParent = await env.DB.prepare(
			"SELECT * FROM transactions WHERE note='parent note'",
		).first<Row>();

		const restoredParts = (
			await env.DB.prepare(
				"SELECT * FROM transactions WHERE note='part note' ORDER BY raw_name",
			).all<Row>()
		).results;

		const withoutIds = ({ id: _id, parent_id: _parentId, ...row }: Row) => row;

		expect(restoredParent).not.toBeNull();
		expect(withoutIds(rowOf(restoredParent))).toEqual(
			withoutIds(rowOf(before.parent)),
		);
		expect(restoredParts.map(withoutIds)).toEqual(before.parts.map(withoutIds));
		expect(
			restoredParts.every((part) => part.parent_id === restoredParent?.id),
		).toBe(true);
	});

	it("restores a bill payment so the bill occurrence is paid again", async () => {
		const id = await cashEntry();

		const bill = await env.DB.prepare(
			"SELECT id, name FROM bills WHERE active=1 AND id NOT IN (SELECT bill_id FROM bill_payments WHERE period='2026-10' AND status='linked') LIMIT 1",
		).first<{ id: number; name: string }>();

		if (!bill) throw new Error("bill seed missing");
		// The cash entry pays the bill in full, so the occurrence is Paid rather than part paid (decision 101).
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=(SELECT amount_cents FROM bills WHERE id=?) WHERE id=?",
		)
			.bind(bill.id, id)
			.run();
		await env.DB.prepare(
			"INSERT INTO bill_payments (bill_id, period, transaction_id, matched_by, status) VALUES (?, '2026-10', ?, 'user', 'linked')",
		)
			.bind(bill.id, id)
			.run();
		const token = await holdCashDelete(env.DB, id, "Market");
		await restoreCashDelete(env.DB, cashToken(token));
		const response = await request(`/bills/${bill.id}`);
		expect(response.html).toContain(bill.name);
		expect(response.html).toContain("Paid");
		expect(
			await env.DB.prepare(
				"SELECT status FROM bill_payments WHERE bill_id=? AND period='2026-10'",
			)
				.bind(bill.id)
				.first(),
		).toEqual({ status: "linked" });
	});

	it("restores a plan the entry paid, so the plan is paid again by the restored entry", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account) throw new Error("cash account missing");

		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1500, 'Car registration cash', 'test') RETURNING id",
		)
			.bind(account.id)
			.first<{ id: number }>();

		const id = inserted?.id ?? 0;

		const plan = await env.DB.prepare(
			"INSERT INTO planned_expenses (name, amount_cents, month, transaction_id, created_by) VALUES ('Car registration', 1500, '2026-10', ?, 'demo') RETURNING id",
		)
			.bind(id)
			.first<{ id: number }>();

		const token = await holdCashDelete(env.DB, id, "Car registration cash");

		if (!token) throw new Error("cash delete token missing");
		// The delete sets the plan aside again, as a bank drop does, until the entry comes back.
		expect(
			await env.DB.prepare(
				"SELECT transaction_id AS t FROM planned_expenses WHERE id=?",
			)
				.bind(plan?.id)
				.first(),
		).toEqual({ t: null });

		const restored = await restoreCashDelete(env.DB, token);

		if (!restored || restored.alreadyRestored)
			throw new Error("cash restore failed");
		expect(
			await env.DB.prepare(
				"SELECT transaction_id AS t FROM planned_expenses WHERE id=?",
			)
				.bind(plan?.id)
				.first(),
		).toEqual({ t: restored.id });
	});

	it("leaves a plan unpaid when its month was edited out of the payment's reach during the Undo window (#577)", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account) throw new Error("cash account missing");

		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1500, 'Car registration cash', 'test') RETURNING id",
		)
			.bind(account.id)
			.first<{ id: number }>();

		const id = inserted?.id ?? 0;

		const plan = await env.DB.prepare(
			"INSERT INTO planned_expenses (name, amount_cents, month, transaction_id, created_by) VALUES ('Car registration', 1500, '2026-10', ?, 'demo') RETURNING id",
		)
			.bind(id)
			.first<{ id: number }>();

		const token = await holdCashDelete(env.DB, id, "Car registration cash");

		if (!token) throw new Error("cash delete token missing");
		// August accepts only August and September payments, so the October entry no longer pays it. (September would
		// still accept October, since a plan's payment may fall in its month or the next.)
		await env.DB.prepare(
			"UPDATE planned_expenses SET month='2026-08' WHERE id=?",
		)
			.bind(plan?.id)
			.run();

		const restored = await restoreCashDelete(env.DB, token);

		if (!restored || restored.alreadyRestored)
			throw new Error("cash restore failed");
		expect(
			await env.DB.prepare("SELECT id FROM transactions WHERE id=?")
				.bind(restored.id)
				.first(),
		).toEqual({ id: restored.id });
		expect(
			await env.DB.prepare(
				"SELECT transaction_id AS t FROM planned_expenses WHERE id=?",
			)
				.bind(plan?.id)
				.first(),
		).toEqual({ t: null });
		expect(restored.lostLinks).toEqual(["Car registration"]);
	});

	it("restores a plan paid by a part of the entry on the restored part, not the part with the old id", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account) throw new Error("cash account missing");

		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,is_split,updated_by) VALUES (?, '2026-10-06', 3000, 'Split cash', 1, 'test') RETURNING id",
		)
			.bind(account.id)
			.first<{ id: number }>();

		const id = inserted?.id ?? 0;
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,category_id,updated_by) SELECT account_id,date,1000,'Split cash part',id,1,'test' FROM transactions WHERE id=?",
			).bind(id),
			env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,category_id,updated_by) SELECT account_id,date,2000,'Split cash part',id,1,'test' FROM transactions WHERE id=?",
			).bind(id),
		]);

		const parts = await env.DB.prepare(
			"SELECT id FROM transactions WHERE parent_id=? ORDER BY id",
		)
			.bind(id)
			.all<{ id: number }>();

		const secondPart = parts.results[1]?.id ?? 0;

		const plan = await env.DB.prepare(
			"INSERT INTO planned_expenses (name, amount_cents, month, transaction_id, created_by) VALUES ('Lawn service', 2000, '2026-10', ?, 'demo') RETURNING id",
		)
			.bind(secondPart)
			.first<{ id: number }>();

		const token = await holdCashDelete(env.DB, id, "Split cash");

		if (!token) throw new Error("cash delete token missing");
		// The restored parts take new ids, and the plan must follow the second part to its new id.
		const restored = await restoreCashDelete(env.DB, token);

		if (!restored || restored.alreadyRestored)
			throw new Error("cash restore failed");

		const restoredParts = await env.DB.prepare(
			"SELECT id FROM transactions WHERE parent_id=? ORDER BY id",
		)
			.bind(restored.id)
			.all<{ id: number }>();

		expect(
			await env.DB.prepare(
				"SELECT transaction_id AS t FROM planned_expenses WHERE id=?",
			)
				.bind(plan?.id)
				.first(),
		).toEqual({ t: restoredParts.results[1]?.id });
		expect(restoredParts.results[1]?.id).not.toBe(secondPart);
	});

	it("leaves a plan planned after the paid one was deleted unpaid, since a deleted plan's id is never handed out again (#202)", async () => {
		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account) throw new Error("cash account missing");

		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-06', 1500, 'Car registration cash', 'test') RETURNING id",
		)
			.bind(account.id)
			.first<{ id: number }>();

		const id = inserted?.id ?? 0;

		const paid = await env.DB.prepare(
			"INSERT INTO planned_expenses (name, amount_cents, month, transaction_id, created_by) VALUES ('Car registration', 1500, '2026-10', ?, 'demo') RETURNING id",
		)
			.bind(id)
			.first<{ id: number }>();

		const token = await holdCashDelete(env.DB, id, "Car registration cash");

		if (!token) throw new Error("cash delete token missing");
		// Within the entry's ten seconds the paid plan is deleted and another is planned: the new plan must not take its id.
		await env.DB.prepare("DELETE FROM planned_expenses WHERE id=?")
			.bind(paid?.id)
			.run();

		const later = await env.DB.prepare(
			"INSERT INTO planned_expenses (name, amount_cents, month, created_by) VALUES ('Lawn service', 2000, '2026-10', 'demo') RETURNING id",
		).first<{ id: number }>();

		expect(later?.id).not.toBe(paid?.id);

		const restored = await restoreCashDelete(env.DB, token);

		if (!restored || restored.alreadyRestored)
			throw new Error("cash restore failed");
		expect(
			await env.DB.prepare(
				"SELECT transaction_id AS t FROM planned_expenses WHERE id=?",
			)
				.bind(later?.id)
				.first(),
		).toEqual({ t: null });
		// The deleted plan has no row to name, so the restore names no link it left off.
		expect(restored).toMatchObject({ lostLinks: [] });
	});

	it("rolls back restored rows when consuming the token fails", async () => {
		const id = await cashEntry();
		const token = await holdCashDelete(env.DB, id, "Market");

		if (!token) throw new Error("cash delete token missing");

		const failingDb = new Proxy(env.DB, {
			get(target, property) {
				if (property === "prepare")
					return (sql: string) =>
						target.prepare(
							sql.includes("UPDATE cash_delete_holds SET restore_marker")
								? "UPDATE missing_cash_delete_holds SET restore_marker"
								: sql,
						);

				return forward(target, property);
			},
		});

		await expect(restoreCashDelete(failingDb, token)).resolves.toBeNull();
		expect(
			await env.DB.prepare("SELECT id FROM transactions WHERE id=?")
				.bind(id)
				.first(),
		).toBeNull();
		expect(
			await env.DB.prepare(
				"SELECT token, restore_marker FROM cash_delete_holds WHERE token=?",
			)
				.bind(token)
				.first(),
		).toEqual({ token, restore_marker: null });
	});

	it("restores a token only once when two restores race", async () => {
		const id = await cashEntry();
		await env.DB.prepare(
			"UPDATE transactions SET note='race restore' WHERE id=?",
		)
			.bind(id)
			.run();
		const token = await holdCashDelete(env.DB, id, "Market");

		if (!token) throw new Error("cash delete token missing");

		const results = await Promise.all([
			restoreCashDelete(env.DB, token),
			restoreCashDelete(env.DB, token),
		]);

		expect(results.filter(Boolean)).toHaveLength(1);
		expect(results.filter((result) => result === null)).toHaveLength(1);
		expect(
			await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM transactions WHERE note='race restore'",
			).first(),
		).toEqual({ n: 1 });
		expect(
			await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM cash_delete_holds WHERE token=? AND restore_marker IS NOT NULL",
			)
				.bind(token)
				.first(),
		).toEqual({ n: 1 });
	});

	it("names an omitted refund link when its purchase row is gone", async () => {
		const id = await cashEntry();

		const bank = await env.DB.prepare(
			"SELECT id FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE type!='cash') AND amount_cents>0 LIMIT 1",
		).first<{ id: number }>();

		if (!bank) throw new Error("bank transaction seed missing");
		await env.DB.prepare(
			"UPDATE transactions SET amount_cents=-500, raw_name='Missing partner refund', refund_of_id=? WHERE id=?",
		)
			.bind(bank.id, id)
			.run();

		const deleted = await request(`/transactions/${id}/delete`, {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "back=%2Ftransactions&confirm=1",
		});

		const token = toastText(deleted.res, "undo");

		await env.DB.prepare("DELETE FROM transactions WHERE id=?")
			.bind(bank.id)
			.run();

		const restored = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		const message = toastText(restored.res, "message");

		expect(message).toContain("Missing partner refund");
		expect(
			(
				await env.DB.prepare(
					"SELECT refund_of_id FROM transactions WHERE raw_name='Missing partner refund'",
				).first<{ refund_of_id: number | null }>()
			)?.refund_of_id,
		).toBeNull();
	});

	it("restores only split refund links that still fit", async () => {
		const id = await cashEntry();

		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash'",
		).first<{ id: number }>();

		const bankAccount = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account || !bankAccount) throw new Error("account seed missing");

		const purchases = await env.DB.batch(
			["Reduced purchase", "Still fits purchase", "Deleted purchase"].map(
				(raw_name) =>
					env.DB.prepare(
						"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) VALUES (?, '2026-10-01', 1000, ?, 'test')",
					).bind(bankAccount.id, raw_name),
			),
		);

		const purchaseIds = purchases.map((purchase) =>
			Number(purchase.meta.last_row_id),
		);

		const purchaseId = (index: number) => {
			const value = purchaseIds[index];

			if (value === undefined) throw new Error("purchase insert missing");

			return value;
		};

		for (let index = 0; index < purchaseIds.length; index++) {
			await env.DB.prepare(
				"INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,refund_of_id,updated_by) VALUES (?, '2026-10-02', -200, ?, ?, ?, 'test')",
			)
				.bind(account.id, `Split refund ${index + 1}`, id, purchaseId(index))
				.run();
		}

		await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
			.bind(id)
			.run();
		const deleted = await deleteRequest(id, env.DB);

		const token = toastText(deleted, "undo");

		await env.DB.prepare("UPDATE transactions SET amount_cents=100 WHERE id=?")
			.bind(purchaseId(0))
			.run();
		await env.DB.prepare("DELETE FROM transactions WHERE id=?")
			.bind(purchaseId(2))
			.run();

		const restored = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back: "/transactions" }),
		});

		const message = toastText(restored.res, "message");

		const parts = await env.DB.prepare(
			"SELECT raw_name, refund_of_id FROM transactions WHERE raw_name LIKE 'Split refund %' ORDER BY raw_name",
		).all<{ raw_name: string; refund_of_id: number | null }>();

		expect(parts.results).toEqual([
			{ raw_name: "Split refund 1", refund_of_id: null },
			{ raw_name: "Split refund 2", refund_of_id: purchaseId(1) },
			{ raw_name: "Split refund 3", refund_of_id: null },
		]);
		expect(message).toContain("Split refund 1");
		expect(message).toContain("Split refund 3");
	});

	it("uses a fixed number of statements for 30 split parts, 30 refund links and 3 payments", async () => {
		const id = await cashEntry();

		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash'",
		).first<{ id: number }>();

		const bankAccount = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account || !bankAccount) throw new Error("account seed missing");
		await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
			.bind(id)
			.run();
		await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
			INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,category_id,updated_by)
			SELECT ?, '2026-10-01', i*100, 'Part '||i, ?, 1, 'test' FROM n`)
			.bind(account.id, id)
			.run();
		await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
			INSERT INTO transactions (account_id,date,amount_cents,raw_name,refund_of_id,updated_by)
			SELECT ?, '2026-10-01', -100, 'Refund '||i, ?, 'test' FROM n`)
			.bind(bankAccount.id, id)
			.run();

		const bill = await env.DB.prepare("SELECT id FROM bills LIMIT 1").first<{
			id: number;
		}>();

		if (!bill) throw new Error("bill seed missing");
		await env.DB.batch(
			[0, 1, 2].map((i) =>
				env.DB.prepare(
					"INSERT INTO bill_payments (bill_id,period,transaction_id,matched_by,status) VALUES (?,? ,?,'user','dismissed')",
				).bind(bill.id, `2026-${String(i + 1).padStart(2, "0")}`, id),
			),
		);
		const token = await holdCashDelete(env.DB, id, "Market");
		const counted = countingDb();
		await restoreCashDelete(counted.db, cashToken(token));
		expect(counted.statements()).toBeLessThanOrEqual(12);
		expect(counted.statements()).toBe(7);
		expect(
			(
				await env.DB.prepare(
					"SELECT COUNT(*) AS n FROM transactions WHERE parent_id=(SELECT MAX(id) FROM transactions WHERE raw_name='Farmers market')",
				).first<{ n: number }>()
			)?.n,
		).toBe(30);

		const small = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name) SELECT id,'2026-10-06',100,'Small undo' FROM accounts WHERE type='cash' LIMIT 1",
		).run();

		const smallToken = await holdCashDelete(
			env.DB,
			Number(small.meta.last_row_id),
			"Small undo",
		);

		const smallCount = countingDb();
		await restoreCashDelete(smallCount.db, cashToken(smallToken));
		expect(smallCount.statements()).toBe(6);
		expect(counted.statements() - smallCount.statements()).toBeLessThanOrEqual(
			1,
		);
	});

	it("deletes a cash entry with 30 parts, links, and 3 payments in a fixed number of statements", async () => {
		const id = await cashEntry();

		const account = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type='cash'",
		).first<{ id: number }>();

		const bankAccount = await env.DB.prepare(
			"SELECT id FROM accounts WHERE type!='cash' LIMIT 1",
		).first<{ id: number }>();

		if (!account || !bankAccount) throw new Error("account seed missing");
		await env.DB.prepare("UPDATE transactions SET is_split=1 WHERE id=?")
			.bind(id)
			.run();
		await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
			INSERT INTO transactions (account_id,date,amount_cents,raw_name,parent_id,category_id,updated_by)
			SELECT ?, '2026-10-01', i*100, 'Part '||i, ?, 1, 'test' FROM n`)
			.bind(account.id, id)
			.run();
		await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
			INSERT INTO transactions (account_id,date,amount_cents,raw_name,refund_of_id,updated_by)
			SELECT ?, '2026-10-01', -100, 'Refund '||i, ?, 'test' FROM n`)
			.bind(bankAccount.id, id)
			.run();

		const bill = await env.DB.prepare("SELECT id FROM bills LIMIT 1").first<{
			id: number;
		}>();

		if (!bill) throw new Error("bill seed missing");
		await env.DB.batch(
			[0, 1, 2].map((i) =>
				env.DB.prepare(
					"INSERT INTO bill_payments (bill_id,period,transaction_id,matched_by,status) VALUES (?,? ,?,'user','dismissed')",
				).bind(bill.id, `2026-${String(i + 1).padStart(2, "0")}`, id),
			),
		);

		const counted = countingDb();
		const deleted = await deleteRequest(id, counted.db);
		expect(deleted.status).toBe(200);
		expect(counted.statements()).toBeLessThanOrEqual(20);
		expect(counted.statements()).toBe(16);

		const small = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name) SELECT id,'2026-10-06',100,'Small delete' FROM accounts WHERE type='cash' LIMIT 1",
		).run();

		const smallCount = countingDb();
		await deleteRequest(Number(small.meta.last_row_id), smallCount.db);
		expect(smallCount.statements()).toBe(16);
		expect(
			Math.abs(smallCount.statements() - counted.statements()),
		).toBeLessThanOrEqual(3);
	});
});

// #397: after Undo, focus goes to the restored row's link when the list shows it. When it doesn't, the
// Deleted toast's own end moves focus to the Transactions heading in toast.js (the heading sits outside #page).
describe("where focus goes after Undo (#397)", () => {
	const undo = (token: string, back = "/transactions") =>
		request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ token, back }),
		});

	const tokenOf = (response: Response) => toastText(response, "undo");

	const feedbackOf = (response: Response) =>
		JSON.parse(response.headers.get("HX-Trigger") ?? "{}");

	/** A cash entry dated today, so the default list shows it; its id is the newest. */
	async function todayCash(name: string) {
		const inserted = await env.DB.prepare(
			"INSERT INTO transactions (account_id,date,amount_cents,raw_name,updated_by) SELECT id,?,1250,?,'test' FROM accounts WHERE type='cash' LIMIT 1",
		)
			.bind(todayIn(DEFAULT_TIME_ZONE), name)
			.run();

		return Number(inserted.meta.last_row_id);
	}

	const idNamed = async (name: string) =>
		(
			await env.DB.prepare("SELECT id FROM transactions WHERE raw_name=?")
				.bind(name)
				.first<{ id: number }>()
		)?.id;

	it("names the Undo its restored toast answers, so the Deleted toast ends with it", async () => {
		const id = await todayCash("Undo names its toast");
		const deleted = await deleteRequest(id, env.DB);
		const token = tokenOf(deleted);
		const restored = await undo(token);
		const feedback = feedbackOf(restored.res);
		expect(feedback.toast).toMatchObject({
			type: "success",
			undoDone: token,
		});
		expect(feedback.announce).toMatch(/ is back\.$/);
	});

	it("names its Undo in an expired one, so the Deleted toast ends with it (#444)", async () => {
		const id = await todayCash("Expired undo");
		const token = tokenOf(await deleteRequest(id, env.DB));
		await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));
		const expired = await undo(token);
		expect(feedbackOf(expired.res).toast).toMatchObject({
			type: "error",
			undoDone: token,
		});
	});

	it("names the posted token even when it is malformed, since it is still a string (#444)", async () => {
		const refused = await undo("not-a-token");
		expect(feedbackOf(refused.res).toast).toMatchObject({
			type: "error",
			undoDone: "not-a-token",
		});
	});

	it("names no Undo when the answer was posted without a token (#444)", async () => {
		const refused = await request("/transactions/undo-cash-delete", {
			method: "POST",
			headers: {
				Origin: BASE,
				"HX-Request": "true",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ back: "/transactions" }),
		});

		expect(feedbackOf(refused.res).toast.undoDone).toBeUndefined();
		expect(feedbackOf(refused.res).toast.message).toBe(
			"Undo expired. The cash entry stays deleted.",
		);
	});

	it("focuses the restored row's link, and nothing else, when the list shows the row", async () => {
		const id = await todayCash("Focus the restored row");
		const token = tokenOf(await deleteRequest(id, env.DB));
		const restored = await undo(token);
		const newId = await idNamed("Focus the restored row");
		expect(newId).toBeDefined();
		const html = restored.html;
		expect(html).toMatch(
			new RegExp(`<a href="/transactions/${newId}[^"]*"[^>]*autofocus`),
		);
		expect(html.match(/autofocus/g)).toHaveLength(1);
		expect(html).not.toMatch(/<p id="result-count"[^>]*autofocus/);
		expect(html).not.toMatch(/<h1[^>]*autofocus/);
	});

	it("links the restored row by its new id when the old one was taken", async () => {
		const id = await todayCash("Reused id before undo");
		const token = tokenOf(await deleteRequest(id, env.DB));
		// The newest id is free again, so this entry takes it.
		expect(await todayCash("Took the old id")).toBe(id);
		const restored = await undo(token);
		const newId = await idNamed("Reused id before undo");
		expect(newId).not.toBe(id);
		expect(restored.html).toMatch(
			new RegExp(`<a href="/transactions/${newId}[^"]*"[^>]*autofocus`),
		);
	});

	it("gives no row or heading autofocus when the list doesn't show the restored row", async () => {
		const id = await todayCash("Hidden by a filter");
		const token = tokenOf(await deleteRequest(id, env.DB));
		const restored = await undo(token, "/transactions?q=no-such-merchant");
		expect(feedbackOf(restored.res).announce).toMatch(/ is back\.$/);
		expect(restored.html).not.toContain("autofocus");
	});
});

describe("cashDeleteUndoExpiresInMs", () => {
	it("is the Undo window for a fresh hold, zero for an unknown token, and zero once the entry is restored", async () => {
		const id = await cashEntry();
		const token = cashToken(await holdCashDelete(env.DB, id, "Market"));

		const fresh = await cashDeleteUndoExpiresInMs(env.DB, token);
		expect(fresh).toBeGreaterThan(0);
		expect(fresh).toBeLessThanOrEqual(10_000);

		expect(await cashDeleteUndoExpiresInMs(env.DB, "no-such-token")).toBe(0);

		await restoreCashDelete(env.DB, token);
		expect(await cashDeleteUndoExpiresInMs(env.DB, token)).toBe(0);
	});
});

describe("the cash delete hold's Undo window", () => {
	it("refuses a hold older than the Undo window, and the entry stays deleted", async () => {
		const id = await cashEntry();
		const token = cashToken(await holdCashDelete(env.DB, id, "Market"));

		await env.DB.prepare(
			"UPDATE cash_delete_holds SET created_at=? WHERE token=?",
		)
			.bind(Date.now() - 11_000, token)
			.run();

		expect(await restoreCashDelete(env.DB, token)).toBeNull();
		expect(
			(
				await env.DB.prepare(
					"SELECT COUNT(*) AS n FROM transactions WHERE id=?",
				)
					.bind(id)
					.first<{ n: number }>()
			)?.n,
		).toBe(0);
	});
});
