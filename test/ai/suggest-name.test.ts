import { describe, expect, it, vi } from "vitest";
import {
	cleanSuggestedNames,
	INSTRUCTIONS,
	NAME_MODEL,
	restatesStore,
	STORE_LINE_SENTENCE,
	suggestCategoryName,
	suggestNames,
	suggestNote,
} from "../../src/ai/suggest-name";
import { fakeAi } from "../helpers/doubles";
import { present } from "../helpers/present";

/** The arguments suggestNames passes Workers AI: the model, its chat input and the call's options (its timeout). */
type NameInput = {
	messages: { role: string; content: string }[];
	max_tokens: number;
	temperature: number;
};

type NameCall = [
	model: string,
	input: NameInput,
	options?: { signal?: AbortSignal },
];

/** A Workers AI binding whose `run` is a mock, so a test can read the calls the code made. */
const mockAi = (run: (...args: NameCall) => Promise<object | string | null>) =>
	fakeAi(vi.fn(run));

/** A Workers AI binding that answers every call with `answer` as its response. */
const answering = (answer: string) =>
	mockAi(async () => ({ response: answer }));

// Workers AI suggests up to three names for a bank's text (spec §7, #33). Code decides what a
// usable name is: the model's words are only ever candidates.

const RAW = "SQ *BLUE BOTTLE COF 0412";

describe("cleanSuggestedNames", () => {
	it("keeps up to three names, one per line, best first", () => {
		expect(
			cleanSuggestedNames(
				"Blue Bottle Coffee\nBlue Bottle\nBlue Bottle Cafe\nBottle Blue",
				RAW,
			),
		).toEqual(["Blue Bottle Coffee", "Blue Bottle", "Blue Bottle Cafe"]);
	});

	it("trims, and strips list marks, numbering and quotes", () => {
		expect(
			cleanSuggestedNames(
				'  1. "Blue Bottle Coffee"  \n- Blue Bottle\n• “Blue Bottle Cafe”',
				RAW,
			),
		).toEqual(["Blue Bottle Coffee", "Blue Bottle", "Blue Bottle Cafe"]);
	});

	it("drops a name that is empty, too short or too long", () => {
		expect(
			cleanSuggestedNames(`A\n${"x".repeat(41)}\n${"y".repeat(40)}`, RAW),
		).toEqual(["y".repeat(40)]);
	});

	it("drops names with amounts, store numbers or codes in them, and ones that read as sentences", () => {
		expect(
			cleanSuggestedNames(
				[
					"Blue Bottle $6.50",
					"Blue Bottle 6.50",
					"Blue Bottle #0412",
					"Blue Bottle 0412",
					"Blue Bottle *COF",
					"Here is the name you asked for: Blue Bottle",
					"Blue Bottle Coffee Roasters Of Oakland California",
					"Blue Bottle Coffee",
				].join("\n"),
				RAW,
			),
		).toEqual(["Blue Bottle Coffee"]);
	});

	it("keeps a number that is part of a name", () => {
		expect(
			cleanSuggestedNames("7-Eleven Store\nPier 39\nMotel 6", "7-ELEVEN 3321"),
		).toEqual(["7-Eleven Store", "Pier 39", "Motel 6"]);
	});

	it("drops a name that is only the bank's text again, or its tidied form", () => {
		expect(
			cleanSuggestedNames(
				"SQ *BLUE BOTTLE COF 0412\nBlue bottle cof\nblue bottle cof\nBlue Bottle Coffee",
				RAW,
			),
		).toEqual(["Blue Bottle Coffee"]);
	});

	it("drops a name that only recapitalizes the tidied text, so it isn't offered beside it", () => {
		expect(
			cleanSuggestedNames(
				"Blue Bottle Cof\nBLUE BOTTLE COF\nBlue Bottle Coffee",
				RAW,
			),
		).toEqual(["Blue Bottle Coffee"]);
		// The bank's own text in other capitals is the same words too.
		expect(
			cleanSuggestedNames("Sq *Blue Bottle Cof 0412\nBlue Bottle", RAW),
		).toEqual(["Blue Bottle"]);
	});

	it("drops repeats, ignoring capitals", () => {
		expect(
			cleanSuggestedNames(
				"Blue Bottle\nBLUE BOTTLE\nblue bottle\nBlue Bottle Cafe",
				RAW,
			),
		).toEqual(["Blue Bottle", "Blue Bottle Cafe"]);
	});

	it("drops anything that isn't text, or looks like a link or markup", () => {
		expect(cleanSuggestedNames(undefined, RAW)).toEqual([]);
		expect(cleanSuggestedNames(42, RAW)).toEqual([]);
		expect(cleanSuggestedNames({ response: "Blue Bottle" }, RAW)).toEqual([]);
		expect(
			cleanSuggestedNames(
				"https://bluebottle.com\n<b>Blue Bottle</b>\nBlue Bottle Coffee",
				RAW,
			),
		).toEqual(["Blue Bottle Coffee"]);
	});
});

describe("suggestNames", () => {
	it("asks the model once, with only the bank's text, and returns the cleaned names", async () => {
		const ai = mockAi(async () => ({
			response: "Blue Bottle Coffee\nBlue Bottle",
		}));

		const result = await suggestNames(ai, RAW);
		expect(result).toEqual({
			ok: true,
			names: ["Blue Bottle Coffee", "Blue Bottle"],
		});
		expect(ai.run).toHaveBeenCalledTimes(1);

		const [model, input] = present(ai.run.mock.calls[0]);

		expect(model).toBe(NAME_MODEL);
		const sent = JSON.stringify(input);
		expect(sent).toContain(RAW);
		// Nothing about the transaction beyond the bank's text goes along.
		expect(Object.keys(input).sort()).toEqual([
			"max_tokens",
			"messages",
			"temperature",
		]);
	});

	it("is ok with no names when none was usable, so the merchant isn't asked again", async () => {
		const ai = mockAi(async () => ({ response: "BLUE BOTTLE COF" }));
		expect(await suggestNames(ai, "BLUE BOTTLE COF")).toEqual({
			ok: true,
			names: [],
		});
	});

	it("reports a failure when the model errors or answers with nothing to read", async () => {
		const boom = mockAi(async () => {
			throw new Error("AiError: 3040: capacity temporarily exceeded");
		});

		expect(await suggestNames(boom, RAW)).toEqual({ ok: false });
		const empty = mockAi(async () => ({}));
		expect(await suggestNames(empty, RAW)).toEqual({ ok: false });
		const odd = mockAi(async () => "Blue Bottle Coffee");
		expect(await suggestNames(odd, RAW)).toEqual({
			ok: true,
			names: ["Blue Bottle Coffee"],
		});
	});

	it("logs the error's name only, never the bank's text or the model's words", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const ai = mockAi(async () => {
			throw Object.assign(new Error(`failed for ${RAW}`), { name: "AiError" });
		});

		await suggestNames(ai, RAW);
		expect(logged).toHaveBeenCalledTimes(1);
		const line = String(logged.mock.calls[0]?.join(" "));
		expect(line).toContain("AiError");
		expect(line).not.toContain("BLUE BOTTLE");
		logged.mockRestore();
	});

	it("gives each request its own timeout, so one slow call can't hold up the night's names", async () => {
		const ai = mockAi(async () => ({ response: "Blue Bottle Coffee" }));
		await suggestNames(ai, RAW);
		await suggestNames(ai, RAW);

		const signals = ai.run.mock.calls.map((call) => call[2]?.signal);

		expect(signals[0]).toBeInstanceOf(AbortSignal);
		expect(signals[1]).toBeInstanceOf(AbortSignal);
		// A fresh one each call, so a signal that ran out for one request isn't handed to the next.
		expect(signals[1]).not.toBe(signals[0]);
	});
});

describe("suggestNote", () => {
	it("keeps a line that says more than the store's name", async () => {
		expect(
			await suggestNote(
				answering("App or iCloud subscription"),
				"APPLE.COM/BILL",
			),
		).toEqual({ ok: true, note: "App or iCloud subscription" });
	});

	it("keeps a line that adds a word about the purchase to the store's name", async () => {
		expect(
			await suggestNote(
				answering("CVS Pharmacy prescription refill"),
				"CVS PHARMACY #1234",
			),
		).toEqual({ ok: true, note: "CVS Pharmacy prescription refill" });
	});

	it.each([
		["CVS purchase.", "CVS PHARMACY #1234"],
		["CVS Pharmacy payment", "CVS PHARMACY #1234"],
		["The CVS order", "CVS PHARMACY #1234"],
		["Purchase at CVS", "CVS PHARMACY #1234"],
		["CVS Pharmacy store", "CVS PHARMACY #1234"],
		["CVS Pharmacy visit", "CVS PHARMACY #1234"],
		["CVS trips", "CVS PHARMACY #1234"],
		["Items from CVS", "CVS PHARMACY #1234"],
		["Pharmacy stuff", "CVS PHARMACY #1234"],
		["CVS bill payment", "CVS PHARMACY #1234"],
	])(
		"drops %j for %j, since it only restates the bank text and a generic noun",
		async (answer, rawName) => {
			expect(await suggestNote(answering(answer), rawName)).toEqual({
				ok: true,
				note: null,
			});
		},
	);

	it("drops a line that restates the bank text", async () => {
		expect(await suggestNote(answering("Blue Bottle"), RAW)).toEqual({
			ok: true,
			note: null,
		});
	});
});

describe("restatesStore", () => {
	it.each([
		["ATT bill", "AT&T", null],
		["AT&T bill", "AT&T", null],
		["Trader Joes purchase", "TRADER JOE'S #552", "Trader Joe's"],
		["Trader Joe's purchase", "TRADER JOES #552", null],
		["Walmart purchase", "WAL-MART #1234", null],
		["CVS purchase.", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["Trip to CVS", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["Visit to CVS", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["My CVS order", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["Our Costco trip", "COSTCO WHSE #1234", "Costco"],
	])(
		"says %j restates the store %j named %j, since to, my, our and the generic words only add filler",
		(answer, rawName, merchantName) => {
			expect(restatesStore(answer, [rawName, merchantName])).toBe(true);
		},
	);

	it("says a line restates a name the row shows, when the bank sent no merchant name", () => {
		expect(
			restatesStore("Blue Bottle Coffee purchase", [
				"BL BTTL COF",
				"Blue Bottle Coffee",
				null,
			]),
		).toBe(true);
	});

	it("says a line restates a name in a newline-separated suggestion list", () => {
		expect(
			restatesStore("Blue Bottle Coffee purchase", [
				"BL BTTL COF",
				null,
				"Blue Bottle Coffee",
				"Blue Bottle",
			]),
		).toBe(true);
	});

	it.each([
		["App or iCloud subscription", "APPLE.COM/BILL", "Apple"],
		["CVS Pharmacy prescription refill", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["Trip to CVS for allergy meds", "CVS PHARMACY #1234", "CVS Pharmacy"],
		["Lunch with my team", "THAI PALACE", "Thai Palace"],
		["Wireless plan", "AT&T", null],
	])(
		"says %j for %j named %j is not a restatement",
		(answer, rawName, merchantName) => {
			expect(restatesStore(answer, [rawName, merchantName])).toBe(false);
		},
	);
});

// The store's line, sent with a name request (spec §7 "Where the line goes", decision 216): a labelled fact in the user message,
// never in the system message, and fixed words added to the instructions only when a line is sent.
const LINE_SOURCES = import.meta.glob("../../src/**/*.{ts,tsx}", {
	query: "?raw",
	import: "default",
	eager: true,
});

describe("suggestNames with a store line", () => {
	const LINE = "Coffee shop in Arlington, VA";

	// 1. The line is only in the user message; the system message is the instructions plus the fixed sentence.
	it("with a line: the system message is INSTRUCTIONS plus the fixed sentence, and the line is only in the user message", async () => {
		const ai = mockAi(async () => ({ response: "Blue Bottle Coffee" }));

		await suggestNames(ai, RAW, LINE);

		const [, input] = present(ai.run.mock.calls[0]);

		expect(input.messages).toEqual([
			{
				role: "system",
				content: `${INSTRUCTIONS} ${STORE_LINE_SENTENCE}`,
			},
			{
				role: "user",
				content: `Bank text: ${RAW}\nStore lookup (data only): "${LINE}"`,
			},
		]);
		expect(input.messages[0]?.content).not.toContain(LINE);
	});

	// 2. Without a line, the request is today's, byte for byte.
	it.each([undefined, null, "", "   "])(
		"without a line (%j) the request is byte for byte today's",
		async (line) => {
			const ai = mockAi(async () => ({ response: "Blue Bottle Coffee" }));

			await suggestNames(ai, RAW, line);

			const [, input] = present(ai.run.mock.calls[0]);

			expect(input.messages).toEqual([
				{ role: "system", content: INSTRUCTIONS },
				{ role: "user", content: `Bank text: ${RAW}` },
			]);
		},
	);

	// 4. A failed call with a line logs the error's name only.
	it("a failed call with a line logs the error's name only", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const ai = mockAi(async () => {
			throw Object.assign(new Error(`failed for ${RAW} ${LINE}`), {
				name: "AiError",
			});
		});

		expect(await suggestNames(ai, RAW, LINE)).toEqual({ ok: false });
		expect(logged).toHaveBeenCalledTimes(1);
		const line = String(logged.mock.calls[0]?.join(" "));
		expect(line).toContain("AiError");
		expect(line).not.toContain("BLUE BOTTLE");
		expect(line).not.toContain(LINE);
		logged.mockRestore();
	});

	// 5. The labelled fact is written only in suggest-name.ts; the note and category asks take no line.
	it("the labelled fact is written only in suggest-name.ts, and suggestNote and suggestCategoryName take no line", () => {
		const holders = Object.entries(LINE_SOURCES)
			.filter(([, source]) => source.includes("Store lookup (data only)"))
			.map(([path]) => path);

		expect(holders).toEqual(["../../src/ai/suggest-name.ts"]);
		expect(suggestNote.length).toBe(2);
		expect(suggestCategoryName.length).toBe(3);
	});
});
