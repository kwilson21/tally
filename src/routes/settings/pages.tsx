import { count, gt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import type { Child } from "hono/jsx";
import { addressOf } from "../../address";
import { householdTimeZone, householdToday, todayIn } from "../../dates";
import { type AiTallyCounts, readAiTally } from "../../db/ai-log";
import {
	type AiSwitches,
	type FormSwitch,
	readAiSwitches,
} from "../../db/ai-switches";
import { settingsCategories } from "../../db/categories";
import {
	type PendingSuggestion,
	pendingSuggestionPage,
} from "../../db/category-suggestions";
import { householdPeopleList } from "../../db/household-people";
import {
	learnedCategoryChoices,
	loadLearnedLines,
} from "../../db/learned-lines";
import { merchantRules } from "../../db/merchant-rules";
import { neverSuggestRules } from "../../db/never-suggest";
import { readBankSignInEmails } from "../../db/reconnect";
import { runningRecheck } from "../../db/resort-start";
import { householdPeople } from "../../db/schema";
import { suggestionQueue } from "../../db/suggestions-queue";
import { readAtEdge } from "../../edge";
import { hxTrigger } from "../../htmx";
import { reconnectRecipients } from "../../reconnect/reminders";
import {
	type CategoryErrors,
	CategoryId,
	sameName,
} from "../../settings/category-form";
import { tallyExport, transactionsCsv } from "../../settings/export";
import { tidyName } from "../../transactions/tidy-name";
import { BankSignInEmails } from "../../views/accounts/bank-sign-in-emails";
import {
	AddCategoryRow,
	CategoryRow,
	chevron,
	summaryClass,
	swap,
} from "../../views/home/category-row";
import { Layout } from "../../views/layout/layout";
import { AiTally } from "../../views/settings/ai-tally";
import { CategoryIcon } from "../../views/settings/category";
import { HouseholdPeople } from "../../views/settings/household-people";
import { LearnedPage } from "../../views/settings/learned-page";
import {
	MERCHANT_RULE_SEARCH_THRESHOLD,
	MerchantRules,
} from "../../views/settings/merchant-rules";
import {
	SettingsContents,
	SubpageHead,
	settingsPlaces,
} from "../../views/settings/settings-pages";
import { TimeZoneRow } from "../../views/settings/time-zone-row";
import { RecheckLine } from "../../views/suggestions/recheck-line";
import { NewCategoryCard } from "../../views/suggestions/suggestion-card";
import { AskFirst } from "../../views/suggestions/suggestion-review";
import { Button } from "../../views/ui/button";
import { EmptyState } from "../../views/ui/empty-state";
import { Switch } from "../../views/ui/switch";

export type App = { Bindings: Env };

export const pageRoutes = new Hono<App>();

/** The Settings pages (decision 120): the contents page, then one page for each of its six sections. */
export type Page =
	| "categories"
	| "rules"
	| "learned"
	| "household"
	| "people"
	| "ai"
	| "data";

export type View = {
	/** The row to show open: a category's id, or "new" for Add category. */
	open?: number | "new";
	/**
	 * The row a Settings save just changed: its chevron gives way to the pencil tick for the toast's stay (P119 A,
	 * #71). Only a save's own row is marked: a category's rename or add, the time zone, a person's rename or add. Nothing
	 * else is (archive, restore, move, remove, suggestions, the AI switches, a 422).
	 */
	saved?:
		| { kind: "category"; id: number }
		| { kind: "zone" }
		| { kind: "person"; id: number };
	/** Move focus here after a swap: a row's summary, the Archived summary, the Time zone row, or a bank sign-in email control. */
	focus?:
		| number
		| "archived"
		| "zone"
		| "bank-sign-in-email-switch"
		| "bank-sign-in-email-summary"
		| "bank-sign-in-email-remove";
	/** Keeps the "Who gets them" disclosure open after a swap. */
	bankSignInEmailsOpen?: boolean;
	/** The address whose Remove button takes focus after a swap. */
	bankSignInEmailFocusEmail?: string;
	/** Focus the remaining merchant rule at this list position, or the Always heading when the list is empty. */
	focusRuleIndex?: number;
	focusMerchantHeading?: boolean;
	/** Focus the "Never suggest" line at this position after a Remove, or the one line that says none. */
	focusNever?: { index?: number; heading?: boolean };
	merchantRuleError?: string;
	/** A What Tally has learned Forget refused (no text chosen). */
	learnedError?: string;
	/** A What Tally has learned Change refused for its own line: that line opens with the refusal in it (decision 163). */
	learnedChange?: { cleanedText: string; error: string };
	/** What was typed, shown again with the errors. */
	values?: { name: string };
	errors?: CategoryErrors;
	/** Why a restore didn't happen. */
	restoreError?: string;
	/** Why the change didn't happen, shown above the list. */
	listError?: string;
	suggestionError?: string;
	suggestionValues?: {
		id: number;
		ticked: number[];
		notes: Record<number, string>;
	};
	/** The question after a No on a suggested category, drawn in its card's place (decisions 101, 120). */
	ask?: {
		/** The suggestion's number: the question's answer posts to its dismiss address. */
		suggestionId: number;
		/** The question's id: "new-" and the suggestion's number. */
		id: string;
		name: string;
		stores: { merchantKey: string; label: string }[];
		/** The No's card place in the list; left out, the question comes after every card. */
		place?: number;
	};
	status?: 200 | 400 | 404 | 409 | 422 | 503;
	/** The household's date and time zone, when the handler already read them, so the request reads them once. */
	today?: string;
	timeZone?: string;
	/** Why the posted time zone wasn't saved, shown under its select. */
	zoneError?: string;
	bankSignInEmailError?: string;
	peopleOpen?: number;
	peopleAddOpen?: boolean;
	peopleError?: string;
	peopleErrorPersonId?: number;
	peopleValue?: string;
	/** Focus the People page's title: after an add or a removal, or when Cancel comes back to the page. */
	peopleFocus?: boolean;
	/** The AI switch that was flipped: focus stays on it after the save, the page drawn again (#606). */
	aiFocus?: keyof AiSwitches;
	rulesSearch?: string;
};

/** A save's answer: the page it lives on (htmx gets that page; a plain browser goes to it), with the view it draws. */
export type Done = View & { page: Page };

/**
 * The AI suggestions switches that have a feature behind them (spec §8.6, decision 73): the field
 * each posts, its words and its muted line, in the order the group shows them, and how each is read
 * aloud after a save. Screens say "Tally", never the name of the AI behind it.
 */
export const AI_FEATURES: {
	key: FormSwitch;
	id: string;
	label: string;
	line: string;
	spoken: string;
}[] = [
	{
		key: "names",
		id: "ai-names",
		// P86 A's words and example (decision 80); the other rows take theirs when that change ships.
		label: "Suggest store names",
		line: "Turns bank text like SQ *BLUE BOTTLE COF into Blue Bottle Coffee. You pick the name.",
		spoken: "suggest store names",
	},
	{
		key: "details",
		id: "ai-details",
		label: "Fill in details",
		line: "Adds a note, the kind of spending and who it was for.",
		spoken: "filling in transaction details",
	},
	{
		key: "categories",
		id: "ai-categories",
		label: "Categories and exclusions",
		line: "Picks categories, and leaves out transfers and reimbursements.",
		spoken: "categories and exclusions",
	},
	{
		key: "income",
		id: "ai-income",
		label: "Income",
		line: "Spots paychecks and other money coming in.",
		spoken: "income",
	},
	{
		key: "sortOnArrival",
		id: "ai-sort-on-arrival",
		label: "Sort new transactions as they arrive",
		line: "Sorts them right after each sync, not only overnight.",
		spoken: "sorting new transactions as they arrive",
	},
	{
		key: "lookupStores",
		id: "ai-lookup-stores",
		label: "Look up new stores on the web",
		line: "Searches the web once for a store, to help guess its category and name. Only the store's name as your bank gives it is sent, with numbers taken out.",
		spoken: "looking up new stores on the web",
	},
];

/** What the greyed sorting switch says it needs, in the words of the rows above it. */
const SORT_NEEDS =
	"Needs Fill in details, Categories and exclusions, or Income on.";

/** Sent when the page drew the sorting switch greyed, so Save leaves it as it was. */
export const SORT_GREYED = "sortOnArrivalGreyed";

/** What the greyed lookup switch says it needs (#988): the switches its lookup runs on. */
const LOOKUP_NEEDS = "Needs Categories and exclusions and Income on.";

/** Sent when the page drew the lookup switch greyed, so Save leaves it as it was (#988). */
export const LOOKUP_GREYED = "lookupStoresGreyed";

/** Which switches the page drew On, so a save can tell which one the person flipped. */
export const DRAWN_ON = "drawnOn";

/** The switch a flip posted, sent with that switch's own request (its hx-vals): the one that takes focus after the save. */
export const FLIPPED = "flipped";

/** The DRAWN_ON value for these switches: the keys that are On, separated by spaces. */
export const drawnOnOf = (switches: AiSwitches) =>
	AI_FEATURES.flatMap((f) => (switches[f.key] ? [f.key] : [])).join(" ");

function AiSwitchForm({
	switches,
	focus,
}: {
	switches: AiSwitches;
	focus?: keyof AiSwitches;
}) {
	// Sorting is greyed out while Jev isn't asked at all (categories, income and details all off).
	const nothingToSort =
		!switches.categories && !switches.income && !switches.details;

	// The lookup runs on Categories and exclusions and Income, so it is greyed while either is off (#988).
	const lookupGreyed = !switches.categories || !switches.income;

	return (
		<form method="post" action="/settings/ai" data-switches-revert>
			<ul class="mt-3 divide-y divide-rule border-y border-rule">
				{AI_FEATURES.map((f) => (
					<li>
						<Switch
							id={f.id}
							name={f.key}
							label={f.label}
							hint={f.line}
							checked={switches[f.key]}
							disabled={
								(f.key === "sortOnArrival" && nothingToSort) ||
								(f.key === "lookupStores" && lookupGreyed)
							}
							note={f.key === "lookupStores" ? LOOKUP_NEEDS : SORT_NEEDS}
							autofocus={focus === f.key}
							hx-post="/settings/ai"
							hx-trigger="change"
							hx-vals={JSON.stringify({ [FLIPPED]: f.key })}
							hx-sync="closest form:replace"
							hx-target="#ai-suggestions"
							hx-select="#ai-suggestions"
							hx-swap="outerHTML"
						/>
					</li>
				))}
			</ul>
			{nothingToSort && <input type="hidden" name={SORT_GREYED} value="1" />}
			{lookupGreyed && <input type="hidden" name={LOOKUP_GREYED} value="1" />}
			<input type="hidden" name={DRAWN_ON} value={drawnOnOf(switches)} />
			<noscript>
				<div class="mt-4">
					<Button id="ai-save" type="submit">
						Save
					</Button>
				</div>
			</noscript>
		</form>
	);
}

/** AI suggestions (P134 A, #606): its switches, and the In October tally under them. */
function AiPage({
	switches,
	tally,
	focus,
}: {
	switches: AiSwitches;
	tally: AiTallyCounts;
	focus?: keyof AiSwitches;
}) {
	// The store lookup's switch is left out: it can do nothing without Categories and Income, so it doesn't count (#988).
	const allOff = AI_FEATURES.every(
		(f) => f.key === "lookupStores" || !switches[f.key],
	);

	return (
		<section
			id="ai-suggestions"
			aria-labelledby="ai-title"
			class="lg:max-w-3xl"
		>
			<SubpageHead title="AI suggestions" titleId="ai-title" />
			<p class="mt-1 text-muted">
				{allOff
					? "Tally sorts by your rules and choices only."
					: "Off means your rules and choices only. Nothing already decided changes."}
			</p>
			<AiSwitchForm switches={switches} focus={focus} />
			<AiTally tally={tally} switches={switches} />
		</section>
	);
}

/** One Settings page in the app's layout. Each page's title reads "… · Settings · Tally". */
function settingsPage(
	c: Context<App>,
	title: string,
	body: Child,
	status: View["status"] = 200,
) {
	return c.html(
		<Layout
			title={`${title} · Tally`}
			active="settings"
			currentPath={addressOf(c)}
			demo={c.env.DEMO === "true"}
		>
			{body}
		</Layout>,
		status ?? 200,
	);
}

/**
 * The contents page (GET /settings, P134 A): one row for each section, with its live count from what the
 * section holds. Only the counts are read here; each section's page reads its own data.
 */
async function renderContents(c: Context<App>) {
	const db = c.env.DB;
	const timeZone = await householdTimeZone(db);
	const today = todayIn(timeZone);
	const { active } = await settingsCategories(db, today.slice(0, 7));
	const aiSwitches = await readAiSwitches(db);
	const tally = await readAiTally(db, today);
	const bankEmailsOn = await readBankSignInEmails(db);

	const people = await drizzle(db)
		.select({ n: count() })
		.from(householdPeople)
		.where(gt(householdPeople.id, 1))
		.get();

	const waiting = (await suggestionQueue(db, aiSwitches)).length;
	const rules = await merchantRules(db, aiSwitches.names, "");
	const learned = await loadLearnedLines(db);
	const budgeted = active.filter((cat) => cat.budgetCents !== null);

	const places = settingsPlaces({
		categories: {
			count: active.length,
			budgetCents:
				budgeted.length === 0
					? null
					: budgeted.reduce((sum, cat) => sum + (cat.budgetCents ?? 0), 0),
		},
		merchants: rules.total,
		learned: learned.length,
		zone: timeZone,
		bankEmailsOn,
		people: people?.n ?? 0,
		aiOff: AI_FEATURES.filter((f) => !aiSwitches[f.key]).length,
		sorted: tally.sorted,
		month: tally.month,
	});

	return settingsPage(
		c,
		"Settings",
		<SettingsContents waiting={waiting} places={places} />,
	);
}

function CategorySuggestion({
	suggestion,
	place,
	today,
	existing,
	archived,
	error,
	ticked,
	notes,
}: {
	suggestion: PendingSuggestion;
	place: number;
	today: string;
	existing?: string;
	archived?: boolean;
	error?: string;
	ticked?: number[];
	notes?: Record<number, string>;
}) {
	const address = `/settings/suggestions/${suggestion.id}`;

	return (
		<div class="mt-3">
			<NewCategoryCard
				name={tidyName(suggestion.name)}
				hidden={<input type="hidden" name="place" value={String(place)} />}
				rows={suggestion.rows.map((row) => ({
					id: row.id,
					name: row.displayName,
					amountCents: row.amountCents,
					date: row.date,
				}))}
				today={today}
				tickName="ids"
				ticked={ticked}
				notes={notes}
				existing={existing}
				archived={archived}
				error={error}
				form={{
					method: "post",
					action: `${address}/create`,
					"data-suggestion": String(suggestion.id),
					"hx-post": `${address}/create`,
					"hx-target": "#categories",
					"hx-select": "#categories",
					"hx-swap": "outerHTML",
				}}
				answers={{
					create: { type: "submit", name: "action", value: "create" },
					no: {
						type: "submit",
						formaction: `${address}/dismiss`,
						"hx-post": `${address}/dismiss`,
						"hx-target": "#categories",
						"hx-select": "#categories",
						"hx-swap": "outerHTML",
					},
				}}
			/>
		</div>
	);
}

/** Categories (#85, #195): the list with its rows, suggestions waiting, Add category and Archived. */
async function renderCategories(c: Context<App>, view: View = {}) {
	const db = c.env.DB;
	// The re-check's line, while a Create's run goes (decision 159).
	const recheck = await runningRecheck(db);
	const timeZone = view.timeZone ?? (await householdTimeZone(db));
	const today = view.today ?? todayIn(timeZone);
	const { active, archived } = await settingsCategories(db, today.slice(0, 7));

	const { suggestions: categorySuggestions, more: moreSuggestions } =
		await pendingSuggestionPage(db);

	const adding = view.open === "new";

	const cards = categorySuggestions.map((suggestion, place) => {
		const named = [...active, ...archived].find((cat) =>
			sameName(cat.name, tidyName(suggestion.name)),
		);

		return (
			<CategorySuggestion
				place={place}
				today={today}
				suggestion={suggestion}
				existing={named?.name}
				archived={named !== undefined && archived.includes(named)}
				error={
					view.suggestionValues?.id === suggestion.id
						? view.suggestionError
						: undefined
				}
				ticked={
					view.suggestionValues?.id === suggestion.id
						? view.suggestionValues.ticked
						: undefined
				}
				notes={
					view.suggestionValues?.id === suggestion.id
						? view.suggestionValues.notes
						: undefined
				}
			/>
		);
	});

	if (view.ask)
		cards.splice(
			view.ask.place ?? cards.length,
			0,
			<div class="mt-3">
				<AskFirst
					action={`/settings/suggestions/${view.ask.suggestionId}/dismiss`}
					target="#categories"
					kind="new_category"
					id={view.ask.id}
					name={view.ask.name}
					stores={view.ask.stores}
					focus
				/>
			</div>,
		);

	return settingsPage(
		c,
		"Categories · Settings",
		<section
			id="categories"
			aria-labelledby="categories-title"
			class="lg:max-w-3xl"
		>
			<SubpageHead title="Categories" titleId="categories-title" />
			<RecheckLine run={recheck} page="categories" />
			{view.listError && (
				<p role="alert" class="mt-3 text-sm text-over">
					{view.listError}
				</p>
			)}
			<div class="mt-3 border-t border-rule">
				{active.length === 0 && (
					<EmptyState
						kind="done"
						sentence="No active categories."
						hint={
							archived.length > 0
								? "Add one below, or restore an archived category."
								: "Add one below."
						}
					/>
				)}
				{active.map((category, i) => (
					<CategoryRow
						category={category}
						first={i === 0}
						last={i === active.length - 1}
						open={view.open === category.id}
						focus={view.focus === category.id && !view.errors}
						values={view.values}
						errors={view.errors}
						saved={
							view.saved?.kind === "category" && view.saved.id === category.id
								? "toast"
								: undefined
						}
					/>
				))}
				{cards}
				{moreSuggestions > 0 && (
					<p class="py-2 text-sm text-muted">
						{moreSuggestions} more suggestions will show once you decide these.
					</p>
				)}
				<AddCategoryRow
					open={adding}
					values={view.values}
					errors={view.errors}
				/>
				{archived.length > 0 && (
					<details
						class="group border-b border-rule"
						open={Boolean(view.restoreError)}
					>
						<summary class={summaryClass} autofocus={view.focus === "archived"}>
							<span class="min-w-0 flex-1">Archived ({archived.length})</span>
							{chevron}
						</summary>
						{view.restoreError && (
							<p role="alert" class="pb-2 text-sm text-over">
								{view.restoreError}
							</p>
						)}
						<ul class="pb-3">
							{archived.map((a) => (
								<li class="flex min-h-11 items-center gap-4">
									<CategoryIcon icon={a.icon} color={a.color} />
									<span class="text-lg text-muted">{a.name}</span>
									<form
										id={`cat-${a.id}-restore-form`}
										class="ml-auto"
										{...swap(
											`/settings/categories/${a.id}/restore`,
											`cat-${a.id}-restore`,
										)}
									>
										<Button
											id={`cat-${a.id}-restore`}
											type="submit"
											kind="text"
											busyLabel="Restoring…"
										>
											Restore
										</Button>
									</form>
								</li>
							))}
						</ul>
					</details>
				)}
			</div>
		</section>,
		view.status,
	);
}

/** Tally's rules (#214, #195, decision 101): the Always list A to Z, and the Never suggest lines. */
async function renderRules(c: Context<App>, view: View = {}) {
	const db = c.env.DB;
	const today = view.today ?? todayIn(await householdTimeZone(db));
	const aiSwitches = await readAiSwitches(db);

	const rulesSearch =
		view.rulesSearch ??
		new URL(c.req.url).searchParams.get("rules_search") ??
		"";

	const ruleData = await merchantRules(db, aiSwitches.names, rulesSearch);
	const neverRules = await neverSuggestRules(db);

	return settingsPage(
		c,
		"Tally's rules · Settings",
		<MerchantRules
			head={
				<SubpageHead title="Tally's rules" titleId="merchant-rules-title" />
			}
			rules={ruleData.rules.map((rule) => ({
				...rule,
				archived: rule.archived === 1,
			}))}
			total={ruleData.total}
			focusRuleIndex={view.focusRuleIndex}
			focusHeading={view.focusMerchantHeading}
			error={view.merchantRuleError}
			neverRules={neverRules}
			neverFocus={view.focusNever}
			today={today}
			search={
				ruleData.total > MERCHANT_RULE_SEARCH_THRESHOLD ? rulesSearch : ""
			}
		/>,
		view.status,
	);
}

async function renderLearned(c: Context<App>, view: View = {}) {
	const lines = await loadLearnedLines(c.env.DB);
	const categories = await learnedCategoryChoices(c.env.DB);

	return settingsPage(
		c,
		"What Tally has learned · Settings",
		<LearnedPage
			lines={lines}
			error={view.learnedError}
			change={view.learnedChange}
			categories={categories}
		/>,
		view.status,
	);
}

/** Which control of the bank sign-in emails block takes focus after a swap, from the page's focus. */
function bankSignInEmailFocus(focus: View["focus"]) {
	if (focus === "bank-sign-in-email-switch") return "switch";

	if (focus === "bank-sign-in-email-summary") return "summary";

	if (focus === "bank-sign-in-email-remove") return "remove";

	return undefined;
}

/** Household (decisions 67, 72, 82): the time zone and the bank sign-in emails switch with its recipients. */
async function renderHousehold(c: Context<App>, view: View = {}) {
	const db = c.env.DB;
	const timeZone = view.timeZone ?? (await householdTimeZone(db));
	const bankEmailsOn = await readBankSignInEmails(db);
	const members = await reconnectRecipients(db);

	return settingsPage(
		c,
		"Household · Settings",
		<section
			id="household"
			aria-labelledby="household-title"
			class="lg:max-w-3xl"
		>
			<SubpageHead title="Household" titleId="household-title" />
			<div class="mt-3 border-t border-rule">
				<TimeZoneRow
					zone={timeZone}
					error={view.zoneError}
					focus={view.focus === "zone"}
					saved={view.saved?.kind === "zone" ? "toast" : undefined}
				/>
				<BankSignInEmails
					on={bankEmailsOn}
					recipients={members.results.map(({ email }) => email)}
					error={view.bankSignInEmailError}
					open={Boolean(view.bankSignInEmailsOpen)}
					focus={bankSignInEmailFocus(view.focus)}
					focusEmail={view.bankSignInEmailFocusEmail}
				/>
			</div>
		</section>,
		view.status,
	);
}

/** People (decision 81): the household's names, Everyone first. */
async function renderPeople(c: Context<App>, view: View = {}) {
	const people = await householdPeopleList(c.env.DB);

	return settingsPage(
		c,
		"People · Settings",
		<HouseholdPeople
			head={
				<SubpageHead
					title="People"
					titleId="people-title"
					focus={view.peopleFocus}
				/>
			}
			people={people}
			openId={view.peopleOpen}
			addOpen={view.peopleAddOpen}
			error={view.peopleError}
			errorPersonId={view.peopleErrorPersonId}
			value={view.peopleValue}
			saved={
				view.saved?.kind === "person"
					? { id: view.saved.id, mark: "toast" }
					: undefined
			}
		/>,
		view.status,
	);
}

/** AI suggestions (decision 73, P41 B): the switches and the month's tally. */
async function renderAi(c: Context<App>, view: View = {}) {
	const db = c.env.DB;
	const today = view.today ?? todayIn(await householdTimeZone(db));
	const switches = await readAiSwitches(db);
	const tally = await readAiTally(db, today);

	return settingsPage(
		c,
		"AI suggestions · Settings",
		<AiPage switches={switches} tally={tally} focus={view.aiFocus} />,
		view.status,
	);
}

/** Your data (spec §8.1): the two downloads. Nothing on it posts. */
function renderData(c: Context<App>) {
	return settingsPage(
		c,
		"Your data · Settings",
		<section
			id="your-data"
			aria-labelledby="your-data-title"
			class="lg:max-w-3xl"
		>
			<SubpageHead title="Your data" titleId="your-data-title" />
			<p class="mt-1 text-muted">
				Everything Tally has stored, to keep or open elsewhere. Bank logins are
				never included.
			</p>
			<div class="mt-4 flex flex-col items-start gap-3">
				<Button kind="secondary" href="/settings/export/transactions.csv">
					Download transactions (CSV)
				</Button>
				<Button kind="secondary" href="/settings/export/tally.json">
					Download everything (JSON)
				</Button>
			</div>
		</section>,
	);
}

/** The page a section draws, with the view its request needs. Each save answers with the page it lives on. */
export function renderPage(c: Context<App>, page: Page, view: View = {}) {
	switch (page) {
		case "categories":
			return renderCategories(c, view);
		case "rules":
			return renderRules(c, view);
		case "learned":
			return renderLearned(c, view);
		case "household":
			return renderHousehold(c, view);
		case "people":
			return renderPeople(c, view);
		case "ai":
			return renderAi(c, view);
		case "data":
			return renderData(c);
	}
}

/** The categories page again, for an Undo answer of the re-check (decision 160): the page the toast was shown on. */
export function categoriesAgain(c: Context<App>) {
	return renderPage(c, "categories");
}

/** After a change: htmx gets the page the change lives on, with a toast and announcement; a plain browser goes there. */
export function done(
	c: Context<App>,
	toast: string,
	announce: string,
	view: Done,
) {
	if (!c.req.header("HX-Request"))
		return c.redirect(`/settings/${view.page}`, 303);
	c.header(
		"HX-Trigger",
		hxTrigger({ toast: { message: toast, type: "success" }, announce }),
	);

	return renderPage(c, view.page, view);
}

const numberParam = (c: Context<App>, key: string) => {
	const read = readAtEdge(CategoryId, c.req.query(key));

	return read.ok ? read.value : undefined;
};

pageRoutes.get("/settings", (c) => renderContents(c));

pageRoutes.get("/settings/categories", (c) =>
	renderCategories(c, {
		open: numberParam(c, "open"),
		focus: numberParam(c, "focus"),
	}),
);

pageRoutes.get("/settings/rules", (c) => renderRules(c));

pageRoutes.get("/settings/learned", (c) => renderLearned(c));

pageRoutes.get("/settings/household", (c) =>
	renderHousehold(c, {
		focus: c.req.query("focus") === "zone" ? "zone" : undefined,
	}),
);

pageRoutes.get("/settings/people", (c) =>
	renderPeople(c, { peopleFocus: c.req.query("peopleFocus") === "1" }),
);

pageRoutes.get("/settings/ai", (c) => renderAi(c));

pageRoutes.get("/settings/data", (c) => renderData(c));

pageRoutes.get("/settings/export/transactions.csv", async (c) => {
	c.header("Content-Type", "text/csv; charset=utf-8");
	c.header("Cache-Control", "no-store");
	c.header(
		"Content-Disposition",
		`attachment; filename="tally-transactions-${await householdToday(c.env.DB)}.csv"`,
	);

	return c.body(await transactionsCsv(c.env.DB));
});

pageRoutes.get("/settings/export/tally.json", async (c) => {
	c.header("Cache-Control", "no-store");
	c.header(
		"Content-Disposition",
		`attachment; filename="tally-${await householdToday(c.env.DB)}.json"`,
	);

	return c.json(await tallyExport(c.env.DB));
});
