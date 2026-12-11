import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TIME_ZONE, todayIn } from "../../src/dates";
import {
	AI_SWITCHES_ALL_ON,
	readAiSwitches,
	saveAiSwitches,
} from "../../src/db/ai-switches";
import { markStroke, readFirstTally } from "../../src/db/first-tally";
import { suggestionQueue } from "../../src/db/suggestions-queue";
import { resetDemo } from "../../src/demo/reset";
import {
	K1,
	LINE,
	lineRow,
	TEXT,
	useLineFixture,
} from "../ai/lookup-line-fixture";

// The AI suggestions group in Settings (spec §8.6, decision 73, P41 B): switches with On or Off in
// words, one Save under the group, working with or without JavaScript. It shows only the switches
// whose feature exists: suggest store names (Workers AI, #33), categories and exclusions, income, and
// sorting new transactions as they arrive (the Jev run after a sync), so no switch promises something
// that isn't built.

const BASE = "http://tally.test";

const get = async (path: string) => {
	const res = await exports.default.fetch(BASE + path);

	return { res, html: await res.text() };
};

async function post(path: string, fields: Record<string, string>, htmx = true) {
	const headers = {
		Origin: BASE,
		"content-type": "application/x-www-form-urlencoded",
	};

	const res = await exports.default.fetch(BASE + path, {
		method: "POST",
		redirect: "manual",
		headers: htmx ? { ...headers, "HX-Request": "true" } : headers,
		body: new URLSearchParams(fields).toString(),
	});

	return { res, html: await res.text() };
}

const trigger = (res: Response) =>
	// SAFETY: the HX-Trigger header is JSON this app writes itself, with the toast and announce keys below when a route sends them.
	JSON.parse(res.headers.get("HX-Trigger") ?? "{}") as {
		toast?: { message: string; type: string };
		announce?: string;
	};

/** The AI suggestions section's markup. */
const group = (html: string) =>
	html.split('id="ai-suggestions"')[1]?.split("</section>")[0] ?? "";

/** The text of each switch's own input: name and whether it's on. */
const inputs = (html: string) =>
	[...group(html).matchAll(/<input[^>]*role="switch"[^>]*>/g)].map((m) => ({
		name: m[0].match(/name="([^"]*)"/)?.[1],
		on: /\schecked(\s|>|=)/.test(m[0]),
	}));

/** How many switches in the group take focus when the answer lands (autofocus). */
const autofocusCount = (html: string) =>
	group(html).match(/autofocus/g)?.length ?? 0;

/** The hidden field that lists the switches the page drew On (DRAWN_ON). */
const drawnOnField = (html: string) =>
	group(html).match(/<input[^>]*name="drawnOn"[^>]*>/)?.[0] ?? "";

/** Whether the named switch's input is disabled (greyed out). */
const disabled = (html: string, name: string) =>
	[...group(html).matchAll(/<input[^>]*role="switch"[^>]*>/g)].some(
		(m) => m[0].includes(`name="${name}"`) && /\sdisabled(\s|>|=)/.test(m[0]),
	);

const textOf = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&#39;", "'")
		.replace(/\s+/g, " ");

const allOff = {
	names: false,
	details: false,
	categories: false,
	income: false,
	sortOnArrival: false,
};

beforeEach(async () => {
	await resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE));
});

describe("GET /settings: the AI suggestions group", () => {
	it("is its own page, headed AI suggestions, with its one-line promise", async () => {
		const { res, html } = await get("/settings/ai");
		expect(res.status).toBe(200);
		expect(html).toMatch(
			/<section id="ai-suggestions" aria-labelledby="ai-title"/,
		);
		expect(html).toMatch(/<h1 id="ai-title"[^>]*>AI suggestions<\/h1>/);
		expect(textOf(group(html))).toContain(
			"Off means your rules and choices only. Nothing already decided changes.",
		);
	});

	it("has six switches, on to start, each with its words and its muted line", async () => {
		const { html } = await get("/settings/ai");
		expect(inputs(html)).toEqual([
			{ name: "names", on: true },
			{ name: "details", on: true },
			{ name: "categories", on: true },
			{ name: "income", on: true },
			{ name: "sortOnArrival", on: true },
			{ name: "lookupStores", on: true },
		]);
		const words = textOf(group(html));

		for (const sentence of [
			// P86 A's words and example (decision 80).
			"Suggest store names",
			"Turns bank text like SQ *BLUE BOTTLE COF into Blue Bottle Coffee. You pick the name.",
			"Fill in details",
			"Adds a note, the kind of spending and who it was for.",
			"Categories and exclusions",
			"Picks categories, and leaves out transfers and reimbursements.",
			"Income",
			"Spots paychecks and other money coming in.",
			"Sort new transactions as they arrive",
			"Sorts them right after each sync, not only overnight.",
		])
			expect(words).toContain(sentence);
		// On and Off are both in the markup; the checkbox's state decides which one shows.
		expect(group(html).match(/>On</g)).toHaveLength(6);
		expect(group(html).match(/>Off</g)).toHaveLength(6);
	});

	it("shows the names switch first and the sorting switch last, as the P41 drawing does", async () => {
		const { html } = await get("/settings/ai");
		const at = (name: string) => group(html).indexOf(`name="${name}"`);
		expect(at("names")).toBeLessThan(at("categories"));
		expect(at("names")).toBeLessThan(at("details"));
		expect(at("details")).toBeLessThan(at("categories"));
		expect(at("categories")).toBeLessThan(at("income"));
		expect(at("income")).toBeLessThan(at("sortOnArrival"));
	});

	it("has a row for every switch that is stored", async () => {
		const { html } = await get("/settings/ai");
		expect(inputs(html).map((i) => i.name)).toEqual(
			Object.keys(AI_SWITCHES_ALL_ON),
		);
	});

	it("never names Jev", async () => {
		const { html } = await get("/settings/ai");
		expect(group(html)).not.toMatch(/jev/i);
	});

	it("shows each switch as it's saved", async () => {
		await saveAiSwitches(env.DB, {
			names: false,
			categories: false,
			sortOnArrival: false,
		});
		const { html } = await get("/settings/ai");
		expect(inputs(html)).toEqual([
			{ name: "names", on: false },
			{ name: "details", on: true },
			{ name: "categories", on: false },
			{ name: "income", on: true },
			{ name: "sortOnArrival", on: false },
			{ name: "lookupStores", on: true },
		]);
		expect(textOf(group(html))).toContain(
			"Off means your rules and choices only.",
		);
	});

	it("says so plainly when every switch is off", async () => {
		await saveAiSwitches(env.DB, { ...allOff, lookupStores: false });
		const { html } = await get("/settings/ai");
		expect(inputs(html)).toEqual([
			{ name: "names", on: false },
			{ name: "details", on: false },
			{ name: "categories", on: false },
			{ name: "income", on: false },
			{ name: "sortOnArrival", on: false },
			{ name: "lookupStores", on: false },
		]);
		expect(textOf(group(html))).toContain(
			"Tally sorts by your rules and choices only.",
		);
		expect(textOf(group(html))).not.toContain("Off means your rules");
	});

	it("still says every switch is off when only the store lookup is on (#988)", async () => {
		await saveAiSwitches(env.DB, { ...allOff, lookupStores: true });
		const { html } = await get("/settings/ai");
		expect(textOf(group(html))).toContain(
			"Tally sorts by your rules and choices only.",
		);
	});

	it("posts when a switch is flipped, with Save only inside noscript, and swaps with it", async () => {
		const { html } = await get("/settings/ai");
		const form = group(html).match(/<form[^>]*>/)?.[0] ?? "";
		expect(form).toContain('method="post"');
		expect(form).toContain('action="/settings/ai"');
		// The form sends no request of its own: each switch posts its own change (below), so none reaches the form twice.
		expect(form).not.toContain("hx-");
		// A switch whose auto-save fails goes back to how the page drew it (toast.js, data-switches-revert).
		expect(form).toContain("data-switches-revert");
		expect(group(html).match(/<form/g)).toHaveLength(1);
		const buttons = [...group(html).matchAll(/<button[^>]*>/g)];
		expect(buttons).toHaveLength(1);
		expect(buttons[0]?.[0]).toContain('type="submit"');

		// Save is for a page without the script, so it sits in noscript, under the switches.
		const noscript =
			group(html).match(/<noscript>[\s\S]*?<\/noscript>/)?.[0] ?? "";

		expect(noscript).toContain("Save");
		expect(group(html).lastIndexOf('role="switch"')).toBeLessThan(
			group(html).indexOf("<noscript>"),
		);
		// Resting, not asking for focus: only the answer to a flip does.
		expect(buttons[0]?.[0]).not.toContain("autofocus");
	});

	it("gives each switch its own request, keyed by its own feature, all on the form's one queue", async () => {
		const { html } = await get("/settings/ai");

		const raws = [
			...group(html).matchAll(/<input[^>]*role="switch"[^>]*>/g),
		].map((m) => m[0]);

		expect(raws).toHaveLength(6);

		for (const raw of raws) {
			const name = raw.match(/name="([^"]*)"/)?.[1];
			expect(raw).toContain('hx-post="/settings/ai"');
			expect(raw).toContain('hx-trigger="change"');
			// htmx 4 reads hx-vals only from the element that sent the request, so each switch carries its own key.
			expect(raw).toContain(
				`hx-vals="{&quot;flipped&quot;:&quot;${name}&quot;}"`,
			);
			// One shared queue (the form), replace: a flip cancels the one before it, and no two can answer out of order.
			expect(raw).toContain('hx-sync="closest form:replace"');
			expect(raw).toContain('hx-target="#ai-suggestions"');
			expect(raw).toContain('hx-select="#ai-suggestions"');
			expect(raw).toContain('hx-swap="outerHTML"');
		}
	});

	it("draws the switches it shows On in a hidden field, empty once all are off", async () => {
		const { html } = await get("/settings/ai");
		expect(drawnOnField(html)).toContain('type="hidden"');
		expect(drawnOnField(html)).toContain(
			'value="names details categories income sortOnArrival lookupStores"',
		);
		await saveAiSwitches(env.DB, { ...allOff, lookupStores: false });
		expect(drawnOnField((await get("/settings/ai")).html)).toContain(
			'value=""',
		);
	});
});

describe("POST /settings/ai", () => {
	it("saves the group compared with what was saved, takes a switch left out as off, and says what it did", async () => {
		const { res, html } = await post("/settings/ai", { income: "on" });
		expect(res.status).toBe(200);
		expect(await readAiSwitches(env.DB)).toMatchObject({
			names: false,
			details: false,
			categories: false,
			income: true,
			sortOnArrival: false,
		});
		// The section comes back as saved, for htmx to swap in.
		expect(inputs(html)).toEqual([
			{ name: "names", on: false },
			{ name: "details", on: false },
			{ name: "categories", on: false },
			{ name: "income", on: true },
			{ name: "sortOnArrival", on: false },
			{ name: "lookupStores", on: true },
		]);
		expect(trigger(res)).toEqual({
			toast: { message: "Saved AI suggestions", type: "success" },
			announce:
				// The demo has four merchant names waiting. The names switch hides Tally's three guesses but not the
				// bank's own CVS Pharmacy, so the Band stays, saying one.
				"Saved AI suggestions. Suggest store names off, filling in transaction details off, categories and exclusions off, income on, sorting new transactions as they arrive off. 1 suggestion to check.",
		});
	});

	it("turns the two Jev switches back on, and leaves the greyed sorting switch as it was saved", async () => {
		await saveAiSwitches(env.DB, allOff);

		// The page showed the sorting switch greyed, so the browser posted nothing for it.
		const { res } = await post("/settings/ai", {
			categories: "on",
			income: "on",
			sortOnArrivalGreyed: "1",
		});

		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: true,
			income: true,
			sortOnArrival: false,
		});
		// The names switch was left out, so it is off, as it was.
		expect(trigger(res).announce).toBe(
			"Saved AI suggestions. Suggest store names off, filling in transaction details off, categories and exclusions on, income on, sorting new transactions as they arrive off.",
		);
	});

	it("turns every switch back on when none is greyed, and the names Band comes back", async () => {
		await saveAiSwitches(env.DB, {
			names: false,
			categories: false,
			sortOnArrival: false,
		});

		const { res } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
		});

		expect(await readAiSwitches(env.DB)).toEqual(AI_SWITCHES_ALL_ON);
		// Four merchant names come back with the switch, and the Band says so.
		expect(trigger(res).announce).toBe(
			"Saved AI suggestions. Suggest store names on, filling in transaction details on, categories and exclusions on, income on, sorting new transactions as they arrive on. 4 suggestions to check.",
		);
	});

	it("saves the sorting switch with the rest, and a save that leaves it out turns it off", async () => {
		await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
		});
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
		await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
		});
		expect(await readAiSwitches(env.DB)).toEqual(AI_SWITCHES_ALL_ON);
	});

	it("saves the names switch with the rest: on when posted, off when left out", async () => {
		await post("/settings/ai", { categories: "on", income: "on" });
		expect((await readAiSwitches(env.DB)).names).toBe(false);
		await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
		});
		expect(await readAiSwitches(env.DB)).toEqual(AI_SWITCHES_ALL_ON);
	});

	it("takes only 'on' as on, so a stray value never turns an AI on", async () => {
		await post("/settings/ai", { categories: "off", income: "on" });
		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: false,
			income: true,
		});
	});

	it("moves focus to the switch that was flipped, after the swap replaced it", async () => {
		const { html } = await post("/settings/ai", { income: "on" });
		// Every switch starts on, so the one this save turned off is names.
		expect(html).toMatch(/<input[^>]*name="names"[^>]*autofocus/);
	});

	it("focuses the switch named by flipped, even when the page drew none On", async () => {
		// The page drew nothing On, and this save posts categories and income On too. The person turned on income, so it takes focus.
		const { html } = await post("/settings/ai", {
			categories: "on",
			income: "on",
			drawnOn: "",
			flipped: "income",
		});

		expect(html).toMatch(/<input[^>]*name="income"[^>]*autofocus/);
		expect(html).not.toMatch(/<input[^>]*name="categories"[^>]*autofocus/);
		expect(autofocusCount(html)).toBe(1);
	});

	it("falls back to the drawn comparison when flipped is an unknown value or left out", async () => {
		const drawnOn = "names details categories income sortOnArrival";

		const withUnknown = await post("/settings/ai", {
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
			drawnOn,
			flipped: "not-a-switch",
		});

		expect(withUnknown.html).toMatch(/<input[^>]*name="names"[^>]*autofocus/);
		expect(autofocusCount(withUnknown.html)).toBe(1);

		// No script: a plain Save posts no flipped, so the switch the page drew On and the save left off is found.
		const plain = await post("/settings/ai", {
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
			drawnOn,
		});

		expect(plain.html).toMatch(/<input[^>]*name="names"[^>]*autofocus/);
		expect(autofocusCount(plain.html)).toBe(1);
	});

	it("focuses the switch the person flipped, found from the switches the page drew On", async () => {
		// The page drew all five On, and the person turned only categories off.
		const { html } = await post("/settings/ai", {
			names: "on",
			details: "on",
			income: "on",
			sortOnArrival: "on",
			drawnOn: "names details categories income sortOnArrival",
		});

		expect(html).toMatch(/<input[^>]*name="categories"[^>]*autofocus/);
		expect(autofocusCount(html)).toBe(1);
		expect(html).not.toMatch(/<input[^>]*name="names"[^>]*autofocus/);
	});

	it("focuses the flipped switch when another tab already saved the same value", async () => {
		// Another tab turned income off first; this page still drew it On, and the person turned it off too.
		await saveAiSwitches(env.DB, { income: false });

		const { html } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			sortOnArrival: "on",
			drawnOn: "names details categories income sortOnArrival",
		});

		expect(await readAiSwitches(env.DB)).toMatchObject({ income: false });
		expect(html).toMatch(/<input[^>]*name="income"[^>]*autofocus/);
		expect(autofocusCount(html)).toBe(1);
	});

	it("focuses the switch flipped here, not one another tab changed", async () => {
		// Another tab turned names off; this page still drew names On, so the save posts it On again.
		await saveAiSwitches(env.DB, { names: false });

		const { html } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			sortOnArrival: "on",
			drawnOn: "names details categories income sortOnArrival",
		});

		expect(await readAiSwitches(env.DB)).toMatchObject({ income: false });
		expect(html).toMatch(/<input[^>]*name="income"[^>]*autofocus/);
		expect(autofocusCount(html)).toBe(1);
	});

	it("leaves the rest of Settings and the time zone as they were", async () => {
		await env.DB.prepare(
			"INSERT INTO household_settings (key, value) VALUES ('time_zone', 'America/Chicago') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		).run();
		const { html } = await post("/settings/ai", {});
		expect(html).toContain('id="ai-suggestions"');
		expect(
			await env.DB.prepare(
				"SELECT value FROM household_settings WHERE key = 'time_zone'",
			).first(),
		).toEqual({ value: "America/Chicago" });
	});

	it("redirects back to the group without JavaScript, after saving", async () => {
		const { res } = await post("/settings/ai", { income: "on" }, false);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/settings/ai");
		expect(res.headers.get("HX-Trigger")).toBeNull();
		expect((await readAiSwitches(env.DB)).categories).toBe(false);
	});

	it("is refused from another site, as every post is", async () => {
		const res = await exports.default.fetch(`${BASE}/settings/ai`, {
			method: "POST",
			headers: {
				Origin: "https://elsewhere.example",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "income=on",
		});

		expect(res.status).toBe(403);
		expect(await readAiSwitches(env.DB)).toEqual(AI_SWITCHES_ALL_ON);
	});
});

// A save writes only the switches that differ from what the page drew (drawnOn), plus the one just flipped, so a
// switch another tab changed is never undone by a page that still shows it the old way.
describe("POST /settings/ai: a save writes only what this page changed", () => {
	const DRAWN_ALL = "names details categories income sortOnArrival";
	const AI_KEYS = `('ai_names', 'ai_details', 'ai_categories', 'ai_income', 'ai_sort_on_arrival')`;

	it("keeps another tab's change to a switch this page didn't flip, and writes the one it did", async () => {
		await saveAiSwitches(env.DB, AI_SWITCHES_ALL_ON);
		// Another tab turned names off; this page still draws it On and posts it On again.
		await saveAiSwitches(env.DB, { names: false });

		const { res, html } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			sortOnArrival: "on",
			drawnOn: DRAWN_ALL,
			flipped: "income",
		});

		expect(res.status).toBe(200);
		expect(await readAiSwitches(env.DB)).toEqual({
			names: false,
			details: true,
			categories: true,
			income: false,
			sortOnArrival: true,
			lookupStores: true,
		});
		expect(html).toMatch(/<input[^>]*name="income"[^>]*autofocus/);
	});

	it("writes off every switch this tab flipped off, when one replacing request carries them all", async () => {
		// Names and income were both flipped off here; the browser sent only the last request, which carries both.
		const { res } = await post("/settings/ai", {
			details: "on",
			categories: "on",
			sortOnArrival: "on",
			drawnOn: DRAWN_ALL,
			flipped: "income",
		});

		expect(res.status).toBe(200);
		expect(await readAiSwitches(env.DB)).toEqual({
			names: false,
			details: true,
			categories: true,
			income: false,
			sortOnArrival: true,
			lookupStores: true,
		});
	});

	it("writes nothing when a plain Save changes no switch, and still answers with the toast", async () => {
		await env.DB.prepare(
			`DELETE FROM household_settings WHERE key IN ${AI_KEYS}`,
		).run();

		const { res, html } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
			drawnOn: DRAWN_ALL,
		});

		expect(res.status).toBe(200);
		expect(trigger(res).toast).toEqual({
			message: "Saved AI suggestions",
			type: "success",
		});
		expect(html).toContain('id="ai-suggestions"');

		const { results } = await env.DB.prepare(
			`SELECT key FROM household_settings WHERE key IN ${AI_KEYS}`,
		).all();

		expect(results).toEqual([]);
	});

	it("writes a flipped switch on again, even when an aborted request had already written it off", async () => {
		// The first flip (names off) reached the server, though the browser aborted it when the flip back replaced it.
		await saveAiSwitches(env.DB, { names: false });

		const { res } = await post("/settings/ai", {
			names: "on",
			details: "on",
			categories: "on",
			income: "on",
			sortOnArrival: "on",
			drawnOn: DRAWN_ALL,
			flipped: "names",
		});

		expect(res.status).toBe(200);
		expect((await readAiSwitches(env.DB)).names).toBe(true);
	});
});

// Sorting right after a sync needs Jev to be asked at all, which takes categories or income on (spec
// §8.6, decision 79). With both off the switch is greyed out: disabled, still showing its saved setting,
// and Save leaves that setting as it was, so sorting right away comes back with the switch it needs.
describe("the sorting switch with categories, income and details all off", () => {
	const greyed = { categories: false, income: false, details: false };

	it("is greyed out, and says what it needs, in the words the rows use today", async () => {
		await saveAiSwitches(env.DB, greyed);
		const { html } = await get("/settings/ai");
		expect(disabled(html, "sortOnArrival")).toBe(true);
		expect(disabled(html, "categories")).toBe(false);
		expect(disabled(html, "income")).toBe(false);
		const words = textOf(group(html));
		expect(words).toContain("Sort new transactions as they arrive");
		expect(words).toContain(
			"Needs Fill in details, Categories and exclusions, or Income on.",
		);
		expect(group(html)).not.toMatch(/jev/i);
	});

	it("stays enabled when details are on, and sync sorting can call Jev for details", async () => {
		await saveAiSwitches(env.DB, {
			categories: false,
			income: false,
			details: true,
		});
		const { html } = await get("/settings/ai");
		expect(disabled(html, "sortOnArrival")).toBe(false);
	});

	it("keeps showing its saved setting, On or Off", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: true });
		expect(inputs((await get("/settings/ai")).html)).toEqual([
			{ name: "names", on: true },
			{ name: "details", on: false },
			{ name: "categories", on: false },
			{ name: "income", on: false },
			{ name: "sortOnArrival", on: true },
			{ name: "lookupStores", on: true },
		]);
		await saveAiSwitches(env.DB, { sortOnArrival: false });
		expect(inputs((await get("/settings/ai")).html)).toEqual([
			{ name: "names", on: true },
			{ name: "details", on: false },
			{ name: "categories", on: false },
			{ name: "income", on: false },
			{ name: "sortOnArrival", on: false },
			{ name: "lookupStores", on: true },
		]);
	});

	it.each([
		{ categories: true, income: false },
		{ categories: false, income: true },
		{ categories: true, income: true },
	])(
		"isn't greyed with categories $categories and income $income",
		async (on) => {
			await saveAiSwitches(env.DB, on);
			const { html } = await get("/settings/ai");
			expect(disabled(html, "sortOnArrival")).toBe(false);
			// The sorting switch's own note only: the store lookup's row says what it needs when it is greyed (#988).
			expect(textOf(group(html))).not.toContain("Needs Fill in details");
		},
	);

	it("leaves its saved On as it was when Save is pressed, since a greyed switch posts nothing", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: true });

		const { res } = await post("/settings/ai", {
			names: "on",
			sortOnArrivalGreyed: "1",
		});

		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: false,
			income: false,
			sortOnArrival: true,
		});
		expect(trigger(res).announce).toBe(
			"Saved AI suggestions. Suggest store names on, filling in transaction details off, categories and exclusions off, income off, sorting new transactions as they arrive on.",
		);
	});

	it("leaves its saved Off as it was, whatever a post says", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: false });
		await post("/settings/ai", {
			sortOnArrival: "on",
			sortOnArrivalGreyed: "1",
		});
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
	});

	it("comes back with the switch it needs: turning one on in the same Save doesn't touch it", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: true });
		await post("/settings/ai", { income: "on", sortOnArrivalGreyed: "1" });
		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: false,
			income: true,
			sortOnArrival: true,
		});
		// And now it can be changed again.
		await post("/settings/ai", { income: "on" });
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
	});

	it("draws a hidden field when the sorting switch is greyed, and none when it isn't", async () => {
		await saveAiSwitches(env.DB, greyed);
		expect((await get("/settings/ai")).html).toContain(
			'name="sortOnArrivalGreyed"',
		);
		await saveAiSwitches(env.DB, AI_SWITCHES_ALL_ON);
		expect((await get("/settings/ai")).html).not.toContain(
			'name="sortOnArrivalGreyed"',
		);
	});

	it("doesn't write the sorting switch at all from a greyed page, so a save from another tab can't be undone", async () => {
		await saveAiSwitches(env.DB, greyed);
		await env.DB.prepare(
			"DELETE FROM household_settings WHERE key = 'ai_sort_on_arrival'",
		).run();
		await post("/settings/ai", { income: "on", sortOnArrivalGreyed: "1" });

		const row = await env.DB.prepare(
			"SELECT value FROM household_settings WHERE key = 'ai_sort_on_arrival'",
		).first();

		expect(row).toBeNull();
	});

	it("keeps the saved sorting choice when another tab turned a Jev switch on after the page was drawn greyed", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: true });
		// Another tab turns categories on; this page still shows sorting greyed and posts nothing for it.
		await saveAiSwitches(env.DB, { categories: true });
		await post("/settings/ai", { categories: "on", sortOnArrivalGreyed: "1" });
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
	});

	it("saves a sorting Off the person chose, even when another tab turned both Jev switches off meanwhile", async () => {
		await saveAiSwitches(env.DB, AI_SWITCHES_ALL_ON);
		// This page was drawn with sorting enabled; another tab turns both Jev switches off.
		await saveAiSwitches(env.DB, greyed);
		await post("/settings/ai", { categories: "on", income: "on" });
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
	});

	it("saves what the page showed enabled, even when the same Save turns both off", async () => {
		// The page was drawn with both on, so the sorting switch could be changed: it's turned off here.
		await post("/settings/ai", {});
		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: false,
			income: false,
			sortOnArrival: false,
		});
		await saveAiSwitches(env.DB, AI_SWITCHES_ALL_ON);
		await post("/settings/ai", { sortOnArrival: "on" });
		expect(await readAiSwitches(env.DB)).toMatchObject({
			categories: false,
			income: false,
			sortOnArrival: true,
		});
	});

	it("is still stored on or off when the page greys it, for the run after a sync to read", async () => {
		await saveAiSwitches(env.DB, { ...greyed, sortOnArrival: true });
		await get("/settings/ai");
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
	});
});

// Turning Sort right away back on while setup isn't done writes the daily run's wait mark with the switch (decision 150):
// an import that the switch left waiting stays with the run, so setup keeps the run's words once it's back on.
describe("POST /settings/ai: turning Sort right away back on (decision 150)", () => {
	const WITHOUT_SORT = {
		names: "on",
		details: "on",
		categories: "on",
		income: "on",
	};

	const TURN_ON = { ...WITHOUT_SORT, sortOnArrival: "on" };

	/** An import Jev hasn't answered, as a sync brings one in, so the count sees it waiting (countWaitingForJev). */
	const waitingCharge = () =>
		env.DB.prepare(
			"INSERT INTO transactions(account_id,plaid_transaction_id,date,amount_cents,raw_name) VALUES(1,'plaid-waiting','2026-10-12',-500,'SHOP W')",
		).run();

	beforeEach(async () => {
		// Sort right away off, as it is after a turn-off, and nothing waiting unless a test adds it.
		await post("/settings/ai", WITHOUT_SORT);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
		await env.DB.batch([
			env.DB.prepare("DELETE FROM bill_payments"),
			env.DB.prepare("DELETE FROM transactions"),
		]);
	});

	it("writes the wait mark with the switch while an import waits for Jev", async () => {
		await markStroke(env.DB, "bank", "2026-10-12");
		await waitingCharge();
		const { res } = await post("/settings/ai", TURN_ON);
		expect(res.status).toBe(200);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
		expect((await readFirstTally(env.DB))?.waitsForRun).toBe(true);
	});

	it("writes no mark with nothing waiting for Jev", async () => {
		await markStroke(env.DB, "bank", "2026-10-12");
		await post("/settings/ai", TURN_ON);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
		expect((await readFirstTally(env.DB))?.waitsForRun).toBeUndefined();
	});

	it("writes no mark once the budgets stroke is drawn, so a set-up household's switch is not waiting", async () => {
		await markStroke(env.DB, "bank", "2026-10-12");
		await markStroke(env.DB, "pay", "2026-10-12");
		await markStroke(env.DB, "bills", "2026-10-12");
		await markStroke(env.DB, "budgets", "2026-10-13");
		await waitingCharge();
		await post("/settings/ai", TURN_ON);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
		expect((await readFirstTally(env.DB))?.waitsForRun).toBeUndefined();
	});

	it("writes no record when there is none, as a set-up household or the demo has none", async () => {
		await waitingCharge();
		await post("/settings/ai", TURN_ON);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(true);
		expect(await readFirstTally(env.DB)).toBeNull();
	});

	it("writes no mark when another switch is turned on", async () => {
		await saveAiSwitches(env.DB, { income: false });
		await markStroke(env.DB, "bank", "2026-10-12");
		await waitingCharge();
		await post("/settings/ai", WITHOUT_SORT);
		expect(await readAiSwitches(env.DB)).toMatchObject({
			income: true,
			sortOnArrival: false,
		});
		expect((await readFirstTally(env.DB))?.waitsForRun).toBeUndefined();
	});

	it("writes no mark when Sort right away is turned off", async () => {
		await saveAiSwitches(env.DB, { sortOnArrival: true });
		await markStroke(env.DB, "bank", "2026-10-12");
		await waitingCharge();
		await post("/settings/ai", WITHOUT_SORT);
		expect((await readAiSwitches(env.DB)).sortOnArrival).toBe(false);
		expect((await readFirstTally(env.DB))?.waitsForRun).toBeUndefined();
	});
});

// #988: the store lookup's switch on Settings. Its line is hidden, not dropped, while it or a switch it runs on is off.
describe("the Look up new stores on the web switch (#988)", () => {
	useLineFixture();

	it("has the lookup row's words, with the hint's apostrophes escaped", async () => {
		const { html } = await get("/settings/ai");

		expect(html).toContain("Look up new stores on the web");
		expect(html).toContain(
			"Searches the web once for a store, to help guess its category and name. Only the store&#39;s name as your bank gives it is sent, with numbers taken out.",
		);
	});

	it("is greyed with its note while Categories and exclusions is off", async () => {
		await saveAiSwitches(env.DB, { categories: false });
		const { html } = await get("/settings/ai");
		const row = html.slice(html.indexOf('name="lookupStores"') - 200);

		expect(row).toContain("disabled");
		expect(html).toContain("Needs Categories and exclusions and Income on.");
		expect(html).toContain('name="lookupStoresGreyed" value="1"');
	});

	it("is greyed while Income is off too", async () => {
		await saveAiSwitches(env.DB, { income: false });
		const { html } = await get("/settings/ai");

		expect(html).toContain('name="lookupStoresGreyed" value="1"');
	});

	it("a save from a page that drew it greyed leaves it as saved, on or off", async () => {
		await saveAiSwitches(env.DB, { lookupStores: true });
		await post("/settings/ai", { lookupStoresGreyed: "1", names: "on" });
		expect((await readAiSwitches(env.DB)).lookupStores).toBe(true);

		await saveAiSwitches(env.DB, { lookupStores: false });
		await post("/settings/ai", { lookupStoresGreyed: "1", names: "on" });
		expect((await readAiSwitches(env.DB)).lookupStores).toBe(false);
	});

	it("flipping it off stores ai_lookup_stores off, keeps focus on it, and announces it", async () => {
		const { res, html } = await post("/settings/ai", {
			flipped: "lookupStores",
			drawnOn: "names lookupStores",
			names: "on",
		});

		expect((await readAiSwitches(env.DB)).lookupStores).toBe(false);
		expect(html).toContain("autofocus");

		// SAFETY: the HX-Trigger header is JSON this app writes itself, with the announce key named here.
		const trigger = JSON.parse(res.headers.get("HX-Trigger") ?? "{}") as {
			announce?: string;
		};

		expect(trigger.announce).toContain("looking up new stores on the web off");
	});

	it("turning it off drops nothing: the stored lines stay, and turning it on brings the line back", async () => {
		const id = await lineRow({ key: K1, confidence: 0.5 });

		await post("/settings/ai", {
			flipped: "lookupStores",
			drawnOn: "lookupStores",
			names: "on",
		});

		const off = await env.DB.prepare(
			"SELECT status, line FROM merchant_lookups WHERE lookup_text = ?",
		)
			.bind(TEXT)
			.first<{ status: string; line: string | null }>();

		expect(off).toEqual({ status: "found", line: LINE });
		expect(
			(await suggestionQueue(env.DB)).find((i) => i.id === `category-${id}`),
		).not.toHaveProperty("lookupLine");

		await post("/settings/ai", {
			flipped: "lookupStores",
			drawnOn: "names",
			names: "on",
			lookupStores: "on",
		});

		expect(
			(await suggestionQueue(env.DB)).find((i) => i.id === `category-${id}`),
		).toHaveProperty("lookupLine", LINE);
	});

	it("flipping Income off does not write ai_lookup_stores", async () => {
		await saveAiSwitches(env.DB, { lookupStores: true });

		await post("/settings/ai", {
			flipped: "income",
			drawnOn: "names lookupStores income categories",
			lookupStoresGreyed: "1",
			names: "on",
			categories: "on",
		});

		expect((await readAiSwitches(env.DB)).lookupStores).toBe(true);
	});
});
