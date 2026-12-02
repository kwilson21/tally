// Runs one Plaid request about a bank and decides where the bank lands. Nothing here writes the bank's row:
// the caller saves the landing through src/plaid/item-store.ts.
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import {
	getItem,
	type PlaidEnv,
	type PlaidFailure,
	removeItem,
	TIMEOUT,
} from "./client";
import type { ConnectionState } from "./item-store";
import { decryptToken } from "./token-crypto";

/** Plaid refused, reported a problem, or could not be reached. It carries nothing: what Plaid answered is logged where it is asked. */
export class PlaidRefused extends Data.TaggedError("PlaidRefused") {}

/** The two things a request asks Plaid, for the bank the request is about. */
export class PlaidBank extends Context.Service<
	PlaidBank,
	{
		/** Succeeds when Plaid reports no problem with the bank's login. */
		readonly loginWorks: Effect.Effect<void, PlaidRefused>;
		/** Succeeds once Plaid has let the bank go, or already had. */
		readonly letGo: Effect.Effect<void, PlaidRefused>;
	}
>()("tally/plaid/PlaidBank") {}

/** A bank's state while it is still connected. */
export type LiveBankState = Exclude<ConnectionState, "disconnected">;

/** How a request ended: Plaid agreed, Plaid did not, or the bank took no request (it is disconnected). */
export type BankOutcome = "waiting" | "done" | "plaid_refused";

/**
 * How long a request or login check waits: the Plaid client's own timeout plus a margin so the client gives up first
 * and a late answer is judged consistently without racing the HTTP timeout.
 */
export const LOGIN_CHECK_WAIT = Duration.sum(
	Duration.fromInputUnsafe(TIMEOUT),
	Duration.fromInputUnsafe("5 seconds"),
);

/**
 * Where a request leaves the bank: the state it lands in, and whether Plaid agreed. A bank that is already
 * disconnected takes no request, so it stays disconnected with the outcome still "waiting".
 */
export const askBank = (
	from: ConnectionState,
	request: "FIX" | "DISCONNECT",
): Effect.Effect<
	{ state: ConnectionState; outcome: BankOutcome },
	never,
	PlaidBank
> => {
	if (from === "disconnected")
		return Effect.succeed({ state: from, outcome: "waiting" });

	const target: ConnectionState = request === "FIX" ? "ok" : "disconnected";

	return PlaidBank.use((plaid) =>
		request === "FIX" ? plaid.loginWorks : plaid.letGo,
	).pipe(
		Effect.timeout(LOGIN_CHECK_WAIT),
		Effect.as({ state: target, outcome: "done" as const }),
		// Plaid refused, reported a problem, or did not answer in time: the bank stays as it was.
		Effect.catch(() =>
			Effect.succeed({ state: from, outcome: "plaid_refused" as const }),
		),
	);
};

/**
 * Asks Plaid whether a bank's login still fails, for the sync after a login error and for the Plaid webhook (#1192).
 * Resolves true when it still fails: Plaid reports the problem, cannot be reached or refuses, answers too late, or
 * the wait ends. Resolves false only when Plaid says the login works.
 */
export const askLoginStillBroken = (
	wait: Duration.Input,
): Effect.Effect<boolean /* still broken */, never, PlaidBank> =>
	PlaidBank.use((plaid) => plaid.loginWorks).pipe(
		Effect.timeout(wait),
		Effect.as(false),
		// No answer in time, or Plaid refuses: the login counts as still broken.
		Effect.catch(() => Effect.succeed(true)),
	);

/** What Plaid's refusal may log: its request id, never a token (CLAUDE.md). */
function logRequestId(cause: PlaidFailure | PlaidRefused) {
	if (Predicate.isTagged(cause, "PlaidRefusal") && cause.request_id)
		console.error("Plaid request failed", { request_id: cause.request_id });
}

/**
 * Plaid, for one bank whose stored token the caller read. The login works when Plaid's item carries no error. Letting
 * go succeeds when Plaid removes the bank, and also when Plaid no longer knows it (ITEM_NOT_FOUND), so a retry after a
 * half-finished disconnect finishes. `fetchImpl` is the transport (the sync and the tests inject theirs).
 *
 * `loginCheck` is the login check's reading (decision 245), and changes two things and nothing else. Its login is still
 * broken unless Plaid's `error` field is null, so an item with no `error` field at all counts as broken (Fix connection
 * reads any truthy error as broken, and a missing field as working). A refusal logs nothing, as the check never has.
 */
export const plaidBankFor = (
	env: PlaidEnv,
	item: {
		access_token_encrypted: ArrayBuffer | Uint8Array | readonly number[];
	},
	options: { fetchImpl?: typeof fetch; loginCheck?: boolean } = {},
): PlaidBank["Service"] => {
	const token = Effect.tryPromise({
		try: () =>
			decryptToken(item.access_token_encrypted, env.TOKEN_ENCRYPTION_KEY ?? ""),
		catch: () => new PlaidRefused(),
	});

	const refused = (cause: PlaidFailure | PlaidRefused) => {
		if (!options.loginCheck) logRequestId(cause);

		return Effect.fail(new PlaidRefused());
	};

	return {
		loginWorks: token.pipe(
			Effect.flatMap((accessToken) =>
				getItem(env, accessToken, options.fetchImpl),
			),
			Effect.catch(refused),
			Effect.flatMap((result) => {
				const problem = options.loginCheck
					? result.item.error !== null
					: Boolean(result.item.error);

				return problem ? Effect.fail(new PlaidRefused()) : Effect.void;
			}),
		),
		letGo: token.pipe(
			Effect.flatMap((accessToken) =>
				removeItem(env, accessToken, options.fetchImpl),
			),
			Effect.asVoid,
			Effect.catch((cause) =>
				Predicate.isTagged(cause, "PlaidRefusal") &&
				cause.error_code === "ITEM_NOT_FOUND"
					? Effect.void
					: refused(cause),
			),
		),
	};
};
