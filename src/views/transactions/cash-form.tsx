import type { CashErrors, CashValues } from "../../transactions/cash";
import type { Selection } from "../../transactions/selection";
import { CategoryIcon } from "../settings/category";
import { Button } from "../ui/button";
import { Chip } from "../ui/chip";
import { FormField } from "../ui/form-field";
import { MoneyInput } from "../ui/money-input";
import { TextInput } from "../ui/text-input";
import { SelectionFields } from "./selection-action-bar";

type Category = { id: number; name: string; icon: string; color: string };

export function CashForm({
	values,
	errors = {},
	categories,
	today,
	action = "/transactions/cash",
	back = "/transactions",
	cancelHref = back,
	selection,
	entryKey,
	idPrefix = "cash",
}: {
	values: CashValues;
	errors?: CashErrors;
	categories: Category[];
	today: string;
	action?: string;
	back?: string;
	/** Where Cancel goes, when that is not the list the form returns to (Select mode's ticks, #350). */
	cancelHref?: string;
	/**
	 * The selection, when the form is drawn in Select mode: it posts the ticks and the all-mode fields back, so a
	 * refused form keeps Select mode and the whole selection (#350, #321). A saved entry still returns to the plain list.
	 */
	selection?: Selection;
	/** A one-time key (a UUID) made when the form is drawn, so posting the form twice saves once. */
	entryKey?: string;
	/** What every id on the form starts with, so two forms drawn on one page don't share ids. */
	idPrefix?: string;
}) {
	return (
		<form
			method="post"
			action={action}
			class="mt-4 flex flex-col gap-4"
			hx-post={action}
			hx-target="#page"
			hx-select="#page"
			hx-swap="outerHTML"
			hx-disabled-elt="find button[type=submit]"
		>
			<input type="hidden" name="back" value={back} />
			{selection && <input type="hidden" name="select" value="1" />}
			{selection?.ticks.map((id) => (
				<input type="hidden" name="ids" value={id} />
			))}
			{selection && <SelectionFields selection={selection} />}
			{entryKey && <input type="hidden" name="entry_key" value={entryKey} />}
			<MoneyInput
				id={`${idPrefix}-amount`}
				name="amount"
				label="Amount"
				value={values.amount}
				error={errors.amount}
			/>
			<div class="grid grid-cols-2 gap-3">
				<TextInput
					id={`${idPrefix}-date`}
					name="date"
					label="Date"
					type="date"
					value={values.date}
					max={today}
					surface="paper"
					error={errors.date}
				/>
				<TextInput
					id={`${idPrefix}-merchant`}
					name="merchant"
					label="Where"
					value={values.merchant}
					autocomplete="off"
					surface="paper"
					error={errors.merchant}
				/>
			</div>
			<fieldset
				aria-describedby={
					errors.category ? `${idPrefix}-category-error` : undefined
				}
			>
				<legend>Category</legend>
				<div class="mt-2 flex flex-wrap gap-2">
					{categories.map((cat) => (
						<Chip
							type="radio"
							name="category"
							value={String(cat.id)}
							checked={values.category === String(cat.id)}
							icon={<CategoryIcon icon={cat.icon} color={cat.color} />}
						>
							{cat.name}
						</Chip>
					))}
				</div>
				{errors.category && (
					<p
						id={`${idPrefix}-category-error`}
						role="alert"
						class="mt-2 text-sm text-over"
					>
						{errors.category}
					</p>
				)}
			</fieldset>
			<FormField
				id={`${idPrefix}-note`}
				label="Note (optional)"
				error={errors.note}
			>
				{({ class: errorClass, ...a11y }) => (
					<input
						id={`${idPrefix}-note`}
						name="note"
						class={`rounded-control border border-muted bg-paper px-3 py-2 text-lg ${errorClass ?? ""}`}
						value={values.note}
						{...a11y}
					/>
				)}
			</FormField>
			<div class="grid grid-cols-2 gap-3">
				<Button href={cancelHref} kind="secondary">
					Cancel
				</Button>
				<Button type="submit" busyLabel="Adding…">
					Add
				</Button>
			</div>
		</form>
	);
}
