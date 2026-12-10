import type { CategorySummary } from "../../budget";
import {
	type CauseKind,
	monthCause,
	monthCauses,
	type NamedCause,
} from "../../budgets/month-cause";
import { wholeUnlessTiny } from "../../money";
import { CategoryIcon } from "../settings/category";
import { endBarRatio } from "../ui/bar";
import { categoryRowAmount, REFUND_WORDS } from "../ui/category-amount";
import { headlineAmountClass } from "../ui/headline-amount";

/** The id of a finished month's Not budgeted heading, which its cause line links to (P132 A). */
export const notBudgetedId = (chartId: string) => `${chartId}-not-budgeted`;

/** The id of a finished month's Needs a category row, which its cause line links to (decision 121). */
export const needsCategoryId = (chartId: string) => `${chartId}-needs-category`;

const SHORT_NAMES = new Map<string, string>([
	["Groceries", "Groc."],
	["Eating Out", "Eating"],
	["Gas", "Gas"],
	["Kids", "Kids"],
	["Household", "Home"],
	["Utilities", "Util."],
	["Clothing", "Cloth."],
	["Gifts", "Gifts"],
	["Pets", "Pets"],
]);

/** Short labels for a finished-month chart, disambiguated by the full category set. */
export function monthEndLabels(names: string[]): string[] {
	const normalized = names.map((name) =>
		name.normalize("NFC").trim().replace(/\s+/g, " "),
	);

	const words = normalized.map((name) => name.split(/\s+/));
	const extra = names.map(() => 0);
	const fullSpecial = names.map(() => false);

	const labelAt = (index: number) => {
		const name = normalized[index] ?? "";
		const parts = words[index] ?? [name];
		const first = Array.from(parts[0] ?? "");

		const count = Math.min(
			first.length,
			6 + (parts.length === 1 ? (extra[index] ?? 0) : 0),
		);

		const base = `${first.slice(0, count).join("")}${count < first.length ? "." : ""}`;

		if (fullSpecial[index]) return name;

		if ((extra[index] ?? 0) === 0)
			return SHORT_NAMES.has(name) ? (SHORT_NAMES.get(name) ?? base) : base;

		if (parts.length === 1) return base || name;
		let remaining = extra[index] ?? 0;

		const suffix = parts.slice(1).flatMap((part) => {
			if (remaining <= 0) return [];
			const chars = Array.from(part);
			const shown = chars.slice(0, remaining);
			remaining -= shown.length;

			return [`${shown.join("")}${shown.length < chars.length ? "." : ""}`];
		});

		return [base, ...suffix].filter(Boolean).join(" ") || name;
	};

	for (let pass = 0; pass <= names.length * 2; pass++) {
		const groups = new Map<string, number[]>();

		for (let index = 0; index < names.length; index++) {
			const label = labelAt(index);
			groups.set(label, [...(groups.get(label) ?? []), index]);
		}

		const duplicates = [...groups.values()].filter((group) => group.length > 1);

		if (!duplicates.length)
			return uniqueLabels(names.map((_, index) => labelAt(index)));

		for (const group of duplicates) {
			for (const index of group) {
				if (SHORT_NAMES.has(normalized[index] ?? "")) fullSpecial[index] = true;
				else extra[index] = (extra[index] ?? 0) + 1;
			}
		}
	}

	return uniqueLabels(names.map((name, index) => normalized[index] || name));
}

function uniqueLabels(labels: string[]): string[] {
	const used = new Set<string>();

	return labels.map((label) => {
		const base = label.normalize("NFC").trim();
		let result = base;

		for (let suffix = 2; used.has(result); suffix++)
			result = `${base} ${suffix}`;
		used.add(result);

		return result;
	});
}

// At text-sm, 8 SVG units per Unicode code point is a conservative width estimate.
const labelNeedsCap = (text: string, cap = 62) =>
	Array.from(text).length * 8 > cap;

// Home's lg:max-w-2xl column is 672px; the wide copy of a ten-category chart stays within #300's 667px.
const WIDE_COPY_MAX = 667;

// The wide copy's room after its last bar: 6 units, then the budget word at the same estimate.
const BUDGET_WORD_ROOM = 6 + Array.from("budget").length * 8;

function EndBars({
	rows,
	chartId,
}: {
	rows: CategorySummary[];
	chartId: string;
}) {
	const scrolls = rows.length > 5;
	const scrollsAtLg = rows.length > 10;
	const phoneOnlyCue = scrolls && !scrollsAtLg;
	const left = scrolls ? 31 : 4;
	const areaRight = 292;
	const unit = 72;
	const barWidth = 42;
	const labels = monthEndLabels(rows.map((row) => row.name));

	const step =
		rows.length > 1 && !scrolls
			? Math.min(66, (areaRight - left - barWidth) / (rows.length - 1))
			: 66;

	// The wide copy of six to ten categories tightens its spacing so it fits WIDE_COPY_MAX with the budget word.
	const wideStep = Math.min(
		66,
		(WIDE_COPY_MAX - left - barWidth - BUDGET_WORD_ROOM) / (rows.length - 1),
	);

	const x0 = !scrolls
		? left + (areaRight - left - ((rows.length - 1) * step + barWidth)) / 2
		: left;

	const names = rows
		.map(
			(row) =>
				`${row.name} ${wholeUnlessTiny(row.spentCents)} of ${wholeUnlessTiny(row.budgetCents)}`,
		)
		.join(", ");

	// The 44px of trailing space is the phone cue's room. Only a copy where the cue shows reserves it.
	const chart = (cueSpace: boolean) => {
		// The wide copy has no cue: it ends at its last bar and keeps only the budget word's room.
		const wide = scrolls && !cueSpace;
		const barStep = wide ? wideStep : step;
		const lastBarEnd = x0 + Math.max(0, rows.length - 1) * barStep + barWidth;

		const width = wide
			? lastBarEnd + BUDGET_WORD_ROOM
			: Math.max(
					350,
					left + Math.max(0, rows.length - 1) * 66 + 42 + (cueSpace ? 44 : 0),
				);

		const lineEnd = wide ? lastBarEnd : scrolls ? width : areaRight;
		const wordX = wide ? lastBarEnd + 6 : scrolls ? width - 4 : areaRight + 6;
		const labelCap = wide ? Math.min(62, barStep - 4) : 62;

		return (
			<svg
				viewBox={`0 0 ${width} 142`}
				width={scrolls ? width : undefined}
				class={scrolls ? "block max-w-none" : "block w-full"}
				role="img"
				aria-label={`Spent against each budget: ${names || "no budgeted categories"}`}
			>
				<line
					x1={left}
					x2={lineEnd}
					y1="40"
					y2="40"
					class="stroke-muted"
					stroke-width="1"
					stroke-dasharray="4 4"
				/>
				<text
					x={wordX}
					y="45"
					text-anchor={scrolls && !wide ? "end" : undefined}
					class="fill-muted text-sm"
				>
					budget
				</text>
				{rows.map((row, index) => {
					const base = 112;
					const over = row.spentCents > row.budgetCents;

					const height = Math.max(
						3,
						Math.round(
							endBarRatio(row.spentCents, row.budgetCents).ratio * unit,
						),
					);

					const x = x0 + index * barStep;

					return (
						<g>
							<rect
								x={x}
								y={base - height}
								width={barWidth}
								height={height}
								rx="3"
								class={over ? "fill-over" : "fill-muted/60"}
							/>
							{over && (
								<text
									x={x + barWidth / 2}
									y={base - height - 6}
									text-anchor="middle"
									class="fill-over text-sm font-semibold tabular-nums"
									aria-label={`Over budget by ${wholeUnlessTiny(row.spentCents - row.budgetCents)}`}
									{...(labelNeedsCap(
										`+${wholeUnlessTiny(row.spentCents - row.budgetCents)}`,
										labelCap,
									)
										? { textLength: labelCap, lengthAdjust: "spacingAndGlyphs" }
										: {})}
								>
									<title>
										+{wholeUnlessTiny(row.spentCents - row.budgetCents)}
									</title>
									+{wholeUnlessTiny(row.spentCents - row.budgetCents)}
								</text>
							)}
							<text
								x={x + barWidth / 2}
								y={base + 20}
								text-anchor="middle"
								class="fill-muted text-sm"
								aria-label={row.name}
								{...(labelNeedsCap(labels[index] ?? "", labelCap)
									? { textLength: labelCap, lengthAdjust: "spacingAndGlyphs" }
									: {})}
							>
								<title>{row.name}</title>
								{labels[index]}
							</text>
						</g>
					);
				})}
			</svg>
		);
	};

	// The wrapper's id is the bars' target for a finished month's cause line (MonthEnd).
	if (!scrolls)
		return (
			<div id={`${chartId}-bars`} class="mt-4">
				{chart(false)}
			</div>
		);

	return (
		<div id={`${chartId}-bars`} class="relative mt-4">
			{/* A section with a name is a region landmark, and the arrow keys scroll it, so it takes focus. */}
			<section
				tabindex={0}
				aria-label={`${rows.length} categories; scroll sideways to see them all`}
				class={
					phoneOnlyCue
						? "max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent lg:hidden"
						: "max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				}
				// The arrow keys scroll this region, so keyboard.js leaves ← and → to it (decision 118).
				data-sideways=""
			>
				<div class="flex w-max">
					{chart(scrolls)}
					<span class="month-end-chart-tail" aria-hidden="true" />
					<span
						id={`${chartId}-chart-end`}
						class="w-px shrink-0"
						aria-hidden="true"
					/>
				</div>
			</section>
			<span
				class={
					phoneOnlyCue
						? "month-end-budget-label lg:hidden"
						: "month-end-budget-label"
				}
				aria-hidden="true"
			>
				budget
			</span>
			<span
				class={
					phoneOnlyCue
						? "month-end-chart-fade lg:hidden"
						: "month-end-chart-fade"
				}
				aria-hidden="true"
			/>
			<a
				href={`#${chartId}-chart-end`}
				aria-label="Show the rest of the categories"
				class={
					phoneOnlyCue
						? "month-end-chart-more inline-flex items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent lg:hidden"
						: "month-end-chart-more inline-flex items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
				}
			>
				<span
					class={
						phoneOnlyCue
							? "month-end-chart-more-icon month-end-swipe-arrow inline-flex size-[34px] items-center justify-center rounded-full bg-ink text-lg text-paper shadow-swipe-cue lg:hidden"
							: "month-end-chart-more-icon month-end-swipe-arrow inline-flex size-[34px] items-center justify-center rounded-full bg-ink text-lg text-paper shadow-swipe-cue"
					}
					aria-hidden="true"
				>
					→
				</span>
				<span class="sr-only">Show the rest of the categories</span>
			</a>
			<p
				class={
					phoneOnlyCue
						? "mt-1 flex items-center justify-center gap-2 text-sm text-muted lg:hidden"
						: "mt-1 flex items-center justify-center gap-2 text-sm text-muted"
				}
			>
				<span
					class={
						phoneOnlyCue
							? "month-end-swipe-arrow month-end-swipe-arrow-left text-accent lg:hidden"
							: "month-end-swipe-arrow month-end-swipe-arrow-left text-accent"
					}
					aria-hidden="true"
				>
					←
				</span>
				swipe sideways for the rest
				<span
					class={
						phoneOnlyCue
							? "month-end-swipe-arrow text-accent lg:hidden"
							: "month-end-swipe-arrow text-accent"
					}
					aria-hidden="true"
				>
					→
				</span>
			</p>
			{phoneOnlyCue && (
				<div class="mt-4 hidden lg:block">{chart(scrollsAtLg)}</div>
			)}
		</div>
	);
}

const CAUSE_LINK =
	"inline-flex min-h-11 items-center text-muted underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

/** Where a named cause is listed: an over-budget category in the bars, the rest in Not budgeted or its Needs a category row. */
function causeHref(chartId: string, kind: CauseKind) {
	if (kind === "over") return `#${chartId}-bars`;

	return `#${kind === "unbudgeted" ? notBudgetedId(chartId) : needsCategoryId(chartId)}`;
}

/** A finished month's net budget result and its category bars. */
export function MonthEnd({
	chartId,
	monthName,
	amountCents,
	rows,
	unbudgeted,
	needsCategoryCents,
}: {
	chartId: string;
	monthName: string;
	amountCents: number;
	rows: CategorySummary[];
	/** Categories with no budget and their spending: a cause of an Over month (P132 A). */
	unbudgeted: { name: string; spentCents: number }[];
	/** The month's uncategorized money: a cause of an Over month, named Needs a category (decision 121). */
	needsCategoryCents: number;
}) {
	// With no budgeted category there is no stamp, and a negative result keeps its minus sign in ink, like Home's Safe to spend (#519).
	const budgeted = rows.length > 0;
	const over = budgeted && amountCents < 0;
	const sign = !budgeted && amountCents < 0 ? "−" : "";
	const amount = sign + wholeUnlessTiny(Math.abs(amountCents));

	// Only an Over month names its causes. When they all share a place the line is one link to it; otherwise each named cause links to its own.
	const cause = over
		? monthCause(
				monthCauses(rows, unbudgeted, needsCategoryCents),
				-amountCents,
			)
		: null;

	return (
		<section aria-label={`${monthName} ended`}>
			<p class="mt-4 text-lg text-muted">{monthName} ended</p>
			<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
				<p
					class={`whitespace-nowrap font-serif text-6xl font-semibold tabular-nums tracking-tight ${over ? "text-over" : ""} ${headlineAmountClass(amount)}`}
				>
					{amount}
				</p>
				{budgeted && (
					<span
						class={`inline-block -rotate-3 rounded-control border-2 px-3 py-0.5 font-serif text-2xl font-semibold ${over ? "border-over text-over" : "border-ok text-ok"}`}
					>
						{over ? "Over" : "Under"}
						<span class="sr-only"> budget</span>
					</span>
				)}
			</div>
			{cause && <CauseLine chartId={chartId} cause={cause} />}
			<EndBars rows={rows} chartId={chartId} />
		</section>
	);
}

/**
 * A finished month's cause line. When its named causes share a place it is one link to that place; when they don't,
 * the lead and the joining words are plain muted text and each named cause links to its own place (decision 121).
 */
function CauseLine({
	chartId,
	cause,
}: {
	chartId: string;
	cause: { text: string; lead: string; named: NamedCause[] };
}) {
	const [first] = cause.named;

	if (!first) return null;

	if (cause.named.every((named) => named.kind === first.kind))
		return (
			<p class="mt-2 text-muted">
				<a href={causeHref(chartId, first.kind)} class={CAUSE_LINK}>
					{cause.text}
				</a>
			</p>
		);

	return (
		<p class="mt-2 text-muted">
			{cause.lead}
			{cause.named.map((named, index) => (
				<>
					{index > 0 && " and "}
					<a href={causeHref(chartId, named.kind)} class={CAUSE_LINK}>
						{named.words}
					</a>
				</>
			))}
			.
		</p>
	);
}

/** A finished month's unbudgeted spending is information, without a budget action. */
export function PastNotBudgeted({
	items,
	needsCategory,
	chartId,
}: {
	items: { name: string; icon: string; color: string; spentCents: number }[];
	/** The month's uncategorized money, named once as the list's last row (#310). */
	needsCategory?: { spentCents: number; count: number };
	/** The month's chart id: the heading and the Needs a category row take the ids its cause line links to (decision 121). */
	chartId?: string;
}) {
	// Shown when the result includes uncategorized money: a non-zero amount, or transactions that net to $0.
	const needs =
		needsCategory && (needsCategory.count > 0 || needsCategory.spentCents !== 0)
			? needsCategory
			: undefined;

	if (items.length === 0 && !needs) return null;

	return (
		<>
			<h3
				id={chartId ? notBudgetedId(chartId) : undefined}
				class="mt-6 text-sm text-muted"
			>
				Not budgeted
			</h3>
			<ul class="divide-y divide-rule">
				{items.map((item) => (
					<li class="flex min-h-11 items-center gap-4 py-2">
						<CategoryIcon icon={item.icon} color={item.color} />
						<span class="min-w-0 flex-1 truncate text-lg">{item.name}</span>
						<span class={categoryRowAmount(item.spentCents).className}>
							{categoryRowAmount(item.spentCents).text}
							{item.spentCents < 0 && (
								<span class="sr-only">{REFUND_WORDS}</span>
							)}
						</span>
					</li>
				))}
				{needs && (
					<li
						id={chartId ? needsCategoryId(chartId) : undefined}
						class="flex min-h-11 items-center gap-4 py-2"
					>
						<CategoryIcon icon="list" color="" />
						<span class="min-w-0 flex-1 truncate text-lg">
							Needs a category
						</span>
						<span class={categoryRowAmount(needs.spentCents).className}>
							{categoryRowAmount(needs.spentCents).text}
							{needs.spentCents < 0 && (
								<span class="sr-only">{REFUND_WORDS}</span>
							)}
						</span>
					</li>
				)}
			</ul>
		</>
	);
}
