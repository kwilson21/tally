import type { Child } from "hono/jsx";
import { Wordmark } from "../views/layout/brand";
import { FeedbackButton } from "../views/layout/feedback-button";
import { DemoBanner } from "../views/layout/layout";

export type Tier = "visual" | "interactive" | "flow";

// Each tier's pill says its name; the word carries the meaning, not the style.
const PILL: Record<Tier, [string, string]> = {
	visual: ["Visual", "border border-rule text-muted"],
	interactive: ["Interactive", "bg-band text-ink"],
	flow: ["Flow", "border border-ink text-ink"],
};

/** A tier's name as a small pill. */
export function TierPill({ tier }: { tier: Tier }) {
	const [label, look] = PILL[tier];

	return (
		<span class={`rounded-full px-2.5 py-0.5 text-sm font-medium ${look}`}>
			{label}
		</span>
	);
}

type SpecimenProps = {
	id: string;
	title: string;
	/** DESIGN.md's one sentence for it. */
	sentence: string;
	tier: Tier;
	/** The DESIGN.md component names it shows (test/design-system-route.test.ts checks every one is shown). */
	components?: string[];
	children?: Child;
};

/**
 * One catalog entry: its name, tier and sentence, then its states. A Visual one is inert to htmx
 * (`hx-disable`), so nothing inside it can make a request.
 */
export function Specimen({
	id,
	title,
	sentence,
	tier,
	components = [],
	children,
}: SpecimenProps) {
	return (
		<section
			id={id}
			aria-labelledby={`${id}-title`}
			data-ds-tier={tier}
			data-ds-components={components.join(" ")}
			hx-disable={tier === "visual" ? "" : undefined}
			class="border-t border-rule py-8"
		>
			<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
				<h3 id={`${id}-title`} class="text-xl font-semibold">
					{title}
				</h3>
				<TierPill tier={tier} />
			</div>
			<p class="mt-1 max-w-prose text-muted">{sentence}</p>
			<div class="mt-5 flex flex-col gap-6">{children}</div>
		</section>
	);
}

/** One state of a component, with a short label above it. */
export function State({
	label,
	children,
}: {
	label: string;
	children?: Child;
}) {
	return (
		<div class="flex flex-col gap-2">
			<p class="text-sm font-medium text-muted">{label}</p>
			<div>{children}</div>
		</div>
	);
}

/** DESIGN.md's eight questions for an interactive component, in order. */
export const USE_SPEC_PARTS = [
	["purpose", "Purpose"],
	["affordance", "Affordance"],
	["states", "States"],
	["feedback", "Feedback"],
	["input", "Input"],
	["motion", "Motion"],
	["edges", "Edge cases"],
	["words", "Words"],
] as const;

export type UseSpecText = Record<(typeof USE_SPEC_PARTS)[number][0], Child>;

/** The box a use spec's rows sit in. */
function SpecList({ children }: { children?: Child }) {
	return (
		<div class="max-w-prose">
			<p class="text-sm font-medium text-muted">How it's used</p>
			<dl class="mt-2 divide-y divide-rule border-y border-rule">{children}</dl>
		</div>
	);
}

function SpecRow({ label, children }: { label: string; children?: Child }) {
	return (
		<div class="py-3 sm:grid sm:grid-cols-[8rem_1fr] sm:gap-4">
			<dt class="font-medium">{label}</dt>
			<dd class="mt-1 sm:mt-0">{children}</dd>
		</div>
	);
}

/** A component's use spec (DESIGN.md, "Use"): all eight answers, shown next to it for sign-off. */
export function UseSpec({ spec }: { spec: UseSpecText }) {
	return (
		<SpecList>
			{USE_SPEC_PARTS.map(([key, label]) => (
				<SpecRow label={label}>{spec[key]}</SpecRow>
			))}
		</SpecList>
	);
}

/**
 * Part 6 of the use spec alone (DESIGN.md, "Use": what moves, how long, and the reduced-motion
 * version), for a part of the page that isn't an interactive component with a spec of its own: the
 * page shell, whose pages cross-fade.
 */
export function MotionSpec({ children }: { children?: Child }) {
	return (
		<SpecList>
			<SpecRow label="Motion">{children}</SpecRow>
		</SpecList>
	);
}

/**
 * A sheet drawn on the catalog page (#610). A sheet is fixed to the viewport, so the frame must contain it: `contain-paint`
 * makes the frame the containing block for the sheet and its backdrop, and clips them to its box. A fixed child adds
 * nothing to its parent's height, so the frame has a height that holds the tallest state (the paid plan's sheet is 574 px
 * at 320 wide). `inert`, as the other drawings are, so nothing in it can take focus or be pressed.
 */
export function SheetFrame({ children }: { children?: Child }) {
	return (
		<div
			inert
			data-sheet-frame=""
			class="h-[40rem] max-w-xl overflow-hidden contain-paint rounded-t-sheet border border-rule bg-paper"
		>
			{children}
		</div>
	);
}

/**
 * A setup page drawn on the catalog page as /setup will draw it (P142 A, decision 148): one labelled, inert picture. Below lg
 * it is at least a phone's height (780px), so a short screen's foot sits at the picture's foot as on a phone, and a taller
 * screen grows the picture to its full height, so its foot shows under the whole body (not pinned over it); from lg it is as
 * tall as the screen, its column centred, as on desktop.
 */
export function SetupFrame({
	label,
	children,
}: {
	label: string;
	children?: Child;
}) {
	return (
		<div
			role="img"
			aria-label={label}
			class="flex min-h-[780px] flex-col overflow-hidden rounded-control border border-ink bg-paper lg:block lg:h-auto lg:min-h-0"
		>
			<div
				inert
				class="flex flex-1 flex-col px-5 pt-6 lg:block lg:h-auto lg:px-8 lg:pb-8"
			>
				<div class="mx-auto max-w-md flex w-full flex-1 flex-col lg:block">
					<div class="mb-2 flex items-center justify-between gap-3">
						<Wordmark />
						<FeedbackButton />
					</div>
					{children}
				</div>
			</div>
		</div>
	);
}

/**
 * A phone's first screen: 390 wide inside its 1px border and 788 tall, which is 844 minus the 56px
 * tab bar. What's below its edge is what a person scrolls to see. On a narrower screen it scrolls
 * sideways in its column rather than shrinking, so the text wraps exactly as on a real phone.
 */
export function PhoneFrame({
	label,
	demo = true,
	tall = false,
	children,
}: {
	label: string;
	/** The demo banner on top; false draws the family app. */
	demo?: boolean;
	/** A taller screen, for a group that doesn't fit in the usual 790px. */
	tall?: boolean;
	children?: Child;
}) {
	// A picture of a screen, not a working one: one labelled image with nothing inside to Tab to.
	return (
		<div class="overflow-x-auto">
			<div
				role="img"
				aria-label={label}
				class={`relative ${tall ? "h-[880px]" : "h-[790px]"} w-[392px] shrink-0 overflow-hidden rounded-control border border-ink bg-paper`}
			>
				<div inert>
					{demo && <DemoBanner />}
					<div class="px-5 pt-6">
						<div class="mb-4">
							<Wordmark />
						</div>
						{children}
					</div>
				</div>
			</div>
		</div>
	);
}
