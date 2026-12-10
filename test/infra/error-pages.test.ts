import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retryHref } from "../../src/error-pages";
import { app } from "../../src/index";
import { envWith } from "../helpers/doubles";
import { isMethod } from "../helpers/present";

const BASE = "http://tally.test";

/** The words an error message might carry: none of them may ever reach the page or the log. */
const SECRET = "access-sandbox-9f3a Whole Foods $42.17";

/** A database that fails on first use, the way a real outage or a bad query would. */
const brokenWorker = () => {
	const DB = new Proxy(env.DB, {
		get(target, prop) {
			if (prop === "prepare" || prop === "batch") {
				return () => {
					throw new Error(SECRET);
				};
			}

			// SAFETY: the proxy forwards only the members the code under test reads from D1Database; any other key reads as undefined on the real binding.
			const value: unknown = target[prop as keyof D1Database];

			return isMethod(value) ? value.bind(target) : value;
		},
	});

	return envWith(env, { DB });
};

const fail = (path: string, headers: Record<string, string> = {}) =>
	app.request(`${BASE}${path}`, { headers }, brokenWorker());

/** A form post that fails on the way to the database, as a plain browser form sends it. */
const failPost = (path: string, referer?: string) => {
	const headers = {
		Origin: BASE,
		"content-type": "application/x-www-form-urlencoded",
	};

	return app.request(
		`${BASE}${path}`,
		{
			method: "POST",
			headers: referer ? { ...headers, Referer: referer } : headers,
			body: "budget=350.00",
		},
		brokenWorker(),
	);
};

const text = async (res: Response) => res.text();

// keyboard.js asks for #keys, and htmx names that target by its tag and id: the region is a div.
const keysHeaders = { "HX-Request": "true", "HX-Target": "div#keys" };

/** The keys region Layout draws, as keys-routes.test.ts reads it: from #keys to the toasts. */
const keysRegion = (html: string) => {
	const start = html.indexOf('<div id="keys"');
	const end = html.indexOf('<div id="toasts"', start);

	return start === -1 || end === -1 ? "" : html.slice(start, end);
};

afterEach(() => vi.restoreAllMocks());

describe("the 404 page (app.notFound)", () => {
	it("is a page inside the app's shell with the status 404", async () => {
		const res = await exports.default.fetch(`${BASE}/no-such-page`);
		const html = await res.text();
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(html).toContain("<title>Page not found · Tally</title>");
		// The navigation and the main region are there, so nobody is stuck.
		expect(html).toContain('aria-label="Main"');
		expect(html).toContain('id="main"');
	});

	it("shows the large ledger drawing, a serif 404, one sentence and the way home", async () => {
		const html = await (
			await exports.default.fetch(`${BASE}/no-such-page`)
		).text();

		expect(html).toContain("[&amp;&gt;svg]:size-44");
		expect(html).toContain('stroke-width="1.75"');
		expect(html).toMatch(
			/<h1 class="[^"]*font-serif[^"]*"><span class="sr-only">Error <\/span>404<\/h1>/,
		);
		expect(html).toContain("This page isn&#39;t here.");
		expect(html).toMatch(/<a href="\/"[^>]*>Go to Home<\/a>/);
		// Only the 500 page offers Try again.
		expect(html).not.toContain("Try again");
	});

	it("is the same page for a missing record that a route reports with c.notFound()", async () => {
		const res = await exports.default.fetch(`${BASE}/budget/999999`);
		expect(res.status).toBe(404);
		expect(await res.text()).toContain("This page isn&#39;t here.");
	});

	it("gives an htmx request nothing to swap, and says it in the toast and the announcer", async () => {
		const res = await exports.default.fetch(`${BASE}/no-such-page`, {
			headers: { "HX-Request": "true" },
		});

		expect(res.status).toBe(404);
		// No body: a reply that matches no hx-select would otherwise swap in nothing and remove a sheet.
		expect(await res.text()).toBe("");
		expect(res.headers.get("HX-Reswap")).toBe("none");
		expect(JSON.parse(res.headers.get("HX-Trigger") ?? "{}")).toEqual({
			toast: { message: "This page isn't here.", type: "error" },
			announce: "This page isn't here.",
		});
	});

	it("does the same for a missing record that a route reports", async () => {
		const res = await exports.default.fetch(`${BASE}/budget/999999`, {
			headers: { "HX-Request": "true" },
		});

		expect(res.status).toBe(404);
		expect(await res.text()).toBe("");
		expect(res.headers.get("HX-Reswap")).toBe("none");
		expect(res.headers.get("HX-Trigger")).toContain("This page isn't here.");
	});

	describe("the keys sheet's request on an unknown address (#667)", () => {
		it("answers ? with the keys sheet in #keys, as a 200 htmx swaps, with no HX-Reswap or toast", async () => {
			const res = await exports.default.fetch(`${BASE}/no-such-page?keys`, {
				headers: keysHeaders,
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("HX-Reswap")).toBeNull();
			expect(res.headers.get("HX-Trigger")).toBeNull();
			const region = keysRegion(await text(res));
			expect(region).toContain('role="dialog"');
			expect(region).toContain("Keyboard shortcuts");
		});

		it("answers the sheet's close with an empty #keys", async () => {
			const res = await exports.default.fetch(`${BASE}/no-such-page`, {
				headers: keysHeaders,
			});

			expect(await text(res)).toContain('<div id="keys"></div>');
		});

		it("still gives any other htmx request on an unknown address the empty 404 with its toast", async () => {
			const res = await exports.default.fetch(`${BASE}/no-such-page?keys`, {
				headers: { "HX-Request": "true", "HX-Target": "div#main" },
			});

			expect(res.status).toBe(404);
			expect(await text(res)).toBe("");
			expect(res.headers.get("HX-Reswap")).toBe("none");
			expect(res.headers.get("HX-Trigger")).toContain("This page isn't here.");
		});

		it("keeps a full load of the keys address on an unknown address a 404 page", async () => {
			const res = await exports.default.fetch(`${BASE}/no-such-page?keys`);
			expect(res.status).toBe(404);
			expect(await text(res)).toContain("This page isn&#39;t here.");
		});
	});
});

describe("the 500 page (app.onError)", () => {
	it("is a page inside the app's shell with the status 500", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await fail("/");
		const html = await text(res);
		expect(res.status).toBe(500);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(html).toContain("<title>Something went wrong · Tally</title>");
		expect(html).toContain('aria-label="Main"');
	});

	it("shows the large ledger drawing, a serif 500, its sentence, Try again and Go to Home", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const html = await text(await fail("/"));
		expect(html).toContain("[&amp;&gt;svg]:size-44");
		expect(html).toMatch(
			/<h1 class="[^"]*font-serif[^"]*"><span class="sr-only">Error <\/span>500<\/h1>/,
		);
		expect(html).toContain("Something went wrong on our side.");
		expect(html).toContain("Nothing you did.");
		expect(html).toMatch(/<a href="\/"[^>]*>Try again<\/a>/);
		expect(html).toMatch(/<a href="\/"[^>]*>Go to Home<\/a>/);
	});

	it("loads the same address again with Try again, query and all", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const html = await text(await fail("/?adjust=1"));
		expect(html).toMatch(/<a href="\/\?adjust=1"[^>]*>Try again<\/a>/);
	});

	describe("Try again, so it never opens a 404", () => {
		const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

		it("retries a failed GET on its own address", async () => {
			quiet();
			const html = await text(await fail("/?adjust=1"));
			expect(html).toMatch(/<a href="\/\?adjust=1"[^>]*>Try again<\/a>/);
		});

		it("takes a failed form post back to the page the form was on, when the Referer is this site's", async () => {
			quiet();
			const res = await failPost("/budget/1", `${BASE}/budget/1?focus=1`);
			const html = await text(res);
			expect(res.status).toBe(500);
			expect(html).toMatch(
				/<a href="\/budget\/1\?focus=1"[^>]*>Try again<\/a>/,
			);
			expect(html).toMatch(/<a href="\/"[^>]*>Go to Home<\/a>/);
		});

		it("has no Try again for a failed form post that sent no Referer, only Go to Home", async () => {
			quiet();
			const html = await text(await failPost("/budget/1"));
			expect(html).not.toContain("Try again");
			expect(html).toContain("Something went wrong on our side.");
			expect(html).toMatch(/<a href="\/"[^>]*>Go to Home<\/a>/);
		});

		it("never echoes another site's Referer", async () => {
			quiet();

			const html = await text(
				await failPost("/budget/1", "https://evil.example/budget/1?x=1"),
			);

			expect(html).not.toContain("Try again");
			expect(html).not.toContain("evil.example");
		});
	});

	it("never shows what failed", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const html = await text(await fail("/"));
		expect(html).not.toContain("access-sandbox");
		expect(html).not.toContain("Whole Foods");
		expect(html).not.toContain("42.17");
		expect(html).not.toMatch(/stack|\bat \w+ \(/i);
	});

	it("never logs the message, a token or a transaction: only the error's name and the route", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		await text(await fail("/"));
		expect(logged).toHaveBeenCalledTimes(1);
		const line = JSON.stringify(logged.mock.calls);
		expect(line).not.toContain("access-sandbox");
		expect(line).not.toContain("Whole Foods");
		expect(line).toContain("Error");
		expect(logged.mock.calls[0]?.length).toBe(1);
	});

	it("gives an htmx request nothing to swap and no message of its own: toast.js says it", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await fail("/", { "HX-Request": "true" });
		expect(res.status).toBe(500);
		expect(await text(res)).toBe("");
		expect(res.headers.get("HX-Reswap")).toBe("none");
		// A second toast from here would sit beside toast.js's "Couldn't save".
		expect(res.headers.get("HX-Trigger")).toBeNull();
		expect(JSON.stringify([...res.headers])).not.toContain("access-sandbox");
	});

	describe("the keys sheet's request on a failing page (#655)", () => {
		const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

		it("answers ? with the keys sheet in #keys, as a 200 htmx swaps, with no HX-Reswap or toast", async () => {
			quiet();
			const res = await fail("/?keys", keysHeaders);
			expect(res.status).toBe(200);
			expect(res.headers.get("HX-Reswap")).toBeNull();
			expect(res.headers.get("HX-Trigger")).toBeNull();
			const region = keysRegion(await text(res));
			expect(region).toContain('role="dialog"');
			expect(region).toContain("Keyboard shortcuts");
		});

		it("answers the sheet's close with an empty #keys", async () => {
			quiet();
			const html = await text(await fail("/", keysHeaders));
			expect(html).toContain('<div id="keys"></div>');
			expect(html).not.toContain('role="dialog"');
		});

		it("never shows what failed, in a header or the body, and logs only the error's name and the route", async () => {
			const logged = quiet();
			const res = await fail("/?keys", keysHeaders);
			const html = await text(res);
			expect(JSON.stringify([...res.headers])).not.toContain("access-sandbox");
			expect(html).not.toContain("access-sandbox");
			expect(html).not.toContain("Whole Foods");
			expect(html).not.toContain("42.17");
			expect(logged).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(logged.mock.calls)).not.toContain("access-sandbox");
		});

		it("still gives any other htmx request on a failing page the empty 500 htmx does not swap", async () => {
			quiet();

			const res = await fail("/?keys", {
				"HX-Request": "true",
				"HX-Target": "div#main",
			});

			expect(res.status).toBe(500);
			expect(await text(res)).toBe("");
			expect(res.headers.get("HX-Reswap")).toBe("none");
		});

		it("keeps a full load of the keys address on the failing page a 500 page", async () => {
			quiet();
			const res = await fail("/?keys");
			expect(res.status).toBe(500);
			expect(await text(res)).toContain("Something went wrong on our side.");
		});
	});

	it("keeps the security headers on the error page", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await fail("/");
		expect(res.headers.get("content-security-policy")).toContain(
			"default-src 'self'",
		);
	});

	it("still answers an exception that carries its own response, such as a refused form post, with that response", async () => {
		const res = await exports.default.fetch(`${BASE}/transactions/1`, {
			method: "POST",
			headers: {
				Origin: "https://evil.example",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "note=hi",
		});

		expect(res.status).toBe(403);
		expect(await res.text()).not.toContain("Something went wrong");
	});
});

describe("retryHref (where a 500 page's Try again goes)", () => {
	const url = `${BASE}/transactions/cash`;

	it("is a GET's own path and query", () => {
		expect(retryHref("GET", `${BASE}/bills?month=2026-09`, undefined)).toBe(
			"/bills?month=2026-09",
		);
	});

	it("is, for any other method, the Referer's path and query when it is this site's", () => {
		expect(
			retryHref("POST", url, `${BASE}/transactions/cash/new?month=2026-09#top`),
		).toBe("/transactions/cash/new?month=2026-09");
	});

	it.each([
		["no Referer", undefined],
		["an empty Referer", ""],
		["something that isn't an address", "not a url"],
		["another site", "https://evil.example/transactions"],
		["this host over another scheme", "https://tally.test/transactions"],
		["this host on another port", "http://tally.test:8080/transactions"],
		["a path that would leave the site", `${BASE}//evil.example/x`],
		["a backslash path that would leave the site", `${BASE}/\\evil.example/x`],
	])("is nothing for a form post with %s", (_label, referer) => {
		expect(retryHref("POST", url, referer)).toBeUndefined();
	});

	it("is nothing for a GET whose address would leave the site", () => {
		expect(
			retryHref("GET", `${BASE}//evil.example/x`, undefined),
		).toBeUndefined();
	});
});
