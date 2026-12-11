// The one review screen's queue (spec §8.6, decisions 79 and 101, issue #195): every "Maybe …" that a
// person hasn't answered, in the order the screen asks them. The Band on Settings counts this list and
// the screen shows it one item at a time, so the two can't drift apart.
import { and, inArray, isNotNull, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { BASIS_POINTS, confidencePercent } from "../ai/confidence";
import { askedBounds, type MaybeKind } from "../ai/maybe";
import { sameName } from "../settings/category-form";
import { tidyName } from "../transactions/tidy-name";
import { type AiSwitches, linesShown, readAiSwitches } from "./ai-switches";
import { categoryNames } from "./categories";
import {
	pendingSuggestions,
	type SuggestionFilter,
	suggestedRowSql,
} from "./category-suggestions";
import { jevAsksAboutSql, paysBillOrPlanSql } from "./counted-month";
import {
	incomeGuessSql,
	maybeIncomeConfidenceSql,
	storedIncomeGuessSql,
} from "./income";
import { lineStandsSql } from "./line-stands";
import { merchantKeySql } from "./merchant-key";
import { type NameReview, namesToReview } from "./merchant-names";
import { type NeverSuggestKind, neverSuggestedSql } from "./never-suggest";
import { ownNameSql } from "./own-name";
import { merchants } from "./schema";

/** A transaction a person is asked about: income, a transfer, or a category guess. */
export type TransactionSuggestion = {
	kind: "income" | "transfer" | "category";
	/** The skip key in the address: never the bank's text. */
	id: string;
	transactionId: number;
	date: string;
	amountCents: number;
	/** The bank's text, as the transaction shows it. */
	bankText: string;
	merchantKey: string;
	/** The store's name: its display name, or its key tidied. */
	merchant: string;
	/** What the card calls it: the transaction's own name (This one only), else the store's name. */
	label: string;
	/** How sure Tally's guess is, as a whole percent ("Tally's guess · 64% sure"). */
	sure: number;
	/** The category Tally guessed (category kind only). */
	categoryId: number | null;
	category: string | null;
	/** The store's line, on a category guess Tally asked with it, while the line is shown (absent otherwise). */
	lookupLine?: string;
};

/** A suggested new category and the purchases behind it, each ticked to go in (§7). */
export type NewCategorySuggestion = {
	kind: "new_category";
	id: string;
	suggestionId: number;
	/** The name Tally suggested, tidied: "Pet Care". */
	name: string;
	/**
	 * The family's category with this name, as it stored it, when it already has one (decision 101): active, so the
	 * ticks are added to it, or archived, so they bring it back (`archived`, decision 110).
	 */
	existing: string | null;
	archived: boolean;
	date: string;
	rows: {
		transactionId: number;
		date: string;
		amountCents: number;
		merchantKey: string;
		merchant: string;
		/** What the card calls it: the transaction's own name (This one only), else the store's name. */
		label: string;
	}[];
	/** The stores behind the rows, each once, in the order they show. */
	stores: { merchantKey: string; merchant: string }[];
};

/** A merchant whose suggested name waits for a person (P29 A, P87 B). */
export type NameSuggestion = {
	kind: "name";
	id: string;
	/** The merchants row's number: what Skip names it by. */
	rowId: number;
	merchantKey: string;
	/** The merchant's newest charge's date. */
	date: string;
	/** What its charges add up to ("9 transactions · $58.50"). */
	totalCents: number;
	review: NameReview;
};

export type SuggestionItem =
	| TransactionSuggestion
	| NewCategorySuggestion
	| NameSuggestion;

export type SuggestionKind = SuggestionItem["kind"];

/** The order the screen asks in: money first, then categories, new categories and names. */
const ORDER: SuggestionKind[] = [
	"income",
	"transfer",
	"category",
	"new_category",
	"name",
];

export const LABEL_SQL = `m.display_name AS displayName, ${ownNameSql("t")} AS ownName`;
export const JOIN_MERCHANT = `LEFT JOIN merchants m ON m.raw_name = ${merchantKeySql("t")}`;

type Candidate = {
	id: number;
	date: string;
	amountCents: number;
	bankText: string;
	merchantKey: string;
	displayName: string | null;
	ownName: string | null;
};

const merchantLabel = (displayName: string | null, key: string) =>
	displayName || tidyName(key);

/** What a card calls a transaction: its own name (This one only), else its store's. All four kinds share this rule. */
export const cardLabel = (row: {
	ownName: string | null;
	displayName: string | null;
	merchantKey: string;
}) => row.ownName ?? merchantLabel(row.displayName, row.merchantKey);

/**
 * A kind's asked range (`askedBounds`, `isUnsure`) as SQL over a confidence expression, in the same basis points
 * (`confidenceBasisPoints`). CAST truncates, which is the floor for a confidence of 0 or more, and a NULL guess
 * (no confidence, or one the row hides) is outside the range. `BETWEEN` takes the whole basis points strictly
 * between the bounds. The bounds are code constants, so they are written in. Exported so the row's Maybe
 * (MAYBE_CATEGORY_COLUMNS) reads the same range.
 */
export const askedSql = (kind: MaybeKind, confidence: string) => {
	const { above, below } = askedBounds(kind);

	return `CAST((${confidence}) * ${BASIS_POINTS} AS INTEGER) BETWEEN ${above + 1} AND ${below - 1}`;
};

/**
 * The row `alias` still holds the category guess the store lookup's second ask kept, made with the line (spec §5, §7; decision 225).
 * It counts only while the row's guess is still that one: a later answer that replaces it ends it by itself, and an Undo that puts it
 * back brings it back. A cleared confidence never matches (`=`, not IS), and a row filed by a person or by Jev never does.
 * stays raw: a fragment inlined into raw readers (decision 179)
 */
export const lineGuessSql = (alias: string) =>
	`EXISTS (SELECT 1 FROM lookup_answers la WHERE la.transaction_id = ${alias}.id AND la.kept = 1
		AND ${alias}.category_id IS NULL AND ${alias}.category_source IS NULL
		AND la.kept_category_id IS ${alias}.jev_category_id AND la.kept_confidence = ${alias}.category_confidence)`;

/**
 * The lookup text `text` (an SQL expression) is the one the row's current merchant key maps to (merchant_lookup_texts). A sync that
 * corrects the merchant keeps the guess and its answer, so the line is only for the store the row shows now (#988).
 */
export const onCurrentStoreSql = (alias: string, text: string) =>
	`EXISTS (SELECT 1 FROM merchant_lookup_texts cst WHERE cst.merchant_key = ${merchantKeySql(alias)} AND cst.lookup_text = ${text})`;

/** The line the row's kept guess was asked with, while it still stands for the row's current store (spec §7 "What a person sees"); NULL otherwise. */
export const shownLineSql = (alias: string) =>
	`(SELECT sml.line FROM lookup_answers sla JOIN merchant_lookups sml ON sml.lookup_text = sla.lookup_text
		WHERE sla.transaction_id = ${alias}.id AND ${lineStandsSql("sla.lookup_text")} AND ${lineGuessSql(alias)}
		AND ${onCurrentStoreSql(alias, "sla.lookup_text")})`;

/**
 * A category guess the review asks about: in its asked range (askedSql), or a line-backed guess (lineGuessSql) at the 40% floor
 * or above, with no upper end (decision 225, spec §8.6). Its TypeScript twin is isCategoryMaybe (src/ai/maybe.ts).
 * stays raw: a fragment inlined into raw readers (decision 179)
 */
export const categoryMaybeSql = (alias: string) =>
	`(${askedSql("category", `${alias}.category_confidence`)} OR (${lineGuessSql(alias)}
		AND CAST((${alias}.category_confidence) * ${BASIS_POINTS} AS INTEGER) > ${askedBounds("category").above}))`;

/**
 * True when the review screen can ask whether the credit `alias` names is income: the queue's own check, repeated by the route's Yes and No writes so a stale answer changes nothing. The guess is the one the row shows (`maybeIncomeConfidenceSql`), so a settled, declined or Never-suggested credit is never asked, and it must still be in the Maybe range (`askedSql`), so a guess that became sure or dropped below it is never saved against.
 * A pending credit is not asked: Plaid can still change or remove a pending transaction, so a question about it could go stale,
 * and it is asked once it posts (an owner decision). A transfer is not asked, since it is settled, as payAskedSql leaves transfers out too.
 * `afterNo` is the question after a No: the same check, but the No is set (`income_maybe_declined = 1`), so the guess is read without it (`incomeGuessSql`) (#440).
 */
export const incomeAskedSql = (alias: string, afterNo = false) =>
	`(${alias}.parent_id IS NULL AND ${alias}.is_split = 0 AND ${alias}.refund_of_id IS NULL AND ${alias}.amount_cents < 0
		AND ${alias}.flag_income = 0 AND COALESCE(${alias}.credit_reviewed, 0) = 0 AND (${alias}.excluded = 0 OR ${paysBillOrPlanSql(alias)})
		AND ${alias}.pending = 0 AND ${alias}.flag_transfer = 0
		AND ${alias}.income_maybe_declined = ${afterNo ? 1 : 0} AND ${askedSql("income", incomeGuessSql(alias))})`;

/**
 * The first page's pay question (P125 E, spec §8.8, #583): money in that Tally marked as income, Maybe income included,
 * which a person hasn't decided yet (`income_source` isn't 'user'). It is not the review's question (incomeAskedSql),
 * on purpose: it doesn't read `credit_reviewed`, which is about held credits and not "is this your pay?", so a credit the
 * review treats as reviewed but Tally flagged as income is still asked; and it asks every income guess a person hasn't
 * decided, even the ones the review wouldn't ask. Refunds, split parts and transfers are left out, and so is every excluded
 * row: that is the real difference from the review, which keeps the excluded rows that pay a bill or a plan
 * (paysBillOrPlanSql). A "Never suggest" income line doesn't hide a guess here either (storedIncomeGuessSql, #651), so the
 * page can't finish with a deposit nobody answered. The page's query and its Yes and No write both use it, so they can't disagree.
 */
export const payAskedSql = (alias: string) =>
	`(${alias}.amount_cents < 0 AND ${alias}.excluded = 0 AND ${alias}.parent_id IS NULL AND ${alias}.is_split = 0
		AND ${alias}.refund_of_id IS NULL AND ${alias}.flag_transfer = 0 AND ${alias}.income_source IS NOT 'user'
		AND (${alias}.flag_income = 1 OR ${askedSql("income", storedIncomeGuessSql(alias))}))`;

/**
 * Income: a credit Tally is unsure is income and nobody has decided, or said No to (`income_maybe_declined`, decision 101).
 * Spec §8.6, "Jev's income answer is used".
 */
async function incomeSuggestions(
	db: D1Database,
): Promise<{ item: TransactionSuggestion; order: number }[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.raw_name AS bankText, ${merchantKeySql("t")} AS merchantKey, ${LABEL_SQL},
				${maybeIncomeConfidenceSql("t")} AS incomeConfidence
			FROM transactions t ${JOIN_MERCHANT}
			WHERE ${incomeAskedSql("t")}`,
		)
		.all<Candidate & { incomeConfidence: number }>();

	return results.map((row) => ({
		order: row.id,
		item: {
			kind: "income",
			id: `income-${row.id}`,
			transactionId: row.id,
			date: row.date,
			amountCents: row.amountCents,
			bankText: row.bankText,
			merchantKey: row.merchantKey,
			merchant: merchantLabel(row.displayName, row.merchantKey),
			label: cardLabel(row),
			sure: confidencePercent(row.incomeConfidence ?? 0),
			categoryId: null,
			category: null,
		},
	}));
}

/**
 * True when the review screen can ask whether the row `alias` names is a transfer: the queue's own check, repeated by the route's Yes and No writes so a stale answer changes nothing. `alias` is a table alias or `transactions` itself (an UPDATE has no alias). The guess must still be in the Maybe range (`askedSql`), so a guess that became sure or dropped below it is never saved against. A store with a "Never suggest" transfer line is never asked (decision 101). A credit held for review waits until it is reviewed (decision 70).
 * `afterNo` is the question after a No: the same check, with the No set (`transfer_maybe_declined = 1`) (#440).
 */
export const transferAskedSql = (alias: string, afterNo = false) =>
	`(${alias}.parent_id IS NULL AND ${alias}.is_split = 0 AND ${askedSql("transfer", `${alias}.transfer_confidence`)}
		AND ${alias}.excluded = 0 AND ${alias}.flag_transfer = 0 AND COALESCE(${alias}.excluded_source, '') != 'user'
		AND ${alias}.refund_of_id IS NULL AND ${alias}.flag_income = 0 AND ${alias}.transfer_maybe_declined = ${afterNo ? 1 : 0}
		AND (${alias}.amount_cents >= 0 OR COALESCE(${alias}.credit_reviewed, 0) = 1)
		AND NOT ${paysBillOrPlanSql(alias)} AND NOT ${neverSuggestedSql(alias, "transfer")})`;

/**
 * SQL selecting `key`, each store the Never suggest question about item ?1 still asks about: the queue's own check for that kind,
 * except the row (or the new category) carries the No instead of lacking it (#440).
 */
export const neverSuggestAskedSql = (kind: NeverSuggestKind): string => {
	switch (kind) {
		case "income":
			return `SELECT ${merchantKeySql("t")} AS key FROM transactions t WHERE t.id = ?1 AND ${incomeAskedSql("t", true)}`;
		case "transfer":
			return `SELECT ${merchantKeySql("t")} AS key FROM transactions t WHERE t.id = ?1 AND ${transferAskedSql("t", true)}`;
		case "new_category":
			return `SELECT DISTINCT ${merchantKeySql("t")} AS key FROM transactions t WHERE t.category_suggestion_id = ?1
				AND ${suggestedRowSql("t")} AND NOT ${neverSuggestedSql("t", "new_category")}
				AND EXISTS (SELECT 1 FROM category_suggestions cs WHERE cs.id = ?1 AND cs.status = 'dismissed')`;
	}
};

/**
 * Transfer: money out or in Tally is unsure is a transfer and nobody has decided, or said No to (`transfer_maybe_declined`).
 * A credit held for review waits until it is reviewed (decision 70). A payment linked to a bill is never asked, since it counts whatever its exclusion (spec §6.1 rule 4).
 */
async function transferSuggestions(
	db: D1Database,
): Promise<{ item: TransactionSuggestion; order: number }[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.raw_name AS bankText, ${merchantKeySql("t")} AS merchantKey, ${LABEL_SQL},
				t.transfer_confidence AS transferConfidence
			FROM transactions t ${JOIN_MERCHANT}
			WHERE ${transferAskedSql("t")}`,
		)
		.all<Candidate & { transferConfidence: number }>();

	return results.map((row) => ({
		order: row.id,
		item: {
			kind: "transfer",
			id: `transfer-${row.id}`,
			transactionId: row.id,
			date: row.date,
			amountCents: row.amountCents,
			bankText: row.bankText,
			merchantKey: row.merchantKey,
			merchant: merchantLabel(row.displayName, row.merchantKey),
			label: cardLabel(row),
			sure: confidencePercent(row.transferConfidence),
			categoryId: null,
			category: null,
		},
	}));
}

/**
 * True when the review screen can ask about the category of the row `alias` names: the queue's own check, repeated by the route's Something else and Yes writes so a stale answer changes nothing. The range (`askedSql`, with the 40% floor) is written in, as code constants. A pending purchase is not asked, for the same
 * reason as a pending credit (an owner decision): Plaid can still change or remove it. So new-category filing (fileInNewCategory) and
 * the resort run's needAnswer count leave it out until it posts, and handle it then.
 */
export const categoryAskedSql = (alias: string) =>
	`(${alias}.parent_id IS NULL AND ${alias}.is_split = 0 AND ${alias}.category_id IS NULL AND ${alias}.category_source IS NULL
		AND ${alias}.pending = 0 AND ${categoryMaybeSql(alias)} AND ${alias}.flag_income = 0 AND ${jevAsksAboutSql(alias)}
		AND (${alias}.amount_cents >= 0 OR COALESCE(${alias}.credit_reviewed, 0) = 1)
		AND EXISTS (SELECT 1 FROM categories ac WHERE ac.id = ${alias}.jev_category_id AND ac.archived = 0))`;

/**
 * A category Tally guessed and nobody has set. Shown the same way as the row's dashed "Maybe" (the
 * category join in `MAYBE_CATEGORY_COLUMNS`): an active category, and an unsure guess. A credit held for
 * review waits until it is reviewed, as Needs category and Organize leave it out (decision 70). A payment
 * linked to a bill is asked even when excluded, as its row shows the Maybe (`jevAsksAboutSql` keeps the rest out).
 */
async function categorySuggestions(
	db: D1Database,
	showLines: boolean,
): Promise<{ item: TransactionSuggestion; order: number }[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, t.date, t.amount_cents AS amountCents, t.raw_name AS bankText, ${merchantKeySql("t")} AS merchantKey, ${LABEL_SQL},
				t.category_confidence AS categoryConfidence, c.id AS categoryId, c.name AS category,
				${shownLineSql("t")} AS lookupLine
			FROM transactions t ${JOIN_MERCHANT}
			JOIN categories c ON c.id = t.jev_category_id AND c.archived = 0
			WHERE ${categoryAskedSql("t")}`,
		)
		.all<
			Candidate & {
				categoryConfidence: number;
				categoryId: number;
				category: string;
				lookupLine: string | null;
			}
		>();

	return results.map((row) => {
		const item: TransactionSuggestion = {
			kind: "category",
			id: `category-${row.id}`,
			transactionId: row.id,
			date: row.date,
			amountCents: row.amountCents,
			bankText: row.bankText,
			merchantKey: row.merchantKey,
			merchant: merchantLabel(row.displayName, row.merchantKey),
			label: cardLabel(row),
			sure: confidencePercent(row.categoryConfidence),
			categoryId: row.categoryId,
			category: row.category,
		};

		// The line is added only while the line is shown (#988), so no other item carries the key.
		if (showLines && row.lookupLine) item.lookupLine = row.lookupLine;

		return { order: row.id, item };
	});
}

/**
 * New categories: the pending suggestions from Settings, each with its purchases. A store whose "Never
 * suggest" line for a new category is set drops out of the suggestion (pendingSuggestions leaves its rows
 * out), and a suggestion with no store left is not asked at all (decision 101).
 */
async function newCategorySuggestions(
	db: D1Database,
	only?: SuggestionFilter,
): Promise<{ item: NewCategorySuggestion; order: number }[]> {
	// Every pending suggestion, not only the ten Settings lists: the count covers every kind (decision 101). Organize's
	// card asks for the one suggestion it shows, so that load reads one.
	const suggestions = await pendingSuggestions(
		db,
		only ? 1 : Number.MAX_SAFE_INTEGER,
		only,
	);

	if (suggestions.length === 0) return [];
	// The same check Settings makes for its "Add to" or "Restore" button: a category with the name, as sameName reads it.
	const categories = await categoryNames(db);

	const ids = suggestions.flatMap((suggestion) =>
		suggestion.rows.map((row) => row.id),
	);

	const { results } = await db
		.prepare(
			`SELECT t.id, ${merchantKeySql("t")} AS merchantKey, m.display_name AS displayName, ${ownNameSql("t")} AS ownName
			FROM transactions t LEFT JOIN merchants m ON m.raw_name = ${merchantKeySql("t")}
			WHERE t.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<{
			id: number;
			merchantKey: string;
			displayName: string | null;
			ownName: string | null;
		}>();

	const byId = new Map(results.map((row) => [row.id, row]));
	const items: { item: NewCategorySuggestion; order: number }[] = [];

	for (const suggestion of suggestions) {
		const rows = suggestion.rows.flatMap((row) => {
			const found = byId.get(row.id);

			if (!found) return [];

			return [
				{
					transactionId: row.id,
					date: row.date,
					amountCents: row.amountCents,
					merchantKey: found.merchantKey,
					merchant: merchantLabel(found.displayName, found.merchantKey),
					label: cardLabel(found),
				},
			];
		});

		if (rows.length === 0) continue;

		// Each store once, in the order its first purchase came in, so the question reads the same every time.
		const stores = [
			...new Map(
				[...rows]
					.sort((a, b) => a.transactionId - b.transactionId)
					.map((row) => [
						row.merchantKey,
						{ merchantKey: row.merchantKey, merchant: row.merchant },
					]),
			).values(),
		];

		const name = tidyName(suggestion.name);
		const found = categories.find((c) => sameName(c.name, name));
		items.push({
			order: suggestion.id,
			item: {
				kind: "new_category",
				id: `new-${suggestion.id}`,
				suggestionId: suggestion.id,
				name,
				existing: found?.name ?? null,
				archived: found?.archived ?? false,
				date: rows.reduce(
					(latest, row) => (row.date > latest ? row.date : latest),
					"",
				),
				rows,
				stores,
			},
		});
	}

	return items;
}

/**
 * Names: the merchants with a suggested name waiting (`namesToReview`, which follows the names switch).
 * Ordered by the merchant's newest charge, so the newest name is asked first.
 */
async function nameSuggestions(
	db: D1Database,
	switches: AiSwitches,
): Promise<{ item: NameSuggestion; order: number }[]> {
	const reviews = await namesToReview(db, switches);

	if (reviews.length === 0) return [];
	const keys = reviews.map((review) => review.key);

	const { results } = await db
		.prepare(
			`SELECT ${merchantKeySql("t")} AS merchantKey, MAX(t.date) AS latest, SUM(t.amount_cents) AS totalCents
			FROM transactions t
			WHERE t.parent_id IS NULL AND ${merchantKeySql("t")} IN (SELECT value FROM json_each(?))
			GROUP BY ${merchantKeySql("t")}`,
		)
		.bind(JSON.stringify(keys))
		.all<{ merchantKey: string; latest: string; totalCents: number }>();

	const totals = new Map(results.map((row) => [row.merchantKey, row]));

	return reviews.map((review) => ({
		order: review.id,
		item: {
			kind: "name",
			id: `name-${review.id}`,
			rowId: review.id,
			merchantKey: review.key,
			date: totals.get(review.key)?.latest ?? "",
			totalCents: totals.get(review.key)?.totalCents ?? 0,
			review,
		},
	}));
}

/** Newest first within a kind: the newest charge's date, then the higher row number. */
function newestFirst<T extends SuggestionItem>(
	items: { item: T; order: number }[],
): T[] {
	return [...items]
		.sort((a, b) => b.item.date.localeCompare(a.item.date) || b.order - a.order)
		.map(({ item }) => item);
}

/**
 * Every item the review screen asks, in order, with each AI switch applied: Spot paychecks gates income,
 * Guess categories gates transfers, categories and new categories, and Suggest store names gates Tally's
 * guessed names (the bank's own names are still asked). The switches are read here unless passed in.
 */
export async function suggestionQueue(
	db: D1Database,
	switches?: AiSwitches,
): Promise<SuggestionItem[]> {
	const s = switches ?? (await readAiSwitches(db));

	const [income, transfer, category, newCategory, names] = await Promise.all([
		s.income ? incomeSuggestions(db) : [],
		s.categories ? transferSuggestions(db) : [],
		s.categories ? categorySuggestions(db, linesShown(s)) : [],
		s.categories ? newCategorySuggestions(db) : [],
		nameSuggestions(db, s),
	]);

	const byKind: Record<SuggestionKind, SuggestionItem[]> = {
		income: newestFirst(income),
		transfer: newestFirst(transfer),
		category: newestFirst(category),
		new_category: newestFirst(newCategory),
		name: newestFirst(names),
	};

	return ORDER.flatMap((kind) => byKind[kind]);
}

/**
 * The one waiting new-category suggestion Organize's card asks about, with its purchases (decision 120): the one holding
 * a purchase from these merchant keys, or the one with this id. It follows Settings' rule. Like Settings' card, it is not
 * gated by Guess categories, so a suggestion waits until it is answered whatever that switch says; the Suggestions page's
 * queue (suggestionQueue) is gated by it.
 */
export async function newCategoryItem(
	db: D1Database,
	only: SuggestionFilter,
): Promise<NewCategorySuggestion | undefined> {
	return (await newCategorySuggestions(db, only))[0]?.item;
}

const KEY_CHUNK = 90;

/** Reads stored non-empty display names for `keys` using Drizzle ORM. */
export async function readStoreDisplayNames(
	db: D1Database,
	keys: string[],
): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	const orm = drizzle(db);

	for (let i = 0; i < keys.length; i += KEY_CHUNK) {
		const chunk = keys.slice(i, i + KEY_CHUNK);

		const rows = await orm
			.select({
				key: merchants.rawName,
				name: merchants.displayName,
			})
			.from(merchants)
			.where(
				and(
					inArray(merchants.rawName, chunk),
					isNotNull(merchants.displayName),
					ne(merchants.displayName, ""),
				),
			)
			.all();

		for (const row of rows) {
			if (row.name) map.set(row.key, row.name);
		}
	}

	return map;
}

/** Reads the merchant keys still asked about by `neverSuggestAskedSql(kind)` for item `id`. */
export async function askedNeverSuggestKeys(
	db: D1Database,
	kind: NeverSuggestKind,
	id: number,
): Promise<string[]> {
	// Stays raw: reads from neverSuggestAskedSql(kind) SQL helper.
	const { results } = await db
		.prepare(`SELECT key FROM (${neverSuggestAskedSql(kind)})`)
		.bind(id)
		.all<{ key: string }>();

	return results.map((row) => row.key);
}
