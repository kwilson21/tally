// How the feedback rule (src/rules/feedback.ts) reads its fact and saves what it decides (decisions 190 and 206). The rule
// decides in TypeScript; the database only checks that the sender is still under the hour's limit the rule checked, and
// raises an error when they are not, so two sends at once cannot both be the tenth.
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { readySql, releaseSql } from "../machines/feedback-filing";
import {
	type FeedbackFacts,
	type FeedbackRequest,
	type FeedbackWrite,
	MAX_HOUSEHOLD_FEEDBACK_AN_HOUR,
} from "../rules/feedback";
import type { Decided } from "../rules/terms";
import { decideAndSave, guardedSave } from "./guarded-save";
import { leftEmpty } from "./refused";
import { feedback as feedbackTable } from "./schema";

export type FeedbackRow = {
	id: number;
	type: string;
	feeling: string;
	message: string;
	page: string;
	device: string;
	client_context: string | null;
	attempts: number;
};

/** How many messages a sender has stored in the hour before a time, as SQL over those two parameters. */
const sentThisHour = (sender: string, now: string) =>
	`(SELECT COUNT(*) FROM feedback WHERE actor = ${sender} AND created_at > datetime(${now}, '-1 hour'))`;

/** How many messages the whole household has stored in the hour before a time (guards against cookie rotation). */
const householdSentThisHour = (now: string) =>
	`(SELECT COUNT(*) FROM feedback WHERE created_at > datetime(${now}, '-1 hour'))`;

/** What the feedback rule reads: the sender's and household's messages in the hour before `now`. A form with no sender has none. */
export async function feedbackFacts(
	db: D1Database,
	sender: string | null,
	now: string,
): Promise<FeedbackFacts> {
	if (sender === null) return { sentThisHour: 0, householdSentThisHour: 0 };

	const row = await db
		.prepare(
			`SELECT ${sentThisHour("?1", "?2")} AS sentThisHour, ${householdSentThisHour("?2")} AS householdSentThisHour`,
		)
		.bind(sender, now)
		.first<FeedbackFacts>();

	return {
		sentThisHour: row?.sentThisHour ?? 0,
		householdSentThisHour: row?.householdSentThisHour ?? 0,
	};
}

/**
 * The statement that stores a message. Its guard: the message is NULL unless the sender still has fewer stored this hour
 * than the rule's limit and the household is under its hourly ceiling, and the column is NOT NULL, so a miss fails the
 * statement with an error feedbackChangedSinceRead knows. SQLite's RAISE works only inside a trigger, so the NOT NULL
 * failure is how a plain statement raises.
 *
 * The technical context's column is named only when there is context to store, so with diagnostics off the statement
 * never mentions it (verification/feedback-integration.test.ts holds that). The first six values keep the places that
 * suite reads them at: the sender, the kind, the feeling, the cleaned message, the page and the device.
 */
export function feedbackSaveStatement(
	db: D1Database,
	save: FeedbackWrite,
): D1PreparedStatement {
	const withContext = save.clientContext !== null;

	return db
		.prepare(
			`INSERT INTO feedback (actor, type, feeling, message, page, device, created_at, app_version${withContext ? ", client_context" : ""})
			SELECT ?1, ?2, ?3, CASE WHEN ${sentThisHour("?1", "?7")} < ?9 AND ${householdSentThisHour("?7")} < ${MAX_HOUSEHOLD_FEEDBACK_AN_HOUR} THEN ?4 END, ?5, ?6, datetime(?7), ?8${withContext ? ", ?10" : ""}`,
		)
		.bind(
			save.sender,
			save.type,
			save.feeling,
			save.message,
			save.page,
			save.device,
			save.now,
			save.appVersion,
			save.sentThisHourBelow,
			...(withContext ? [save.clientContext] : []),
		);
}

/**
 * Whether a save failed because the sender's hour had filled up since the rule read it, and not for any other reason.
 * Only the statement above can write a NULL message.
 */
export const feedbackChangedSinceRead = leftEmpty("feedback", "message");

/**
 * Reads the sender's count, asks the rule and stores the message, asking again on a fresh count when the guard raises
 * (decideAndSave). What it saved is the new row's id.
 */
export const decideFeedback = <E>(
	db: D1Database,
	feedbackRule: {
		decide: (
			request: FeedbackRequest,
			facts: FeedbackFacts,
		) => Decided<FeedbackWrite, E> | Promise<Decided<FeedbackWrite, E>>;
	},
	request: FeedbackRequest,
) =>
	decideAndSave({
		facts: () => feedbackFacts(db, request.sender, request.now),
		decide: (facts) => feedbackRule.decide(request, facts),
		save: (write) =>
			guardedSave(
				async () =>
					Number(
						(await feedbackSaveStatement(db, write).run()).meta.last_row_id,
					),
				feedbackChangedSinceRead,
			),
		gaveUp: "Feedback kept arriving while a message was being saved.",
	});

/** Reads one stored feedback report by id using Drizzle ORM. */
export async function readFeedbackRow(
	db: D1Database,
	id: number,
): Promise<FeedbackRow | undefined> {
	return drizzle(db)
		.select({
			id: feedbackTable.id,
			type: feedbackTable.type,
			feeling: feedbackTable.feeling,
			message: feedbackTable.message,
			page: feedbackTable.page,
			device: feedbackTable.device,
			client_context: feedbackTable.clientContext,
			attempts: feedbackTable.attempts,
		})
		.from(feedbackTable)
		.where(eq(feedbackTable.id, id))
		.get();
}

/**
 * Claims a feedback row for GitHub filing while the filing machine's `readySql()` holds.
 * Stays raw D1 `.prepare()` so `verification/feedback-integration.test.ts`'s `fakeDb()` stub works.
 */
export async function claimFeedbackRow(
	db: D1Database,
	id: number,
): Promise<boolean> {
	const claim = await db
		.prepare(
			`UPDATE feedback SET filing_at = CURRENT_TIMESTAMP, attempts = attempts + 1 WHERE id = ? AND ${readySql()}`,
		)
		.bind(id)
		.run();

	return claim.meta.changes > 0;
}

/**
 * Releases a feedback filing claim for a machine transition (`releaseSql`), storing HTTP status when GitHub answered.
 * Stays raw D1 `.prepare()` for `releaseSql` / `fakeDb()` compatibility.
 */
export async function giveBackFeedback(
	db: D1Database,
	id: number,
	move: "REJECTED" | "TOKEN_REFUSED" | "FAILED",
	status?: number,
): Promise<void> {
	const statement = db.prepare(releaseSql(move, status !== undefined));

	await (status === undefined
		? statement.bind(id)
		: statement.bind(status, id)
	).run();
}

/** Marks a feedback report as filed to GitHub using Drizzle ORM. */
export async function markFeedbackFiled(
	db: D1Database,
	id: number,
	githubIssueNumber: number,
	lastStatus: number,
): Promise<void> {
	// If GitHub created the issue and this write fails, the next try files it again: a duplicate. No machine can close
	// that gap, since the number is never stored (decision 221).
	await drizzle(db)
		.update(feedbackTable)
		.set({
			githubIssueNumber,
			filedAt: sql`CURRENT_TIMESTAMP`,
			lastStatus,
		})
		.where(eq(feedbackTable.id, id))
		.run();
}

/** Lists up to 20 unfiled feedback rows ready for retry using `readySql()`. */
export async function retryableFeedbackRows(
	db: D1Database,
): Promise<FeedbackRow[]> {
	const rows = await db
		.prepare(
			// The created_at wait is the retry's own, not part of the machine's rule for an unfiled row.
			`SELECT id, type, feeling, message, page, device, client_context, attempts FROM feedback WHERE ${readySql()} AND created_at <= datetime('now', '-10 minutes') ORDER BY id LIMIT 20`,
		)
		.all<FeedbackRow>();

	return rows.results;
}
