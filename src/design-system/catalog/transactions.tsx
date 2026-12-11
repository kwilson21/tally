import type { LikelyRow } from "../../db/likely-transactions";
import type { NeverSuggestRule } from "../../db/never-suggest";
import type { SuggestionItem } from "../../db/suggestions-queue";
import { formatCents } from "../../money";
import {
	AppliesNote,
	PriceChangeLine,
} from "../../views/bills/bill-amount-history";
import {
	BillFindingBand,
	BillFindingRow,
} from "../../views/bills/bill-finding";
import {
	BillHead,
	LedgerDisclosure,
	LedgerMonth,
	LedgerPayments,
	LedgerPriceRow,
	PaidCheck,
} from "../../views/bills/bill-ledger";
import { PriceChanged } from "../../views/bills/bill-occurrence-row";
import { BillPaymentPicker } from "../../views/bills/bill-payment-picker";
import {
	BillMonthlyTotal,
	BillRow,
	BillStatusHeading,
	includesLine,
} from "../../views/bills/bill-row";
import { DueRow } from "../../views/bills/due-row";
import {
	PlanBand,
	PlannedHeading,
	PlannedRow,
	PlanPaymentPicker,
	PlanSheet,
} from "../../views/bills/planned-expense";
import { NotBudgetedRow } from "../../views/home/not-budgeted-row";
import { SavingsGoalRow } from "../../views/home/savings-goal-row";
import { SavingsGoalSheet } from "../../views/home/savings-goal-sheet";
import { Band } from "../../views/layout/band";
import { RowArrow } from "../../views/layout/icons";
import { WhyLink } from "../../views/layout/why-link";
import { CategoryIcon } from "../../views/settings/category";
import { CategoryGrid } from "../../views/settings/category-grid";
import { NeverSuggestList } from "../../views/settings/merchant-rules";
import {
	NewCategoryCard,
	OrganizeNewCategoryCard,
} from "../../views/suggestions/suggestion-card";
import {
	AskFirst,
	SuggestionCard,
} from "../../views/suggestions/suggestion-review";
import { LikelyPanel } from "../../views/transactions/likely-transactions";
import { LookupLine } from "../../views/transactions/lookup-line";
import {
	MaybeCategory,
	MaybeIncome,
	SuggestedCategoryChip,
} from "../../views/transactions/maybe-category";
import { MerchantRuleTick } from "../../views/transactions/merchant-rule-tick";
import { PendingNote } from "../../views/transactions/pending-note";
import { GroupRuleOffer, RuleOffer } from "../../views/transactions/rule-offer";
import { SelectableTransactionRow } from "../../views/transactions/selectable-transaction-row";
import { SelectionActionBar } from "../../views/transactions/selection-action-bar";
import { TransactionRow } from "../../views/transactions/transaction-row";
import { TransactionsButton } from "../../views/transactions/transactions-button";
import { Button } from "../../views/ui/button";
import { Chip } from "../../views/ui/chip";
import { EmptyState } from "../../views/ui/empty-state";
import { FoldedRow } from "../../views/ui/folded-row";
import { LedgerField } from "../../views/ui/ledger-field";
import { MoneyInput } from "../../views/ui/money-input";
import { ProgressRow } from "../../views/ui/progress-row";
import { SavedTick } from "../../views/ui/saved-tick";
import {
	SheetCancel,
	SheetFooter,
	SheetPrimary,
} from "../../views/ui/sheet-footer";
import { Switch } from "../../views/ui/switch";
import {
	ADJUST_ROWS,
	BAND,
	CATEGORY_SUGGESTION,
	HOME_TOP,
	PROGRESS_ROWS,
	TRANSACTION_ROWS,
} from "../mock";
import {
	SheetFrame,
	Specimen,
	State,
	UseSpec,
	type UseSpecText,
} from "../specimen";
import { CATEGORY_COLORS } from "../tokens";

import { Group } from "./foundation";
import { BudgetHeading } from "./home";

const SUGGESTION_CARD_ROWS = CATEGORY_SUGGESTION.rows.map((row) => ({
	id: row.id,
	name: row.displayName,
	amountCents: row.amountCents,
	date: row.date,
}));

const SUGGESTION_CARD_TODAY = "2026-10-16";

/** The "N more look like this" card (decision 157): two purchases with one bank text, both ticked. */
const MORE_LIKE_THIS_ROWS = [
	{ id: 71, name: "Audible", amountCents: 1499, date: "2026-10-05" },
	{ id: 72, name: "Audible", amountCents: 1499, date: "2026-10-09" },
];

const ADJUST_SPEC: UseSpecText = {
	purpose:
		"Nudge a budget up or down by $10 right where you see it, without opening its sheet.",
	affordance:
		"“Adjust” is terracotta text beside the Budget heading. In Adjust mode every budgeted row has a round − before it and a round + after it, the same buttons as the money input's ±$1, visible without hovering. On a phone, − takes the category icon's place so the name and amount fit. The row itself is still a link to its sheet, for an exact amount.",
	states:
		"Rest: muted glyph on paper, with a hairline ring. Hover: the glyph turns ink. Focus: the focus-visible ring. Disabled: − at $0 and + at $1,000,000, faded to 40%, and named so a screen reader hears why. Loading: taps queue in order and the row keeps its amount until the new one arrives; “Saving…” comes with #69. Done: the new amount is in the row. Error: if the category was archived on another screen, the list comes back without it.",
	feedback:
		"The row's “of $710” changes in place, and so do Safe to spend and the status sentence, because they count the budget too. Focus stays on the button you tapped, so you can keep tapping. A toast says “Groceries is $710 a month”, with Undo once #70 lands. The announcer reads “Groceries is $710 a month from September on.”",
	input:
		"Touch: 44px round buttons, no gestures. Keyboard: Tab goes −, the row, + for each row in turn; Enter or Space presses. Screen reader: “Lower Groceries to $690, button” and “Raise Groceries to $710, button”; at $0, “Kids is at $0, button, dimmed”. The switch reads “Adjust budgets” and “Done adjusting budgets”.",
	motion:
		"None added. In Adjust mode the bars don't replay their fill on each tap: they redraw at the new width at once, so the list stays still. Day to day they fill on load as before, and reduced motion shows the end state.",
	edges:
		"$0: − is off. $1,000,000: + is off. Cents ($712.40): − goes to $710 and + to $720. Over budget: the row stays brick until a tap takes the budget past the spending. A long name, or a narrow phone: the amount moves under the name, and if it still doesn't fit (“$10,000 of $1,000,000” at 320px) it breaks at “of”, never inside a number. No budgeted categories: no Adjust link. Not budgeted categories keep “Add a budget” and get no buttons; an archived category with spending this month gets none either. Slow network: taps queue and apply in order. Two phones tapping at once: both taps count, because each is read and saved in one step. No JavaScript: Adjust is a link to Home in Adjust mode, and each button is a form that saves and comes back to it.",
	words:
		"Adjust · Done · Lower {name} to {amount} · Raise {name} to {amount} · {name} is at $0 · {name} is at the largest budget · Toast: {name} is {amount} a month · Announced: {name} is {amount} a month from {month} on. · At a limit, toast and announced: {name} is already $0 · {name} is already the largest budget.",
};

// The stale-bank line's use spec (decision 72, P37 A): every line answered before the owner signs it off.

const BILL_AMOUNT_SPEC: UseSpecText = {
	purpose:
		"Show a bill's amount history in the words a person needs: what its price is now, when it last changed, and what an edit applies to.",
	affordance:
		"The bill's page keeps its amount line, then one muted line under it, “Price went up to $17.99 in October”. Each month's label reads “October · $17.99”, so the amount is beside the month it was judged at. The edit sheet puts a centered muted line under the amount field: “Applies from October on. Earlier months keep $15.49.” It is left out for a bill with no earlier price.",
	states:
		"Shown: a bill with at least two amounts that differ gets the change line, for its newest change (up or down); a bill whose amount never changed gets no line. The month labels always carry their amount. The edit sheet's line shows only when the bill has an amount from an earlier month. Hidden: the change line when no amount differs, and the sheet's line for a bill whose first amount is this month. Nothing here is a control, so there are no hover or pressed states.",
	feedback:
		"A saved amount change says “Bill saved” as before; the change line and the month labels update in the same response. The change line is plain text, so the screen reader reads it with the rest of the bill's page, with no announcer of its own.",
	input:
		"No controls. Screen reader: the change line reads as one sentence, and each row reads its label with its amount, “October · $17.99, paid”. The edit sheet's line sits under the amount field and is read after it.",
	motion: "None. Reduced motion changes nothing.",
	edges:
		"A price that changes twice in one month shows the month's last amount. An amount that is changed to the same figure is not a change and gets no line. A month before the first amount uses the first amount. Cents show in every amount, so $15.00 reads $15.00. A long bill name wraps above the change line instead of pushing it off.",
	words:
		"Price went up to {$17.99} in {October} · Price went down to {$14.99} in {October} · October · {$17.99} · Applies from {October} on. Earlier months keep {$15.49}.",
};

// The price-changed offer's use spec (decision 72, P36 B): every line answered before the owner signs it off.
const BILL_PRICE_SPEC: UseSpecText = {
	purpose:
		"Tell a person a payment from a bill's merchant came at another price, and let them update the bill to it or say it isn't that bill's.",
	affordance:
		"On Bills the row says “Price changed?” in ink with what was paid under it in muted words, so it reads without color, and the whole row is still the link to the bill's page. On the page the month asks in a sentence, with one primary button, “Update the bill to $17.99”, and “Not this bill” as terracotta text under it. Nothing changes until one is pressed.",
	states:
		"Shown: an active bill whose current month has no payment, and a payment from the same merchant within 5 days of its due date, money out, outside ±10% of the bill's amount, not linked to another bill and not already turned away for that month. Not shown: a payment inside ±10% (the matcher links it), a paid month, an inactive bill, a month already answered. Buttons: rest, hover, the focus-visible ring and pressed; the primary shows “Updating…” with the spinner and is disabled while it saves. Error: “That price change isn't on offer any more.” in role=alert, when the offer went away, or the bill's amount or the charge changed, after the page was drawn: Update saves only if the payment, its charge, the month's amount and the bill's current amount are all still the ones the page showed.",
	feedback:
		"Update: the page comes back with the month Paid and the new amount under the name, a toast “Bill updated to $17.99”, and the announcer says “Bill updated to $17.99 and the payment linked”. Not this bill: the month is an ordinary unpaid one again, with Link a payment; the toast says “Left the bill at $15.49” and the announcer “Price change dismissed. The bill stays $15.49.” The payment isn't offered again for that month.",
	input:
		"Touch: both actions are 44px tall. Keyboard: Tab reaches Update the bill, then Not this bill; Enter or Space presses. Screen reader: on Bills, “Netflix, Price changed?, Paid $17.99 on Oct 3, $15.49, link”; on the page, the sentence, then “Update the bill to $17.99, button” and “Not this bill, button”.",
	motion: "None added. Reduced motion changes nothing.",
	edges:
		"Two payments qualify: the closest to the due date, then the closest in amount, then the earliest. A payment over $100,000 is never offered; a bill that large is confirmed in its own form. An excluded payment can be offered, and once updated it counts in the budget as a bill payment. A refund or other money in is never offered. A long name or a phone's width: the two caption lines wrap instead of being cut off, and the row grows a line. The amount changes for the whole bill, since amount history comes with Phase 5. No JavaScript: both actions are forms that post and come back to the bill's page.",
	words:
		"Price changed? · Paid {$17.99} on {Oct 3} · {Netflix} charged {$17.99} on {Oct 3}, not {$15.49}. · Updating the bill links that payment and makes it {$17.99} a month. · Update the bill to {$17.99} · Updating… · Not this bill · Toasts: Bill updated to {$17.99} · Left the bill at {$15.49} · Error: That price change isn't on offer any more.",
};

/**
 * A picture of part of a page: HomeTop draws the page's h1 and real links, so here it's one labelled
 * image with nothing inside to Tab to, and the catalog keeps its own h1.
 */

const NOT_BUDGETED_ROW_SPEC: UseSpecText = {
	purpose:
		"See what a category with no budget spent this month, and add a budget for it.",
	affordance:
		"The whole row is a link ending in terracotta “Add a budget”. In the app it opens the category's budget sheet in place; without JavaScript it is a plain link to /budget/:id. An archived category has no link and no “Add a budget”: it shows its spending only, and is not a control.",
	states:
		"Counted spending: the name, with “$60 spent” in muted words under it. A net refund: the name, with “+$15” in green under it and no “spent”. Nothing spent: the name alone, with “Add a budget”. Hover: no change. Focus: the app's focus-visible outline on the link, 2px terracotta with a 2px offset. The row has no bar. An archived category that nets to $0: the name, with “$0” in muted words under it, and no link.",
	feedback:
		"Opening the row swaps its budget sheet into Home in place and pushes the sheet's address (/budget/:id) into the URL. Closing the sheet brings Home back with focus on this row.",
	input:
		"Touch: the row is at least 44px tall, with no gestures. Keyboard: Tab reaches the row, and Enter opens its sheet. Screen reader: the name, the amount and “Add a budget”, read as one link; a net refund is heard as “+$15 back: refunds outweigh spending”.",
	motion: "None.",
	edges:
		"Cents show only when there are some: $60, or $60.50. A long name is cut to one line with an ellipsis. Nothing spent shows only the name and “Add a budget”. An archived category keeps any amount it has, $0 included, but has no link and no “Add a budget”, so it is not a control.",
	words:
		"Not budgeted (the list's heading) · {amount} spent · +{amount} · Add a budget · $0 · back: refunds outweigh spending (screen readers only).",
};

// TransactionsButton's use spec (DESIGN.md, "Use"): every part answered before the owner signs it off.
const TRANSACTIONS_BUTTON_SPEC: UseSpecText = {
	purpose:
		"Open the transactions behind a budget's spent amount, from the budget sheet.",
	affordance:
		"A 44px pill with an ink border and ink text, reading “12 transactions” with a decorative chevron. It is a plain link to Transactions, filtered to that category and month with show=spending, so it works without JavaScript. It is shown only when there are some.",
	states:
		"Rest: ink border and text on paper. Hover: no change. Focus: a 2px accent outline with a 2px offset. Nothing is drawn when the count is zero.",
	feedback:
		"No script runs and nothing is announced by Tally. The browser loads the Transactions page, which shows its count above the list, as “9 spending transactions”.",
	input:
		"Touch: 44px tall. Keyboard: Tab reaches it, and Enter follows it. Screen reader: “12 transactions, link”; the chevron is hidden.",
	motion: "None.",
	edges:
		"Zero or fewer: nothing renders. One counted transaction reads “1 transaction”. A very large count prints in full digits with no thousands separator, so 1234 reads “1234 transactions”. A list longer than 25 rows pages, and its first page reads “Showing 1–25 of N spending transactions”. Excluded transactions are left out of both the count and the list. A late bill payment shows in the month it counts in, not the month it was paid, and a payment linked to a bill or a planned expense counts whatever its exclusion.",
	words: "{n} transactions · 1 transaction.",
};

const SAMPLE_PAGE_IDS = Array.from({ length: 25 }, (_, i) => 101 + i);

/** Ticks on another page: not in SAMPLE_PAGE_IDS. */
const OFF_PAGE_IDS = Array.from({ length: 76 }, (_, i) => 201 + i);

/** The transaction a category was just made from, and the likely ones after it (decision 76). */
// SAFETY: TRANSACTION_ROWS is the mock's sample list (imported above), and the catalog draws its first row here.
const LIKELY_BASE = (TRANSACTION_ROWS[0] as (typeof TRANSACTION_ROWS)[number])
	.row;

const LIKELY_SAVED = { id: 900, date: "2026-10-12", amountCents: 18900 };

const LIKELY_ROWS: LikelyRow[] = [
	{
		...LIKELY_BASE,
		id: 901,
		date: "2026-10-03",
		displayName: "Banfield Pet Hospital",
		amountCents: 7650,
		categoryId: null,
		categoryName: null,
		categoryIcon: null,
		categoryColor: null,
		sameMerchant: true,
	},
	{
		...LIKELY_BASE,
		id: 902,
		date: "2026-09-14",
		displayName: "Banfield Pet Hospital",
		amountCents: 4800,
		categoryId: null,
		categoryName: null,
		categoryIcon: null,
		categoryColor: null,
		sameMerchant: true,
	},
	{
		...LIKELY_BASE,
		id: 903,
		date: "2026-10-05",
		displayName: "Chewy",
		amountCents: 6412,
		categoryId: null,
		categoryName: null,
		categoryIcon: null,
		categoryColor: null,
		sameMerchant: false,
	},
];

export function Rows() {
	return (
		<Group id="rows" title="Rows">
			<Specimen
				id="maybe-category"
				title="MaybeCategory, MaybeIncome and SuggestedCategoryChip"
				tier="visual"
				components={[
					"MaybeCategory",
					"MaybeIncome",
					"SuggestedCategoryChip",
					"Chip",
					"WhyLink",
				]}
				sentence="The row uses a dashed Maybe income tag only for an unsure YES; when income and category are both unsure, the row shows Maybe income and the edit panel shows both guesses. The income confidence line describes its switch (Count as income, P120 B), and long category guesses wrap between their words, with one word too long for the tag ending in an ellipsis; a Maybe tag keeps its own line, clear of a dashed name's underline. A bank-change sentence (an unlinked refund or a removed split) keeps its place on the row over a Maybe category, which the edit panel still shows."
			>
				<div class="flex flex-wrap items-start gap-3">
					<MaybeCategory name="Eating Out" kind="category" />
					<MaybeCategory name="Pet Care" kind="new" />
					<MaybeIncome />
					<SuggestedCategoryChip
						name="Eating Out"
						value="2"
						sure={64}
						transactionId={1}
					/>
					<SuggestedCategoryChip
						name="Pet Care"
						value="3"
						sure={72}
						transactionId={2}
					/>
					<div class="flex w-full max-w-xl flex-col gap-1">
						<Switch
							id="ds-income-guess"
							name="ds-income-guess"
							value="1"
							label="Count as income"
							describedBy="ds-income-guess-line"
						/>
						<p
							id="ds-income-guess-line"
							class="flex flex-wrap items-center gap-x-2 text-sm text-muted"
						>
							Tally's guess · 71% sure
							<WhyLink section="categorization" topic="income" />
						</p>
					</div>
				</div>
			</Specimen>
			<Specimen
				id="bill-occurrence"
				title="A bill's page: its head, its ledger of months, and the payment picker"
				tier="visual"
				components={[
					"BillHead",
					"LedgerMonth",
					"LedgerDisclosure",
					"LedgerPayments",
					"LedgerPriceRow",
					"PriceChanged",
					"BillPaymentPicker",
					"PaymentRow",
				]}
				sentence="A bill's page is a quiet ledger of months, newest first: each month is one ruled row with its status in muted words and its arrow, and no filled pill. A paid or part-paid month opens in place to each payment with its own Not this one; a part-paid month says what it has and offers Link another payment; a month whose payment a bank corrected into a credit counts $0 and reads as unpaid, with Link a payment. A charge Tally found but nothing is linked to reads “A $2.99 charge on Sep 23 looks like this” with Link it, which opens the picker with that charge first, and consecutive months with no payment fold into one row, “April to August · No payment”. The newest month asks whether to update the bill when a payment came at another price, and the picker offers eligible payments as rows, the five closest first, then Show all N charges, keeping its month choices when a chosen month has none; a payment the person said Not this one to is still offered, last, under “You said not this one”, inside that fold."
			>
				<State label="Head: the name, its amount, the bank's text">
					<div inert>
						<BillHead
							name="Streaming"
							amount="$2.99 a month, due the 15th"
							bankText="APPLE.COM/BILL"
						/>
					</div>
				</State>
				<State label="Paid, with its payment open">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="October"
								words="Paid Oct 15 · $2.99"
								mark={<PaidCheck />}
								open
							>
								<LedgerPayments
									billId={1}
									period="2026-10"
									payments={[
										{
											transactionId: 77,
											displayName: "Apple.com/bill",
											dateLabel: "Oct 15",
											amountCents: 299,
											matchedBy: "auto",
										},
									]}
								/>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Paid in 2 payments, closed">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="August"
								words="Paid in 2 payments · $17.99"
								mark={<PaidCheck />}
							>
								<LedgerPayments
									billId={1}
									period="2026-08"
									payments={[
										{
											transactionId: 8,
											displayName: "Netflix",
											dateLabel: "Aug 2",
											amountCents: 1299,
											matchedBy: "auto",
										},
										{
											transactionId: 9,
											displayName: "Netflix",
											dateLabel: "Aug 9",
											amountCents: 500,
											matchedBy: "user",
										},
									]}
								/>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Part paid (this month's, still due)">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="September"
								words="Due · Part paid: $600 of $1,200"
								open
							>
								<LedgerPayments
									billId={1}
									period="2026-09"
									payments={[
										{
											transactionId: 3,
											displayName: "City Electric",
											dateLabel: "Sep 24",
											amountCents: 60000,
											matchedBy: "auto",
										},
									]}
								/>
								<Button
									kind="text"
									class="-ml-2"
									href="/bills/1/occurrences/2026-09/link#payment-picker"
								>
									Link another payment
								</Button>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Part paid, an earlier month">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="August"
								words="Part paid: $600 of $1,200"
							>
								<LedgerPayments
									billId={1}
									period="2026-08"
									payments={[
										{
											transactionId: 3,
											displayName: "City Electric",
											dateLabel: "Aug 24",
											amountCents: 60000,
											matchedBy: "auto",
										},
									]}
								/>
								<Button
									kind="text"
									class="-ml-2"
									href="/bills/1/occurrences/2026-08/link#payment-picker"
								>
									Link another payment
								</Button>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Credit-corrected payment (reads unpaid)">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="October"
								words="Due Oct 1 · $1,200.00"
								open
							>
								<LedgerPayments
									billId={1}
									period="2026-10"
									payments={[
										{
											transactionId: 8,
											displayName: "Harbor Property",
											dateLabel: "Oct 1",
											amountCents: -10000,
											matchedBy: "user",
										},
									]}
								/>
								<Button
									kind="text"
									class="-ml-2"
									href="/bills/1/occurrences/2026-10/link#payment-picker"
								>
									Link a payment
								</Button>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Due, and nothing linked yet">
					<div inert>
						<ul>
							<LedgerMonth
								href="/bills/1/occurrences/2026-11/link#payment-picker"
								month="November"
								words="Due Nov 15 · $2.99"
							/>
							<LedgerMonth
								href="/bills/1/occurrences/2026-12/link#payment-picker"
								month="December"
								words="Upcoming Dec 15 · $2.99"
							/>
							<LedgerMonth
								href="/bills/1/occurrences/2026-07/link#payment-picker"
								month="July"
								words="Overdue Jul 15 · $2.99"
								wordsClass="text-over"
							/>
						</ul>
					</div>
				</State>
				<State label="A charge Tally found, and a month with no payment">
					<div inert>
						<ul>
							<LedgerMonth
								href="/bills/1/occurrences/2026-09/link?transaction_id=9#payment-picker"
								month="September"
								sub="A $2.99 charge on Sep 23 looks like this"
								action={<span class="text-accent">Link it</span>}
							/>
							<LedgerMonth
								href="/bills/1/occurrences/2026-08/link#payment-picker"
								month="August"
								words="No payment"
							/>
						</ul>
					</div>
				</State>
				<State label="Months with no payment, folded and closed">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="April to August"
								words="No payment"
								sr="5 months with no payment"
							>
								<ul class="divide-y divide-rule">
									<LedgerMonth
										href="/bills/1/occurrences/2026-08/link#payment-picker"
										month="August"
										words="Link a payment"
									/>
									<LedgerMonth
										href="/bills/1/occurrences/2026-07/link#payment-picker"
										month="July"
										words="Link a payment"
									/>
									<LedgerMonth
										href="/bills/1/occurrences/2026-06/link#payment-picker"
										month="June"
										words="Link a payment"
									/>
									<LedgerMonth
										href="/bills/1/occurrences/2026-05/link#payment-picker"
										month="May"
										words="Link a payment"
									/>
									<LedgerMonth
										href="/bills/1/occurrences/2026-04/link#payment-picker"
										month="April"
										words="Link a payment"
									/>
								</ul>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Months with no payment, folded and open">
					<div inert>
						<ul>
							<LedgerDisclosure
								month="April to August"
								words="No payment"
								sr="5 months with no payment"
								open
							>
								<ul class="divide-y divide-rule">
									<LedgerMonth
										href="/bills/1/occurrences/2026-08/link#payment-picker"
										month="August"
										words="Link a payment"
									/>
									<LedgerMonth
										href="/bills/1/occurrences/2026-07/link#payment-picker"
										month="July"
										words="Link a payment"
									/>
								</ul>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Price changed? (the newest month asks)">
					<div inert>
						<ul>
							<LedgerPriceRow month="October" words="Overdue Oct 14 · $15.49">
								<PriceChanged
									billId={1}
									period="2026-10"
									offer={{
										transactionId: 7,
										merchant: "Netflix",
										amountCents: 1799,
										dateLabel: "Oct 3",
										billAmountCents: 1549,
										currentCents: 1549,
										frequency: "monthly",
									}}
								/>
							</LedgerPriceRow>
						</ul>
					</div>
				</State>
				<State label="Picker">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-09"
							dueDateLabel="Sep 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[
								{
									id: 1,
									displayName: "City Electric",
									date: "2026-09-24",
									dateLabel: "Sep 24",
									amountCents: 14150,
								},
								{
									id: 2,
									displayName: "Zelle",
									date: "2026-09-23",
									dateLabel: "Sep 23",
									amountCents: 14200,
									excluded: true,
								},
							]}
							periods={[
								{ value: "2026-09", label: "September" },
								{ value: "2026-10", label: "October" },
							]}
						/>
					</div>
				</State>
				<State label="A payment the person said Not this one to (listed last)">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-09"
							dueDateLabel="Sep 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[
								{
									id: 1,
									displayName: "City Electric",
									date: "2026-09-24",
									dateLabel: "Sep 24",
									amountCents: 14150,
								},
								{
									id: 2,
									displayName: "Zelle",
									date: "2026-09-23",
									dateLabel: "Sep 23",
									amountCents: 14200,
									turnedAway: true,
								},
							]}
							periods={[
								{ value: "2026-09", label: "September" },
								{ value: "2026-10", label: "October" },
							]}
						/>
					</div>
				</State>
				<State label="Seven payments: the closest five as rows, the rest folded">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-09"
							dueDateLabel="Sep 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[
								{
									id: 1,
									displayName: "City Electric",
									date: "2026-09-24",
									dateLabel: "Sep 24",
									amountCents: 14150,
								},
								{
									id: 3,
									displayName: "Power Co",
									date: "2026-09-22",
									dateLabel: "Sep 22",
									amountCents: 14300,
								},
								{
									id: 4,
									displayName: "Utility Pay",
									date: "2026-09-21",
									dateLabel: "Sep 21",
									amountCents: 13900,
								},
								{
									id: 5,
									displayName: "Bank transfer",
									date: "2026-09-20",
									dateLabel: "Sep 20",
									amountCents: 14600,
								},
								{
									id: 6,
									displayName: "Venmo",
									date: "2026-09-19",
									dateLabel: "Sep 19",
									amountCents: 12500,
								},
								{
									id: 7,
									displayName: "Grocery",
									date: "2026-09-18",
									dateLabel: "Sep 18",
									amountCents: 9900,
								},
								{
									id: 8,
									displayName: "Market",
									date: "2026-09-17",
									dateLabel: "Sep 17",
									amountCents: 9500,
								},
							]}
							periods={[
								{ value: "2026-09", label: "September" },
								{ value: "2026-10", label: "October" },
							]}
						/>
					</div>
				</State>
				<State label="A payment said Not this one to, checked, opens the fold">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-09"
							dueDateLabel="Sep 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[
								{
									id: 1,
									displayName: "City Electric",
									date: "2026-09-24",
									dateLabel: "Sep 24",
									amountCents: 14150,
								},
								{
									id: 3,
									displayName: "Power Co",
									date: "2026-09-22",
									dateLabel: "Sep 22",
									amountCents: 14300,
								},
								{
									id: 4,
									displayName: "Utility Pay",
									date: "2026-09-21",
									dateLabel: "Sep 21",
									amountCents: 13900,
								},
								{
									id: 5,
									displayName: "Bank transfer",
									date: "2026-09-20",
									dateLabel: "Sep 20",
									amountCents: 14600,
								},
								{
									id: 7,
									displayName: "Grocery",
									date: "2026-09-18",
									dateLabel: "Sep 18",
									amountCents: 9900,
								},
								{
									id: 6,
									displayName: "Venmo",
									date: "2026-09-19",
									dateLabel: "Sep 19",
									amountCents: 12500,
									turnedAway: true,
								},
							]}
							periods={[
								{ value: "2026-09", label: "September" },
								{ value: "2026-10", label: "October" },
							]}
							selectedTransactionId={6}
						/>
					</div>
				</State>
				<State label="Empty picker">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-09"
							dueDateLabel="Sep 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[]}
							periods={[{ value: "2026-09", label: "September" }]}
						/>
					</div>
				</State>
				<State label="Chosen month with no payments">
					<div inert>
						<BillPaymentPicker
							billId={1}
							billName="Electric"
							billAmountCents={14200}
							openedPeriod="2026-10"
							dueDateLabel="Oct 24"
							bill={{ frequency: "monthly", anchorMonth: null }}
							candidates={[]}
							periods={[
								{ value: "2026-09", label: "September" },
								{ value: "2026-10", label: "October" },
							]}
							rerender
						/>
					</div>
				</State>
				<UseSpec spec={BILL_PRICE_SPEC} />
			</Specimen>
			<Specimen
				id="bill-amount-history"
				title="Bill amount history"
				tier="visual"
				components={["PriceChangeLine", "AppliesNote"]}
				sentence="A bill's page says when its price last changed in one muted line under the amount line, each month's label carries that month's amount, and the edit sheet says what a new amount applies to under its amount field."
			>
				<State label="Price went up in October, the newest month at the new amount">
					<div inert>
						<p class="text-lg">{formatCents(1799)} a month, due the 2nd</p>
						<PriceChangeLine
							direction="up"
							amountCents={1799}
							month="October"
						/>
						<ul class="mt-4 divide-y divide-rule border-y border-rule">
							<LedgerMonth
								href="/bills/1/occurrences/2026-11/link#payment-picker"
								month="November"
								words="Upcoming Nov 2 · $17.99"
							/>
							<LedgerDisclosure
								month="October"
								words="Paid Oct 2 · $17.99"
								mark={<PaidCheck />}
							>
								<LedgerPayments
									billId={1}
									period="2026-10"
									payments={[
										{
											transactionId: 8,
											displayName: "Netflix",
											dateLabel: "Oct 2",
											amountCents: 1799,
											matchedBy: "auto",
										},
									]}
								/>
							</LedgerDisclosure>
							<LedgerDisclosure
								month="September"
								words="Paid Sep 2 · $15.49"
								mark={<PaidCheck />}
							>
								<LedgerPayments
									billId={1}
									period="2026-09"
									payments={[
										{
											transactionId: 9,
											displayName: "Netflix",
											dateLabel: "Sep 2",
											amountCents: 1549,
											matchedBy: "auto",
										},
									]}
								/>
							</LedgerDisclosure>
						</ul>
					</div>
				</State>
				<State label="Price went down in October">
					<div inert>
						<PriceChangeLine
							direction="down"
							amountCents={1499}
							month="October"
						/>
					</div>
				</State>
				<State label="Edit sheet: a bill that had an earlier price">
					<div inert>
						<div>
							<MoneyInput
								id="amount-history-amount"
								name="amount"
								label="Amount"
								value="17.99"
							/>
							<AppliesNote month="October" keptCents={1549} />
						</div>
					</div>
				</State>
				<UseSpec spec={BILL_AMOUNT_SPEC} />
			</Specimen>
			<Specimen
				id="bill-row"
				title="BillRow and bill status heading"
				tier="visual"
				components={["BillRow", "BillStatusHeading", "BillMonthlyTotal"]}
				sentence="Bills shows a quiet monthly total and still-to-pay line; each status heading ends with its total and carries no Why? (decision 121: Bills' one Why? sits beside its summary sentence, as the WhyLink specimen shows); a heading whose total counts occurrences no row lists has a muted line under it that names them (decision 122). Each bill shows its category, name, status sentence and amount; an inactive bill shows its schedule instead of a status sentence. A part-paid bill stays in the group its date gives it and says “Part paid: $600 of $1,200” in place of its status sentence. A bill with a link ends in the chevron after its amount and takes the press tint while it opens; here each links to this section, so nothing leaves the catalog, and a pressed bill is held still in its own state."
			>
				<State label="Bills totals">
					<div class="max-w-xl">
						<BillMonthlyTotal
							monthlyCents={153000}
							stillToPayCents={61000}
							month="2026-10"
						/>
						<div class="mt-4">
							<BillStatusHeading status="overdue" totalCents={60000} />
							<BillStatusHeading status="upcoming" totalCents={18800} />
						</div>
					</div>
				</State>
				<State label="A heading whose total counts occurrences no row lists: a muted line under it names them, up to two bills, then and N more (decision 122)">
					<div class="max-w-xl">
						<BillStatusHeading
							status="upcoming"
							totalCents={48000}
							includes={includesLine([
								{
									name: "Daycare",
									frequency: "weekly",
									dueDates: ["2026-10-23", "2026-10-30"],
								},
							])}
						/>
						<div class="mt-4">
							<BillStatusHeading
								status="paid"
								totalCents={49698}
								includes={includesLine([
									{
										name: "Daycare",
										frequency: "weekly",
										dueDates: ["2026-10-02", "2026-10-09"],
									},
									{
										name: "Gym",
										frequency: "monthly",
										dueDates: ["2026-10-04"],
									},
									{
										name: "Netflix",
										frequency: "monthly",
										dueDates: ["2026-10-05"],
									},
								])}
							/>
						</div>
					</div>
				</State>
				<State label="Pressed, held still: the press tint on a bill that opens its page, as it stays while the page loads">
					<ul class="max-w-xl [&_.row-opens]:bg-press">
						<BillRow
							today="2026-10-04"
							href="#bill-row"
							bill={{
								id: 2,
								name: "Internet",
								amountCents: 7999,
								status: "due",
								dueDate: "2026-10-09",
								icon: "bills",
								color: "cat-blue",
							}}
						/>
					</ul>
				</State>
				<State label="Overdue">
					<div class="max-w-xl">
						<BillStatusHeading status="overdue" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 1,
									name: "Electric",
									amountCents: 14200,
									status: "overdue",
									dueDate: "2026-09-24",
									icon: "household",
									color: "cat-brown",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Overdue, price changed? (P36 B)">
					<div class="max-w-xl">
						<BillStatusHeading status="overdue" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-05"
								bill={{
									id: 6,
									name: "Netflix",
									amountCents: 1549,
									status: "overdue",
									dueDate: "2026-10-02",
									priceOffer: { amountCents: 1799, date: "2026-10-03" },
									icon: "household",
									color: "cat-brown",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Due">
					<div class="max-w-xl">
						<BillStatusHeading status="due" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 3,
									name: "Rent",
									amountCents: 185000,
									status: "due",
									dueDate: "2026-10-05",
									icon: "household",
									color: "cat-brown",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Due, part paid (decision 101: the date's group, and what's paid in its place)">
					<div class="max-w-xl">
						<BillStatusHeading status="due" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 3,
									name: "Rent",
									amountCents: 120000,
									status: "due",
									dueDate: "2026-10-05",
									paidCents: 60000,
									paidDate: "2026-10-01",
									icon: "household",
									color: "cat-brown",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Overdue, part paid, with the same words after its date">
					<div class="max-w-xl">
						<BillStatusHeading status="overdue" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-09"
								bill={{
									id: 3,
									name: "Rent",
									amountCents: 120000,
									status: "overdue",
									dueDate: "2026-10-05",
									paidCents: 60000,
									paidDate: "2026-10-01",
									icon: "household",
									color: "cat-brown",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Weekly, due">
					<div class="max-w-xl">
						<BillStatusHeading status="due" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-05"
								bill={{
									id: 8,
									name: "Daycare",
									amountCents: 24000,
									status: "due",
									dueDate: "2026-10-09",
									frequency: "weekly",
									dueDay: 5,
									icon: "kids",
									color: "cat-ochre",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Upcoming, linked row">
					<div class="max-w-xl">
						<BillStatusHeading status="upcoming" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 4,
									name: "Car insurance",
									amountCents: 11840,
									status: "upcoming",
									dueDate: "2026-11-15",
									icon: "gas",
									color: "cat-slate",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Paid">
					<div class="max-w-xl">
						<BillStatusHeading status="paid" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 5,
									name: "Streaming",
									amountCents: 299,
									status: "paid",
									dueDate: "2026-10-02",
									paidDate: "2026-10-02",
									icon: "household",
									color: "cat-blue",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Weekly (every Friday)">
					<div class="max-w-xl">
						<BillStatusHeading status="due" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 8,
									name: "Daycare",
									amountCents: 24000,
									status: "due",
									dueDate: "2026-10-09",
									frequency: "weekly",
									dueDay: 5,
									icon: "household",
									color: "cat-blue",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Paid late">
					<div class="max-w-xl">
						<BillStatusHeading status="paid" />
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 2,
									name: "Water",
									amountCents: 4820,
									status: "paid",
									dueDate: "2026-09-20",
									paidDate: "2026-09-23",
									icon: "household",
									color: "cat-blue",
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Inactive, showing its monthly schedule instead of a due date">
					<div class="max-w-xl">
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 7,
									name: "Old phone plan",
									amountCents: 4500,
									status: "upcoming",
									dueDate: "2026-10-15",
									icon: "bills",
									color: "cat-slate",
									active: false,
									frequency: "monthly",
									dueDay: 15,
								}}
							/>
						</ul>
					</div>
				</State>
				<State label="Inactive, showing its yearly schedule">
					<div class="max-w-xl">
						<ul>
							<BillRow
								href="#bill-row"
								today="2026-10-04"
								bill={{
									id: 6,
									name: "Soccer league",
									amountCents: 6500,
									status: "upcoming",
									dueDate: "2027-07-15",
									icon: "kids",
									color: "cat-ochre",
									active: false,
									frequency: "yearly",
									dueDay: 15,
									anchorMonth: 7,
								}}
							/>
						</ul>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="planned-expense"
				title="Planned expenses: the row, the Planned heading, the Band and the sheet"
				tier="visual"
				components={[
					"PlannedRow",
					"PlannedHeading",
					"BillStatusHeading",
					"PlanBand",
					"PlanSheet",
					"PlanPaymentPicker",
					"PaymentRow",
				]}
				sentence="A planned one-time expense sits under Planned on Bills, set aside for its month until a payment is linked. An unpaid one from an earlier month asks once, with a Move to Nov button (this month's short name) and a Drop button (decision 101)."
			>
				<State label="Planned, with this month's total">
					<div class="max-w-xl">
						<PlannedHeading totalCents={18000} />
						<ul>
							<PlannedRow
								plan={{
									id: 1,
									name: "Car registration",
									amountCents: 18000,
									month: "2026-10",
								}}
								month="2026-10"
								today="2026-10-04"
								href="#planned-expense"
								attrs={{}}
							/>
						</ul>
					</div>
				</State>
				<State label="Set aside from a later month">
					<div class="max-w-xl">
						<PlannedHeading />
						<ul>
							<PlannedRow
								plan={{
									id: 2,
									name: "Holiday gifts",
									amountCents: 40000,
									month: "2026-12",
								}}
								month="2026-10"
								today="2026-10-04"
								href="#planned-expense"
								attrs={{}}
							/>
						</ul>
					</div>
				</State>
				<State label="Paid this month, with a check in its heading">
					<div class="max-w-xl">
						<BillStatusHeading status="paid" totalCents={18000} />
						<ul>
							<PlannedRow
								plan={{
									id: 3,
									name: "Car registration",
									amountCents: 18000,
									month: "2026-10",
									paidDate: "2026-10-03",
								}}
								month="2026-10"
								today="2026-10-04"
								href="#planned-expense"
								attrs={{}}
							/>
						</ul>
					</div>
				</State>
				<State label="The Band: one plan waiting, with no dot, then two, with a dot each">
					<div class="max-w-xl">
						<PlanBand
							planId={1}
							name="Car registration"
							moveLabel="Nov"
							waiting={1}
						/>
						<PlanBand
							planId={1}
							name="Car registration"
							moveLabel="Nov"
							waiting={2}
						/>
					</div>
				</State>
				<State label="Plan an expense, with the Month select">
					<SheetFrame>
						<PlanSheet
							values={{
								name: "Car registration",
								amount: "180.00",
								month: "2026-11",
							}}
							months={[
								{ value: "2026-10", label: "October 2026" },
								{ value: "2026-11", label: "November 2026" },
								{ value: "2026-12", label: "December 2026" },
							]}
						/>
					</SheetFrame>
				</State>
				<State label="A plan's sheet once it's paid, with Unlink">
					<SheetFrame>
						<PlanSheet
							plan={{
								id: 3,
								name: "Car registration",
								amountCents: 18000,
								month: "2026-10",
								paidDate: "2026-10-03",
							}}
							values={{
								name: "Car registration",
								amount: "180.00",
								month: "2026-10",
							}}
							months={[{ value: "2026-10", label: "October 2026" }]}
							paidBy={{ name: "DMV", date: "Oct 3", amountCents: 18000 }}
						/>
					</SheetFrame>
				</State>
				<State label="Delete asks first, with the amount">
					<SheetFrame>
						<PlanSheet
							plan={{
								id: 1,
								name: "Car registration",
								amountCents: 18000,
								month: "2026-10",
							}}
							values={{
								name: "Car registration",
								amount: "180.00",
								month: "2026-10",
							}}
							months={[{ value: "2026-10", label: "October 2026" }]}
							deleteConfirm
						/>
					</SheetFrame>
				</State>
				<State label="A payment's picker on the plan's page">
					<PlanPaymentPicker
						planId={1}
						name="Car registration"
						amountCents={18000}
						candidates={[
							{
								id: 11,
								date: "2026-11-03",
								dateLabel: "Nov 3",
								amountCents: 18000,
								displayName: "DMV",
								excluded: false,
							},
							{
								id: 13,
								date: "2026-10-31",
								dateLabel: "Oct 31",
								amountCents: 18500,
								displayName: "Target",
								excluded: false,
							},
							{
								id: 14,
								date: "2026-10-29",
								dateLabel: "Oct 29",
								amountCents: 17500,
								displayName: "Gas station",
								excluded: false,
							},
							{
								id: 15,
								date: "2026-10-28",
								dateLabel: "Oct 28",
								amountCents: 19000,
								displayName: "Shell",
								excluded: false,
							},
							{
								id: 16,
								date: "2026-10-27",
								dateLabel: "Oct 27",
								amountCents: 16000,
								displayName: "Amazon",
								excluded: false,
							},
							{
								id: 12,
								date: "2026-10-30",
								dateLabel: "Oct 30",
								amountCents: 21200,
								displayName: "Costco",
								excluded: false,
							},
						]}
					/>
				</State>
			</Specimen>
			<Specimen
				id="bill-finding"
				title="Bill finding Band and review row"
				tier="visual"
				components={["BillFindingBand", "BillFindingRow"]}
				sentence="The Band points to repeat charges worth reviewing; each row lets a person add or permanently dismiss one suggestion."
			>
				<State label="Band">
					<div inert class="max-w-xl">
						<BillFindingBand count={3} />
					</div>
				</State>
				<State label="Review row">
					<ul inert class="max-w-xl">
						<BillFindingRow
							suggestion={{
								rawName: "CITY GYM",
								bankText: "CITY GYM",
								displayName: "City Gym",
								amountCents: 4250,
								dueDay: 12,
								categoryId: 4,
								chargeCount: 3,
							}}
						/>
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="progress-row"
				title="ProgressRow"
				tier="visual"
				components={["ProgressRow"]}
				sentence="One category: icon, name, “spent of budget,” and a 4px bar; at 80% the bar turns amber, a net refund is green with an empty bar and its budget under the name, and over budget it is full and brick with an alert icon and the amount over in words. In the app each row opens its budget sheet, so it ends in the chevron on its name line and takes the press tint as it opens; here each row links to this section, and a pressed row is held still in its own state. Beside rows that open, an archived category keeps the arrow’s space, so the bars end together."
			>
				{PROGRESS_ROWS.map((s) => (
					<State label={s.label}>
						<ul class="max-w-xl">
							<ProgressRow {...s.props} href="#progress-row" />
						</ul>
					</State>
				))}
				<State label="Beside rows that open, an archived category keeps the arrow's space, so the bars end together">
					<ul class="max-w-xl">
						{PROGRESS_ROWS.slice(0, 1).map((s) => (
							<ProgressRow {...s.props} href="#progress-row" />
						))}
						<ProgressRow
							name="Kids"
							icon="kids"
							color="cat-ochre"
							spentCents={12000}
							budgetCents={20000}
							reserveArrow
						/>
					</ul>
				</State>
				<State label="Pressed, held still: the press tint on a row that opens while its sheet loads">
					<ul class="max-w-xl [&_.row-opens]:bg-press">
						{PROGRESS_ROWS.slice(0, 1).map((s) => (
							<ProgressRow {...s.props} href="#progress-row" />
						))}
					</ul>
				</State>
				<State label="Saved, held still: the pencil tick in the arrow's place, and the bar drawn still on a save's reply (P119 A)">
					<ul class="max-w-xl">
						{PROGRESS_ROWS.slice(0, 1).map((s) => (
							<ProgressRow
								{...s.props}
								href="#progress-row"
								saved="held"
								barsStill
							/>
						))}
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="not-budgeted-row"
				title="NotBudgetedRow"
				tier="visual"
				components={["NotBudgetedRow"]}
				sentence="A category without a budget: counted spending appears under its name, a net refund is green, an archived category that nets to $0 shows “$0”, and an empty category keeps only its name and Add a budget."
			>
				<State label="Counted spending, a net refund, no spending and an archived category at $0">
					<div>
						<h3 class="text-sm text-muted">Not budgeted</h3>
						<ul class="max-w-xl divide-y divide-rule">
							<NotBudgetedRow
								name="Kids"
								icon="kids"
								color="cat-ochre"
								spentCents={6000}
								href="/design-system/bottom-sheet"
							/>
							<NotBudgetedRow
								name="Date Night"
								icon="tag"
								color="cat-blue"
								spentCents={0}
								href="/design-system/bottom-sheet"
							/>
							<NotBudgetedRow
								name="Groceries"
								icon="groceries"
								color="cat-blue"
								spentCents={-2000}
								href="/design-system/bottom-sheet"
							/>
							<NotBudgetedRow
								name="Old Gym"
								icon="tag"
								color="cat-slate"
								spentCents={0}
							/>
						</ul>
					</div>
				</State>
				<UseSpec spec={NOT_BUDGETED_ROW_SPEC} />
			</Specimen>
			<Specimen
				id="transactions-button"
				title="TransactionsButton"
				tier="visual"
				components={["TransactionsButton"]}
				sentence="A 44px pill link to the counted transactions behind a budget row, shown only when there are some."
			>
				<State label="Nine counted transactions">
					<div class="max-w-xl">
						<TransactionsButton
							href="/transactions?category=1&month=2026-10&show=spending"
							count={9}
						/>
					</div>
				</State>
				<UseSpec spec={TRANSACTIONS_BUTTON_SPEC} />
			</Specimen>
			<Specimen
				id="savings-goal-row"
				title="SavingsGoalRow"
				tier="visual"
				components={["SavingsGoalRow"]}
				sentence="Home's first Budget row: the bank icon and Savings, its monthly amount with “a month” muted and “Set aside from Safe to spend” under it; before a goal is set, the row moves under Not budgeted as “Set a goal”. It has no bar and isn't a category. A set goal ends in the chevron and takes the press tint as it opens; “Set a goal” ends in terracotta words, so it has neither."
			>
				<State label="Pressed, held still: the press tint on a set goal as its sheet loads">
					<ul class="max-w-xl divide-y divide-rule [&_.row-opens]:bg-press">
						<SavingsGoalRow amountCents={50000} href="#savings-goal-row" />
					</ul>
				</State>
				<State label="Saved, held still: the pencil tick in the arrow's place once the goal is set (P119 A)">
					<ul class="max-w-xl divide-y divide-rule">
						<SavingsGoalRow
							amountCents={50000}
							href="#savings-goal-row"
							saved="held"
						/>
					</ul>
				</State>
				<State label="Goal set">
					<ul class="max-w-xl divide-y divide-rule">
						<SavingsGoalRow amountCents={50000} href="#savings-goal-row" />
						{PROGRESS_ROWS.slice(0, 1).map((row) => (
							<ProgressRow {...row.props} />
						))}
					</ul>
				</State>
				<State label="No goal: under Not budgeted">
					<div>
						<h3 class="text-sm text-muted">Not budgeted</h3>
						<ul class="max-w-xl divide-y divide-rule">
							<SavingsGoalRow amountCents={null} href="#savings-goal-row" />
						</ul>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="savings-goal-sheet"
				title="SavingsGoalSheet"
				tier="visual"
				components={["SavingsGoalSheet"]}
				sentence="The sheet for choosing how much to save each month, with one labeled amount field; Cancel and the backdrop close it and return focus to the Savings row."
			>
				<State label="Goal set">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<SavingsGoalSheet
							value="500.00"
							month="October"
							closeHref="/?focus=savings-goal"
							closeAttrs={{
								"hx-get": "/?focus=savings-goal",
								"hx-target": "#page",
								"hx-select": "#page",
								"hx-swap": "outerHTML",
								"hx-push-url": "/",
							}}
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="adjust-mode"
				title="Adjust mode: AdjustLink and ProgressRow's − and +"
				tier="visual"
				components={["AdjustLink"]}
				sentence="Home's budget list with − and + on every budgeted row, so a budget moves to the next round $10 where it's seen (decision 48). “Adjust” beside the Budget heading turns it on, and “Done” puts it away. Here nothing posts; on Home each tap saves."
			>
				<State label="Day to day">
					<BudgetHeading adjusting={false} />
					<ul class="max-w-xl divide-y divide-rule">
						{ADJUST_ROWS.map(({ nudge: _, ...row }) => (
							<ProgressRow {...row} />
						))}
					</ul>
				</State>
				<State label="Adjusting: a round amount, one between round $10s, over budget, $0 (− is off) and the largest budget (+ is off). Each row opens the sheet page">
					<BudgetHeading adjusting={true} />
					<ul class="max-w-xl divide-y divide-rule">
						{ADJUST_ROWS.map((row) => (
							<ProgressRow {...row} />
						))}
					</ul>
				</State>
				<UseSpec spec={ADJUST_SPEC} />
			</Specimen>
			<Specimen
				id="transaction-row"
				title="TransactionRow"
				tier="visual"
				components={["TransactionRow"]}
				sentence="One transaction as a single link to its edit panel: icon, name, category or status in words, signed amount. A payment linked to a bill says its category, then “paid [bill] bill”; a payment linked to a planned expense says “paid [plan name]” the same way; split payments keep “Split transaction” or “Split from …” before that bill name. A refund pair says “Refund for [date]” without repeating the bank text, and a refund that follows its purchase adds “paid [bill] bill” when it paid one. After a split the bank changed, the purchase shows “The bank changed this from $187.42, so its split was removed.”, followed by “The Costco membership bill for 2026 is no longer paid.” for one bill still unpaid or “2 bills are no longer paid.” for more (the occurrence reads “for September 2026”, “for Q3 2026” or “for Sep 14, 2026” by the bill’s schedule; a bill paid again drops out), after the category it went back to, or in Needs category with none, then “$X refunded” and “paid [bill] bill” where they apply, until a person decides; a refund the change unlinked says “The bank changed the Sep 10 purchase, so this refund is no longer linked” until a person links it again; on a split refund’s part it follows “Split from …”. An income row shows only “Income” there, even after a split the bank changed, as an excluded one shows only “Excluded”. A pending one adds “Pending” in muted words to the same caption line. A name Tally guessed has the sparkles icon before it and a dashed underline until a person chooses it. Here each row links to this section, so it ends in the chevron after the amount and takes the press tint as it opens; a pressed row is held still in its own state below. Needs category is said in words, never a pill."
			>
				<State label="Above the list, once only while a suggested name is shown">
					<div class="max-w-xl">
						<p class="flex flex-wrap items-center gap-x-1 text-sm text-muted">
							Dashed names are suggestions.
							<WhyLink section="names" topic="suggested name" />
						</p>
						<ul class="max-w-xl">
							{TRANSACTION_ROWS.filter((state) => state.row.nameSuggested)
								.slice(0, 1)
								.map((state) => (
									<TransactionRow row={state.row} href="#transaction-row" />
								))}
						</ul>
					</div>
				</State>
				{TRANSACTION_ROWS.map((s) => (
					<State label={s.label}>
						<ul class="max-w-xl">
							<TransactionRow row={s.row} href="#transaction-row" />
						</ul>
					</State>
				))}
				<State label="Pressed, held still: the press tint on a row that opens while its edit panel loads">
					<ul class="max-w-xl [&_.row-opens]:bg-press">
						{TRANSACTION_ROWS.slice(0, 1).map((s) => (
							<TransactionRow row={s.row} href="#transaction-row" />
						))}
					</ul>
				</State>
				<State label="Saved, held still: the pencil tick in the arrow's place, as the toast stays (P119 A)">
					<ul class="max-w-xl">
						{TRANSACTION_ROWS.slice(0, 1).map((s) => (
							<TransactionRow
								row={s.row}
								href="#transaction-row"
								saved="held"
							/>
						))}
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="saved-tick"
				title="SavedTick"
				tier="visual"
				components={["SavedTick"]}
				sentence="After a save, the saved row's arrow gives way to a hand-drawn pencil tick for as long as the toast stays (P119 A, decision 111, #71). The tick is drawn in 150 ms, then the arrow comes back as the toast goes: 4 seconds, or 10 when the toast offers Undo. Only a save's own reply marks a row, and under reduced motion the tick appears and goes on the same stay without drawing. Here it is held still at its full draw, beside the arrow it takes the place of."
			>
				<State label="Held: the tick in the arrow's place">
					<span class="row-saved-held inline-flex items-center px-3 text-muted">
						<RowArrow saved="held" />
					</span>
				</State>
				<State label="The arrow it replaces, as a row that opens ends in it">
					<span class="inline-flex items-center px-3 text-muted">
						<RowArrow />
					</span>
				</State>
				<State label="The tick alone, at the arrow's size">
					<span class="row-saved-held inline-flex items-center text-ink">
						<SavedTick />
					</span>
				</State>
			</Specimen>
			<Specimen
				id="pending-note"
				title="PendingNote"
				tier="visual"
				components={["PendingNote"]}
				sentence="The muted line under a pending transaction's date in its edit panel: a clock and what pending means (P34 A, decision 72)."
			>
				<State label="Under the date, in the edit panel">
					<div class="flex max-w-xl flex-col gap-1">
						<p class="text-muted">Today, Oct 5 · Everyday Checking ••1234</p>
						<PendingNote />
					</div>
				</State>
			</Specimen>
			<Specimen
				id="selectable-transaction-row"
				title="SelectableTransactionRow"
				tier="visual"
				components={["SelectableTransactionRow"]}
				sentence="One transaction in select mode is a large label whose round checkbox takes keyboard focus and gains the checked Chip look."
			>
				<State label="Available to select">
					<ul class="max-w-xl">
						{TRANSACTION_ROWS.slice(0, 1).map((state) => (
							<SelectableTransactionRow row={state.row} />
						))}
					</ul>
				</State>
				<State label="Selected">
					<ul class="max-w-xl">
						{TRANSACTION_ROWS.slice(1, 2).map((state) => (
							<SelectableTransactionRow row={state.row} checked />
						))}
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="likely-transactions"
				title="LikelyTransactions"
				tier="visual"
				components={[
					"LikelyTransactions",
					"SelectableTransactionRow",
					"WhyLink",
					"Button",
				]}
				sentence="After a new category is made, the panel says so and offers the transactions that might belong in it: each row is its own tick with a reason under it. Same-merchant rows come ticked, Tally's guesses unticked with a Why?; Add counts the ticks."
			>
				<State label="Same merchant ticked, Tally's guess not">
					<div class="max-w-xl" inert>
						<LikelyPanel
							savedId={LIKELY_SAVED.id}
							savedDate={LIKELY_SAVED.date}
							savedCents={LIKELY_SAVED.amountCents}
							back="/transactions"
							categoryId={7}
							categoryName="Pet Care"
							rows={LIKELY_ROWS}
							ticked={
								new Set([LIKELY_ROWS[0]?.id ?? 0, LIKELY_ROWS[1]?.id ?? 0])
							}
							today={LIKELY_SAVED.date}
						/>
					</div>
				</State>
				<State label="Nothing ticked: Add is disabled">
					<div class="max-w-xl" inert>
						<LikelyPanel
							savedId={LIKELY_SAVED.id}
							savedDate={LIKELY_SAVED.date}
							savedCents={LIKELY_SAVED.amountCents}
							back="/transactions"
							categoryId={7}
							categoryName="Pet Care"
							rows={LIKELY_ROWS}
							ticked={new Set()}
							today={LIKELY_SAVED.date}
						/>
					</div>
				</State>
				<UseSpec spec={LIKELY_SPEC} />
			</Specimen>
			<Specimen
				id="suggestion-card"
				title="NewCategoryCard and OrganizeNewCategoryCard"
				tier="visual"
				components={[
					"NewCategoryCard",
					"OrganizeNewCategoryCard",
					"AskFirst",
					"Button",
					"WhyLink",
				]}
				sentence="One card for a suggested new category, the same in Settings and on the Suggestions page: Tally's guess, one headline, the purchases as ruled rows with one checkbox each, then Create and No, with Why? after No. An unticked row keeps its note. No puts the question in the card's place. Organize shows a short form above its chips. With a count of more, after Create and next, the same card lists the purchases that look like the one just filed, all ticked, with no Guess line and no notes."
			>
				<State label="All ticked: Create Pet Care, then No, with Why? after it">
					<div class="max-w-xl" inert>
						<NewCategoryCard
							name={CATEGORY_SUGGESTION.name}
							rows={SUGGESTION_CARD_ROWS}
							today={SUGGESTION_CARD_TODAY}
							tickName="ids"
							form={{}}
							answers={{ create: { type: "button" }, no: { type: "button" } }}
						/>
					</div>
				</State>
				<State label="One unticked, with its note under it">
					<div class="max-w-xl" inert>
						<NewCategoryCard
							name={CATEGORY_SUGGESTION.name}
							rows={SUGGESTION_CARD_ROWS}
							today={SUGGESTION_CARD_TODAY}
							tickName="ids"
							ticked={[32, 33]}
							notes={{ 31: "Birthday present" }}
							form={{}}
							answers={{ create: { type: "button" }, no: { type: "button" } }}
						/>
					</div>
				</State>
				<State label="N more look like this: the purchases with the same bank text, all ticked, Add to Books & audio, then No">
					<div class="max-w-xl" inert>
						<NewCategoryCard
							name="Books & audio"
							existing="Books & audio"
							more={MORE_LIKE_THIS_ROWS.length}
							rows={MORE_LIKE_THIS_ROWS}
							today={SUGGESTION_CARD_TODAY}
							tickName="ticked"
							form={{}}
							answers={{ create: { type: "button" }, no: { type: "button" } }}
						/>
					</div>
				</State>
				<State label="After No: the question in the card's place">
					<div class="max-w-xl" inert>
						<AskFirst
							action="/settings/suggestions/30/dismiss"
							target="#categories"
							kind="new_category"
							id="new-30"
							name={CATEGORY_SUGGESTION.name}
							stores={[
								{ merchantKey: "CHEWY", label: "Chewy" },
								{ merchantKey: "PETSMART", label: "Petsmart" },
								{
									merchantKey: "BANFIELD PET HOSPITAL",
									label: "Banfield Pet Hospital",
								},
							]}
							focus
						/>
					</div>
				</State>
				<State label="Organize: the short form above the chips, with Create and Pick a category below">
					<div class="max-w-xl" inert>
						<OrganizeNewCategoryCard
							name={CATEGORY_SUGGESTION.name}
							others={3}
							action="/transactions/organize/suggestion"
							suggestionId={CATEGORY_SUGGESTION.id}
							shown={SUGGESTION_CARD_ROWS.map((row) => row.id)}
						/>
					</div>
				</State>
				<State label="Organize: a refused Create, with its reason under the headline">
					<div class="max-w-xl" inert>
						<OrganizeNewCategoryCard
							name={CATEGORY_SUGGESTION.name}
							others={3}
							action="/transactions/organize/suggestion"
							suggestionId={CATEGORY_SUGGESTION.id}
							shown={SUGGESTION_CARD_ROWS.map((row) => row.id)}
							error="Tally has room for 50 categories. Archive one to add another."
						/>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="selection-action-bar"
				title="SelectionActionBar"
				tier="visual"
				components={[
					"SelectionActionBar",
					"SelectAllOnPage",
					"SelectionActionButtons",
					"SelectionLimit",
					"NotOnPage",
					"SelectedCount",
					"SelectableTransactionRow",
					"Button",
				]}
				sentence="Select mode's bar, pinned at the bottom of the list: the live count, with a text link beside it. The link ticks the page (“Select all 25”) until every row on the page is ticked; then it offers the whole set the filters match, named with its month (“Select all 112 in September”, P70 A, P81 A and #321). In all mode the rows unticked from the set are kept, and the link ticks them again. Set category and Exclude sit on a second line. Ticks that aren't on this page sit on a line of their own, closed or open, and past 100 the bar says so in brick (#350), and past 100 rows unticked from the set it says so in brick too (#423)."
			>
				<State label="Some rows ticked: the link offers the page">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={3}
							notOnPage={0}
							selection={{
								ticks: [101, 103, 104],
								held: [],
								all: false,
								unticked: [],
							}}
							unselected={109}
							total={112}
							words="September"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="Every row on the page ticked: the link offers the whole month">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={25}
							notOnPage={0}
							selection={{
								ticks: SAMPLE_PAGE_IDS,
								held: [],
								all: false,
								unticked: [],
							}}
							unselected={87}
							total={112}
							words="September"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="The whole month selected: no link, the count says 112">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={112}
							notOnPage={0}
							selection={{ ticks: [], held: [], all: true, unticked: [] }}
							unselected={0}
							total={112}
							words="September"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="One unticked after the whole month: 111 selected, and the link ticks them all again">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={111}
							notOnPage={0}
							selection={{
								ticks: [],
								held: [],
								all: true,
								unticked: [101],
							}}
							unselected={1}
							total={112}
							words="September"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="All months: the link names them, “Select all 340 in all months”">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={339}
							notOnPage={0}
							selection={{
								ticks: [],
								held: [],
								all: true,
								unticked: [101],
							}}
							unselected={1}
							total={340}
							words="all months"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="Nothing ticked: the actions wait, the link still offers the page">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={0}
							notOnPage={0}
							selection={{ ticks: [], held: [], all: false, unticked: [] }}
							unselected={112}
							total={112}
							words="September"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
							disabled
						/>
					</div>
				</State>
				<State label="Ticks not on this page, closed: a terracotta line that opens onto them">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={4}
							notOnPage={3}
							selection={{
								ticks: [101, ...OFF_PAGE_IDS.slice(0, 3)],
								held: [],
								all: false,
								unticked: [],
							}}
							unselected={108}
							total={112}
							words="September"
							rows={
								<ul class="divide-y divide-rule">
									{TRANSACTION_ROWS.slice(0, 3).map((state) => (
										<SelectableTransactionRow row={state.row} checked />
									))}
								</ul>
							}
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="Ticks not on this page, open: the rows, ticked, in a list up to 40% of the screen">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={4}
							notOnPage={3}
							selection={{
								ticks: [101, ...OFF_PAGE_IDS.slice(0, 3)],
								held: [],
								all: false,
								unticked: [],
							}}
							unselected={108}
							total={112}
							words="September"
							openNotOnPage
							rows={
								<ul class="divide-y divide-rule">
									{TRANSACTION_ROWS.slice(0, 3).map((state) => (
										<SelectableTransactionRow row={state.row} checked />
									))}
								</ul>
							}
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
						/>
					</div>
				</State>
				<State label="Over 100: the words in brick, and both actions wait">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={101}
							notOnPage={76}
							selection={{
								ticks: [...SAMPLE_PAGE_IDS, ...OFF_PAGE_IDS],
								held: [],
								all: false,
								unticked: [],
							}}
							unselected={11}
							total={112}
							words="September"
							rows={undefined}
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
							disabled
						/>
					</div>
				</State>
				<State label="Over 100 unticked from the whole set: the words in brick, and both actions wait">
					<div class="max-w-xl border-t border-ink bg-paper py-3" inert>
						<SelectionActionBar
							count={239}
							notOnPage={0}
							selection={{
								ticks: [],
								held: [],
								all: true,
								unticked: [...SAMPLE_PAGE_IDS, ...OFF_PAGE_IDS],
							}}
							unselected={101}
							total={340}
							words="all months"
							back="/transactions"
							pageIds={SAMPLE_PAGE_IDS}
							disabled
						/>
					</div>
				</State>
				<State label="A list loading: ticks paused, marks at 40%, actions disabled">
					<div class="selection-list htmx-request max-w-xl" inert>
						<ul>
							{TRANSACTION_ROWS.slice(0, 1).map((state) => (
								<SelectableTransactionRow row={state.row} />
							))}
							{TRANSACTION_ROWS.slice(1, 2).map((state) => (
								<SelectableTransactionRow row={state.row} checked />
							))}
						</ul>
						<div class="border-t border-ink bg-paper py-3">
							<SelectionActionBar
								count={1}
								notOnPage={0}
								selection={{
									ticks: TRANSACTION_ROWS.slice(1, 2).map(
										(state) => state.row.id,
									),
									held: [],
									all: false,
									unticked: [],
								}}
								unselected={1}
								total={2}
								words="September"
								back="/transactions"
								pageIds={TRANSACTION_ROWS.slice(0, 2).map(
									(state) => state.row.id,
								)}
								disabled
							/>
						</div>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="empty-state"
				title="EmptyState"
				tier="visual"
				components={["EmptyState"]}
				sentence="Where a list would be when it is empty: a small drawing, one sentence, a muted hint and at most one button, centred. A magnifier means no results, a tick nothing to do, and an add sign one thing to start, where the screen's own button goes (decision 55)."
			>
				<div class="grid gap-6 lg:grid-cols-2">
					<State label="No results: one thing to do">
						<EmptyState
							kind="search"
							sentence="No transactions match these filters."
							hint="Try a wider month, or clear the search."
							action={{ href: "/transactions", label: "Clear filters" }}
						/>
					</State>
					<State label="Nothing to do: no button">
						<EmptyState
							kind="done"
							sentence="Every transaction has a category."
							hint="New ones appear here as they come in."
						/>
					</State>
					<State label="One thing to start: the screen's own button (decision 55)">
						<EmptyState
							kind="add"
							sentence="No banks linked yet."
							hint="Link your bank to see balances and net worth here. Tally can only read them; it can't move money."
						>
							<Button type="button">Link a bank</Button>
						</EmptyState>
					</State>
				</div>
			</Specimen>
			<Specimen
				id="band"
				title="Band"
				tier="visual"
				components={["Band"]}
				sentence="The one tinted row per screen that links to the thing to do next, with an optional quiet second line. Both open the demo's real list of transactions that need a category."
			>
				<State label="One line">
					<div class="max-w-xl">
						<Band href={BAND.href}>{BAND.text}</Band>
					</div>
				</State>
				<State label="With a second line, as on Home (decision 50)">
					<div class="max-w-xl">
						<Band href={BAND.href} detail={HOME_TOP.band.detail}>
							{BAND.text}
						</Band>
					</div>
				</State>
			</Specimen>
		</Group>
	);
}

const REVIEW_TODAY = "2026-10-11";

// The review screen's items, as the queue hands them to the components (#195): one of each kind.
const reviewItems = {
	income: {
		kind: "income",
		id: "income-1",
		transactionId: 1,
		date: "2026-10-02",
		amountCents: -250000,
		bankText: "VENMO PAYMENT",
		merchantKey: "VENMO",
		merchant: "Venmo",
		label: "Venmo",
		sure: 52,
		categoryId: null,
		category: null,
	},
	transfer: {
		kind: "transfer",
		id: "transfer-2",
		transactionId: 2,
		date: "2026-10-02",
		amountCents: 20000,
		bankText: "CHASE CARD PAYMENT",
		merchantKey: "CHASE CARD PAYMENT",
		merchant: "Chase card payment",
		label: "Chase card payment",
		sure: 50,
		categoryId: null,
		category: null,
	},
	category: {
		kind: "category",
		id: "category-3",
		transactionId: 3,
		date: "2026-10-02",
		amountCents: 2300,
		bankText: "SQ *LUPITAS TAQ 2210",
		merchantKey: "SQ *LUPITAS TAQ 2210",
		merchant: "Lupita's Taqueria",
		label: "Lupita's Taqueria",
		sure: 64,
		categoryId: 2,
		category: "Eating Out",
	},
	newCategory: {
		kind: "new_category",
		id: "new-4",
		suggestionId: 4,
		name: "Pet Care",
		existing: null,
		archived: false,
		date: "2026-10-02",
		rows: [
			{
				transactionId: 5,
				date: "2026-10-02",
				amountCents: 4500,
				merchantKey: "CHEWY.COM 1",
				merchant: "Chewy",
				label: "Chewy",
			},
			{
				transactionId: 6,
				date: "2026-09-30",
				amountCents: 3100,
				merchantKey: "PETSMART 22",
				merchant: "Petsmart",
				label: "Petsmart",
			},
			{
				transactionId: 7,
				date: "2026-09-28",
				amountCents: 8900,
				merchantKey: "BANFIELD 5",
				merchant: "Banfield",
				label: "Banfield",
			},
		],
		stores: [
			{ merchantKey: "CHEWY.COM 1", merchant: "Chewy" },
			{ merchantKey: "PETSMART 22", merchant: "Petsmart" },
			{ merchantKey: "BANFIELD 5", merchant: "Banfield" },
		],
	},
	name: {
		kind: "name",
		id: "name-8",
		rowId: 8,
		merchantKey: "BLUE BOTTLE COF",
		date: "2026-10-02",
		totalCents: 1950,
		review: {
			key: "BLUE BOTTLE COF",
			id: 8,
			bankText: "SQ *BLUE BOTTLE COF 0412",
			tidied: "Blue bottle cof 0412",
			names: ["Blue Bottle Coffee"],
			source: "tally",
			count: 3,
			owned: 0,
		},
	},
} satisfies Record<string, SuggestionItem>;

const reviewCategories = [
	{ id: 2, name: "Eating Out" },
	{ id: 1, name: "Groceries" },
	{ id: 3, name: "Gas" },
];

// The Maybe card's three answers (decision 156), drawn with the Audible example and fake data.
const audibleItem: SuggestionItem = {
	kind: "category",
	id: "category-9",
	transactionId: 9,
	date: "2026-10-02",
	amountCents: 1499,
	bankText: "AUDIBLE*TE3E10I7 WA",
	merchantKey: "AUDIBLE*TE3E10I7 WA",
	merchant: "Audible",
	label: "Audible",
	sure: 58,
	categoryId: 4,
	category: "Entertainment",
};

const audibleCategories = [
	{ id: 2, name: "Eating Out" },
	{ id: 4, name: "Entertainment" },
	{ id: 1, name: "Groceries" },
	{ id: 3, name: "Gas" },
];

/** The LookupLine specimen's use spec (P146 B, #988). */
const LOOKUP_LINE_SPEC: UseSpecText = {
	purpose:
		"Show the line Tally looked a store up for, under a Maybe guess it helped make, and let the person drop that store's line for good with one press.",
	affordance:
		"Under Tally's guess, a row of its own: a small search icon and “From the web: …”. Under that row, a quiet “Don't use this”, underlined, with 44px of height. The store's name is in its accessible name, not on screen.",
	states:
		"Shown only under a guess that was made with the line, while the lookup switch is on and Categories and Income are on. Hidden, not dropped, while any of them is off, so the line comes back when they are turned on. Gone after a press: the row becomes an ordinary Maybe with no line.",
	feedback:
		"A press answers with one toast and one announce, the same sentence: “Tally won't use the web for {store} again.” There is no confirmation and no Undo. A press that the rule refuses shows its sentence as an info toast instead.",
	input:
		"Touch: the button is 44px tall. Keyboard: Tab reaches it after Why? and before Yes. Screen reader: the button reads “Don't use this for {store}”, and the line is words, not colour.",
	motion: "None added. Reduced motion changes nothing.",
	edges:
		"An 80-character line wraps inside its row and never clips. The button keeps the app's focus ring. With no script, the card's button posts its own form, and the edit panel's button posts to its own address.",
	words:
		"“From the web:” · “Don't use this” · “Tally won't use the web for {store} again.” · “That line is already gone.” · “That guess has changed, so nothing was dropped.”",
};

export function SuggestionsReview() {
	// SAFETY: each review item cast here is one of reviewItems above, and reviewItems.newCategory is the new_category item the Extract names.
	return (
		<Group id="suggestions-review" title="Suggestions review">
			<Specimen
				id="suggestion-cards"
				title="SuggestionCard and MaybeQuestion"
				tier="visual"
				components={[
					"SuggestionCard",
					"MaybeQuestion",
					"Button",
					"Chip",
					"NameChoices",
					"WhyLink",
					"Icon",
				]}
				sentence="One item on Settings' Suggestions screen, one question at a time: its name in the serif (a name given to that one transaction, else the store's) with its bank text, amount and day; the dashed Maybe tag as the question, Tally's guess with a Why?; Yes as the full-width primary; Something else opening in place with no script, open again when its answer is refused; No on income, a transfer or a new category; a quiet Skip. A name Tally guessed says so with the sparkles icon, and a name the bank sent says From your bank. A new category ticks each purchase."
			>
				<div hx-disable class="grid gap-8 md:grid-cols-2">
					{[
						reviewItems.income,
						reviewItems.transfer,
						reviewItems.category,
						reviewItems.newCategory,
						reviewItems.name,
					].map((item) => (
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={item as SuggestionItem}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=income-1"
								categories={reviewCategories}
							/>
						</div>
					))}
					<State label="An archived category has this name: Yes, restore Pet Care">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={{
									...(reviewItems.newCategory as Extract<
										SuggestionItem,
										{ kind: "new_category" }
									>),
									existing: "Pet Care",
									archived: true,
								}}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=income-1"
								categories={reviewCategories}
							/>
						</div>
					</State>
					<State label="The family already has this category: Yes, add to Pet Care">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={{
									...(reviewItems.newCategory as Extract<
										SuggestionItem,
										{ kind: "new_category" }
									>),
									existing: "Pet Care",
								}}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=income-1"
								categories={reviewCategories}
							/>
						</div>
					</State>
				</div>
			</Specimen>
			<Specimen
				id="lookup-line"
				title="LookupLine"
				tier="visual"
				components={["LookupLine", "Button", "Icon"]}
				sentence="The store lookup's line under a Maybe guess Tally made with it: its own row with a small search icon and “From the web: …”, and a quiet “Don't use this” on the row below, named for its store (P146 B, decision 244). It shows only under a guess asked with the line while the switch is on."
			>
				<State label="A short line: La Coop">
					<div class="max-w-md" hx-disable>
						<LookupLine
							line="Coffee shop in Arlington, VA"
							store="La Coop"
							button={{ type: "button" }}
						/>
					</div>
				</State>
				<State label="An 80-character line: Maple Street Hardware (it wraps at 390 and never clips)">
					<div class="max-w-md" hx-disable>
						<LookupLine
							line="Independent hardware store and garden store in Takoma Park, Maryland, since 1946"
							store="Maple Street Hardware"
							button={{ type: "button" }}
						/>
					</div>
				</State>
				<State label="In the card: Tally's guess with its line, above Yes">
					<div class="max-w-md" hx-disable>
						<SuggestionCard
							action="/settings/suggestions"
							item={
								{
									...reviewItems.category,
									merchant: "La Coop",
									label: "La Coop",
									lookupLine: "Coffee shop in Arlington, VA",
								} as SuggestionItem
							}
							today={REVIEW_TODAY}
							skipHref="/settings/suggestions?skip=income-1"
							categories={reviewCategories}
						/>
					</div>
				</State>
				<State label="In the edit panel: Tally's guess, then its line, then the button that posts to its own address">
					<div class="max-w-md" hx-disable>
						<p class="text-sm text-muted">Tally's guess · 88% sure</p>
						<LookupLine
							line="Coffee shop in Arlington, VA"
							store="La Coop"
							button={{
								formaction: "/transactions/901/lookup-line/dont-use",
								formmethod: "post",
								formnovalidate: true,
								type: "button",
							}}
						/>
					</div>
				</State>
				<UseSpec spec={LOOKUP_LINE_SPEC} />
			</Specimen>
			<Specimen
				id="suggestion-maybe-answers"
				title="A Maybe card's three answers"
				tier="visual"
				components={[
					"SuggestionCard",
					"NewCategoryRow",
					"ExistingCategoryRow",
					"NewCategoryLoader",
					"SelectField",
					"TextInput",
					"Button",
					"Icon",
				]}
				sentence="A category guess with its three answers in order, and each one does one thing. Yes files the guess. The dashed row says what Tally suggests: when the name is one of the family's categories it is one tap, “Put it in” that category, with no name field; when it is a new name the row opens in place with the name editable, its field labelled “New category name”, and Create and next makes it. Something else chooses one of the family's categories, and when the card has no new row (an existing category, the guess itself, or no name) it also has “Or make a new category”, so a card has one place to make a category. A name typed in both, or a category and a name, saves nothing and asks for one. At the 50-category limit the create is refused in words and Something else stays open."
			>
				<div hx-disable class="grid gap-8 md:grid-cols-2">
					<div class="max-w-md">
						<SuggestionCard
							action="/settings/suggestions"
							item={audibleItem}
							today={REVIEW_TODAY}
							skipHref="/settings/suggestions?skip=category-9"
							categories={audibleCategories}
							suggestedName="Books & audio"
							fieldId="maybe-answers-closed"
						/>
					</div>
					<State label="The row open with the name editable: Create and next makes it">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={audibleItem}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=category-9"
								categories={audibleCategories}
								suggestedName="Books & audio"
								values={{ newName: "Books & audio" }}
								fieldId="maybe-answers-open"
							/>
						</div>
					</State>
					<State label="An existing category: one tap, Put it in Groceries, files the purchase in it; Something else chooses another or makes one">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={audibleItem}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=category-9"
								categories={audibleCategories}
								suggestedName="Groceries"
								values={{ elseName: "" }}
								fieldId="maybe-answers-existing"
							/>
						</div>
					</State>
					<State label="At 50 categories: the create is refused in words, and Something else is open">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={audibleItem}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=category-9"
								categories={audibleCategories}
								suggestedName="Books & audio"
								values={{ newName: "Books & audio" }}
								error="Tally has room for 50 categories. Archive one to add another. Add it to an existing category instead."
								fieldId="maybe-answers-limit"
							/>
						</div>
					</State>
					<State label="No name for this store: no dashed row, and Something else opens with its field for a new category">
						<div class="max-w-md">
							<SuggestionCard
								action="/settings/suggestions"
								item={audibleItem}
								today={REVIEW_TODAY}
								skipHref="/settings/suggestions?skip=category-9"
								categories={audibleCategories}
								values={{ elseName: "" }}
								fieldId="maybe-answers-none"
							/>
						</div>
					</State>
				</div>
			</Specimen>
			<Specimen
				id="suggestion-ask"
				title="AskFirst"
				tier="visual"
				components={["AskFirst", "Button", "Icon"]}
				sentence="The question after a No on income, a transfer or a new category: nothing is kept until Yes, and Not now moves on. The muted check says what the No decided."
			>
				<div hx-disable class="grid gap-8 md:grid-cols-2">
					<div class="max-w-md">
						<AskFirst
							action="/settings/suggestions"
							kind="income"
							id="income-1"
							stores={[{ merchantKey: "VENMO", label: "Venmo" }]}
							check="Not counted as income"
						/>
					</div>
					<div class="max-w-md">
						<AskFirst
							action="/settings/suggestions"
							kind="new_category"
							id="new-4"
							name="Pet Care"
							stores={[
								{ merchantKey: "CHEWY.COM 1", label: "Chewy" },
								{ merchantKey: "PETSMART 22", label: "Petsmart" },
								{ merchantKey: "BANFIELD 5", label: "Banfield" },
							]}
						/>
					</div>
				</div>
			</Specimen>
			<Specimen
				id="never-suggest-list"
				title="NeverSuggestList"
				tier="visual"
				components={["NeverSuggestList", "EmptyState", "Button"]}
				sentence="Settings' Never suggest list under Tally's rules: one line per No the family said Yes to, the day of it, and a terracotta Remove that names the line. Empty, it says Tally hasn't been told No yet."
			>
				<div hx-disable class="grid gap-8 md:grid-cols-2">
					<NeverSuggestList
						rules={[
							{
								id: 1,
								merchantKey: "VENMO",
								merchant: "Venmo",
								kind: "income",
								decidedOn: "2026-10-03",
							},
							{
								id: 2,
								merchantKey: "CHEWY.COM 1",
								merchant: "Chewy",
								kind: "new_category",
								decidedOn: "2026-10-09",
							},
						]}
						today="2026-10-10"
						target="never-suggest-list"
					/>
					<NeverSuggestList
						rules={[] satisfies NeverSuggestRule[]}
						today="2026-10-10"
						target="never-suggest-list"
					/>
				</div>
			</Specimen>
		</Group>
	);
}

export function Categorization() {
	return (
		<Group id="categorization" title="Categorization">
			<Specimen
				id="rule-offer"
				title="RuleOffer"
				tier="visual"
				components={["RuleOffer", "GroupRuleOffer", "Button", "Icon"]}
				sentence="After a person picks one category for a merchant three times, ask whether Tally should use that category next time. After Organize saves a store, the same question appears in place of the store, with no count (#353)."
			>
				<State label="Edit panel and list: after the third pick, the question over the list, with its count">
					<div inert class="max-w-xl">
						<RuleOffer
							id="rule-offer-sample-title"
							value={{
								merchantKey: "COSTCO",
								merchant: "Costco",
								categoryId: 1,
								category: "Groceries",
								count: 3,
								back: "/transactions",
								transactionId: 1,
							}}
						/>
					</div>
				</State>
				<State label="Organize: after Save and next, in place of the store, with Not now and Yes; Yes makes the rule for every merchant of the group">
					<div inert class="max-w-xl">
						<GroupRuleOffer
							id="group-rule-offer-sample-title"
							value={{
								store: 1,
								merchant: "Costco",
								categoryId: 1,
								category: "Groceries",
							}}
							action="/transactions/organize/rule"
						/>
					</div>
				</State>
			</Specimen>
			<p class="mt-4 text-muted">
				Use: the question follows every matching save until the merchant has a
				rule. Not now closes it without saving a rule; Yes applies the existing
				merchant rule behavior. Organize's question is asked after each save
				unless every merchant of the group already has that rule; Not now moves
				on to the next store with no rule, and Yes makes the rule on each
				merchant of the group. All answers use server forms, and every swap is
				announced.
			</p>
		</Group>
	);
}

const LIKELY_SPEC: UseSpecText = {
	purpose:
		"After a new category is made, offer the other transactions that might belong in it, so one choice files them together.",
	affordance:
		"Each row shows a tick and its reason under it; the Add button names the category and how many it will file.",
	states:
		"Ticked and unticked rows, the Add count with several or none ticked, and Not now apply; nothing else changes the panel.",
	feedback:
		"A tick redraws only the Add count, so the number follows the ticks; Add moves the ticked rows and the list says how many it set; Not now leaves all of them.",
	input:
		"Each row's tick is a keyboard-reachable checkbox named by the transaction; Add and Not now are 44px tall; the heading takes focus when the panel opens.",
	motion:
		"The sheet rises as any sheet does and stays still under reduced motion; the count changes without animation.",
	edges:
		"Only the ticked rows that are still offered move, so a row changed elsewhere is left alone; with none ticked, Add is disabled and reads Add to the category.",
	words:
		"Reasons are plain facts (Same merchant as Sep 14, $189.00) or Tally's guess with a Why? link; the panel never names the sorting engine.",
};

// The ledger form's four pieces (P72 A, decisions 75, 79 and 80; spec §8.7): each one's use spec, with
// the words it uses, for sign-off beside its specimen.
const LEDGER_FIELD_SPEC: UseSpecText = {
	purpose:
		"Take one typed thing in a form, a name or a plain amount, with nothing around it but a line, so the form reads like a ledger page.",
	affordance:
		"A small muted label above, then the text on a bottom rule in the muted token (a 3:1 edge that marks where to type), with no box. The big variant, for an amount, puts a muted $ before serif 4xl tabular figures: the one big thing on its sheet.",
	states:
		"Empty: the label and the line. Filled: the text on the line. Focus: the accent ring around the line. Error: the line turns brick, the field shakes once, and the reason is under it in words, in role=alert. Hover, disabled and loading: not used; the form's Save carries the busy state.",
	feedback:
		"What's typed shows on the line. A refused save draws the form again with the error under the field and focus in it, so a screen reader hears the field and why.",
	input:
		"Touch: the field is at least 44px tall (56px for the big one) and its label is tied to it. Keyboard: Tab reaches it; nothing else is special. Screen reader: the label names it, aria-describedby reads its hint and error, and aria-invalid marks an error. The amount uses inputmode=decimal, so a phone shows a number pad.",
	motion:
		"Only the error's shake, FormField's field-shake (#69); reduced motion turns it off. The focus ring appears at once.",
	edges:
		"A long value scrolls inside the line. The $ is hidden from screen readers, since the label says it's an amount. Without JavaScript it is a plain field in a form that posts.",
	words:
		"The label is a noun (Amount, Name, Where). A hint says what Tally does with it. An error says what to change, in the server's own words.",
};

const DUE_ROW_SPEC: UseSpecText = {
	purpose:
		"Say when a bill is due as one sentence of pickers, so there's nothing to type or parse.",
	affordance:
		"A sentence with native pickers on muted lines: “Due on the 1st every month”. Weekly reads “Due on Fridays every week”, every two weeks “Due on [a date] every two weeks”, quarterly “Due on the 15th every quarter” with “starting in January” under it, and yearly “Due on the 14th every year” with “in March” under it.",
	states:
		"One per frequency: the form carries every picker and CSS shows only the chosen frequency's. Focus: each picker's ring. Error: the form's error line under the sentence, in role=alert. Hover, disabled and loading: not used.",
	feedback:
		"Choosing how often swaps which pickers show, at once, with no request. The choice posts with the form.",
	input:
		"Touch: each picker is at least 44px tall and opens the phone's own wheel or calendar. Keyboard: Tab goes through the shown pickers in reading order; hidden ones are out of the Tab order. Screen reader: a group named “When it's due”, and each picker named by what it picks.",
	motion: "None: the pickers swap at once.",
	edges:
		"On a narrow phone the sentence wraps between pickers, never inside one. Hidden pickers still post, and the server reads only the chosen frequency's. It uses no JavaScript, so nothing changes without it.",
	words:
		"“Due on the”, ordinal days (1st, 22nd), weekdays as plurals (Fridays), “every month”, “every week”, “every two weeks”, “every quarter”, “every year”, “starting in”, “in”.",
};

// The category grid's use spec (P120 B, #498): every line answered before the owner signs it off.
const CATEGORY_GRID_SPEC: UseSpecText = {
	purpose:
		"Let a person pick one category from all of them at once, in two even columns, so the choices scan in one pass. The edit panel and Organize's Set category sheet show the same grid.",
	affordance:
		"Each choice is a pill with its category's icon and name. The chosen one is ink-ringed and checked. The columns are equal, so the choices form two straight columns rather than a ragged row.",
	states:
		"Rest: every choice unchecked. Checked: one choice, ink with its check. Tally's guess: a dashed pill with “· Suggested” in muted words, the grid's first cell, unchecked until a person chooses it. New category: terracotta words with a plus, always last in the edit panel and never in Organize's sheet; choosing it opens the name field under the grid. Focus: the focus-visible ring on the focused pill. Disabled: inside a disabled fieldset (a linked refund's locked category) every pill fades to 40% with a not-allowed cursor. Loading, done and error: not applicable; the form's Save carries them.",
	feedback:
		"A chosen pill checks at once. New category opens its name field. Nothing is saved until the panel's or the sheet's Save, and that save's toast and announcement say what was set.",
	input:
		"Touch: every pill is 44px or more. Keyboard: Tab reaches the group, the arrow keys move between the choices and Space checks one, since the pills are one radio group. Screen reader: the group is named by its legend, Category; each pill reads its category's name, then checked or not checked.",
	motion:
		"None of its own. A check and the name field's opening take the confirmation and rising tokens, and reduced motion shows the end state at once.",
	edges:
		"Five, twelve or fifty categories (decision 37): the grid stays two columns and grows downward. A long name wraps inside its column and never widens it. With no JavaScript every choice works, since the grid is plain radios; the name field shows wherever the browser can't tell when New category is chosen.",
	words:
		"Each choice is the category's own name. The last choice is exactly “New category”. The group's legend is “Category”. A guess reads “{name} · Suggested”, and its line under the legend reads “Tally's guess · 72% sure”.",
};

const FOLDED_ROW_SPEC: UseSpecText = {
	purpose:
		"Keep a choice that's usually settled, like a bill's category or the bank's text it matches, out of the way until someone wants to change it.",
	affordance:
		"A row at least 48px tall under a rule: its name in muted words, what it holds at the right (a category's icon and name) or under its name when long, and a chevron that turns when it opens.",
	states:
		"Closed: the name, what it holds and the chevron. Open: the chevron turned and the controls under the row. Error: it opens itself and the field inside shows the error. Focus: the ring on the row. Hover, disabled and loading: not used.",
	feedback:
		"Tapping the row opens it in place, and tapping it again closes it. What it shows is what was saved or posted; after a new pick, the controls inside show the choice until the form is drawn again.",
	input:
		"Touch: the whole row is the target. Keyboard: Tab reaches the row, and Enter or Space opens and closes it. Screen reader: a disclosure that says whether it's expanded, named by its words.",
	motion:
		"The chevron turns in 150 ms; reduced motion turns it at once. What's inside appears at once.",
	edges:
		"Closed, its controls still post with the form. A long value sits under the name on one line, cut with an ellipsis, and shows in full inside. It is a native details element, so it works without JavaScript.",
	words:
		"The row's name is its field's (Category, Match payments from). An empty one says so in words, such as “None yet”, with a line saying how it gets filled.",
};

// The sheet's footer is drawn as the SavingsGoalSheet is (Visual: its Save posts, which the catalog's
// CSP refuses, and its Cancel is a link), so its use spec is the same eight answers without the
// interactive tier.
const SHEET_FOOTER_SPEC: UseSpecText = {
	purpose:
		"Keep a sheet's Cancel and its one main action on screen however long the form is, so a phone never scrolls to reach Save.",
	affordance:
		"Cancel (secondary) and the primary side by side, each half the width and 44px tall, under a rule at the bottom of the sheet. The form above it scrolls; the footer doesn't.",
	states:
		"Rest. Busy: the primary shows its busy label and is off while the form posts, as Save does today. The form names it by id in its hx-indicator and hx-disabled-elt, since the button sits outside the form. Focus: each button's ring. Hover: the buttons' own.",
	feedback:
		"Cancel closes the sheet the way the backdrop does, with focus back on the row it came from. The primary posts the form, and the sheet answers as it does today (a toast and an announcement, or the error in the form).",
	input:
		"Touch: both are 44px tall and half the sheet wide. Keyboard: the Tab order is the form's fields, then Cancel, then the primary. Screen reader: two buttons named by their words; the primary belongs to the form through its form attribute.",
	motion: "None of its own: it arrives with the sheet.",
	edges:
		"The sheet grows with its form up to its usual height (90% of a phone's screen, leaving room for the toasts), then the middle scrolls; the footer keeps the bottom safe-area padding. A sheet without a footer is drawn exactly as before. Without JavaScript, Cancel is a link and the primary posts the form.",
	words: "Cancel, and the main action's verb: Save, Add, Send.",
};

// The money input's use spec (#80, decision 117): the eight questions DESIGN.md asks of an interactive component.

const LEDGER_CATEGORY_NAMES = [
	"Groceries",
	"Eating Out",
	"Gas",
	"Kids",
	"Household",
	"Car",
	"Rent",
	"Utilities",
	"Subscriptions",
	"Shopping",
	"Personal Care",
	"Health",
	"Entertainment",
	"Date Night",
	"Donations",
	"Clothing",
	"Pets",
	"Gifts",
	"Travel",
	"Phone",
	"Internet",
	"Insurance",
	"Medical",
	"Dentist",
	"Pharmacy",
	"School",
	"Books",
	"Hobbies",
	"Sports",
	"Music",
	"Movies",
	"Coffee",
	"Takeout",
	"Parking",
	"Transit",
	"Tolls",
	"Laundry",
	"Repairs",
	"Garden",
	"Furniture",
	"Toys",
	"Birthdays",
	"Holidays",
	"Charity",
	"Savings",
	"Fees",
	"Taxes",
	"Vacation",
	"Office",
	"Other",
];

const LEDGER_ICONS = [
	"groceries",
	"eating-out",
	"gas",
	"kids",
	"household",
	"car",
	"rent",
	"utilities",
	"shopping",
	"health",
	"entertainment",
	"donations",
	"tag",
	"bank",
];

const LEDGER_CATEGORIES = LEDGER_CATEGORY_NAMES.map((name, i) => ({
	name,
	icon: LEDGER_ICONS[i % LEDGER_ICONS.length] ?? "tag",
	color: CATEGORY_COLORS[i % CATEGORY_COLORS.length] ?? "cat-blue",
}));

const LEDGER_EATING_OUT = LEDGER_CATEGORIES[1] ?? LEDGER_CATEGORIES[0];
export const LEDGER_GROCERIES = LEDGER_CATEGORIES[0];

/** Six categories with ids, for the category grid and the edit panel's category row (P120 B). */
const GRID_CATEGORIES = LEDGER_CATEGORIES.slice(0, 6).map((c, i) => ({
	...c,
	id: i + 1,
}));

/** Tally picked Groceries for Trader Joe's (92% sure): the folded category row shows that. */
const PICKED_GROCERIES = (
	<>
		<CategoryIcon
			icon={GRID_CATEGORIES[0]?.icon ?? "tag"}
			color={GRID_CATEGORIES[0]?.color ?? "cat-blue"}
		/>
		<span class="truncate text-lg">{GRID_CATEGORIES[0]?.name}</span>
	</>
);

export const LEDGER_BANK_TEXT = "CITY WATER AUTOPAY 0093 REF";

/** A category as a row shows it: its icon and name, so the row says what's chosen. */
export function LedgerChoice({
	category,
}: {
	category?: (typeof LEDGER_CATEGORIES)[number];
}) {
	if (!category) return null;

	return (
		<>
			<CategoryIcon icon={category.icon} color={category.color} />
			<span class="truncate text-lg">{category.name}</span>
		</>
	);
}

/** The categories as the real Chip radios, the way a ledger form's Category row holds them. */
export function LedgerChips({
	name,
	selected,
	categories = LEDGER_CATEGORIES,
}: {
	name: string;
	selected: string;
	categories?: (typeof LEDGER_CATEGORIES)[number][];
}) {
	return (
		<fieldset class="pb-3">
			<legend class="sr-only">Category</legend>
			<div class="flex flex-wrap gap-2">
				{categories.map((c) => (
					<Chip
						type="radio"
						name={name}
						value={c.name}
						checked={c.name === selected}
						icon={<CategoryIcon icon={c.icon} color={c.color} />}
					>
						{c.name}
					</Chip>
				))}
			</div>
		</fieldset>
	);
}

/**
 * The quiet ledger form's four pieces (P72 A, decisions 75, 79 and 80), each in its states with its
 * use spec, then the ledger sheet they make: Cancel and the one primary pinned under the scrolling
 * middle (gap E8). The sheet is its own page, linked here.
 */
export function LedgerForm() {
	return (
		<Group id="ledger-form" title="Ledger form">
			<p class="mt-2 max-w-prose text-muted">
				One column of small muted labels over ledger lines, the amount as the
				one big thing, a due date as one sentence of pickers, and settled
				choices folded into rows that open in place. On a sheet, Cancel and the
				one primary stay pinned under the middle, which scrolls.
			</p>
			<p class="mt-3">
				<Button kind="text" href="/design-system/ledger-sheet">
					Open the ledger sheet
				</Button>
			</p>
			<Specimen
				id="ledger-field"
				title="LedgerField"
				tier="interactive"
				components={["LedgerField"]}
				sentence="A labeled field on a bottom rule with no box, with a big variant for an amount and its error in words."
			>
				<State label="Rest">
					<LedgerField
						id="ledger-field-rest"
						name="ledger-field-rest"
						label="Name"
						value=""
						hint="The name you'll see on the bill."
					/>
				</State>
				<State label="Filled">
					<LedgerField
						id="ledger-field-filled"
						name="ledger-field-filled"
						label="Name"
						value="City Water"
					/>
				</State>
				<State label="Big amount, with its $ and cents">
					<LedgerField
						id="ledger-field-amount"
						name="ledger-field-amount"
						label="Amount"
						value="1500.00"
						big
						prefix="$"
						inputmode="decimal"
					/>
				</State>
				<State label="Error">
					<LedgerField
						id="ledger-field-error"
						name="ledger-field-error"
						label="Name"
						value=""
						error="Enter a name for the bill."
					/>
				</State>
				<UseSpec spec={LEDGER_FIELD_SPEC} />
			</Specimen>
			<Specimen
				id="due-row"
				title="DueRow"
				tier="interactive"
				components={["DueRow"]}
				sentence="When a bill is due, as one sentence of native pickers: the form carries every frequency's and shows the chosen one's."
			>
				<State label="Monthly: Due on the 1st every month">
					<DueRow frequency="monthly" dueDay={1} />
				</State>
				<State label="Weekly: Due on Fridays every week">
					<DueRow frequency="weekly" dueDay={5} />
				</State>
				<State label="Every two weeks: Due on a date, every two weeks">
					<DueRow frequency="biweekly" dueDay={1} anchorDate="2026-10-03" />
				</State>
				<State label="Quarterly: Due on the 15th every quarter, starting in January">
					<DueRow frequency="quarterly" dueDay={15} anchorMonth={1} />
				</State>
				<State label="Yearly: Due on the 14th every year, in March">
					<DueRow frequency="yearly" dueDay={14} anchorMonth={3} />
				</State>
				<UseSpec spec={DUE_ROW_SPEC} />
			</Specimen>
			<Specimen
				id="folded-row"
				title="FoldedRow"
				tier="interactive"
				components={["FoldedRow"]}
				sentence="A settled choice folded into a row under a rule: its name, what it holds, and a chevron that turns when it opens in place."
			>
				<State label="Closed, with a category">
					<FoldedRow
						label="Category"
						value={<LedgerChoice category={LEDGER_EATING_OUT} />}
					>
						<LedgerChips
							name="ledger-folded-closed"
							selected={LEDGER_EATING_OUT?.name ?? ""}
							categories={LEDGER_CATEGORIES.slice(0, 8)}
						/>
					</FoldedRow>
				</State>
				<State label="Closed, with a long bank text under its name">
					<FoldedRow label="Match payments from" sub={LEDGER_BANK_TEXT}>
						<LedgerField
							id="ledger-folded-match"
							name="ledger-folded-match"
							label="Match payments from"
							hideLabel
							value={LEDGER_BANK_TEXT}
							hint="How your bank writes it. Tally uses it to match payments to this bill."
						/>
					</FoldedRow>
				</State>
				<State label="Open, with Category to choose">
					<FoldedRow
						label="Category"
						open
						value={<LedgerChoice category={LEDGER_GROCERIES} />}
					>
						<LedgerChips
							name="ledger-folded-open"
							selected={LEDGER_GROCERIES?.name ?? ""}
							categories={LEDGER_CATEGORIES.slice(0, 8)}
						/>
					</FoldedRow>
				</State>
				<State label="Closed, a category Tally picked: its source under the name, and the choice at the right (P120 B's category row)">
					<FoldedRow
						label="Category"
						sub="Picked by Tally · 92% sure"
						value={PICKED_GROCERIES}
					>
						<CategoryGrid
							name="ds-folded-picked"
							categories={GRID_CATEGORIES}
							checkedId={1}
							tallyId={1}
							newCategory
						/>
					</FoldedRow>
				</State>
				<State label="Open in place, with the grid and the rule row (tap Category to fold it again)">
					<FoldedRow
						label="Category"
						sub="Picked by Tally · 92% sure"
						value={PICKED_GROCERIES}
						open
					>
						<CategoryGrid
							name="ds-folded-open"
							categories={GRID_CATEGORIES}
							checkedId={1}
							tallyId={1}
							newCategory
						/>
					</FoldedRow>
				</State>
				<UseSpec spec={FOLDED_ROW_SPEC} />
			</Specimen>
			<Specimen
				id="category-grid"
				title="CategoryGrid"
				tier="interactive"
				components={["CategoryGrid"]}
				sentence="The category choices in two equal columns, New category last, shared by the edit panel and Organize's Set category sheet (P120 B, #498)."
			>
				<State label="Open, for a transaction that needs a category: two columns, New category last">
					<CategoryGrid
						name="ds-grid-open"
						categories={GRID_CATEGORIES}
						newCategory
					/>
				</State>
				<State label="With Tally's guess as the first cell, and Groceries chosen (tap one: it checks here)">
					<CategoryGrid
						name="ds-grid-guess"
						categories={GRID_CATEGORIES}
						checkedId={1}
						newCategory
						leading={
							<SuggestedCategoryChip
								name="Pet Care"
								groupName="ds-grid-guess"
								value="3"
								sure={72}
								transactionId={3}
							/>
						}
					/>
				</State>
				<State label="Organize's Set category sheet: no New category, and the first choice is required">
					<CategoryGrid
						name="ds-grid-organize"
						categories={GRID_CATEGORIES}
						required
					/>
				</State>
				<UseSpec spec={CATEGORY_GRID_SPEC} />
			</Specimen>
			<Specimen
				id="edit-panel-category"
				title="Edit panel: the category leads"
				tier="visual"
				components={["CategoryGrid", "FoldedRow", "MerchantRuleTick", "Switch"]}
				sentence="The edit panel's head and category, both B states (P120 B, decision 111): the name is the one headline, the category leads, and a category Tally needs is open while one Tally picked folds to a row that opens in place. Exclude and Count as income are switches."
			>
				<State label="Local Bakery needs a category: open, New category last, the rule row after the choices">
					<div class="flex max-w-xl flex-col gap-4">
						<div class="flex flex-col gap-1">
							<h3 class="font-serif text-3xl font-semibold tracking-tight">
								Local Bakery
							</h3>
							<p class="text-muted">
								<span class="text-lg font-semibold text-ink">
									{formatCents(1200)}
								</span>{" "}
								· Today · Credit card ••9012
							</p>
							<p class="text-sm text-muted">SQ *LOCAL BAKERY 4432</p>
						</div>
						<fieldset class="group/category flex flex-col gap-2">
							<legend class="text-base text-ink">Category</legend>
							<p class="text-sm text-muted">Tally's guess · 62% sure</p>
							<CategoryGrid
								name="ds-panel-open"
								categories={GRID_CATEGORIES}
								newCategory
							/>
						</fieldset>
						<MerchantRuleTick
							id="ds-panel-open-rule"
							merchant="Local Bakery"
							checked={false}
						/>
						<Switch
							id="ds-panel-open-exclude"
							name="ds-panel-open-exclude"
							value="1"
							label="Exclude from budget"
							hint="It won't count in Spent or any budget."
						/>
					</div>
				</State>
				<State label="Trader Joe's, picked by Tally: its category is one row, closed (tap it to open)">
					<div class="flex max-w-xl flex-col gap-4">
						<div class="flex flex-col gap-1">
							<h3 class="font-serif text-3xl font-semibold tracking-tight">
								Trader Joe's
							</h3>
							<p class="text-muted">
								<span class="text-lg font-semibold text-ink">
									{formatCents(6410)}
								</span>{" "}
								· Today · Credit card ••9012
							</p>
						</div>
						<FoldedRow
							label="Category"
							sub="Picked by Tally · 92% sure"
							value={PICKED_GROCERIES}
						>
							<CategoryGrid
								name="ds-panel-folded"
								categories={GRID_CATEGORIES}
								checkedId={1}
								tallyId={1}
								newCategory
							/>
							<MerchantRuleTick
								id="ds-panel-folded-rule"
								merchant="Trader Joe's"
								checked={false}
							/>
						</FoldedRow>
					</div>
				</State>
				<State label="Trader Joe's, opened in place: the same grid and rule row, Groceries checked">
					<div class="flex max-w-xl flex-col gap-4">
						<FoldedRow
							label="Category"
							sub="Picked by Tally · 92% sure"
							value={PICKED_GROCERIES}
							open
						>
							<CategoryGrid
								name="ds-panel-opened"
								categories={GRID_CATEGORIES}
								checkedId={1}
								tallyId={1}
								newCategory
							/>
							<MerchantRuleTick
								id="ds-panel-opened-rule"
								merchant="Trader Joe's"
								checked={false}
							/>
						</FoldedRow>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="sheet-footer"
				title="SheetFooter"
				tier="visual"
				components={["SheetFooter"]}
				sentence="A sheet's pinned footer: Cancel and the one primary side by side, under a rule, outside the part of the sheet that scrolls."
			>
				<State label="Rest, inside a sheet drawn as the savings sheet is">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<SheetFooter>
							<SheetCancel href="/design-system/ledger-sheet" />
							<SheetPrimary id="ledger-footer-save" form="ledger-footer-form">
								Save
							</SheetPrimary>
						</SheetFooter>
					</div>
				</State>
				<UseSpec spec={SHEET_FOOTER_SPEC} />
			</Specimen>
		</Group>
	);
}

/** A new family's first week's sample data (P125 E, decision 114, #773): fixed values for the setup questions the app draws. */
