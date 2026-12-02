import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
	askBank,
	askLoginStillBroken,
	PlaidBank,
	PlaidRefused,
} from "../src/plaid/bank-request";
import type { ConnectionState } from "../src/plaid/item-store";

// The bank requests as stories: each row is the state the bank was in, what the person asked, what Plaid answered,
// and where the bank lands. Plaid here is a stand-in; nothing touches a database.

type Plaid = "agrees" | "refuses";

/** Runs a request against a stand-in Plaid, and says what Plaid was asked. */
async function ask(
	from: ConnectionState,
	request: "FIX" | "DISCONNECT",
	plaid: Plaid,
) {
	const asked: string[] = [];

	const answer = (what: string) =>
		Effect.suspend(() => {
			asked.push(what);

			return plaid === "agrees" ? Effect.void : Effect.fail(new PlaidRefused());
		});

	const landed = await Effect.runPromise(
		askBank(from, request).pipe(
			Effect.provideService(PlaidBank, {
				loginWorks: answer("login"),
				letGo: answer("let go"),
			}),
		),
	);

	return { ...landed, asked };
}

const LIVE = [
	"ok",
	"login_broken",
	"needs_relink",
	"login_broken_and_needs_relink",
] as const;

describe("Fix connection", () => {
	it.each(LIVE)(
		"a %s bank is ok once Plaid says the login works",
		async (from) => {
			expect(await ask(from, "FIX", "agrees")).toEqual({
				state: "ok",
				outcome: "done",
				asked: ["login"],
			});
		},
	);

	it.each(LIVE)(
		"a %s bank stays as it was when Plaid still reports a problem",
		async (from) => {
			expect(await ask(from, "FIX", "refuses")).toEqual({
				state: from,
				outcome: "plaid_refused",
				asked: ["login"],
			});
		},
	);
});

describe("Disconnect a bank", () => {
	it.each(LIVE)(
		"a %s bank is disconnected once Plaid has let it go",
		async (from) => {
			expect(await ask(from, "DISCONNECT", "agrees")).toEqual({
				state: "disconnected",
				outcome: "done",
				asked: ["let go"],
			});
		},
	);

	it.each(LIVE)(
		"a %s bank stays as it was when Plaid does not let it go",
		async (from) => {
			expect(await ask(from, "DISCONNECT", "refuses")).toEqual({
				state: from,
				outcome: "plaid_refused",
				asked: ["let go"],
			});
		},
	);
});

describe("a disconnected bank", () => {
	it.each(["FIX", "DISCONNECT"] as const)(
		"takes no %s, and Plaid is not asked",
		async (request) => {
			expect(await ask("disconnected", request, "agrees")).toEqual({
				state: "disconnected",
				outcome: "waiting",
				asked: [],
			});
		},
	);
});

// The login check (#1192, decision 245): the sync and the Plaid webhook ask whether a login error still stands. Where
// Plaid cannot be asked, or does not answer in time, the login is still broken: the opposite of Fix connection.

/** Asks the login check with a stand-in Plaid whose loginWorks answers as given, and says what Plaid was asked. */
async function checkLogin(
	loginWorks: Effect.Effect<void, PlaidRefused>,
	wait: Duration.Input = "2 seconds",
) {
	const asked: string[] = [];

	const stillBroken = await Effect.runPromise(
		askLoginStillBroken(wait).pipe(
			Effect.provideService(PlaidBank, {
				loginWorks: Effect.suspend(() => {
					asked.push("login");

					return loginWorks;
				}),
				letGo: Effect.void,
			}),
		),
	);

	return { stillBroken, asked };
}

describe("the login check", () => {
	it("says the login works once Plaid reports no problem", async () => {
		expect(await checkLogin(Effect.void)).toEqual({
			stillBroken: false,
			asked: ["login"],
		});
	});

	it("says the login is still broken while Plaid reports a problem", async () => {
		expect(await checkLogin(Effect.fail(new PlaidRefused()))).toEqual({
			stillBroken: true,
			asked: ["login"],
		});
	});

	it("says the login is still broken when Plaid does not answer in time", async () => {
		expect(await checkLogin(Effect.never, "20 millis")).toEqual({
			stillBroken: true,
			asked: ["login"],
		});
	});
});
