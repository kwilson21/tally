import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { plaidItems } from "../db/schema";
import { releaseLeaseSql, takeLeaseSql } from "../machines/plaid-lease";
import type { SyncResult } from "./sync";

// The bank's sync lease (#1164, decision 210): a run takes the lease, and the lease is given back on every way the run
// ends, a return, a throw, a refusal from Plaid or an abort. A lease that is not taken is never released, so nothing is
// given back that another run holds.

/**
 * Takes the bank's lease for `lockId`. True when this run holds it. False when a live lease is held or the bank is
 * disconnected: the run is skipped. Throws "Plaid Item not found" when the bank has no row.
 */
async function takeLease(
	db: D1Database,
	itemRowId: number,
	lockId: string,
): Promise<boolean> {
	const lock = await db
		.prepare(takeLeaseSql("?", "?"))
		.bind(lockId, itemRowId)
		.run();

	if (lock.meta.changes === 0) {
		const exists = await drizzle(db)
			.select({ id: plaidItems.id })
			.from(plaidItems)
			.where(eq(plaidItems.id, itemRowId))
			.get();

		if (!exists) throw new Error("Plaid Item not found");

		return false;
	}

	return true;
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new DOMException("The operation was aborted.", "AbortError");
}

function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return promise;

	if (signal.aborted) return Promise.reject(abortError(signal));

	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));

		signal.addEventListener("abort", onAbort, { once: true });

		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Runs `body` holding the bank's lease, and gives the lease back however the body ends (including an abort via
 * `signal`). Resolves with the body's result or `{ skipped: true }` when the lease is held; rejects with the body's own
 * error. A release that fails is logged with `itemRowId` only and does not change either.
 */
export async function withSyncLease(
	db: D1Database,
	itemRowId: number,
	lockId: string,
	body: () => Promise<SyncResult>,
	signal?: AbortSignal,
): Promise<SyncResult> {
	if (signal?.aborted) throw abortError(signal);

	const taken = await takeLease(db, itemRowId, lockId);

	if (!taken) {
		if (signal?.aborted) throw abortError(signal);

		return { skipped: true };
	}

	try {
		if (signal?.aborted) throw abortError(signal);

		return await raceWithAbort(body(), signal);
	} finally {
		try {
			await db.prepare(releaseLeaseSql("?", "?")).bind(itemRowId, lockId).run();
		} catch {
			// Only the item row id is logged: no error message, lock id, token or transaction detail.
			console.error(
				`plaid sync could not release its lease for item ${itemRowId}`,
			);
		}
	}
}
