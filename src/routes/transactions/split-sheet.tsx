import type { Context } from "hono";
import { dayLabel } from "../../dates";
import { mixedCategories } from "../../db/mixed-trip";
import { savedPartValues, type TransactionDetail } from "../../db/transactions";
import { formatCents } from "../../money";
import type { SplitRefund } from "../../transactions/refund-guards";
import { type Category, withFocus } from "../../views/transactions/edit-panel";
import {
	SplitForm,
	type SplitValue,
} from "../../views/transactions/split-form";
import { BottomSheet } from "../../views/ui/bottom-sheet";
import { type App, filtersFrom, renderList } from "./shared";

export type Correction = {
	totalCents: number;
	amountWas: number;
	pendingEdit?: string;
};

function guessLabelOf(tx: TransactionDetail): string | undefined {
	const guess = mixedCategories(tx);

	return guess ? `${guess.first.name} and ${guess.second.name}` : undefined;
}

export function SplitSheet({
	tx,
	back,
	categories,
	values,
	error,
	today,
	still,
	correction,
	refunds = [],
	choices = {},
}: {
	tx: TransactionDetail;
	back: string;
	categories: Category[];
	values: SplitValue[];
	error?: string;
	today: string;
	still?: boolean;
	correction?: Correction;
	refunds?: SplitRefund[];
	choices?: Record<number, string | undefined>;
}) {
	const account = `${tx.accountName}${tx.accountMask ? ` ••${tx.accountMask}` : ""}`;

	return (
		<BottomSheet
			labelledBy="split-title"
			closeHref={withFocus(back, tx.id)}
			still={still}
		>
			<p class="text-sm text-muted">{tx.rawName}</p>
			<h2
				id="split-title"
				tabindex={-1}
				autofocus={values.length <= 2}
				class="font-serif text-4xl font-semibold outline-none"
			>
				{tx.displayName}
			</h2>
			<p class="font-serif text-4xl font-semibold tabular-nums">
				{formatCents(correction?.totalCents ?? tx.amountCents, {
					signed: true,
				})}
			</p>
			<p class="text-muted">
				{dayLabel(tx.date, today)} · {account}
			</p>
			<SplitForm
				id={tx.id}
				parentCents={tx.amountCents}
				guessLabel={guessLabelOf(tx)}
				totalCents={correction?.totalCents}
				amountWas={correction?.amountWas}
				pendingEdit={correction?.pendingEdit}
				categories={categories}
				values={values}
				refunds={refunds}
				choices={choices}
				today={today}
				back={back}
				cancelHref={withFocus(back, tx.id)}
				error={error}
			/>
		</BottomSheet>
	);
}

/**
 * The Change the parts sheet at `totalCents`: the saved parts, each with its id, against the new total.
 */
export async function changePartsList(
	c: Context<App>,
	tx: TransactionDetail,
	back: string,
	today: string,
	totalCents: number,
	pendingEdit?: string,
) {
	const values = await savedPartValues(c.env.DB, tx.id);

	return renderList(c, today, filtersFrom(c, today, back), {
		sheet: (categories, today) => (
			<SplitSheet
				tx={tx}
				back={back}
				categories={categories}
				values={values}
				today={today}
				correction={{ totalCents, amountWas: tx.amountCents, pendingEdit }}
			/>
		),
	});
}
