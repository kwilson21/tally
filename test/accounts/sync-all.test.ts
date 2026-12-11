import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncAllItems } from "../../src/plaid/sync-all";
import { encryptToken } from "../../src/plaid/token-crypto";
import { forwardMember, present } from "../helpers/present";

/** A JSON value, as a Plaid or test response body can be. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const KEY = btoa("01234567890123456789012345678901");

const enabledEnv = {
	...env,
	DEMO: "false",
	PLAID_CLIENT_ID: "client",
	PLAID_SECRET: "secret",
	TOKEN_ENCRYPTION_KEY: KEY,
};

const response = (body: Json, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

async function addItem(status: "ok" | "needs_attention" = "ok") {
	const token = await encryptToken(`token-${crypto.randomUUID()}`, KEY);

	const row = await env.DB.prepare(
		`INSERT INTO plaid_items
			(access_token_encrypted, institution_name, linked_by, plaid_item_id, status, attention_login)
		 VALUES (?, 'Bank', 'person@example.com', ?, ?, ?) RETURNING id`,
	)
		.bind(
			token,
			crypto.randomUUID(),
			status,
			status === "needs_attention" ? 1 : 0,
		)
		.first<{ id: number }>();

	return present(row).id;
}

function fakePlaid(failToken?: string) {
	return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		const body: { access_token: string } = JSON.parse(String(init?.body));

		if (body.access_token === failToken) {
			return response(
				{ error_type: "API_ERROR", request_id: "request-safe" },
				500,
			);
		}

		if (String(url).endsWith("/accounts/get")) {
			return response({
				accounts: [
					{
						account_id: `account-${body.access_token}`,
						name: "Checking",
						type: "depository",
						balances: { current: 10 },
					},
				],
			});
		}

		return response({
			added: [
				{
					transaction_id: `transaction-${body.access_token}`,
					account_id: `account-${body.access_token}`,
					date: "2026-09-27",
					amount: 1,
					name: "SHOP",
					pending: false,
				},
			],
			modified: [],
			removed: [],
			next_cursor: "next",
			has_more: false,
		});
	});
}

describe("syncAllItems", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
		await env.DB.batch([
			env.DB.prepare("DELETE FROM transactions"),
			env.DB.prepare("DELETE FROM accounts"),
			env.DB.prepare("DELETE FROM plaid_items"),
		]);
	});

	it.each([
		["the demo", { ...enabledEnv, DEMO: "true" }],
		[
			"missing secrets",
			{ ...enabledEnv, PLAID_CLIENT_ID: undefined, PLAID_SECRET: undefined },
		],
		[
			"an invalid encryption key",
			{ ...enabledEnv, TOKEN_ENCRYPTION_KEY: "bad" },
		],
	])("does nothing in %s", async (_name, disabledEnv) => {
		const fetchImpl = fakePlaid();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		const withoutDb = {
			...disabledEnv,
			// SAFETY: a disabled sync returns before it reads any binding, so the absent DB is never used.
			DB: undefined as never,
		};

		expect(await syncAllItems(withoutDb, fetchImpl)).toEqual({
			added: 0,
			modified: 0,
			changedIds: [],
			synced: 0,
			skipped: 0,
			busy: 0,
			failed: 0,
			failedBanks: [],
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledWith(
			"plaid daily sync: synced 0, skipped 0, failed 0",
		);
	});

	it("syncs every live Item in order, including one that needs attention (decision 173)", async () => {
		const first = await addItem();
		const second = await addItem();
		const flagged = await addItem("needs_attention");
		const fetchImpl = fakePlaid();

		expect(
			await syncAllItems(enabledEnv, fetchImpl, Date.now, false, {
				retryFlagged: true,
			}),
		).toEqual({
			added: 3,
			modified: 0,
			changedIds: expect.any(Array),
			synced: 3,
			skipped: 0,
			busy: 0,
			failed: 0,
			failedBanks: [],
		});
		expect(fetchImpl).toHaveBeenCalledTimes(6);

		const { results } = await env.DB.prepare(
			"SELECT plaid_item_id FROM accounts ORDER BY plaid_item_id",
		).all<{ plaid_item_id: number }>();

		expect(results.map((row) => row.plaid_item_id)).toEqual([
			first,
			second,
			flagged,
		]);
	});

	it("syncs three banks at once, and a fourth waits for one of them to finish", async () => {
		for (let i = 0; i < 4; i++) await addItem();
		const plaid = fakePlaid();
		const inFlight = new Set<string>();
		let release = () => {};

		const held = new Promise<void>((resolve) => {
			release = resolve;
		});

		// Each bank's first call to Plaid is held open, so the banks that have started can be counted.
		const fetchImpl = vi.fn(
			async (url: RequestInfo | URL, init?: RequestInit) => {
				const body: { access_token: string } = JSON.parse(String(init?.body));

				if (String(url).endsWith("/accounts/get")) {
					inFlight.add(body.access_token);
					await held;
				}

				return plaid(url, init);
			},
		);

		const run = syncAllItems(enabledEnv, fetchImpl);

		await vi.waitFor(() => expect(inFlight.size).toBe(3));
		// Long enough for a fourth to start, if nothing held it back.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(inFlight.size).toBe(3);

		release();

		expect(await run).toMatchObject({ synced: 4, added: 4, failed: 0 });
		expect(inFlight.size).toBe(4);
	});

	it("gives a merchant two banks name for the first time to one of them, never a mix of both", async () => {
		await addItem();
		await addItem();
		await env.DB.prepare("DELETE FROM merchants").run();

		const category = present(
			await env.DB.prepare(
				"SELECT id FROM categories ORDER BY id LIMIT 1",
			).first<{ id: number }>(),
		).id;

		// What each bank's own text for the cafe already holds: one a name a person gave it, the other a category rule.
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO merchants (raw_name, display_name) VALUES ('CAFE TEXT ONE', 'Our cafe')",
			),
			env.DB.prepare(
				"INSERT INTO merchants (raw_name, default_category_id) VALUES ('CAFE TEXT TWO', ?)",
			).bind(category),
		]);

		const texts = new Map<string, string>();
		let bothAsked = () => {};

		const together = new Promise<void>((resolve) => {
			bothAsked = resolve;
		});

		// Both banks' pages name the same merchant, "Cafe", each under its own text, and arrive at the same moment.
		const fetchImpl = vi.fn(
			async (url: RequestInfo | URL, init?: RequestInit) => {
				const body: { access_token: string } = JSON.parse(String(init?.body));
				const token = body.access_token;

				if (String(url).endsWith("/accounts/get"))
					return response({
						accounts: [
							{
								account_id: `account-${token}`,
								name: "Checking",
								type: "depository",
								balances: { current: 10 },
							},
						],
					});

				if (!texts.has(token))
					texts.set(
						token,
						texts.size === 0 ? "CAFE TEXT ONE" : "CAFE TEXT TWO",
					);

				if (texts.size === 2) bothAsked();
				await together;

				return response({
					added: [
						{
							transaction_id: `transaction-${token}`,
							account_id: `account-${token}`,
							date: "2026-09-27",
							amount: 1,
							name: texts.get(token) ?? "",
							merchant_name: "Cafe",
							pending: false,
						},
					],
					modified: [],
					removed: [],
					next_cursor: "next",
					has_more: false,
				});
			},
		);

		expect(await syncAllItems(enabledEnv, fetchImpl)).toMatchObject({
			synced: 2,
			failed: 0,
		});

		const cafe = await env.DB.prepare(
			"SELECT display_name, default_category_id FROM merchants WHERE raw_name = 'Cafe'",
		).first<{
			display_name: string | null;
			default_category_id: number | null;
		}>();

		// The first bank to save its page starts the merchant from its own text; the other finds it started and adds
		// nothing, as a later sync always has. So it holds the name or the rule, not both.
		expect([
			{ display_name: "Our cafe", default_category_id: null },
			{ display_name: null, default_category_id: category },
		]).toContainEqual(cafe);
	});

	it("clears a flagged Item's flag and reminder when the daily run's sync succeeds", async () => {
		const id = await addItem("needs_attention");
		await env.DB.prepare(
			"UPDATE plaid_items SET reconnect_emailed_at = '2026-10-06 04:00:00' WHERE id = ?",
		)
			.bind(id)
			.run();

		const result = await syncAllItems(
			enabledEnv,
			fakePlaid(),
			Date.now,
			false,
			{ retryFlagged: true },
		);

		expect(result).toMatchObject({ synced: 1, failed: 0 });
		expect(
			await env.DB.prepare(
				"SELECT status, reconnect_emailed_at FROM plaid_items WHERE id = ?",
			)
				.bind(id)
				.first(),
		).toEqual({ status: "ok", reconnect_emailed_at: null });
	});

	it("keeps a flagged Item flagged, writes no reminder and calls no email service when its sync fails", async () => {
		const id = await addItem("needs_attention");
		await env.DB.prepare(
			"UPDATE plaid_items SET reconnect_emailed_at = '2026-10-06 04:00:00' WHERE id = ?",
		)
			.bind(id)
			.run();

		const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
			if (String(url).endsWith("/accounts/get")) {
				return response({ accounts: [] });
			}

			return response(
				{ error_type: "API_ERROR", request_id: "request-safe" },
				500,
			);
		});

		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});

		const result = await syncAllItems(enabledEnv, fetchImpl, Date.now, false, {
			retryFlagged: true,
		});

		expect(result).toMatchObject({ synced: 0, failed: 1 });
		expect(
			await env.DB.prepare(
				"SELECT status, reconnect_emailed_at FROM plaid_items WHERE id = ?",
			)
				.bind(id)
				.first(),
		).toEqual({
			status: "needs_attention",
			reconnect_emailed_at: "2026-10-06 04:00:00",
		});

		// Only Plaid is called: no reminder or email service is reached from the sync.
		for (const [url] of fetchImpl.mock.calls) {
			expect(String(url)).toMatch(/plaid|sandbox|production/);
		}

		error.mockRestore();
	});

	it("still skips a disconnected Item", async () => {
		const id = await addItem();
		await env.DB.prepare(
			"UPDATE plaid_items SET disconnected_at = datetime('now') WHERE id = ?",
		)
			.bind(id)
			.run();
		const fetchImpl = fakePlaid();

		expect(await syncAllItems(enabledEnv, fetchImpl)).toMatchObject({
			synced: 0,
			skipped: 0,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("skips a flagged Item in a manual Sync now: no Plaid call, and its flag and reminder stay", async () => {
		const id = await addItem("needs_attention");
		await env.DB.prepare(
			"UPDATE plaid_items SET reconnect_emailed_at = '2026-10-06 04:00:00' WHERE id = ?",
		)
			.bind(id)
			.run();
		const fetchImpl = fakePlaid();

		expect(await syncAllItems(enabledEnv, fetchImpl, Date.now, true)).toEqual({
			added: 0,
			modified: 0,
			changedIds: [],
			synced: 0,
			skipped: 0,
			busy: 0,
			failed: 0,
			failedBanks: [],
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(
			await env.DB.prepare(
				"SELECT status, reconnect_emailed_at FROM plaid_items WHERE id = ?",
			)
				.bind(id)
				.first(),
		).toEqual({
			status: "needs_attention",
			reconnect_emailed_at: "2026-10-06 04:00:00",
		});
	});

	it("leaves an ok Item's status and reminder as they were", async () => {
		const id = await addItem();
		await env.DB.prepare(
			"UPDATE plaid_items SET reconnect_emailed_at = NULL WHERE id = ?",
		)
			.bind(id)
			.run();

		expect(await syncAllItems(enabledEnv, fakePlaid())).toMatchObject({
			synced: 1,
		});
		expect(
			await env.DB.prepare(
				"SELECT status, reconnect_emailed_at FROM plaid_items WHERE id = ?",
			)
				.bind(id)
				.first(),
		).toEqual({ status: "ok", reconnect_emailed_at: null });
	});

	it("lists the rows every bank added, so the sort that follows asks about those", async () => {
		await addItem();
		await addItem();
		const result = await syncAllItems(enabledEnv, fakePlaid());

		const { results } = await env.DB.prepare(
			"SELECT id FROM transactions ORDER BY id",
		).all<{ id: number }>();

		expect(results).toHaveLength(2);
		expect([...result.changedIds].sort((a, b) => a - b)).toEqual(
			results.map((row) => row.id),
		);
	});

	it("counts what the banks changed apart from what they added, so a sort can follow either", async () => {
		await addItem();
		await addItem();
		vi.spyOn(console, "log").mockImplementation(() => {});
		const fetchImpl = fakePlaid();
		fetchImpl.mockImplementation(async (url, init) => {
			const body: { access_token: string } = JSON.parse(String(init?.body));

			if (String(url).endsWith("/accounts/get"))
				return response({
					accounts: [
						{
							account_id: `account-${body.access_token}`,
							name: "Checking",
							type: "depository",
							balances: { current: 10 },
						},
					],
				});

			const transaction = (id: string) => ({
				transaction_id: id,
				account_id: `account-${body.access_token}`,
				date: "2026-09-27",
				amount: 1,
				name: "SHOP",
				pending: false,
			});

			return response({
				added: [],
				modified: [transaction("a"), transaction("b")],
				removed: [],
				next_cursor: "next",
				has_more: false,
			});
		});

		const result = await syncAllItems(enabledEnv, fetchImpl);
		expect(result).toMatchObject({ added: 0, modified: 4, synced: 2 });
	});

	it("continues after one Item fails", async () => {
		await addItem();
		await addItem();
		const fetchImpl = fakePlaid();
		let accountsCalls = 0;
		fetchImpl.mockImplementation(async (url, init) => {
			const body: { access_token: string } = JSON.parse(String(init?.body));

			if (String(url).endsWith("/accounts/get") && accountsCalls++ === 0) {
				return response(
					{ error_type: "API_ERROR", request_id: "request-safe" },
					500,
				);
			}

			if (String(url).endsWith("/accounts/get"))
				return response({
					accounts: [
						{
							account_id: `account-${body.access_token}`,
							name: "Checking",
							type: "depository",
							balances: { current: 10 },
						},
					],
				});

			return response({
				added: [],
				modified: [],
				removed: [],
				next_cursor: "next",
				has_more: false,
			});
		});

		expect(await syncAllItems(enabledEnv, fetchImpl)).toEqual({
			added: 0,
			modified: 0,
			changedIds: [],
			synced: 1,
			skipped: 0,
			busy: 0,
			failed: 1,
			failedBanks: ["Bank"],
		});
		expect(accountsCalls).toBe(2);
	});

	it("limits attempts per Item and records failed attempts", async () => {
		const fresh = await addItem();
		const stale = await addItem();
		await env.DB.prepare(
			"UPDATE plaid_items SET last_sync_attempt_at = datetime('now') WHERE id = ?",
		)
			.bind(fresh)
			.run();
		const fetchImpl = fakePlaid();
		expect(
			await syncAllItems(enabledEnv, fetchImpl, Date.now, true),
		).toMatchObject({ synced: 1, skipped: 1, busy: 1 });

		const staleAttempt = await env.DB.prepare(
			"SELECT last_sync_attempt_at FROM plaid_items WHERE id = ?",
		)
			.bind(stale)
			.first<{ last_sync_attempt_at: string | null }>();

		expect(staleAttempt?.last_sync_attempt_at).not.toBeNull();
	});

	it("lets only one of two overlapping manual syncs claim a bank", async () => {
		await addItem();
		let statusChecks = 0;

		const db = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						// Drizzle renders the status read in lower case with quoted names (#963).
						if (sql.startsWith('select "status" from "plaid_items"'))
							statusChecks += 1;

						return target.prepare(sql);
					};
				}

				return forwardMember(target, prop);
			},
		});

		vi.spyOn(console, "log").mockImplementation(() => {});
		const both = { ...enabledEnv, DB: db };
		const fetchImpl = fakePlaid();

		const [first, second] = await Promise.all([
			syncAllItems(both, fetchImpl, Date.now, true),
			syncAllItems(both, fetchImpl, Date.now, true),
		]);

		expect(first.synced + second.synced).toBe(1);
		expect(first.busy + second.busy).toBe(1);
		// The loser never got past the claim, so only one status check ran.
		expect(statusChecks).toBe(1);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("counts a live Item lock as skipped and busy", async () => {
		const id = await addItem();
		await env.DB.prepare(
			"UPDATE plaid_items SET sync_locked_until = datetime('now', '+5 minutes') WHERE id = ?",
		)
			.bind(id)
			.run();

		expect(await syncAllItems(enabledEnv, fakePlaid())).toEqual({
			added: 0,
			modified: 0,
			changedIds: [],
			synced: 0,
			skipped: 1,
			busy: 1,
			failed: 0,
			failedBanks: [],
		});
	});

	it("stops starting Items after the twelve-minute budget", async () => {
		await addItem();
		await addItem();
		const fetchImpl = fakePlaid();
		const times = [0, 0, 12 * 60 * 1000 + 1];

		expect(
			await syncAllItems(enabledEnv, fetchImpl, () => times.shift() ?? 0),
		).toEqual({
			added: 1,
			modified: 0,
			changedIds: expect.any(Array),
			synced: 1,
			skipped: 1,
			busy: 0,
			failed: 0,
			failedBanks: [],
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("rechecks an Item's status just before syncing it", async () => {
		await addItem();
		const second = await addItem();
		const fetchImpl = fakePlaid();

		// The second bank is disconnected after the run has listed the banks and before it reaches that bank's own check.
		// The banks sync side by side, so the change lands as the list is read, not during the first bank's sync.
		const afterTheList = (sql: string) => {
			const statement = env.DB.prepare(sql);

			// Drizzle renders the bank list in lower case with quoted names (#963).
			if (!sql.includes('select "id", "institution_name" from "plaid_items"'))
				return statement;

			// Drizzle reads a select's rows with bind(...).raw(), so the stub stands in for that path.
			return {
				bind: (...values: unknown[]) => {
					const bound = statement.bind(...values);

					return {
						raw: async () => {
							const listed = await bound.raw();

							await env.DB.prepare(
								"UPDATE plaid_items SET disconnected_at = datetime('now') WHERE id = ?",
							)
								.bind(second)
								.run();

							return listed;
						},
					};
				},
			};
		};

		const racing = {
			...enabledEnv,
			DB: Object.assign(Object.create(env.DB), { prepare: afterTheList }),
		};

		expect(await syncAllItems(racing, fetchImpl)).toEqual({
			added: 1,
			modified: 0,
			changedIds: expect.any(Array),
			synced: 1,
			skipped: 1,
			busy: 0,
			failed: 0,
			failedBanks: [],
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("logs only the row id and error name for a non-Plaid failure", async () => {
		const id = await addItem();
		await env.DB.prepare(
			"UPDATE plaid_items SET access_token_encrypted = ? WHERE id = ?",
		)
			.bind(new TextEncoder().encode("private-token"), id)
			.run();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		expect(await syncAllItems(enabledEnv, fakePlaid())).toEqual({
			added: 0,
			modified: 0,
			changedIds: [],
			synced: 0,
			skipped: 0,
			busy: 0,
			failed: 1,
			failedBanks: ["Bank"],
		});
		expect(error.mock.calls).toEqual([
			[`plaid daily sync: item ${id} failed Error`],
		]);
		expect(JSON.stringify(error.mock.calls)).not.toMatch(
			/private-token|Bank|person@example\.com|token-|amount/,
		);
	});

	it("logs only request IDs and the final counts", async () => {
		await addItem();
		await addItem();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let calls = 0;
		const fetchImpl = fakePlaid();
		fetchImpl.mockImplementation(async () => {
			calls += 1;

			return response(
				{ error_type: "API_ERROR", request_id: `request-${calls}` },
				500,
			);
		});

		await syncAllItems(enabledEnv, fetchImpl);

		expect(log.mock.calls).toEqual([
			["plaid daily sync: synced 0, skipped 0, failed 2"],
		]);
		// The banks sync side by side, so their lines interleave: each bank's two lines are there, in no fixed order
		// between banks, and nothing else is logged.
		const lines = error.mock.calls.map(([line]) => String(line)).sort();

		expect(lines).toEqual([
			expect.stringMatching(
				/^plaid daily sync: item \d+ failed plaid request-1$/,
			),
			expect.stringMatching(
				/^plaid daily sync: item \d+ failed plaid request-2$/,
			),
			"plaid sync error request-1",
			"plaid sync error request-2",
		]);
	});

	it("counts a failed status check as failed and carries on", async () => {
		const first = await addItem();
		await addItem();
		let statusChecks = 0;

		// A DB whose first per-Item status read throws; every other query is real.
		const db = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						if (
							sql.startsWith('select "status" from "plaid_items"') &&
							++statusChecks === 1
						) {
							throw new Error("D1 unavailable");
						}

						return target.prepare(sql);
					};
				}

				return forwardMember(target, prop);
			},
		});

		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});

		expect(await syncAllItems({ ...enabledEnv, DB: db }, fakePlaid())).toEqual({
			added: 1,
			modified: 0,
			changedIds: expect.any(Array),
			synced: 1,
			skipped: 0,
			busy: 0,
			failed: 1,
			failedBanks: ["Bank"],
		});
		expect(error).toHaveBeenCalledWith(
			`plaid daily sync: item ${first} failed Error`,
		);
	});
});

describe("syncAllItems and a completion that loses its lease", () => {
	beforeEach(async () => {
		vi.restoreAllMocks();
		await env.DB.batch([
			env.DB.prepare("DELETE FROM transactions"),
			env.DB.prepare("DELETE FROM accounts"),
			env.DB.prepare("DELETE FROM plaid_items"),
		]);
	});

	// The database the daily run sees, where a newer run takes the lease just ahead of the bank's completion write.
	function stealLeaseAtCompletion(id: number): D1Database {
		let fired = false;

		return new Proxy(env.DB, {
			get(target, prop) {
				if (prop !== "prepare") {
					return forwardMember(target, prop);
				}

				return (sql: string) => {
					const statement = target.prepare(sql);

					if (
						fired ||
						!sql.startsWith("UPDATE plaid_items SET connection_revision")
					) {
						return statement;
					}

					// A Proxy keeps the statement's type and changes only bind, so the newer run's lease write goes first.
					return new Proxy(statement, {
						get(inner, innerProp) {
							if (innerProp !== "bind") return forwardMember(inner, innerProp);

							return (...values: unknown[]) => {
								const bound = inner.bind(...values);

								return {
									run: async () => {
										fired = true;
										await target
											.prepare(
												"UPDATE plaid_items SET sync_lock_id = 'newer-run' WHERE id = ?",
											)
											.bind(id)
											.run();

										return bound.run();
									},
								};
							};
						},
					});
				};
			},
		});
	}

	it("counts the bank as failed, and the next run syncs it", async () => {
		const id = await addItem();
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});

		expect(
			await syncAllItems(
				{ ...enabledEnv, DB: stealLeaseAtCompletion(id) },
				fakePlaid(),
			),
		).toMatchObject({ synced: 0, failed: 1, failedBanks: ["Bank"] });
		expect(errors).toHaveBeenCalledWith(
			expect.stringContaining(`item ${id} failed`),
		);

		// The newer run finishes and lets go of the lease.
		await env.DB.prepare(
			"UPDATE plaid_items SET sync_locked_until = NULL, sync_lock_id = NULL WHERE id = ?",
		)
			.bind(id)
			.run();

		expect(await syncAllItems(enabledEnv, fakePlaid())).toMatchObject({
			synced: 1,
			failed: 0,
		});
		expect(
			await env.DB.prepare("SELECT status FROM plaid_items WHERE id = ?")
				.bind(id)
				.first(),
		).toEqual({ status: "ok" });
		errors.mockRestore();
	});
});
