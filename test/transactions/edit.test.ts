import { describe, expect, it } from "vitest";
import {
	excludedAfterSave,
	excludeKept,
	followsPurchaseAfterSave,
	parseEdit,
	safeBack,
} from "../../src/transactions/edit";

const form = (fields: Record<string, string>) => {
	const f = new FormData();

	for (const [k, v] of Object.entries(fields)) f.set(k, v);

	return f;
};

const CATEGORIES = [1, 2, 3, 4, 5];

describe("parseEdit and the Name row's choice (decision 101)", () => {
	const read = (fields: Record<string, string>) => {
		const result = parseEdit(form(fields), CATEGORIES);

		if (!result.ok) throw new Error("expected ok");

		return result.value;
	};

	const refuse = (fields: Record<string, string>) => {
		const result = parseEdit(form(fields), CATEGORIES);

		if (result.ok) throw new Error("expected errors");

		return result.errors;
	};

	it("reads a typed name only while Type your own is ticked", () => {
		expect(read({ merchant: "New" })).toMatchObject({
			displayName: null,
			nameChanged: false,
		});
		expect(read({ name_pick: "own", merchant: "New" })).toMatchObject({
			displayName: "New",
			nameChanged: true,
		});
		expect(
			read({ merchant_was: "New", name_pick: "own", merchant: "New" }),
		).toMatchObject({ displayName: "New", nameChanged: true });
	});

	it("reads a suggestion as the name, and the store's own name as a choice of none", () => {
		expect(read({ name_pick: "s:Blue Bottle" })).toMatchObject({
			displayName: "Blue Bottle",
			nameChanged: true,
			keepBankName: false,
		});
		expect(read({ name_pick: "store" })).toMatchObject({
			displayName: null,
			nameChanged: true,
			keepBankName: true,
		});
	});

	it("leaves the name alone when nothing is ticked", () => {
		expect(read({ merchant_was: "Old" })).toMatchObject({
			displayName: null,
			nameChanged: false,
			keepBankName: false,
		});
	});

	it("asks for a name when Type your own is ticked and the field is empty", () => {
		expect(refuse({ name_pick: "own", merchant: "" })).toEqual({
			merchant: "Type a name here, or pick one above.",
		});
	});

	it("applies to one transaction unless the scope says all", () => {
		expect(read({ name_pick: "own", merchant: "New" })).toMatchObject({
			nameScope: "one",
		});
		expect(
			read({ name_pick: "own", merchant: "New", name_scope: "all" }),
		).toMatchObject({ nameScope: "all" });
	});

	it("Looks right with a name ticked takes the posted scope, as Save does", () => {
		expect(
			read({
				name_pick: "s:Blue Bottle",
				name_scope: "one",
				details_action: "keep",
			}),
		).toMatchObject({ nameScope: "one", nameChanged: true });
		expect(
			read({
				name_pick: "s:Blue Bottle",
				name_scope: "all",
				details_action: "keep",
			}),
		).toMatchObject({ nameScope: "all", nameChanged: true });
	});
});

describe("parseEdit", () => {
	it("reads a category, name, and empty note", () => {
		expect(
			parseEdit(
				form({
					category: "2",
					name_pick: "own",
					merchant: "Local Bakery",
					note: "",
				}),
				CATEGORIES,
			),
		).toEqual({
			ok: true,
			value: {
				categoryId: 2,
				alwaysForMerchant: false,
				alwaysWas: false,
				merchantRuleWas: null,
				displayName: "Local Bakery",
				nameChanged: true,
				nameScope: "one",
				keepBankName: false,
				note: null,
				excluded: false,
				income: false,
				creditReviewed: false,
				creditReviewedProvided: false,
				kind: undefined,
				forPersonId: undefined,
				keepDetails: false,
			},
		});
	});

	it("records whether the credit-review control was actually shown", () => {
		expect(
			parseEdit(form({ creditReviewedVisible: "1" }), CATEGORIES),
		).toMatchObject({
			ok: true,
			value: { creditReviewed: false, creditReviewedProvided: true },
		});
		expect(parseEdit(form({ creditReviewed: "1" }), CATEGORIES)).toMatchObject({
			ok: true,
			value: { creditReviewed: true, creditReviewedProvided: true },
		});
	});

	it("reads the exclude checkbox", () => {
		expect(parseEdit(form({ excluded: "1" }), CATEGORIES)).toMatchObject({
			ok: true,
			value: { excluded: true },
		});
	});

	it("leaves the category alone when none is picked", () => {
		const result = parseEdit(
			form({ merchant: "", note: "birthday" }),
			CATEGORIES,
		);

		expect(result).toMatchObject({
			ok: true,
			value: { categoryId: null, displayName: null, note: "birthday" },
		});
	});

	it("rejects a category that isn't in the list", () => {
		expect(parseEdit(form({ category: "99" }), CATEGORIES)).toMatchObject({
			ok: false,
			errors: { category: "Pick a category from the list." },
		});
	});

	it("needs a category for a merchant rule", () => {
		expect(parseEdit(form({ always: "1" }), CATEGORIES)).toMatchObject({
			ok: false,
			errors: { category: "Pick a category to use for this merchant." },
		});
		expect(
			parseEdit(form({ always: "1", category: "3" }), CATEGORIES),
		).toMatchObject({
			ok: true,
			value: { alwaysForMerchant: true, categoryId: 3 },
		});
	});

	it("limits the merchant name and note lengths", () => {
		expect(
			parseEdit(
				form({ name_pick: "own", merchant: "x".repeat(81) }),
				CATEGORIES,
			),
		).toMatchObject({
			ok: false,
			errors: { merchant: "Keep the name under 80 characters." },
		});
		expect(
			parseEdit(form({ note: "x".repeat(501) }), CATEGORIES),
		).toMatchObject({
			ok: false,
			errors: { note: "Keep the note under 500 characters." },
		});
	});

	it("trims whitespace and treats a blank name as no custom name", () => {
		expect(
			parseEdit(form({ merchant: "   ", note: "  hi  " }), CATEGORIES),
		).toMatchObject({ ok: true, value: { displayName: null, note: "hi" } });
	});
});

describe("safeBack", () => {
	it("keeps a Transactions list URL", () => {
		expect(safeBack("/transactions?q=x&page=2")).toBe(
			"/transactions?q=x&page=2",
		);
		expect(safeBack("/transactions")).toBe("/transactions");
	});

	it("never redirects anywhere else", () => {
		for (const url of [
			"https://evil.example",
			"//evil.example",
			"/settings",
			"/transactions/../settings",
			"/transactionsX",
			"",
			null,
		]) {
			expect(safeBack(url)).toBe("/transactions");
		}
	});
});

describe("followsPurchaseAfterSave: whether a linked credit counts with its purchase once saved", () => {
	const PURCHASE_ID = 9001;

	// A linked, reviewed credit that is not income, as the panel first drew it.
	const stored: Parameters<typeof followsPurchaseAfterSave>[0] = {
		amountCents: -2000,
		refundOfId: PURCHASE_ID,
		income: false,
		incomeSource: "user",
		creditReviewed: true,
		creditReviewedByUser: true,
	};

	// The panel's answers when nothing was changed.
	const unchanged = {
		refundOfId: PURCHASE_ID,
		income: false,
		incomeWas: false,
		creditReviewed: true,
		creditReviewedWas: true,
		creditReviewedProvided: true,
	};

	it("follows a linked credit that is reviewed and not income", () => {
		expect(followsPurchaseAfterSave(stored, unchanged)).toBe(true);
	});

	it("doesn't follow a linked credit that stays income", () => {
		expect(
			followsPurchaseAfterSave(
				{ ...stored, income: true, incomeSource: "user" },
				{ ...unchanged, income: true, incomeWas: true },
			),
		).toBe(false);
	});

	it("doesn't follow a Jev-income credit unticked as income and not reviewed, so its category is kept", () => {
		expect(
			followsPurchaseAfterSave(
				{
					...stored,
					income: true,
					incomeSource: "jev",
					creditReviewedByUser: false,
				},
				{
					...unchanged,
					income: false,
					incomeWas: true,
					creditReviewed: false,
					creditReviewedWas: false,
				},
			),
		).toBe(false);
	});

	it("still follows a Jev-income credit unticked as income and ticked as reviewed", () => {
		expect(
			followsPurchaseAfterSave(
				{
					...stored,
					income: true,
					incomeSource: "jev",
					creditReviewedByUser: false,
				},
				{
					...unchanged,
					income: false,
					incomeWas: true,
					creditReviewed: true,
					creditReviewedWas: false,
				},
			),
		).toBe(true);
	});

	it("follows a credit that a new link makes a reviewed refund, even when the review is unticked", () => {
		// saveEdit reviews a credit as a link is saved, whatever the review chip held.
		expect(
			followsPurchaseAfterSave(
				{ ...stored, refundOfId: null },
				{ ...unchanged, creditReviewed: false, creditReviewedWas: true },
			),
		).toBe(true);
	});

	it("follows a stale panel that unticks income and ticks the review, since the save turns income off", () => {
		// Another tab marked the credit as income after this panel was drawn, so the panel's income was off.
		expect(
			followsPurchaseAfterSave(
				{
					...stored,
					income: true,
					incomeSource: "user",
					creditReviewed: false,
					creditReviewedByUser: false,
				},
				{
					...unchanged,
					income: false,
					incomeWas: false,
					creditReviewed: true,
					creditReviewedWas: false,
				},
			),
		).toBe(true);
	});

	it("still follows a credit Jev reviewed when a stale panel unticks the review, since a save clears only a person's review", () => {
		expect(
			followsPurchaseAfterSave(
				{ ...stored, creditReviewedByUser: false, incomeSource: null },
				{ ...unchanged, creditReviewed: false, creditReviewedWas: true },
			),
		).toBe(true);
	});
});

describe("excludedAfterSave: whether a row is excluded once saved, with a review lifting Plaid's exclusion (decision 70)", () => {
	// A credit Plaid excluded, as the panel first drew it: the Exclude chip on, and no review.
	const stored: Parameters<typeof excludedAfterSave>[0] = {
		amountCents: -650,
		excluded: true,
		excludedSource: "plaid",
		refundOfId: null,
		income: false,
		creditReviewedByUser: false,
	};

	// The panel's answers when nothing was changed.
	const unchanged: Parameters<typeof excludedAfterSave>[1] = {
		excluded: true,
		refundOfId: null,
		income: false,
		creditReviewed: false,
		creditReviewedWas: false,
		creditReviewedProvided: true,
	};

	it("keeps a Plaid exclusion the panel left as it was", () => {
		expect(excludedAfterSave(stored, unchanged)).toBe(true);
	});

	it("lifts a Plaid exclusion when the credit is reviewed as not income", () => {
		expect(
			excludedAfterSave(stored, { ...unchanged, creditReviewed: true }),
		).toBe(false);
	});

	it("lifts a Plaid exclusion when the credit is marked income", () => {
		expect(excludedAfterSave(stored, { ...unchanged, income: true })).toBe(
			false,
		);
	});

	it("counts a row whose Exclude chip is unticked, whatever the review, since the person chose that", () => {
		expect(
			excludedAfterSave(stored, {
				...unchanged,
				excluded: false,
				creditReviewed: true,
			}),
		).toBe(false);
	});

	it("keeps an exclusion the person set, since only Plaid's exclusion is lifted", () => {
		expect(
			excludedAfterSave(
				{ ...stored, excludedSource: "user" },
				{ ...unchanged, creditReviewed: true },
			),
		).toBe(true);
	});

	it("keeps an exclusion Jev set", () => {
		expect(
			excludedAfterSave(
				{ ...stored, excludedSource: "jev" },
				{ ...unchanged, creditReviewed: true },
			),
		).toBe(true);
	});

	it("keeps the exclusion of an income credit reviewed as income, since that is not a non-income review", () => {
		expect(
			excludedAfterSave(
				{ ...stored, income: true },
				{
					...unchanged,
					creditReviewed: true,
					income: true,
				},
			),
		).toBe(true);
	});

	it("keeps a Plaid exclusion on a debit, which a review cannot make", () => {
		expect(
			excludedAfterSave(
				{ ...stored, amountCents: 650 },
				{ ...unchanged, creditReviewed: true },
			),
		).toBe(true);
	});

	it("includes a row a new link refunds, whatever the chip held", () => {
		expect(excludedAfterSave(stored, { ...unchanged, refundOfId: 9001 })).toBe(
			false,
		);
	});
});

describe("excludeKept: whether a save leaves Exclude as stored (excluded_was, #1086)", () => {
	it("keeps Exclude when the posted value is the one the panel drew", () => {
		expect(excludeKept({ excluded: false, excludedWas: false }, false)).toBe(
			true,
		);
		expect(excludeKept({ excluded: true, excludedWas: true }, false)).toBe(
			true,
		);
	});

	it("does not keep Exclude when the person toggled it", () => {
		expect(excludeKept({ excluded: true, excludedWas: false }, false)).toBe(
			false,
		);
		expect(excludeKept({ excluded: false, excludedWas: true }, false)).toBe(
			false,
		);
	});

	it("does not keep Exclude when the panel did not say what it drew, or a refund is linked", () => {
		expect(excludeKept({ excluded: false }, false)).toBe(false);
		expect(excludeKept({ excluded: false, excludedWas: false }, true)).toBe(
			false,
		);
	});
});

describe("excludedAfterSave reads the stored Exclude a stale panel left alone (excluded_was, #1086)", () => {
	it("keeps a Plaid exclusion the sync made after the panel drew the credit included", () => {
		expect(
			excludedAfterSave(
				{
					amountCents: -650,
					excluded: true,
					excludedSource: "plaid",
					refundOfId: null,
					income: false,
					creditReviewedByUser: false,
				},
				{
					excluded: false,
					excludedWas: false,
					refundOfId: null,
					income: false,
					creditReviewed: false,
					creditReviewedWas: false,
					creditReviewedProvided: true,
				},
			),
		).toBe(true);
	});

	it("keeps a row included when a sync included it after the panel drew it excluded", () => {
		expect(
			excludedAfterSave(
				{
					amountCents: -650,
					excluded: false,
					excludedSource: null,
					refundOfId: null,
					income: false,
					creditReviewedByUser: false,
				},
				{
					excluded: true,
					excludedWas: true,
					refundOfId: null,
					income: false,
					creditReviewed: false,
					creditReviewedWas: false,
					creditReviewedProvided: true,
				},
			),
		).toBe(false);
	});
});
