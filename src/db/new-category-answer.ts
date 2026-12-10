// The Maybe card's "New category" answer (decision 156): Tally's suggested name, opened in place, becomes an active
// category with no budget amount, and the card's purchase is filed in it. Naming goes through the one AI path
// (src/ai/suggest-name.ts), and only when the categories switch is on and an AI binding exists.
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { suggestCategoryName } from "../ai/suggest-name";
import { cleanBankText } from "../clean-bank-text";
import { householdToday } from "../dates";
import {
	activeNamed,
	fullMessage,
	nameForm,
	normalizeName,
	parseCategory,
} from "../settings/category-form";
import { readAiSwitches } from "./ai-switches";
import { COLORS, categoryNames } from "./categories";
import { purchaseNamesToAvoid } from "./category-suggestions";
import { merchantKeySql } from "./merchant-key";
import { neverSuggestedSql } from "./never-suggest";
import { householdSettings, maybeNames } from "./schema";

/** Most on-demand Workers AI category-name calls one household can make in a day. */
export const MAX_DAILY_CATEGORY_NAME_CALLS = 100;

/**
 * The limit's words on the Maybe card: the category form's full message, and the offer to add to one the family has
 * instead (the Something else select is open with it).
 */
export const FULL_NEW_CATEGORY = `${fullMessage("add")} Add it to an existing category instead.`;

/** Where the purchase goes: an active category the family already has with the name, or a new one. */
export type NewCategoryTarget =
	| { ok: true; kind: "existing"; id: number; name: string }
	| { ok: true; kind: "create"; name: string; color: string }
	| { ok: false; error: string };

/**
 * The typed name, checked as the category form checks it (parseCategory). A name that is already an active category
 * files the purchase in that one, with no duplicate; an archived one is refused, as the form refuses it, so Restore
 * stays the way back. Pure: `categories` is what the family has now.
 */
export function newCategoryTarget(
	typed: string,
	categories: { id: number; name: string; archived: boolean }[],
): NewCategoryTarget {
	const name = normalizeName(typed);
	const active = activeNamed(name, categories);

	if (active)
		return { ok: true, kind: "existing", id: active.id, name: active.name };
	const parsed = parseCategory(nameForm(name), categories, null);

	if (!parsed.ok) {
		const error = parsed.errors.name ?? "";

		return {
			ok: false,
			error: error === fullMessage("add") ? FULL_NEW_CATEGORY : error,
		};
	}

	return {
		ok: true,
		kind: "create",
		name: parsed.value.name,
		color: COLORS[categories.length % COLORS.length] ?? "cat-blue",
	};
}

/**
 * The pending category suggestion's name for each store, from the transactions it covers (the first, newest one wins).
 * A store with one is named without an AI call, and the card draws its row in place, with no script (decision 156).
 */
export async function pendingCategoryNames(
	db: D1Database,
	merchantKeys: string[],
): Promise<Map<string, string>> {
	const names = new Map<string, string>();

	if (merchantKeys.length === 0) return names;

	// Stays raw: the merchantKeySql and neverSuggestedSql fragments, with json_each (decision 179).
	const { results } = await db
		.prepare(
			`SELECT ${merchantKeySql("t")} AS key, cs.name AS name FROM category_suggestions cs
			JOIN transactions t ON t.category_suggestion_id = cs.id
			WHERE cs.status = 'pending' AND ${merchantKeySql("t")} IN (SELECT value FROM json_each(?))
				AND NOT ${neverSuggestedSql("t", "new_category")}
			ORDER BY cs.id DESC`,
		)
		.bind(JSON.stringify(merchantKeys))
		.all<{ key: string; name: string }>();

	for (const row of results)
		if (!names.has(row.key)) names.set(row.key, row.name);

	return names;
}

/**
 * The name Tally suggests for a store's purchase, or null. A pending suggestion for the same store is preferred and
 * makes no call. Otherwise Workers AI names it, from the store's name and the purchase's cleaned bank text (decision
 * 164), and only while the categories switch is on and there is an AI binding (the demo has one too). The bank text is
 * read from the transaction here, never from the card's address. A store with a "Never suggest" for a new category gets
 * neither (the same check the queue's new categories use, decision 101), so no name and no call. The call is given the
 * family's active categories to choose from (decision 165). Each transaction is asked once for each set of active
 * categories: the answer, a name or none, is kept in maybe_names with that set's key and read back with no call while
 * the set is unchanged (decisions 161 and 165). Nothing here logs the name or the bank text.
 */
export async function suggestedCategoryName(
	db: D1Database,
	ai: Ai | undefined,
	item: { transactionId: number; merchantKey: string; merchant: string },
	options: { allowAi?: boolean; dailyCap?: number } = {},
): Promise<string | null> {
	// The purchase's raw bank text comes with the same read that checks the Never suggest, so no extra query per card.
	// Stays raw: the neverSuggestedSql fragment is shared (decision 179).
	const allowed = await db
		.prepare(
			`SELECT (SELECT t.raw_name FROM transactions t WHERE t.id = ?) AS raw
			WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id = ? AND ${neverSuggestedSql("t", "new_category")})`,
		)
		.bind(item.transactionId, item.transactionId)
		.first<{ raw: string | null }>();

	if (!allowed) return null;
	const bankText = cleanBankText(allowed.raw ?? "");

	const pending = (await pendingCategoryNames(db, [item.merchantKey])).get(
		item.merchantKey,
	);

	if (pending) return pending;

	if (!ai || !(await readAiSwitches(db)).categories) return null;
	// Asked once for each transaction and set of active categories (decisions 161 and 165): a kept answer is read and
	// never asked again while the categories are the ones it was asked against. A category made, renamed, archived or
	// restored changes the key, and the kept answer is then claimed and asked once more, below.
	const active = (await categoryNames(db)).filter((c) => !c.archived);
	const key = await categoriesKey(active);
	const kept = await keptRow(db, item.transactionId);

	if (kept && kept.key === key) return kept.name;

	// The public demo serves cached/pending names without invoking on-demand Workers AI.
	if (options.allowAi === false) return null;

	// Claim first: one statement inserts the row, or takes over a kept row whose key is no longer the current one, so
	// only the winner asks Workers AI. A request that loses the claim reads what is stored: no name while the winner is
	// still waiting, its name once it is kept. The token names this claim: only it can finish the row, so an answer for a
	// purchase that was deleted meanwhile (and whose id a new purchase reused) is dropped rather than written over that
	// purchase's row.
	const token = crypto.randomUUID();

	// Stays raw: an INSERT ... SELECT with a conditional ON CONFLICT ... WHERE upsert (decision 179).
	const claim = await db
		.prepare(
			`INSERT INTO maybe_names (transaction_id, name, claim, categories_key)
			SELECT id, NULL, ?, ? FROM transactions WHERE id = ?
			ON CONFLICT(transaction_id) DO UPDATE SET name = NULL, claim = excluded.claim, categories_key = excluded.categories_key
				WHERE maybe_names.categories_key IS NOT excluded.categories_key`,
		)
		.bind(token, key, item.transactionId)
		.run();

	if ((claim.meta.changes ?? 0) === 0)
		return (await keptRow(db, item.transactionId))?.name ?? null;

	const releaseClaim = () =>
		drizzle(db)
			.delete(maybeNames)
			.where(
				and(
					eq(maybeNames.transactionId, item.transactionId),
					eq(maybeNames.claim, token),
				),
			)
			.run();

	// Enforce a per-household daily cap before calling Workers AI, and release the claim if any post-claim
	// D1 call throws so a transient failure never leaves a permanent NULL row cached in maybe_names.
	let name: string | null = null;

	try {
		const dailyCap = options.dailyCap ?? MAX_DAILY_CATEGORY_NAME_CALLS;

		if (dailyCap <= 0) {
			await releaseClaim();

			return null;
		}

		const dayKey = `maybe_name_calls_${await householdToday(db)}`;

		const quota = await drizzle(db)
			.insert(householdSettings)
			.values({ key: dayKey, value: "1" })
			.onConflictDoUpdate({
				target: householdSettings.key,
				set: { value: sql`CAST(CAST(value AS INTEGER) + 1 AS TEXT)` },
				setWhere: sql`CAST(value AS INTEGER) < ${dailyCap}`,
			})
			.run();

		if ((quota.meta.changes ?? 0) === 0) {
			await releaseClaim();

			return null;
		}

		// The store's name and the purchase's cleaned bank text (decision 164), and the family's active categories as choices
		// (decision 165). A person's own name, note or kind for this purchase is typed text and never leaves the app; no
		// amount, date or account either.
		const result = await suggestCategoryName(
			ai,
			[item.merchant],
			await purchaseNamesToAvoid(db),
			bankText,
			// Lowest id first: when two labels collide, the first category by id is the one a reply names.
			[...active].sort((a, b) => a.id - b.id).map((c) => c.name),
		);

		// Release the claim on transient AI failure so a later draw can retry; only an actual model answer (including
		// "no name") is cached in maybe_names.
		if (!result.ok) {
			await releaseClaim();

			return null;
		}

		// Re-check the categories switch after the in-flight AI call so turning it off stops storing/returning the result.
		if (!(await readAiSwitches(db)).categories) {
			await releaseClaim();

			return null;
		}

		name = result.name;
	} catch (error) {
		await releaseClaim().catch(() => {});

		throw error;
	}

	const done = await drizzle(db)
		.update(maybeNames)
		.set({ name, categoriesKey: key })
		.where(
			and(
				eq(maybeNames.transactionId, item.transactionId),
				eq(maybeNames.claim, token),
			),
		)
		.run();

	// Nothing changed when the row was replaced meanwhile: the answer is for a purchase that is gone, so it is dropped.
	if ((done.meta.changes ?? 0) === 0) return null;

	// The categories may have changed while the call was in flight (decision 165): the answer was asked against `key`, so
	// it is not offered now. The row keeps `key`, so the next draw sees a stale key and asks once more; no second call here.
	const current = await categoriesKey(
		(await categoryNames(db)).filter((c) => !c.archived),
	);

	if (current !== key) return null;

	return name;
}

/**
 * The key of a set of active categories (decision 165): a SHA-256 of the sorted "id:name" list, as 16 hex characters.
 * A kept name is read back only while its key is the current one, so any change to the active categories asks again.
 */
export async function categoriesKey(
	active: { id: number; name: string }[],
): Promise<string> {
	const list = active
		.map((c) => `${c.id}:${c.name}`)
		.sort()
		.join("\n");

	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(list),
	);

	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("")
		.slice(0, 16);
}

/**
 * The kept row for a transaction, or null when it was never claimed. Its name is null for "no name" or while waiting,
 * and its key is the active categories it was asked against (null for a row kept before migration 0066).
 */
async function keptRow(
	db: D1Database,
	transactionId: number,
): Promise<{ name: string | null; key: string | null } | null> {
	const row = await drizzle(db)
		.select({ name: maybeNames.name, key: maybeNames.categoriesKey })
		.from(maybeNames)
		.where(eq(maybeNames.transactionId, transactionId))
		.get();

	return row ?? null;
}
