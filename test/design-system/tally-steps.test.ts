import { describe, expect, it } from "vitest";
import { Notebook } from "../../src/views/setup/notebook";

// The notebook's five strokes are the only lines at these x positions; the frame and the pencil are elsewhere.
const drawnStrokes = (html: string) =>
	(html.match(/<line x1="(?:46|53|60|67|41)"/g) ?? []).length;

describe("Notebook", () => {
	it("draws only the strokes so far, and is decorative", async () => {
		expect(drawnStrokes(String(await Notebook({ strokes: 0 })))).toBe(0);
		expect(
			drawnStrokes(String(await Notebook({ strokes: 2, ink: true }))),
		).toBe(2);
		expect(
			drawnStrokes(String(await Notebook({ strokes: 5, ink: true }))),
		).toBe(5);
		expect(String(await Notebook({ strokes: 5 }))).toContain(
			'aria-hidden="true"',
		);
	});

	it("draws drawn strokes in pencil unless asked for ink", async () => {
		const pencil = String(await Notebook({ strokes: 1 }));
		expect(pencil).toContain('class="stroke-muted"');
		const inked = String(await Notebook({ strokes: 1, ink: true }));
		expect(inked).toContain("stroke-ink");
		expect(inked).not.toContain("stroke-muted");
	});
});
