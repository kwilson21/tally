import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { householdSettingUpsert } from "./household-setting";
import { householdMembers, householdSettings, plaidItems } from "./schema";

export async function readBankSignInEmails(db: D1Database): Promise<boolean> {
	const row = await drizzle(db)
		.select({ value: householdSettings.value })
		.from(householdSettings)
		.where(eq(householdSettings.key, "bank_sign_in_emails"))
		.get();

	return row?.value !== "off";
}

export async function saveBankSignInEmails(
	db: D1Database,
	on: boolean,
): Promise<void> {
	await householdSettingUpsert(db, "bank_sign_in_emails", on ? "on" : "off");
}

/**
 * Notes a verified sign-in. An address that isn't removed is refreshed at each new Access session,
 * or at each visit when its token has no issue time (null). A removed address comes back only for a
 * session issued after its removal. A visit without an issue time never lowers the stored session.
 * Stays raw SQL: one upsert with a conditional DO UPDATE WHERE over unixepoch and datetime, which reads
 * plainer as SQL than as a builder chain (decision 179).
 */
export async function noteHouseholdMember(
	db: D1Database,
	email: string,
	issuedAt: number | null,
) {
	await db
		.prepare(
			"INSERT INTO household_members (email, session_issued_at) VALUES (?, COALESCE(?, 0)) ON CONFLICT(email) DO UPDATE SET last_seen_at = datetime('now'), session_issued_at = MAX(household_members.session_issued_at, excluded.session_issued_at), removed_at = NULL WHERE (household_members.removed_at IS NULL AND (? IS NULL OR household_members.session_issued_at < excluded.session_issued_at)) OR (? IS NOT NULL AND household_members.session_issued_at < excluded.session_issued_at AND ? > unixepoch(household_members.removed_at))",
		)
		.bind(email, issuedAt, issuedAt, issuedAt, issuedAt)
		.run();
}

/** The members a reminder can go to: not removed, and seen in the last 90 days. Shaped as D1's result, for its callers. */
export async function reconnectRecipients(
	db: D1Database,
): Promise<{ results: { email: string }[] }> {
	const results = await drizzle(db)
		.select({ email: householdMembers.email })
		.from(householdMembers)
		.where(
			and(
				isNull(householdMembers.removedAt),
				sql`${householdMembers.lastSeenAt} >= datetime('now', '-90 days')`,
			),
		)
		.orderBy(householdMembers.email)
		.all();

	return { results };
}

export type ReconnectBankRow = {
	id: number;
	institution_name: string;
	last_synced_at: string | null;
	reconnect_emailed_at: string | null;
	accounts: string;
};

/**
 * Connected banks needing attention, with each bank's accounts as JSON.
 * Stays raw SQL: a json_group_array over a correlated subquery with literal json_object keys reads plainer as SQL (decision 179).
 */
export async function staleBanksForReconnect(
	db: D1Database,
): Promise<ReconnectBankRow[]> {
	const result = await db
		.prepare(
			`SELECT p.id, p.institution_name, p.last_synced_at, p.reconnect_emailed_at,
		(SELECT json_group_array(json_object('name', a.name, 'mask', a.mask)) FROM accounts a WHERE a.plaid_item_id = p.id) AS accounts
		FROM plaid_items p WHERE p.status = 'needs_attention' AND p.disconnected_at IS NULL
		ORDER BY p.id`,
		)
		.all<ReconnectBankRow>();

	return result.results;
}

/** Claims a bank's reconnect email send while its previous reminder timestamp and attention status still hold. */
export async function claimReconnectEmail(
	db: D1Database,
	input: {
		bankId: number;
		previousEmailedAt: string | null;
		claimedAt: string;
	},
): Promise<boolean> {
	const claim = await drizzle(db)
		.update(plaidItems)
		.set({ reconnectEmailedAt: input.claimedAt })
		.where(
			and(
				eq(plaidItems.id, input.bankId),
				// IS, not =: a bank never emailed (null) must match too.
				sql`${plaidItems.reconnectEmailedAt} IS ${input.previousEmailedAt}`,
				eq(plaidItems.status, "needs_attention"),
				isNull(plaidItems.disconnectedAt),
			),
		)
		.run();

	return claim.meta.changes > 0;
}

/** Releases a bank's reconnect email claim if no recipient received it. */
export async function releaseReconnectEmailClaim(
	db: D1Database,
	input: {
		bankId: number;
		claimedAt: string;
		restoreEmailedAt: string | null;
	},
): Promise<void> {
	await drizzle(db)
		.update(plaidItems)
		.set({ reconnectEmailedAt: input.restoreEmailedAt })
		.where(
			and(
				eq(plaidItems.id, input.bankId),
				eq(plaidItems.reconnectEmailedAt, input.claimedAt),
				eq(plaidItems.status, "needs_attention"),
				isNull(plaidItems.disconnectedAt),
			),
		)
		.run();
}
