import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	noteHouseholdMember,
	readBankSignInEmails,
	saveBankSignInEmails,
} from "../../src/db/reconnect";
import { resetDemo } from "../../src/demo/reset";
import handler from "../../src/index";
import { renderReconnectEmail } from "../../src/reconnect/email";
import {
	REMINDER_PACE_MS,
	reconnectRecipients,
	runReconnectReminders,
} from "../../src/reconnect/reminders";
import { recordSorting } from "../ai/record-sorting";
import { removeAddressOn } from "./sign-in-address";

// Every scheduled call here runs with a stand-in sorting binding, so no real instance starts (test/record-sorting.ts).
recordSorting();

const BASE = "http://tally.test";

const post = async (path: string, fields: Record<string, string>) => {
	const res = await exports.default.fetch(`${BASE}${path}`, {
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
};

beforeEach(async () => resetDemo(env.DB, "2026-10-07"));

// The Worker's scheduled handler, with DEMO as a string: a production deploy has DEMO "false", where the generated Env types only the demo's "true".
const scheduledWith: {
	scheduled(
		controller: ScheduledController,
		env: Omit<Env, "DEMO"> & { DEMO: string; RESEND_API_KEY?: string },
	): Promise<void>;
} = handler;

describe("reconnect reminder schedule", () => {
	it("uses household local dates for the three day cadence across UTC boundaries and DST", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status, reconnect_emailed_at) VALUES (905, 'Chase', X'', 'dana@example.com', 'needs_attention', '2026-03-07 04:30:00')",
		).run();
		const sent: string[] = [];

		const sendAt = async (date: string) =>
			runReconnectReminders(
				{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
				async () => {
					sent.push(date);

					return new Response("{}");
				},
				new Date(date),
			);

		await sendAt("2026-03-09T13:00:00Z"); // Mar 6 23:30 EST to Mar 9 09:00 EDT: three local dates.
		expect(sent).toHaveLength(1);
		await env.DB.prepare(
			"UPDATE plaid_items SET reconnect_emailed_at = '2026-10-30 04:00:00' WHERE id = 905",
		).run();
		await sendAt("2026-11-01T13:00:00Z"); // Two local dates across the fall-back boundary.
		expect(sent).toHaveLength(1);
		await sendAt("2026-11-02T13:00:00Z");
		expect(sent).toHaveLength(2);
	});

	it("claims before sending so a failed claim cannot cause duplicate mail, and releases a wholly failed claim", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (906, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		let failClaim = true;

		const db = new Proxy(env.DB, {
			get(target, property) {
				if (property === "prepare")
					return (sql: string) => {
						const statement = target.prepare(sql);

						// Drizzle writes the claim and the release as `update "plaid_items" set "reconnect_emailed_at" = ? ...` (the builder's own SQL text).
						if (
							sql.startsWith('update "plaid_items" set "reconnect_emailed_at"')
						)
							return new Proxy(statement, {
								get(inner, key) {
									if (key === "bind")
										return (...args: unknown[]) =>
											new Proxy(inner.bind(...args), {
												get(bound, method) {
													if (method === "run")
														return async () => {
															if (failClaim) {
																failClaim = false;
																throw new Error("D1 unavailable");
															}

															return bound.run();
														};

													if (method === "first")
														return bound.first.bind(bound);

													if (method === "all") return bound.all.bind(bound);

													return undefined;
												},
											});

									if (key === "first") return inner.first.bind(inner);

									if (key === "all") return inner.all.bind(inner);

									return undefined;
								},
							});

						return statement;
					};

				if (property === "batch") return target.batch.bind(target);

				return undefined;
			},
		});

		const sends: string[] = [];
		const production = { DB: db, DEMO: "false", RESEND_API_KEY: "test-key" };
		await expect(
			runReconnectReminders(
				production,
				async () => {
					sends.push("first");

					return new Response("{}");
				},
				new Date("2026-10-07T13:00:00Z"),
			),
		).rejects.toThrow();
		await runReconnectReminders(
			production,
			async () => {
				sends.push("second");

				return new Response("{}");
			},
			new Date("2026-10-08T13:00:00Z"),
		);
		expect(sends).toEqual(["second"]);
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (909, 'Wells Fargo', X'', 'dana@example.com', 'needs_attention')",
		).run();
		await runReconnectReminders(
			{
				...production,
				DB: env.DB,
				EMAIL: {
					send: async () => {
						throw new Error("fallback unavailable");
					},
				},
			},
			async () => new Response("failed", { status: 503 }),
			new Date("2026-10-09T13:00:00Z"),
		);

		const row = await env.DB.prepare(
			"SELECT reconnect_emailed_at FROM plaid_items WHERE id = 909",
		).first<{ reconnect_emailed_at: string | null }>();

		expect(row?.reconnect_emailed_at).toBeNull();
	});
	it("routes the 10:00 Worker invocation through the Resend fetch boundary", async () => {
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (904, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		const requested: string[] = [];

		const fetcher = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				requested.push(String(input));

				if (init)
					expect(JSON.parse(String(init.body)).from).toBe(
						"Tally <tally@notifs.thesuperhuman.us>",
					);

				return new Response("{}", { status: 200 });
			},
		);

		vi.stubGlobal("fetch", fetcher);
		await scheduledWith.scheduled(
			{ cron: "0 10 * * *", scheduledTime: 0, noRetry() {} },
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
		);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(requested[0]).toBe("https://api.resend.com/emails");
		expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).from).toBe(
			"Tally <tally@notifs.thesuperhuman.us>",
		);
		vi.unstubAllGlobals();
	});

	it("sends once when broken, waits two days, repeats at three days, and stops when fixed or disconnected", async () => {
		const sent: string[] = [];
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status, last_synced_at) VALUES (901, 'Chase', X'', 'dana@example.com', 'needs_attention', '2026-10-01 10:14:00')",
		).run();
		await env.DB.prepare(
			"INSERT INTO accounts (plaid_item_id, name, mask, type, balance_cents) VALUES (901, 'Checking', '4521', 'depository', 123456)",
		).run();
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		const production = { ...env, DEMO: "false", RESEND_API_KEY: "test-key" };
		await runReconnectReminders(
			production,
			async (_url, init) => {
				sent.push(String(init?.body));

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-07T13:00:00Z"),
		);
		expect(sent).toHaveLength(1);
		await runReconnectReminders(
			production,
			async () => {
				sent.push("unexpected");

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-09T13:00:00Z"),
		);
		expect(sent).toHaveLength(1);
		await runReconnectReminders(
			production,
			async (_url, init) => {
				sent.push(String(init?.body));

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-10T13:00:00Z"),
		);
		expect(sent).toHaveLength(2);
		await env.DB.prepare(
			"UPDATE plaid_items SET status = 'ok' WHERE id = 901",
		).run();
		await runReconnectReminders(
			production,
			async () => {
				sent.push("unexpected");

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-13T13:00:00Z"),
		);
		expect(sent).toHaveLength(2);
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status, disconnected_at) VALUES (902, 'Wells Fargo', X'', 'dana@example.com', 'needs_attention', '2026-10-06')",
		).run();
		await runReconnectReminders(
			production,
			async () => {
				sent.push("unexpected");

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-14T13:00:00Z"),
		);
		expect(sent).toHaveLength(2);
	});

	it("keeps a partial delivery claim and retries every recipient on the next three day pass", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com'), ('riley@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (910, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		const attempted: string[] = [];

		const production = {
			...env,
			DEMO: "false",
			RESEND_API_KEY: "test-key",
			EMAIL: {
				send: async ({ to, from }: { to: string; from: string }) => {
					attempted.push(`fallback:${to}`);
					expect(from).toBe("Tally <tally@notifs.thesuperhuman.us>");

					if (to === "riley@example.com")
						throw new Error("fallback unavailable");
				},
			},
		};

		const sendAt = (date: string) =>
			runReconnectReminders(
				production,
				async (_url, init) => {
					// SAFETY: deliver.ts sends Resend a JSON body whose `to` is the one recipient's address, a string.
					const body = JSON.parse(String(init?.body)) as { to: string };
					attempted.push(`resend:${body.to}`);

					return new Response("failed", {
						status: body.to === "riley@example.com" ? 503 : 200,
					});
				},
				new Date(date),
			);

		await sendAt("2026-10-07T13:00:00Z");

		const claim = await env.DB.prepare(
			"SELECT reconnect_emailed_at FROM plaid_items WHERE id = 910",
		).first<{ reconnect_emailed_at: string | null }>();

		expect(claim?.reconnect_emailed_at).not.toBeNull();
		expect(attempted).toEqual([
			"resend:dana@example.com",
			"resend:riley@example.com",
			"fallback:riley@example.com",
		]);
		await sendAt("2026-10-08T13:00:00Z");
		await sendAt("2026-10-09T13:00:00Z");
		expect(attempted).toHaveLength(3);
		await sendAt("2026-10-10T13:00:00Z");
		expect(attempted.slice(3)).toEqual([
			"resend:dana@example.com",
			"resend:riley@example.com",
			"fallback:riley@example.com",
		]);
	});

	it("emails three people at once and starts the fourth as soon as one is answered", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('a@example.com'), ('b@example.com'), ('c@example.com'), ('d@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (911, 'Chase', X'', 'a@example.com', 'needs_attention')",
		).run();

		const asked: string[] = [];
		const answer = new Map<string, () => void>();
		let threeAsked = () => {};

		const three = new Promise<void>((resolve) => {
			threeAsked = resolve;
		});

		// Each call to Resend is held open until the test answers it, so the calls in flight can be counted.
		const run = runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async (_url, init) => {
				// SAFETY: deliver.ts sends Resend a JSON body whose `to` is the one recipient's address, a string.
				const body = JSON.parse(String(init?.body)) as { to: string };
				asked.push(body.to);

				if (asked.length === 3) threeAsked();
				await new Promise<void>((resolve) => {
					answer.set(body.to, resolve);
				});

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-07T13:00:00Z"),
		);

		await three;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(asked).toEqual(["a@example.com", "b@example.com", "c@example.com"]);

		answer.get("a@example.com")?.();
		await vi.waitFor(() => expect(asked).toHaveLength(4));

		for (const send of answer.values()) send();
		await run;
		expect(asked[3]).toBe("d@example.com");
	});

	it("never starts more than ten sends in a second, however fast the answers come", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('a@example.com'), ('b@example.com'), ('c@example.com'), ('d@example.com'), ('e@example.com'), ('f@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (912, 'Chase', X'', 'a@example.com', 'needs_attention'), (913, 'Amex', X'', 'a@example.com', 'needs_attention')",
		).run();
		const startedAt: number[] = [];

		// Twelve sends over two banks, each answered at once.
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async () => {
				startedAt.push(Date.now());

				return new Response("{}", { status: 200 });
			},
			new Date("2026-10-07T13:00:00Z"),
		);

		expect(startedAt).toHaveLength(12);

		// Each send began at least the pace after the one before, so no second holds more than nine starts.
		for (let index = 1; index < startedAt.length; index += 1)
			expect(
				(startedAt[index] ?? 0) - (startedAt[index - 1] ?? 0),
			).toBeGreaterThanOrEqual(REMINDER_PACE_MS - 5);

		expect(
			(startedAt.at(-1) ?? 0) - (startedAt[0] ?? 0),
		).toBeGreaterThanOrEqual(11 * REMINDER_PACE_MS - 5);
	});

	it("times out stalled Resend for each recipient, falls back, releases a failed claim, and logs no address", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com'), ('riley@example.com')",
		).run();
		await env.DB.prepare(
			"UPDATE household_settings SET value = 'on' WHERE key = 'bank_sign_in_emails'",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (911, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();

		const fallback = vi.fn(async () => {
			throw new Error("fallback unavailable");
		});

		const log = vi.spyOn(console, "error").mockImplementation(() => {});

		const stalledFetch = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(init.signal?.reason),
						{
							once: true,
						},
					);
				}),
		);

		await runReconnectReminders(
			{
				...env,
				DEMO: "false",
				RESEND_API_KEY: "test-key",
				EMAIL: { send: fallback },
			},
			stalledFetch,
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);
		expect(stalledFetch).toHaveBeenCalledTimes(2);
		const [first, second] = stalledFetch.mock.calls;
		expect(JSON.parse(String(first?.[1]?.body)).to).toBe("dana@example.com");
		expect(JSON.parse(String(second?.[1]?.body)).to).toBe("riley@example.com");
		expect(first?.[1]?.signal).toBeInstanceOf(AbortSignal);
		expect(second?.[1]?.signal).toBeInstanceOf(AbortSignal);
		expect(first?.[1]?.signal).not.toBe(second?.[1]?.signal);
		expect(fallback).toHaveBeenCalledTimes(2);

		const claim = await env.DB.prepare(
			"SELECT reconnect_emailed_at FROM plaid_items WHERE id = 911",
		).first<{ reconnect_emailed_at: string | null }>();

		expect(claim?.reconnect_emailed_at).toBeNull();
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0]?.[0]).toBe(
			"reconnect reminders: 0 sent, 2 failed (resend timeout or error, email fallback error)",
		);
		expect(log.mock.calls[0]?.[0]).not.toContain("dana@example.com");
		expect(log.mock.calls[0]?.[0]).not.toContain("riley@example.com");
		log.mockRestore();
	});

	it("logs one safe count line for a clean run", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		await env.DB.prepare(
			"UPDATE household_settings SET value = 'on' WHERE key = 'bank_sign_in_emails'",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (913, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async () => new Response("{}", { status: 200 }),
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0]?.[0]).toBe(
			"reconnect reminders: 1 sent, 0 failed",
		);
		log.mockRestore();
	});

	it("logs one zero-count line when no bank is due or no one can be emailed, and nothing with the switch Off", async () => {
		const production = {
			...env,
			DEMO: "false",
			RESEND_API_KEY: "test-key",
		};

		const mustNotSend = async () => {
			throw new Error("must not send");
		};

		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await saveBankSignInEmails(env.DB, true);
		await runReconnectReminders(
			production,
			mustNotSend,
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);
		expect(log.mock.calls.map(([line]) => line)).toEqual([
			"reconnect reminders: 0 sent, 0 failed",
		]);
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (914, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		log.mockClear();
		await runReconnectReminders(
			production,
			mustNotSend,
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);
		expect(log.mock.calls.map(([line]) => line)).toEqual([
			"reconnect reminders: 0 sent, 0 failed",
		]);
		await saveBankSignInEmails(env.DB, false);
		log.mockClear();
		await runReconnectReminders(
			production,
			mustNotSend,
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);
		expect(log).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it("logs provider failures without recipient addresses and releases the claim", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('private@example.com')",
		).run();
		await env.DB.prepare(
			"UPDATE household_settings SET value = 'on' WHERE key = 'bank_sign_in_emails'",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (912, 'Chase', X'', 'private@example.com', 'needs_attention')",
		).run();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async () => new Response("{}", { status: 422 }),
			new Date("2026-10-07T13:00:00Z"),
			() => AbortSignal.timeout(10),
		);

		const claim = await env.DB.prepare(
			"SELECT reconnect_emailed_at FROM plaid_items WHERE id = 912",
		).first<{ reconnect_emailed_at: string | null }>();

		expect(claim?.reconnect_emailed_at).toBeNull();
		expect(log.mock.calls[0]?.[0]).toBe(
			"reconnect reminders: 0 sent, 1 failed (resend 422)",
		);
		expect(log.mock.calls[0]?.[0]).not.toContain("private@example.com");
		log.mockRestore();
	});

	it("sends individually to recent members, falls back after a Resend failure, and skips Off and demo", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com'), ('riley@example.com')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (903, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		const sentTo: string[] = [];

		const production = {
			...env,
			DEMO: "false",
			RESEND_API_KEY: "test-key",
			EMAIL: {
				send: async ({ to }: { to: string }) => {
					sentTo.push(to);
				},
			},
		};

		await runReconnectReminders(
			production,
			async (_url, init) => {
				// SAFETY: deliver.ts sends Resend a JSON body whose `to` is one recipient's address, a string; the expect below checks it.
				const body = JSON.parse(String(init?.body)) as {
					to: string[] | string;
				};

				expect(body.to).toBeTypeOf("string");

				return new Response("{}", { status: 503 });
			},
			new Date("2026-10-07T13:00:00Z"),
		);
		expect(sentTo.sort()).toEqual(["dana@example.com", "riley@example.com"]);
		await saveBankSignInEmails(env.DB, false);
		await runReconnectReminders(
			production,
			async () => {
				throw new Error("must not send");
			},
			new Date("2026-10-08T13:00:00Z"),
		);
		await saveBankSignInEmails(env.DB, true);
		await runReconnectReminders(
			{ ...production, DEMO: "true" },
			async () => {
				throw new Error("demo must not send");
			},
			new Date("2026-10-08T13:00:00Z"),
		);
		expect(sentTo).toHaveLength(2);
	});

	it("says Tally hasn't synced since before it recorded a sync time when none is known or it is unreadable", () => {
		for (const lastSyncedAt of [null, "not a time"]) {
			const email = renderReconnectEmail(
				{
					bank: "Chase",
					lastSyncedAt,
					accounts: [{ name: "Checking", mask: "4521" }],
				},
				"America/New_York",
			);

			expect(email.html).toContain(
				"since before Tally recorded the last sync time.",
			);
			expect(email.text).toContain(
				"since before Tally recorded the last sync time.",
			);
			expect(email.html).not.toContain("Invalid Date");
			expect(email.text).not.toContain("Invalid Date");
		}
	});

	it("renders names, both account endings and last sync, never balances or dollar amounts", () => {
		const email = renderReconnectEmail(
			{
				bank: "Chase",
				lastSyncedAt: "2026-10-01 10:14:00",
				accounts: [
					{ name: "Checking", mask: "4521" },
					{ name: "Savings", mask: "1180" },
				],
			},
			"America/New_York",
		);

		expect(email.subject).toBe("Chase needs you to sign in again");
		expect(email.html).toContain("Checking ••4521");
		expect(email.html).toContain("Checking, ending in 4521");
		expect(email.text).toContain("Checking, ending in 4521");
		expect(email.text).toContain("Savings, ending in 1180");
		expect(email.text).toContain("Oct 1 at 6:14 AM");
		expect(email.html).toContain("Open Accounts");
		expect(email.text).not.toMatch(/\$\s?\d/);
	});
});

/** The bank sign-in emails block: from its wrapper to the people list that follows it in Household. */
const emailsBlock = (html: string) =>
	html.split('id="household-emails"')[1]?.split('id="household-people"')[0] ??
	"";

/** The Remove button for one address, found by its accessible name ("Remove <email>"). */
const removeButton = (block: string, email: string) =>
	block
		.split("<button")
		.find((part) =>
			part.includes(`Remove<span class="sr-only"> ${email}</span>`),
		) ?? "";

/** The disclosure's summary tag, whichever attributes it carries. */
const summaryTag = (block: string) => block.match(/<summary[^>]*>/)?.[0] ?? "";

describe("bank sign-in reminder Settings", () => {
	it("shows and emails only members seen within the last 90 days", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email, last_seen_at) VALUES ('old@example.com', datetime('now', '-91 days')), ('recent@example.com', datetime('now', '-89 days'))",
		).run();
		const response = await exports.default.fetch(`${BASE}/settings/household`);
		const settingsHtml = await response.text();
		const reminders = emailsBlock(settingsHtml);
		expect(reminders).toContain("recent@example.com");
		expect(reminders).not.toContain("old@example.com");
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (911, 'Chase', X'', 'recent@example.com', 'needs_attention')",
		).run();
		const sent: string[] = [];
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async (_url, init) => {
				sent.push(JSON.parse(String(init?.body)).to);

				return new Response("{}");
			},
			new Date(),
		);
		expect(sent).toEqual(["recent@example.com"]);
	});

	it("saves the household switch, keeps the disclosure open and focuses the switch", async () => {
		const { res, html } = await post("/settings/bank-sign-in-emails", {});
		expect(await readBankSignInEmails(env.DB)).toBe(false);
		const block = emailsBlock(html);
		expect(block).toContain(">Off<");
		expect(block).toMatch(/<details [^>]*open=""/);
		expect(block).toMatch(/id="bank-sign-in-emails"[^>]*autofocus/);
		expect(block).toMatch(/<noscript>[\s\S]*Save[\s\S]*<\/noscript>/);
		expect(block).not.toMatch(/id="bank-sign-in-emails"[^>]*checked/);
		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toMatchObject({
			toast: { message: "Saved bank sign-in emails", type: "success" },
			announce: "Bank sign-in emails Off.",
		});

		const on = await post("/settings/bank-sign-in-emails", { enabled: "on" });
		expect(JSON.parse(on.res.headers.get("HX-Trigger") ?? "{}").announce).toBe(
			"Bank sign-in emails On.",
		);
		expect(await readBankSignInEmails(env.DB)).toBe(true);
		const onBlock = emailsBlock(on.html);
		expect(onBlock).toMatch(/id="bank-sign-in-emails"[^>]*checked/);
		expect(onBlock).toMatch(/id="bank-sign-in-emails"[^>]*autofocus/);
	});

	it("keeps the address disclosure open and focuses the next Remove or its summary", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);

		const removed = await post("/settings/bank-sign-in-emails", {
			remove: "dana@example.com",
		});

		const block = emailsBlock(removed.html);
		expect(block).toMatch(/<details [^>]*open=""/);
		expect(removeButton(block, "riley@example.com")).toContain('autofocus=""');
		expect(removeButton(block, "dana@example.com")).toBe("");

		const last = await post("/settings/bank-sign-in-emails", {
			remove: "riley@example.com",
		});

		const emptyBlock = emailsBlock(last.html);
		expect(emptyBlock).toMatch(/<details [^>]*open=""/);
		expect(summaryTag(emptyBlock)).toContain('autofocus=""');
		expect(summaryTag(emptyBlock)).toContain("min-h-11");
		expect(emptyBlock).toContain("Who gets them");
	});

	it("Remove leaves the saved switch as it was", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);
		await saveBankSignInEmails(env.DB, true);

		// A Remove posts no `enabled` field, so the saved On must survive it.
		const removed = await post("/settings/bank-sign-in-emails", {
			remove: "dana@example.com",
		});

		expect(removed.res.status).toBe(200);
		expect(await readBankSignInEmails(env.DB)).toBe(true);
		await saveBankSignInEmails(env.DB, false);
		await post("/settings/bank-sign-in-emails", {
			remove: "riley@example.com",
		});
		expect(await readBankSignInEmails(env.DB)).toBe(false);
	});

	// A flip and a Remove share one queue on #household-emails, so each is answered in the order it was sent. The route
	// tests run them in sequence; the markup test covers the shared queue, and the e2e sends them while a reply is pending.
	it("a switch save then a Remove leave the switch On and the address gone", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);
		await saveBankSignInEmails(env.DB, false);
		await post("/settings/bank-sign-in-emails", { enabled: "on" });

		const removed = await post("/settings/bank-sign-in-emails", {
			enabled: "on",
			remove: "dana@example.com",
		});

		expect(await readBankSignInEmails(env.DB)).toBe(true);
		const block = emailsBlock(removed.html);
		expect(block).toMatch(/id="bank-sign-in-emails"[^>]*checked/);
		expect(block).not.toContain("dana@example.com");
		expect(block).toContain("riley@example.com");
	});

	it("a Remove then a switch save leave the switch On and the address gone", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);
		await saveBankSignInEmails(env.DB, false);
		await post("/settings/bank-sign-in-emails", {
			remove: "dana@example.com",
		});

		const flipped = await post("/settings/bank-sign-in-emails", {
			enabled: "on",
		});

		expect(await readBankSignInEmails(env.DB)).toBe(true);
		const block = emailsBlock(flipped.html);
		expect(block).toMatch(/id="bank-sign-in-emails"[^>]*checked/);
		expect(block).not.toContain("dana@example.com");
		expect(block).toContain("riley@example.com");
	});

	it("shows the people the switch goes to as round initials, with their addresses read aloud", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);
		const response = await exports.default.fetch(`${BASE}/settings/household`);
		const block = emailsBlock(await response.text());
		expect(block).toContain(
			'<p class="sr-only">Goes to dana@example.com, riley@example.com</p>',
		);

		const initials =
			block.split('<ul aria-hidden="true"')[1]?.split("</ul>")[0] ?? "";

		expect(
			[...initials.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map(
				(match) => match[1],
			),
		).toEqual(["D", "R"]);
	});

	it("shows no initials and no sentence about who gets the emails when no one has signed in", async () => {
		const response = await exports.default.fetch(`${BASE}/settings/household`);
		const block = emailsBlock(await response.text());
		expect(block).not.toContain("Goes to");
		expect(block).not.toContain('<ul aria-hidden="true"');
		expect(block).toContain("Who gets them");
		expect(block).toContain(
			"Everyone who has signed in to Tally in the last 90 days.",
		);
	});

	it("focuses the address that takes the removed row's place, or the one before it when it was last", async () => {
		await noteHouseholdMember(env.DB, "amy@example.com", 100);
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await noteHouseholdMember(env.DB, "riley@example.com", 100);

		const middle = await post("/settings/bank-sign-in-emails", {
			remove: "dana@example.com",
		});

		const afterMiddle = emailsBlock(middle.html);
		expect(removeButton(afterMiddle, "riley@example.com")).toContain(
			'autofocus=""',
		);
		expect(removeButton(afterMiddle, "amy@example.com")).not.toContain(
			"autofocus",
		);

		const last = await post("/settings/bank-sign-in-emails", {
			remove: "riley@example.com",
		});

		const afterLast = emailsBlock(last.html);
		expect(removeButton(afterLast, "amy@example.com")).toContain(
			'autofocus=""',
		);
	});

	it("places the Bank sign-in emails switch in Household, after the time zone", async () => {
		const response = await exports.default.fetch(`${BASE}/settings/household`);
		const html = await response.text();

		const order = [
			'id="household"',
			'id="time-zone"',
			'id="bank-sign-in-emails"',
		].map((marker) => html.indexOf(marker));

		expect(order.every((index) => index > -1)).toBe(true);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(html).not.toContain('id="reminders"');
		expect(html).not.toContain("Reminders");
		expect(html).toContain("Who gets them");
		expect(html).toContain(
			"Everyone who has signed in to Tally in the last 90 days.",
		);
	});

	it("restores a removed address only for a session issued after removal", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await removeAddressOn(env.DB, "dana@example.com", Date.now());
		await noteHouseholdMember(env.DB, "dana@example.com", 100);

		let row = await env.DB.prepare(
			"SELECT removed_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ removed_at: string | null }>();

		expect(row?.removed_at).not.toBeNull();
		await noteHouseholdMember(
			env.DB,
			"dana@example.com",
			Math.floor(Date.now() / 1000) - 1,
		);
		row = await env.DB.prepare(
			"SELECT removed_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ removed_at: string | null }>();
		expect(row?.removed_at).not.toBeNull();
		await noteHouseholdMember(
			env.DB,
			"dana@example.com",
			Math.floor(Date.now() / 1000) + 1,
		);
		row = await env.DB.prepare(
			"SELECT removed_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ removed_at: string | null }>();
		expect(row?.removed_at).toBeNull();
	});

	it("refreshes a member who isn't removed on a visit whose token has no issue time, without lowering the session", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await env.DB.prepare(
			"UPDATE household_members SET last_seen_at = datetime('now', '-91 days') WHERE email = ?",
		)
			.bind("dana@example.com")
			.run();
		const recipientsBefore = await reconnectRecipients(env.DB);
		expect(recipientsBefore.results.map(({ email }) => email)).not.toContain(
			"dana@example.com",
		);
		await noteHouseholdMember(env.DB, "dana@example.com", null);
		const recipientsAfter = await reconnectRecipients(env.DB);
		expect(recipientsAfter.results.map(({ email }) => email)).toContain(
			"dana@example.com",
		);

		const row = await env.DB.prepare(
			"SELECT session_issued_at, removed_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ session_issued_at: number; removed_at: string | null }>();

		expect(row).toEqual({ session_issued_at: 100, removed_at: null });
	});

	it("leaves a removed member's last visit alone when the visit has no issue time", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);
		await removeAddressOn(env.DB, "dana@example.com", Date.now());
		await env.DB.prepare(
			"UPDATE household_members SET last_seen_at = '2026-01-01 00:00:00' WHERE email = ?",
		)
			.bind("dana@example.com")
			.run();
		await noteHouseholdMember(env.DB, "dana@example.com", null);

		const row = await env.DB.prepare(
			"SELECT last_seen_at, removed_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ last_seen_at: string; removed_at: string | null }>();

		expect(row?.last_seen_at).toBe("2026-01-01 00:00:00");
		expect(row?.removed_at).not.toBeNull();
	});

	it("keeps the newest session a member has been seen with", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 200);
		await noteHouseholdMember(env.DB, "dana@example.com", 150);

		const row = await env.DB.prepare(
			"SELECT session_issued_at FROM household_members WHERE email = ?",
		)
			.bind("dana@example.com")
			.first<{ session_issued_at: number }>();

		expect(row?.session_issued_at).toBe(200);
	});

	it("Remove hides a known address and announces invalid and unknown address errors", async () => {
		await noteHouseholdMember(env.DB, "dana@example.com", 100);

		const removed = await post("/settings/bank-sign-in-emails", {
			remove: "dana@example.com",
		});

		expect(removed.res.status).toBe(200);

		const unknown = await post("/settings/bank-sign-in-emails", {
			remove: "missing@example.com",
		});

		expect(unknown.res.status).toBe(404);

		for (const [response, message, status] of [
			[unknown, "Address not found.", 404],
			[
				await post("/settings/bank-sign-in-emails", { remove: "bad" }),
				"Choose an address to remove.",
				400,
			],
		] as const) {
			expect(response.res.status).toBe(status);
			expect(response.html).toContain('role="alert"');
			expect(
				JSON.parse(response.res.headers.get("HX-Trigger") ?? "{}"),
			).toMatchObject({ toast: { message, type: "error" }, announce: message });
			expect(response.html).toContain(message);
			const block = emailsBlock(response.html);
			expect(block).toContain(`role="alert"`);
			expect(block).toContain(message);
			expect(block).toMatch(/<details [^>]*open=""/);
			expect(summaryTag(block)).toContain('autofocus=""');
			expect(
				JSON.parse(response.res.headers.get("HX-Trigger") ?? "{}").announce,
			).toContain(message);
		}

		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (907, 'Chase', X'', 'dana@example.com', 'needs_attention')",
		).run();
		const sent: string[] = [];
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async (_url, init) => {
				sent.push(String(init?.body));

				return new Response("{}");
			},
			new Date("2026-10-07T13:00:00Z"),
		);
		expect(sent).toHaveLength(0);
	});

	it("does not email members whose last sign-in was over 90 days ago", async () => {
		await env.DB.prepare(
			"INSERT INTO household_members (email, last_seen_at) VALUES ('old@example.com', '2026-07-08 12:59:59')",
		).run();
		await env.DB.prepare(
			"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (908, 'Chase', X'', 'old@example.com', 'needs_attention')",
		).run();
		const sent: string[] = [];
		await runReconnectReminders(
			{ ...env, DEMO: "false", RESEND_API_KEY: "test-key" },
			async (_url, init) => {
				sent.push(String(init?.body));

				return new Response("{}");
			},
			new Date("2026-10-07T13:00:00Z"),
		);
		expect(sent).toHaveLength(0);
	});

	it("keeps the reminder pass below D1's 1,000 statement invocation limit", async () => {
		await env.DB.batch(
			Array.from({ length: 100 }, (_, i) =>
				env.DB.prepare(
					"INSERT INTO plaid_items (id, institution_name, access_token_encrypted, linked_by, status) VALUES (?, ?, X'', 'dana@example.com', 'needs_attention')",
				).bind(1000 + i, `Bank ${i}`),
			),
		);
		await env.DB.prepare(
			"INSERT INTO household_members (email) VALUES ('dana@example.com')",
		).run();
		const prepare = vi.spyOn(env.DB, "prepare");

		await runReconnectReminders(
			{ DB: env.DB, DEMO: "false", RESEND_API_KEY: "test-key" },
			async () => new Response("{}"),
			new Date("2026-10-07T13:00:00Z"),
			undefined,
			// No pace between the hundred sends: this test counts statements, and the pace has its own test.
			0,
		);
		expect(prepare.mock.calls.length).toBeLessThan(1000);
		prepare.mockRestore();
	});
});
