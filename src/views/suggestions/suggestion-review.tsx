import type { Child } from "hono/jsx";
import { shortDay } from "../../dates";
import type { MoreLikeThis } from "../../db/more-like-this";
import type { SuggestionItem } from "../../db/suggestions-queue";
import { CATEGORY_NAME_MAX } from "../../limits";
import { formatCents } from "../../money";
import { activeNamed, sameName } from "../../settings/category-form";
import { Icon } from "../layout/icons";
import { WhyLink } from "../layout/why-link";
import { LookupLine } from "../transactions/lookup-line";
import { NameChoices } from "../transactions/name-choices";
import { Button } from "../ui/button";
import { SelectField } from "../ui/select-field";
import { TextInput } from "../ui/text-input";
import { NewCategoryCard } from "./suggestion-card";

/**
 * The dashed "Maybe …" tag above the one serif headline (spec §8.6, P42 A, direction A: a quiet tag, one headline).
 * It is a label, not a control, so it is 36px tall (min-h-9) rather than the 44px touch target. Its words wrap between
 * words, and one word too long for the pill ends in an ellipsis; they never break mid-word.
 */
export function MaybeQuestion({ children }: { children: Child }) {
	return (
		<p class="mt-1 mb-1 inline-flex min-h-9 max-w-full items-center gap-2 self-start rounded-full border border-dashed border-ink px-4 text-base font-medium text-ink">
			<Icon name="circle-dashed" class="size-5 shrink-0" />
			<span class="min-w-0 overflow-hidden text-ellipsis whitespace-normal break-normal leading-none">
				{children}
			</span>
		</p>
	);
}

/** "Chewy, Petsmart and Banfield", as the question and the line read it. */
export function joinStores(labels: string[]): string {
	if (labels.length <= 1) return labels[0] ?? "";

	return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** Tally's guess and how sure it is, with a Why? to the page that explains it (spec §8.6, P87 B). */
function Guess({
	sure,
	section,
}: {
	/** How sure Tally is, as a whole percent; a name Tally guessed has no percent. */
	sure?: number;
	section: "categorization" | "store-lookup" | "exclusions" | "names";
}) {
	return (
		<p class="flex flex-wrap items-center gap-x-2 text-sm text-ink">
			<span class="inline-flex items-center gap-1.5">
				<Icon name="sparkles" class="size-4" />
				Tally's guess{sure === undefined ? "" : ` · ${sure}% sure`}
			</span>
			<WhyLink section={section} topic="Tally's guess" />
		</p>
	);
}

/**
 * What a card's form held when it was posted, shown again with its error. Something else's keys (#965) hold its own
 * typed name and the category it was posted with, so a refused answer redraws them and no other answer's row opens.
 */
export type CardValues = {
	picked?: string | null;
	own?: string;
	ticked?: number[];
	notes?: Record<number, string>;
	/** The new category name typed in the dashed row (decision 156). */
	newName?: string;
	/** Why the typed name was refused, shown on its own field (aria-invalid, described by the message). */
	newNameError?: string;
	/** Something else's "Or make a new category" name, as typed. */
	elseName?: string;
	elseNameError?: string;
	/** Something else's chosen category, as posted, so the select keeps it when the answer is refused. */
	elseCategory?: string;
};

/** The hidden fields that name a rule's stores: sent back by the question's Yes (decision 101). */
function StoreFields({ stores }: { stores: { merchantKey: string }[] }) {
	return (
		<>
			{stores.map((store) => (
				<input type="hidden" name="store" value={store.merchantKey} />
			))}
		</>
	);
}

/**
 * The attributes every answer form shares: it posts to the screen's address and swaps the whole page, or the
 * `scope` it is drawn in (Settings' categories, for a question that replaces its card). hx-disabled-elt turns every
 * answer button in that scope off while a request runs, so a double click can't queue a second answer (#460).
 * hx-sync puts every answer form in the scope in one request queue, and that queue drops an answer sent while
 * another is running, so a second press can't queue one either.
 */
const answerForm = (action: string, scope = "#suggestions-page") => ({
	method: "post" as const,
	action,
	"hx-post": action,
	"hx-disabled-elt": `${scope} button[type=submit]`,
	"hx-sync": `${scope}:drop`,
	"hx-target": scope,
	"hx-select": scope,
	"hx-swap": "outerHTML",
});

/**
 * The card after "Create and next" (decision 157, step A): the purchases that look like the one just filed, every row
 * ticked, with Add to its category and a quiet No that only moves on. Its form posts to the screen's address, and
 * the filed purchase's id travels as a hidden `more` field, never in the address.
 */
export function MoreLikeThisCard({
	action,
	card,
	today,
	focus = false,
}: {
	/** The screen's address, with its skips: Add and No post there. */
	action: string;
	card: MoreLikeThis;
	today: string;
	focus?: boolean;
}) {
	return (
		<NewCategoryCard
			name={card.categoryName}
			existing={card.categoryName}
			more={card.rows.length}
			rows={card.rows.map((row) => ({
				id: row.id,
				name: row.label,
				amountCents: row.amountCents,
				date: row.date,
			}))}
			today={today}
			tickName="ticked"
			titleId="more-title"
			focus={focus}
			form={answerForm(action)}
			hidden={
				<>
					<input type="hidden" name="more" value={String(card.filedId)} />
					{/* The category the card names, by id: Add refuses when the purchase is in another one now. */}
					<input
						type="hidden"
						name="category"
						value={String(card.categoryId)}
					/>
				</>
			}
			answers={{
				create: { type: "submit", name: "answer", value: "more_add" },
				no: { type: "submit", name: "answer", value: "more_skip" },
			}}
		/>
	);
}

/**
 * The question after a No on income, a transfer or a new category: one yes-or-no, with Not now and Yes.
 * Only Yes makes the "Never suggest" line (decision 101); Not now moves on with no rule.
 */
export function AskFirst({
	action,
	target,
	kind,
	id,
	name,
	stores,
	check,
	focus = false,
}: {
	/** The screen's address, with its skips: the answer posts there. */
	action: string;
	/** The element the answer swaps in place of, when the question is drawn outside the Suggestions page. */
	target?: string;
	kind: "income" | "transfer" | "new_category";
	id: string;
	/** The suggested new category's name ("Pet Care"). */
	name?: string;
	/** The stores the line would cover, each sent back as a hidden `store` value. */
	stores: { merchantKey: string; label: string }[];
	/** The muted check: what the No has already decided. */
	check?: string;
	focus?: boolean;
}) {
	const labels = joinStores(stores.map((store) => store.label));

	const subject =
		kind === "income"
			? "income"
			: kind === "transfer"
				? "a transfer"
				: (name ?? "a new category");

	return (
		<div class="flex flex-col gap-3">
			{check && (
				<p class="flex items-center gap-2 text-muted">
					<Icon name="check" class="size-5" />
					{check}
				</p>
			)}
			<h2
				id="suggestion-title"
				tabindex={focus ? -1 : undefined}
				autofocus={focus || undefined}
				class="font-serif text-4xl font-semibold tracking-tight outline-none"
			>
				Don't suggest {subject} again for {labels}?
			</h2>
			<p>Say yes and Tally stops asking this for {labels}.</p>
			<form {...answerForm(action, target)} class="grid grid-cols-2 gap-3">
				<input type="hidden" name="id" value={id} />
				<input type="hidden" name="kind" value={kind} />
				<StoreFields stores={stores} />
				<Button
					kind="secondary"
					type="submit"
					name="answer"
					value="ask_not_now"
					class="w-full"
				>
					Not now
				</Button>
				<Button type="submit" name="answer" value="ask_yes" class="w-full">
					Yes
				</Button>
			</form>
		</div>
	);
}

/**
 * The one item on the review screen (spec §8.6, P42 A, P76 A, P87 B, P88 A): the store's name, its bank
 * text, the amount and day, the one question, and its answers. Yes is the full-width primary; Something
 * else opens in place with no script and answers only this item; No (on income, a transfer or a new
 * category) asks first; Skip is quiet.
 */
export function SuggestionCard({
	action,
	item,
	today,
	skipHref,
	categories,
	values,
	error,
	focus = false,
	suggestedName,
	suggestUrl,
	fieldId = item.id,
}: {
	/** The screen's address, with its skips: every answer posts there. */
	action: string;
	item: SuggestionItem;
	today: string;
	/** The address that skips this item. */
	skipHref: string;
	/** Active categories, for Something else on a category guess. */
	categories: { id: number; name: string }[];
	/** What the form held when it was posted (the Name row, the ticks, or a typed new category name), shown again with its error. */
	values?: CardValues;
	error?: string;
	focus?: boolean;
	/** A category guess: the name Tally suggests for a new category, drawn as the dashed row when it is known. */
	suggestedName?: string;
	/** A category guess whose name Tally has not asked for yet: the row loads it from this address, in place. */
	suggestUrl?: string;
	/** The prefix for this card's field ids, so two cards on one page (the catalog) don't share a label. */
	fieldId?: string;
}) {
	// Which dashed row a category guess shows is decided here and in the lazy answer, by the one function (#965).
	const row: SuggestedRow =
		item.kind === "category"
			? suggestedRow({
					guess: item.category,
					suggested: suggestedName,
					categories,
					typed: values?.newName,
				})
			: { kind: "none" };

	return (
		<div class="flex flex-col gap-5">
			{item.kind === "name" ? (
				<NameHeading item={item} focus={focus} />
			) : item.kind !== "new_category" ? (
				<TransactionHeading item={item} today={today} focus={focus} />
			) : null}
			{/* A name's error sits under its Name row, where its choice is (NameChoices); a new category's sits in its card. */}
			{error && item.kind !== "name" && item.kind !== "new_category" && (
				<p role="alert" class="text-sm text-over">
					{error}
				</p>
			)}
			{item.kind === "income" && (
				<>
					<MaybeQuestion>Maybe a paycheck</MaybeQuestion>
					<h3 class="font-serif text-2xl font-semibold">
						Count it as income, not spending?
					</h3>
					<Guess sure={item.sure} section="categorization" />
					<YesNoForm action={action} item={item} yes="Yes, it's income" />
				</>
			)}
			{item.kind === "transfer" && (
				<>
					<MaybeQuestion>Maybe a transfer</MaybeQuestion>
					<h3 class="font-serif text-2xl font-semibold">
						Leave it out of the budget?
					</h3>
					<Guess sure={item.sure} section="exclusions" />
					<YesNoForm
						action={action}
						item={item}
						yes="Yes, leave it out"
						no="No, it's spending"
					/>
				</>
			)}
			{item.kind === "category" && (
				<>
					<MaybeQuestion>Maybe {item.category}</MaybeQuestion>
					<Guess
						sure={item.sure}
						section={item.lookupLine ? "store-lookup" : "categorization"}
					/>
					{item.lookupLine && (
						<form {...answerForm(action)}>
							<input type="hidden" name="id" value={item.id} />
							<LookupLine
								line={item.lookupLine}
								store={item.merchant}
								button={{ name: "answer", value: "dont_use" }}
							/>
						</form>
					)}
					<YesForm action={action} item={item} yes={`Yes, ${item.category}`} />
					{row.kind === "new" && (
						<NewCategoryRow
							action={action}
							itemId={item.id}
							fieldId={fieldId}
							name={row.name}
							open={values?.newName !== undefined}
							error={values?.newNameError}
						/>
					)}
					{row.kind === "existing" && (
						<ExistingCategoryRow
							action={action}
							itemId={item.id}
							category={row.category}
						/>
					)}
					{/* Until Tally has asked, its name comes in place from the loader; a refused Something else keeps its field, so no loader runs. */}
					{row.kind === "none" &&
					suggestUrl &&
					suggestedName === undefined &&
					values?.elseName === undefined ? (
						<NewCategoryLoader url={suggestUrl} fieldId={fieldId} />
					) : null}
					<SomethingElse
						action={action}
						item={item}
						categories={categories}
						values={values}
						error={error}
						fieldId={fieldId}
						withNewName={row.kind !== "new" || values?.elseName !== undefined}
					/>
				</>
			)}
			{item.kind === "new_category" && (
				<NewCategoryCard
					name={item.name}
					rows={item.rows.map((row) => ({
						id: row.transactionId,
						name: row.label,
						amountCents: row.amountCents,
						date: row.date,
					}))}
					today={today}
					tickName="ticked"
					ticked={values?.ticked}
					notes={values?.notes}
					existing={item.existing ?? undefined}
					archived={item.archived}
					error={error}
					titleId="suggestion-title"
					focus={focus}
					form={answerForm(action)}
					hidden={<input type="hidden" name="id" value={item.id} />}
					answers={{
						create: { type: "submit", name: "answer", value: "yes" },
						no: { type: "submit", name: "answer", value: "no" },
					}}
				/>
			)}
			{item.kind === "name" && (
				<>
					{item.review.source === "bank" ? (
						<p class="text-sm text-muted">From your bank</p>
					) : (
						<Guess section="names" />
					)}
					<YesForm
						action={action}
						item={item}
						yes={`Yes, ${item.review.names[0] ?? ""}`}
					/>
					<SomethingElse
						action={action}
						item={item}
						categories={categories}
						values={values}
						error={error}
					/>
				</>
			)}
			<p class="text-center">
				<a
					href={skipHref}
					class="inline-flex min-h-11 items-center text-accent"
				>
					Skip
				</a>
			</p>
		</div>
	);
}

function TransactionHeading({
	item,
	today,
	focus,
}: {
	item: Extract<SuggestionItem, { kind: "income" | "transfer" | "category" }>;
	today: string;
	focus: boolean;
}) {
	return (
		<div>
			<h2
				id="suggestion-title"
				tabindex={focus ? -1 : undefined}
				autofocus={focus || undefined}
				class="font-serif text-3xl font-semibold tracking-tight outline-none"
			>
				{item.label}
			</h2>
			{/* Kept: bank text can be one long unbroken token, so it alone may break inside a word (E, DESIGN.md). */}
			<p class="mt-1 text-sm text-muted wrap-anywhere">{item.bankText}</p>
			<p class="text-muted">
				{formatCents(Math.abs(item.amountCents))} · {shortDay(item.date, today)}
			</p>
		</div>
	);
}

function NameHeading({
	item,
	focus,
}: {
	item: Extract<SuggestionItem, { kind: "name" }>;
	focus: boolean;
}) {
	const { count, bankText } = item.review;

	return (
		<div>
			<p class="text-sm text-muted">The bank says</p>
			<h2
				id="suggestion-title"
				tabindex={focus ? -1 : undefined}
				autofocus={focus || undefined}
				// Kept: a name a person typed can be one long unbroken token, so it alone may break inside a word (E, DESIGN.md).
				class="font-serif text-3xl font-semibold tracking-tight wrap-anywhere outline-none"
			>
				{bankText}
			</h2>
			<p class="text-muted">
				{count} {count === 1 ? "transaction" : "transactions"} ·{" "}
				{formatCents(Math.abs(item.totalCents))}
			</p>
		</div>
	);
}

/** Yes and No in one form, Yes first so Enter keeps the primary answer. */
function YesNoForm({
	action,
	item,
	yes,
	no = "No",
}: {
	action: string;
	item: SuggestionItem;
	yes: string;
	no?: string;
}) {
	return (
		<form {...answerForm(action)} class="flex flex-col gap-3">
			<input type="hidden" name="id" value={item.id} />
			<Button type="submit" name="answer" value="yes" class="w-full">
				{yes}
			</Button>
			<Button
				kind="secondary"
				type="submit"
				name="answer"
				value="no"
				class="w-full"
			>
				{no}
			</Button>
		</form>
	);
}

/** The full-width primary Yes, on its own. */
function YesForm({
	action,
	item,
	yes,
}: {
	action: string;
	item: SuggestionItem;
	yes: string;
}) {
	return (
		<form {...answerForm(action)}>
			<input type="hidden" name="id" value={item.id} />
			<Button type="submit" name="answer" value="yes" class="w-full">
				{yes}
			</Button>
		</form>
	);
}

/**
 * True when a suggested name is the card's own guess, the Maybe category (decision 166). Such a name gets no row and no
 * lazy request: Yes already files the purchase in that category. Compared as the form compares names (sameName).
 */
export const isTheGuess = (name: string, guess: string | null) =>
	guess !== null && sameName(name, guess);

/** The dashed row a category guess's card shows (#965): nothing yet or none, the one tap, or the editable new name. */
export type SuggestedRow =
	| { kind: "none" }
	| { kind: "existing"; category: { id: number; name: string } }
	| { kind: "new"; name: string };

/**
 * Which row a category guess shows, decided in one place (#965). A typed new name always draws the editable new row,
 * whatever the categories say. Otherwise a name that is the guess itself, or no name, draws none; one of the family's
 * active categories is the one tap; any other name is the new row. Pure: `categories` is what the family has now.
 */
export function suggestedRow({
	guess,
	suggested,
	categories,
	typed,
}: {
	guess: string | null;
	/** Tally's suggested name; undefined while it is not known yet (the lazy answer then draws nothing when Tally has none). */
	suggested: string | undefined;
	categories: { id: number; name: string; archived?: boolean }[];
	typed?: string;
}): SuggestedRow {
	if (typed !== undefined) return { kind: "new", name: typed };

	if (suggested === undefined || isTheGuess(suggested, guess))
		return { kind: "none" };

	const category = activeNamed(suggested, categories);

	return category
		? { kind: "existing", category }
		: { kind: "new", name: suggested };
}

/**
 * The dashed row for Tally's suggested new category (decision 156, #965): "New category: {name}", labelled "Tally's
 * suggestion". It is the second of a category guess's answers, after Yes and before Something else. It opens in place
 * with no script, the name pre-filled and editable, and nothing is made until "Create and next". It only ever says new:
 * a name the family already has is the one tap instead (ExistingCategoryRow).
 */
export function NewCategoryRow({
	action,
	itemId,
	fieldId,
	name,
	open = false,
	error,
}: {
	/** The screen's address, with its skips: the answer posts there. */
	action: string;
	/** The queue item's id, sent back with the answer. */
	itemId: string;
	/** The prefix for this row's field ids, unique on the page. */
	fieldId: string;
	/** The name Tally suggested, or the one a person typed when the answer was refused. */
	name: string;
	/** Open, as a refused answer leaves it, so the typed name is on screen. */
	open?: boolean;
	/** Why the typed name was refused: the field is marked invalid and names this message. */
	error?: string;
}) {
	return (
		<details
			class="group rounded-control border border-dashed border-ink px-4"
			open={open}
		>
			<summary class="flex min-h-11 cursor-pointer items-center justify-between gap-3 py-2">
				<span class="flex min-w-0 flex-col">
					<span class="flex min-w-0 items-center gap-1.5 text-lg wrap-anywhere">
						<Icon name="sparkles" class="size-4 shrink-0" />
						{/* The visible label is gone (owner, decision 166): screen readers still hear whose suggestion it is. */}
						<span class="sr-only">Tally's suggestion: </span>
						New category: {name}
					</span>
				</span>
				<Icon
					name="chevron-right"
					class="size-5 shrink-0 transition group-open:rotate-90"
				/>
			</summary>
			<form {...answerForm(action)} class="flex flex-col gap-4 pb-4 pt-2">
				<input type="hidden" name="id" value={itemId} />
				<TextInput
					id={`new-category-name-${fieldId}`}
					name="new_name"
					label="New category name"
					hint="Added to your categories and used for this transaction."
					value={name}
					error={error}
					maxlength={CATEGORY_NAME_MAX}
					autocomplete="off"
					surface="paper"
				/>
				<Button type="submit" name="answer" value="create" class="w-full">
					Create and next
				</Button>
			</form>
		</details>
	);
}

/**
 * The one tap (decision 165, #965): Tally's suggested name is one of the family's active categories, so the row files
 * the purchase in that category by its id, with no name field and no new category. Its button is the row itself, the
 * same dashed look at 44px, with the family's own spelling in its words.
 */
export function ExistingCategoryRow({
	action,
	itemId,
	category,
}: {
	/** The screen's address, with its skips: the answer posts there. */
	action: string;
	/** The queue item's id, sent back with the answer. */
	itemId: string;
	/** The active category the purchase is filed in. */
	category: { id: number; name: string };
}) {
	return (
		<form {...answerForm(action)}>
			<input type="hidden" name="id" value={itemId} />
			<input type="hidden" name="category" value={String(category.id)} />
			<button
				type="submit"
				name="answer"
				value="create"
				class="flex min-h-11 w-full items-center gap-1.5 rounded-control border border-dashed border-ink px-4 text-left text-lg wrap-anywhere outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
			>
				<Icon name="sparkles" class="size-4 shrink-0" />
				{/* The visible label is gone (owner, decision 166): screen readers still hear whose suggestion it is. */}
				<span class="sr-only">Tally's suggestion: </span>
				Put it in {category.name}
			</button>
		</form>
	);
}

/**
 * Stands in for the dashed row until Tally has asked for its name: it asks once the card is on screen, and the
 * answer replaces it in place. An answer with no name (no AI, a switch off, or a failed call) replaces it with
 * nothing, so no row is drawn.
 */
export function NewCategoryLoader({
	url,
	fieldId,
}: {
	/** The address that answers with the row, or with nothing. */
	url: string;
	fieldId: string;
}) {
	return (
		<div
			id={`new-category-loader-${fieldId}`}
			hx-post={url}
			hx-trigger="load"
			hx-swap="outerHTML"
		/>
	);
}

/**
 * Something else: a disclosure that opens in place with no script. It answers this one item only and never makes a rule
 * (decision 101). On a category guess it chooses one category (decision 156) and, when the card shows no new row, also
 * makes one from a second field (#965). Its wrapper is drawn either way, so the lazy answer can empty the field out of band.
 */
function SomethingElse({
	action,
	item,
	categories,
	values,
	error,
	fieldId = item.id,
	withNewName = false,
}: {
	action: string;
	item: SuggestionItem;
	categories: { id: number; name: string }[];
	/** What the form held when it was posted, shown again with its error. */
	values?: CardValues;
	/** The refusal to show: open with it, so its chips or names are on screen. */
	error?: string;
	fieldId?: string;
	/** A category guess draws its "Or make a new category" field (#965) when the card has no new-category row. */
	withNewName?: boolean;
}) {
	return (
		<details
			class="group rounded-control border border-rule px-4"
			open={Boolean(error) || values?.elseName !== undefined}
		>
			<summary class="flex min-h-11 cursor-pointer items-center justify-between text-lg">
				Something else
				<Icon
					name="chevron-right"
					class="size-5 transition group-open:rotate-90"
				/>
			</summary>
			<form {...answerForm(action)} class="flex flex-col gap-4 pb-4 pt-2">
				<input type="hidden" name="id" value={item.id} />
				{item.kind === "category" && (
					<>
						<div class="flex flex-col gap-2">
							<label
								for={`category-choice-${fieldId}`}
								class="text-base text-ink"
							>
								Choose a category
							</label>
							<SelectField
								id={`category-choice-${fieldId}`}
								name="category"
								variant="control"
								class="w-full"
							>
								<option value="" />
								{categories.map((category) => (
									<option
										value={String(category.id)}
										selected={String(category.id) === values?.elseCategory}
									>
										{category.name}
									</option>
								))}
							</SelectField>
						</div>
						{/* Always drawn, so the lazy answer can empty it out of band when the row is the new one (#965). */}
						<div id={`else-new-${fieldId}`}>
							{withNewName && (
								<TextInput
									id={`else-new-name-${fieldId}`}
									name="new_name"
									label="Or make a new category"
									value={values?.elseName}
									error={values?.elseNameError}
									maxlength={CATEGORY_NAME_MAX}
									autocomplete="off"
									surface="paper"
								/>
							)}
						</div>
					</>
				)}
				{item.kind === "name" && (
					<NameChoices
						id={`suggestion-${item.review.id}`}
						names={item.review.names}
						source={item.review.source}
						tidied={item.review.tidied}
						picked={values?.picked}
						own={values?.own}
						error={error}
						focusFirst={Boolean(error)}
					/>
				)}
				<Button type="submit" name="answer" value="else" class="w-full">
					Save and next
				</Button>
			</form>
		</details>
	);
}
