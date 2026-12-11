// How the settings rules (src/rules/settings.ts) read their facts and save what they decide (decisions 190 and 206).
// The rule decides in TypeScript; the database only checks that what the rule read has not changed since, and raises
// an error when it has, so a setting is never saved on rows that changed a moment earlier.
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import {
	type AiSwitchesFacts,
	type AiSwitchesWrite,
	type AlwaysRuleFacts,
	type ChangeLineFacts,
	type ChangeLineWrite,
	type ForgetWrite,
	type NeverSuggestLineFacts,
	type PersonFacts,
	PersonNameTaken,
	type RemoveAddressWrite,
	type RemoveAlwaysRuleWrite,
	type RemoveNeverSuggestWrite,
	type RemovePersonWrite,
	type RenamePersonWrite,
	removeNeverSuggestLine,
	type UndoForgetFacts,
	type UndoForgetWrite,
} from "../rules/settings";
import type { Decided } from "../rules/terms";
import { tidyName } from "../transactions/tidy-name";
import { undoLeftMs } from "../undo";
import { AI_SWITCHES_VERSION, aiSwitchStatements } from "./ai-switches";
import { changeBankTextRuleStatements } from "./bank-text-rules";
import { waitsForRunStatement } from "./first-tally";
import { decideAndSave, guardedSave } from "./guarded-save";
import { householdSettingUpsert } from "./household-setting";
import { CLEAR_MERCHANT_RULE_SQL } from "./merchant-rules";
import {
	NEVER_SUGGEST_KINDS,
	type NeverSuggestRule,
	removeNeverSuggestStatement,
} from "./never-suggest";
import { leftEmpty } from "./refused";
import {
	bankTextRules,
	categories,
	forgottenTexts,
	householdMembers,
	householdPeople,
	householdSettings,
	merchants,
	neverSuggestRules,
	pushSubscriptions,
	transactions,
} from "./schema";
import { waitingForJevSql } from "./transactions";

/**
 * The guard, the first statement of every save that read something: it adds nothing while the rows are still as the
 * rule read them, and tries to add a setting with no value when they are not. The value is NOT NULL, so that fails
 * the statement and the whole batch with an error settingsChangedSinceRead knows (SQLite's RAISE works only inside a
 * trigger). `version` is the rule's version SQL; its own values are bound first, then the version the rule read.
 * A list still written as SQL uses this one; a list written with Drizzle uses guardOrm, the same statement.
 */
const rawGuard = (
	db: D1Database,
	version: string,
	expectedVersion: string,
	...binds: (string | number)[]
) =>
	db
		.prepare(
			`INSERT INTO household_settings (key, value) SELECT 'settings_guard', NULL WHERE ${version} IS NOT ?${binds.length + 1}`,
		)
		.bind(...binds, expectedVersion);

/**
 * The same guard as guardOrm's builder: `version` is the rule's version as Drizzle SQL with its values bound, and the
 * version the rule read is bound last, as the raw guard binds it.
 */
const guardOrm = (db: D1Database, version: SQL, expectedVersion: string) =>
	drizzle(db)
		.insert(householdSettings)
		.select(
			drizzle(db)
				.select({
					key: sql`'settings_guard'`.as("key"),
					value: sql`NULL`.as("value"),
				})
				.from(sql`(SELECT 1)`)
				.where(sql`${version} IS NOT ${expectedVersion}`),
		);

/** Whether a save failed because what the rule read had changed, and not for any other reason. Only a guard can try to store a NULL setting. */
export const settingsChangedSinceRead = leftEmpty(
	"household_settings",
	"value",
);

/** A Drizzle batch: one or more builder statements, run with drizzle(db).batch, which needs at least one. */
type DrizzleItems = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

/**
 * What a save runs in one batch: the raw D1 statements of a list still written as SQL (they move with their batch), or
 * a Drizzle batch (`drizzle` is the batch's statements). Both are atomic; the two kinds are told apart by this wrapper.
 */
export type SettingBatch = D1PreparedStatement[] | { drizzle: DrizzleItems };

/** One Drizzle batch of the statements given, in order. */
const inOneBatch = (...items: DrizzleItems) => ({ drizzle: items });

const runBatch = (db: D1Database, batch: SettingBatch) =>
	Array.isArray(batch) ? db.batch(batch) : drizzle(db).batch(batch.drizzle);

/**
 * Reads a settings rule's facts, asks the rule and saves what it decides in one batch, asking again on fresh facts
 * when the guard raises (decideAndSave). `statements` may read what the save needs first, so it is asked for a promise.
 * Answers with the facts it decided on and what the rule decided (nothing, when what was asked is already true).
 */
export const decideSetting = <Request, F, W, E, Taken = never>(
	db: D1Database,
	settingRule: {
		decide: (
			request: Request,
			facts: F,
		) => Decided<W, E> | Promise<Decided<W, E>>;
	},
	request: Request,
	facts: (db: D1Database) => Promise<F>,
	statements: (db: D1Database, save: W) => SettingBatch | Promise<SettingBatch>,
	whenNameTaken?: () => Taken,
) =>
	decideAndSave({
		facts: () => facts(db),
		decide: (read) => settingRule.decide(request, read),
		save: (write) =>
			guardedSave(
				async () => runBatch(db, await statements(db, write)),
				settingsChangedSinceRead,
				whenNameTaken,
			),
		gaveUp: "A setting kept changing while it was being saved.",
	});

/** For a rule that reads nothing stored. */
export const noFacts = async () => null;

// The AI switches.

export async function aiSwitchesFacts(
	db: D1Database,
): Promise<AiSwitchesFacts> {
	const orm = drizzle(db);
	const keys = [
		"ai_names",
		"ai_details",
		"ai_categories",
		"ai_income",
		"ai_sort_on_arrival",
		"ai_lookup_stores",
	];

	const [rows, version] = await orm.batch([
		orm
			.select({ key: householdSettings.key, value: householdSettings.value })
			.from(householdSettings)
			.where(inArray(householdSettings.key, keys)),
		orm
			.select({
				version: sql<string>`(SELECT COALESCE(group_concat(key || '=' || value, '|'), '') FROM (SELECT key, value FROM household_settings WHERE key IN ('ai_names', 'ai_details', 'ai_categories', 'ai_income', 'ai_sort_on_arrival', 'ai_lookup_stores') ORDER BY key))`,
			})
			.from(sql`(SELECT 1)`),
	]);

	const off = new Set(
		rows.filter((row) => row.value === "off").map((row) => row.key),
	);

	return {
		switches: {
			names: !off.has("ai_names"),
			details: !off.has("ai_details"),
			categories: !off.has("ai_categories"),
			income: !off.has("ai_income"),
			sortOnArrival: !off.has("ai_sort_on_arrival"),
			lookupStores: !off.has("ai_lookup_stores"),
		},
		version: version[0]?.version ?? "",
	};
}

/** The switches that changed, and with Sort on arrival's turn-on, the mark that the rows it left wait for the daily run (decision 150). */
// stays SQL: its statements come from ai-switches.ts and first-tally.ts; moves with D2b.
export const aiSwitchesStatements = (db: D1Database, save: AiSwitchesWrite) => {
	const waiting = save.rowsWaitFor && waitingForJevSql(save.rowsWaitFor);

	return [
		rawGuard(db, AI_SWITCHES_VERSION, save.expectedVersion),
		...aiSwitchStatements(db, save.changed),
		...(waiting ? [waitsForRunStatement(db, waiting)] : []),
	];
};

// One stored value each.

export const timeZoneStatements = (db: D1Database, save: { zone: string }) =>
	inOneBatch(householdSettingUpsert(db, "time_zone", save.zone));

export const bankSignInEmailsStatements = (
	db: D1Database,
	save: { on: boolean },
) =>
	inOneBatch(
		householdSettingUpsert(db, "bank_sign_in_emails", save.on ? "on" : "off"),
	);

// A sign-in address.

export async function addressFacts(db: D1Database, email: string) {
	const row = await drizzle(db)
		.select({
			known: sql<number>`(SELECT COUNT(*) FROM ${householdMembers} WHERE ${householdMembers.email} = ${email})`,
			version: addressVersion(email),
		})
		.from(sql`(SELECT 1)`)
		.get();

	return { known: row?.known === 1, version: row?.version ?? "" };
}

/** ADDRESS_VERSION as Drizzle SQL, for the Drizzle guard. */
const addressVersion = (email: string) =>
	sql<string>`(SELECT COUNT(*) || ':' || COALESCE(MAX(${householdMembers.removedAt}), '') FROM ${householdMembers} WHERE ${householdMembers.email} = ${email})`;

export const removeAddressStatements = (
	db: D1Database,
	save: RemoveAddressWrite,
) =>
	inOneBatch(
		guardOrm(db, addressVersion(save.email), save.expectedVersion),
		drizzle(db)
			.update(householdMembers)
			.set({ removedAt: sql`datetime(${save.now} / 1000, 'unixepoch')` })
			.where(eq(householdMembers.email, save.email)),
		drizzle(db)
			.delete(pushSubscriptions)
			.where(eq(pushSubscriptions.memberEmail, save.email)),
	);

// The people of the household.

export async function personFacts(
	db: D1Database,
	id: number,
): Promise<PersonFacts> {
	const row = await drizzle(db)
		.select({
			name: sql<
				string | null
			>`(SELECT ${householdPeople.name} FROM ${householdPeople} WHERE ${householdPeople.id} = ${id})`,
			version: personVersion(id),
		})
		.from(sql`(SELECT 1)`)
		.get();

	return { name: row?.name ?? null, version: row?.version ?? "" };
}

/** The table's own index refuses a name the household has, in any capitals. */
export const personNameTaken = () => new PersonNameTaken();

/** PERSON_VERSION as Drizzle SQL, for the Drizzle guard. */
const personVersion = (id: number) =>
	sql<string>`COALESCE((SELECT hex(${householdPeople.name}) FROM ${householdPeople} WHERE ${householdPeople.id} = ${id}), 'none')`;

export const addPersonStatements = (db: D1Database, save: { name: string }) =>
	inOneBatch(drizzle(db).insert(householdPeople).values({ name: save.name }));

export const renamePersonStatements = (
	db: D1Database,
	save: RenamePersonWrite,
) =>
	inOneBatch(
		guardOrm(db, personVersion(save.id), save.expectedVersion),
		drizzle(db)
			.update(householdPeople)
			.set({ name: save.name })
			.where(eq(householdPeople.id, save.id)),
	);

/** The person's purchases have no cap, so one statement clears them all (decision 209); its result says how many. */
export const removePersonStatements = (
	db: D1Database,
	save: RemovePersonWrite,
) =>
	inOneBatch(
		guardOrm(db, personVersion(save.id), save.expectedVersion),
		drizzle(db)
			.update(transactions)
			.set({
				forPersonId: null,
				forPersonGuessed: 0,
				updatedBy: save.who,
				updatedAt: sql`datetime('now')`,
			})
			.where(eq(transactions.forPersonId, save.id)),
		drizzle(db).delete(householdPeople).where(eq(householdPeople.id, save.id)),
	);

// Tally's rules.

const ALWAYS_VERSION =
	"COALESCE((SELECT COALESCE(default_category_id, 'no rule') FROM merchants WHERE raw_name = ?1), 'none')";

const alwaysVersion = (merchantKey: string) =>
	sql<string>`COALESCE((SELECT COALESCE(${merchants.defaultCategoryId}, 'no rule') FROM ${merchants} WHERE ${merchants.rawName} = ${merchantKey}), 'none')`;

export async function alwaysRuleFacts(
	db: D1Database,
	merchantKey: string,
): Promise<AlwaysRuleFacts> {
	const row = await drizzle(db)
		.select({
			merchant: sql<
				string | null
			>`(SELECT COALESCE(NULLIF(${merchants.displayName}, ''), ${merchants.rawName}) FROM ${merchants} WHERE ${merchants.rawName} = ${merchantKey} AND ${merchants.defaultCategoryId} IS NOT NULL)`,
			version: alwaysVersion(merchantKey),
		})
		.from(sql`(SELECT 1)`)
		.get();

	return { merchant: row?.merchant ?? null, version: row?.version ?? "" };
}

// stays SQL: its statement is CLEAR_MERCHANT_RULE_SQL; moves with D2b.
export const removeAlwaysRuleStatements = (
	db: D1Database,
	save: RemoveAlwaysRuleWrite,
) => [
	rawGuard(db, ALWAYS_VERSION, save.expectedVersion, save.merchantKey),
	db.prepare(CLEAR_MERCHANT_RULE_SQL).bind(save.merchantKey),
];

const NEVER_VERSION =
	"COALESCE((SELECT hex(merchant_key) || ':' || kind FROM never_suggest_rules WHERE id = ?1), 'none')";

const neverVersion = (id: number) =>
	sql<string>`COALESCE((SELECT hex(${neverSuggestRules.merchantKey}) || ':' || ${neverSuggestRules.kind} FROM ${neverSuggestRules} WHERE ${neverSuggestRules.id} = ${id}), 'none')`;

export async function neverSuggestLineFacts(
	db: D1Database,
	clicked: { id: number; merchantKey: string; kind: string },
): Promise<NeverSuggestLineFacts<NeverSuggestRule>> {
	const knownKind = NEVER_SUGGEST_KINDS.find((known) => known === clicked.kind);
	const orm = drizzle(db);

	const [lineRows, version] = await orm.batch([
		orm
			.select({
				id: neverSuggestRules.id,
				merchantKey: neverSuggestRules.merchantKey,
				displayName: merchants.displayName,
				kind: neverSuggestRules.kind,
				decidedOn: neverSuggestRules.decidedOn,
			})
			.from(neverSuggestRules)
			.leftJoin(merchants, eq(merchants.rawName, neverSuggestRules.merchantKey))
			.where(
				and(
					eq(neverSuggestRules.id, clicked.id),
					eq(neverSuggestRules.merchantKey, clicked.merchantKey),
					knownKind ? eq(neverSuggestRules.kind, knownKind) : sql`0`,
				),
			),
		orm.select({ version: neverVersion(clicked.id) }).from(sql`(SELECT 1)`),
	]);

	const row = knownKind ? lineRows[0] : undefined;

	return {
		line: row
			? {
					id: row.id,
					merchantKey: row.merchantKey,
					merchant: row.displayName || tidyName(row.merchantKey),
					kind: row.kind,
					decidedOn: row.decidedOn,
				}
			: null,
		version: version[0]?.version ?? "",
	};
}

// stays SQL: its statement comes from never-suggest.ts; moves with D2b and D2d.
export const removeNeverSuggestStatements = (
	db: D1Database,
	save: RemoveNeverSuggestWrite<NeverSuggestRule>,
) => [
	rawGuard(db, NEVER_VERSION, save.expectedVersion, save.line.id),
	removeNeverSuggestStatement(db, save.line),
];

const removeLineRule = removeNeverSuggestLine<NeverSuggestRule>();

/**
 * A line's Remove, as the rule decides it, for a caller that wants the line and how many lines went with it: null when
 * the rule had nothing to do.
 */
export const removeNeverSuggest = async (
	db: D1Database,
	clicked: { id: number; merchantKey: string; kind: string },
): Promise<{ rule: NeverSuggestRule; removedCount: number } | null> => {
	const result = await decideSetting(
		db,
		removeLineRule,
		{ id: clicked.id },
		(read) => neverSuggestLineFacts(read, clicked),
		removeNeverSuggestStatements,
	);

	if (!result.ok || result.value.decided.kind !== "write") return null;

	// The statement that removes the lines is the batch's second, after the guard.
	return {
		rule: result.value.decided.save.line,
		removedCount: result.value.saved?.[1]?.meta.changes ?? 0,
	};
};

// The learned lines.

/** A text's Forget and its rule as one text, as SQL (?1 the cleaned text). */
const TEXT_VERSION = `(COALESCE((SELECT forgotten_at || ':' || COALESCE(previous_forgotten_at, '') FROM forgotten_texts
	WHERE cleaned_text = ?1), 'none') || '/' || COALESCE((SELECT category_id FROM bank_text_rules WHERE cleaned_text = ?1), 'none'))`;

const textVersionSql = (text: string) =>
	sql<string>`(COALESCE((SELECT ${forgottenTexts.forgottenAt} || ':' || COALESCE(${forgottenTexts.previousForgottenAt}, '') FROM ${forgottenTexts} WHERE ${forgottenTexts.cleanedText} = ${text}), 'none') || '/' || COALESCE((SELECT ${bankTextRules.categoryId} FROM ${bankTextRules} WHERE ${bankTextRules.cleanedText} = ${text}), 'none'))`;

/** The version of a text's Forget and rule. Whether the text has a learned line is the page's own read. */
export async function textVersion(db: D1Database, text: string) {
	const row = await drizzle(db)
		.select({ version: textVersionSql(text) })
		.from(sql`(SELECT 1)`)
		.get();

	return row?.version ?? "";
}

/** A time in milliseconds as SQLite's UTC text, to the millisecond, as SQL over the value bound at `mark`. */
const utc = (mark: string) =>
	`strftime('%Y-%m-%d %H:%M:%f', ${mark} / 1000.0, 'unixepoch')`;

/**
 * The Forget, one batch: it remembers the rule it removes (its Undo puts that rule back) and the time of an earlier
 * Forget, then the rule goes. The insert reads the rule before the delete, in order.
 */
// stays SQL: a Forget's own statements; moves with D2c.
export const forgetStatements = (db: D1Database, save: ForgetWrite) => [
	rawGuard(db, TEXT_VERSION, save.expectedVersion, save.text),
	db
		.prepare(
			`INSERT INTO forgotten_texts (cleaned_text, forgotten_at, rule_category_id)
			VALUES (?1, ${utc("?2")}, (SELECT category_id FROM bank_text_rules WHERE cleaned_text = ?1))
			ON CONFLICT(cleaned_text) DO UPDATE SET
				previous_forgotten_at = forgotten_texts.forgotten_at,
				forgotten_at = excluded.forgotten_at,
				rule_category_id = excluded.rule_category_id
			RETURNING id`,
		)
		.bind(save.text, save.now),
	db
		.prepare("DELETE FROM bank_text_rules WHERE cleaned_text = ?")
		.bind(save.text),
];

/** The time left on a Forget's Undo, in milliseconds, for a Forget made at `forgottenAt` and read at `now`. */
export const forgetUndoLeftMs = (forgottenAt: number, now: number) =>
	undoLeftMs(forgottenAt, now);

const FORGET_VERSION =
	"COALESCE((SELECT forgotten_at || ':' || COALESCE(previous_forgotten_at, '') FROM forgotten_texts WHERE id = ?1), 'none')";

const forgetVersion = (id: number) =>
	sql<string>`COALESCE((SELECT ${forgottenTexts.forgottenAt} || ':' || COALESCE(${forgottenTexts.previousForgottenAt}, '') FROM ${forgottenTexts} WHERE ${forgottenTexts.id} = ${id}), 'none')`;

export async function undoForgetFacts(
	db: D1Database,
	id: number,
): Promise<UndoForgetFacts> {
	const orm = drizzle(db);

	const [rows, version] = await orm.batch([
		orm
			.select({
				atMs: sql<number>`CAST(ROUND((julianday(${forgottenTexts.forgottenAt}) - 2440587.5) * 86400000) AS INTEGER)`,
				hadEarlier: sql<number>`${forgottenTexts.previousForgottenAt} IS NOT NULL`,
			})
			.from(forgottenTexts)
			.where(eq(forgottenTexts.id, id)),
		orm.select({ version: forgetVersion(id) }).from(sql`(SELECT 1)`),
	]);

	const forgotten = rows[0];

	return {
		forgotten: forgotten
			? { atMs: forgotten.atMs, hadEarlier: forgotten.hadEarlier === 1 }
			: null,
		version: version[0]?.version ?? "",
	};
}

/**
 * The Undo, one batch: the rule the Forget removed comes back, unless the text has a newer rule (ON CONFLICT keeps that
 * one), and the Forget's row goes back to its earlier time, or goes.
 */
// stays SQL: an Undo's own statements; moves with D2c.
export const undoForgetStatements = (db: D1Database, save: UndoForgetWrite) => [
	rawGuard(db, FORGET_VERSION, save.expectedVersion, save.id),
	db
		.prepare(
			`INSERT INTO bank_text_rules (cleaned_text, category_id)
			SELECT cleaned_text, rule_category_id FROM forgotten_texts
			WHERE id = ? AND rule_category_id IS NOT NULL
			ON CONFLICT(cleaned_text) DO NOTHING`,
		)
		.bind(save.id),
	save.backToEarlier
		? db
				.prepare(
					"UPDATE forgotten_texts SET forgotten_at = previous_forgotten_at, previous_forgotten_at = NULL, rule_category_id = NULL WHERE id = ?",
				)
				.bind(save.id)
		: db.prepare("DELETE FROM forgotten_texts WHERE id = ?").bind(save.id),
];

/** The chosen category (?2) and the text's rule (?1) as one text, as SQL. */
const CHANGE_VERSION = `(COALESCE((SELECT archived FROM categories WHERE id = ?2), 'none') || '/'
	|| COALESCE((SELECT category_id FROM bank_text_rules WHERE cleaned_text = ?1), 'none'))`;

const changeVersion = (text: string, categoryId: number) =>
	sql<string>`(COALESCE((SELECT ${categories.archived} FROM ${categories} WHERE ${categories.id} = ${categoryId}), 'none') || '/' || COALESCE((SELECT ${bankTextRules.categoryId} FROM ${bankTextRules} WHERE ${bankTextRules.cleanedText} = ${text}), 'none'))`;

/** What a Change reads beside the page's own line: the chosen category, with the version. */
export async function changeLineFacts(
	db: D1Database,
	text: string,
	categoryId: number,
	line: ChangeLineFacts["line"],
): Promise<ChangeLineFacts> {
	const row = await drizzle(db)
		.select({
			id: categories.id,
			name: categories.name,
			archived: categories.archived,
			version: changeVersion(text, categoryId),
		})
		.from(sql`(SELECT 1)`)
		.leftJoin(categories, eq(categories.id, categoryId))
		.get();

	return {
		line,
		category:
			row?.id == null
				? null
				: { id: row.id, name: row.name ?? "", archived: row.archived === 1 },
		version: row?.version ?? "",
	};
}

/**
 * A Change's batch: the guard, the rule, then the merchant rules and every bank-text rule's fill, so a merchant rule
 * still wins. The rows a rule fills have no cap, so SQL fills them (decision 209).
 */
// stays SQL: it uses merchantRuleStatement in transactions.ts; moves with D2e.
export const changeLineStatements = async (
	db: D1Database,
	save: ChangeLineWrite,
) => [
	rawGuard(
		db,
		CHANGE_VERSION,
		save.expectedVersion,
		save.text,
		save.categoryId,
	),
	...(await changeBankTextRuleStatements(db, save.text, save.categoryId)),
];
