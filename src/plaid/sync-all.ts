import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { plaidItems } from "../db/schema";
import { enabled } from "../routes/plaid";
import { afterSync } from "./after-sync";
import { type PlaidEnv, PlaidError } from "./client";
import { syncItem } from "./sync";
import {
	SYNC_BANKS_AT_ONCE,
	SYNC_COOLDOWN_SECONDS,
	SYNC_RUN_BUDGET_MS,
} from "./timing";

type SyncAllEnv = PlaidEnv & { DB: D1Database; DEMO?: string };

export type SyncAllResult = {
	added: number;
	/** Transactions the banks changed (a pending one posting, a corrected amount); `added` doesn't count them. */
	modified: number;
	/** The ids of the transaction rows the banks added or modified, for the run that sorts them (spec §8.6). */
	changedIds: number[];
	synced: number;
	skipped: number;
	/** Of the skipped: banks attempted within the last minute, or locked by a sync already running. */
	busy: number;
	failed: number;
	failedBanks: string[];
	/** Set when the household-wide step after the banks (rules, then bill matching) failed. */
	afterSyncFailed?: true;
};

type Bank = { id: number; institution_name: string };

/** How one bank's turn ended. A busy bank was attempted within the last minute, or is locked by a sync already running. */
type BankOutcome =
	| { kind: "skipped" }
	| { kind: "busy" }
	| { kind: "failed"; bank: string }
	| { kind: "synced"; added: number; modified: number; changedIds: number[] };

/** Adds one bank's outcome to the run's totals. */
function count(result: SyncAllResult, outcome: BankOutcome) {
	if (outcome.kind === "synced") {
		result.synced += 1;
		result.added += outcome.added;
		result.modified += outcome.modified;

		for (const id of outcome.changedIds) result.changedIds.push(id);
	} else if (outcome.kind === "failed") {
		result.failed += 1;
		result.failedBanks.push(outcome.bank);
	} else {
		result.skipped += 1;

		if (outcome.kind === "busy") result.busy += 1;
	}
}

/**
 * Syncs every healthy Plaid Item, a few at once, so one failure cannot stop the daily catch-up.
 * `retryFlagged` (the daily run only) also syncs a bank that needs attention (decision 173). Manual Sync now
 * leaves it out, so a flagged bank still answers "Fix the connection first.".
 */
export async function syncAllItems(
	env: SyncAllEnv,
	fetchImpl?: typeof fetch,
	now: () => number = Date.now,
	respectCooldown = false,
	{ retryFlagged = false }: { retryFlagged?: boolean } = {},
): Promise<SyncAllResult> {
	const startedAt = now();

	const result: SyncAllResult = {
		added: 0,
		modified: 0,
		changedIds: [],
		synced: 0,
		skipped: 0,
		busy: 0,
		failed: 0,
		failedBanks: [],
	};

	if (!enabled(env)) {
		logResult(result);

		return result;
	}

	// The daily run also retries a bank that needs attention (decision 173): a sync that gets every page clears its
	// flag. A bank that still fails stays flagged, and its reminder is not touched here.
	const liveStatuses: ("ok" | "needs_attention")[] = retryFlagged
		? ["ok", "needs_attention"]
		: ["ok"];

	const items: Bank[] = await drizzle(env.DB)
		.select({
			id: plaidItems.id,
			institution_name: plaidItems.institutionName,
		})
		.from(plaidItems)
		.where(
			and(
				inArray(plaidItems.status, liveStatuses),
				isNull(plaidItems.disconnectedAt),
			),
		)
		.orderBy(asc(plaidItems.id))
		.all();

	// One bank's turn. It never throws: a failure is counted and logged here, so one bank cannot stop the others.
	const syncBank = async (item: Bank): Promise<BankOutcome> => {
		// The budget is checked as each bank starts, so a bank that has not started when it runs out waits for the next run.
		if (now() - startedAt >= SYNC_RUN_BUDGET_MS) return { kind: "skipped" };

		try {
			// Claiming the attempt is one statement, so two overlapping manual syncs can't both win.
			// Skip rows currently locked by another sync so a busy webhook does not burn the manual 60s cooldown.
			// The cooldown is a bound value, so the window's text is never built into the SQL.
			const notLocked = or(
				isNull(plaidItems.syncLockedUntil),
				lt(plaidItems.syncLockedUntil, sql`datetime('now')`),
			);

			const claim = await drizzle(env.DB)
				.update(plaidItems)
				.set({ lastSyncAttemptAt: sql`datetime('now')` })
				.where(
					respectCooldown
						? and(
								eq(plaidItems.id, item.id),
								notLocked,
								or(
									isNull(plaidItems.lastSyncAttemptAt),
									lte(
										plaidItems.lastSyncAttemptAt,
										sql`datetime('now', ${`-${SYNC_COOLDOWN_SECONDS} seconds`})`,
									),
								),
							)
						: and(eq(plaidItems.id, item.id), notLocked),
				)
				.run();

			if (claim.meta.changes !== 1) return { kind: "busy" };

			const current = await drizzle(env.DB)
				.select({ status: plaidItems.status })
				.from(plaidItems)
				.where(
					and(eq(plaidItems.id, item.id), isNull(plaidItems.disconnectedAt)),
				)
				.get();

			// Gone, disconnected, or (for a manual run) flagged since the list was read: skip.
			if (!current || (!retryFlagged && current.status !== "ok"))
				return { kind: "skipped" };

			const synced = await syncItem(env, item.id, fetchImpl, {
				runAfterSync: false,
			});

			return "skipped" in synced
				? { kind: "busy" }
				: {
						kind: "synced",
						added: synced.added,
						modified: synced.modified,
						changedIds: synced.changedIds,
					};
		} catch (error) {
			const kind =
				error instanceof PlaidError
					? `plaid ${error.request_id ?? "unknown"}`
					: error instanceof Error
						? error.name
						: "unknown";

			console.error(`plaid daily sync: item ${item.id} failed ${kind}`);

			return { kind: "failed", bank: item.institution_name };
		}
	};

	// The banks sync side by side, a few at once (SYNC_BANKS_AT_ONCE): each claims itself and holds its own lease, so
	// they share nothing but this run's totals, which are added up in bank order once every bank has answered.
	const outcomes = await mapLimit(items, SYNC_BANKS_AT_ONCE, syncBank);

	for (const outcome of outcomes) count(result, outcome);

	// Rules and bill matching cover the whole household, so they run once after every bank, not per
	// bank. They run even when no bank could sync (busy, failed part-way or needing attention): what
	// is already stored may still have transactions a rule can sort.
	try {
		await afterSync(env.DB);
	} catch (error) {
		result.afterSyncFailed = true;
		console.error(
			`plaid daily sync: after sync failed ${error instanceof Error ? error.name : "unknown"}`,
		);
	}

	logResult(result);

	return result;
}

async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	const entry = items.entries();

	async function worker() {
		for (const [index, item] of entry) {
			results[index] = await fn(item);
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, () => worker()),
	);

	return results;
}

function logResult(result: SyncAllResult) {
	console.log(
		`plaid daily sync: synced ${result.synced}, skipped ${result.skipped}, failed ${result.failed}`,
	);
}
