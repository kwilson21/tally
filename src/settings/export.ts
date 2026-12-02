import { merchantColumnSql } from "../db/merchant-key";
import { tidyName } from "../transactions/tidy-name";

export const EXPORT_COLUMNS = {
	categories: "id, name, icon, color, sort_order, archived, archived_on",
	category_archive_periods: "category_id, archived_on, restored_on",
	category_suggestions: "id, name, status, created_at, decided_at",
	budget_amounts: "category_id, effective_month, amount_cents",
	savings_goal_amounts: "effective_month, amount_cents",
	merchants:
		"raw_name, display_name, default_category_id, suggestion_status, names_asked, not_a_bill",
	// One row per suggested name of a merchant, by position (merchant_suggested_names, migration 0071).
	merchant_suggested_names: "merchant_key, position, name",
	// The store lookup's state and its line, per bank text searched (migration 0074, spec §7).
	merchant_lookups:
		"lookup_text, status, line, attempts, claimed_at, claimed_by, failed_at, looked_up_at",
	merchant_lookup_texts: "merchant_key, lookup_text, private",
	// The store lookup's payee mark, one row per transaction Jev was asked about (migration 0075, spec §5).
	lookup_cleared: "transaction_id, input_mark, cleared",
	// The second ask's dispatch claim, one row per transaction (migration 0080).
	lookup_second_claims: "transaction_id, turn_id",
	// The store lookup's answer, one row per transaction Jev was asked about with the line (migration 0078, spec §5).
	lookup_answers:
		"transaction_id, lookup_text, kept, kept_category_id, kept_confidence",
	merchant_name_failures: "raw_name, failed_at",
	// Each account names its bank and says whether it's disconnected, since bank rows carry no id. An uploaded Apple Card
	// has no bank connection: its bank is Apple Card, and it can't be disconnected (spec §8.10).
	accounts: `id, plaid_item_id, plaid_account_id, name, mask, type, subtype, is_liability, balance_cents, updated_at, uploaded_on, balance_on, removed_at, counted_from,
		COALESCE((SELECT institution_name FROM plaid_items p WHERE p.id = accounts.plaid_item_id), CASE WHEN accounts.subtype = 'apple_card' THEN 'Apple Card' END) AS bank,
		COALESCE((SELECT CASE WHEN p.disconnected_at IS NOT NULL THEN 1 ELSE 0 END FROM plaid_items p WHERE p.id = accounts.plaid_item_id), CASE WHEN accounts.subtype = 'apple_card' THEN 0 END) AS bank_disconnected`,
	balance_history: "account_id, date, balance_cents",
	transactions:
		"id, plaid_transaction_id, account_id, date, amount_cents, raw_name, category_id, category_source, category_confidence, flag_transfer, flag_reimbursement, flag_income, income_source, income_confidence, transfer_confidence, credit_reviewed, credit_reviewed_by, excluded, parent_id, is_split, refund_of_id, refund_unlinked_purchase_date, note, updated_by, updated_at, excluded_source, jev_category_id, jev_failed_at, jev_attempts, plaid_category, plaid_detailed_category, split_removed_from_cents, split_removed_bills, merchant_name, pending, jev_none_fit, jev_mixed, jev_also_category_id, category_suggestion_id, kind, for_person_id, details_asked, note_guessed, note_tried_at, note_failed_at, note_dismissed, note_worth_writing, note_state, kind_guessed, for_person_guessed, kind_cleared, for_person_cleared, income_maybe_declined, transfer_maybe_declined, own_name, apple_category, upload_key, upload_twin",
	bills:
		"id, name, amount_cents, due_day, frequency, anchor_month, anchor_date, category_id, merchant_raw_name, merchant_raw_text, active, added_on",
	bill_amounts: "bill_id, effective_month, amount_cents",
	bill_payments:
		"id, bill_id, period, transaction_id, matched_by, status, created_at",
	planned_expenses: "id, name, amount_cents, month, transaction_id, created_by",
	// What AI did (spec §8.6): what Tally applied, by kind, transaction or merchant and household day; no amounts.
	ai_log:
		"id, kind, transaction_id, merchant_raw_name, household_day, created_at",
	// What a person answered to a "Maybe …" (decision 155): the kind, the guess's confidence, the answer and the day; no transaction.
	maybe_answers:
		"id, kind, confidence, answer, household_day, created_at, with_line",
	// The name Workers AI gave a Maybe card's "New category" row, or NULL for "no name" (decision 161), and when it was kept.
	// categories_key is a hash of the active categories it was asked against (decision 165). claim is left out: it is the
	// random token that lets one request finish the row (migration 0063).
	maybe_names: "transaction_id, name, created_at, categories_key",
	// What Tally has learned (decision 162): the cleaned bank text a person forgot, and when. Its lines are derived.
	// rule_category_id is the rule a Forget removed, for its Undo (decision 163).
	forgotten_texts:
		"id, cleaned_text, forgotten_at, previous_forgotten_at, rule_category_id",
	// A rule a person made with Change (decision 163): the cleaned bank text and the category; no amounts or transactions.
	bank_text_rules: "id, cleaned_text, category_id, created_at, updated_at",
	// push_subscriptions is not listed on purpose: each device's push endpoint and keys are device tokens, like the access token.
	household_settings: "key, value",
	household_members:
		"email, first_seen_at, last_seen_at, session_issued_at, removed_at, home_seen_at",
	household_people: "id, name",
	never_suggest_rules: "id, merchant_key, kind, decided_on, created_at",
} as const;

/** A dollar value for a spreadsheet, calculated without turning stored money into a float. */
export function exportDollars(cents: number): string {
	const sign = cents < 0 ? "-" : "";
	const absolute = Math.abs(cents);

	return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

/** One CSV cell: the text, number, yes/no or empty value the export writes. */
export type CsvValue = string | number | boolean | null | undefined;

/** RFC 4180 permits bare fields, but commas, quotes and line breaks must be quoted. */
export function csvField(value: CsvValue): string {
	const text = value === null || value === undefined ? "" : String(value);

	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Prevent spreadsheet programs from interpreting an exported text cell as a formula. */
function csvText(value: string | null): string {
	if (value === null) return "";

	return /^[\s\t\r\n]*[=+\-@|]|^[\t\r\n]/.test(value) ? `'${value}` : value;
}

type CsvRow = {
	date: string;
	raw_name: string;
	display_name: string | null;
	own_name: string | null;
	amount_cents: number;
	category: string | null;
	excluded: number;
	kind: string | null;
	for_person: string;
	note: string | null;
	account: string;
};

export async function transactionsCsv(db: D1Database): Promise<string> {
	const { results } = await db
		.prepare(
			`SELECT t.date, t.raw_name, ${merchantColumnSql("t", "display_name")} AS display_name, t.own_name AS own_name, t.amount_cents,
				c.name AS category, t.excluded,
				CASE t.kind WHEN 'subscription' THEN 'Subscription' WHEN 'one_off' THEN 'One-off' WHEN 'bill' THEN 'Bill' WHEN 'transfer' THEN 'Transfer' END AS kind,
				COALESCE(hp.name, 'no one') AS for_person, t.note, a.name AS account
			FROM transactions t
			JOIN accounts a ON a.id = t.account_id
			LEFT JOIN categories c ON c.id = t.category_id
			LEFT JOIN household_people hp ON hp.id = t.for_person_id
			WHERE t.is_split = 0
			ORDER BY t.date DESC, t.id DESC`,
		)
		.all<CsvRow>();

	const rows: CsvValue[][] = [
		[
			"date",
			"bank name",
			"merchant",
			"own_name",
			"amount (USD; positive = money out)",
			"category",
			"excluded",
			"kind",
			"for",
			"note",
			"account",
		],
		...results.map((row) => [
			row.date,
			csvText(row.raw_name),
			csvText(row.display_name ?? tidyName(row.raw_name)),
			csvText(row.own_name),
			exportDollars(row.amount_cents),
			csvText(row.category),
			row.excluded === 1,
			csvText(row.kind),
			csvText(row.for_person),
			csvText(row.note),
			csvText(row.account),
		]),
	];

	return `${rows.map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}

/** The two tables tallyExport reads with their own statements: a bank's name and status, and a document's file name and date. */
export const OWN_STATEMENTS = {
	// A disconnected bank keeps its old status column; its exported status says "disconnected".
	plaid_items:
		"SELECT institution_name, CASE WHEN disconnected_at IS NOT NULL THEN 'disconnected' ELSE status END AS status FROM plaid_items ORDER BY id",
	documents: "SELECT filename, uploaded_at FROM documents ORDER BY id",
} as const;

/** Build an allowlisted export in one batch, so every table comes from the same moment. Bank logins and document contents are never selected. */
export async function tallyExport(db: D1Database) {
	const tables = Object.entries(EXPORT_COLUMNS);

	const results = await db.batch([
		...tables.map(([table, columns]) =>
			db.prepare(`SELECT ${columns} FROM ${table}`),
		),
		db.prepare(OWN_STATEMENTS.plaid_items),
		db.prepare(OWN_STATEMENTS.documents),
	]);

	const [plaidItems, documents] = results.slice(tables.length);

	return {
		schema_version: 1,
		exported_at: new Date().toISOString(),
		...Object.fromEntries(
			tables.map(([table], index) => [table, results[index]?.results]),
		),
		plaid_items: plaidItems?.results,
		documents: documents?.results,
	};
}
