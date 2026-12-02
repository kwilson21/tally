/**
 * The bank posts a pending transaction under a new id, and the posted one was already stored before
 * its link to the pending one arrived (spec section 6, decision 67). Sync normally lets the pending row
 * take the posted id; here both rows exist, so what a person attached to the pending row moves onto the
 * posted row and the pending row is deleted, all in the page's own batch.
 *
 * What moves, and what wins:
 * - A person's category, note, own name (decision 101), exclusion and income choice move over a machine's
 *   value on the posted row. Where the posted row already holds a person's choice, it keeps it.
 * - Tally's own answer (Jev's category pick and how sure it was, its transfer, reimbursement and income
 *   answers, decision 79) moves too, when the amount is unchanged and the posted row has no answer or
 *   choice of its own, so the posted row isn't asked again for nothing. A name the pending row alone got
 *   clears the posted row's Jev answer, since that answer was for the old name, so the night run asks again
 *   with the name; it clears only where Jev can be asked about the row (jevAsksAboutSql), so a row a person or
 *   Plaid took out of the budget keeps its answer. A merchant rule's pick doesn't move: rules run on the posted
 *   row as on any new one. Jev's pick, none-fit and mixed-trip reading also move onto a posted row that keeps a category of its
 *   own (a rule's or a person's) but has no Jev answer; never onto a split purchase.
 *   An exclusion Plaid put on the posted row is not an answer of its own (spec section 8.5): Jev's exclusion
 *   of the pending row moves over it and
 *   keeps its source, as it does when the pending row simply takes the posted id, so it still holds
 *   if Plaid later stops calling the posted row a transfer.
 * - A bill payment is re-pointed to the posted row unless that row already pays a bill (one bill per
 *   transaction); a refund of the pending row now refunds the posted one, and the pending row's own
 *   refund link moves unless the posted row has one. A posted row that takes that link drops its own
 *   note that a bank change unlinked a refund (decision 99). The pending row's note moves too, unless
 *   the posted row has a refund link of its own.
 * - A split moves with its parts, which follow the posted date, when the amount is unchanged and the
 *   posted row has no split of its own; when the amount changed it is removed and the posted row says the
 *   amount changed, as for any bank correction (decision 62). It takes the category the purchase had before
 *   its split, unless a person picked the posted row's own category, and Jev's answers on the posted row are
 *   cleared with it, as in a same-row bank correction (they described the old amount). A split with none
 *   leaves the posted row in Needs category with the note. A refund of one of its parts is unlinked with the
 *   purchase's date (decision 99). When the posted row keeps its own split, a pending part's bill payment stays paid on
 *   the posted part with the same amount and category, and otherwise it is unlinked, with no dismissal, so the matcher
 *   may link it again when it still matches (decisions 99 and 105). A planned expense on a pending part moves the same way,
 *   to the posted part with the same amount and category that no bill or plan pays; otherwise it is set aside again.
 *   The parts then hang under the posted row, so a pending part's plan is set aside when the posted row already pays a
 *   bill or a plan, and a pending part's bill is unlinked, with no dismissal, when the posted row pays a plan: no part
 *   that moves under the posted row ever pays in the same payment group as a bill and a plan (decision 82).
 *   A person's own Not this one on a pending part moves to the posted row, and each posted part starts with it.
 * - Tally's AI log of what it did (spec section 5) follows the category it counts: its row moves to the posted row
 *   only when the pending row's category moves with it, so a person's later change is counted only on a category
 *   Tally still holds. Otherwise the row keeps counting with no transaction. An income row always moves.
 * Every statement checks that both rows still exist and that this run still holds the Item's lock, so
 * a replay or a lost lock changes nothing.
 */

// Parameters, shared by every statement: 1 the pending id, 2 the posted id, 3 the bank's amount in
// cents now, 4 and 5 the Item row and its lock, 6 to 8 the posted date, bank text and merchant name.
import {
	movePartDismissalsSql,
	purchaseDismissalsToPartsSql,
} from "../bills/split-dismissals";
import { UNPAID_BILLS_SQL } from "../bills/unpaid";
import {
	jevAsksAboutSql,
	paysBillGroupSql,
	paysBillOrPlanSql,
	paysPlanGroupSql,
} from "../db/counted-month";
import { hasIncomeAnswerSql } from "../db/income";
import { mergedFlagsSql, pendingNoteWinsSql } from "../machines/note-state";
import { ownsLeaseSql } from "../machines/plaid-lease";

/** A person choice or Jev's stored answer means a posted flag already has an answer. */
function hasAnswerSql(personChoice: string, jevAnswer: string) {
	return `(COALESCE((${personChoice}), 0) OR COALESCE((${jevAnswer}), 0))`;
}

const PENDING =
	"(SELECT id FROM transactions WHERE plaid_transaction_id = ?1 AND pending = 1)";

const POSTED = "(SELECT id FROM transactions WHERE plaid_transaction_id = ?2)";

/** The posted row's payment group (decision 82): the row, its split parent and its parts, as the triggers read it. */
const POSTED_GROUP = `(SELECT g.id FROM transactions g WHERE g.id IN (${POSTED}, (SELECT parent_id FROM transactions WHERE id = ${POSTED})) OR g.parent_id = ${POSTED})`;

const READY = `${PENDING} IS NOT NULL AND ${POSTED} IS NOT NULL AND ${ownsLeaseSql("?4", "?5")}`;

/** Whether the pending row's note is strictly later than the posted row's (laterNoteState in the note machine). */
const PENDING_NOTE_WINS = pendingNoteWinsSql(
	"p.note_state",
	"transactions.note_state",
);

/** The note state the merge picks: the later of the two (laterNoteState), a tie keeping the posted row's. */
const PICKED_NOTE_STATE = `(CASE WHEN ${PENDING_NOTE_WINS} THEN p.note_state ELSE transactions.note_state END)`;

/**
 * Every compatibility flag of the merged row, written from the picked state (FLAG_RULES in the note machine). "keep" is
 * the two rows' own answers and stamps, the way the merge has always combined them.
 */
const MERGED_FLAGS = mergedFlagsSql(PICKED_NOTE_STATE, {
	details: "MAX(transactions.details_asked, p.details_asked)",
	worth: "COALESCE(transactions.note_worth_writing, p.note_worth_writing)",
	tried: "COALESCE(transactions.note_tried_at, p.note_tried_at)",
	failed: "COALESCE(transactions.note_failed_at, p.note_failed_at)",
});

/** A person's choice, as the posted row `transactions` takes it from the pending row `p`. */
const FROM_PENDING = `FROM transactions AS p WHERE p.id = ${PENDING} AND transactions.id = ${POSTED} AND ${READY}`;

/**
 * Whether the posted row pays a bill or a planned expense once the pending row's bill payments and planned expense have
 * moved onto it (the bill and plan statements below): it pays one already, a linked payment of the pending row moves to
 * it, or the pending row's own plan moves to it. A dismissed payment moves too but doesn't pay.
 */
const POSTED_PAYS_ONCE_MOVED = `(${paysBillOrPlanSql("transactions")} OR EXISTS (
	SELECT 1 FROM bill_payments moved WHERE moved.status = 'linked' AND moved.transaction_id = ${PENDING})
	OR EXISTS (SELECT 1 FROM planned_expenses moved WHERE moved.transaction_id = ${PENDING}))`;

// A split part (`transactions`) has a choice of its own only when a person made it on that part (its source
// is 'user', as saving the edit panel on the part records it) and it differs from the pending purchase's
// (`pe`). Anything else is what the part was made with, or what a machine said, and follows the posted row.
// Saving the panel on the purchase changes the purchase and not its parts, so a part still holding what it
// inherited is never its own choice.
const OWN_EXCLUSION = `transactions.excluded_source = 'user'
	AND (transactions.excluded IS NOT pe.excluded OR pe.excluded_source IS NOT 'user')`;

const OWN_INCOME =
	"transactions.income_source = 'user' AND pe.income_source IS NOT 'user'";

const OWN_REVIEW = `transactions.credit_reviewed_by = 'user'
	AND (transactions.credit_reviewed IS NOT pe.credit_reviewed OR pe.credit_reviewed_by IS NOT 'user')`;

// What the merge copies from a pending row onto a posted row, read from the posted row before the merge changes it
// (the one statement that sets both). A person's income choice is copied unless the posted row has its own income
// choice or a person's review (a refund linked and reviewed). A credit review is copied when a person made it on the
// pending row, or when the transfer rule included the pending credit (#878, its income chosen with no review),
// unless the posted row has a person's review or its own income choice.
const INCOME_TAKEN = `p.income_source = 'user' AND COALESCE(transactions.income_source, '') != 'user'
	AND COALESCE(transactions.credit_reviewed_by, '') != 'user'`;

const REVIEW_TAKEN = `COALESCE(transactions.credit_reviewed_by, '') != 'user'
	AND (p.credit_reviewed_by = 'user' OR (p.income_source = 'user' AND p.credit_reviewed = 1
		AND p.credit_reviewed_by IS NULL AND COALESCE(transactions.income_source, '') != 'user'))`;

/**
 * Whether the pending row's Kind (or For, the same way) replaces the posted row's. A Kind a person chose or
 * cleared on the posted row always stays. Otherwise a posted row with nothing takes the pending row's, and a
 * posted guess gives way only to a pending person's choice or clear: a pending guess, or an empty Kind with a
 * zero guess flag, never wipes it (#315). A deliberate clear is an answer, so it moves over (#304).
 */
const takesDetailSql = (value: string, guessed: string, cleared: string) =>
	`(transactions.${cleared} = 0 AND (transactions.${value} IS NULL
		OR (transactions.${guessed} = 1 AND (p.${cleared} = 1 OR (p.${value} IS NOT NULL AND p.${guessed} = 0)))))`;

const KIND_TAKEN = takesDetailSql("kind", "kind_guessed", "kind_cleared");

const PERSON_TAKEN = takesDetailSql(
	"for_person_id",
	"for_person_guessed",
	"for_person_cleared",
);

// The three cases in which the pending row's category moves onto the posted row, each written once as a condition on
// the posted row. A category statement below and the log's arm for it both call the same function, so the log row moves
// exactly when the category does (test/pending-merge-log.test.ts runs every pending row against every posted row).
// `p` is the pending row; `posted` names the posted row: "transactions" in a statement, "t" in the log's subquery.

/** A person's pick on the pending row moves onto the posted row, unless the posted row holds a person's pick of its own. */
const personPickMoves = (posted: string) =>
	`p.category_source = 'user' AND p.category_id IS NOT NULL AND COALESCE(${posted}.category_source, '') != 'user'`;

/** Jev's category arm: a pick, or one below the threshold kept with its confidence, onto a posted row with no category. */
const jevCategoryArm = (posted: string) =>
	`p.category_confidence IS NOT NULL AND ${posted}.category_id IS NULL AND ${posted}.category_source IS NULL`;

/** What the Jev answer statement needs of the posted row whichever arm it takes: the same amount, no confidence of its own, not a split. */
const jevAnswerFits = (posted: string) =>
	`p.amount_cents = ?3 AND ${posted}.category_confidence IS NULL AND ${posted}.is_split = 0`;

/** The pending purchase was split and the bank's amount is different now: its parts go, and a split is not carried over. */
const PENDING_SPLIT_AMOUNT_CHANGED = `p.is_split = 1 AND p.amount_cents != ?3`;

/** The posted row says its split was removed because the amount changed, and takes the category the pending purchase had. */
const splitRemovedByAmount = (posted: string) =>
	`${PENDING_SPLIT_AMOUNT_CHANGED} AND ${posted}.is_split = 0 AND ${posted}.split_removed_from_cents IS NULL`;

/** The posted row holds a person's pick, which a split's removal leaves alone. */
const holdsPersonsPick = (posted: string) =>
	`COALESCE(${posted}.category_source, '') = 'user'`;

/** The log arms: each is the condition of the category statement it is named for, with the posted row called `t`. */
const LOG_PERSON_PICK = personPickMoves("t");
const LOG_JEV_PICK = `${jevCategoryArm("t")} AND ${jevAnswerFits("t")}`;
const LOG_SPLIT_CATEGORY = `${splitRemovedByAmount("t")} AND NOT ${holdsPersonsPick("t")}`;

/**
 * The posted row's part a pending part's linked bill payment moves to: its lowest-id part with the same amount and
 * category and no linked payment of its own, as saveSplit keeps one (decision 99). Correlated to the payment's row.
 */
const KEEP_PART = `(SELECT part.id FROM transactions part, transactions pp
	WHERE pp.id = bill_payments.transaction_id AND part.parent_id = ${POSTED}
	AND part.amount_cents = pp.amount_cents AND part.category_id IS pp.category_id
	AND NOT EXISTS (SELECT 1 FROM bill_payments own WHERE own.transaction_id = part.id AND own.status = 'linked')
	AND NOT ${paysPlanGroupSql("part")}
	ORDER BY part.id LIMIT 1)`;

/** A linked bill payment on a pending part that the posted part KEEP_PART picks keeps (the bill statement's first arm). */
const PENDING_PART_KEPT = `transaction_id IN (SELECT id FROM transactions WHERE parent_id = ${PENDING}) AND ${KEEP_PART} IS NOT NULL`;

/**
 * The posted row's part a pending part's planned expense moves to: KEEP_PART's twin for a plan (decision 82). A part is
 * picked only when no bill or plan already pays its payment group, so the never-both triggers hold.
 */
const KEEP_PLAN_PART = `(SELECT part.id FROM transactions part, transactions pp
	WHERE pp.id = planned_expenses.transaction_id AND part.parent_id = ${POSTED}
	AND part.amount_cents = pp.amount_cents AND part.category_id IS pp.category_id
	AND NOT ${paysBillGroupSql("part")} AND NOT ${paysPlanGroupSql("part")}
	ORDER BY part.id LIMIT 1)`;

/** Whether the posted row's payment group already pays a linked bill or a planned expense (POSTED_GROUP). */
const POSTED_GROUP_PAYS = `(EXISTS (SELECT 1 FROM bill_payments other WHERE other.status = 'linked' AND other.transaction_id IN ${POSTED_GROUP})
	OR EXISTS (SELECT 1 FROM planned_expenses other WHERE other.transaction_id IN ${POSTED_GROUP}))`;

/**
 * Jev's category arm of the Jev answer statement (STATEMENTS): a confident pick, or one below the threshold kept with its
 * confidence, onto a posted row with no category and no confidence. The statement's shared guard (`jevAnswerFits`) adds
 * the amount, the unset confidence and that the purchase isn't split.
 */
const JEV_CATEGORY_ARM = jevCategoryArm("transactions");

/**
 * Jev's mixed-trip arm of the same statement (#233, #546): its pick, none-fit or mixed reading onto a posted row with a
 * category of its own and no Jev answer. It moves no category.
 */
const JEV_MIXED_ARM = `(p.jev_category_id IS NOT NULL OR p.jev_none_fit = 1 OR p.jev_mixed IS NOT NULL)
	AND transactions.jev_category_id IS NULL AND transactions.jev_none_fit = 0 AND transactions.jev_mixed IS NULL`;

/**
 * Whether the pending row's Jev failures move onto the posted row (decision 182): the same question Jev failed on (the same
 * bank text, name, amount and account), a posted row with no category, and more failures on the pending row. The failure
 * stamp moves with the count, so a row that has given up is not still counted as waiting.
 */
const CARRIES_JEV_FAILURES = `(p.jev_attempts > transactions.jev_attempts AND p.amount_cents = ?3
	AND p.raw_name IS transactions.raw_name AND p.own_name IS transactions.own_name AND p.account_id = transactions.account_id
	AND transactions.category_id IS NULL AND transactions.category_source IS NULL AND transactions.is_split = 0)`;

const STATEMENTS = [
	// Tally's log of the pending row's category (spec section 5) moves to the posted row only when that category moves with
	// it: a person's pick, Jev's answer at the same amount onto a posted row with no category, or a removed split's category.
	// Otherwise the row stays on the pending id (see the income and delete statements below). It runs before the category
	// statements, which change the columns Jev's arm tests.
	`UPDATE OR IGNORE ai_log SET transaction_id = ${POSTED}
	 WHERE kind = 'category' AND transaction_id = ${PENDING} AND ${READY}
	 AND EXISTS (SELECT 1 FROM transactions AS p, transactions AS t
		WHERE p.id = ${PENDING} AND t.id = ${POSTED}
		AND (${LOG_PERSON_PICK} OR ${LOG_JEV_PICK} OR ${LOG_SPLIT_CATEGORY}))`,
	// Jev's unsure transfer score goes before the exclusions below: a copied exclusion would otherwise look like
	// the posted row's own answer, and the score would be lost (#309).
	`UPDATE transactions SET transfer_confidence = p.transfer_confidence
	 ${FROM_PENDING} AND p.transfer_confidence IS NOT NULL AND p.amount_cents = ?3
	 AND NOT ${hasAnswerSql(
			"transactions.excluded_source = 'user'",
			"transactions.excluded_source = 'jev' OR transactions.transfer_confidence IS NOT NULL",
		)}`,
	// Exclusion, with the flags it came with. Runs before the category pick below so picked_credit_review sees the merged exclusion.
	`UPDATE transactions SET excluded = p.excluded, excluded_source = 'user',
		flag_transfer = p.flag_transfer, flag_reimbursement = p.flag_reimbursement
	 ${FROM_PENDING} AND p.excluded_source = 'user' AND COALESCE(transactions.excluded_source, '') != 'user'`,
	// A person's income choice and credit review on the pending row, copied onto the posted row in one statement. Each
	// column is decided from the posted row's values before the statement (SQLite's SET reads the old row), so a copy of
	// one never changes whether the other is taken, and a person's own choice or review on the posted row stands. Runs
	// before the category pick below so picked_credit_review (migration 0076) sees the merged income and review columns
	// instead of firing first and blocking INCOME_TAKEN.
	`UPDATE transactions SET
		flag_income = CASE WHEN ${INCOME_TAKEN} THEN p.flag_income ELSE transactions.flag_income END,
		income_source = CASE WHEN ${INCOME_TAKEN} THEN 'user' ELSE transactions.income_source END,
		credit_reviewed = CASE WHEN ${REVIEW_TAKEN} THEN p.credit_reviewed ELSE transactions.credit_reviewed END,
		credit_reviewed_by = CASE WHEN ${REVIEW_TAKEN} THEN p.credit_reviewed_by ELSE transactions.credit_reviewed_by END
	 ${FROM_PENDING} AND (${INCOME_TAKEN} OR ${REVIEW_TAKEN})`,
	// Category: a person's pick on the pending row wins over anything but a person's pick on the posted one.
	`UPDATE transactions SET category_id = p.category_id, category_source = 'user', category_confidence = NULL
	 ${FROM_PENDING} AND ${personPickMoves("transactions")}`,
	// The note: the rank rule picks the state (the later one, a tie keeping the posted row's), and the text moves with it. Every
	// compatibility flag is then written from that picked state, so one rule decides the row and no flag is reread from another.
	// Each SET reads the row's values from before this statement.
	`UPDATE transactions SET
		note = CASE WHEN ${PENDING_NOTE_WINS} THEN p.note ELSE transactions.note END,
		note_state = ${PICKED_NOTE_STATE},
		note_guessed = ${MERGED_FLAGS.guessed},
		note_dismissed = ${MERGED_FLAGS.dismissed},
		details_asked = ${MERGED_FLAGS.details},
		note_worth_writing = ${MERGED_FLAGS.worth},
		note_tried_at = ${MERGED_FLAGS.tried},
		note_failed_at = ${MERGED_FLAGS.failed}
	 ${FROM_PENDING}`,
	// Kept details beat guesses; a posted person's answer, or a clear, always wins.
	`UPDATE transactions SET
		kind = CASE WHEN ${KIND_TAKEN} THEN p.kind ELSE transactions.kind END,
		kind_guessed = CASE WHEN ${KIND_TAKEN} THEN p.kind_guessed ELSE transactions.kind_guessed END,
		kind_cleared = CASE WHEN ${KIND_TAKEN} THEN p.kind_cleared ELSE transactions.kind_cleared END,
		for_person_id = CASE WHEN ${PERSON_TAKEN} THEN p.for_person_id ELSE transactions.for_person_id END,
		for_person_guessed = CASE WHEN ${PERSON_TAKEN} THEN p.for_person_guessed ELSE transactions.for_person_guessed END,
		for_person_cleared = CASE WHEN ${PERSON_TAKEN} THEN p.for_person_cleared ELSE transactions.for_person_cleared END
	 ${FROM_PENDING} AND (p.kind IS NOT NULL OR p.for_person_id IS NOT NULL OR p.details_asked = 1 OR p.kind_cleared = 1 OR p.for_person_cleared = 1 OR p.note_state != 'unasked')`,
	// A name a person gave the pending row alone clears Tally's answer on the posted row, which was made for the old
	// name, so the night run asks again with it. Only Jev's pick and an empty category (an unsure answer included):
	// a person's pick and a merchant rule's stay. Only where Jev can be asked about the posted row and the pending
	// one as they now stand, after the person's exclusion, income and review moves above: a row taken out of the
	// budget keeps its answer. The posted row is judged as the bill payments below will leave it (POSTED_PAYS_ONCE_MOVED),
	// since a linked payment can take an excluded row into the budget (#408); the pending row is judged as it stands, before
	// they move off it. It runs before the name moves, since moving the name is the condition it reads.
	`UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = NULL,
		category_suggestion_id = NULL, jev_category_id = NULL, jev_none_fit = 0, jev_mixed = NULL, jev_also_category_id = NULL
	 ${FROM_PENDING} AND p.own_name IS NOT NULL AND transactions.own_name IS NULL
	 AND (transactions.category_source = 'jev' OR (transactions.category_id IS NULL
		AND transactions.category_source IS NULL))
	 AND ${jevAsksAboutSql("transactions", POSTED_PAYS_ONCE_MOVED)} AND ${jevAsksAboutSql("p")}`,
	// This one only (decision 101): a name a person gave the pending row alone is kept, unless the posted row has its own.
	`UPDATE transactions SET own_name = p.own_name
	 ${FROM_PENDING} AND p.own_name IS NOT NULL AND transactions.own_name IS NULL`,
	// Tally's own answer, after the person's choices above, so it only fills what's still unanswered. Each
	// answer was made for the pending amount, so it moves only while the amount is unchanged; a changed
	// amount is a new question, as for any bank correction. A split purchase takes none of Jev's answers.
	// One statement holds both of Jev's category arms (JEV_CATEGORY_ARM, JEV_MIXED_ARM): the first moves Jev's category
	// (a confident pick, or one below the threshold kept with its confidence, decision 27), the second moves Jev's pick,
	// none-fit and mixed-trip reading (#233) onto a posted row with a category of its own and no Jev answer. A row both
	// arms match takes the first arm's category, as it did when the second statement ran after the first, which set the
	// confidence the second requires to be unset. The second moves no category, so it needs no ai_log arm; the four Jev
	// columns come from the pending row on either arm.
	`UPDATE transactions SET
		category_id = CASE WHEN ${JEV_CATEGORY_ARM} THEN p.category_id ELSE transactions.category_id END,
		category_source = CASE WHEN ${JEV_CATEGORY_ARM} THEN p.category_source ELSE transactions.category_source END,
		category_confidence = CASE WHEN ${JEV_CATEGORY_ARM} THEN p.category_confidence ELSE transactions.category_confidence END,
		jev_category_id = p.jev_category_id, jev_none_fit = p.jev_none_fit, jev_mixed = p.jev_mixed,
		jev_also_category_id = p.jev_also_category_id
	 ${FROM_PENDING} AND ${jevAnswerFits("transactions")}
	 AND (${JEV_CATEGORY_ARM} OR ${JEV_MIXED_ARM})`,
	// A transfer or reimbursement flag that excluded it, which a person can undo on the posted row as before.
	// It moves onto a row nothing excludes, and onto one Plaid excluded (a transfer category on the posted
	// row), where it takes over the source: Jev's exclusion stands if Plaid drops the category later.
	`UPDATE transactions SET excluded = p.excluded, excluded_source = 'jev',
		flag_transfer = p.flag_transfer, flag_reimbursement = p.flag_reimbursement
	 ${FROM_PENDING} AND p.excluded_source = 'jev' AND p.amount_cents = ?3
	 AND (transactions.excluded_source = 'plaid'
		OR (transactions.excluded = 0 AND transactions.excluded_source IS NULL))`,
	// Its income answer, and the credit review a confident answer gives a credit.
	`UPDATE transactions SET flag_income = p.flag_income, income_source = 'jev'
	 ${FROM_PENDING} AND p.income_source = 'jev' AND p.amount_cents = ?3
	 AND transactions.income_source IS NULL AND transactions.flag_income = 0
	 AND transactions.credit_reviewed_by IS NULL`,
	// Uncertain flag answers move only when the posted row has no confidence of its own, like category_confidence.
	`UPDATE transactions SET income_confidence = p.income_confidence
	 ${FROM_PENDING} AND p.income_confidence IS NOT NULL AND p.amount_cents = ?3
		AND NOT (${hasIncomeAnswerSql("transactions")} OR transactions.income_confidence IS NOT NULL OR (COALESCE(?9 = 'INCOME', 0) AND ?3 < 0))`,
	`UPDATE transactions SET credit_reviewed = 1
	 ${FROM_PENDING} AND p.amount_cents < 0 AND p.amount_cents = ?3 AND p.credit_reviewed = 1
	 AND p.credit_reviewed_by IS NULL AND p.category_confidence IS NOT NULL
	 AND COALESCE(transactions.credit_reviewed, 0) = 0 AND transactions.credit_reviewed_by IS NULL`,
	// This statement also carries Jev's failure count (decision 182), so a pending row that had given up does not start its
	// five calls again as a posted row. The count moves only while the question is the same one Jev failed on (the same bank
	// text, name, amount and account) and the posted row has no category, since a filed row is never counted. It shares this
	// statement so a merge costs the same number of statements as before (test/plaid-sync-page-limit.test.ts).
	`UPDATE transactions SET
		updated_by = CASE WHEN p.updated_by IS NOT NULL AND transactions.updated_by IS NULL THEN p.updated_by ELSE transactions.updated_by END,
		jev_attempts = CASE WHEN ${CARRIES_JEV_FAILURES} THEN p.jev_attempts ELSE transactions.jev_attempts END,
		jev_failed_at = CASE WHEN ${CARRIES_JEV_FAILURES} THEN COALESCE(transactions.jev_failed_at, p.jev_failed_at) ELSE transactions.jev_failed_at END
	 ${FROM_PENDING}`,
	// A No on a Maybe income or transfer (decision 101) is the person's choice, so it moves with their other choices
	// whatever the amount, as the same-row sync keeps it when the amount changes: the posted row isn't asked again.
	`UPDATE transactions SET income_maybe_declined = MAX(transactions.income_maybe_declined, p.income_maybe_declined),
		transfer_maybe_declined = MAX(transactions.transfer_maybe_declined, p.transfer_maybe_declined)
	 ${FROM_PENDING} AND (p.income_maybe_declined = 1 OR p.transfer_maybe_declined = 1)`,
	// A bill payment (and a dismissal) moves, unless the posted row's payment group already pays a bill or a planned
	// expense (a payment group pays at most one bill or plan; migration 0053's triggers would refuse a bill+plan clash,
	// and checking POSTED_GROUP avoids attaching a bill to a split parent whose part already pays a bill).
	`UPDATE bill_payments SET transaction_id = ${POSTED}
	 WHERE transaction_id = ${PENDING} AND ${READY}
	 AND (status = 'dismissed' OR (NOT EXISTS (
	 SELECT 1 FROM bill_payments other WHERE other.transaction_id IN ${POSTED_GROUP} AND other.status = 'linked')
	 AND NOT EXISTS (SELECT 1 FROM planned_expenses other WHERE other.transaction_id IN ${POSTED_GROUP})))`,
	// A planned expense's payment moves the same way (spec section 5, every link moves to the posted row), unless the posted
	// row already pays a bill or another plan. One on a pending part moves to the part KEEP_PLAN_PART picks. With no such part,
	// a plan on a part whose posted row already pays is set aside here, since the reparent below would put the part in that
	// payment group; otherwise it stays on its part, and the delete below sets it aside only if the part goes. OR IGNORE keeps
	// a UNIQUE clash from failing the whole page: a plan that finds its part taken stays on its own part, as a bill's payment
	// does (KEEP_PART).
	`UPDATE OR IGNORE planned_expenses SET transaction_id = COALESCE(CASE WHEN transaction_id = ${PENDING} THEN ${POSTED} END, ${KEEP_PLAN_PART})
	WHERE ${READY} AND (
		(transaction_id = ${PENDING} AND NOT ${POSTED_GROUP_PAYS})
		OR (transaction_id IN (SELECT id FROM transactions WHERE parent_id = ${PENDING}) AND ${KEEP_PLAN_PART} IS NOT NULL)
		OR (transaction_id IN (SELECT id FROM transactions WHERE parent_id = ${PENDING}) AND ${KEEP_PLAN_PART} IS NULL AND ${POSTED_GROUP_PAYS}))`,
	// Refunds, both ways.
	`UPDATE transactions SET refund_of_id = ${POSTED}
	 WHERE refund_of_id = ${PENDING} AND id != ${POSTED} AND ${READY}`,
	`UPDATE transactions SET refund_of_id = p.refund_of_id, refund_unlinked_purchase_date = NULL
	 ${FROM_PENDING} AND p.refund_of_id IS NOT NULL AND p.refund_of_id != transactions.id
	 AND transactions.refund_of_id IS NULL`,
	`UPDATE transactions SET refund_unlinked_purchase_date = p.refund_unlinked_purchase_date
	 ${FROM_PENDING} AND p.refund_unlinked_purchase_date IS NOT NULL AND transactions.refund_of_id IS NULL
	 AND transactions.refund_unlinked_purchase_date IS NULL`,
	// A split: its parts move when the amount is unchanged and the posted row has none of its own. A split
	// is one bank transaction, so a part follows the posted row's exclusion and review (the columns saving
	// a split copies from its purchase): else a purchase a person excluded while pending but included once
	// posted would have neither it nor its parts counted. A part keeps a choice of its own (above), per group:
	// exclusion with its source, income source, credit review with who made it. The pending row is still
	// unchanged here.
	// The posted row is a narrow CTE, not a second copy of transactions: D1 refuses an UPDATE ... FROM whose tables
	// add up to more than 100 columns, and transactions has 50.
	`WITH ne(id, is_split, excluded, excluded_source, income_source, credit_reviewed, credit_reviewed_by) AS (
		SELECT id, is_split, excluded, excluded_source, income_source, credit_reviewed, credit_reviewed_by
		FROM transactions WHERE id = ${POSTED})
	 UPDATE transactions SET parent_id = ne.id, date = ?6, raw_name = ?7, merchant_name = ?8,
		excluded = CASE WHEN ${OWN_EXCLUSION} THEN transactions.excluded ELSE ne.excluded END,
		excluded_source = CASE WHEN ${OWN_EXCLUSION} THEN transactions.excluded_source ELSE ne.excluded_source END,
		income_source = CASE WHEN ${OWN_INCOME} THEN transactions.income_source ELSE ne.income_source END,
		credit_reviewed = CASE WHEN ${OWN_REVIEW} THEN transactions.credit_reviewed ELSE ne.credit_reviewed END,
		credit_reviewed_by = CASE WHEN ${OWN_REVIEW} THEN transactions.credit_reviewed_by ELSE ne.credit_reviewed_by END
	 -- Only the columns read come from the pending row, and the posted row is the narrow CTE above: whole copies
	 -- of transactions in one UPDATE ... FROM go past D1's 100-column limit ("too many columns in result set").
	 FROM (SELECT id, is_split, amount_cents, excluded, excluded_source, income_source, credit_reviewed, credit_reviewed_by
	       FROM transactions WHERE plaid_transaction_id = ?1 AND pending = 1) AS pe, ne
	 WHERE ne.id = ${POSTED} AND transactions.parent_id = pe.id AND ${READY}
	 AND pe.is_split = 1 AND pe.amount_cents = ?3 AND ne.is_split = 0
	 AND NOT EXISTS (SELECT 1 FROM transactions part WHERE part.parent_id = ne.id)`,
	`UPDATE transactions SET is_split = 1, split_removed_from_cents = NULL, split_removed_bills = NULL, jev_mixed = NULL, jev_also_category_id = NULL
	 WHERE id = ${POSTED} AND is_split = 0 AND ${READY}
	 AND EXISTS (SELECT 1 FROM transactions part WHERE part.parent_id = ${POSTED})`,
	// When the amount changed instead, the posted row says its split was removed (the parts go with the pending row),
	// and takes the category the pending purchase had before its split, as sync does (decision 99), nulls included,
	// so a split with no category leaves it in Needs category with the note. A person's pick on the posted row stays.
	// Jev's answers described the old amount, so they are cleared as in a same-row bank correction, unless a person
	// picked the posted row's category.
	`UPDATE transactions SET split_removed_from_cents = p.amount_cents,
		split_removed_bills = ${UNPAID_BILLS_SQL(PENDING)},
		category_id = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.category_id ELSE p.category_id END,
		category_source = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.category_source ELSE p.category_source END,
		category_confidence = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.category_confidence ELSE NULL END,
		category_suggestion_id = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.category_suggestion_id ELSE NULL END,
		jev_category_id = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.jev_category_id ELSE NULL END,
		jev_none_fit = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.jev_none_fit ELSE 0 END,
		jev_mixed = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.jev_mixed ELSE NULL END,
		jev_also_category_id = CASE WHEN ${holdsPersonsPick("transactions")} THEN transactions.jev_also_category_id ELSE NULL END
	 ${FROM_PENDING} AND ${splitRemovedByAmount("transactions")}`,
	// A refund of one of those parts is unlinked, and its row says which purchase changed, with the pending
	// purchase's date, until a person links it again (decision 99), as sync does. Its parts are deleted below.
	`UPDATE transactions SET refund_of_id = NULL, refund_unlinked_purchase_date = (SELECT p.date FROM transactions p WHERE p.id = ${PENDING})
	 WHERE refund_of_id IN (SELECT part.id FROM transactions part WHERE part.parent_id = ${PENDING})
	 AND EXISTS (SELECT 1 FROM transactions p WHERE p.id = ${PENDING} AND ${PENDING_SPLIT_AMOUNT_CHANGED})
	 AND ${READY}`,
	// When the posted row keeps its own split, a pending part's linked bill payment stays paid on the posted part with the
	// same amount and category that has no payment of its own, as saveSplit keeps one (decision 99). When no such part is
	// left for it (two pending payments for one posted part), OR IGNORE leaves it on the pending part, which unlinks it below.
	// A linked payment on a part the reparent moved under the posted row goes back to the pending row when the posted row pays
	// a planned expense, so no part shares that plan's group. Re-pointing it is safe because the reparent has moved every part
	// out of the pending row, and a plan on the pending row can't coexist with a bill on one of its parts (migration 0053), so
	// the never-both trigger accepts it; the delete below then unlinks it, with no dismissal.
	`UPDATE OR IGNORE bill_payments SET transaction_id = CASE WHEN ${PENDING_PART_KEPT} THEN ${KEEP_PART} ELSE ${PENDING} END
	 WHERE status = 'linked' AND ${READY} AND (${PENDING_PART_KEPT}
		OR (transaction_id IN (SELECT id FROM transactions WHERE parent_id = ${POSTED})
		 AND EXISTS (SELECT 1 FROM planned_expenses WHERE transaction_id = ${POSTED})))`,
	// A person's own Not this one on a pending part moves to the posted row, and each posted part starts with the posted
	// row's (decision 105). Both run while the pending parts still hang under the pending row, before the delete below.
	movePartDismissalsSql(PENDING, POSTED, READY),
	purchaseDismissalsToPartsSql(POSTED, READY),
	// A pending part's bill payment that the posted part didn't keep goes with the pending row's delete below, with no
	// dismissal, so the matcher may link it again when it still matches (decisions 99 and 105). The parts that moved to
	// the posted row are not the pending row's parts any more, so their payments stay with them.
	// Tally's log of the pending row's income moves to the posted row (spec section 5). It always moves, since the tally
	// never reads the transaction of an income row, so it can't miscount. A category row moved above, with its category.
	`UPDATE OR IGNORE ai_log SET transaction_id = ${POSTED} WHERE kind = 'income' AND transaction_id = ${PENDING} AND ${READY}`,
	// A log row of the pending row whose kind the posted row already has is dropped with it: the posted row's own row already
	// counts that purchase, so one purchase is never counted twice (spec section 8.6, one category row and one income row per
	// transaction). A category row that neither moved nor collided stays on the pending id. The trigger ai_log_forget_deleted
	// (migration 0041) clears its transaction_id when the final DELETE below removes the pending row, so it still counts, with
	// no transaction. No statement here sets that id to NULL itself (sync.ts does, for a Jev category a bank correction clears).
	`DELETE FROM ai_log WHERE transaction_id = ${PENDING} AND ${READY}
	 AND EXISTS (SELECT 1 FROM ai_log own WHERE own.transaction_id = ${POSTED} AND own.kind = ai_log.kind)`,
	// Last, the pending row goes, with whatever didn't move (its parts, a bill link, a refund link).
	`DELETE FROM transactions WHERE id = ${PENDING} AND ${READY}`,
];

/** The statements that move a pending row's attachments onto the posted row already stored, then delete it. */
export function mergePendingIntoPosted(
	db: D1Database,
	itemRowId: number,
	lockId: string,
	pendingId: string,
	posted: {
		id: string;
		cents: number;
		date: string;
		name: string;
		merchantName: string | null;
		plaidCategory: string | null;
	},
): D1PreparedStatement[] {
	const values = [
		pendingId,
		posted.id,
		posted.cents,
		itemRowId,
		lockId,
		posted.date,
		posted.name,
		posted.merchantName,
		posted.plaidCategory,
	];

	// D1 wants exactly as many values as the statement's highest numbered parameter.
	return STATEMENTS.map((sql) =>
		db.prepare(sql).bind(...values.slice(0, highestParameter(sql))),
	);
}

const highestParameter = (sql: string) =>
	Math.max(...[...sql.matchAll(/\?(\d)/g)].map((found) => Number(found[1])));
