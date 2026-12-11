import { DueRow } from "../../views/bills/due-row";
import { BottomSheet } from "../../views/ui/bottom-sheet";
import { Button } from "../../views/ui/button";
import { FoldedRow } from "../../views/ui/folded-row";
import { LedgerField } from "../../views/ui/ledger-field";
import { ProgressRow } from "../../views/ui/progress-row";
import {
	SheetCancel,
	SheetFooter,
	SheetPrimary,
} from "../../views/ui/sheet-footer";
import { Switch } from "../../views/ui/switch";
import { PROGRESS_ROWS } from "../mock";

import { AccountsGroup, Controls, Feedback, SettingsGroup } from "./controls";
import {
	Brand,
	Demo,
	Diagrams,
	Foundation,
	Intro,
	Keys,
	Shell,
} from "./foundation";
import { FirstWeekGroup, HomeTopGroup, TrendsGroup } from "./home";
import {
	Categorization,
	LEDGER_BANK_TEXT,
	LEDGER_GROCERIES,
	LedgerChips,
	LedgerChoice,
	LedgerForm,
	Rows,
	SuggestionsReview,
} from "./transactions";

export function Catalog() {
	return (
		<>
			<Intro />
			<Foundation />
			<Brand />
			<Shell />
			<HomeTopGroup />
			<FirstWeekGroup />
			<AccountsGroup />
			<SettingsGroup />
			<TrendsGroup />
			<Rows />
			<Categorization />
			<SuggestionsReview />
			<Controls />
			<LedgerForm />
			<Feedback />
			<Keys />
			<Demo />
			<Diagrams />
		</>
	);
}

/** The bottom sheet over sample rows, as it sits over Home or Transactions. */
export function SheetSpecimen() {
	return (
		<>
			<h1 class="font-serif text-5xl font-semibold tracking-tight">
				BottomSheet
			</h1>
			<p class="mt-2 text-muted">
				Visual: the sheet over sample rows. Escape, Cancel or the backdrop go
				back to the catalog. Opening this page plays the sheet's motion: it
				rises on a phone and slides in from the right on desktop.
			</p>
			<ul class="mt-6 max-w-xl">
				{PROGRESS_ROWS.map((s) => (
					<ProgressRow {...s.props} />
				))}
			</ul>
			<div hx-disable="">
				<BottomSheet
					labelledBy="ds-sheet-title"
					closeHref="/design-system#bottom-sheet"
				>
					<h2
						id="ds-sheet-title"
						class="font-serif text-4xl font-semibold tracking-tight"
						tabindex={-1}
						autofocus
					>
						Groceries
					</h2>
					<p class="mt-2 text-muted">
						On phones it rises from the bottom; on desktop it's a panel on the
						right. It is a modal (sheet.js): Escape or Cancel closes it, Tab
						stays inside it, and the page behind it is inert.
					</p>
					<div class="mt-4 flex flex-col gap-3 border-t border-rule pt-3">
						<p class="text-base text-ink">Income</p>
						<Switch
							id="ds-income"
							name="ds-income"
							value="1"
							label="Count as income"
						/>
					</div>
					<div class="mt-3 flex flex-col gap-2 border-t border-rule pt-3">
						<Switch
							id="ds-credit-reviewed"
							name="ds-credit-reviewed"
							value="1"
							label="Reviewed as a refund or other non-income credit"
							checked
						/>
					</div>
					<Button
						href="/design-system#bottom-sheet"
						kind="secondary"
						class="mt-6"
					>
						Cancel
					</Button>
				</BottomSheet>
			</div>
		</>
	);
}

/**
 * The ledger form on a sheet, with its footer pinned (P72 A, decision 80; gap E8): Category is open
 * with every category as a chip, so the middle scrolls, and Cancel and Save stay in view.
 */
export function LedgerSheetSpecimen() {
	return (
		<>
			<h1 class="font-serif text-5xl font-semibold tracking-tight">
				Ledger sheet
			</h1>
			<p class="mt-2 text-muted">
				Visual: the ledger form on a sheet, with Category open so the middle is
				long. Escape, Cancel or the backdrop go back to the Ledger form group.
				The middle scrolls; Cancel and Save stay in view on a phone and on
				desktop. Save is drawn only: the catalog's CSP lets no form post.
			</p>
			<ul class="mt-6 max-w-xl">
				{PROGRESS_ROWS.map((s) => (
					<ProgressRow {...s.props} />
				))}
			</ul>
			<div hx-disable="">
				<BottomSheet
					labelledBy="ledger-sheet-title"
					closeHref="/design-system#ledger-form"
					footer={
						<SheetFooter>
							<SheetCancel href="/design-system#ledger-form" />
							<SheetPrimary
								id="ledger-sheet-save"
								form="ledger-sheet-form"
								busyLabel="Saving…"
							>
								Save
							</SheetPrimary>
						</SheetFooter>
					}
				>
					<h2
						id="ledger-sheet-title"
						class="font-serif text-2xl font-semibold tracking-tight"
						tabindex={-1}
						autofocus
					>
						Add a bill
					</h2>
					<form
						id="ledger-sheet-form"
						method="post"
						action="/design-system/ledger-sheet"
						class="mt-4 flex flex-col gap-5"
						hx-disabled-elt="#ledger-sheet-save"
						hx-indicator="#ledger-sheet-save"
					>
						<LedgerField
							id="ledger-sheet-amount"
							name="amount"
							label="Amount"
							value="1500.00"
							big
							prefix="$"
							inputmode="decimal"
						/>
						<LedgerField
							id="ledger-sheet-name"
							name="name"
							label="Name"
							value="City Water"
						/>
						<DueRow frequency="monthly" dueDay={1} />
						<div class="border-t border-rule">
							<FoldedRow
								label="Category"
								open
								value={<LedgerChoice category={LEDGER_GROCERIES} />}
							>
								<LedgerChips
									name="ledger-sheet-category"
									selected={LEDGER_GROCERIES?.name ?? ""}
								/>
							</FoldedRow>
							<FoldedRow label="Match payments from" sub={LEDGER_BANK_TEXT}>
								<LedgerField
									id="ledger-sheet-match"
									name="merchant_raw_name"
									label="Match payments from"
									hideLabel
									value={LEDGER_BANK_TEXT}
									hint="How your bank writes it. Tally uses it to match payments to this bill."
								/>
							</FoldedRow>
						</div>
					</form>
				</BottomSheet>
			</div>
		</>
	);
}
