import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { ok, type Result } from "../result";
import { NameTaken, type StoredCategory } from "../rules/categories";
import type {
	FileGroupFacts,
	FileGroupRequest,
	FileGroupWrite,
	StoreRuleFacts,
	StoreRuleRequest,
	StoreRuleWrite,
} from "../rules/organize";
import type { Decided } from "../rules/terms";
import { tidyName } from "../transactions/tidy-name";
import { KEPT_NAMES_LOG_SQL } from "./ai-log";
import { LIST, LIST_VERSION } from "./category-saves";
import { COUNTED_JOINS, INCLUDED_ROW } from "./counted-month";
import { decideAndSave, guardedSave } from "./guarded-save";
import { merchantColumnSql, merchantKeySql } from "./merchant-key";
import { SETTLE_SUGGESTION_SQL } from "./merchant-names";
import { jevSaysMixedAmong } from "./mixed-trip";
import { leftEmpty } from "./refused";
import { categories } from "./schema";
import { applyMerchantRuleSql, NEEDS_CATEGORY } from "./transactions";

const NEEDS_CATEGORY_UPDATE = `category_id IS NULL AND ${INCLUDED_ROW} AND is_split = 0 AND flag_income = 0 AND (amount_cents >= 0 OR credit_reviewed = 1) AND (refund_of_id IS NULL OR refund_of_id IN (SELECT id FROM transactions WHERE excluded = 1))`;
const KEY = merchantKeySql("t");
const KEY_UPDATE = merchantKeySql("transactions");
const CHUNK_SIZE = 90;

/**
 * Every charge in a saved list (a JSON array of ids) still exists and holds the category as a person's choice
 * (#353). Its binds, in order, are `savedStillHoldArgs`.
 */
export const SAVED_STILL_HOLD_SQL = `(SELECT COUNT(DISTINCT value) FROM json_each(?)) = (SELECT COUNT(*) FROM transactions s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.category_id = ? AND s.category_source = 'user')`;

/** The binds for SAVED_STILL_HOLD_SQL's `?`s: the saved list, the saved list again, then the category. */
export const savedStillHoldArgs = (savedIds: string, categoryId: number) => [
	savedIds,
	savedIds,
	categoryId,
];

/**
 * Every saved charge's key still shows the name the question offered (#353).
 */
export const SAVED_STILL_NAMED_SQL = `NOT EXISTS (SELECT 1 FROM transactions s2 LEFT JOIN merchants m ON m.raw_name = ${merchantKeySql("s2")} WHERE s2.id IN (SELECT value FROM json_each(?)) AND CASE WHEN NULLIF(m.display_name, '') IS NULL THEN ${merchantKeySql("s2")} NOT IN (SELECT value FROM json_each(?)) ELSE m.display_name != ? END)`;

/**
 * The binds for SAVED_STILL_NAMED_SQL's `?`s: the saved list, the tidied keys, then the name the question offered.
 */
export const savedStillNamedArgs = (
	savedIds: string,
	tidyKeys: string,
	merchant: string,
) => [savedIds, tidyKeys, merchant];

export type OrganizeGroup = {
	name: string;
	count: number;
	totalCents: number;
	/** The group's merchant keys (Plaid's merchant name, or the raw name when it sent none), one `merchants` row each. */
	merchantKeys: string[];
	/** The bank texts its charges carry, most charges first, so a person sees everything one choice changes. */
	bankTexts: string[];
};

const byCountThenName = (a: [string, number], b: [string, number]) =>
	b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/**
 * Aggregates transactions in SQL, once per merchant key and bank text, then combines the keys that
 * share a shown name.
 */
export async function organizeGroups(db: D1Database): Promise<OrganizeGroup[]> {
	// Stays raw: the query shares the KEY and merchantColumnSql fragments and the COUNTED_JOINS list.
	const { results } = await db
		.prepare(
			`SELECT ${KEY} AS merchantKey, t.raw_name AS rawName, COUNT(*) AS count, SUM(t.amount_cents) AS totalCents,
				${merchantColumnSql("t", "display_name")} AS shownName
			FROM transactions t
			${COUNTED_JOINS}
			WHERE ${NEEDS_CATEGORY}
			GROUP BY ${KEY}, t.raw_name`,
		)
		.all<{
			merchantKey: string;
			rawName: string;
			count: number;
			totalCents: number;
			shownName: string | null;
		}>();

	const byKey = new Map<
		string,
		{
			count: number;
			totalCents: number;
			shownNames: Map<string, number>;
			bankTexts: Map<string, number>;
		}
	>();

	for (const row of results) {
		const key = byKey.get(row.merchantKey) ?? {
			count: 0,
			totalCents: 0,
			shownNames: new Map<string, number>(),
			bankTexts: new Map<string, number>(),
		};

		key.bankTexts.set(row.rawName, row.count);
		key.count += row.count;
		key.totalCents += row.totalCents;

		if (row.shownName)
			key.shownNames.set(
				row.shownName,
				(key.shownNames.get(row.shownName) ?? 0) + row.count,
			);
		byKey.set(row.merchantKey, key);
	}

	const groups = new Map<string, OrganizeGroup>();
	const bankTextCounts = new Map<string, Map<string, number>>();

	for (const [merchantKey, key] of byKey) {
		const shown = [...key.shownNames].sort(byCountThenName)[0]?.[0];
		const name = shown ?? tidyName(merchantKey);

		const group = groups.get(name) ?? {
			name,
			count: 0,
			totalCents: 0,
			merchantKeys: [],
			bankTexts: [],
		};

		group.count += key.count;
		group.totalCents += key.totalCents;
		group.merchantKeys.push(merchantKey);
		const counts = bankTextCounts.get(name) ?? new Map<string, number>();

		for (const [text, count] of key.bankTexts)
			counts.set(text, (counts.get(text) ?? 0) + count);
		bankTextCounts.set(name, counts);
		groups.set(name, group);
	}

	for (const [name, counts] of bankTextCounts) {
		const group = groups.get(name);

		if (group)
			group.bankTexts = [...counts].sort(byCountThenName).map(([text]) => text);
	}

	return [...groups.values()].sort(
		(a, b) =>
			b.totalCents - a.totalCents ||
			b.count - a.count ||
			a.name.localeCompare(b.name),
	);
}

function filedIds(updates: D1Result[]): number[] {
	// SAFETY: each update statement ends in RETURNING id, so every row these results hold has an id.
	const rows = updates.flatMap((result) => result.results as { id: number }[]);

	return rows.map((row) => row.id);
}

type GroupCategory = { id: number } | { nameKey: string };

function groupStatements(
	db: D1Database,
	names: string[],
	category: GroupCategory,
	displayName: string | null,
	kept: string[],
	today: string | null,
	updatedBy: string,
) {
	const categoryId = "id" in category ? category.id : null;
	const nameKey = "id" in category ? null : category.nameKey;
	const updates: D1PreparedStatement[] = [];

	for (let offset = 0; offset < names.length; offset += CHUNK_SIZE) {
		const chunk = names.slice(offset, offset + CHUNK_SIZE);
		const marks = chunk.map(() => "?").join(", ");
		updates.push(
			// Stays raw: the file rows share the KEY_UPDATE and NEEDS_CATEGORY_UPDATE fragments and an IN list of marks.
			db
				.prepare(
					`UPDATE transactions SET category_id = COALESCE(?, (SELECT id FROM categories WHERE name_key = ? AND archived = 0)), category_source = 'user', category_confidence = NULL, split_removed_from_cents = NULL, split_removed_bills = NULL,
						updated_by = ?, updated_at = datetime('now')
					WHERE ${NEEDS_CATEGORY_UPDATE} AND ${KEY_UPDATE} IN (${marks})
					RETURNING id`,
				)
				.bind(categoryId, nameKey, updatedBy, ...chunk),
		);
	}

	const settles: D1PreparedStatement[] = [];

	if (kept.length > 0)
		settles.push(
			// Stays raw: the names log shares KEPT_NAMES_LOG_SQL and the update fragments with the batch it runs in.
			db
				.prepare(
					`${KEPT_NAMES_LOG_SQL} AND EXISTS (SELECT 1 FROM transactions WHERE ${NEEDS_CATEGORY_UPDATE} AND ${KEY_UPDATE} = m.raw_name)`,
				)
				.bind(today, JSON.stringify(kept), displayName),
		);

	for (const merchantKey of names) {
		settles.push(
			// Stays raw: the merchant upsert shares the update fragments and SETTLE_SUGGESTION_SQL with its batch.
			db
				.prepare(
					`INSERT INTO merchants (raw_name, display_name)
					SELECT ?, ? WHERE EXISTS (SELECT 1 FROM transactions WHERE ${NEEDS_CATEGORY_UPDATE} AND ${KEY_UPDATE} = ?)
					ON CONFLICT(raw_name) DO UPDATE SET
						display_name = CASE WHEN ? IS NULL THEN merchants.display_name ELSE excluded.display_name END,
						${SETTLE_SUGGESTION_SQL}`,
				)
				.bind(merchantKey, displayName, merchantKey, displayName),
		);
	}

	return { settles, updates };
}

const WAITING_COUNT = `(SELECT COUNT(*) FROM transactions t ${COUNTED_JOINS} WHERE ${NEEDS_CATEGORY} AND ${KEY} IN (SELECT value FROM json_each(?1)))`;
const GROUP_VERSION = `(${LIST_VERSION} || '/' || ${WAITING_COUNT})`;

/** What the filing rule reads: the family's categories and how many of the store's charges wait, with their version, in one batch. */
export async function fileGroupFacts(
	db: D1Database,
	merchantKeys: string[],
): Promise<FileGroupFacts> {
	const keys = JSON.stringify(merchantKeys);

	// SAFETY: the batch below lists exactly two statements, so its results are the two D1Results typed here.
	const [list, state] = (await db.batch([
		// Stays raw: LIST is the shared category list from category-saves, read in one batch with the version below.
		db.prepare(LIST),
		// Stays raw: the waiting count and group version share the WAITING_COUNT and GROUP_VERSION fragments.
		db
			.prepare(
				`SELECT ${WAITING_COUNT} AS waiting, ${GROUP_VERSION} AS version`,
			)
			.bind(keys),
	])) as [
		D1Result<Omit<StoredCategory, "archived"> & { archived: number }>,
		D1Result<{ waiting: number; version: string }>,
	];

	return {
		categories: list.results.map((c) => ({ ...c, archived: c.archived === 1 })),
		waiting: state.results[0]?.waiting ?? 0,
		version: state.results[0]?.version ?? "",
	};
}

const groupGuardRaised = leftEmpty("categories", "name");

/**
 * Reads the filing's facts, asks the rule and saves what it decides in one batch.
 */
export const decideFileGroup = async <E>(
	db: D1Database,
	groupRule: {
		decide: (
			request: FileGroupRequest,
			facts: FileGroupFacts,
		) => Decided<FileGroupWrite, E> | Promise<Decided<FileGroupWrite, E>>;
	},
	request: FileGroupRequest,
	today: string,
): Promise<
	Result<
		{ categoryId: number; categoryName: string; filed: number[] },
		E | NameTaken
	>
> => {
	const result = await decideAndSave({
		facts: () => fileGroupFacts(db, request.merchantKeys),
		decide: (facts) => groupRule.decide(request, facts),
		save: async (write) => {
			const { settles, updates } = groupStatements(
				db,
				write.merchantKeys,
				write.create
					? { nameKey: write.create.nameKey }
					: { id: write.categoryId ?? 0 },
				write.displayName,
				write.keptGuessFor,
				today,
				write.who,
			);

			const before = [
				// Stays raw: the guard shares the GROUP_VERSION fragment and batches with raw statements.
				db
					.prepare(
						`INSERT INTO categories (name, icon, color) SELECT NULL, 'tag', 'cat-blue' WHERE ${GROUP_VERSION} IS NOT ?2`,
					)
					.bind(JSON.stringify(write.merchantKeys), write.expectedVersion),
				...(write.create
					? [
							db
								.prepare(
									"INSERT INTO categories (name, name_key, icon, color, sort_order) VALUES (?, ?, 'tag', ?, ?)",
								)
								.bind(
									write.create.name,
									write.create.nameKey,
									write.create.color,
									write.create.sortOrder,
								),
						]
					: []),
				...settles,
			];

			const saved = await guardedSave(
				() => db.batch([...before, ...updates]),
				groupGuardRaised,
				() => new NameTaken(),
			);

			return saved.ok ? ok(filedIds(saved.value.slice(before.length))) : saved;
		},
		gaveUp: "A store's charges kept changing while they were being filed.",
	});

	if (!result.ok) return result;

	if (result.value.decided.kind !== "write")
		throw new Error("File group rule had nothing to do.");

	const write = result.value.decided.save;

	const made = write.create
		? await drizzle(db)
				.select({ id: categories.id })
				.from(categories)
				.where(eq(categories.nameKey, write.create.nameKey))
				.get()
		: null;

	return ok({
		categoryId: write.categoryId ?? made?.id ?? 0,
		categoryName: write.categoryName,
		filed: result.value.saved ?? [],
	});
};

/**
 * Rebuilds Organize's question for the store and category the form posted, asks the rule and, on a Yes, writes the
 * rule.
 */
export const decideStoreRule = async <E>(
	db: D1Database,
	storeRule: {
		decide: (
			request: StoreRuleRequest,
			facts: StoreRuleFacts,
		) => Decided<StoreRuleWrite, E> | Promise<Decided<StoreRuleWrite, E>>;
	},
	request: StoreRuleRequest,
	store: number,
	categoryId: number,
): Promise<{ offer: StoreRuleWrite | null; written: string[] }> => {
	const offer = await storeOffer(db, store, categoryId);
	const mixed = offer ? await jevSaysMixedAmong(db, offer.savedIds) : false;
	const decided = await storeRule.decide(request, { offer, mixed });

	if (decided.kind === "refuse") throw decided.refusal;

	if (decided.kind === "nothingToDo") return { offer: null, written: [] };

	const write = decided.save;

	const written = await setOrganizeRule(
		db,
		write.categoryId,
		JSON.stringify(write.savedIds),
		write.merchant,
		write.who,
	);

	return { offer: write, written };
};

/**
 * Whether every merchant key of a group already has `categoryId` as its rule.
 */
export async function groupHasRule(
	db: D1Database,
	merchantKeys: string[],
	categoryId: number,
): Promise<boolean> {
	const names = [...new Set(merchantKeys)];

	if (names.length === 0) return true;

	// Stays raw: json_each takes the unbounded key list in one bind (decision 209).
	const row = await db
		.prepare(
			"SELECT COUNT(*) AS n FROM merchants WHERE default_category_id = ? AND raw_name IN (SELECT value FROM json_each(?))",
		)
		.bind(categoryId, JSON.stringify(names))
		.first<{ n: number }>();

	return (row?.n ?? 0) === names.length;
}

/**
 * Yes on Organize's question (#353, decision 101, #532): makes `categoryId` the rule of each merchant key of the store's
 * charges in that category.
 */
export async function setOrganizeRule(
	db: D1Database,
	categoryId: number,
	savedIds: string,
	merchant: string,
	actor: string,
): Promise<string[]> {
	const savedRows = `transactions s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.category_id = ? AND s.category_source = 'user'`;

	// SAFETY: savedIds is JSON.stringify of the offer's saved transaction ids, a number array (routes/organize.tsx).
	if (await jevSaysMixedAmong(db, JSON.parse(savedIds) as number[])) return [];

	// Stays raw: the keys use the merchantKeySql fragment and a json_each over the bound ids.
	const { results: keyRows } = await db
		.prepare(
			`SELECT DISTINCT ${merchantKeySql("s")} AS merchantKey FROM transactions s WHERE s.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(savedIds)
		.all<{ merchantKey: string }>();

	const tidyKeys = JSON.stringify(
		keyRows
			.map((row) => row.merchantKey)
			.filter((key) => tidyName(key) === merchant),
	);

	// Stays raw: the rule statement shares the merchantKeySql and saved-row fragments, and upserts.
	const rule = db
		.prepare(
			`INSERT INTO merchants (raw_name, default_category_id)
			SELECT DISTINCT ${merchantKeySql("s")}, ? FROM ${savedRows} AND ${SAVED_STILL_HOLD_SQL} AND ${SAVED_STILL_NAMED_SQL}
			ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id
			RETURNING raw_name`,
		)
		.bind(
			categoryId,
			savedIds,
			categoryId,
			...savedStillHoldArgs(savedIds, categoryId),
			...savedStillNamedArgs(savedIds, tidyKeys, merchant),
		);

	// Stays raw: the apply statement shares the applyMerchantRuleSql and saved-row fragments.
	const apply = db
		.prepare(
			`${applyMerchantRuleSql(`IN (SELECT ${merchantKeySql("s")} FROM ${savedRows})`)} AND ${SAVED_STILL_HOLD_SQL} AND ${SAVED_STILL_NAMED_SQL}`,
		)
		.bind(
			categoryId,
			actor,
			savedIds,
			categoryId,
			...savedStillHoldArgs(savedIds, categoryId),
			...savedStillNamedArgs(savedIds, tidyKeys, merchant),
		);

	const [written] = await db.batch([rule, apply]);

	// SAFETY: the rule statement ends in RETURNING raw_name, so every row in its results has a raw_name.
	return ((written?.results ?? []) as { raw_name: string }[]).map(
		(row) => row.raw_name,
	);
}

function storeNameOf(shownName: string | null, merchantKey: string): string {
	return shownName || tidyName(merchantKey);
}

export type GroupOffer = {
	savedIds: number[];
	merchant: string;
	categoryId: number;
	category: string;
	store: number;
};

/**
 * Rebuilds Organize's question from the charges it is given, or returns nothing when they no longer hold the category.
 */
export async function organizeOffer(
	db: D1Database,
	savedIds: number[],
	categoryId: number,
): Promise<Omit<GroupOffer, "store"> | null> {
	const ids = [...new Set(savedIds)];

	if (ids.length === 0) return null;

	const category = await drizzle(db)
		.select({ id: categories.id, name: categories.name })
		.from(categories)
		.where(and(eq(categories.id, categoryId), eq(categories.archived, 0)))
		.get();

	if (!category) return null;

	if (await jevSaysMixedAmong(db, ids)) return null;
	const savedJson = JSON.stringify(ids);

	// Stays raw: the names query shares the KEY and SAVED_STILL_HOLD_SQL fragments over a json_each of the bound ids.
	const { results } = await db
		.prepare(
			`SELECT DISTINCT ${KEY} AS merchantKey, ${merchantColumnSql("t", "display_name")} AS shownName
			FROM transactions t
			WHERE t.id IN (SELECT value FROM json_each(?)) AND ${SAVED_STILL_HOLD_SQL}`,
		)
		.bind(savedJson, ...savedStillHoldArgs(savedJson, categoryId))
		.all<{ merchantKey: string; shownName: string | null }>();

	const names = [
		...new Set(
			results.map((row) => storeNameOf(row.shownName, row.merchantKey)),
		),
	];

	const merchant = names[0];

	if (names.length !== 1 || merchant === undefined) return null;
	const merchantKeys = results.map((row) => row.merchantKey);

	if (await groupHasRule(db, merchantKeys, categoryId)) return null;

	return {
		savedIds: ids,
		merchant,
		categoryId,
		category: category.name,
	};
}

/**
 * The merchant row number that names a store on Organize's question address (#532).
 */
export async function storeRowOf(
	db: D1Database,
	savedIds: number[],
): Promise<number | null> {
	// Stays raw: the row reads rowid and the KEY fragment over a json_each of the bound ids.
	const row = await db
		.prepare(
			`SELECT m.rowid AS id FROM transactions t JOIN merchants m ON m.raw_name = ${KEY} WHERE t.id IN (SELECT value FROM json_each(?)) ORDER BY t.id LIMIT 1`,
		)
		.bind(JSON.stringify(savedIds))
		.first<{ id: number }>();

	return row?.id ?? null;
}

/**
 * The charges of a store that Organize's question asks about (#532).
 */
export async function storeChargeIds(
	db: D1Database,
	storeRow: number,
	categoryId: number,
): Promise<number[]> {
	// Stays raw: it reads rowid, which is not a column of the merchants table.
	const seed = await db
		.prepare(
			"SELECT raw_name AS key, display_name AS displayName FROM merchants WHERE rowid = ?",
		)
		.bind(storeRow)
		.first<{ key: string; displayName: string | null }>();

	if (!seed) return [];
	const name = storeNameOf(seed.displayName, seed.key);

	// Stays raw: the keys use the KEY and merchantColumnSql fragments.
	const { results: keyRows } = await db
		.prepare(
			`SELECT DISTINCT ${KEY} AS merchantKey, ${merchantColumnSql("t", "display_name")} AS shownName
			FROM transactions t WHERE t.category_id = ? AND t.category_source = 'user'`,
		)
		.bind(categoryId)
		.all<{ merchantKey: string; shownName: string | null }>();

	const merchantKeys = keyRows
		.filter((row) => storeNameOf(row.shownName, row.merchantKey) === name)
		.map((row) => row.merchantKey);

	if (merchantKeys.length === 0) return [];

	// Stays raw: the ids use the KEY fragment and a json_each over the bound keys.
	const { results } = await db
		.prepare(
			`SELECT t.id AS id FROM transactions t WHERE ${KEY} IN (SELECT value FROM json_each(?)) AND t.category_id = ? AND t.category_source = 'user' ORDER BY t.id`,
		)
		.bind(JSON.stringify(merchantKeys), categoryId)
		.all<{ id: number }>();

	return results.map((row) => row.id);
}

/**
 * Organize's question for a store (#532).
 */
export async function storeOffer(
	db: D1Database,
	storeRow: number,
	categoryId: number,
): Promise<GroupOffer | null> {
	if (
		!Number.isSafeInteger(storeRow) ||
		storeRow <= 0 ||
		!Number.isSafeInteger(categoryId) ||
		categoryId <= 0
	)
		return null;
	const ids = await storeChargeIds(db, storeRow, categoryId);

	if (ids.length === 0) return null;
	const offer = await organizeOffer(db, ids, categoryId);

	return offer && { ...offer, store: storeRow };
}
