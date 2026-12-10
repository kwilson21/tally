import type { Child } from "hono/jsx";
import type { Bank } from "../../db/accounts";
import type { YourBank } from "../../first-tally/your-banks";
import {
	CATEGORY_SUGGESTION_LABELS,
	categorySuggestionMachine,
} from "../../machines/category-suggestion";
import {
	FEEDBACK_FILING_LABELS,
	feedbackFiling,
} from "../../machines/feedback-filing";
import {
	MERCHANT_SUGGESTION_LABELS,
	merchantSuggestionMachine,
} from "../../machines/merchant-suggestion";
import {
	PLAID_CONNECTION_LABELS,
	PLAID_CONNECTION_MOVE_GROUPS,
	plaidConnectionMachine,
} from "../../machines/plaid-connection";
import {
	PLAID_LEASE_LABELS,
	plaidLeaseMachine,
} from "../../machines/plaid-lease";
import {
	READY_CLAIM_LABELS,
	readyClaimMachine,
} from "../../machines/ready-claim";
import {
	SORTING_TURN_LABELS,
	sortingTurnMachine,
} from "../../machines/sorting-turn";
import { formatCents } from "../../money";
import { YourBanks } from "../../views/accounts/your-banks";
import {
	BudgetDiagram,
	CategoriesDiagram,
	ExclusionsDiagram,
	TransactionsDiagram,
} from "../../views/diagrams/how-diagrams";
import { MachineDiagram } from "../../views/diagrams/machine-diagram";
import { MachineTable } from "../../views/diagrams/machine-table";
import { SystemDiagram } from "../../views/diagrams/system-diagram";
import { StartHere } from "../../views/home/start-here";
import { ThingsToTry } from "../../views/home/things-to-try";
import { TallyMark, Wordmark } from "../../views/layout/brand";
import {
	Colophon,
	ContentsList,
	contentsPlaces,
} from "../../views/layout/contents-list";
import { HowFoot } from "../../views/layout/how-link";
import { ICON_NAMES, Icon } from "../../views/layout/icons";
import { LedgerIllustration } from "../../views/layout/illustration";
import {
	Key,
	KeysDetails,
	KeysSheetBody,
	Ledger,
} from "../../views/layout/keys";
import { DemoBanner } from "../../views/layout/layout";
import { WhyLink } from "../../views/layout/why-link";
import { CategoryIcon } from "../../views/settings/category";
import { Notebook } from "../../views/setup/notebook";
import { NotifyControl } from "../../views/setup/notify-control";
import { BusyRing } from "../../views/ui/busy-ring";
import { ProgressRow } from "../../views/ui/progress-row";
import { MACHINE_PURPOSE } from "../machine-purpose";
import {
	BUDGET_EXAMPLE,
	CATEGORIES_EXAMPLE,
	EXCLUSIONS_EXAMPLE,
	PROGRESS_ROWS,
	START_HERE,
	TRANSACTIONS_EXAMPLE,
} from "../mock";
import {
	MotionSpec,
	PhoneFrame,
	Specimen,
	State,
	TierPill,
	UseSpec,
	type UseSpecText,
} from "../specimen";
import {
	CATEGORY_COLORS,
	COLOR_TOKENS,
	DURATION_TOKENS,
	SHADOW_TOKENS,
	SWIPE_MOTION_TOKENS,
	TYPE_ROLES,
} from "../tokens";

export const SECTIONS = [
	["foundation", "Foundation"],
	["brand", "Brand and icons"],
	["shell", "Page shell"],
	["home", "Home's top"],
	["first-week", "A new family's first week"],
	["accounts", "Accounts"],
	["settings", "Settings"],
	["trends", "Trends"],
	["rows", "Rows"],
	["categorization", "Categorization"],
	["suggestions-review", "Suggestions review"],
	["controls", "Controls"],
	["ledger-form", "Ledger form"],
	["feedback", "Feedback and sheets"],
	["shortcuts", "Keyboard shortcuts"],
	["demo", "Guidance"],
	["diagrams", "Diagrams"],
] as const;

export function Group({
	id,
	title,
	children,
}: {
	id: (typeof SECTIONS)[number][0];
	title: string;
	children?: Child;
}) {
	return (
		<section id={id} aria-labelledby={`${id}-title`} class="mt-12">
			<h2 id={`${id}-title`} class="font-serif text-3xl font-semibold">
				{title}
			</h2>
			{children}
		</section>
	);
}

export function Intro() {
	return (
		<>
			<h1 class="font-serif text-5xl font-semibold tracking-tight">
				Design system
			</h1>
			<p class="mt-3 max-w-prose text-lg">
				Every part of Tally's interface, in each of its states. Each one is the
				real component the app uses, given sample data, so this page can't show
				something the app doesn't. The rules are in DESIGN.md.
			</p>
			<dl class="mt-6 grid gap-3 sm:grid-cols-3">
				{(
					[
						[
							"visual",
							"Static states side by side. Nothing here can reach the server.",
						],
						[
							"interactive",
							"Works in your browser without the server: try it.",
						],
						[
							"flow",
							"A journey of several steps, on its own page. The first flows come next.",
						],
					] as const
				).map(([tier, text]) => (
					<div class="flex flex-col items-start gap-1">
						<dt>
							<TierPill tier={tier} />
						</dt>
						<dd class="text-muted">{text}</dd>
					</div>
				))}
			</dl>
			<nav aria-label="Catalog sections" class="mt-6">
				<ul class="flex flex-wrap gap-x-5">
					{SECTIONS.map(([id, title]) => (
						<li>
							<a href={`#${id}`} class="inline-flex min-h-11 items-center">
								{title}
							</a>
						</li>
					))}
				</ul>
			</nav>
		</>
	);
}

export function Foundation() {
	return (
		<Group id="foundation" title="Foundation">
			<Specimen
				id="colors"
				title="Colors"
				tier="visual"
				sentence="Every color token, its use, and its contrast on paper. Status and category colors never share a hue."
			>
				<ul class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
					{COLOR_TOKENS.map((t) => (
						<li class="flex items-center gap-3">
							<span
								class={`size-12 shrink-0 rounded-control border border-rule ${t.swatch}`}
							/>
							<span class="min-w-0">
								<span class="block font-medium">
									{t.name} <span class="text-muted">{t.hex}</span>
								</span>
								<span class="block text-sm text-muted">
									{t.use} · {t.contrast}
								</span>
							</span>
						</li>
					))}
				</ul>
			</Specimen>
			<Specimen
				id="type"
				title="Type roles"
				tier="visual"
				sentence="Newsreader for the one thing that matters on a screen; Inter for everything else, with tabular figures where amounts, dates and counts line up or change in place."
			>
				{TYPE_ROLES.map((r) => (
					<State label={`${r.role} · ${r.classes}`}>
						<p class={r.classes}>{r.sample}</p>
					</State>
				))}
				<State label="Body / rows beside an amount column · normal figures in the words, tabular figures in the amounts">
					<div class="flex w-full max-w-sm flex-wrap items-start justify-between gap-x-4 gap-y-2 text-lg">
						<p>Time zone and bank sign-in emails</p>
						<div class="flex shrink-0 flex-col items-end text-right tabular-nums">
							<span>$412</span>
							<span>$1,284</span>
							<span>$36</span>
						</div>
					</div>
				</State>
			</Specimen>
			<Specimen
				id="radii"
				title="Radii and depth"
				tier="visual"
				sentence="Two radii, drawn as squircles where the browser supports it, and pills. No shadows except toasts: hairline rules separate things instead."
			>
				<div class="flex flex-wrap gap-6">
					<State label="rounded-control · inputs, buttons, tags, cards, the toast">
						<span class="block h-16 w-28 rounded-control border border-ink" />
					</State>
					<State label="rounded-sheet · the sheet's top corners, the panel's left corners">
						<span class="block h-16 w-28 rounded-t-sheet border border-ink" />
					</State>
					<State label="rounded-full · pills: chips, round ticks, round buttons">
						<span class="block h-11 w-28 rounded-full border border-ink" />
					</State>
				</div>
			</Specimen>
			<Specimen
				id="motion"
				title="Motion"
				tier="visual"
				sentence="Quiet confirmations in CSS only (decision 76): a switch's knob slides, a sheet rises, a toast fades in, and pages cross-fade; the budget bars fill on load. A finished-month chart's arrows nudge three times when more than five categories need scrolling, then rest. Reduced motion stops them. Every move names motion tokens in app.css, and the component's use spec says how it behaves."
			>
				<State label="Duration tokens (app.css @theme): a rule names one, never a length">
					<dl class="max-w-prose divide-y divide-rule border-y border-rule">
						{DURATION_TOKENS.map((t) => (
							<div class="py-3 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
								<dt class="font-medium">
									duration-{t.name} <span class="text-muted">{t.value}</span>
								</dt>
								<dd class="mt-1 text-muted sm:mt-0">{t.use}</dd>
							</div>
						))}
					</dl>
				</State>
				<State label="Swipe cue easing and distance tokens (app.css @theme)">
					<dl class="max-w-prose divide-y divide-rule border-y border-rule">
						{SWIPE_MOTION_TOKENS.map((t) => (
							<div class="py-3 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
								<dt class="font-medium">
									{t.name} <span class="text-muted">{t.value}</span>
								</dt>
								<dd class="mt-1 text-muted sm:mt-0">{t.use}</dd>
							</div>
						))}
					</dl>
				</State>
				<State label="Elevation token (app.css @theme)">
					<dl class="max-w-prose divide-y divide-rule border-y border-rule">
						{SHADOW_TOKENS.map((t) => (
							<div class="py-3 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
								<dt class="font-medium">{t.name}</dt>
								<dd class="mt-1 text-muted sm:mt-0">
									{t.value} · {t.use}
								</dd>
							</div>
						))}
					</dl>
				</State>
				<State label="The budget bar fills on load (reload the page to see it again)">
					<ul>
						{PROGRESS_ROWS.slice(0, 1).map((s) => (
							<ProgressRow {...s.props} />
						))}
					</ul>
				</State>
				<State label="Where to see the rest: tap a Switch, press Show a saved toast, open the bottom sheet's page, and follow a link between catalog pages">
					<p class="max-w-prose text-muted">
						Each plays here as it does in the app. Set your device to reduce
						motion and each one shows its end state at once.
					</p>
				</State>
			</Specimen>
		</Group>
	);
}

export function Brand() {
	return (
		<Group id="brand" title="Brand and icons">
			<Specimen
				id="wordmark"
				title="Wordmark and TallyMark"
				tier="visual"
				components={["Wordmark", "TallyMark"]}
				sentence="The tally-mark glyph plus serif “Tally”; the brand."
			>
				<div class="flex flex-wrap items-center gap-8">
					<Wordmark />
					<span class="text-ink">
						<TallyMark class="size-12" />
					</span>
				</div>
			</Specimen>
			<Specimen
				id="icon"
				title="Icon"
				tier="visual"
				components={["Icon"]}
				sentence="Lucide line icons, 1.75 stroke, currentColor, always aria-hidden."
			>
				<ul class="grid grid-cols-3 gap-4 sm:grid-cols-6 lg:grid-cols-8">
					{ICON_NAMES.map((name) => (
						<li class="flex flex-col items-center gap-1 text-center">
							<Icon name={name} />
							<span class="text-xs text-muted">{name}</span>
						</li>
					))}
				</ul>
			</Specimen>
			<Specimen
				id="category-icon"
				title="CategoryIcon"
				tier="visual"
				components={["CategoryIcon"]}
				sentence="A category's line icon, drawn in its color token."
			>
				<ul class="flex flex-wrap gap-6">
					{CATEGORY_COLORS.map((color) => (
						<li class="flex flex-col items-center gap-1">
							<CategoryIcon icon="groceries" color={color} />
							<span class="text-xs text-muted">{color}</span>
						</li>
					))}
				</ul>
			</Specimen>
			<Specimen
				id="illustration"
				title="LedgerIllustration"
				tier="visual"
				components={["LedgerIllustration"]}
				sentence="The notebook-and-pencil line drawing beside the headline; ink plus a terracotta pencil."
			>
				<LedgerIllustration />
			</Specimen>
			<Specimen
				id="notebook"
				title="Notebook"
				tier="visual"
				components={["Notebook"]}
				sentence="The first week's notebook with its tally strokes drawn so far, in ink (P125 E, decision 114). The strokes are its five lines in order, four short ones and then the slash. LedgerIllustration is this notebook with all five drawn."
			>
				<State label="None drawn: the notebook before a bank">
					<Notebook strokes={0} ink size="size-24" />
				</State>
				<State label="Two drawn, in ink">
					<Notebook strokes={2} ink size="size-24" />
				</State>
				<State label="All five drawn, in ink">
					<Notebook strokes={5} ink size="size-24" />
				</State>
			</Specimen>
			<Specimen
				id="yourbanks"
				title="YourBanks"
				tier="visual"
				components={["YourBanks"]}
				sentence="Home's Your banks list during a new family's first week (P140 A, decision 133). Its rows draw each bank's state. The list refreshes every 5 seconds while a bank is read or Tally sorts within the hour (decision 146), and this picture does not poll."
			>
				<State label="Two banks: one in, one being read with the ring">
					<YourBanks
						polls={false}
						banks={[CHASE_IN, AMEX_READING]}
						today={FIRST_WEEK_TODAY}
					/>
				</State>
				<State label="A bank that needs signing in: Paused, with no ring">
					<YourBanks
						polls={false}
						banks={[CHASE_IN, AMEX_PAUSED]}
						today={FIRST_WEEK_TODAY}
					/>
				</State>
				<State label="A bank linked over an hour ago, its history not in: Reading, with no ring">
					<YourBanks
						polls={false}
						banks={[AMEX_PAST_HOUR]}
						today={FIRST_WEEK_TODAY}
					/>
				</State>
			</Specimen>
			<Specimen
				id="busy-ring"
				title="BusyRing"
				tier="visual"
				components={["BusyRing"]}
				sentence="The busy ring: a spinning arc that shows work in progress. A button's busy label and a bank being read in the Your banks list both draw it, and it stops under reduced motion (app.css's button-spinner)."
			>
				<State label="Spinning, beside the words it stands for">
					<p class="flex items-center gap-2 text-sm text-muted">
						<BusyRing />
						Reading · 86 so far
					</p>
				</State>
			</Specimen>
			<Specimen
				id="notify-control"
				title="NotifyControl"
				tier="visual"
				components={["NotifyControl"]}
				sentence="Notify me on this device (decision 149): in setup's reading screen (/setup), under its status line, while the first questions are not open, one button that asks the browser to notify this device when the questions are ready, then the words that say it's on, the Home Screen hint for an iPhone or an iPad, or the quiet line that it's blocked. Each state is drawn here. In the app only the one that applies shows, and with no JavaScript none does."
			>
				<State label="Off: the button, with its one line under it">
					<NotifyControl
						vapidKey={NOTIFY_FAKE_KEY}
						shown="off"
						idSuffix="off"
					/>
				</State>
				<State label="On: a check and the words that say it is on">
					<NotifyControl vapidKey={NOTIFY_FAKE_KEY} shown="on" idSuffix="on" />
				</State>
				<State label="iPhone or iPad outside its Home Screen app: the hint in place of the button">
					<NotifyControl
						vapidKey={NOTIFY_FAKE_KEY}
						shown="iphone"
						idSuffix="iphone"
					/>
				</State>
				<State label="Blocked in this device's settings: the quiet line">
					<NotifyControl
						vapidKey={NOTIFY_FAKE_KEY}
						shown="blocked"
						idSuffix="blocked"
					/>
				</State>
				<UseSpec spec={NOTIFY_SPEC} />
			</Specimen>
		</Group>
	);
}

/** The first week's fake setup (P125 E): the household's day, and the reading screen's setup view from its fields. */
export const FIRST_WEEK_TODAY = "2026-10-14";

export const CHASE_IN: YourBank = {
	id: 3,
	name: "Chase",
	status: "ok",
	lastSyncedAt: "2026-10-14 08:00:00",
	historyCompleteAt: "2026-10-13 09:00:00",
	fresh: false,
	count: 412,
};

/** Chase while its history comes in (the reading screen, P142 A): linked within the hour, 86 transactions so far. */
export const CHASE_READING: YourBank = {
	...CHASE_IN,
	historyCompleteAt: null,
	fresh: true,
	count: 86,
};

export const AMEX_READING: YourBank = {
	id: 5,
	name: "American Express",
	status: "ok",
	lastSyncedAt: "2026-10-14 08:00:00",
	historyCompleteAt: null,
	fresh: true,
	count: 86,
};

export const AMEX_PAUSED: YourBank = {
	...AMEX_READING,
	status: "needs_attention",
};
const AMEX_PAST_HOUR: YourBank = { ...AMEX_READING, fresh: false };

/** More's fake banks: two connected, and one that needs signing in in its own state (P122 A). */
const MORE_TODAY = "2026-10-14";

const moreAccount = (
	id: number,
	name: string,
	mask: string,
	type = "checking",
	isLiability = false,
): Bank["accounts"][number] => ({
	id,
	name,
	mask,
	type,
	balanceCents: 100000,
	isLiability,
});

const moreBank = (overrides: Partial<Bank>): Bank => ({
	id: 1,
	name: "First Harbor Bank",
	needsAttention: false,
	lastSyncedAt: "2026-10-13 09:00:00",
	accounts: [
		moreAccount(1, "Checking", "0412"),
		moreAccount(2, "Savings", "7788", "savings"),
	],
	...overrides,
});

const MORE_BANKS: Bank[] = [
	moreBank({}),
	moreBank({
		id: 2,
		name: "Northline Card Services",
		accounts: [moreAccount(3, "Credit card", "9012", "credit", true)],
	}),
];

/** More as a phone draws it: its title, the contents list and the colophon, with the counts from contentsPlaces. */
function MoreSketch({
	demo,
	banks,
	toCheck,
	version,
}: {
	demo: boolean;
	banks: Bank[];
	toCheck: number;
	version?: string;
}) {
	return (
		<>
			<h1 class="font-serif text-5xl font-semibold tracking-tight">More</h1>
			<ContentsList
				places={contentsPlaces({
					demo,
					banks,
					today: MORE_TODAY,
					toCheck,
					appleCard: null,
				})}
			/>
			<Colophon demo={demo} version={version} />
		</>
	);
}

export function Shell() {
	return (
		<Group id="shell" title="Page shell">
			<Specimen
				id="layout"
				title="Layout, Sidebar and BottomTabs"
				tier="visual"
				components={["Layout", "Sidebar", "BottomTabs"]}
				sentence="Every page's shell: banner, navigation, main, toast and announce regions. The same destinations are a sidebar on desktop and four tabs plus More on phones. The desktop sidebar's second group, under a rule, holds How Tally works and Feedback; on a phone, Feedback sits in the top line beside the wordmark."
			>
				<p class="max-w-prose">
					This page is drawn inside the real Layout, so its demo banner,
					navigation, toast region and announcer are the app's own. Widen or
					narrow the window to see the sidebar and the tabs. No item is current
					here, because the catalog isn't one of the destinations.
				</p>
				<p class="max-w-prose">
					On phones, keyboard scrolling and the bottom of main use the same
					room, calculated from the fixed tabs, focus gap and safe-area inset,
					so the last row or form can clear the tabs. Feedback scrolls away with
					the page, so it takes no room. Desktop keeps its existing main
					spacing.
				</p>
				<MotionSpec>
					Pages cross-fade in 150 ms through the browser's own View Transitions,
					with no script: every page opts in with{" "}
					<code>
						@view-transition {"{"} navigation: auto; {"}"}
					</code>{" "}
					in app.css, which Layout loads on every page, and the browser's 250 ms
					is set to the confirmation token. Chrome and Edge 126 and later and
					Safari 18.2 and later play it; Firefox doesn't yet and just switches
					pages, as before. Reduced motion: the rule only applies where motion
					is welcome, so pages switch at once. A swap inside a page (a filter,
					one of Adjust's taps) never fades the page: htmx's transitions setting
					stays off. To see it, follow a link from this page to the bottom
					sheet's page and back.
				</MotionSpec>
			</Specimen>
			<Specimen
				id="more-contents"
				title="ContentsList and Colophon"
				tier="visual"
				components={["ContentsList", "Colophon"]}
				sentence="More is a contents page (P122 A, decision 111): each place is one ruled row with the sidebar's icon, its name, a dotted leader and a live count when there is one, and a muted line saying what it holds. The colophon closes the page with the tally mark: the demo's line, or the deploy's version in the family app."
			>
				<State label="The rest, in the demo: 3 accounts, and 3 suggestions to check">
					<PhoneFrame label="More on a phone in the demo: Accounts, 3 accounts; Settings, 3 to check; How Tally works, with the demo's colophon">
						<MoreSketch demo banks={MORE_BANKS} toCheck={3} />
					</PhoneFrame>
				</State>
				<State label="A bank needs signing in: Accounts says so, in brick">
					<PhoneFrame
						demo={false}
						label="More on a phone in the family app, with a bank that needs signing in: Accounts, Needs attention; Settings, 3 to check"
					>
						<MoreSketch
							demo={false}
							banks={MORE_BANKS.map((bank) => ({
								...bank,
								needsAttention: bank.id === 2,
							}))}
							toCheck={3}
							version="v2026.10.12 9e5e14d"
						/>
					</PhoneFrame>
				</State>
				<State label="Before any bank is linked: Accounts says None linked yet, and the colophon is left out with no version">
					<PhoneFrame
						demo={false}
						label="More on a phone in the family app, before any bank is linked: Accounts, None linked yet; How Tally works, with your numbers"
					>
						<MoreSketch demo={false} banks={[]} toCheck={0} />
					</PhoneFrame>
				</State>
			</Specimen>
		</Group>
	);
}

/** Home's Budget heading with its Adjust switch, as Home draws it. */

export const NOTIFY_FAKE_KEY = "catalog-fake-vapid-key";

// The notify control's use spec (DESIGN.md, "Use"; decision 149): all eight answers, for sign-off.
const NOTIFY_SPEC: UseSpecText = {
	purpose:
		"Let a person get one notification on this device when their first questions are ready, even after they've left Tally.",
	affordance:
		"An outlined, full-width button, Notify me on this device, with one muted line under it. Once on, a check and the words that say so take its place.",
	states:
		"Off: the button and its line. Busy: the button says Turning on… while the browser answers, and its ring turns. On: a check and the words Notifications are on for this device. iPhone or iPad outside its Home Screen app: the hint in place of the button. Blocked: the quiet line, in place of the button. Hover: no change (touch has none). Focus: the focus-visible ring on the button. Disabled: only while Turning on… shows. With no JavaScript, or in a browser without Web Push, none of the four shows.",
	feedback:
		"A tap asks the browser for permission at once, and the button says Turning on… until it answers. A granted tap saves the device and moves focus to the On line, which is read once. A dismissed prompt leaves the button as it was, with focus still on it and nothing said. A refused prompt shows the Blocked line and moves focus to it, so it is read once. A save that fails goes back to the button, and a toast says Couldn't save. Check your connection and try again.",
	input:
		"Touch: the button is 44px tall and full width. Keyboard: Tab to the button; Enter or Space taps it. Screen reader: the button is read as Notify me on this device, with its one line as its description; On and Blocked take focus so each is read once, and nothing is announced while the page is only set up.",
	motion:
		"The busy ring turns while the browser answers, as every busy button's does; under reduced motion it stops and the words Turning on… stay. Nothing else moves.",
	edges:
		"No Web Push, no keys, or the demo: nothing shows. Blocked before a tap: the Blocked line, with no button. An iPhone or iPad outside its Home Screen app gets the hint, not the button. A subscription made with old keys is removed, and the button returns. A device someone else turned on shows the button, quietly, and a tap moves it to you (decision 149). Long text wraps, and the button keeps its 44px height.",
	words:
		"Button: “Notify me on this device” · busy: “Turning on…” · line: “One notification when your questions are ready, if you've left Tally.” · On: “Notifications are on for this device.” · iPhone: “To get a notification on iPhone, add Tally to your Home Screen first: tap Share (under the ⋯ button on newer iPhones), then Add to Home Screen. Then open Tally from there and tap Notify me.” · iPad: “To get a notification on iPad, add Tally to your Home Screen first: tap Share (under the ⋯ button on newer iPads), then Add to Home Screen. Then open Tally from there and tap Notify me.” · Blocked: “Notifications are blocked for Tally in this device's settings.” · Save failed: “Couldn't save. Check your connection and try again.”",
};

// The welcome's use spec (P142 A, decision 148): all eight answers, for sign-off.

export function Picture({
	label,
	children,
}: {
	label: string;
	children?: Child;
}) {
	return (
		<div role="img" aria-label={label} class="max-w-2xl">
			<div inert>{children}</div>
		</div>
	);
}

export const whole = (cents: number) =>
	formatCents(cents, { wholeDollars: true });

export function Keys() {
	return (
		<Group id="shortcuts" title="Keyboard shortcuts">
			<Specimen
				id="key-chip"
				title="Key"
				tier="visual"
				components={["Key"]}
				sentence="A key's name in a small box with a rule, in the monospaced key face (the --font-mono token, used only here)."
			>
				<p class="flex flex-wrap items-center gap-2 text-lg">
					<Key>/</Key>
					<Key>?</Key>
					<Key>j</Key>
					<Key>Enter</Key>
					<Key>←</Key>
					<Key>u</Key>
				</p>
			</Specimen>
			<Specimen
				id="ledger"
				title="Ledger"
				tier="visual"
				components={["Ledger"]}
				sentence="Every key, in four groups: Anywhere, In a list, On Home and After a change. The same list in the sheet, the foot's details and More's row."
			>
				<div class="max-w-md">
					<Ledger />
				</div>
			</Specimen>
			<Specimen
				id="keys-details"
				title="Keyboard shortcuts details"
				tier="visual"
				components={["KeysDetails", "HowFoot"]}
				sentence="The foot's disclosure on desktop, under How this works: a chevron that turns when open, and the ledger inside. Without the script it is the whole list; below lg More's last row lists it instead."
			>
				<State label="Closed">
					<div class="max-w-md">
						<KeysDetails />
					</div>
				</State>
				<State label="Open">
					<div class="max-w-md">
						<KeysDetails open />
					</div>
				</State>
			</Specimen>
			<Specimen
				id="keys-more"
				title="Keyboard shortcuts row in More"
				tier="visual"
				components={["KeysDetails"]}
				sentence="Below lg, More's contents end in this row: the keyboard icon first, the chevron at the far right, and the same ledger in place."
			>
				<State label="Closed">
					<ul class="divide-y divide-rule border-y border-rule">
						<li>
							<KeysDetails row />
						</li>
					</ul>
				</State>
				<State label="Open">
					<ul class="divide-y divide-rule border-y border-rule">
						<li>
							<KeysDetails open row />
						</li>
					</ul>
				</State>
			</Specimen>
			<Specimen
				id="keys-sheet"
				title="Keyboard shortcuts sheet"
				tier="visual"
				components={["KeysSheet"]}
				sentence="The sheet ? opens: its title and the ledger, in a BottomSheet over the page. Cancel, Escape and the backdrop close it back to the same page. The sheet's frame is the BottomSheet specimen above; this is its body."
			>
				<div class="max-w-md rounded-sheet border border-rule bg-paper p-5">
					<KeysSheetBody titleId="keys-specimen-title" />
				</div>
			</Specimen>
		</Group>
	);
}

export function Demo() {
	return (
		<Group id="demo" title="Guidance">
			<Specimen
				id="demo-banner"
				title="DemoBanner"
				tier="visual"
				components={["DemoBanner"]}
				sentence="The line above every page in the demo, at every width: “Demo data. Nothing here is real.” and Start here, the one ink underlined link, to How Tally works' first section (P124 A). The family app has none."
			>
				<DemoBanner />
			</Specimen>
			<Specimen
				id="start-here-section"
				title="StartHere"
				tier="visual"
				components={["StartHere"]}
				sentence="How Tally works' first section in the demo (P124 A), directly under its title: the made-up family's sentence, “Three lines of N so far”, three bank lines struck through with Tally's row under each, the sentence on what would count without Tally, Safe to spend under a double rule, and the three things to try."
			>
				<StartHere
					storyMonthName="October"
					monthName="October"
					rawHref="/transactions?raw=1"
					lines={START_HERE.lines}
					safeToSpendCents={START_HERE.safeToSpendCents}
				/>
			</Specimen>
			<Specimen
				id="things-to-try"
				title="ThingsToTry"
				tier="visual"
				components={["ThingsToTry"]}
				sentence="The demo's three things to try, at the end of Start here on How Tally works (spec §9). Each link goes to where it's done. They left Home."
			>
				<ThingsToTry />
			</Specimen>
			<Specimen
				id="how-link"
				title="HowLink"
				tier="visual"
				components={["HowLink", "HowFoot"]}
				sentence="A small “How this works” link at the foot of each page, under a short rule, to its section of How Tally works in both environments. Why? links stay where they are."
			>
				<HowFoot section="budget" />
			</Specimen>
			<Specimen
				id="why-link"
				title="WhyLink"
				tier="visual"
				components={["WhyLink"]}
				sentence="A small terracotta “Why?” link beside a label goes to the exact section that explains the rule, with a distinct accessible name and a 44px target."
			>
				<p class="mt-2 flex flex-wrap items-center gap-x-2 font-serif text-lg italic">
					5 bills to pay soon, $1,062.49 in all
					<span aria-hidden="true" class="not-italic">
						·
					</span>
					<span class="font-sans not-italic">
						<WhyLink section="bills" topic="bills to pay soon" />
					</span>
				</p>
				<State label="Beside Category when a payment took the bill's category">
					<p class="flex items-center gap-2">
						Category <span aria-hidden="true">·</span>{" "}
						<WhyLink section="categorization" topic="this category" />
					</p>
				</State>
			</Specimen>
		</Group>
	);
}

export function Diagrams() {
	return (
		<Group id="diagrams" title="Diagrams">
			<Specimen
				id="system-diagram"
				title="SystemDiagram"
				tier="visual"
				components={["SystemDiagram"]}
				sentence="The diagram of Tally's parts on How Tally works, drawn by Pele (decision 181): top to bottom, scales to the screen width, with a title and description for screen readers."
			>
				<SystemDiagram />
			</Specimen>
			<Specimen
				id="machine-diagram"
				title="MachineDiagram"
				tier="visual"
				components={["MachineDiagram"]}
				sentence="A state machine drawn by Pele from its own definition (decisions 175 and 181): one box for each state, top to bottom, finished states shaded, a dot and arrow into the first, a word on each arrow, and under the picture a sentence for every arrow. Add a state or an event to the machine and the picture changes with it."
			>
				<State label="A suggested new category">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.category}</p>
					<MachineDiagram
						id="machine-diagram-category"
						title="How a suggested new category is decided"
						machine={categorySuggestionMachine}
						labels={CATEGORY_SUGGESTION_LABELS}
					/>
				</State>
				<State label="A suggested store name">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.name}</p>
					<MachineDiagram
						id="machine-diagram-name"
						title="How a suggested store name is decided"
						machine={merchantSuggestionMachine}
						labels={MERCHANT_SUGGESTION_LABELS}
					/>
				</State>
				<State label="The sorting turn">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.sortingTurn}</p>
					<MachineDiagram
						id="machine-diagram-sorting-turn"
						title="How the sorting turn is held and given back"
						machine={sortingTurnMachine}
						labels={SORTING_TURN_LABELS}
					/>
				</State>
				<State label="The Plaid lease">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.plaidLease}</p>
					<MachineDiagram
						id="machine-diagram-plaid-lease"
						title="How a bank's sync lease is taken and given back"
						machine={plaidLeaseMachine}
						labels={PLAID_LEASE_LABELS}
					/>
				</State>
				<State label="The ready-email claim">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.readyClaim}</p>
					<MachineDiagram
						id="machine-diagram-ready-claim"
						title="How a ready email is claimed and sent"
						machine={readyClaimMachine}
						labels={READY_CLAIM_LABELS}
					/>
				</State>
				<State label="The feedback filing">
					<p class="max-w-prose text-muted">{MACHINE_PURPOSE.feedbackFiling}</p>
					<MachineDiagram
						id="machine-diagram-feedback-filing"
						title="How a feedback message is filed as a GitHub issue"
						machine={feedbackFiling}
						labels={FEEDBACK_FILING_LABELS}
					/>
				</State>
			</Specimen>
			<Specimen
				id="machine-table"
				title="MachineTable"
				tier="visual"
				components={["MachineTable"]}
				sentence="A state machine as a table, read from its own definition: every move grouped by what sets it off, with where it goes from, where it goes and what happens, for a machine too tangled to draw as a picture."
			>
				<State label="The Plaid connection">
					<p class="max-w-prose text-muted">
						{MACHINE_PURPOSE.plaidConnection}
					</p>
					<MachineTable
						id="machine-table-plaid-connection"
						title="How a bank connection moves between states"
						machine={plaidConnectionMachine}
						labels={PLAID_CONNECTION_LABELS}
						groups={PLAID_CONNECTION_MOVE_GROUPS}
					/>
				</State>
			</Specimen>
			<Specimen
				id="how-diagrams"
				title="How Tally works' section diagrams"
				tier="visual"
				components={[
					"BudgetDiagram",
					"TransactionsDiagram",
					"ExclusionsDiagram",
					"CategoriesDiagram",
				]}
				sentence="Drawn from the same numbers as each worked example. Transactions and Categories are drawn by Pele (decision 181); Budget and Exclusions are drawn by hand, because they are not boxes and arrows. Budget’s boxes keep their size and wrap where they don’t fit, with or without a Planned box or a savings goal (decision 115, extended by #600). A dashed outline means “not counted” or “not decided yet.” These use sample numbers."
			>
				<State label="BudgetDiagram, four boxes">
					<BudgetDiagram {...BUDGET_EXAMPLE} id="budget-diagram-plain" />
				</State>
				<State label="BudgetDiagram with a savings goal, five boxes">
					<BudgetDiagram
						id="budget-diagram-savings"
						totalBudgetCents={140000}
						totalSpentCents={46000}
						savingsGoalCents={50000}
						safeToSpendCents={29800}
					/>
				</State>
				<State label="BudgetDiagram with a planned expense, five boxes">
					<BudgetDiagram
						id="budget-diagram-planned"
						totalBudgetCents={140000}
						totalSpentCents={46000}
						plannedCents={18000}
						safeToSpendCents={61800}
					/>
				</State>
				<State label="BudgetDiagram with a savings goal and a planned expense, six boxes">
					<BudgetDiagram
						id="budget-diagram-savings-planned"
						totalBudgetCents={140000}
						totalSpentCents={46000}
						savingsGoalCents={10000}
						plannedCents={18000}
						safeToSpendCents={51800}
					/>
				</State>
				<State label="TransactionsDiagram">
					<TransactionsDiagram {...TRANSACTIONS_EXAMPLE} />
				</State>
				<State label="ExclusionsDiagram">
					<ExclusionsDiagram {...EXCLUSIONS_EXAMPLE} />
				</State>
				<State label="CategoriesDiagram">
					<CategoriesDiagram {...CATEGORIES_EXAMPLE} />
				</State>
			</Specimen>
		</Group>
	);
}

/** What the chart space says, in words: a line's text alternative, or the early note and its sentence. */
