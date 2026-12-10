/** @jsxImportSource hono/jsx */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import type { NeverSuggestRule } from "../../src/db/never-suggest";
import type { SuggestionItem } from "../../src/db/suggestions-queue";
import { NeverSuggestList } from "../../src/views/settings/merchant-rules";
import {
	AskFirst,
	MaybeQuestion,
	SuggestionCard,
} from "../../src/views/suggestions/suggestion-review";

// #460: while an answer on the review screen runs, every answer button on the screen is disabled, and a
// second answer sent meanwhile is dropped by the screen's one request queue, so a double click or a
// second key press can't queue a second answer. Each Never suggest Remove on Settings disables only its
// own line's button while its request runs.

const ANSWER_GUARD = 'hx-disabled-elt="#suggestions-page button[type=submit]"';
const ANSWER_SYNC = 'hx-sync="#suggestions-page:drop"';
const REMOVE_GUARD = 'hx-disabled-elt="find button[type=submit]"';
const PATH = "/settings/suggestions";
const TODAY = "2026-10-11";

/** The forms that post, each as its whole markup. */
const postingForms = (html: string) =>
	[
		...html.matchAll(/<form\b[^>]*\bhx-post="[^"]+"[^>]*>[\s\S]*?<\/form>/g),
	].map((match) => match[0]);

const income: SuggestionItem = {
	kind: "income",
	id: "income-1",
	transactionId: 1,
	date: "2026-10-02",
	amountCents: -250000,
	bankText: "VENMO PAYMENT",
	merchantKey: "VENMO",
	merchant: "Venmo",
	label: "Venmo",
	sure: 52,
	categoryId: null,
	category: null,
};

const transfer: SuggestionItem = {
	kind: "transfer",
	id: "transfer-2",
	transactionId: 2,
	date: "2026-10-02",
	amountCents: 20000,
	bankText: "CHASE CARD PAYMENT",
	merchantKey: "CHASE CARD PAYMENT",
	merchant: "Chase card payment",
	label: "Chase card payment",
	sure: 50,
	categoryId: null,
	category: null,
};

const category: SuggestionItem = {
	kind: "category",
	id: "category-3",
	transactionId: 3,
	date: "2026-10-02",
	amountCents: 2300,
	bankText: "SQ *LUPITAS TAQ 2210",
	merchantKey: "SQ *LUPITAS TAQ 2210",
	merchant: "Lupita's Taqueria",
	label: "Lupita's Taqueria",
	sure: 64,
	categoryId: 2,
	category: "Eating Out",
};

const newCategory: SuggestionItem = {
	kind: "new_category",
	id: "new-4",
	suggestionId: 4,
	name: "Pet Care",
	existing: null,
	archived: false,
	date: "2026-10-02",
	rows: [
		{
			transactionId: 5,
			date: "2026-10-02",
			amountCents: 4500,
			merchantKey: "CHEWY.COM 1",
			merchant: "Chewy",
			label: "Chewy",
		},
	],
	stores: [{ merchantKey: "CHEWY.COM 1", merchant: "Chewy" }],
};

const name: SuggestionItem = {
	kind: "name",
	id: "name-8",
	rowId: 8,
	merchantKey: "BLUE BOTTLE COF",
	date: "2026-10-02",
	totalCents: 1950,
	review: {
		key: "BLUE BOTTLE COF",
		id: 8,
		bankText: "SQ *BLUE BOTTLE COF 0412",
		tidied: "Blue bottle cof 0412",
		names: ["Blue Bottle Coffee"],
		source: "tally",
		count: 3,
		owned: 0,
	},
};

const card = (item: SuggestionItem) =>
	String(
		SuggestionCard({
			action: PATH,
			item,
			today: TODAY,
			skipHref: `${PATH}?skip=${item.id}`,
			categories: [{ id: 2, name: "Eating Out" }],
		}),
	);

const neverLine: NeverSuggestRule = {
	id: 7,
	merchantKey: "VENMO",
	merchant: "Venmo",
	kind: "income",
	decidedOn: "2026-10-03",
};

describe("the answer forms disable their submit buttons while a request runs (#460)", () => {
	const answers = [ANSWER_GUARD, ANSWER_SYNC];
	it.each<[string, string, number, string[]]>([
		["an income question", card(income), 1, answers],
		["a transfer question", card(transfer), 1, answers],
		["a category guess", card(category), 2, answers],
		["a new category", card(newCategory), 1, answers],
		["a name", card(name), 2, answers],
		[
			"the question after a No",
			String(
				AskFirst({
					action: PATH,
					kind: "income",
					id: "income-1",
					stores: [{ merchantKey: "VENMO", label: "Venmo" }],
					check: "Not counted as income",
				}),
			),
			1,
			answers,
		],
		[
			"a Never suggest Remove on Settings",
			String(
				NeverSuggestList({
					rules: [neverLine],
					today: TODAY,
					target: "merchant-rules",
				}),
			),
			1,
			[REMOVE_GUARD],
		],
	])(
		"%s: every form that posts carries its guards",
		(_label, html, count, guards) => {
			const forms = postingForms(html);
			expect(forms).toHaveLength(count);

			for (const form of forms)
				for (const guard of guards) expect(form).toContain(guard);
		},
	);

	it("leaves Skip a plain link, with no guard", () => {
		const skip = card(category).match(/<a\b[^>]*>\s*Skip\s*<\/a>/)?.[0];
		expect(skip).toBeDefined();
		expect(skip).not.toContain("hx-disabled-elt");
		expect(skip).not.toContain("hx-post");
	});
});

// Direction A (owner's pick): the Maybe question is a quiet dashed tag in the body face, and the serif h3 under it is
// the one headline. The tag is a label, not a control, so it is 36px (min-h-9), not the 44px touch target.
describe("MaybeQuestion is a quiet tag under one serif headline", () => {
	const tag = (html: string) => html.match(/<p class="[^"]*"/)?.[0] ?? "";

	it("draws a dashed pill in the body face, at body size, not a serif headline", () => {
		const html = renderToString(
			<MaybeQuestion>Maybe a transfer</MaybeQuestion>,
		);

		const open = tag(html);

		for (const cls of [
			"rounded-full",
			"border-dashed",
			"border-ink",
			"font-medium",
			"text-base",
			"min-h-9",
			"self-start",
			"mt-1",
			"mb-1",
		]) {
			expect(open).toMatch(new RegExp(`\\b${cls}\\b`));
		}

		expect(open).not.toContain("font-serif");
		expect(open).not.toContain("text-3xl");
		expect(open).not.toContain("min-h-11");
		expect(html).toMatch(/<svg [^>]*\bsize-5\b/);
	});

	it("wraps only between words and ends a single too-long word in an ellipsis", () => {
		const html = renderToString(
			<MaybeQuestion>Maybe Householdandgardensuppliesandmore</MaybeQuestion>,
		);

		expect(html).toContain(
			'<span class="min-w-0 overflow-hidden text-ellipsis whitespace-normal break-normal leading-none">',
		);
		expect(html).not.toContain("wrap-anywhere");
	});
});

// #988: the store lookup's line sits under a category guess that used it, with its own "Don't use this" form.
describe("a category card draws the store lookup's line (#988)", () => {
	// SAFETY: the card reads lookupLine on a category item only; the cast adds the key to that item and no other.
	const withLine = {
		...category,
		lookupLine: "Coffee shop in Arlington, VA",
	} as SuggestionItem;

	it("draws LookupLine between the guess and Yes", () => {
		const html = card(withLine);

		const guess = html.indexOf("% sure");
		const line = html.indexOf("From the web:");
		const yes = html.indexOf('value="yes"');

		expect(guess).toBeGreaterThan(-1);
		expect(line).toBeGreaterThan(guess);
		expect(yes).toBeGreaterThan(line);
	});

	it("its form posts dont_use for the item, with the card's guard and sync", () => {
		const form = postingForms(card(withLine)).find((f) =>
			f.includes('name="answer" value="dont_use"'),
		);

		expect(form).toBeDefined();
		expect(form).toContain('name="id" value="category-3"');
		expect(form).toContain(ANSWER_GUARD);
		expect(form).toContain(ANSWER_SYNC);
	});

	it("its Why? points to the lookup's words", () => {
		expect(card(withLine)).toContain('href="/how-it-works#store-lookup"');
	});

	it("no line, no row: without lookupLine the Why? is the categorization section", () => {
		const html = card(category);

		expect(html).not.toContain("From the web");
		expect(html).toContain('href="/how-it-works#categorization"');
	});

	it("income, transfer, new_category and name cards never draw it", () => {
		for (const item of [income, transfer, newCategory, name]) {
			// SAFETY: the card must ignore a stray lookupLine on any other kind; the cast only adds that key for the test.
			const html = card({
				...item,
				lookupLine: "Coffee shop",
			} as SuggestionItem);

			expect(html).not.toContain("From the web");
		}
	});
});
