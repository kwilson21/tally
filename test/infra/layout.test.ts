import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import toastSource from "../../public/js/toast.js?raw";
import transactionsRoute from "../../src/routes/transactions/shared.tsx?raw";
import css from "../../src/styles/app.css?raw";
import { Layout } from "../../src/views/layout/layout";
import { BottomSheet } from "../../src/views/ui/bottom-sheet";

async function home() {
	const res = await exports.default.fetch("http://tally.test/");

	return res.text();
}

/** Attribute values as the browser reads them: Hono escapes & and > in attributes. */
const decodeAttributes = (text: string) =>
	text.replaceAll("&amp;", "&").replaceAll("&gt;", ">");

/** The classes on #toasts, the page's toast region. */
async function toastRegion() {
	const html = decodeAttributes(await home());

	return html.match(/<div id="toasts" class="([^"]*)"/)?.[1] ?? "";
}

describe("app shell", () => {
	it("gives phone scrolling and the last row the same token-derived bottom room", async () => {
		const html = await home();
		const main = html.match(/<main id="main" class="([^"]*)"/)?.[1] ?? "";
		expect(main).toContain("pb-[var(--focus-scroll-room)]");
		expect(main).toContain("lg:pb-24");
		expect(css).toMatch(
			/--focus-scroll-room:\s*calc\(\s*var\(--tabs-height\)\s*\+\s*var\(--focus-scroll-gap\)\s*\+\s*var\(--safe-area-bottom\)\s*\);/,
		);
		expect(css).toMatch(/scroll-padding-bottom:\s*var\(--focus-scroll-room\)/);
	});

	it("counts only the tab bar in that room: the Feedback pill is in the top line now (P123 A)", () => {
		expect(css).not.toContain("--feedback-bottom");
		expect(css).not.toContain("--feedback-height");
	});

	it("loads our CSS, htmx, and idiomorph from our own origin", async () => {
		const html = await home();
		expect(html).toContain('href="/assets/app.css"');
		expect(html).toContain('src="/vendor/htmx.min.js"');
		expect(html).toContain('src="/vendor/idiomorph-ext.min.js"');
		expect(html).toContain('<body hx-ext="morph"');
		expect(html).toContain('src="/js/toast.js"');
	});

	it("loads sheet.js on every page, deferred, so an open sheet is a modal (decision 109)", async () => {
		const html = await home();
		expect(html).toContain('<script src="/js/sheet.js" defer=""></script>');
	});

	it("loads home-seen.js on every page as a module, so a hidden tab's check-in is cancelled (decision 149)", async () => {
		const html = await home();
		expect(html).toContain(
			'<script src="/js/home-seen.js" type="module"></script>',
		);
	});

	it("links the tally-mark favicon, so browsers don't request a missing /favicon.ico", async () => {
		const html = await home();
		expect(html).toContain(
			'<link rel="icon" href="/favicon.svg" type="image/svg+xml"',
		);
	});

	it("shows the demo banner", async () => {
		expect(await home()).toContain("Demo data. Nothing here is real.");
	});

	it("has a skip link, labeled navs, and marks Home as current", async () => {
		const html = await home();
		expect(html).toContain('href="#main"');
		expect(html).toContain('aria-label="Main"');
		expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*>[\s\S]*?Home/);
	});

	it("keeps phone tabs above the iPhone home-indicator area", async () => {
		const html = await home();
		expect(html).toContain(
			'<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"',
		);
		expect(html).toMatch(
			/<nav aria-label="Tabs" class="[^"]*pb-\[var\(--safe-area-bottom\)\][^"]*pl-\[var\(--safe-area-left\)\][^"]*pr-\[var\(--safe-area-right\)\][^"]*">/,
		);
		expect(html).toContain("pt-[var(--safe-area-top)]");
		expect(html).toContain(
			"focus:left-[calc(1rem+var(--safe-area-left))] focus:top-[calc(1rem+var(--safe-area-top))]",
		);
		expect(html).toContain(
			"pl-[calc(1.25rem+var(--safe-area-left))] pr-[calc(1.25rem+var(--safe-area-right))]",
		);
	});

	it("has a polite live region and a toast container for HTMX feedback", async () => {
		const html = await home();
		expect(html).toContain('id="announcer"');
		expect(html).toContain('aria-live="polite"');
		expect(html).toContain('id="toasts"');
	});

	it("puts the toast region above an open sheet (z-50), so a failed save can be read", async () => {
		const html = await home();
		const region = html.match(/<div id="toasts" class="([^"]*)"/)?.[1] ?? "";
		const layer = Number(region.match(/(?:^| )z-(\d+)(?: |$)/)?.[1]);
		expect(layer).toBeGreaterThan(50);
		// Taps pass through the region, so a toast over Save never eats the tap that tries again.
		expect(region).toContain("pointer-events-none");
	});

	it("doesn't swap a server error's reply into the page, so a sheet keeps what was typed", async () => {
		const html = await home();

		const content =
			html.match(/<meta name="htmx-config" content="([^"]*)"/)?.[1] ?? "{}";

		const config = JSON.parse(content.replaceAll("&quot;", '"'));
		expect(config.allowEval).toBe(false);
		expect(config.includeIndicatorStyles).toBe(false);
		// toast.js's htmx:beforeSwap keeps 204, 304, 500, and edge 401/403/503/504 out of the page, while swapping
		// server-rendered 4xx/502 messages (like 422 field errors or 502 bank errors) unless data-quiet is set.
		expect(toastSource).toContain("htmx:beforeSwap");
		expect(toastSource).toContain("NO_SWAP_EDGE_ERRORS");
		expect(toastSource).toContain("detail.shouldSwap = false");
		expect(toastSource).toContain("detail.isError = false");
		expect(toastSource).toContain("defaultSettleDelay = 0");
	});

	it("turns htmx's own request timeout off, since toast.js keeps the 60 seconds itself", async () => {
		const html = await home();

		const content =
			html.match(/<meta name="htmx-config" content="([^"]*)"/)?.[1] ?? "{}";

		// htmx 2's timeout: 0 turns htmx's own timeout off so toast.js keeps the 60 seconds itself.
		expect(JSON.parse(content.replaceAll("&quot;", '"')).timeout).toBe(0);
	});

	it("keeps a disclosure's open state through a morph swap", async () => {
		const html = await home();
		expect(html).toContain('src="/vendor/idiomorph-ext.min.js"');
		expect(html).toContain('<body hx-ext="morph"');
		// Idiomorph's beforeAttributeUpdated callback leaves `open` on <details> as the page has it (#661).
		expect(toastSource).toContain("beforeAttributeUpdated");
		expect(toastSource).toContain('attributeName === "open"');
		expect(toastSource).toContain('defineExtension("morph"');
	});
});

// Toasts sit in Tally's frame, never over the page (issue #348, decision 101): a phone keeps them
// clear of the tab bar, a sheet and the Select bar; desktop keeps them beside the sidebar.
describe("where toasts sit", () => {
	it("sits 12 px above the tab bar and its safe area on a phone", async () => {
		expect(await toastRegion()).toContain(
			"bottom-[calc(var(--tabs-height)+var(--safe-area-bottom)+0.75rem)]",
		);
	});

	it("sits 24 px from the bottom on desktop, lined up with the sidebar and no wider than it", async () => {
		const region = await toastRegion();
		expect(region).toContain("lg:bottom-6");
		expect(region).toContain("lg:left-[max(2rem,calc(50%_-_34rem))]");
		expect(region).toContain("lg:right-auto");
		expect(region).toContain("lg:w-56");
		expect(region).toContain("lg:items-start");
	});

	it("moves to the top edge, below the safe area, while a sheet is open on a phone", async () => {
		const region = await toastRegion();
		expect(region).toContain(
			"max-lg:[body:has([role=dialog]:not([inert]_*))_&]:top-[calc(0.75rem+var(--safe-area-top))]",
		);
		expect(region).toContain(
			"max-lg:[body:has([role=dialog]:not([inert]_*))_&]:bottom-auto",
		);
		expect(region).not.toContain("[body:has([role=dialog])_&]");
	});

	it("sits 12 px above the Select action bar on a phone, unless a sheet is open", async () => {
		expect(await toastRegion()).toContain(
			"max-lg:[body:has(#selection-form):not(:has([role=dialog]:not([inert]_*)))_&]:bottom-[calc(var(--tabs-height)+var(--safe-area-bottom)+var(--selection-bar-height)+0.75rem)]",
		);
	});

	it("keeps the token as a starting height, and the bar's id lets toast.js measure the bar", async () => {
		expect(css).toMatch(/--selection-bar-height:\s*4\.3125rem;/);
		expect(transactionsRoute).toContain('id="selection-bar"');
		expect(transactionsRoute).not.toContain(
			"min-h-[var(--selection-bar-height)]",
		);
		expect(await toastRegion()).toContain("var(--selection-bar-height)");
	});

	it("has no fixed Feedback pill, so no toast or Select rule hides it (P123 A)", async () => {
		const html = decodeAttributes(await home());
		// Two parts, so Tailwind's scan of this file doesn't build the retired rules into app.css.
		expect(html).not.toContain(["[body:has(#toasts>*)_&", "]:hidden"].join(""));
		expect(html).not.toContain(
			["[body:has(#selection-form)_&", "]:hidden"].join(""),
		);
		expect(html).not.toMatch(/fixed bottom-\[calc\(var\(--feedback/);
	});
});

// The Feedback pill sits in the phone's top line, beside the wordmark, and scrolls away with the page
// (P123 A). On desktop the sidebar's second group carries Feedback and How Tally works instead.
describe("the Feedback pill in the top line", () => {
	/** The phone's top line: the wordmark and, beside it, the pill. */
	const topLine = (html: string) =>
		html.match(/<div id="top-line"[^>]*>[\s\S]*?<\/div>/)?.[0] ?? "";

	it("sits at the right of the top line, beside the wordmark, and is not fixed", async () => {
		const line = topLine(await home());
		expect(line).toContain('aria-label="Tally home"');
		const pill = line.match(/<a href="\/feedback" class="([^"]*)"/);
		expect(pill).not.toBeNull();
		expect(line.indexOf('aria-label="Tally home"')).toBeLessThan(
			line.indexOf('href="/feedback"'),
		);
		expect(pill?.[1]).not.toMatch(/\bfixed\b/);
		expect(pill?.[1]).toContain("min-h-11");
	});

	it("is absent on /feedback, where the top line keeps only the wordmark", async () => {
		const html = decodeAttributes(
			await (await exports.default.fetch("http://tally.test/feedback")).text(),
		);

		const line = topLine(html);
		expect(line).toContain('aria-label="Tally home"');
		expect(line).not.toContain('href="/feedback"');
	});

	it("adds a second sidebar group under a rule: How Tally works with the tally mark, and Feedback", async () => {
		const html = await home();

		const group =
			html.match(
				/<ul class="mt-3 flex flex-col gap-1 border-t border-rule pt-3">([\s\S]*?)<\/ul>/,
			)?.[1] ?? "";

		expect(group).toContain('href="/how-it-works"');
		expect(group).toContain("How Tally works");
		expect(group).toContain('viewBox="0 0 28 28"');
		expect(group).toContain('href="/feedback"');
		expect(group).toContain('data-icon="message"');
	});

	it("marks How Tally works current on its page, with More current on the phone tabs", async () => {
		const html = decodeAttributes(
			await (
				await exports.default.fetch("http://tally.test/how-it-works")
			).text(),
		);

		expect(html).toMatch(/<a href="\/how-it-works" aria-current="page"/);
		expect(html).toMatch(/<a href="\/more" aria-current="page"/);
	});

	it("marks Feedback current on its page, with More current on the phone tabs", async () => {
		const html = decodeAttributes(
			await (await exports.default.fetch("http://tally.test/feedback")).text(),
		);

		expect(html).toMatch(/<a href="\/feedback[^"]*" aria-current="page"/);
		expect(html).toMatch(/<a href="\/more" aria-current="page"/);
	});
});

describe("a phone sheet's room for a toast", () => {
	it("is at most 90% of the screen, less the safe area and the toast's room, and the full height on desktop", () => {
		const sheet = String(BottomSheet({ labelledBy: "t", closeHref: "/" }));
		expect(sheet).toContain(
			"max-h-[min(90vh,calc(100svh-var(--safe-area-top)-var(--toast-top-room)))]",
		);
		expect(sheet).toContain("lg:max-h-none");
		expect(sheet).not.toContain("max-h-[90vh]");
	});

	it("leaves at least 12 px, a two-line toast (66 px) and 12 px at the top of a phone sheet, more when the toasts on screen are taller", () => {
		// toast.js measures the toasts on screen onto the root element; the floor is 5.625rem.
		expect(css).toMatch(/--toasts-height:\s*0px;/);
		expect(css).toMatch(
			/--toast-top-room:\s*max\(5\.625rem,\s*calc\(var\(--toasts-height\)\s*\+\s*1\.5rem\)\);/,
		);
	});
});

/** The class names of one element in a rendered page, as the browser reads them (tokens, not substrings). */
const classTokens = (html: string, id: string) =>
	(
		decodeAttributes(html).match(
			new RegExp(`id="${id}" class="([^"]*)"`),
		)?.[1] ?? ""
	)
		.split(" ")
		.filter(Boolean);

describe("the setup frame (P142 A, decision 148)", () => {
	const page = (props: { setup?: boolean } = {}) =>
		decodeAttributes(
			String(Layout({ demo: false, children: "body", ...props })),
		);

	/** The class tokens of the setup column: the div with max-w-md that holds the top line and the page's children. */
	const column = (html: string) =>
		(html.match(/<div class="([^"]*\bmax-w-md\b[^"]*)"/)?.[1] ?? "")
			.split(" ")
			.filter(Boolean);

	it("has no sidebar and no tab bar, so neither nav landmark is drawn", () => {
		const html = page({ setup: true });
		expect(html).not.toContain("<aside");
		expect(html).not.toContain('aria-label="Main"');
		expect(html).not.toContain('aria-label="Tabs"');
	});

	it("keeps the top line at every width, with its Feedback pill", () => {
		const html = page({ setup: true });
		const top = classTokens(html, "top-line");
		expect(top).not.toContain("lg:hidden");
		expect(top).not.toContain("hidden");
		expect(html).toMatch(/<div id="top-line"[\s\S]*?href="\/feedback"/);
	});

	it("sits its children in one centred column, with no tab-bar room at the foot", () => {
		const html = page({ setup: true });
		const main = classTokens(html, "main");
		expect(main).toContain("pb-0");
		expect(main).toContain("lg:pb-24");
		expect(main).not.toContain("pb-[var(--focus-scroll-room)]");
		expect(html).toMatch(
			/<main id="main"[\s\S]*?<div class="[^"]*\bmax-w-md\b[^"]*"[^>]*>[\s\S]*?body/,
		);
		expect(column(html)).toEqual(
			expect.arrayContaining(["mx-auto", "w-full", "max-w-md"]),
		);
	});

	it("makes the main and its column fill a phone's screen, so the setup foot sits at its foot (#772)", () => {
		const html = page({ setup: true });
		expect(classTokens(html, "main")).toEqual(
			expect.arrayContaining([
				"max-lg:flex",
				"max-lg:flex-col",
				"max-lg:min-h-[calc(100dvh-var(--safe-area-top))]",
			]),
		);
		expect(column(html)).toEqual(
			expect.arrayContaining([
				"max-lg:flex",
				"max-lg:flex-1",
				"max-lg:flex-col",
			]),
		);
	});

	it("leaves the main and the page's column of a page without the setup frame as they were (#772)", () => {
		const html = page();
		expect(classTokens(html, "main")).not.toContain("max-lg:flex");
		expect(classTokens(html, "main")).not.toContain("max-lg:flex-col");
		expect(column(html)).toEqual([]);
	});

	it("puts the toasts at the top edge on a phone, and leaves desktop's placement alone", () => {
		const setupToasts = classTokens(page({ setup: true }), "toasts");
		expect(setupToasts).toContain(
			"max-lg:top-[calc(0.75rem+var(--safe-area-top))]",
		);
		expect(setupToasts).toContain("max-lg:bottom-auto");
		expect(setupToasts).toContain("lg:bottom-6");
		const plainToasts = classTokens(page(), "toasts");
		expect(plainToasts).not.toContain(
			"max-lg:top-[calc(0.75rem+var(--safe-area-top))]",
		);
		expect(plainToasts).not.toContain("max-lg:bottom-auto");
	});

	it("without the prop, every page keeps its sidebar, tab bar and top line on phones", () => {
		const html = page();
		expect(html).toContain("<aside");
		expect(html).toContain('aria-label="Main"');
		expect(html).toContain('aria-label="Tabs"');
		expect(classTokens(html, "top-line")).toContain("lg:hidden");
		expect(classTokens(html, "main")).toContain(
			"pb-[var(--focus-scroll-room)]",
		);
		expect(html).not.toContain('class="mx-auto w-full max-w-md"');
	});
});
