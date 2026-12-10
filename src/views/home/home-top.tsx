// Home's top (#92, decision 46 P1): what's safe to spend is the one thing, so on a phone it's on the
// first screen. The month is a small heading above it, Why? explains the amount, the status sentence
// says what it means, and the Band is the one next action. Things to try and the Budget list follow.
import type { Child } from "hono/jsx";
import { overdueBillsClause } from "../../budget";
import { formatCents } from "../../money";
import { BankBehind } from "../accounts/bank-line";
import { Band } from "../layout/band";
import { LedgerIllustration } from "../layout/illustration";
import { WhyLink } from "../layout/why-link";
import { headlineAmountClass, homeDrawingClass } from "../ui/headline-amount";

/** Safe to spend as Home shows it: whole dollars, a minus sign in front when it's negative. Start here uses it too. */
export function safeToSpendText(safeToSpendCents: number): string {
	return safeToSpendCents < 0
		? `−${formatCents(-safeToSpendCents, { wholeDollars: -safeToSpendCents >= 100 })}`
		: formatCents(safeToSpendCents, { wholeDollars: true });
}

type Props = {
	/** "September" */
	month: string;
	monthHeading?: Child;
	safeToSpendCents: number;
	/** The status sentence: "Eating Out is $36 over. Everything else is on track." */
	status: string;
	/** Bills Bills lists as overdue, said once on the status line, the over-budget one too (decision 167). */
	overdueBills?: number;
	/** Each connected bank that needs attention, in words (src/stale-bank.ts). */
	bankLine?: string[];
	/** Apple Card's reminder, in words, once it hasn't been updated for a week (src/apple-card/stale.ts). */
	appleLine?: string;
	/** The short date printed in the as-of tag. */
	bankDate?: string;
	dailyAmount?: string;
	forecast?: Child;
	/** Finished months are read-only and never show current-month alerts or projections. */
	currentMonth?: boolean;
	/** The one next action, when there is one, and its amount (decision 50). */
	band?: { href: string; text: Child; detail?: string; older?: number };
	/** False when no category has a budget this month: nothing can be over budget, so it's never brick (#519). */
	hasBudgets?: boolean;
	/** The status takes focus: a full redraw of Home after the first week's setup is gone (decision 146, home.tsx). */
	focusStatus?: boolean;
};

/**
 * The sentence Home's status line draws: the over-budget sentence while Safe to spend is below zero with a budget, otherwise
 * the status sentence. Home's announce for a redraw uses the same words the line draws.
 */
export function homeStatusWords(
	status: string,
	safeToSpendCents: number,
	hasBudgets: boolean,
	overdueBills = 0,
): string {
	return hasBudgets && safeToSpendCents < 0
		? `Over budget this month. Spending more takes it further over.${overdueBillsClause(overdueBills)}`
		: status;
}

/** The month, then Safe to spend, the status sentence, a stale-bank line when needed, and the Band. How this works is at Home's foot (HowFoot). */
export function HomeTop({
	month,
	monthHeading,
	safeToSpendCents,
	status,
	overdueBills = 0,
	bankLine,
	appleLine,
	band,
	bankDate,
	dailyAmount,
	forecast,
	currentMonth = true,
	hasBudgets = true,
	focusStatus = false,
}: Props) {
	const negative = safeToSpendCents < 0;
	const amount = safeToSpendText(safeToSpendCents);
	const over = hasBudgets && negative;

	return (
		<>
			{monthHeading ?? (
				<h1 class="font-serif text-2xl font-semibold tracking-tight">
					{month}
				</h1>
			)}
			<div class="mt-2 flex items-center justify-between gap-6">
				<div>
					<p class="text-lg text-muted">
						Safe to spend · <WhyLink section="budget" topic="safe to spend" />
					</p>
					<p
						class={`font-serif text-6xl font-semibold tabular-nums tracking-tight lg:text-7xl ${over ? "text-over" : ""} ${headlineAmountClass(amount)}`}
					>
						{/* One unbreakable run, so a minus sign never sits alone above its number (#500). The class is on this span, not the <p>, so the "as of" pill stays free to wrap onto its own line. */}
						<span class="whitespace-nowrap">{amount}</span>
						{currentMonth && bankDate && (
							<span class="ml-3 inline-flex min-h-8 items-center rounded-full border border-dashed border-muted px-3 align-middle font-sans text-sm font-normal text-muted">
								as of {bankDate}
							</span>
						)}
					</p>
				</div>
				{/* Below 390px, and wider for longer amounts, the notebook is left out so the row never spills (#500, P127 A, decision 116). */}
				<div class={`hidden shrink-0 ${homeDrawingClass(amount)}`}>
					<LedgerIllustration />
				</div>
			</div>
			<p
				class="mt-3 font-serif text-lg italic"
				tabindex={focusStatus ? -1 : undefined}
				autofocus={focusStatus}
			>
				{homeStatusWords(status, safeToSpendCents, hasBudgets, overdueBills)}
			</p>
			{currentMonth && bankLine && <BankBehind words={bankLine} />}
			{currentMonth && appleLine && (
				<BankBehind
					words={[appleLine]}
					icon="card"
					label="Upload"
					srLabel=" an Apple Card file in Accounts"
					href="/accounts/apple-card"
				/>
			)}
			{currentMonth && dailyAmount && (
				<p class="mt-1 text-muted">{dailyAmount}</p>
			)}
			{currentMonth && forecast}
			{band && (
				<div class={bankLine || appleLine ? "mt-2" : "mt-4"}>
					<Band href={band.href} detail={band.detail} older={band.older}>
						{band.text}
					</Band>
				</div>
			)}
		</>
	);
}
