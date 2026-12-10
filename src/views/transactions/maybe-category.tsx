import { Icon } from "../layout/icons";
import { Chip } from "../ui/chip";

export { maybeIncomeVisible } from "../../ai/maybe";

function MaybeTag({
	word,
	details,
	icon = false,
}: {
	word: "category" | "income";
	details?: string;
	icon?: boolean;
}) {
	return (
		<span class="inline-flex min-h-11 max-w-full items-center gap-1 whitespace-normal break-normal rounded-control border border-dashed border-ink px-2 text-sm text-ink">
			{icon && <Icon name="circle-dashed" class="size-4 shrink-0" />}
			<span class="min-w-0 overflow-hidden text-ellipsis">
				Maybe {word === "income" ? word : details}
			</span>
		</span>
	);
}

/** Shared dashed category guess: a row label distinguishes a new category; a chip is chosen by a person. */
export function MaybeCategory({
	name,
	kind,
}: {
	name: string;
	kind: "new" | "category";
}) {
	return (
		<MaybeTag
			word="category"
			details={`${kind === "new" ? "new: " : ""}${name}`}
			icon
		/>
	);
}

/** A below-threshold paycheck answer uses the same dashed row tag as other Maybe suggestions. */
export function MaybeIncome() {
	return <MaybeTag word="income" />;
}

/** P32 A: first option in the category field, explicitly marked as a suggestion. */
export function SuggestedCategoryChip({
	name,
	groupName = "category",
	value,
	sure,
	transactionId,
	checked = false,
}: {
	name: string;
	/** The radio group the chip joins: the grid's name, so the chip and its choices check one at a time. */
	groupName?: string;
	value: string;
	sure: number;
	transactionId: number;
	checked?: boolean;
}) {
	const confidenceId = `category-suggestion-confidence-${transactionId}-${value}`;

	return (
		<span class="relative inline-flex rounded-full border border-dashed border-ink">
			<Chip
				type="radio"
				name={groupName}
				value={value}
				checked={checked}
				describedBy={confidenceId}
			>
				{name} <span class="text-muted">· Suggested</span>
			</Chip>
			<span class="sr-only" id={confidenceId}>
				Tally's guess · {sure}% sure
			</span>
		</span>
	);
}
