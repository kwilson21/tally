import type { Child } from "hono/jsx";
import type { BillSuggestion } from "../../bills/find";
import { parseBudgetAmount } from "../../budgets/amount";
import { type BudgetAsk, SAVINGS_BLANK_WORDS } from "../../first-tally/budgets";
import {
	finishBillsLine,
	finishBudgetsLine,
	finishPayLine,
	finishSavingsLine,
} from "../../first-tally/finish";
import type { PayMerchant } from "../../first-tally/first-page";
import type { SetupPhase, SetupView } from "../../first-tally/setup";
import {
	skippedBills,
	skippedBudgets,
	skippedPay,
} from "../../first-tally/skipped";
import {
	buildTrends,
	type ChangeData,
	compareSentence,
	type MonthPoint,
	monthsLabel,
	type TrendRowData,
	type TrendsPage,
	trendsAmount,
} from "../../trends";
import { AdjustLink } from "../../views/home/adjust-link";
import { BudgetSheet } from "../../views/home/budget-sheet";
import { HomeForecast } from "../../views/home/home-forecast";
import { HomeTop } from "../../views/home/home-top";
import { MonthEnd, PastNotBudgeted } from "../../views/home/month-end";
import { MonthNavigation } from "../../views/home/month-navigation";
import {
	ChangeRow,
	MonthBars,
	TrendGroup,
	TrendRow,
	TrendsScreen,
	TrendsTop,
} from "../../views/home/trends";
import { HowFoot } from "../../views/layout/how-link";
import { SetupFinish } from "../../views/setup/setup-finish";
import {
	SetupBills,
	SetupBudgets,
	SetupOneBudget,
	SetupPay,
	SetupSavings,
} from "../../views/setup/setup-questions";
import { SetupReading } from "../../views/setup/setup-reading";
import { SetupWelcome } from "../../views/setup/setup-welcome";
import { READING_STEP, StepBar } from "../../views/setup/step-bar";
import { Button } from "../../views/ui/button";
import { ProgressRow } from "../../views/ui/progress-row";
import { DEMO_MONTH_RESULTS } from "../demo-month-results";
import {
	APPLE_LINE,
	BANK_LINES,
	HOME_ROWS,
	HOME_TOP,
	TRENDS_EARLY_INPUT,
	TRENDS_EMPTY_INPUT,
	TRENDS_FIRST_MONTH_INPUT,
	TRENDS_INPUT,
	TRENDS_PART_INPUT,
} from "../mock";
import {
	PhoneFrame,
	SetupFrame,
	Specimen,
	State,
	UseSpec,
	type UseSpecText,
} from "../specimen";

import {
	AMEX_PAUSED,
	AMEX_READING,
	CHASE_IN,
	CHASE_READING,
	FIRST_WEEK_TODAY,
	Group,
	NOTIFY_FAKE_KEY,
	Picture,
	whole,
} from "./foundation";

const firstWeek = (
	phase: SetupPhase,
	extra: Partial<SetupView> = {},
): SetupView => ({
	phase,
	emailed: false,
	bankName: null,
	bankCount: 1,
	historyIn: true,
	sorting: false,
	slow: false,
	refreshes: false,
	sorted: 0,
	total: 0,
	waitsForRun: false,
	runTime: "5 AM",
	...extra,
});

/** The Your banks list's fake rows (P140 A): Chase is in, American Express is being read, and its two variants. */

export function BudgetHeading({ adjusting }: { adjusting: boolean }) {
	// Here Adjust and Done jump between the two states, rather than leaving for Home.
	return (
		<div
			id={adjusting ? "adjust-on" : "adjust-off"}
			class="flex max-w-xl items-baseline justify-between"
		>
			<h4 class="font-serif text-3xl font-semibold">Budget</h4>
			<AdjustLink
				adjusting={adjusting}
				href={adjusting ? "#adjust-off" : "#adjust-on"}
			/>
		</div>
	);
}

// Adjust mode's use spec (#94): every line answered before the owner signs it off.
// FileField's use spec (decision 43 step 1; spec §8.9 receipts' file input and §8.10 Apple Card's CSV share it).

const BANK_LINE_SPEC: UseSpecText = {
	purpose:
		"Show when Safe to spend was last current, take a person to Accounts when a bank needs attention, and offer Apple Card's upload once its file is a week old.",
	affordance:
		"A dashed “as of” tag sits on the amount; one soft brick-tinted line has a bank icon, each bank's words on its own line, and one 44px Fix button. Apple Card's line is its own soft brick-tinted box under the banks' line, with the card icon, its words and one 44px Upload button.",
	states:
		"Shown: a connected bank needs signing in, or hasn't synced for 3 days from the household's today. Apple Card's line is shown 7 household days after its last upload, counted from the upload and never from its last charge. Not shown: a healthy bank, a disconnected bank, a bank with no recorded sync that doesn't need attention, Apple Card before then or once removed, a past month, and the demo.",
	feedback:
		"Fix opens Accounts; Upload opens Accounts with the upload sheet open. Once the bank is fixed or syncs again, the line is gone the next time Home loads; after an upload, Apple Card's line is gone the next time Home loads. Nothing is announced: it is part of the page, not an answer to something a person did.",
	input:
		"Touch: Fix and Upload are 44px tall. Keyboard: Tab reaches Fix after the bank lines, then Upload after Fix when both show; Enter opens Accounts, or the upload sheet for Upload. Screen reader: each bank is a list item, then “Fix the bank in Accounts”; Apple Card's words, then “Upload an Apple Card file in Accounts”; the icons are hidden because the words carry the meaning.",
	motion: "None.",
	edges:
		"A bank that needs signing in says so without a sync date. Dated banks come first, oldest first; equal dates and banks without dates sort by name. Up to three banks have their own line, followed by a count when more remain. The as-of tag uses the oldest available date, and Apple Card's upload day counts as one of those dates, so the earlier one shows. A long bank name wraps. Apple Card's line comes after the banks' line, in its own tinted box. No JavaScript: Fix and Upload are plain links.",
	words:
		"Tag: “as of Sep 20” · “Chase stopped updating Sep 20” · “Capital One needs signing in” · Fix. Apple Card: “Apple Card hasn't been updated since Oct 12” · Upload.",
};

// The notify control's fake key: the catalog never subscribes, so the key only has to be a value the attribute can hold.

const SETUP_WELCOME_SPEC: UseSpecText = {
	purpose:
		"Tell a new family what Tally does and what setup asks of them, then start it with their bank.",
	affordance:
		"One filled button, Link your bank, at the screen's foot, pinned there on a phone. The four steps above it are to read, not to tap.",
	states:
		"Default: the drawing, the heading, the two lines, the four steps and the button. Busy: the button says Linking… and its ring turns while Plaid Link opens. Error: what went wrong, in the alert region under the button. Plaid off (no keys): no button, only the line that Tally can only read the bank. Focus: the focus-visible ring on the button. Hover: the button's own.",
	feedback:
		"Link your bank opens Plaid Link. Once a bank is linked, the screen is redrawn in place as Reading your bank and its status takes focus, so it is read once. A link that fails says why under the button, and the button can be tapped again.",
	input:
		"Touch: the button is 44px tall and full width. Keyboard: Tab reaches the button; Enter or Space opens Plaid Link. Screen reader: the heading is the page's one h1, the steps are an ordered list (each its name, what it's for and how long it takes), and the drawing is hidden.",
	motion:
		"Nothing of its own moves. The busy ring turns while Plaid Link opens; under reduced motion it stops and the words Linking… stay.",
	edges:
		"Long words wrap; each step's note keeps its place at the right. The demo never shows it. A household with a connected bank never sees it: setup opens Reading your bank.",
	words:
		"Heading: “Welcome to Tally.” · “Tally reads your bank, sorts your spending and shows what's safe to spend this month.” · “Four steps, about four minutes of your time.” · Link your bank: “Tally reads your last 90 days, so you don't start from zero.” · About a minute · Your pay: “So Tally knows what comes in.” · One question · Your bills: “So they're set aside before you spend.” · One question · Your budgets: “Suggested from what you really spend.” · One tap · Button: “Link your bank” · busy: “Linking…” · line: “Tally can only read your bank. It can't move money.”",
};

// The reading screen's use spec (P142 A, decisions 146, 148 and 150): all eight answers, for sign-off.
const SETUP_READING_SPEC: UseSpecText = {
	purpose:
		"Show a new family that Tally is reading and sorting their bank, how far it has got and what comes next, until their questions open.",
	affordance:
		"Link another bank, the outlined button at the screen's foot (pinned there on a phone); Fix beside a bank that needs it; Notify me on this device under the status. The status, the bar and the bank rows are to read.",
	states:
		"Reading: Tally's reading your last 90 days from the bank (or from 2 banks), and each bank's row. Sorting: the count and its bar. Taking longer than usual: the count and its bar, and Tally keeps trying on its own. Waiting for the daily run (Sort right away off, decision 150): the run's hour in the household's time zone, with no count and no bar. A bank that needs signing in: its line with Fix, and Paused in its row. Until the ready email has reached someone: the line that you can close the page; after, none. Busy: Link another bank says Linking….",
	feedback:
		"While a bank is being read, or Tally is sorting within the hour, the status, the bar and Your banks refresh every 5 seconds without moving focus. A bank whose history comes in is said once, with a toast and the announcer, and a change of step is announced once with its new status; a count that ticks on is never announced alone. While the tab is on screen the page checks in every 30 seconds, and once the questions open it moves on to them by itself. A bank linked here redraws the screen and its status takes focus.",
	input:
		"Touch: every button is 44px tall; Link another bank is full width. Keyboard: Tab reaches Notify me, Fix and Link another bank, in that order. Screen reader: the status is a plain paragraph, never a live region, and the announcer says each change once. The bar is hidden, since the status says the same count in words, and so are the step bar's segments, since its words say where setup is.",
	motion:
		"The busy ring turns beside a bank being read and in a busy button; under reduced motion it stops. The bar's fill takes its new width at each refresh, without animating.",
	edges:
		"One connected bank is named; more are counted (from 2 banks). No time is promised while the history comes in (decision 146). Waiting for the daily run never says taking longer than usual, and it holds until the questions open, even if Sort right away is turned back on meanwhile. A refresh that changes nothing says nothing. Long bank names wrap within their row.",
	words:
		"Step bar: “Step 1 of 4 done · Reading your bank” · Heading: “Reading your bank” · reading: “Tally's reading your last 90 days from Chase.” (or “from 2 banks”) · sorting: “Sorting your last 90 days: 318 of 412 done.” · slow: “Sorting is taking longer than usual: 900 of 1,500.” · the daily run: “Tally sorts your last 90 days in its daily run, at about 5 AM, as set in Settings.” · next, reading: “Next it sorts them, then you answer three quick questions and your budget is ready.” · next, sorting: “Your three questions open the moment it's done, usually in a few minutes.” · while it refreshes: “This page updates as it goes.” · next, slow: “Tally keeps trying on its own. Nothing for you to do.” · next, the daily run: “Your three questions open once they're sorted.” · email: “You can close this page. Tally emails you the moment your questions are ready.” · foot: “Link another bank” · “Link every bank and card you use, so your questions cover them all.”",
};

// The pay question's use spec (P142 A, decision 148, #773): all eight answers, for sign-off.
const SETUP_PAY_SPEC: UseSpecText = {
	purpose:
		"Ask a new family whether the money that comes in from one place is their pay, with the bank's own deposits in front of them.",
	affordance:
		"Yes, that's my pay, the full-width button at the screen's foot (pinned there on a phone), and No, it's something else, the quiet text button under it. The card and its deposits are to read.",
	states:
		"Default: the lead, the card (the bank's text, the amount or its range, how often it came and since when), the last three deposits with And N earlier when there are more, and the line that Yes counts it as income. One deposit: once, on its day, with no earlier line. Varying amounts: the range, and no cadence when the dates don't repeat. Focus: the heading takes it when the screen is drawn, and the button's own ring on a key. Busy: none of its own.",
	feedback:
		"Yes or No saves that merchant's deposits as the person's choice and redraws the screen in place, on to the next question, with the reply in a toast and the announcer. A deposit that arrived or changed since the screen drew is not saved, and the question is asked again.",
	input:
		"Touch: both buttons are 44px tall, and Yes is full width. Keyboard: Tab reaches Yes, then No; Enter or Space answers. Screen reader: the heading is the screen's one h1, the lead and card are read in order, and the deposits are a plain list.",
	motion:
		"Nothing of its own moves. The screen swaps in place when it is answered, as setup's other questions do; reduced motion changes nothing.",
	edges:
		"A merchant with one deposit says once, on its day. Varying amounts show their range, and irregular dates show no cadence, only the count and the first day. Long bank text wraps inside the card, and the amount keeps its place at the right.",
	words:
		"Step bar: “Step 2 of 4 · Your pay” · Heading: “Is this your pay?” · lead: “Tally found money that comes in regularly from one place.” (or “…that comes in from one place.” when the dates don't repeat, or there is one deposit) · cadence: “Every other Friday · 7 times since Jul 17”, “7 times since Jul 17”, “Once, on Oct 9” · “And 4 earlier” · “Yes counts it as income, never as spending.” · Buttons: “Yes, that's my pay” and “No, it's something else”.",
};

// The bills question's use spec (P142 A, decision 148, #773): all eight answers, for sign-off.
const SETUP_BILLS_SPEC: UseSpecText = {
	purpose:
		"Ask a new family whether the repeat charges Tally found are their bills, and keep them in one tap, so they're set aside before they spend.",
	affordance:
		"Keep these 8, the full-width button at the screen's foot (Keep this one for a single charge), and Choose which, the quiet link to Possible bills under it. The list, the fold and the total are to read.",
	states:
		"Default: the first five charges, each with its day and amount, the rest folded under “3 more · $47 a month”, the double-ruled total, and what waits in Possible bills. One charge: Keep this one as a bill?. A pay step with nothing to ask: its skipped note under the step bar. Focus: the heading takes it when the screen is drawn.",
	feedback:
		"Keep saves the charges the screen showed and redraws the screen in place, with the reply in a toast and the announcer. A charge that is new or changed since the screen drew is asked again below. Choose which opens Possible bills.",
	input:
		"Touch: each button is 44px tall, and Keep is full width. Keyboard: Tab reaches the fold, Keep these 8 and Choose which, in that order. Screen reader: the heading is the screen's one h1, the list is plain, and the total reads as a label and an amount.",
	motion:
		"The fold's chevron turns as it opens, and reduced motion holds it still. Nothing else moves.",
	edges:
		"A charge with no category, or one over $100,000, is left out of the one-tap keep and waits in Possible bills. Long names wrap, and each amount keeps its place at the right. With no charge to keep the screen isn't drawn, and the next screen says why.",
	words:
		"Step bar: “Step 3 of 4 · Your bills” · Heading: “Keep these 8 as bills?” or “Keep this one as a bill?” · lead: “Tally found charges that come back every month.” or “Tally found a charge that comes back every month.” · “around the 5th” · fold: “3 more · $47 a month” · total: “8 bills” and “about $364 a month” · “1 more waits in Possible bills.” · Buttons: “Keep these 8”, “Keep this one” and “Choose which”.",
};

// The budgets question's use spec, keep all (P142 A, decisions 135 and 148, #773): all eight answers, for sign-off.
const SETUP_BUDGETS_SPEC: UseSpecText = {
	purpose:
		"Ask a new family whether to keep the budgets Tally suggests for their categories, all at once or one at a time, from what they really spent.",
	affordance:
		"Keep all 12, the full-width button at the screen's foot, and Go one at a time, the quiet link under it. The suggestions, the fold and the total are to read.",
	states:
		"Default: the lead on the months the suggestions came from, the first five suggestions with their icon, months and amount, the rest folded, the double-ruled total, the line that a budget can be changed on Home but not removed, and Needs a category when some transactions have none. One suggestion: Keep this budget? with Keep this budget. Steps before it with nothing to ask: their skipped notes above the question. Focus: the heading takes it when the screen is drawn.",
	feedback:
		"Keep all saves each suggestion the screen showed and redraws the screen in place, with the count in a toast and the announcer. A suggestion that changed since the screen drew is asked again below. Go one at a time asks each category in turn.",
	input:
		"Touch: each button is 44px tall, and Keep all is full width. Keyboard: Tab reaches the fold, Keep all 12 and Go one at a time, in that order. Screen reader: the heading is the screen's one h1, the list is plain, and the lead says the amounts are suggestions.",
	motion:
		"The fold's chevron turns as it opens, and reduced motion holds it still. Nothing else moves.",
	edges:
		"A category with no history is not in Keep all; it is asked one at a time with a blank amount. A category a Home budget already sets is never asked. A step with nothing to ask shows its note and no question. Long category names wrap.",
	words:
		"Step bar: “Step 4 of 4 · Your budgets” · Heading: “Keep these budgets?” or “Keep this budget?” · lead: “Each is what you spent in August and September, on average, rounded up to the next $10.” (one month: “Each is what you spent in September, rounded up to the next $10.”; none: “Each is a typical month, rounded up to the next $10.”) · “Aug $610 · Sep $674” · fold: “7 more · $2,370 a month” · total: “12 budgets” and “$4,050 a month” · “Once set, a budget can be changed on Home but not removed.” · “Needs a category · 86 transactions · about $320 a month” · Buttons: “Keep all 12”, “Keep this budget” and “Go one at a time”.",
};

// The one-budget question's use spec (P142 A, decisions 114 and 148, #590, #773): all eight answers, for sign-off.
const SETUP_ONE_BUDGET_SPEC: UseSpecText = {
	purpose:
		"Ask a new family about one category's budget: Tally's suggestion from what the bank shows they spent, their own amount, or no budget for it.",
	affordance:
		"Yes, $650, the full-width button at the foot, and Skip this one under it. In the body, Another amount opens the amount field and Save this budget. With no suggestion, the amount field is open and Save this budget is at the foot.",
	states:
		"Suggestion: the bank's numbers, the question, the note on the suggestion, Yes, and Another amount closed. Another amount open: the field holds the suggestion, and Save this budget keeps what is in it. Refused amount: the field keeps what was typed, its error is under it, and the field takes focus. No history: a blank amount, Save this budget and Skip this one, with the line that the category has no spending yet. Needs a category when some transactions have none.",
	feedback:
		"Yes or Save this budget keeps the budget from this month on and redraws the screen with the next category, the reply in a toast and the announcer. A refused amount keeps the question with its words in role=alert. Skip this one keeps the skip.",
	input:
		"Touch: every button is at least 44px tall: the money input's round −$1 and +$1 are 48px and its cent arrows 44px. Keyboard: Tab reaches Another amount, then the field and Save this budget, or Yes and Skip this one; Enter in the amount field saves it. Screen reader: the heading is the screen's one h1 and takes focus, unless an amount is refused, and then the field does.",
	motion: "Nothing of its own moves. Reduced motion changes nothing.",
	edges:
		"A suggestion that moved since the screen drew is not kept, and the question is asked again. A typed amount that isn't dollars is refused in words. A category a Home budget set since the screen drew is not asked. Long names wrap.",
	words:
		"Step bar: “Step 4 of 4 · Your budgets” · Heading: “Make $650 a month your Groceries budget?” or “Do you want a Gas budget?” · bank line: “Your bank shows Groceries spent $610 in August and $674 in September.” or “Gas has no spending yet. Set a monthly budget, or skip it.” · note: “Tally's suggestion: a typical month, rounded up to the next $10. From October on.” · field: “Groceries, a month” · Buttons: “Yes, $650”, “Save this budget” and “Skip this one”; “Another amount” opens the field.",
};

// The savings question's use spec (decision 135, P142 A, decision 148, #773): all eight answers, for sign-off.
const SETUP_SAVINGS_SPEC: UseSpecText = {
	purpose:
		"Ask a new family whether to set money aside from Safe to spend each month, from the month on, as the last question of setup.",
	affordance:
		"Save it, the full-width button at the screen's foot, and Not now, the quiet link under it. The amount field in the body takes the monthly amount.",
	states:
		"Blank: the question and an empty field. Refused: the field keeps what was typed, with its words under it. After a budgets step with nothing to ask: its skipped note above the question, saying why.",
	feedback:
		"Save it keeps the goal from this month on and redraws the screen with the reply in a toast and the announcer. Not now keeps no goal. A refused amount keeps the question with its words in role=alert, and the field takes focus.",
	input:
		"Touch: both buttons are 44px tall, and Save it is full width. Keyboard: Enter in the field presses Save it, since its form is named by the button; Tab reaches Not now. Screen reader: the heading is the screen's one h1 and takes focus unless an amount is refused; the field's label says Save each month, from the month on.",
	motion: "Nothing of its own moves. Reduced motion changes nothing.",
	edges:
		"A blank amount and $0 are refused in the words below. A goal Home set since the screen drew is kept, and the reply says so. Long skipped notes wrap.",
	words:
		"Step bar: “Step 4 of 4 · Your budgets” · Heading: “Save some each month?” · lead: “Safe to spend sets it aside from the 1st, before anything else. You can change it on Home any time.” · field: “Save each month, from October on” · Buttons: “Save it” and “Not now” · refused: “Enter an amount greater than $0, or choose Not now.”",
};

// The setup finish's use spec (P142 A, decision 148, #774): all eight answers, for sign-off. It is setup's last screen, drawn by
// setup's last answer, and its words are the finish's (first-tally/finish.ts).
const SETUP_FINISH_SPEC: UseSpecText = {
	purpose:
		"Tell a new family that setup is done: what Tally set up for them, and the month's Safe to spend, with one way on to Home.",
	affordance:
		"Go to Home, the full-width button at the screen's foot, a link to Home. While Sort right away is on, one muted line under it says that Tally sorts new transactions as the bank sends them.",
	states:
		"Everything set up: a row for each step. Two employers: one Pay row with both merchants, no Savings row when that step was skipped, and no sort line when Sort right away is off. Nothing to set up: no What you set up and no rows. A long employer name and a negative Safe to spend: the name wraps, and the number keeps its minus sign.",
	feedback:
		"Go to Home is a link, so it moves the page and saves nothing. The screen is drawn by setup's last answer, which announces its own reply in a toast and the announcer; this screen adds none of its own.",
	input:
		"Touch: Go to Home is 44px tall and full width, and the sort line is plain text under it. Keyboard: after the masthead's Tally and Feedback links, Tab reaches Go to Home at the screen's foot, its one control below the masthead. Screen reader: the step bar's words are read first, then the heading, You're set up., the screen's one h1, which takes focus when a swap draws the screen, so the screen is read once. Each step's row is a label and its value; the notebook is decoration and hidden.",
	motion: "Nothing of its own moves. Reduced motion changes nothing.",
	edges:
		"A step that set nothing has no row, and with no rows at all What you set up and its list are left out. Two merchants share one Pay row, one line each. Long names wrap at their words, and a word too long for its line breaks inside it. A negative Safe to spend shows its minus sign, as Home does. An amount of nine or more characters is one size smaller on a phone, as Home's is (decision 110).",
	words:
		"Step bar: “Setup done” · Heading: “You're set up.” · “Safe to spend in October”, the month's number, then “What's left of October's budgets after what you've spent, the bills still to pay and your savings.” · “What you set up”, with a row for each step that set something: “Pay” with “ACME Corp · $2,450 every other Friday”, “Bills” with “8 bills · $1,240 a month”, “Budgets” with “12 budgets · $4,050 a month”, and “Savings” with “$150 a month” · Button: “Go to Home” · “From now on Tally sorts new transactions as your bank sends them.”",
};

// The Switch's use spec (decision 73, P41 B): every line answered before the owner signs it off.

const HOME_MONTH_HEADING = (
	<MonthNavigation
		month="2026-10"
		firstMonth="2026-05"
		currentMonth="2026-10"
		results={DEMO_MONTH_RESULTS}
	/>
);

/**
 * What a picture of Home shows, in words, built from the same data it draws, so a screen reader
 * hears the content being compared rather than only the picture's name.
 */
function describeHome({
	band = true,
	rows = true,
	bankLine,
	appleLine,
	bankDate,
	dailyAmount,
	forecast = true,
}: {
	band?: boolean;
	rows?: boolean;
	bankLine?: string[];
	appleLine?: string;
	bankDate?: string;
	dailyAmount?: string;
	forecast?: boolean;
} = {}) {
	const parts = [
		HOME_TOP.month,
		`Safe to spend ${whole(HOME_TOP.safeToSpendCents)}`,
		HOME_TOP.status,
		...(bankDate ? [`as of ${bankDate}`] : []),
		...(bankLine ? [...bankLine, "Fix"] : []),
		...(appleLine ? [appleLine, "Upload"] : []),
		...(forecast ? ["Forecast"] : dailyAmount ? [dailyAmount] : []),
		...(band ? [HOME_TOP.band.text, HOME_TOP.band.detail] : []),
	];

	// The Budget list and the foot's How this works come together, as HomeSketch draws them.
	if (rows)
		parts.push(
			`Budget: ${HOME_ROWS.map((r) => `${r.name} ${whole(r.spentCents)} of ${whole(r.budgetCents)}`).join(", ")}`,
			"How this works",
		);

	return parts.join(". ").replaceAll("..", ".");
}

/** Home's top and the Budget list under it, as Home will draw them (#92). */
export function HomeSketch({
	band = true,
	bankLine,
	appleLine,
	bankDate,
	dailyAmount,
	forecast,
}: {
	band?: boolean;
	bankLine?: string[];
	appleLine?: string;
	bankDate?: string;
	dailyAmount?: string;
	forecast?: Child;
}) {
	return (
		<>
			<HomeTop
				{...HOME_TOP}
				monthHeading={HOME_MONTH_HEADING}
				bankLine={bankLine}
				appleLine={appleLine}
				bankDate={bankDate}
				dailyAmount={dailyAmount}
				forecast={forecast}
				band={band ? HOME_TOP.band : undefined}
			/>
			<h2 class="mt-8 font-serif text-3xl font-semibold">Budget</h2>
			<ul class="mt-2 divide-y divide-rule">
				{HOME_ROWS.map((row) => (
					<ProgressRow {...row} />
				))}
			</ul>
			<HowFoot section="budget" />
		</>
	);
}

const MONTH_HISTORY_SPEC: UseSpecText = {
	purpose:
		"Open a month to review how its budgets ended and return to this month.",
	affordance:
		"Previous and next are round 44px arrows beside the month. Each month dot is a 44px link; the selected month is filled and this month is ringed. When the finished chart scrolls, a 44px link holds a 34px ink circle with a paper arrow and soft elevation token; the line beside it has accent arrows.",
	states:
		"Available arrows and dots are links. At the first month and this month, the corresponding arrow is faded and hidden from assistive technology because it has no action. The current dot is ringed even while another month is selected. Each link is 44px wide with a 32px dot and a text-sm month label.",
	feedback:
		"A link loads that month's own Home URL. The browser announces the new page title and the selected month; no in-place swap or JavaScript is needed.",
	input:
		"Touch targets are 44px. The arrow circle is 34px; its paper arrow and accent focus ring each contrast at least 3:1 against ink. Keyboard Tab reaches each available arrow and month link in order; Enter follows it. Screen readers hear Previous month, August; Next month, October; and a month name with this month where applicable. Unavailable arrows are hidden because they are not controls. A refund under Not budgeted, including Needs a category, is heard as “+$14 back: refunds outweigh spending”.",
	motion:
		"When more than five categories need a sideways cue, its arrows nudge three times at 1.2 seconds per nudge, then rest. Reduced motion leaves them still. The page uses the shell's browser page transition.",
	edges:
		"The strip shows at most 36 available months and always contains the viewed month. Near the first month it starts there and extends later to fill the strip when history allows; an older window ends at the viewed month. Earlier and Later open the month before or after the visible window. Its arrows still step month by month to the first counted month, and any valid older month URL opens directly. At either history end the unavailable arrow has no link. The month links wrap on narrow screens to keep every 44px target in view. A finished-month budget counts only for a category active during that month; an archived category with counted spending remains as a spending-only row. A finished-month chart with more than five budgeted categories is one 42px-bar row inside its own keyboard-scrollable region; at `lg`, the fade, arrow, hint and scrolling region appear only above ten categories, when the row exceeds the 672px Home content width (main column 696px at 1024px; 824px at 1280px and wider). Its dashed budget line continues across the row and its budget word stays at the visible right edge. Labels wider than 62 SVG units (56 in a ten-category wide copy) are compressed only as needed and keep their full name in a title and accessible name. A fade, a 44px link to the end, and 'swipe sideways for the rest' appear only when the row scrolls, with empty trailing space equal to their combined width. Nonzero finished amounts and bar overages retain cents when whole-dollar rounding would hide them. Uncategorized money in a finished month is one read-only last row under Not budgeted: the grey list icon, “Needs a category”, and its amount (+$ in green when refunds outweigh spending); the row shows when that amount isn't $0 or transactions need a category, and when no category is Not budgeted, the heading stands above just this row. At 320px a large result's stamp drops beneath its amount when both don't fit one line. At `lg`, the wide copy of a six-to-ten-category chart ends its dashed line at the last bar and puts the budget word 6px to its right, reserving only the word's room. Six to nine categories keep 66px spacing; ten narrow to 60px (labels capped at 56) so the chart stays 667px inside Home's 672px column. The phone cue's 44px is reserved only where the cue shows. A future or pre-history month address opens this month's Home.",
	words:
		"Previous month, {month} · Next month, {month} · {month}, this month · {month} ended · Under budget · Over budget · Back to {current month} · Not budgeted · Needs a category · back: refunds outweigh spending (screen readers only) · {spent} / {budget} · Show the rest of the categories · swipe sideways for the rest.",
};

// NotBudgetedRow's use spec (DESIGN.md, "Use"): every part answered before the owner signs it off.

export function HomeTopGroup() {
	// The budget sheet's sample: Groceries at $600.00, as Home opens it. The refused words are the
	// parser's own, the ones POST /budget/:id shows for an amount it can't read.
	const groceriesSheet = {
		category: {
			id: 1,
			name: "Groceries",
			icon: "groceries",
			color: "cat-blue",
			archived: false,
			budgetCents: 60000,
		},
		spentCents: 41230,
		lastMonthCents: 57180,
		averageCents: 60245,
		transactionCount: 12,
		month: "2026-10",
		closeHref: "/?focus=1",
		closeAttrs: {
			"hx-get": "/?focus=1",
			"hx-target": "#page",
			"hx-select": "#page",
			"hx-swap": "outerHTML",
			"hx-push-url": "/",
		},
	};

	const refusal = parseBudgetAmount("six hundred");

	const forecast = (
		<HomeForecast
			month="2026-10"
			day={15}
			daysInMonth={31}
			spentByDay={[
				2400, 1600, 5200, 1300, 4100, 3400, 2500, 6200, 1200, 5200, 3200, 4500,
				1800, 3500, 5200,
			]}
			budgetCents={165000}
			endCents={153000}
			differenceCents={12000}
		/>
	);

	return (
		<Group id="home" title="Home's top">
			<Specimen
				id="home-top"
				title="HomeTop"
				tier="visual"
				components={["HomeTop", "HomeForecast"]}
				sentence="What's safe to spend is the one thing on Home, so it's on a phone's first screen (decision 46, P1): the month as a small heading, Safe to spend with Why?, the status sentence, a bank alert when needed, the forecast from day 7 and the Band. How this works sits at Home's foot, under a short rule (decision 111). Before day 7, the picked daily-amount line remains. Things to try has left Home for Start here (How Tally works, demo only). On desktop the top and the list share one width."
			>
				<State label="A phone's first screen (390×844, less the tab bar): the number is near the top">
					<PhoneFrame
						label={`Home on a phone's first screen, top to bottom: ${describeHome()}`}
					>
						<HomeSketch forecast={forecast} />
					</PhoneFrame>
				</State>
				<State label="Before day 7: the daily amount remains under the status sentence">
					<Picture
						label={`Home before day 7, with the daily amount: ${describeHome({ forecast: false, dailyAmount: "About $15.03 a day for the 27 days left." })}`}
					>
						<HomeSketch
							forecast={undefined}
							dailyAmount="About $15.03 a day for the 27 days left."
						/>
					</Picture>
				</State>
				<State label="Desktop: the top and the Budget list share one width, with no gap beside them">
					<Picture
						label={`Home on desktop, top and Budget list at one width: ${describeHome()}`}
					>
						<HomeSketch forecast={forecast} />
					</Picture>
				</State>
				<State label="Nothing needs a category: no Band">
					<Picture
						label={`Home's top when nothing needs a category, with no Band: ${describeHome({ band: false, rows: false })}`}
					>
						<HomeTop
							{...HOME_TOP}
							monthHeading={HOME_MONTH_HEADING}
							forecast={forecast}
							band={undefined}
						/>
					</Picture>
				</State>
				<State label="No budget yet: Safe to spend stays in ink, the status says No budgets set yet., and there is no forecast">
					<Picture
						label={`Home's top before any budget is set, with no forecast: ${HOME_TOP.month}. Safe to spend −$45. No budgets set yet. ${HOME_TOP.band.text}, ${HOME_TOP.band.detail}.`}
					>
						<HomeTop
							{...HOME_TOP}
							monthHeading={HOME_MONTH_HEADING}
							safeToSpendCents={-4500}
							status="No budgets set yet."
							hasBudgets={false}
							forecast={undefined}
						/>
					</Picture>
				</State>
			</Specimen>
			<Specimen
				id="home-month-history"
				title="Month navigation and finished Home"
				tier="visual"
				components={[
					"MonthNavigation",
					"MonthEnd",
					"PastNotBudgeted",
					"ProgressRow",
				]}
				sentence="No-JavaScript arrows and month dots open a finished month, which shows its budget result, distinct category labels (including suffixes for exact stored duplicates), read-only bars and any Not budgeted spending (P46 A, P91–P93, decisions 82 and 94). Uncategorized spending is named last under Not budgeted as Needs a category, the owner's pick for #310 (Oct 11); a large result's stamp wraps under it at 320px (#311). Each finished month's dot holds its mark (a check for under, a minus for over, an empty ring for no budgets), its link names the result in words, and an Over month names its biggest causes in one muted line under its stamp, linked to what it names (P132 A and P133 A, decision 121)."
			>
				<State label="September ended under overall, with Eating Out over its own budget">
					<Picture label="September 2026 ended with $86 under overall; Eating Out finished $36 over its budget; finished rows are read-only">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-09"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={{ ...DEMO_MONTH_RESULTS, "2026-09": 8600 }}
							/>
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-september"
								monthName="September"
								amountCents={8600}
								unbudgeted={[{ name: "Kids", spentCents: 3000 }]}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 70000,
										spentCents: 63600,
										leftCents: 6400,
										over: false,
									},
									{
										id: 2,
										name: "Eating Out",
										budgetCents: 25000,
										spentCents: 28600,
										leftCents: -3600,
										over: true,
									},
									{
										id: 3,
										name: "Gas",
										budgetCents: 20000,
										spentCents: 19200,
										leftCents: 800,
										over: false,
									},
								]}
							/>
							<a
								href="/"
								class="mt-3 inline-flex min-h-11 items-center text-accent"
							>
								Back to October
							</a>
							<h2 class="mt-8 font-serif text-3xl font-semibold">Budget</h2>
							<ul class="mt-2 divide-y divide-rule">
								<ProgressRow
									name="Groceries"
									icon="groceries"
									color="cat-blue"
									spentCents={63600}
									budgetCents={70000}
								/>
								<ProgressRow
									name="Eating Out"
									icon="eating-out"
									color="cat-plum"
									spentCents={28600}
									budgetCents={25000}
								/>
							</ul>
							<PastNotBudgeted
								items={[
									{
										name: "Kids",
										icon: "kids",
										color: "cat-ochre",
										spentCents: 3000,
									},
								]}
							/>
						</div>
					</Picture>
				</State>
				<State label="An Over month with spending that had no budget: its cause line names the two largest and links to Not budgeted">
					<Picture label="September 2026 ended $2,312 over; Rent $1,200 and Childcare $960 had no budget, so the line says Most of it had no budget and links down to them">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-09"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={{ ...DEMO_MONTH_RESULTS, "2026-09": -231200 }}
							/>
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-cause-no-budget"
								monthName="September"
								amountCents={-231200}
								unbudgeted={[
									{ name: "Childcare", spentCents: 96000 },
									{ name: "Rent", spentCents: 120000 },
								]}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 70000,
										spentCents: 67200,
										leftCents: 2800,
										over: false,
									},
									{
										id: 2,
										name: "Eating Out",
										budgetCents: 25000,
										spentCents: 43000,
										leftCents: -18000,
										over: true,
									},
								]}
							/>
							<PastNotBudgeted
								chartId="catalog-cause-no-budget"
								items={[
									{
										name: "Childcare",
										icon: "kids",
										color: "cat-blue",
										spentCents: 96000,
									},
									{
										name: "Rent",
										icon: "rent",
										color: "cat-slate",
										spentCents: 120000,
									},
								]}
							/>
						</div>
					</Picture>
				</State>
				<State label="An Over month with budgets over: its cause line names both and links to the bars">
					<Picture label="September 2026 ended $220 over; Eating Out $180 and Kids $40 over their budgets, so the line says Most of it was over budget">
						<div class="max-w-2xl">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-cause-over-budget"
								monthName="September"
								amountCents={-22000}
								unbudgeted={[]}
								rows={[
									{
										id: 1,
										name: "Eating Out",
										budgetCents: 25000,
										spentCents: 43000,
										leftCents: -18000,
										over: true,
									},
									{
										id: 2,
										name: "Kids",
										budgetCents: 30000,
										spentCents: 34000,
										leftCents: -4000,
										over: true,
									},
								]}
							/>
						</div>
					</Picture>
				</State>
				<State label="An Over month whose causes sit in two places: its over-budget category links to the bars and Needs a category to its row">
					<Picture label="September 2026 ended $429 over; Eating Out finished $180 over its budget and $277 is Needs a category, so the line says Most of it and links each cause to where it's listed">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-09"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={{ ...DEMO_MONTH_RESULTS, "2026-09": -42900 }}
							/>
							<MonthEnd
								chartId="catalog-cause-two-places"
								monthName="September"
								amountCents={-42900}
								unbudgeted={[]}
								needsCategoryCents={27700}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 70000,
										spentCents: 67200,
										leftCents: 2800,
										over: false,
									},
									{
										id: 2,
										name: "Eating Out",
										budgetCents: 25000,
										spentCents: 43000,
										leftCents: -18000,
										over: true,
									},
								]}
							/>
							<PastNotBudgeted
								chartId="catalog-cause-two-places"
								items={[]}
								needsCategory={{ spentCents: 27700, count: 1 }}
							/>
						</div>
					</Picture>
				</State>
				<State label="An Over month whose only cause is uncategorized spending: the line says it still needs a category and links to its Needs a category row">
					<Picture label="September 2026 ended $277 over with Groceries on budget; $277 is Needs a category and the only cause, so the line says Most of it still needs a category and links to that row">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-09"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={{ ...DEMO_MONTH_RESULTS, "2026-09": -27700 }}
							/>
							<MonthEnd
								needsCategoryCents={27700}
								chartId="catalog-cause-needs-category"
								monthName="September"
								amountCents={-27700}
								unbudgeted={[]}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 70000,
										spentCents: 70000,
										leftCents: 0,
										over: false,
									},
								]}
							/>
							<PastNotBudgeted
								chartId="catalog-cause-needs-category"
								items={[]}
								needsCategory={{ spentCents: 27700, count: 1 }}
							/>
						</div>
					</Picture>
				</State>
				<State label="The month strip on this month: its dot is a plain dot in an accent ring, and its link says so far">
					<Picture label="October, so far, in the month strip: a plain dot in an accent ring, with the finished months' marks beside it">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-10"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={DEMO_MONTH_RESULTS}
							/>
						</div>
					</Picture>
				</State>
				<State label="The month strip on a finished month: its mark in a bordered dot, its ink ring on the shown month, and its words name the result">
					<Picture label="September, ended $2,134 over, in the month strip: the over mark in brick inside its ink ring, with August over and May under beside it">
						<div class="max-w-2xl">
							<MonthNavigation
								month="2026-09"
								firstMonth="2026-05"
								currentMonth="2026-10"
								results={DEMO_MONTH_RESULTS}
							/>
						</div>
					</Picture>
				</State>
				<State label="Uncategorized spending: the result takes it out, and Needs a category names it once">
					<Picture label="$100 budget, $20 categorized and $50 uncategorized: $30 under, with Needs a category at the end of Not budgeted">
						<div class="max-w-2xl">
							<MonthEnd
								needsCategoryCents={5000}
								chartId="catalog-needs-category"
								monthName="September"
								amountCents={3000}
								unbudgeted={[]}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 10000,
										spentCents: 2000,
										leftCents: 8000,
										over: false,
									},
								]}
							/>
							<PastNotBudgeted
								items={[]}
								needsCategory={{ spentCents: 5000, count: 1 }}
							/>
						</div>
					</Picture>
				</State>
				<State label="Uncategorized refunds outweigh spending: +$14 in green, as Not budgeted rows show it (heard as +$14 back: refunds outweigh spending)">
					<Picture label="Needs a category at +$14 in green, last under a Not budgeted category">
						<div class="max-w-2xl">
							<PastNotBudgeted
								items={[
									{
										name: "Kids",
										icon: "kids",
										color: "cat-ochre",
										spentCents: 3000,
									},
								]}
								needsCategory={{ spentCents: -1400, count: 1 }}
							/>
						</div>
					</Picture>
				</State>
				<State label="A $1,000,000 result on a phone under 640px: one size smaller, and the stamp wraps under the amount">
					<Picture label="A seven-figure finished amount in the 280px column of a 320px phone, one size smaller, with its Under stamp dropping beneath it">
						<div class="w-[320px] max-w-full px-5">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-large-result"
								monthName="September"
								amountCents={100_000_000}
								unbudgeted={[]}
								rows={[
									{
										id: 1,
										name: "Groceries",
										budgetCents: 100_000_000,
										spentCents: 0,
										leftCents: 100_000_000,
										over: false,
									},
								]}
							/>
						</div>
					</Picture>
				</State>
				<State label="A finished month with no budgets: a negative result keeps its minus sign in ink, with no Over or Under stamp">
					<Picture label="September 2026 ended with no budgets set: −$57 in ink as the result, with no Over or Under stamp">
						<div class="max-w-2xl">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-september-no-budgets"
								monthName="September"
								amountCents={-5700}
								unbudgeted={[]}
								rows={[]}
							/>
						</div>
					</Picture>
				</State>
				<State label="At 320px wide, month links wrap instead of overflowing">
					<Picture label="Month navigation at 320px wide, with links wrapping instead of overflowing">
						<div class="w-[320px] max-w-full">
							<MonthNavigation
								month="2026-10"
								firstMonth="2025-11"
								currentMonth="2026-10"
								results={DEMO_MONTH_RESULTS}
							/>
						</div>
					</Picture>
				</State>
				<State label="Five budgeted categories: one row, no scrolling region or cue">
					<Picture label="Five categories in one row with no scrolling cue">
						<div class="w-[320px] max-w-full">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-five"
								monthName="September"
								amountCents={0}
								unbudgeted={[]}
								rows={Array.from({ length: 5 }, (_, index) => ({
									id: index + 1,
									name: `Category ${index + 1}`,
									budgetCents: 10000,
									spentCents: 8000,
									leftCents: 2000,
									over: false,
								}))}
							/>
						</div>
					</Picture>
				</State>
				<State label="Ten budgeted categories, the last one over its budget: at lg the budget word sits right of the last bar">
					<Picture label="Ten categories at lg, the last one over budget, with the budget word clear of its bar">
						<div class="max-w-2xl">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-ten-wide"
								monthName="September"
								amountCents={16000}
								unbudgeted={[]}
								rows={[
									"Groceries",
									"Eating Out",
									"Gas",
									"Kids",
									"Household",
									"Utilities",
									"Clothing",
									"Gifts",
									"Pets",
									"Travel",
								].map((name, index) => ({
									id: index + 1,
									name,
									budgetCents: 10000,
									spentCents: index === 9 ? 12000 : 8000,
									leftCents: index === 9 ? -2000 : 2000,
									over: index === 9,
								}))}
							/>
						</div>
					</Picture>
				</State>
				<State label="Twelve budgeted categories: one row, keyboard-scrollable with fade, arrow link and swipe cue">
					<Picture label="Twelve categories in one row with a fade, arrow and sideways scrolling cue">
						<div class="w-[320px] max-w-full">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-twelve"
								monthName="September"
								amountCents={0}
								unbudgeted={[]}
								rows={Array.from({ length: 12 }, (_, index) => ({
									id: index + 1,
									name: `Category ${index + 1}`,
									budgetCents: 10000,
									spentCents: index % 3 === 0 ? 12000 : 8000,
									leftCents: index % 3 === 0 ? -2000 : 2000,
									over: index % 3 === 0,
								}))}
							/>
						</div>
					</Picture>
				</State>
				<State label="The twelve-category ink arrow and terracotta cue under prefers-reduced-motion: arrows rest">
					<Picture label="The twelve-category chart cue stays still under reduced motion">
						<div class="w-[320px] max-w-full">
							<MonthEnd
								needsCategoryCents={0}
								chartId="catalog-twelve-reduced-motion"
								monthName="September"
								amountCents={0}
								unbudgeted={[]}
								rows={Array.from({ length: 12 }, (_, index) => ({
									id: index + 1,
									name: `Category ${index + 1}`,
									budgetCents: 10000,
									spentCents: 8000,
									leftCents: 2000,
									over: false,
								}))}
							/>
						</div>
					</Picture>
				</State>
				<UseSpec spec={MONTH_HISTORY_SPEC} />
			</Specimen>
			<Specimen
				id="bank-behind"
				title="BankBehind"
				tier="visual"
				components={["BankBehind"]}
				sentence="Each bank that needs attention gets its own line under one bank icon and one Fix button; the as-of date is the oldest bank date (decision 95, Q82 C). Apple Card's line comes a week after its last upload: the same soft line with the card icon and an Upload button, after the banks' line (decision 138); the as-of date then takes the earlier of the oldest bank date and the upload day."
			>
				<State label="The amount's as-of date and stale bank alert on a phone">
					<PhoneFrame
						demo={false}
						label={`Home on a phone in the family app: ${describeHome({ bankLine: BANK_LINES.stale, bankDate: "Oct 2" })}`}
					>
						<HomeSketch
							bankLine={BANK_LINES.stale}
							bankDate="Oct 2"
							forecast={forecast}
						/>
					</PhoneFrame>
				</State>
				<State label="Needs signing in">
					<Picture
						label={`Home's top with a bank that needs signing in: ${describeHome({ bankLine: BANK_LINES.signIn, rows: false })}`}
					>
						<HomeTop
							{...HOME_TOP}
							monthHeading={HOME_MONTH_HEADING}
							bankLine={BANK_LINES.signIn}
							forecast={forecast}
						/>
					</Picture>
				</State>
				<State label="Several banks need a look">
					<Picture
						label={`Home's top with several banks to look at: ${describeHome({ bankLine: BANK_LINES.several, rows: false })}`}
					>
						<HomeTop
							{...HOME_TOP}
							monthHeading={HOME_MONTH_HEADING}
							bankLine={BANK_LINES.several}
							forecast={forecast}
						/>
					</Picture>
				</State>
				<State label="Apple Card not updated for a week, on a phone">
					<PhoneFrame
						demo={false}
						label={`Home on a phone in the family app: ${describeHome({ appleLine: APPLE_LINE, bankDate: "Sep 28" })}`}
					>
						<HomeSketch
							appleLine={APPLE_LINE}
							bankDate="Sep 28"
							forecast={forecast}
						/>
					</PhoneFrame>
				</State>
				<State label="A bank and Apple Card, with one as-of date">
					<Picture
						label={`Home's top with a bank and Apple Card: ${describeHome({ bankLine: BANK_LINES.stale, appleLine: APPLE_LINE, bankDate: "Sep 28", rows: false })}`}
					>
						<HomeTop
							{...HOME_TOP}
							monthHeading={HOME_MONTH_HEADING}
							bankLine={BANK_LINES.stale}
							appleLine={APPLE_LINE}
							bankDate="Sep 28"
							forecast={forecast}
						/>
					</Picture>
				</State>
				<UseSpec spec={BANK_LINE_SPEC} />
			</Specimen>
			<Specimen
				id="budget-sheet"
				title="BudgetSheet"
				tier="visual"
				components={["BudgetSheet", "MoneyInput", "TransactionsButton"]}
				sentence="A category's budget sheet from Home: its name, what's spent this month (or what was refunded) and its counted transactions, then one labeled amount from this month on, with Round to and the last-month and 3-month average chips. Cancel and the backdrop close it and return focus to the row; a refused amount keeps the sheet open and says why in words."
			>
				<State label="At rest: Groceries at $600.00, with last month's and the 3-month average chips">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<BudgetSheet
							{...groceriesSheet}
							id="ds-budget-rest"
							value="600.00"
						/>
					</div>
				</State>
				<State label="With cents: the amount reads $612.45, so Round to offers $613">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<BudgetSheet
							{...groceriesSheet}
							id="ds-budget-cents"
							value="612.45"
						/>
					</div>
				</State>
				<State label="A refused amount: the field is marked, and the words the server gives sit under it">
					<div
						inert
						class="max-w-xl rounded-t-sheet border border-rule bg-paper p-5"
					>
						<BudgetSheet
							{...groceriesSheet}
							id="ds-budget-refused"
							value="six hundred"
							error={refusal.ok ? undefined : refusal.error}
						/>
					</div>
				</State>
			</Specimen>
		</Group>
	);
}

/** The sample page's selectable rows, 25 to a page as the list draws it. */

function fullTrends(): Extract<TrendsPage, { kind: "full" }> {
	const page = buildTrends(TRENDS_INPUT);

	if (page.kind !== "full")
		throw new Error("The catalog's Trends sample must be a full page");

	return page;
}

const TRENDS_FULL = fullTrends();

// SAFETY: the mock's Trends sample (TRENDS_INPUT, imported above) has a goingWell row, and the catalog draws the first one.
const GOING_WELL_ROW = TRENDS_FULL.goingWell[0] as TrendRowData;

// SAFETY: the mock's Trends sample (TRENDS_INPUT, imported above) has a worthALook row, and the catalog draws the first one.
const WORTH_A_LOOK_ROW = TRENDS_FULL.worthALook[0] as TrendRowData;

// SAFETY: the mock's Trends sample (TRENDS_INPUT, imported above) has an others row, and the catalog draws the first one.
const OTHER_ROW = TRENDS_FULL.others[0] as TrendRowData;

const monthPoints = (cents: number[]): MonthPoint[] =>
	cents.map((c, i) => ({
		month: `2026-${String(10 - cents.length + 1 + i).padStart(2, "0")}`,
		cents: c,
		partial: i === cents.length - 1,
	}));

const rowOf = (
	name: string,
	cents: number[],
	line: string,
	icon = "groceries",
	color = "cat-blue",
	note: string | null = null,
): TrendRowData => {
	const months = monthPoints(cents);

	return {
		id: 0,
		name,
		icon,
		color,
		line,
		run: 0,
		note,
		months,
		label: monthsLabel(months, "Spending"),
	};
};

/** A row whose first month is a part month: history started on `from`, after the month's 1st. */
const withPart = (row: TrendRowData, from: string): TrendRowData => {
	const months = row.months.map((m, i) =>
		i === 0 ? { ...m, part: { from } } : m,
	);

	return { ...row, months, label: monthsLabel(months, "Spending") };
};

const TREND_ROW_STATES = [
	{
		label: "Going well: under budget three or more months running",
		row: GOING_WELL_ROW,
	},
	{
		label: "Worth a look: up three or more months running",
		row: WORTH_A_LOOK_ROW,
	},
	{
		label:
			"Worth a look and also under budget three or more months running: a muted second line says it still is",
		row: rowOf(
			"Groceries",
			[64000, 65500, 67000, 68500, 69000, 20000],
			"Up 3 months running",
			"groceries",
			"cat-blue",
			"Still under budget",
		),
	},
	{ label: "Every other category: last month's amount", row: OTHER_ROW },
	{
		label: "A short history: three months in, the bars sit at the right",
		row: rowOf("Groceries", [81000, 86000, 19600], "$860 in September"),
	},
	{
		label:
			"History started mid-July: July is a part month, so its small bar is striped and the text says from when",
		row: withPart(
			rowOf("Groceries", [43000, 79000, 86000, 19600], "$860 in September"),
			"2026-07-12",
		),
	},
	{
		label:
			"Refunds outweighed spending one month: a thin line, the amount in words",
		row: rowOf(
			"Kids",
			[24000, 26000, -2000, 6000],
			"-$20 in August",
			"kids",
			"cat-ochre",
		),
	},
	{
		label: "A long name truncates; the line stays whole",
		row: rowOf(
			"Dog walking, boarding and vet visits for Biscuit",
			[9000, 12000, 15000, 3000],
			"$150 in September",
			"list",
			"cat-slate",
		),
	},
];

/** What a picture of Trends shows, in words, built from the page it draws. */
function describeTrends(page: TrendsPage): string {
	if (page.kind === "empty")
		return "Trends with nothing to show yet: No spending to show yet. Trends fill in as your transactions arrive. Open Accounts";

	if (page.kind === "early")
		return `Trends with nothing to compare yet: Spent so far in ${page.monthName} ${trendsAmount(page.soFarCents)}. All spending. ${page.label} Trends fill in as months pass. Tally started in ${page.startMonthName}.`;

	const rows = (list: { name: string; line: string }[]) =>
		list.map((r) => `${r.name} ${r.line}`).join(", ");

	const parts = [
		`Spent so far in ${page.monthName} ${trendsAmount(page.soFarCents)}`,
		page.sentence,
		`${page.caption}: ${page.changes.map((c) => `${c.name} ${c.words}`).join(", ")}`,
		...(page.goingWell.length > 0
			? [`Going well: ${rows(page.goingWell)}`]
			: []),
		...(page.worthALook.length > 0
			? [`Worth a look: ${rows(page.worthALook)}`]
			: []),
		...(page.others.length > 0
			? [`Every other category, ${page.rangeLabel}: ${rows(page.others)}`]
			: []),
	];

	return parts.join(". ").replaceAll("..", ".");
}

/** An early-state page, for its bars; the catalog's samples are known to be early. */
function earlyPage(input: typeof TRENDS_EARLY_INPUT) {
	const page = buildTrends(input);

	if (page.kind !== "early")
		throw new Error("The catalog's early Trends sample must be an early page");

	return page;
}

// What's spent so far, and the sentence the same function the page uses writes for it.
const TRENDS_TOP_STATES = [
	["Less than by this time last month", 124000, 133000],
	["More", 168800, 155600],
	["Within a dollar, in words: never “$0 less”", 0, 0],
] as const;

export function TrendsGroup() {
	const partPage = buildTrends(TRENDS_PART_INPUT);
	const early = earlyPage(TRENDS_EARLY_INPUT);
	const firstMonth = earlyPage(TRENDS_FIRST_MONTH_INPUT);
	const empty = buildTrends(TRENDS_EMPTY_INPUT);

	// SAFETY: TRENDS_FULL.changes has the mock's first change row, which the ChangeRow below draws.
	return (
		<Group id="trends" title="Trends">
			<Specimen
				id="trends-top"
				title="TrendsTop"
				tier="visual"
				components={["TrendsTop"]}
				sentence="The one thing on Trends (P23 D, P24 A): what's spent so far this month as the serif number, then a sentence written by code comparing it with the same days last month, with a Why? to the rule behind it."
			>
				{TRENDS_TOP_STATES.map(([label, now, then]) => {
					const sentence = compareSentence(now, then, "2026-09");

					return (
						<State label={label}>
							<Picture
								label={`Spent so far in October ${trendsAmount(now)}. ${sentence}`}
							>
								<TrendsTop
									month="October"
									spent={trendsAmount(now)}
									sentence={sentence}
								/>
							</Picture>
						</State>
					);
				})}
			</Specimen>
			<Specimen
				id="trend-group"
				title="TrendGroup"
				tier="visual"
				components={["TrendGroup"]}
				sentence="A small muted heading over a ruled list: Going well takes a check in ok, Worth a look an up arrow in ink (a word and an icon, never color alone); the changes and every other category have a plain heading. No group carries a Why? (decision 121): Trends' headline keeps the page's one."
			>
				<State label="Going well">
					<div class="max-w-xl">
						<Picture label="Going well, over one category row.">
							<TrendGroup
								id="ds-going-well"
								title="Going well"
								icon="check"
								tone="text-ok"
							>
								<TrendRow {...GOING_WELL_ROW} id="ds-group-good" />
							</TrendGroup>
						</Picture>
					</div>
				</State>
				<State label="Worth a look">
					<div class="max-w-xl">
						<Picture label="Worth a look, over one category row.">
							<TrendGroup
								id="ds-worth-a-look"
								title="Worth a look"
								icon="arrow-up"
								tone="text-ink"
							>
								<TrendRow {...WORTH_A_LOOK_ROW} id="ds-group-watch" />
							</TrendGroup>
						</Picture>
					</div>
				</State>
				<State label="A plain heading: the range the changes cover">
					<div class="max-w-xl">
						<Picture label="Oct 1–5 against Sep 1–5, over one category's change.">
							<TrendGroup id="ds-changes" title={TRENDS_FULL.caption}>
								<ChangeRow {...(TRENDS_FULL.changes[0] as ChangeData)} />
							</TrendGroup>
						</Picture>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="trend-row"
				title="TrendRow"
				tier="visual"
				components={["TrendRow"]}
				sentence="One category on Trends: its icon, name, a line of words (“4 months under budget”, “Up 3 months running”, “$150 in September”) and six small ink bars, scaled to the row's tallest month; the last, the month still going, is a dashed outline. The first month of history, when it may be only part of a month, is striped like MonthBars'. The bars carry their amounts in words for a screen reader, with from when for a part month."
			>
				{TREND_ROW_STATES.map((s, i) => (
					<State label={s.label}>
						<Picture label={`${s.row.name}, ${s.row.line}. ${s.row.label}`}>
							<ul>
								<TrendRow {...s.row} id={`ds-row-${i}`} />
							</ul>
						</Picture>
					</State>
				))}
			</Specimen>
			<Specimen
				id="change-row"
				title="ChangeRow"
				tier="visual"
				components={["ChangeRow"]}
				sentence="One category's change since the same days last month, in words with an arrow (“Up $31”). Spending more isn't a status, so it stays ink: green and brick mean on track and over budget. Equal amounts say “No change” with no arrow."
			>
				{TRENDS_FULL.changes.slice(0, 2).map((change) => (
					<State label={change.direction === "up" ? "Up" : "Down"}>
						<Picture
							label={`${change.name}, ${change.detail}. ${change.words}`}
						>
							<ul>
								<ChangeRow {...change} />
							</ul>
						</Picture>
					</State>
				))}
				<State label="Money counted but in no category, in Home's words, with its own muted icon">
					<Picture label="Needs a category, $23, was $0. Up $23">
						<ul>
							<ChangeRow
								name="Needs a category"
								icon="list"
								color=""
								detail="$23, was $0"
								direction="up"
								words="Up $23"
							/>
						</ul>
					</Picture>
				</State>
				<State label="The same amount: no arrow">
					<Picture label="Gas, $48, was $48. No change">
						<ul>
							<ChangeRow
								name="Gas"
								icon="gas"
								color="cat-slate"
								detail="$48, was $48"
								direction="same"
								words="No change"
							/>
						</ul>
					</Picture>
				</State>
			</Specimen>
			<Specimen
				id="month-bars"
				title="MonthBars"
				tier="visual"
				components={["MonthBars"]}
				sentence="All spending by month as bars on ledger rules with each amount above it: Trends' early state, before there's a full month to compare (P31). The month still going is a dashed outline that says “so far”. The first month of history may be only part of a month, so its bar is striped and its text alternative says it's a part month and from when."
			>
				<State label="Tally started last month: its first month, September, is striped (a part month, from Sep 12)">
					<Picture label={early.label}>
						<MonthBars
							id="ds-bars-early"
							months={early.months}
							label={early.label}
						/>
					</Picture>
				</State>
				<State label="Tally's very first month: striped, and still going, so dashed">
					<Picture label={firstMonth.label}>
						<MonthBars
							id="ds-bars-first"
							months={firstMonth.months}
							label={firstMonth.label}
						/>
					</Picture>
				</State>
				<State label="Nothing spent yet this month: a sliver, never a missing bar">
					<Picture label="All spending by month: October so far $0.">
						<MonthBars
							id="ds-bars-sliver"
							months={monthPoints([0])}
							label="All spending by month: October so far $0."
						/>
					</Picture>
				</State>
			</Specimen>
			<Specimen
				id="trends-screen"
				title="Trends, as a page"
				tier="visual"
				sentence="The page built from those parts (P23 D, P24 A, P31, P33 A): the one number and its sentence first, each category's change biggest first, then Going well, Worth a look and every other category with six small bars. One column, as wide as the Budget list on desktop."
			>
				<State label="A phone's first screen (390×844, less the tab bar)">
					<PhoneFrame
						label={`Trends on a phone's first screen, top to bottom: ${describeTrends(TRENDS_FULL)}`}
					>
						<TrendsScreen page={TRENDS_FULL} />
					</PhoneFrame>
				</State>
				<State label="Desktop: one column, wider">
					<Picture label={`Trends on desktop: ${describeTrends(TRENDS_FULL)}`}>
						<TrendsScreen page={TRENDS_FULL} />
					</Picture>
				</State>
				<State label="History started May 12: May is a part month, so its small bars are striped, and it isn't judged">
					<Picture label={`Trends: ${describeTrends(partPage)}`}>
						<TrendsScreen id="ds-screen-part" page={partPage} />
					</Picture>
				</State>
				<State label="One month in: all spending by month, and when Tally started">
					<PhoneFrame label={`Trends: ${describeTrends(early)}`}>
						<TrendsScreen id="ds-screen-early" page={early} />
					</PhoneFrame>
				</State>
				<State label="Tally's very first month">
					<Picture label={`Trends: ${describeTrends(firstMonth)}`}>
						<TrendsScreen id="ds-screen-first" page={firstMonth} />
					</Picture>
				</State>
				<State label="No transactions yet">
					<Picture label={`Trends: ${describeTrends(empty)}`}>
						<TrendsScreen page={empty} />
					</Picture>
				</State>
			</Specimen>
		</Group>
	);
}

// The ledger form's sample data, specimen-only (kept here, not in mock.ts): 50 categories, as the
// Add a bill sheet lists them, each with a line icon and a category color.

const FIRST_WEEK_PAY_DEPOSITS = [
	"2026-07-17",
	"2026-07-31",
	"2026-08-14",
	"2026-08-28",
	"2026-09-11",
	"2026-09-25",
	"2026-10-09",
].map((date) => ({ date, cents: 245000 }));

const FIRST_WEEK_PAY = {
	key: "ACME CORP PAYROLL",
	name: "Acme Corp",
	deposits: FIRST_WEEK_PAY_DEPOSITS,
	ids: FIRST_WEEK_PAY_DEPOSITS.map((_, i) => i + 1),
};

const FIRST_WEEK_GYM: BillSuggestion = {
	rawName: "GYM",
	bankText: "GYM",
	displayName: "Gym",
	amountCents: 4500,
	dueDay: 12,
	categoryId: null,
	chargeCount: 2,
};

/** The budgets step's sample categories (P125 E, #590): two with spending, and one with none. */
const FIRST_WEEK_MONTHS = [
	{ month: "2026-08", spentCents: 61000 },
	{ month: "2026-09", spentCents: 67400 },
];

const FIRST_WEEK_GROCERIES: BudgetAsk = {
	id: 1,
	name: "Groceries",
	icon: "groceries",
	color: "cat-blue",
	months: FIRST_WEEK_MONTHS,
	suggestion: { amountCents: 65000, months: FIRST_WEEK_MONTHS },
};

const FIRST_WEEK_GAS: BudgetAsk = {
	id: 3,
	name: "Gas",
	icon: "gas",
	color: "cat-slate",
	months: [
		{ month: "2026-08", spentCents: 0 },
		{ month: "2026-09", spentCents: 0 },
	],
	suggestion: null,
};

const FIRST_WEEK_NEEDS = { count: 86, meanCents: 32000 };

/**
 * The question screens' fixtures (P142 A, #773), in the FIRST_WEEK_* style: Chase, October 2026, ACME CORP PAYROLL. The pay
 * deposits are FIRST_WEEK_PAY's (every other Friday, $2,450); the others change one thing each.
 */
const SETUP_PAY_VARYING: PayMerchant = {
	key: "ACME CORP PAYROLL",
	name: "Acme Corp",
	deposits: [
		{ date: "2026-07-03", cents: 230000 },
		{ date: "2026-07-29", cents: 240000 },
		{ date: "2026-08-21", cents: 260000 },
		{ date: "2026-09-04", cents: 250000 },
		{ date: "2026-09-30", cents: 245000 },
		{ date: "2026-10-02", cents: 255000 },
		{ date: "2026-10-09", cents: 235000 },
	],
	ids: [1, 2, 3, 4, 5, 6, 7],
};

const SETUP_PAY_ONCE: PayMerchant = {
	key: "ACME CORP PAYROLL",
	name: "Acme Corp",
	deposits: [{ date: "2026-10-09", cents: 245000 }],
	ids: [7],
};

/** Eight repeat charges Tally keeps in one tap: five shown, three folded (the bills step's sample). */
const SETUP_CHARGES: BillSuggestion[] = [
	{
		rawName: "NETFLIX.COM",
		bankText: "NETFLIX.COM",
		displayName: "Netflix",
		amountCents: 1549,
		dueDay: 5,
		categoryId: 1,
		chargeCount: 2,
	},
	{
		rawName: "SPOTIFY",
		bankText: "SPOTIFY",
		displayName: "Spotify",
		amountCents: 1199,
		dueDay: 9,
		categoryId: 1,
		chargeCount: 2,
	},
	{
		rawName: "T-MOBILE",
		bankText: "T-MOBILE",
		displayName: "Phone",
		amountCents: 8500,
		dueDay: 12,
		categoryId: 5,
		chargeCount: 2,
	},
	{
		rawName: "XFINITY",
		bankText: "XFINITY",
		displayName: "Internet",
		amountCents: 6500,
		dueDay: 20,
		categoryId: 6,
		chargeCount: 2,
	},
	{
		rawName: "GEICO",
		bankText: "GEICO",
		displayName: "Car insurance",
		amountCents: 14000,
		dueDay: 14,
		categoryId: 4,
		chargeCount: 2,
	},
	{
		rawName: "WATER CO",
		bankText: "WATER CO",
		displayName: "Water",
		amountCents: 1500,
		dueDay: 3,
		categoryId: 6,
		chargeCount: 2,
	},
	{
		rawName: "ICLOUD",
		bankText: "ICLOUD",
		displayName: "Cloud storage",
		amountCents: 1600,
		dueDay: 17,
		categoryId: 7,
		chargeCount: 2,
	},
	{
		rawName: "MAGAZINE",
		bankText: "MAGAZINE",
		displayName: "Magazine",
		amountCents: 1600,
		dueDay: 22,
		categoryId: 7,
		chargeCount: 2,
	},
];

/** Twelve suggestions that sum to $4,050 a month (405000 cents), each from August and September (the 12 budgets picture). */
const SETUP_TWELVE: BudgetAsk[] = (
	[
		[1, "Groceries", "groceries", "cat-blue", 65000, 61000, 67400],
		[2, "Eating Out", "eating-out", "cat-plum", 23000, 21800, 23100],
		[3, "Gas", "gas", "cat-slate", 17000, 16200, 17100],
		[4, "Kids", "kids", "cat-ochre", 29000, 28000, 29600],
		[5, "Car & Transport", "car", "cat-ochre", 34000, 33000, 34800],
		[6, "Utilities", "utilities", "cat-blue", 18000, 17000, 17600],
		[7, "Subscriptions", "subscriptions", "cat-plum", 6000, 5200, 5800],
		[8, "Shopping", "shopping", "cat-slate", 22000, 21000, 22600],
		[9, "Personal Care", "personal-care", "cat-ochre", 9000, 7800, 8400],
		[10, "Health", "health", "cat-brown", 12000, 10400, 11700],
		[11, "Entertainment", "entertainment", "cat-blue", 15000, 14000, 15000],
		[12, "Rent", "rent", "cat-brown", 155000, 154000, 156000],
	] as const
).map(([id, name, icon, color, cents, aug, sep]) => {
	const months = [
		{ month: "2026-08", spentCents: aug },
		{ month: "2026-09", spentCents: sep },
	];

	return {
		id,
		name,
		icon,
		color,
		months,
		suggestion: { amountCents: cents, months },
	};
});

/** The month the setup answers take effect from: the sample's own month (October 2026). */
const FIRST_WEEK_MONTH = FIRST_WEEK_TODAY.slice(0, 7);

const SETUP_BLANK_ERROR = {
	text: "Enter a dollar amount, like 250 or 250.50.",
	typed: "lots",
};

/** The finish's drawn rows (P142 A, decision 148, #774): the drawing's own numbers, in cents, worded by finish.ts. */
const FINISH_PAY = (name: string) =>
	finishPayLine({ name, deposits: FIRST_WEEK_PAY_DEPOSITS });

const FINISH_BILLS = finishBillsLine(8, 124000);
const FINISH_BUDGETS = finishBudgetsLine(12, 405000);
const FINISH_SAVINGS = finishSavingsLine(15000);

export function FirstWeekGroup() {
	// SAFETY: SETUP_CHARGES[0] is the Netflix charge the one-charge state below keeps as a bill.
	return (
		<Group id="first-week" title="A new family's first week">
			<Specimen
				id="step-bar"
				title="StepBar"
				tier="visual"
				components={["StepBar"]}
				sentence="Setup's step bar (P142 A, decision 148): where setup is, in words, over four short segments, one inked for each step done and the next half inked. The words say it; the segments are hidden from screen readers."
			>
				<State label="Reading your bank: step 1 done">
					<StepBar done={1} label={READING_STEP} />
				</State>
				<State label="A question: step 2 of 4">
					<StepBar done={1} label="Step 2 of 4 · Your pay" />
				</State>
				<State label="The last question">
					<StepBar done={3} label="Step 4 of 4 · Your budgets" />
				</State>
				<State label="Setup done">
					<StepBar done={4} label="Setup done" />
				</State>
			</Specimen>
			<Specimen
				id="setup-welcome"
				title="SetupWelcome"
				tier="visual"
				components={["SetupWelcome", "SetupScreen"]}
				sentence="The welcome, setup's first screen before a bank (P142 A, decision 148): what Tally does, the four steps with what each is for and how long it takes, and Link your bank, the one button, at the screen's foot with the line that Tally can only read the bank. In the family app only, until a bank is linked."
			>
				<State label="Before a bank: Link your bank at the foot">
					<SetupFrame label="Before a bank: Link your bank at the foot">
						<SetupWelcome
							linkBank={
								<Button type="button" class="w-full">
									Link your bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="With Plaid off: the line alone">
					<SetupFrame label="With Plaid off: the line alone">
						<SetupWelcome />
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_WELCOME_SPEC} />
			</Specimen>
			<Specimen
				id="setup-reading"
				title="SetupReading"
				tier="visual"
				components={["SetupReading", "SortBar", "EmailLine"]}
				sentence="Reading your bank, setup's screen from a bank linked until the questions open (P142 A, decisions 146, 148 and 150): the step bar, where Tally is (reading, sorting with its bar, taking longer than usual, or waiting for the daily run when Sort right away is off), what comes next, Notify me on this device, Your banks, the email line until the email has reached someone, and Link another bank at the foot. The page checks in every 30 seconds while its tab is on screen and refreshes while Tally reads or sorts, so it moves on to the questions by itself; this drawing does not, since a picture fires nothing by itself."
			>
				<State label="Reading, one bank: its history coming in, the page updating, Notify me, the email line">
					<SetupFrame label="Reading your bank, reading, one bank: its history coming in, the page updating, Notify me, the email line">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								historyIn: false,
								refreshes: true,
								emailed: false,
								total: 86,
							})}
							polls={false}
							notify={{
								vapidKey: NOTIFY_FAKE_KEY,
								shown: "off",
								idSuffix: "setup-reading",
							}}
							yourBanks={{
								banks: [CHASE_READING],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="Sorting: the count and its bar">
					<SetupFrame label="Reading your bank, sorting: the count and its bar">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								sorting: true,
								sorted: 318,
								total: 412,
								refreshes: true,
								emailed: false,
							})}
							polls={false}
							yourBanks={{
								banks: [CHASE_IN],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="Two banks: from 2 banks, and each bank's state">
					<SetupFrame label="Reading your bank, two banks: from 2 banks, and each bank's state">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								bankCount: 2,
								historyIn: false,
								refreshes: true,
								emailed: false,
								total: 498,
							})}
							polls={false}
							yourBanks={{
								banks: [CHASE_IN, AMEX_READING],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="Taking longer than usual: the count and its bar, and Tally keeps trying">
					<SetupFrame label="Reading your bank, taking longer than usual: the count and its bar, and Tally keeps trying">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								sorting: true,
								slow: true,
								sorted: 900,
								total: 1500,
								emailed: false,
							})}
							polls={false}
							yourBanks={{
								banks: [CHASE_IN],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="Waiting for the daily run (Sort right away off, decision 150): the run's hour, no count and no bar">
					<SetupFrame label="Reading your bank, waiting for the daily run (Sort right away off, decision 150): the run's hour, no count and no bar">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								sorting: true,
								waitsForRun: true,
								runTime: "5 AM",
								sorted: 0,
								total: 412,
								emailed: false,
							})}
							polls={false}
							yourBanks={{
								banks: [CHASE_IN],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="Waiting for the daily run in London in summer: 10 AM">
					<SetupFrame label="Reading your bank, waiting for the daily run in London in summer: 10 AM">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								sorting: true,
								waitsForRun: true,
								runTime: "10 AM",
								sorted: 0,
								total: 412,
								emailed: false,
							})}
							polls={false}
							yourBanks={{
								banks: [CHASE_IN],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="A bank that needs signing in: its line and Fix, and Paused in its row">
					<SetupFrame label="Reading your bank, a bank that needs signing in: its line and Fix, and Paused in its row">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								bankCount: 2,
								historyIn: false,
								emailed: false,
								total: 498,
							})}
							polls={false}
							bankLine={["American Express needs signing in"]}
							yourBanks={{
								banks: [CHASE_IN, AMEX_PAUSED],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<State label="The email has reached someone, and notifications are on: no email line">
					<SetupFrame label="Reading your bank, the email has reached someone, and notifications are on: no email line">
						<SetupReading
							view={firstWeek("reading", {
								bankName: "Chase",
								sorting: true,
								sorted: 318,
								total: 412,
								refreshes: true,
								emailed: true,
							})}
							polls={false}
							notify={{
								vapidKey: NOTIFY_FAKE_KEY,
								shown: "on",
								idSuffix: "setup-reading-on",
							}}
							yourBanks={{
								banks: [CHASE_IN],
								today: FIRST_WEEK_TODAY,
								polls: false,
							}}
							linkBank={
								<Button kind="secondary" type="button" class="w-full">
									Link another bank
								</Button>
							}
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_READING_SPEC} />
			</Specimen>
			<Specimen
				id="setup-pay"
				title="SetupPay"
				tier="visual"
				components={["SetupPay"]}
				sentence="Setup's pay question as one screen (P142 A, decision 148): the step bar, “Is this your pay?”, the bank's deposits on a ruled card, and Yes or No at the foot. Three states: every other Friday, varying amounts with no cadence, and a single deposit."
			>
				<State label="Every other Friday, seven deposits: the last three shown, And 4 earlier, and Yes or No at the foot">
					<SetupFrame label="Pay, every other Friday: seven deposits of $2,450, the last three shown and And 4 earlier">
						<SetupPay
							merchant={FIRST_WEEK_PAY}
							focus={false}
							idSuffix="pay-cadence"
						/>
					</SetupFrame>
				</State>
				<State label="Varying amounts and irregular dates: the range, and no cadence">
					<SetupFrame label="Pay, varying amounts from $2,300 to $2,600 on irregular dates: the range and the count, no cadence">
						<SetupPay
							merchant={SETUP_PAY_VARYING}
							focus={false}
							idSuffix="pay-varying"
						/>
					</SetupFrame>
				</State>
				<State label="A single deposit: once, on its day">
					<SetupFrame label="Pay, a single deposit: Once, on Oct 9">
						<SetupPay
							merchant={SETUP_PAY_ONCE}
							focus={false}
							idSuffix="pay-once"
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_PAY_SPEC} />
			</Specimen>
			<Specimen
				id="setup-bills"
				title="SetupBills, SkippedSteps"
				tier="visual"
				components={["SetupBills", "SkippedSteps"]}
				sentence="Setup's bills question as one screen (P142 A, decision 148): the found charges on a ruled list with their total, what waits in Possible bills, and Keep these at the foot. When a step before it asked nothing, its note shows above the question."
			>
				<State label="Eight charges: five shown, three folded, and one waiting in Possible bills">
					<SetupFrame label="Bills, eight charges: five shown, three more folded, the total, and one more waiting in Possible bills">
						<SetupBills
							keep={SETUP_CHARGES}
							waiting={[FIRST_WEEK_GYM]}
							focus={false}
							idSuffix="bills-eight"
						/>
					</SetupFrame>
				</State>
				<State label="One charge: Keep this one as a bill?">
					<SetupFrame label="Bills, one charge: Keep this one as a bill?">
						<SetupBills
							keep={[SETUP_CHARGES[0] as BillSuggestion]}
							waiting={[]}
							focus={false}
							idSuffix="bills-one"
						/>
					</SetupFrame>
				</State>
				<State label="Eight charges after a pay step with nothing to ask: its note under the step bar">
					<SetupFrame label="Bills, eight charges after a pay step with nothing to ask: its skipped note under the step bar">
						<SetupBills
							keep={SETUP_CHARGES}
							waiting={[]}
							focus={false}
							skipped={[skippedPay()]}
							idSuffix="bills-after-pay"
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_BILLS_SPEC} />
			</Specimen>
			<Specimen
				id="setup-budgets"
				title="SetupBudgets"
				tier="visual"
				components={["SetupBudgets", "SkippedSteps"]}
				sentence="Setup's budgets question, keep all (P142 A, decision 148): the suggestions with their icons and months, the ruled total and Keep all at the foot, or Go one at a time. Steps before it with nothing to ask show their notes above the question."
			>
				<State label="Twelve suggestions: five shown, seven folded, the ruled total of $4,050 a month, and Needs a category">
					<SetupFrame label="Budgets, twelve suggestions: five shown, seven more folded, the total of $4,050 a month, and Needs a category">
						<SetupBudgets
							asks={SETUP_TWELVE}
							month={FIRST_WEEK_MONTH}
							needs={FIRST_WEEK_NEEDS}
							focus={false}
							idSuffix="budgets-twelve"
						/>
					</SetupFrame>
				</State>
				<State label="One suggestion: Keep this budget?">
					<SetupFrame label="Budgets, one suggestion: Keep this budget?">
						<SetupBudgets
							asks={[FIRST_WEEK_GROCERIES]}
							month={FIRST_WEEK_MONTH}
							needs={null}
							focus={false}
							idSuffix="budgets-one"
						/>
					</SetupFrame>
				</State>
				<State label="Twelve after the pay and bills steps had nothing to ask: two notes above the question, the bills one with its Possible bills link">
					<SetupFrame label="Budgets, twelve after the pay and bills steps had nothing to ask: two notes, and one more waiting in Possible bills">
						<SetupBudgets
							asks={SETUP_TWELVE}
							month={FIRST_WEEK_MONTH}
							needs={null}
							focus={false}
							skipped={[skippedPay(), skippedBills(1)]}
							idSuffix="budgets-after"
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_BUDGETS_SPEC} />
			</Specimen>
			<Specimen
				id="setup-one-budget"
				title="SetupOneBudget"
				tier="visual"
				components={["SetupOneBudget"]}
				sentence="Setup's budgets question one category at a time (P142 A, decision 148): the bank's numbers, Tally's suggestion with Yes, Another amount for the amount field, and Skip this one; a category with no history asks for a blank amount."
			>
				<State label="With a suggestion: Yes, $650, Skip this one, and Another amount closed">
					<SetupFrame label="One budget, with a suggestion: Make $650 a month your Groceries budget?, Yes, $650, and Skip this one">
						<SetupOneBudget
							ask={FIRST_WEEK_GROCERIES}
							month={FIRST_WEEK_MONTH}
							needs={FIRST_WEEK_NEEDS}
							focus={false}
							error={null}
							amountOpen={false}
							idSuffix="one-suggested"
						/>
					</SetupFrame>
				</State>
				<State label="Another amount, open: the field holds Tally's suggestion, and Save this budget keeps it as typed">
					<SetupFrame label="One budget, Another amount open: the field holds $650.00, and Save this budget">
						<SetupOneBudget
							ask={FIRST_WEEK_GROCERIES}
							month={FIRST_WEEK_MONTH}
							needs={FIRST_WEEK_NEEDS}
							focus={false}
							error={null}
							amountOpen
							idSuffix="one-amount"
						/>
					</SetupFrame>
				</State>
				<State label="A refused amount: the field keeps what was typed, with its error under it">
					<SetupFrame label="One budget, a refused amount: the field keeps lots, with its words under it">
						<SetupOneBudget
							ask={FIRST_WEEK_GROCERIES}
							month={FIRST_WEEK_MONTH}
							needs={FIRST_WEEK_NEEDS}
							focus={false}
							error={SETUP_BLANK_ERROR}
							amountOpen={false}
							idSuffix="one-refused"
						/>
					</SetupFrame>
				</State>
				<State label="No history: a blank amount, Save this budget and Skip this one">
					<SetupFrame label="One budget, no history: Do you want a Gas budget?, a blank amount, and Save this budget">
						<SetupOneBudget
							ask={FIRST_WEEK_GAS}
							month={FIRST_WEEK_MONTH}
							needs={FIRST_WEEK_NEEDS}
							focus={false}
							error={null}
							amountOpen={false}
							idSuffix="one-history"
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_ONE_BUDGET_SPEC} />
			</Specimen>
			<Specimen
				id="setup-savings"
				title="SetupSavings"
				tier="visual"
				components={["SetupSavings", "SkippedSteps"]}
				sentence="Setup's savings question, the budgets step's last (P142 A, decision 148): Save some each month? with the money input from this month on, and Save it or Not now at the foot. A budgets step that asked nothing shows its note above it."
			>
				<State label="Blank: Save some each month?, the field from October on, Save it and Not now">
					<SetupFrame label="Savings, blank: Save some each month? with an empty amount from October on, Save it and Not now">
						<SetupSavings
							month={FIRST_WEEK_MONTH}
							focus={false}
							error={null}
							idSuffix="savings-blank"
						/>
					</SetupFrame>
				</State>
				<State label="A refused amount: the field keeps what was typed, with its words under it">
					<SetupFrame label="Savings, a refused amount: the field keeps 0, with its words under it">
						<SetupSavings
							month={FIRST_WEEK_MONTH}
							focus={false}
							error={{ text: SAVINGS_BLANK_WORDS, typed: "0" }}
							idSuffix="savings-refused"
						/>
					</SetupFrame>
				</State>
				<State label="After a budgets step with nothing to ask: its note above the question">
					<SetupFrame label="Savings, after a budgets step with nothing to ask: Every category already has a budget.">
						<SetupSavings
							month={FIRST_WEEK_MONTH}
							focus={false}
							error={null}
							skipped={[skippedBudgets("every-category-budgeted")]}
							idSuffix="savings-after"
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_SAVINGS_SPEC} />
			</Specimen>
			<Specimen
				id="setup-finish"
				title="SetupFinish"
				tier="visual"
				components={["SetupFinish"]}
				sentence="Setup's finish (P142 A, decision 148): the step bar full, You're set up., the month's Safe to spend with one sentence on what it is, what each step set up, and Go to Home. A step that set nothing has no row."
			>
				<State label="Everything set up: a row for each step, the month's number, and the sort line">
					<SetupFrame label="Finish, everything set up: a row for each step, Safe to spend $1,284, and the sort line under Go to Home">
						<SetupFinish
							month={FIRST_WEEK_MONTH}
							safeCents={128400}
							rows={{
								pay: [FINISH_PAY("ACME Corp")],
								bills: FINISH_BILLS,
								budgets: FINISH_BUDGETS,
								savings: FINISH_SAVINGS,
							}}
							sortsOnArrival
							focus={false}
						/>
					</SetupFrame>
				</State>
				<State label="Two employers: one Pay row with both, no Savings row, and no sort line">
					<SetupFrame label="Finish, two employers: one Pay row with both, no Savings row, and no sort line, Safe to spend $1,284">
						<SetupFinish
							month={FIRST_WEEK_MONTH}
							safeCents={128400}
							rows={{
								pay: [FINISH_PAY("ACME Corp"), FINISH_PAY("Riverside Clinic")],
								bills: FINISH_BILLS,
								budgets: FINISH_BUDGETS,
								savings: null,
							}}
							sortsOnArrival={false}
							focus={false}
						/>
					</SetupFrame>
				</State>
				<State label="Nothing to set up: no What you set up and no rows, the month's number, and the sort line">
					<SetupFrame label="Finish, nothing to set up: no What you set up and no rows, Safe to spend $700, and the sort line under Go to Home">
						<SetupFinish
							month={FIRST_WEEK_MONTH}
							safeCents={70000}
							rows={{ pay: [], bills: null, budgets: null, savings: null }}
							sortsOnArrival
							focus={false}
						/>
					</SetupFrame>
				</State>
				<State label="A long employer name with no spaces, and a negative Safe to spend: the name wraps, the number keeps its minus sign">
					<SetupFrame label="Finish, a long employer name and a negative Safe to spend: the name wraps at its words, and −$45 keeps its minus sign">
						<SetupFinish
							month={FIRST_WEEK_MONTH}
							safeCents={-4500}
							rows={{
								pay: [FINISH_PAY("STATEOFCALIFORNIAEMPLOYMENTDEVELOPMENTDEPT")],
								bills: FINISH_BILLS,
								budgets: FINISH_BUDGETS,
								savings: FINISH_SAVINGS,
							}}
							sortsOnArrival
							focus={false}
						/>
					</SetupFrame>
				</State>
				<UseSpec spec={SETUP_FINISH_SPEC} />
			</Specimen>
		</Group>
	);
}

/** The whole catalog page body. */
