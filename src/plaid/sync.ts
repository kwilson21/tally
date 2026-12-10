import { householdToday } from "../dates";
import {
	markNeedsAttention,
	markSyncSucceeded,
	readSeen,
} from "../db/plaid-items";
import {
	commitSyncPage,
	readKnownPlaidAccountIds,
	readSyncItem,
} from "../db/plaid-sync";
import { lookupEnvOpen } from "../lookup/gate";
import { afterSync } from "./after-sync";
import { type PlaidEnv, PlaidError, plaidPost } from "./client";
import { loginStillBroken } from "./login-broken";
import {
	type PlaidAccount,
	readAccountsAnswer,
	readSyncPage,
	type SyncResponse,
} from "./sync-answers";
import { withSyncLease } from "./sync-lease";
import { decryptToken } from "./token-crypto";

/** How many times one run starts an update again after Plaid says it changed mid-pagination. */
const SYNC_RESTARTS = 3;

type SyncEnv = PlaidEnv & {
	DB: D1Database;
	TOKEN_ENCRYPTION_KEY?: string;
	DEMO?: string;
	TAVILY_API_KEY?: string;
};

/** Plaid's transactions_update_status once the Item's 90-day history is in (spec §5, #581). */
const HISTORICAL_UPDATE_COMPLETE = "HISTORICAL_UPDATE_COMPLETE";

/** The body of a /transactions/sync request. The cursor is sent only once Plaid has one. */
type SyncRequest = {
	access_token: string;
	count: number;
	cursor?: string;
};

/** Item errors that clear up on their own; every other ITEM_ERROR needs the person to fix the connection. */
export const TRANSIENT_ITEM_ERROR_CODES = [
	"PRODUCT_NOT_READY",
	"TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
] as const;

const transient = new Set<string>(TRANSIENT_ITEM_ERROR_CODES);

export type SyncSummary = {
	added: number;
	modified: number;
	removed: number;
	/**
	 * The ids of the transaction rows this sync added or modified, for the run that sorts them right
	 * after it (spec §8.6): one the bank posted under a new id is its pending row, which is the same row.
	 * Some may already be sorted or asked about; the run asks about the ones that aren't.
	 */
	changedIds: number[];
};

export type SyncResult = SyncSummary | { skipped: true };

async function handlePlaidError(
	env: SyncEnv,
	itemRowId: number,
	lockId: string,
	accessTokenEncrypted: ArrayBuffer,
	error: PlaidError,
	fetchImpl?: typeof fetch,
): Promise<never> {
	console.error(`plaid sync error ${error.request_id ?? ""}`.trim());

	if (
		error.error_type === "ITEM_ERROR" &&
		!transient.has(error.error_code ?? "")
	) {
		try {
			// The state read before Plaid is asked again, so a repair made meanwhile is not overwritten.
			const seen = await readSeen(env.DB, itemRowId);

			if (
				seen !== null &&
				(await loginStillBroken(env, accessTokenEncrypted, fetchImpl))
			) {
				await markNeedsAttention(env.DB, itemRowId, "login", { seen, lockId });
			}
		} catch {
			// The Plaid error is what the sync reports, so a failed read or flag never replaces it.
			console.error(`plaid login flag failed ${error.request_id ?? ""}`.trim());
		}
	}

	throw error;
}

/** Pulls every available page for one Item, committing each page and its cursor atomically. */
export async function syncItem(
	env: SyncEnv,
	itemRowId: number,
	fetchImpl?: typeof fetch,
	// The daily catch-up and Sync now sync every bank, then run the after-sync step once for all of them.
	// `historyComplete`: the webhook said Plaid's 90-day history is in, so this sync ran after it (#581).
	{
		runAfterSync = true,
		historyComplete = false,
	}: {
		runAfterSync?: boolean;
		historyComplete?: boolean;
	} = {},
): Promise<SyncResult> {
	const lockId = crypto.randomUUID();

	// The run holds the bank's lease for its whole body, and gives it back however the body ends (sync-lease.ts, #1164).
	return withSyncLease(env.DB, itemRowId, lockId, async () => {
		const item = await readSyncItem(env.DB, itemRowId);

		if (!item) throw new Error("Plaid Item not found");

		if (!env.TOKEN_ENCRYPTION_KEY)
			throw new Error("TOKEN_ENCRYPTION_KEY is required");

		const accessToken = await decryptToken(
			item.access_token_encrypted,
			env.TOKEN_ENCRYPTION_KEY,
		);

		let accounts: PlaidAccount[];

		try {
			accounts = readAccountsAnswer(
				await plaidPost(
					env,
					"/accounts/get",
					{ access_token: accessToken },
					fetchImpl,
				),
			);
		} catch (error) {
			if (!(error instanceof PlaidError)) throw error;

			return await handlePlaidError(
				env,
				itemRowId,
				lockId,
				item.access_token_encrypted,
				error,
				fetchImpl,
			);
		}

		const knownAccounts = new Set([
			...accounts.map((account) => account.account_id),
			...(await readKnownPlaidAccountIds(env.DB, itemRowId)),
		]);

		// The run goes on from the saved position. An update that changed while it was being paged starts again from its
		// first page's cursor (Plaid's rule), which an earlier run saved if it stored part of this update and stopped
		// (sync_update_cursor, decision 222); otherwise the saved position is itself where this update begins.
		const firstCursor =
			item.sync_update_cursor === null
				? item.sync_cursor
				: item.sync_update_cursor || null;

		let summary = { added: 0, modified: 0, removed: 0 };
		// Kept across a restart: the rows an abandoned pass wrote are still written.
		const changedIds = new Set<number>();
		const addedDuringRun = new Set<string>();
		// Pending transactions the bank dropped on an earlier page of this run, and where the run's saved
		// position is held while any waits (see below).
		const waitingDrops = new Set<string>();
		let holdAt: { cursor: string | null } | null = null;
		// Plaid said the 90-day history is in: by the webhook, or by a page's transactions_update_status. Kept across a
		// restart, since Plaid's report doesn't change with the pass (#581).
		let historyReported = historyComplete;

		// Saves one page: its rows and its position in one batch, then what follows the last page. `cursor` is the cursor
		// the page was asked for at, and `firstPage` is true for the first page of a pass (the run's first, or the first
		// after starting again), which begins the pass's counts and held drops anew.
		const savePage = async (
			page: SyncResponse,
			cursor: string | null,
			firstPage: boolean,
		) => {
			if (firstPage) {
				summary = { added: 0, modified: 0, removed: 0 };
				waitingDrops.clear();
				holdAt = null;
			}

			if (page.transactions_update_status === HISTORICAL_UPDATE_COMPLETE)
				historyReported = true;

			if (
				page.added.some(
					(transaction) => !knownAccounts.has(transaction.account_id),
				)
			) {
				throw new Error(
					"Plaid sync returned a transaction for an unknown account",
				);
			}

			const committed = await commitSyncPage(env.DB, {
				itemRowId,
				lockId,
				page,
				cursor,
				firstCursor,
				firstPage,
				accounts,
				today: firstPage ? await householdToday(env.DB) : null,
				lookupOpen: lookupEnvOpen(env),
				historyReported,
				waitingDrops,
				holdAt,
				addedDuringRun,
				changedIds,
			});

			holdAt = committed.holdAt;
			summary.added += committed.inserted;
			summary.modified += page.modified.length;
			summary.removed += page.removed.length;

			if (committed.inserted + page.modified.length + page.removed.length > 0) {
				console.log(
					`plaid sync: added ${committed.inserted}, modified ${page.modified.length}, removed ${page.removed.length}`,
				);
			}

			if (!page.has_more) {
				// Every page is in and this run still holds the lease, so the login works: a bank that needed attention is
				// fine again (decision 173). The store retries a completion that loses only to a change of state, so a
				// lost-race here means the lease was taken, or the bank kept changing through every try. Either way the
				// sync does not report success: the bank's flags are left alone, and the next run tries again.
				const completed = await markSyncSucceeded(env.DB, itemRowId, lockId);

				if (completed === "lost-race") {
					console.error(
						`plaid sync could not record its completion for item ${itemRowId}`,
					);
					throw new Error("Plaid sync could not record its completion");
				}

				if (runAfterSync) await afterSync(env.DB);
			}
		};

		// Page loop: ask Plaid, save each page atomically with its cursor, restart up to SYNC_RESTARTS times on
		// TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, and preserve the exact error on any failure.
		let cursor: string | null = item.sync_cursor;
		let firstPage = true;
		let restarts = 0;

		while (true) {
			let page: SyncResponse;

			try {
				// Pinned: each page is one D1 batch, sized for 100 rows (issue #418).
				const request: SyncRequest = {
					access_token: accessToken,
					count: 100,
				};

				// Plaid's cursor is empty until an Item's data is ready, and its reference documents only an omitted cursor
				// (the entire history of updates), so an empty one is sent as none.
				if (cursor) request.cursor = cursor;

				page = readSyncPage(
					await plaidPost(env, "/transactions/sync", request, fetchImpl),
				);
			} catch (error) {
				if (error instanceof PlaidError) {
					if (
						error.error_code ===
							"TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" &&
						restarts < SYNC_RESTARTS
					) {
						restarts += 1;
						console.error(
							`plaid sync mutation retry ${restarts} ${error.request_id ?? ""}`.trim(),
						);
						cursor = firstCursor;
						firstPage = true;
						continue;
					}

					return await handlePlaidError(
						env,
						itemRowId,
						lockId,
						item.access_token_encrypted,
						error,
						fetchImpl,
					);
				}

				if (error === null || error === undefined)
					throw new Error("Plaid sync stopped without a reason");

				throw error;
			}

			try {
				await savePage(page, cursor, firstPage);
			} catch (error) {
				if (error === null || error === undefined)
					throw new Error("Plaid sync stopped without a reason");

				throw error;
			}

			if (!page.has_more) return { ...summary, changedIds: [...changedIds] };

			cursor = page.next_cursor;
			firstPage = false;
		}
	});
}
