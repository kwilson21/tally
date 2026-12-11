/** @jsxImportSource hono/jsx */
import { describe, expect, it } from "vitest";
import { EmptyState } from "../../src/views/ui/empty-state";

const render = (props: Parameters<typeof EmptyState>[0]) =>
	String(EmptyState(props));

describe("EmptyState", () => {
	it.each(["search", "done"] as const)(
		"renders the %s drawing as decorative, with its sentence and hint",
		(kind) => {
			const html = render({
				kind,
				sentence: "Nothing here.",
				hint: "Try later.",
			});

			expect(html).toContain('aria-hidden="true"');
			expect(html).toContain("Nothing here.");
			expect(html).toContain("Try later.");
			expect(html).toContain('<p class="mt-3 text-lg">');
			expect(html).toContain('class="mt-1 max-w-xs text-muted"');

			if (kind === "search") {
				expect(html).toContain("<circle");
				expect(html).not.toContain("M36 44 L42 50 L55 35");
			} else {
				expect(html).toContain("M36 44 L42 50 L55 35");
				expect(html).not.toContain("<circle");
			}
		},
	);

	it("shows the secondary button only when an action is supplied", () => {
		const withAction = render({
			kind: "search",
			sentence: "No matches.",
			action: { href: "/transactions", label: "Clear filters" },
		});

		expect(withAction).toMatch(
			/<a[^>]*href="\/transactions"[^>]*>Clear filters<\/a>/,
		);
		expect(withAction).toContain("border-ink");
		expect(render({ kind: "search", sentence: "No matches." })).not.toContain(
			"<a",
		);
	});

	it("renders a done state without a button", () => {
		const html = render({
			kind: "done",
			sentence: "Everything is finished.",
			hint: "New work appears here.",
		});

		expect(html).not.toContain("<button");
		expect(html).not.toContain("<a");
	});
});

describe("EmptyState, the add kind (decision 55)", () => {
	it("draws the notebook with an add sign in the accent, decorative", () => {
		const html = render({ kind: "add", sentence: "No banks linked yet." });
		expect(html).toContain('aria-hidden="true"');
		expect(html).toContain('<g class="stroke-accent fill-paper">');
		expect(html).toContain('<circle cx="45" cy="44" r="10"');
		expect(html).toContain('x1="45" y1="39" x2="45" y2="49"');
		expect(html).not.toContain("M36 44 L42 50 L55 35");
	});

	it("puts the screen's own action, such as a script-driven button, where the button goes", () => {
		const html = String(
			EmptyState({
				kind: "add",
				sentence: "No banks linked yet.",
				hint: "Link your bank to see balances and net worth here.",
				children: (
					<button type="button" data-link-bank>
						Link a bank
					</button>
				),
			}),
		);

		expect(html).toMatch(
			/<div class="mt-6"><button type="button" data-link-bank[^>]*>Link a bank<\/button><\/div>/,
		);
		expect(html.indexOf("No banks linked yet.")).toBeLessThan(
			html.indexOf("Link a bank"),
		);
	});
});
