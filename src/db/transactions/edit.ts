import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { householdToday } from "../../dates";
import {
	type Edit,
	excludedAfterSave,
	excludeKept,
	followsPurchaseAfterSave,
	includedTransferCredit,
	merchantRuleChange,
} from "../../transactions/edit";
import { nameSource } from "../../transactions/name-suggestions";
import { oneOffGuessesAgain } from "../../transactions/rename";
import { tidyName } from "../../transactions/tidy-name";
import { KEPT_NAME_LOG_SQL } from "../ai-log";
import {
	FOLLOWS_PURCHASE,
	followsPurchase,
	includedSql,
	isIncluded,
	jevAsksAboutSql,
	paysBillSql,
	paysPlanSql,
} from "../counted-month";
import { merchantColumnSql, merchantKeySql } from "../merchant-key";
import { SETTLE_SUGGESTION_SQL } from "../merchant-names";
import { CLEAR_MERCHANT_RULE_SQL } from "../merchant-rules";
import type { NoteState } from "../note-state";
import { afterNoteEvent } from "../note-state";
import { isPlaidTransferSql } from "../plaid-transfers";
import { unlinkUnfitCashPlanPaymentsSql } from "../planned-expenses";
import {
	refundFitsSql,
	refundLeftCents,
	splitPartMisfitSql,
} from "../refunded";
import { householdPeople } from "../schema";
import {
	type CashSplitEdit,
	type CashSplitRefusal,
	prepareCashSplitCorrection,
} from "./split";

const isNumber = (value: unknown): value is number => typeof value === "number";

const EXCLUDE =
	"excluded_source = CASE WHEN ? = 1 OR excluded = ? THEN excluded_source ELSE 'user' END, excluded = CASE WHEN ? = 1 THEN excluded ELSE ? END";

/**
 * Gives a merchant's rule category to every transaction a person hasn't chosen (§7), except a split
 * purchase and a purchase a bank change sent back to its earlier category (§6.1, decision 99).
 */
export function applyMerchantRuleSql(keyCondition: string): string {
	return `UPDATE transactions SET category_id = ?, category_source = 'merchant_rule', category_confidence = NULL,
	updated_by = ?, updated_at = datetime('now')
WHERE ${merchantKeySql("transactions")} ${keyCondition} AND COALESCE(category_source, '') != 'user'
	AND is_split = 0 AND NOT (split_removed_from_cents IS NOT NULL AND category_id IS NOT NULL)`;
}

export const APPLY_MERCHANT_RULE_SQL = applyMerchantRuleSql("= ?");

export type SaveEditResult =
	| { saved: true; planUnlinked?: true }
	| {
			saved: false;
			refundLeftCents: number;
			refundPurchase?: {
				id: number;
				date: string;
				amountCents: number;
				categoryName: string | null;
			};
	  }
	| { saved: false; personMissing: true }
	| { saved: false; cashError: "split"; amountCents: number }
	| { saved: false; cashError: "refund"; refundCents: number }
	| { saved: false; split: CashSplitRefusal };

/**
 * Saves the edit panel in one atomic batch.
 */
export async function saveEdit(
	db: D1Database,
	id: number,
	posted: Edit,
	actor: string,
	splitEdit?: CashSplitEdit,
): Promise<SaveEditResult> {
	// Stays raw: uses merchantKeySql, isPlaidTransferSql, paysBillSql, paysPlanSql, includedSql.
	const current = await db
		.prepare(
			`SELECT ${merchantKeySql("transactions")} AS merchantKey, raw_name AS rawName, amount_cents AS amountCents, category_id AS categoryId, category_source AS categorySource, flag_income AS income, income_source AS incomeSource, credit_reviewed AS creditReviewed, credit_reviewed_by AS creditReviewedBy, flag_transfer AS flagTransfer, COALESCE(${isPlaidTransferSql("transactions.plaid_category")}, 0) AS plaidTransfer, excluded, excluded_source AS excludedSource, parent_id AS parentId, ${paysBillSql("transactions")} AS paysBill, ${paysPlanSql("transactions")} AS paysPlan, (SELECT CASE WHEN ${includedSql("rp")} THEN 0 ELSE 1 END FROM transactions rp WHERE rp.id = transactions.refund_of_id) AS purchaseExcluded, refund_of_id AS refundOfId, is_split AS isSplit, note, note_state AS noteState, kind, kind_guessed AS kindGuessed, for_person_id AS forPersonId, for_person_guessed AS forPersonGuessed FROM transactions WHERE id = ?`,
		)
		.bind(id)
		.first<{
			merchantKey: string;
			rawName: string;
			amountCents: number;
			categoryId: number | null;
			categorySource: string | null;
			income: number;
			incomeSource: string | null;
			creditReviewed: number | null;
			creditReviewedBy: string | null;
			flagTransfer: number;
			plaidTransfer: number;
			excluded: number;
			excludedSource: string | null;
			parentId: number | null;
			paysBill: number;
			paysPlan: number;
			purchaseExcluded: number | null;
			refundOfId: number | null;
			isSplit: number;
			note: string | null;
			noteState: NoteState;
			kind: string | null;
			kindGuessed: number;
			forPersonId: number | null;
			forPersonGuessed: number;
		}>();

	if (!current) throw new Error(`No transaction ${id}`);

	const edit = includedTransferCredit(posted, {
		amountCents: current.amountCents,
		flagTransfer: current.flagTransfer,
		plaidTransfer: current.plaidTransfer === 1,
		excluded: current.excluded,
		income: current.income,
		isSplit: current.isSplit,
		parentId: current.parentId,
		refundOfId: current.refundOfId,
		incomeSource: current.incomeSource,
		creditReviewedByUser: current.creditReviewedBy === "user",
	});

	const splitPrepared = splitEdit
		? await prepareCashSplitCorrection(db, id, splitEdit, actor)
		: null;

	if (splitPrepared && "refused" in splitPrepared)
		return { saved: false, split: splitPrepared.refused };

	const noteChanged =
		edit.noteProvided !== false &&
		edit.note !== current.note &&
		(current.noteState !== "guessed" ||
			edit.detailsVisible !== false ||
			edit.noteProvided === true);

	const noteEvent = noteChanged
		? (edit.note ?? "").trim() === ""
			? "person_emptied"
			: "person_wrote"
		: edit.keepDetails
			? "person_kept"
			: null;

	const nextNote: NoteState = noteEvent
		? afterNoteEvent(current.noteState, noteEvent)
		: current.noteState;

	const newLink =
		edit.refundOfId !== undefined && edit.refundOfId !== current.refundOfId
			? edit.refundOfId
			: undefined;

	const linking = isNumber(newLink);

	const incomeChanged =
		edit.incomeWas === undefined
			? (edit.income ? 1 : 0) !== current.income
			: edit.income !== edit.incomeWas;

	const creditReviewChoice = edit.creditReviewed ? 1 : 0;

	const creditReviewChanged =
		edit.creditReviewedProvided === false
			? false
			: edit.creditReviewedWas === undefined
				? edit.creditReviewed !== (current.creditReviewedBy === "user")
				: edit.creditReviewed !== edit.creditReviewedWas;

	const creditReviewByUser =
		creditReviewChanged && !edit.income && creditReviewChoice === 1;

	const storedCredit = {
		amountCents: current.amountCents,
		excluded: current.excluded === 1,
		excludedSource: current.excludedSource,
		refundOfId: current.refundOfId,
		income: current.income === 1,
		incomeSource: current.incomeSource,
		creditReviewed: current.creditReviewed === 1,
		creditReviewedByUser: current.creditReviewedBy === "user",
	};

	const startsCounting =
		!followsPurchase(storedCredit) &&
		followsPurchaseAfterSave(storedCredit, edit);

	const recounting =
		newLink === undefined &&
		current.refundOfId !== null &&
		current.isSplit === 0 &&
		(startsCounting ||
			(current.income === 1 &&
				(incomeChanged || creditReviewByUser) &&
				!edit.income))
			? current.refundOfId
			: null;

	const linkGate: { sql: (n: number) => string; args: unknown[] } = linking
		? {
				sql: (n) =>
					` AND EXISTS (SELECT 1 FROM transactions WHERE id = ?${n} AND refund_of_id = ?${n + 1})`,
				args: [id, newLink],
			}
		: recounting !== null
			? {
					sql: (n) => ` AND ${refundFitsSql(`?${n}`, `?${n + 1}`)}`,
					args: [id, recounting],
				}
			: { sql: () => "", args: [] };

	const cashGate: { sql: (n: number) => string; args: unknown[] } =
		splitPrepared
			? splitPrepared.gate
			: edit.cashAmountCents === undefined
				? { sql: () => "", args: [] }
				: {
						sql: (n) =>
							` AND EXISTS (SELECT 1 FROM transactions cash WHERE cash.id = ?${n} AND cash.parent_id IS NULL AND cash.account_id IN (SELECT id FROM accounts WHERE type='cash') AND (cash.is_split = 0 OR (SELECT COALESCE(SUM(amount_cents), 0) FROM transactions part WHERE part.parent_id = cash.id) = ?${n + 1}) AND COALESCE((SELECT SUM(ABS(refund.amount_cents)) FROM transactions refund WHERE refund.refund_of_id = cash.id AND refund.is_split = 0 AND refund.amount_cents < 0 AND refund.flag_income = 0), 0) <= ?${n + 1})`,
						args: [id, edit.cashAmountCents],
					};

	const splitReview = creditReviewByUser && current.isSplit === 1;

	const partsGate: { sql: (n: number) => string; args: unknown[] } = splitReview
		? {
				sql: (n) =>
					` AND NOT EXISTS (SELECT 1 FROM transactions kid WHERE ${splitPartMisfitSql(`?${n}`, `?${n + 1}`)})`,
				args: [id, newLink === undefined ? null : current.refundOfId],
			}
		: { sql: () => "", args: [] };

	const baseGate = {
		sql: (n: number) =>
			`${partsGate.sql(n)}${cashGate.sql(n + partsGate.args.length)}`,
		args: [...partsGate.args, ...cashGate.args],
	};

	const gate = {
		sql: (n: number) =>
			`${linkGate.sql(n)}${baseGate.sql(n + linkGate.args.length)}`,
		args: [...linkGate.args, ...baseGate.args],
	};

	// Stays raw: atomic gated multi-statement D1 batch with refundFitsSql, splitPartMisfitSql, KEPT_NAME_LOG_SQL, SETTLE_SUGGESTION_SQL.
	const gated = (sqlText: string, args: unknown[], tail = "") =>
		db
			.prepare(`${sqlText}${gate.sql(args.length + 1)}${tail}`)
			.bind(...args, ...gate.args);

	const cashGated = (sqlText: string, args: unknown[]) =>
		db
			.prepare(`${sqlText}${baseGate.sql(args.length + 1)}`)
			.bind(...args, ...baseGate.args);

	const changed =
		edit.categoryId !== null && edit.categoryId !== current.categoryId;

	const excluded = edit.excluded && !linking ? 1 : 0;
	const kept = excludeKept(edit, linking);
	const excludeArgs = [kept ? 1 : 0, excluded, kept ? 1 : 0, excluded];

	const reviewArgs = [
		creditReviewByUser || incomeChanged ? 1 : 0,
		incomeChanged && edit.income ? 1 : 0,
		incomeChanged || creditReviewByUser ? 1 : 0,
		creditReviewByUser ? 1 : 0,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		incomeChanged ? 1 : 0,
		creditReviewChoice,
		creditReviewByUser ? 1 : 0,
		creditReviewChanged ? 1 : 0,
		creditReviewChoice,
		actor,
		id,
	];

	const statements: D1PreparedStatement[] = [];

	if (linking) {
		statements.push(
			cashGated(
				`UPDATE transactions SET refund_of_id = ?1, refund_unlinked_purchase_date = NULL
					WHERE parent_id = ?2 AND refund_of_id IS (SELECT refund_of_id FROM transactions WHERE id = ?2)
						AND ${refundFitsSql("?2", "?1")}`,
				[newLink, id],
			),
			cashGated(
				`UPDATE transactions SET refund_of_id = ?1, refund_unlinked_purchase_date = NULL,
						credit_reviewed = CASE WHEN amount_cents < 0 THEN 1 ELSE credit_reviewed END,
						credit_reviewed_by = CASE WHEN amount_cents < 0 THEN 'user' ELSE credit_reviewed_by END,
						excluded_source = CASE WHEN excluded = 1 THEN 'user' ELSE excluded_source END,
						excluded = 0
					WHERE id = ?2 AND ${refundFitsSql("?2", "?1")}`,
				[newLink, id],
			),
		);
	}

	statements.push(
		changed
			? gated(
					`UPDATE transactions SET category_id = ?, category_source = 'user', category_confidence = NULL, split_removed_from_cents = NULL, split_removed_bills = NULL,
						note = CASE WHEN ? = 1 THEN ? ELSE note END, note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END, ${EXCLUDE}, flag_income = CASE WHEN ? = 1 THEN ? ELSE flag_income END,
						income_source = CASE WHEN ? = 1 OR ? = 1 THEN 'user' ELSE income_source END,
						credit_reviewed = CASE WHEN amount_cents < 0 AND ? = 1 AND ? = 1 THEN 1 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN 0 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND income_source = 'jev' THEN 0 ELSE credit_reviewed END,
						credit_reviewed_by = CASE WHEN ? = 1 AND amount_cents < 0 THEN 'user' WHEN ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN NULL ELSE credit_reviewed_by END,
						updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
					[
						edit.categoryId,
						noteChanged ? 1 : 0,
						edit.note,
						noteChanged ? 1 : 0,
						noteChanged ? 1 : 0,
						current.noteState,
						nextNote,
						...excludeArgs,
						...reviewArgs,
					],
				)
			: gated(
					`UPDATE transactions SET note = CASE WHEN ? = 1 THEN ? ELSE note END, note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END, ${edit.categoryId !== null ? "split_removed_from_cents = NULL, split_removed_bills = NULL," : ""} ${EXCLUDE}, flag_income = CASE WHEN ? = 1 THEN ? ELSE flag_income END,
				income_source = CASE WHEN ? = 1 OR ? = 1 THEN 'user' ELSE income_source END,
					credit_reviewed = CASE WHEN amount_cents < 0 AND ? = 1 AND ? = 1 THEN 1 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN 0 WHEN amount_cents < 0 AND ? = 1 AND ? = 0 AND income_source = 'jev' THEN 0 ELSE credit_reviewed END,
					credit_reviewed_by = CASE WHEN ? = 1 AND amount_cents < 0 THEN 'user' WHEN ? = 1 AND ? = 0 AND credit_reviewed_by = 'user' THEN NULL ELSE credit_reviewed_by END,
					updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
					[
						noteChanged ? 1 : 0,
						edit.note,
						noteChanged ? 1 : 0,
						noteChanged ? 1 : 0,
						current.noteState,
						nextNote,
						...excludeArgs,
						...reviewArgs,
					],
				),
	);

	if (
		edit.nameChanged !== false &&
		edit.displayName &&
		nameSource([edit.displayName], current.merchantKey) === "tally"
	)
		statements.push(
			gated(KEPT_NAME_LOG_SQL, [
				await householdToday(db),
				current.merchantKey,
				edit.displayName,
			]),
		);

	const oneOnly = edit.nameChanged !== false && edit.nameScope === "one";
	const renamesMerchant = edit.nameChanged !== false && !oneOnly;
	statements.push(
		renamesMerchant
			? gated(
					"INSERT INTO merchants (raw_name, display_name) SELECT ?, ? WHERE 1",
					[current.merchantKey, edit.displayName],
					` ON CONFLICT(raw_name) DO UPDATE SET display_name = excluded.display_name, ${SETTLE_SUGGESTION_SQL}`,
				)
			: gated(
					"INSERT INTO merchants (raw_name) SELECT ? WHERE 1",
					[current.merchantKey],
					" ON CONFLICT(raw_name) DO NOTHING",
				),
	);

	if (oneOnly)
		statements.push(
			gated(
				"UPDATE transactions SET own_name = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
				[edit.displayName ?? tidyName(current.rawName), actor, id],
			),
		);

	if (renamesMerchant)
		statements.push(
			gated(
				"UPDATE transactions SET own_name = NULL, updated_by = ?, updated_at = datetime('now') WHERE id = ? AND own_name IS NOT NULL",
				[actor, id],
			),
		);

	if (edit.keepBankName && edit.displayName === null && renamesMerchant)
		statements.push(
			gated(
				"UPDATE merchants SET suggestion_status = 'rejected' WHERE raw_name = ? AND suggestion_status = 'pending'",
				[current.merchantKey],
			),
		);

	if ((edit.income && incomeChanged) || creditReviewByUser)
		statements.push(
			gated(
				`UPDATE transactions SET excluded = 0, excluded_source = NULL, updated_by = ?, updated_at = datetime('now')
				WHERE id = ? AND amount_cents < 0 AND excluded_source = 'plaid'`,
				[actor, id],
			),
		);

	if (creditReviewByUser && current.isSplit === 1)
		statements.push(
			gated(
				`UPDATE transactions SET credit_reviewed = 1, credit_reviewed_by = 'user',
					excluded = CASE WHEN excluded_source = 'plaid' THEN 0 ELSE excluded END,
					excluded_source = CASE WHEN excluded_source = 'plaid' THEN NULL ELSE excluded_source END,
					updated_by = ?, updated_at = datetime('now')
				WHERE parent_id = ? AND amount_cents < 0 AND flag_income = 0`,
				[actor, id],
			),
		);

	if (newLink === null) {
		statements.push(
			gated(
				"UPDATE transactions SET refund_of_id = NULL WHERE parent_id = ?1 AND refund_of_id IS (SELECT refund_of_id FROM transactions WHERE id = ?1)",
				[id],
			),
			gated("UPDATE transactions SET refund_of_id = NULL WHERE id = ?", [id]),
		);
	} else if (linking) {
		statements.push(
			gated(
				`UPDATE transactions SET credit_reviewed = 1, credit_reviewed_by = 'user'
					WHERE id = ? AND amount_cents < 0 AND refund_of_id = ?`,
				[id, newLink],
			),
		);
	}

	const askable = {
		included: isIncluded(
			excludedAfterSave(storedCredit, edit),
			current.paysBill === 1 || current.paysPlan === 1,
		),
		isSplit: current.isSplit === 1,
		income:
			incomeChanged || creditReviewByUser
				? incomeChanged && edit.income
				: current.income === 1,
		followsPurchase:
			(newLink === undefined
				? current.refundOfId !== null && current.purchaseExcluded === 0
				: newLink !== null) && followsPurchaseAfterSave(storedCredit, edit),
	};

	if (
		oneOffGuessesAgain({
			edit,
			current: {
				categoryId: current.categoryId,
				categorySource: current.categorySource,
			},
			postedCategory: edit.categoryId,
			row: askable,
		})
	)
		statements.push(
			gated(
				`UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = NULL,
					category_suggestion_id = NULL, jev_category_id = NULL, jev_none_fit = 0, jev_mixed = NULL, jev_also_category_id = NULL, updated_by = ?, updated_at = datetime('now')
				WHERE id = ? AND (category_source = 'jev' OR (category_id IS NULL AND category_source IS NULL))
					AND ${jevAsksAboutSql("transactions")}`,
				[actor, id],
			),
		);

	const kindChanged =
		edit.kind !== undefined &&
		edit.kind !== current.kind &&
		(current.kindGuessed === 0 ||
			edit.detailsVisible !== false ||
			edit.detailsFieldChanged === true);

	const kindTaken =
		kindChanged ||
		(edit.kind !== undefined &&
			current.kindGuessed === 1 &&
			edit.detailsFieldChanged === true);

	const personChanged =
		edit.forPersonId !== undefined &&
		edit.forPersonId !== current.forPersonId &&
		(current.forPersonGuessed === 0 ||
			edit.detailsVisible !== false ||
			edit.detailsFieldChanged === true);

	const personTaken =
		personChanged ||
		(edit.forPersonId !== undefined &&
			current.forPersonGuessed === 1 &&
			edit.detailsFieldChanged === true);

	if (noteChanged || kindTaken || personTaken || edit.keepDetails) {
		statements.push(
			gated(
				`UPDATE transactions SET
					kind = CASE WHEN ? = 1 THEN ? ELSE kind END,
					kind_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE kind_guessed END,
					kind_cleared = CASE WHEN ? = 1 THEN ? ELSE kind_cleared END,
					for_person_id = CASE WHEN ? = 1 THEN ? ELSE for_person_id END,
					for_person_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE for_person_guessed END,
					for_person_cleared = CASE WHEN ? = 1 THEN ? ELSE for_person_cleared END,
					note = CASE WHEN ? = 1 THEN ? ELSE note END,
					note_state = CASE WHEN ? = 1 AND (? = 1 OR note_state = ?) THEN ? ELSE note_state END,
					note_guessed = CASE WHEN ? = 1 OR ? = 1 THEN 0 ELSE note_guessed END,
					note_tried_at = CASE WHEN ? = 1 AND trim(COALESCE(?, '')) = '' THEN datetime('now') ELSE note_tried_at END,
					note_dismissed = CASE WHEN ? = 1 AND ? = 1 AND trim(COALESCE(?, '')) = '' THEN 1 ELSE note_dismissed END,
					category_confidence = CASE WHEN ? = 1 OR ? = 1 THEN NULL ELSE category_confidence END,
					updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
				[
					kindChanged ? 1 : 0,
					edit.kind ?? null,
					kindTaken ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					kindChanged ? 1 : 0,
					edit.kind === null ? 1 : 0,
					personChanged ? 1 : 0,
					edit.forPersonId ?? null,
					personTaken ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					personChanged ? 1 : 0,
					edit.forPersonId === null ? 1 : 0,
					noteChanged ? 1 : 0,
					edit.note,
					nextNote !== current.noteState ? 1 : 0,
					noteChanged ? 1 : 0,
					current.noteState,
					nextNote,
					noteChanged ? 1 : 0,
					edit.keepDetails ? 1 : 0,
					noteChanged ? 1 : 0,
					edit.note,
					noteChanged ? 1 : 0,
					current.noteState === "guessed" ? 1 : 0,
					edit.note,
					kindChanged ? 1 : 0,
					personChanged ? 1 : 0,
					actor,
					id,
				],
			),
		);
	}

	if (!kept && excluded !== current.excluded)
		statements.push(
			gated(
				`UPDATE transactions SET excluded = ?1, excluded_source = 'user', updated_by = ?2, updated_at = datetime('now')
				WHERE id != ?3 AND (
					parent_id = ?3
					OR id = (SELECT parent_id FROM transactions WHERE id = ?3)
					OR parent_id = (SELECT parent_id FROM transactions WHERE id = ?3)
				)`,
				[excluded, actor, id],
			),
		);

	const ruleChange = merchantRuleChange(
		edit.alwaysWas ?? false,
		edit.alwaysForMerchant,
		edit.merchantRuleWas,
		edit.categoryId,
	);

	if (ruleChange.action === "set" && edit.categoryId !== null) {
		statements.push(
			gated("UPDATE merchants SET default_category_id = ? WHERE raw_name = ?", [
				edit.categoryId,
				current.merchantKey,
			]),
		);

		if (ruleChange.recategorize)
			statements.push(
				gated(`${APPLY_MERCHANT_RULE_SQL} AND id != ?`, [
					edit.categoryId,
					actor,
					current.merchantKey,
					id,
				]),
			);
	} else if (ruleChange.action === "clear" && edit.merchantRuleWas != null) {
		statements.push(
			gated(`${CLEAR_MERCHANT_RULE_SQL} AND default_category_id = ?`, [
				current.merchantKey,
				edit.merchantRuleWas,
			]),
		);
	}

	let cashChangeIndex: number | null = null;

	if (edit.cashDate !== undefined && edit.cashAmountCents !== undefined) {
		cashChangeIndex = statements.length;
		statements.push(
			gated(
				"UPDATE transactions SET date = ?, amount_cents = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?",
				[edit.cashDate, edit.cashAmountCents, actor, id],
			),
			gated(
				"UPDATE transactions SET date = ?, updated_by = ?, updated_at = datetime('now') WHERE parent_id = ?",
				[edit.cashDate, actor, id],
			),
			gated(unlinkUnfitCashPlanPaymentsSql(), [id], " RETURNING id"),
		);
	}

	const correctionBefore = splitPrepared?.before ?? [];
	const correctionAfter = splitPrepared?.after ?? [];

	const results = await db
		.batch([...correctionBefore, ...statements, ...correctionAfter])
		.catch(async (error) => {
			if (
				personChanged &&
				isNumber(edit.forPersonId) &&
				!(await drizzle(db)
					.select({ id: householdPeople.id })
					.from(householdPeople)
					.where(eq(householdPeople.id, edit.forPersonId))
					.get())
			)
				return null;
			throw error;
		});

	if (!results) return { saved: false, personMissing: true };

	if (splitPrepared) {
		const correction = await splitPrepared.finish(results);

		if (!correction.saved) return { saved: false, split: correction };
	}

	const own = results.slice(
		correctionBefore.length,
		correctionBefore.length + statements.length,
	);

	if (splitReview && !own[linking ? 1 : 0]?.meta.changes) {
		const part = await db
			.prepare(
				`SELECT kid.refund_of_id AS id, buy.date AS date, buy.amount_cents AS amountCents, c.name AS categoryName
				FROM transactions kid JOIN transactions buy ON buy.id = kid.refund_of_id
				LEFT JOIN categories c ON c.id = buy.category_id
				WHERE ${splitPartMisfitSql("?1", "?2")} ORDER BY kid.id LIMIT 1`,
			)
			.bind(...partsGate.args)
			.first<{
				id: number;
				date: string;
				amountCents: number;
				categoryName: string | null;
			}>();

		if (part)
			return {
				saved: false,
				refundLeftCents: await refundLeftCents(db, part.id, id),
				refundPurchase: part,
			};
	}

	if (cashChangeIndex !== null && !own[cashChangeIndex]?.meta.changes) {
		// Stays raw: correlated scalar sums of split parts and linked refunds in one read after the gated cash batch.
		const state = await db
			.prepare(
				`SELECT COALESCE((SELECT SUM(amount_cents) FROM transactions part WHERE part.parent_id = cash.id), 0) AS parts,
					COALESCE((SELECT SUM(ABS(refund.amount_cents)) FROM transactions refund WHERE refund.refund_of_id = cash.id AND refund.is_split = 0 AND refund.amount_cents < 0 AND refund.flag_income = 0), 0) AS refunds
				FROM transactions cash WHERE cash.id = ?1`,
			)
			.bind(id)
			.first<{ parts: number; refunds: number }>();

		if (!state) throw new Error(`No transaction ${id}`);

		if (current.isSplit && state.parts !== edit.cashAmountCents)
			return { saved: false, cashError: "split", amountCents: state.parts };

		return { saved: false, cashError: "refund", refundCents: state.refunds };
	}

	const purchase = linking ? newLink : recounting;

	if (isNumber(purchase) && !own[linking ? 1 : 0]?.meta.changes)
		return {
			saved: false,
			refundLeftCents: await refundLeftCents(db, purchase, id),
		};

	if (cashChangeIndex !== null && own[cashChangeIndex + 2]?.results.length)
		return { saved: true, planUnlinked: true };

	return { saved: true };
}

/**
 * Sets a merchant's category rule the way the edit panel's tick does, for a save that has no
 * row of its own to skip: the rule reaches every transaction a person hasn't chosen.
 */
export async function setMerchantRule(
	db: D1Database,
	merchantKey: string,
	categoryId: number,
	actor: string,
): Promise<void> {
	// Stays raw: APPLY_MERCHANT_RULE_SQL uses merchantKeySql in the same batch as the merchant upsert.
	await db.batch([
		db
			.prepare(
				`INSERT INTO merchants (raw_name, default_category_id) VALUES (?, ?)
			ON CONFLICT(raw_name) DO UPDATE SET default_category_id = excluded.default_category_id`,
			)
			.bind(merchantKey, categoryId),
		db.prepare(APPLY_MERCHANT_RULE_SQL).bind(categoryId, actor, merchantKey),
	]);
}

/**
 * Applies merchant rules to uncategorized transactions and bill categories (spec §7).
 */
export async function applyMerchantRules(db: D1Database): Promise<void> {
	await merchantRuleStatement(db).run();
}

/** The statement applyMerchantRules runs, so a batch can run it with others (a Change, decision 163). */
export function merchantRuleStatement(db: D1Database): D1PreparedStatement {
	const rule = `SELECT c.id FROM categories c
		WHERE c.archived = 0 AND c.id = ${merchantColumnSql("transactions", "default_category_id")}`;

	// Stays raw: embedded merchantColumnSql correlated update, also batched by bank-text-rules.ts.
	return db.prepare(
		`UPDATE transactions SET
			category_id = (${rule}),
			category_source = 'merchant_rule', category_confidence = NULL, updated_at = datetime('now')
		WHERE is_split = 0 AND (category_id IS NULL AND category_source IS NULL OR category_source = 'bill')
			AND NOT (split_removed_from_cents IS NOT NULL AND category_id IS NOT NULL) AND EXISTS (${rule})`,
	);
}

/**
 * Sets the category on the rows named by id: a ticked refund that follows its purchase sets the
 * purchase instead, decided atomically inside the write (decision 99, #346).
 */
export async function setSelectionCategoryRows(
	db: D1Database,
	ids: number[],
	categoryId: number,
	actor: string,
): Promise<{ id: number; date: string }[]> {
	// Stays raw: uses FOLLOWS_PURCHASE and json_each over arbitrarily many selected ids.
	const { results } = await db
		.prepare(
			`UPDATE transactions SET category_id=?2, category_source='user', category_confidence=NULL, split_removed_from_cents=NULL, split_removed_bills=NULL, updated_by=?3, updated_at=datetime('now')
		WHERE id IN (SELECT CASE WHEN ${FOLLOWS_PURCHASE} THEN rp.id ELSE t.id END
			FROM transactions t LEFT JOIN transactions rp ON rp.id = t.refund_of_id
			WHERE t.id IN (SELECT value FROM json_each(?1)))
		RETURNING id, date`,
		)
		.bind(JSON.stringify(ids), categoryId, actor)
		.all<{ id: number; date: string }>();

	return results;
}

const EXCLUDE_ROWS = `UPDATE transactions SET excluded=1, excluded_source='user', updated_by=?2, updated_at=datetime('now')
		WHERE excluded=0 AND id IN (SELECT value FROM json_each(?1)) RETURNING id`;

const EXCLUDE_PURCHASE = `UPDATE transactions SET excluded=1, excluded_source='user', updated_by=?2, updated_at=datetime('now')
		WHERE excluded=0 AND (
			id IN (SELECT value FROM json_each(?1))
			OR parent_id IN (SELECT value FROM json_each(?1))
			OR id IN (SELECT parent_id FROM transactions WHERE id IN (SELECT value FROM json_each(?1)) AND parent_id IS NOT NULL)
			OR parent_id IN (SELECT parent_id FROM transactions WHERE id IN (SELECT value FROM json_each(?1)) AND parent_id IS NOT NULL)
		)`;

/**
 * Excludes a selection of transactions (either Select-all mode's matched set + held ticks, or explicit ticks).
 * Returns the excluded transaction ids.
 */
export async function excludeSelectionRows(
	db: D1Database,
	selection: {
		all: boolean;
		set: number[];
		ticks: number[];
		ids: number[];
	},
	actor: string,
): Promise<number[]> {
	// Stays raw: uses json_each for unbounded selection ids and RETURNING id in a batch.
	if (selection.all) {
		const statements = [
			db.prepare(EXCLUDE_ROWS).bind(JSON.stringify(selection.set), actor),
		];

		if (selection.ticks.length > 0)
			statements.push(
				db
					.prepare(EXCLUDE_PURCHASE)
					.bind(JSON.stringify(selection.ticks), actor),
			);
		const [changed] = await db.batch<{ id: number }>(statements);
		const setExcluded = changed?.results.map((row) => row.id) ?? [];

		return [...setExcluded, ...selection.ticks];
	}

	await db
		.prepare(EXCLUDE_PURCHASE)
		.bind(JSON.stringify(selection.ids), actor)
		.run();

	return selection.ids;
}
