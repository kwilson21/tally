// Runs one Plaid request about a bank and decides where the bank lands. Nothing here writes the bank's row:
// the caller saves the landing through src/plaid/item-store.ts.
import { err, ok, type Result, TaggedError } from "../result";
import {
	getItem,
	type PlaidEnv,
	type PlaidFailure,
	PlaidRefusal,
	removeItem,
	TIMEOUT_MS,
} from "./client";
import type { ConnectionState } from "./item-store";
import { decryptToken } from "./token-crypto";

/** Plaid refused, reported a problem, or could not be reached. It carries nothing: what Plaid answered is logged where it is asked. */
export class PlaidRefused extends TaggedError("PlaidRefused") {}

/** The two things a request asks Plaid, for the bank the request is about. */
export interface PlaidBank {
	/** Succeeds when Plaid reports no problem with the bank's login. */
	readonly loginWorks: () => Promise<Result<void, PlaidRefused>>;
	/** Succeeds once Plaid has let the bank go, or already had. */
	readonly letGo: () => Promise<Result<void, PlaidRefused>>;
}

/** A bank's state while it is still connected. */
export type LiveBankState = Exclude<ConnectionState, "disconnected">;

/** How a request ended: Plaid agreed, Plaid did not, or the bank took no request (it is disconnected). */
export type BankOutcome = "waiting" | "done" | "plaid_refused";

/**
 * How long a request or login check waits: the Plaid client's own timeout plus a margin so the client gives up first
 * and a late answer is judged consistently without racing the HTTP timeout.
 */
export const LOGIN_CHECK_WAIT_MS = TIMEOUT_MS + 5_000;
export const LOGIN_CHECK_WAIT = LOGIN_CHECK_WAIT_MS;

async function withTimeout<T>(
	run: Promise<T>,
	waitMs: number,
	onTimeout: () => T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		return await Promise.race([
			run,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(onTimeout()), waitMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Where a request leaves the bank: the state it lands in, and whether Plaid agreed. A bank that is already
 * disconnected takes no request, so it stays disconnected with the outcome still "waiting".
 */
export async function askBank(
	plaid: PlaidBank,
	from: ConnectionState,
	request: "FIX" | "DISCONNECT",
	waitMs: number = LOGIN_CHECK_WAIT_MS,
): Promise<{ state: ConnectionState; outcome: BankOutcome }> {
	if (from === "disconnected") return { state: from, outcome: "waiting" };

	const target: ConnectionState = request === "FIX" ? "ok" : "disconnected";

	try {
		const result = await withTimeout(
			request === "FIX" ? plaid.loginWorks() : plaid.letGo(),
			waitMs,
			() => err(new PlaidRefused()),
		);

		// Plaid refused, reported a problem, or did not answer in time: the bank stays as it was.
		return result.ok
			? { state: target, outcome: "done" }
			: { state: from, outcome: "plaid_refused" };
	} catch {
		return { state: from, outcome: "plaid_refused" };
	}
}

/**
 * Asks Plaid whether a bank's login still fails, for the sync after a login error and for the Plaid webhook (#1192).
 * Resolves true when it still fails: Plaid reports the problem, cannot be reached or refuses, answers too late, or
 * the wait ends. Resolves false only when Plaid says the login works.
 */
export async function askLoginStillBroken(
	plaid: PlaidBank,
	waitMs: number = LOGIN_CHECK_WAIT_MS,
): Promise<boolean /* still broken */> {
	try {
		const result = await withTimeout(plaid.loginWorks(), waitMs, () =>
			err(new PlaidRefused()),
		);

		// No answer in time, or Plaid refuses: the login counts as still broken.
		return !result.ok;
	} catch {
		return true;
	}
}

/** What Plaid's refusal may log: its request id, never a token (CLAUDE.md). */
function logRequestId(cause: PlaidFailure | PlaidRefused) {
	if (cause instanceof PlaidRefusal && cause.request_id)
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
): PlaidBank => {
	const token = async (): Promise<Result<string, PlaidRefused>> => {
		try {
			return ok(
				await decryptToken(
					item.access_token_encrypted,
					env.TOKEN_ENCRYPTION_KEY ?? "",
				),
			);
		} catch {
			return err(new PlaidRefused());
		}
	};

	const refused = (
		cause: PlaidFailure | PlaidRefused,
	): Result<never, PlaidRefused> => {
		if (!options.loginCheck) logRequestId(cause);

		return err(new PlaidRefused());
	};

	return {
		loginWorks: async () => {
			const accessToken = await token();

			if (!accessToken.ok) return accessToken;

			const result = await getItem(env, accessToken.value, options.fetchImpl);

			if (!result.ok) return refused(result.error);

			const problem = options.loginCheck
				? result.value.item.error !== null
				: Boolean(result.value.item.error);

			return problem ? err(new PlaidRefused()) : ok(undefined);
		},
		letGo: async () => {
			const accessToken = await token();

			if (!accessToken.ok) return accessToken;

			const result = await removeItem(
				env,
				accessToken.value,
				options.fetchImpl,
			);

			if (result.ok) return ok(undefined);

			if (
				result.error instanceof PlaidRefusal &&
				result.error.error_code === "ITEM_NOT_FOUND"
			) {
				return ok(undefined);
			}

			return refused(result.error);
		},
	};
};
