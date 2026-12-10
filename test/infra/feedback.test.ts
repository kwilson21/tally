import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	diagnosticsEnabled,
	injectDiagnosticsScript,
	normalizeFeedbackContext,
	replayLinksEnabled,
	screenshotPreviewEnabled,
} from "../../src/feedback/diagnostics";
import {
	sanitizeFeedbackMessage,
	sanitizeFeedbackRoute,
} from "../../src/feedback/privacy";
import {
	FILING_ATTEMPT_CAP,
	filingStateOf,
	giveUpReason,
} from "../../src/machines/feedback-filing";
import {
	feedback,
	fileFeedbackIssue,
	retryFeedback,
} from "../../src/routes/feedback";
import { envWith, fakeFetch } from "../helpers/doubles";
import { present } from "../helpers/present";

/** A stored feedback row, as fileFeedbackIssue takes it. */
type FiledRow = Parameters<typeof fileFeedbackIssue>[2];

const BASE = "http://tally.test";

function productionApp(
	token?: string,
	options: {
		diagnostics?: boolean;
		replayLinks?: boolean;
		demo?: boolean;
		appVersion?: string;
	} = {},
) {
	const app = new Hono<{ Bindings: Env; Variables: { actor: string } }>();
	app.use("*", async (c, next) => {
		c.set("actor", "person@example.com");
		await next();
	});
	app.route("/", feedback);

	const bindings = envWith(env, {
		DEMO: options.demo ? "true" : "false",
		FEEDBACK_GITHUB_TOKEN: token,
		FEEDBACK_DIAGNOSTICS_ENABLED: options.diagnostics ? "true" : "false",
		FEEDBACK_REPLAY_LINKS_ENABLED: options.replayLinks ? "true" : "false",
		APP_VERSION: options.appVersion,
	});

	return {
		fetch(path: string, init?: RequestInit, waitUntil = vi.fn()) {
			return app.fetch(new Request(BASE + path, init), bindings, {
				waitUntil,
				passThroughOnException() {},
				props: {},
			});
		},
	};
}

function postFields(fields: Record<string, string>, headers = {}) {
	return {
		method: "POST",
		headers: {
			Origin: BASE,
			Cookie:
				"__Host-tally-feedback-limit=123e4567-e89b-12d3-a456-426614174000",
			"content-type": "application/x-www-form-urlencoded",
			"User-Agent":
				"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
			...headers,
		},
		body: new URLSearchParams({
			device_category: "Mobile browser",
			message_reviewed: sanitizeFeedbackMessage(fields.message ?? "").trim(),
			confirm_review: "yes",
			...fields,
		}),
		redirect: "manual" as const,
	};
}

describe("feedback from a Settings page keeps its page", () => {
	it.each([
		"/settings/categories",
		"/settings/rules",
		"/settings/household",
		"/settings/people",
		"/settings/ai",
		"/settings/data",
	])("maps %s to /settings", (path) => {
		expect(sanitizeFeedbackRoute(path)).toBe("/settings");
	});

	it("maps a Settings page with a query string or a trailing slash to /settings", () => {
		expect(sanitizeFeedbackRoute("/settings/categories?open=3")).toBe(
			"/settings",
		);
		expect(sanitizeFeedbackRoute("/settings/ai/")).toBe("/settings");
	});

	it("leaves a path that only starts like a Settings page, or an unknown one, as other", () => {
		expect(sanitizeFeedbackRoute("/settingsx")).toBe("/other");
		expect(sanitizeFeedbackRoute("/settings/nope")).toBe("/other");
	});

	it("gives the route /settings in a feedback context sent from /settings/ai", () => {
		expect(normalizeFeedbackContext({}, "/settings/ai")).toMatchObject({
			route: "/settings",
		});
	});
});

describe("feedback diagnostic safeguards", () => {
	const userAgent =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Version/18.2 Mobile Safari/604.1";

	it("keeps only allowlisted metadata and excludes query strings and error text", () => {
		const context = normalizeFeedbackContext(
			{
				deviceCategory: "Mobile browser",
				errorName: "TypeError",
				userAgent,
				message: "PRIVATE MERCHANT AND AMOUNT",
			},
			"/accounts?private=1",
		);

		expect(context).toEqual({
			route: "/accounts",
			deviceCategory: "Mobile browser",
			errorName: "TypeError",
		});
		expect(JSON.stringify(context)).not.toContain("PRIVATE");
		expect(JSON.stringify(context)).not.toContain("Safari/604.1");
		expect(JSON.stringify(context)).not.toContain("private=1");
	});

	it("rejects malformed dimensions while retaining the generic Error category", () => {
		const context = normalizeFeedbackContext(
			{
				userAgent,
				viewport: { width: 90000, height: 0 },
				deviceCategory: "unknown",
				errorName: "Error",
			},
			"/accounts",
		);

		expect(context).toEqual({
			route: "/accounts",
			deviceCategory: "Unknown",
			errorName: "Error",
		});
	});

	it("keeps the generic Error category when diagnostics are enabled", () => {
		expect(
			normalizeFeedbackContext({ errorName: "Error" }, "/settings"),
		).toEqual({
			route: "/settings",
			deviceCategory: "Unknown",
			errorName: "Error",
		});
	});

	it("keeps replay and screenshot capture off pending acceptance", () => {
		expect(diagnosticsEnabled({})).toBe(false);
		expect(
			diagnosticsEnabled({
				DEMO: "true",
				FEEDBACK_DIAGNOSTICS_ENABLED: "true",
			}),
		).toBe(false);
		expect(
			diagnosticsEnabled({
				DEMO: "false",
				FEEDBACK_DIAGNOSTICS_ENABLED: "true",
			}),
		).toBe(true);
		expect(replayLinksEnabled()).toBe(false);
		expect(
			screenshotPreviewEnabled({ FEEDBACK_SCREENSHOT_PREVIEW_ENABLED: "true" }),
		).toBe(false);
	});
});

beforeEach(async () => {
	await env.DB.prepare("DELETE FROM feedback").run();
});

describe("feedback form", () => {
	it("draws its title as a 5xl page title, like every other page", async () => {
		const response = await productionApp().fetch("/feedback");
		expect(response.status).toBe(200);
		// DESIGN.md Type roles: "Page title | font-serif, 5xl, semibold, tight tracking".
		expect(await response.text()).toContain(
			'<h1 class="font-serif text-5xl font-semibold tracking-tight">Send feedback</h1>',
		);
	});

	it("validates required and 2,000-character messages with an alert", async () => {
		for (const message of ["", "x".repeat(2001)]) {
			const response = await productionApp().fetch(
				"/feedback",
				postFields({ type: "Bug", feeling: "Confused", message, from: "/" }),
			);

			expect(response.status).toBe(422);
			const html = await response.text();
			expect(html).toMatch(/role="alert"/);
			// The error is drawn in the over token (text-error and border-error are not tokens).
			expect(html).toMatch(
				/<p role="alert" class="[^"]*\bborder-over\b[^"]*\btext-over\b/,
			);
		}
	});

	it("wraps the review of the cleaned message, so a long paragraph can't widen the form", async () => {
		const response = await productionApp().fetch("/feedback");
		const html = await response.text();

		const review =
			html.match(/<div id="feedback-redaction-review"[^>]*>/)?.[0] ?? "";

		// feedback-privacy.js puts the cleaned text in a <pre>, which doesn't wrap by itself.
		expect(review).toContain("[&amp;_pre]:whitespace-pre-wrap");
		expect(review).toContain("[&amp;_pre]:wrap-anywhere");
		expect(review).toContain("[&amp;_pre]:font-sans");
	});

	it("saves a valid message and redirects back with thanks", async () => {
		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Idea",
				feeling: "Happy",
				message: "A useful thought",
				from: "/settings?open=3",
			}),
		);

		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toContain("/settings?open=3");
		expect(response.headers.get("location")).toContain("sent=feedback");
		expect(
			await env.DB.prepare(
				"SELECT actor, type, feeling, message, page, device FROM feedback",
			).first(),
		).toEqual({
			actor: "123e4567-e89b-12d3-a456-426614174000",
			type: "Idea",
			feeling: "Happy",
			message: "A useful thought",
			page: "/settings",
			device: "Mobile browser",
		});
	});

	it("keeps the app version a report was sent from", async () => {
		const response = await productionApp(undefined, {
			appVersion: "v2026.10.10 b818481",
		}).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Confused",
				message: "Stored with the build it came from",
				from: "/",
			}),
		);

		expect(response.status).toBe(303);
		expect(
			await env.DB.prepare("SELECT app_version FROM feedback").first(),
		).toEqual({ app_version: "v2026.10.10 b818481" });
	});

	it("keeps the app version and the opted-in context in their own columns", async () => {
		const response = await productionApp(undefined, {
			diagnostics: true,
			appVersion: "demo abc1234",
		}).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Confused",
				message: "Both optional columns together",
				from: "/accounts",
				include_diagnostics: "yes",
				client_context: JSON.stringify({ deviceCategory: "Mobile browser" }),
			}),
		);

		expect(response.status).toBe(303);

		const row = await env.DB.prepare(
			"SELECT client_context, app_version FROM feedback",
		).first<{ client_context: string | null; app_version: string | null }>();

		expect(JSON.parse(row?.client_context ?? "null")).toEqual({
			route: "/accounts",
			deviceCategory: "Mobile browser",
			errorName: null,
		});
		expect(row?.app_version).toBe("demo abc1234");
	});

	it("stores no app version when none is set", async () => {
		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Confused",
				message: "Sent from a local build",
				from: "/",
			}),
		);

		expect(response.status).toBe(303);
		expect(
			await env.DB.prepare("SELECT app_version FROM feedback").first(),
		).toEqual({ app_version: null });
	});

	it("stores allowlisted technical context only after the user opts in", async () => {
		const context = {
			deviceCategory: "Mobile browser",
			errorName: "TypeError",
			secret: "BALANCE 987654",
		};

		const response = await productionApp(undefined, {
			diagnostics: true,
		}).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Confused",
				message: "A fake diagnostic fixture",
				from: "/accounts?private=1",
				include_diagnostics: "yes",
				client_context: JSON.stringify(context),
			}),
		);

		expect(response.status).toBe(303);

		const row = await env.DB.prepare(
			"SELECT client_context, replay_url FROM feedback",
		).first<{ client_context: string | null; replay_url: string | null }>();

		expect(JSON.parse(row?.client_context ?? "null")).toEqual({
			route: "/accounts",
			deviceCategory: "Mobile browser",
			errorName: "TypeError",
		});
		expect(row?.client_context).not.toContain("987654");
		expect(row?.replay_url).toBeNull();
	});

	it("does not store client context or replay IDs when disabled or not opted in", async () => {
		const context = JSON.stringify({
			userAgent: "fake",
			viewport: { width: 390, height: 844 },
		});

		await productionApp(undefined, {
			diagnostics: false,
			replayLinks: true,
		}).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Fixture only",
				from: "/accounts",
				include_diagnostics: "yes",
				include_replay: "yes",
				client_context: context,
				posthog_session_id: "fake-session-id",
			}),
		);

		const row = await env.DB.prepare(
			"SELECT client_context, replay_url FROM feedback",
		).first();

		expect(row).toEqual({ client_context: null, replay_url: null });
	});

	it("requires a separate user choice before storing client context", async () => {
		await productionApp(undefined, { diagnostics: true }).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Fixture only",
				from: "/accounts",
				client_context: JSON.stringify({
					userAgent:
						"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Version/18.2 Safari/604.1",
				}),
			}),
		);
		expect(
			await env.DB.prepare("SELECT client_context FROM feedback").first(),
		).toEqual({ client_context: null });
	});

	it("never stores a replay link or session ID", async () => {
		await productionApp(undefined, {
			diagnostics: true,
			replayLinks: true,
		}).fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Fixture only",
				from: "/accounts",
				include_diagnostics: "yes",
				include_replay: "yes",
				client_context: JSON.stringify({
					userAgent:
						"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Version/18.2 Mobile Safari/604.1",
				}),
				posthog_session_id: "session_123-abc",
			}),
		);
		expect(
			await env.DB.prepare("SELECT replay_url FROM feedback").first(),
		).toEqual({ replay_url: null });
	});

	it("does not render the diagnostics script or opt-in when disabled", async () => {
		const response = await productionApp().fetch("/feedback");
		const html = await response.text();
		expect(html).not.toContain("feedback-diagnostics.js");
		expect(html).not.toContain("Attach technical details");
	});

	it("does not issue a feedback limiter cookie in the demo", async () => {
		const response = await productionApp(undefined, { demo: true }).fetch(
			"/feedback",
		);

		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("renews an expired limiter and preserves the cleaned draft for resubmission", async () => {
		const expired = await productionApp().fetch(
			"/feedback",
			postFields(
				{
					type: "Bug",
					feeling: "Okay",
					message: "Email me at person@example.com",
					from: "/accounts/3/disconnect",
				},
				{ Cookie: "" },
			),
		);

		expect(expired.status).toBe(400);
		const html = await expired.text();
		expect(html).toContain("Email me at [email removed]");
		expect(html).not.toContain("person@example.com");

		const token = expired.headers
			.get("set-cookie")
			?.match(/__Host-tally-feedback-limit=([^;]+)/)?.[1];

		expect(token).toMatch(/^[0-9a-f-]{36}$/i);

		const resent = await productionApp().fetch(
			"/feedback",
			postFields(
				{
					type: "Bug",
					feeling: "Okay",
					message: "Email me at [email removed]",
					from: "/accounts/3/disconnect",
				},
				{ Cookie: `__Host-tally-feedback-limit=${token}` },
			),
		);

		expect(resent.status).toBe(303);
		expect(
			await env.DB.prepare("SELECT message, page FROM feedback").first(),
		).toEqual({ message: "Email me at [email removed]", page: "/accounts" });
	});

	it("requires a no-script user to confirm the cleaned text before storage", async () => {
		const first = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Contact person@example.com",
				from: "/",
				message_reviewed: "",
				confirm_review: "",
			}),
		);

		expect(first.status).toBe(200);
		const html = await first.text();
		expect(html).toContain("I reviewed the cleaned message above.");
		expect(html).toContain('name="confirm_review"');
		expect(html).toContain("Contact [email removed]");
		expect(
			await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback").first(),
		).toEqual({ count: 0 });

		const edited = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Contact [email removed], new person@example.com",
				from: "/",
				message_reviewed: "Contact [email removed]",
				confirm_review: "yes",
			}),
		);

		expect(edited.status).toBe(200);
		const changedHtml = await edited.text();
		expect(changedHtml).toContain(
			"Contact [email removed], new [email removed]",
		);
		expect(changedHtml).toContain('name="confirm_review"');
		expect(
			await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback").first(),
		).toEqual({ count: 0 });

		const skipped = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Contact [email removed], new [email removed]",
				from: "/",
				confirm_review: "",
			}),
		);

		expect(skipped.status).toBe(200);
		expect(
			await env.DB.prepare("SELECT COUNT(*) AS count FROM feedback").first(),
		).toEqual({ count: 0 });

		const confirmed = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "Contact [email removed], new [email removed]",
				from: "/",
				confirm_review: "yes",
			}),
		);

		expect(confirmed.status).toBe(303);
	});

	it("adds the opt-in diagnostics UI only when enabled", async () => {
		const html = await (
			await productionApp(undefined, {
				diagnostics: true,
			}).fetch("/feedback")
		).text();

		expect(html).toContain("Attach technical details");
		expect(html).toContain("excludes raw");
		expect(html).toContain(
			"coarse device category and app version are included with every report",
		);
		expect(html).toContain("browser versions");
		expect(html).not.toContain('name="include_replay"');
	});

	it("injects only a first-party diagnostics script when explicitly enabled", () => {
		const html = "<html><body>fixture</body></html>";
		expect(injectDiagnosticsScript(html, false)).toBe(html);
		expect(injectDiagnosticsScript(html, true)).toContain(
			'<script type="module" src="/js/feedback-diagnostics.js"></script>',
		);
		expect(injectDiagnosticsScript("<html><body>fragment", true)).toBe(
			"<html><body>fragment",
		);
	});

	it("limits an actor to ten messages in an hour", async () => {
		for (let i = 0; i < 10; i++) {
			await env.DB.prepare(
				"INSERT INTO feedback (actor, type, feeling, message, page, device) VALUES (?, 'Bug', 'Okay', 'old', '/', 'Desktop browser')",
			)
				.bind("123e4567-e89b-12d3-a456-426614174000")
				.run();
		}

		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "eleven",
				from: "/",
			}),
		);

		expect(response.status).toBe(429);
		expect(await response.text()).toMatch(/role="alert"/);
	});

	it("reuses the fixed-expiry limiter cookie across feedback reopen and send", async () => {
		const firstGet = await productionApp().fetch("/feedback");
		const setCookie = firstGet.headers.get("set-cookie") ?? "";
		const token = setCookie.match(/__Host-tally-feedback-limit=([^;]+)/)?.[1];
		expect(token).toMatch(/^[0-9a-f-]{36}$/i);
		expect(setCookie).toContain("Max-Age=3600");
		const cookie = `__Host-tally-feedback-limit=${token}`;

		for (let i = 0; i < 10; i++) {
			if (i > 0) {
				const reopened = await productionApp().fetch("/feedback", {
					headers: { Cookie: cookie },
				});

				expect(reopened.headers.get("set-cookie")).toBeNull();
			}

			const response = await productionApp().fetch(
				"/feedback",
				postFields(
					{
						type: "Bug",
						feeling: "Okay",
						message: `fixture ${i}`,
						from: "/",
					},
					{ Cookie: cookie },
				),
			);

			expect(response.status).toBe(303);
		}

		const reopened = await productionApp().fetch("/feedback", {
			headers: { Cookie: cookie },
		});

		expect(reopened.headers.get("set-cookie")).toBeNull();

		const eleventh = await productionApp().fetch(
			"/feedback",
			postFields(
				{ type: "Bug", feeling: "Okay", message: "fixture 11", from: "/" },
				{ Cookie: cookie },
			),
		);

		expect(eleventh.status).toBe(429);
	});

	it("rejects another origin as the return page", async () => {
		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Other",
				feeling: "Okay",
				message: "hello",
				from: "https://evil.example/steal",
			}),
		);

		expect(response.headers.get("location")).toBe("/?sent=feedback");
	});

	it("preserves root-page query parameters when returning after feedback", async () => {
		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Idea",
				feeling: "Okay",
				message: "Synthetic feedback",
				from: "/",
				return_to: "/?adjust=1",
			}),
		);

		expect(response.headers.get("location")).toBe("/?adjust=1&sent=feedback");
	});
});

it("files the expected GitHub issue without logging the token or message", async () => {
	await env.DB.prepare(
		"INSERT INTO feedback (actor, type, feeling, message, page, device) VALUES ('person', 'Bug', 'Frustrated', ?, '/accounts', 'iPhone Safari')",
	)
		.bind("This does not work at all")
		.run();
	const row = await env.DB.prepare("SELECT * FROM feedback").first<FiledRow>();

	if (!row) throw new Error("feedback fixture was not inserted");

	const fetchStub = fakeFetch(
		vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ number: 136 }), { status: 201 }),
		),
	);

	const log = vi.spyOn(console, "info").mockImplementation(() => {});
	await fileFeedbackIssue(env.DB, "secret-token", row, fetchStub);

	const [url, init] = present(fetchStub.mock.calls[0]);

	expect(url).toBe(
		"https://api.github.com/repos/kwilson21/tally-feedback/issues",
	);
	expect(init?.headers).toMatchObject({
		Authorization: "Bearer secret-token",
		Accept: "application/vnd.github+json",
		"User-Agent": "Tally feedback worker",
	});
	expect(init?.redirect).toBe("manual");
	expect(JSON.parse(String(init?.body))).toEqual({
		title: "Bug: This does not work at all",
		body: "Type: Bug\nFeeling: Frustrated\nPage: ` /accounts `\nDevice category: Unknown\n\n```\nThis does not work at all\n```",
		labels: ["Bug"],
	});
	expect(JSON.stringify(log.mock.calls)).not.toContain("secret-token");
	expect(JSON.stringify(log.mock.calls)).not.toContain("This does not work");
	expect(
		await env.DB.prepare("SELECT github_issue_number FROM feedback").first(),
	).toEqual({ github_issue_number: 136 });
	log.mockRestore();
});

it("adds only approved coarse technical fields and no replay link to the private issue", async () => {
	await env.DB.prepare(
		"INSERT INTO feedback (actor, type, feeling, message, page, device, client_context, replay_url) VALUES ('fixture', 'Bug', 'Confused', 'Synthetic report', '/accounts', 'iPhone Safari', ?, ?)",
	)
		.bind(
			JSON.stringify({
				route: "/accounts",
				deviceCategory: "Mobile browser",
				errorName: "TypeError",
				browser: "Safari",
				browserVersion: "18.2",
				os: "iOS",
				osVersion: "18.2",
				viewport: { width: 390, height: 844 },
				screen: { width: 393, height: 852 },
				pixelRatio: 3,
				build: "fixture-build",
				error: "TypeError",
			}),
			"https://us.i.posthog.com/replay/fake-session-123",
		)
		.run();
	const row = await env.DB.prepare("SELECT * FROM feedback").first<FiledRow>();

	if (!row) throw new Error("feedback fixture was not inserted");

	const fetchStub = fakeFetch(
		vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ number: 147 }), { status: 201 }),
		),
	);

	await fileFeedbackIssue(env.DB, "fixture-token", row, fetchStub);
	const [, init] = present(fetchStub.mock.calls[0]);
	const sent: { body: string } = JSON.parse(String(init?.body));
	const body = sent.body;
	expect(body).toContain("Device category: Unknown");
	expect(body).toContain("Recent error category: TypeError");
	expect(body).not.toContain("replay");
	expect(body).not.toContain("Safari 18.2");
	expect(body).not.toContain("390x844");
	expect(body).not.toContain("fixture-build");
	expect(body).not.toContain("userAgent");
	expect(body).not.toContain("stack");
});

it("retries unfiled feedback in the nightly job", async () => {
	await env.DB.prepare(
		"INSERT INTO feedback (created_at, actor, type, feeling, message, page, device) VALUES (datetime('now', '-11 minutes'), 'person', 'Question', 'Okay', 'Why?', '/', 'Desktop Chrome')",
	).run();

	const fetchStub = vi.fn(
		async () => new Response(JSON.stringify({ number: 22 }), { status: 201 }),
	);

	await retryFeedback(
		{ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "token" },
		fetchStub,
	);
	expect(fetchStub).toHaveBeenCalledOnce();
	expect(
		await env.DB.prepare("SELECT github_issue_number FROM feedback").first(),
	).toEqual({ github_issue_number: 22 });
});

describe("demo", () => {
	it("puts the feedback-is-off box right under the title, before the privacy paragraph (decision 84)", async () => {
		const html = await (
			await productionApp(undefined, { demo: true }).fetch("/feedback")
		).text();

		const at = (text: string) => html.indexOf(text);
		expect(at("Feedback is off in the demo")).toBeGreaterThan(-1);
		expect(at("Send feedback</h1>")).toBeGreaterThan(-1);
		expect(at("Send feedback</h1>")).toBeLessThan(
			at("Feedback is off in the demo"),
		);
		expect(at("Feedback is off in the demo")).toBeLessThan(
			at("Before a new report is sent"),
		);
		// Nothing sits between the title and the box.
		expect(
			html.slice(at("Send feedback</h1>"), at("Feedback is off in the demo")),
		).toMatch(/^Send feedback<\/h1><p class="[^"]*"[^>]*>$/);
		expect(html).not.toContain('action="/feedback"');
	});

	it("leaves the family app's page as it was: the privacy paragraph, then the form, and no demo box", async () => {
		const html = await (await productionApp().fetch("/feedback")).text();
		expect(html).not.toContain("Feedback is off in the demo");
		expect(html.indexOf("Send feedback</h1>")).toBeLessThan(
			html.indexOf("Before a new report is sent"),
		);
		expect(html.indexOf("Before a new report is sent")).toBeLessThan(
			html.indexOf('action="/feedback"'),
		);
	});

	it("tells the person the app version is stored in D1 (decision 98)", async () => {
		const html = await (await productionApp().fetch("/feedback")).text();
		expect(html).toMatch(/Tally stores [^.]*app version[^.]* in Cloudflare D1/);
	});

	it("shows that feedback is off and returns 404 on POST without GitHub", async () => {
		const get = await exports.default.fetch(`${BASE}/feedback?from=/settings`);
		expect(await get.text()).toContain("Feedback is off in the demo");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const post = await exports.default.fetch(
			`${BASE}/feedback`,
			postFields({ type: "Bug", feeling: "Okay", message: "No", from: "/" }),
		);

		expect(post.status).toBe(404);
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});
});

it("uses the Referer for the return page and leaves the top line's pill off feedback", async () => {
	const response = await productionApp().fetch("/feedback", {
		headers: { Referer: `${BASE}/transactions?uncategorized=1` },
	});

	const html = await response.text();
	expect(html).toContain('name="from" value="/transactions"');
	// The top line keeps its wordmark on this page, and no pill beside it (P123 A).
	const topLine = html.match(/<div id="top-line"[^>]*>[\s\S]*?<\/div>/)?.[0];
	expect(topLine).toContain('aria-label="Tally home"');
	expect(topLine).not.toContain('href="/feedback"');
});

it("renders a plain feedback link on app pages", async () => {
	const html = await (await exports.default.fetch(`${BASE}/settings`)).text();
	expect(html).toContain('href="/feedback"');
	expect(html).not.toContain("/feedback?from=");
});

describe("a Referer that is not a URL", () => {
	it("is ignored, so the form comes from Home", async () => {
		const html = await (
			await productionApp().fetch("/feedback", {
				headers: { Referer: "not a url" },
			})
		).text();

		expect(html).toContain('name="from" value="/"');
	});
});

describe("the Feedback item on its own page", () => {
	const SELF_HREF = "/feedback?return_to=%2Ftransactions%3Funcategorized%3D1";

	const hiddenValue = (html: string, name: string) =>
		html.match(
			new RegExp(`<input type="hidden" name="${name}" value="([^"]*)"`),
		)?.[1];

	it("carries the page the form came from in the current item's own link", async () => {
		const html = await (
			await productionApp().fetch("/feedback", {
				headers: { Referer: `${BASE}/transactions?uncategorized=1` },
			})
		).text();

		expect(html).toContain(`<a href="${SELF_HREF}" aria-current="page"`);
	});

	it("keeps the original page when the item is clicked, whether the Referer is /feedback or its own link", async () => {
		for (const referer of [`${BASE}/feedback`, `${BASE}${SELF_HREF}`]) {
			const html = await (
				await productionApp().fetch(SELF_HREF, {
					headers: { Referer: referer },
				})
			).text();

			expect(html).toContain('name="from" value="/transactions"');
			expect(hiddenValue(html, "return_to")).toBe(
				"/transactions?uncategorized=1",
			);
			expect(html).toContain(`<a href="${SELF_HREF}" aria-current="page"`);
		}
	});

	it("sends from the sidebar's own link back to the page the person started from", async () => {
		const first = await (
			await productionApp().fetch("/feedback", {
				headers: { Referer: `${BASE}/transactions?uncategorized=1` },
			})
		).text();

		const href = first.match(
			/<a href="(\/feedback[^"]*)" aria-current="page"/,
		)?.[1];

		expect(href).toBe(SELF_HREF);

		const again = await (
			await productionApp().fetch(SELF_HREF, {
				headers: { Referer: `${BASE}/feedback` },
			})
		).text();

		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "The filter came back off",
				from: hiddenValue(again, "from") ?? "",
				return_to: hiddenValue(again, "return_to") ?? "",
			}),
		);

		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe(
			"/transactions?uncategorized=1&sent=feedback",
		);
		expect(await env.DB.prepare("SELECT page FROM feedback").first()).toEqual({
			page: "/transactions",
		});
	});

	it("keeps the page on the sidebar link when the form comes back with an error", async () => {
		const response = await productionApp().fetch(
			"/feedback",
			postFields({
				type: "Bug",
				feeling: "Okay",
				message: "",
				from: "/settings?open=3",
				return_to: "/settings?open=3",
			}),
		);

		expect(response.status).toBe(422);
		expect(await response.text()).toContain(
			'<a href="/feedback?return_to=%2Fsettings%3Fopen%3D3" aria-current="page"',
		);
	});

	it("never records /feedback as the page, even when the Referer is /feedback with no return page", async () => {
		const html = await (
			await productionApp().fetch("/feedback", {
				headers: { Referer: `${BASE}/feedback` },
			})
		).text();

		expect(html).toContain('name="from" value="/"');
		expect(hiddenValue(html, "return_to")).toBe("/");
	});

	it("ignores a return_to in the link when the Referer is another page or there is none", async () => {
		const fromOther = await (
			await productionApp().fetch("/feedback?return_to=%2Fsettings", {
				headers: { Referer: `${BASE}/transactions` },
			})
		).text();

		expect(hiddenValue(fromOther, "from")).toBe("/transactions");
		expect(hiddenValue(fromOther, "return_to")).toBe("/transactions");

		const noReferer = await (
			await productionApp().fetch("/feedback?return_to=%2Fsettings")
		).text();

		expect(hiddenValue(noReferer, "from")).toBe("/");
		expect(hiddenValue(noReferer, "return_to")).toBe("/");
	});
});

it("normalizes browser newlines before enforcing the message limit", async () => {
	const response = await productionApp().fetch(
		"/feedback",
		postFields({
			type: "Bug",
			feeling: "Okay",
			message: `${"x".repeat(1998)}\r\n`,
			from: "/",
		}),
	);

	expect(response.status).toBe(303);
});

it("accepts a same-origin POST without an Origin header", async () => {
	const init = postFields({
		type: "Bug",
		feeling: "Okay",
		message: "hello",
		from: "/",
	});

	const { headers, ...rest } = init;
	const { Origin: _origin, ...withoutOrigin } = headers;
	expect(
		(
			await productionApp().fetch("/feedback", {
				...rest,
				headers: withoutOrigin,
			})
		).status,
	).toBe(303);
});

it("rejects paths that normalize to a protocol-relative URL", async () => {
	const response = await productionApp().fetch(
		"/feedback",
		postFields({
			type: "Bug",
			feeling: "Okay",
			message: "hello",
			from: "/.//evil.com",
		}),
	);

	expect(response.headers.get("location")).toBe("/?sent=feedback");
});

it("atomically limits concurrent submissions", async () => {
	const responses = await Promise.all(
		Array.from({ length: 11 }, (_, i) =>
			productionApp().fetch(
				"/feedback",
				postFields({
					type: "Bug",
					feeling: "Okay",
					message: `message ${i}`,
					from: "/",
				}),
			),
		),
	);

	expect(responses.filter((r) => r.status === 303)).toHaveLength(10);
	expect(responses.filter((r) => r.status === 429)).toHaveLength(1);
});

describe("feedback filing safeguards", () => {
	async function insertOld(count: number) {
		for (let i = 0; i < count; i++) {
			await env.DB.prepare(
				"INSERT INTO feedback (created_at, actor, type, feeling, message, page, device) VALUES (datetime('now', '-11 minutes'), ?, 'Bug', 'Okay', ?, '/', 'Desktop Chrome')",
			)
				.bind(`person-${i}`, `message-${i}`)
				.run();
		}
	}

	it("claims a row once and builds a Unicode-safe, collapsed title", async () => {
		const message = `${"x".repeat(59)}😀\n second line`;
		await insertOld(1);
		await env.DB.prepare("UPDATE feedback SET message = ?").bind(message).run();

		const row = await env.DB.prepare(
			"SELECT * FROM feedback",
		).first<FiledRow>();

		if (!row) throw new Error("missing fixture");

		const fetchStub = fakeFetch(
			vi.fn(
				async (_input: RequestInfo | URL, _init?: RequestInit) =>
					new Response(JSON.stringify({ number: 1 }), { status: 201 }),
			),
		);

		await Promise.all([
			fileFeedbackIssue(env.DB, "token", row, fetchStub),
			fileFeedbackIssue(env.DB, "token", row, fetchStub),
		]);
		expect(fetchStub).toHaveBeenCalledOnce();
		const [, init] = present(fetchStub.mock.calls[0]);
		const body = JSON.parse(String(init?.body));
		// The request to GitHub carries a deadline, so one that hangs is a failed try and not a held run.
		expect(init?.signal).toBeInstanceOf(AbortSignal);
		expect(body.title).toBe(`Bug: ${"x".repeat(59)}😀`);
		expect(body.body).toMatch(/```\n[^`]*\n```$/);
	});

	it("gives the claim back when the request to GitHub runs out of time", async () => {
		await insertOld(1);

		const row = await env.DB.prepare(
			"SELECT * FROM feedback",
		).first<FiledRow>();

		if (!row) throw new Error("missing fixture");

		// What a deadline does: the request is aborted, and fetch rejects with a TimeoutError.
		const fetchStub = fakeFetch(
			vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
				throw new DOMException("The operation timed out.", "TimeoutError");
			}),
		);

		await expect(
			fileFeedbackIssue(env.DB, "token", row, fetchStub),
		).rejects.toMatchObject({ name: "TimeoutError" });

		expect(
			await env.DB.prepare(
				"SELECT filing_at, github_issue_number FROM feedback",
			).first(),
		).toEqual({ filing_at: null, github_issue_number: null });
	});

	it("gives the claim back when GitHub's answer cannot be read in time", async () => {
		await insertOld(1);

		const row = await env.DB.prepare(
			"SELECT * FROM feedback",
		).first<FiledRow>();

		if (!row) throw new Error("missing fixture");

		// GitHub accepts the request, then its body is cut off, as when the deadline passes while it is still arriving.
		const cutOff = new ReadableStream({
			start(controller) {
				controller.error(
					new DOMException("The operation timed out.", "TimeoutError"),
				);
			},
		});

		const fetchStub = fakeFetch(
			vi.fn(
				async (_input: RequestInfo | URL, _init?: RequestInit) =>
					new Response(cutOff, { status: 201 }),
			),
		);

		await expect(
			fileFeedbackIssue(env.DB, "token", row, fetchStub),
		).rejects.toMatchObject({ name: "TimeoutError" });

		expect(
			await env.DB.prepare(
				"SELECT filing_at, github_issue_number FROM feedback",
			).first(),
		).toEqual({ filing_at: null, github_issue_number: null });
	});

	it("processes at most 20 eligible rows", async () => {
		await insertOld(21);

		const fetchStub = vi.fn(
			async () => new Response(JSON.stringify({ number: 1 }), { status: 201 }),
		);

		await retryFeedback(
			{ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "token" },
			fetchStub,
		);
		expect(fetchStub).toHaveBeenCalledTimes(20);
	});

	it.each([401, 403])("stops after a %i token failure", async (status) => {
		await insertOld(2);
		const fetchStub = vi.fn(async () => new Response(null, { status }));
		await retryFeedback(
			{ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "token" },
			fetchStub,
		);
		expect(fetchStub).toHaveBeenCalledOnce();
	});

	it("makes 422 terminal and does not retry five-attempt rows", async () => {
		await insertOld(2);
		await env.DB.prepare(
			"UPDATE feedback SET attempts = 4 WHERE id = (SELECT MAX(id) FROM feedback)",
		).run();
		const fetchStub = vi.fn(async () => new Response(null, { status: 422 }));
		await retryFeedback(
			{ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "token" },
			fetchStub,
		);
		await retryFeedback(
			{ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "token" },
			fetchStub,
		);
		expect(fetchStub).toHaveBeenCalledTimes(2);
	});
});

async function insertFeedback(message = "Why?", extra = "") {
	await env.DB.prepare(
		`INSERT INTO feedback (created_at, actor, type, feeling, message, page, device${extra ? ", filing_at, attempts" : ""}) VALUES (datetime('now', '-11 minutes'), 'person', 'Question', 'Okay', ?, '/', 'Desktop Chrome'${extra})`,
	)
		.bind(message)
		.run();
}

const filed = (number: number) =>
	fakeFetch(
		vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ number }), { status: 201 }),
		),
	);

it("keeps #123, @someone and backticks in feedback from becoming links or breaking out", async () => {
	await insertFeedback("See #123 and @someone ``` done");
	const fetchStub = filed(7);
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
	const [, init] = present(fetchStub.mock.calls[0]);
	const { body } = JSON.parse(String(init?.body));
	expect(body).toContain("````\nSee #123 and @someone ``` done\n````");
});

it("files a row again when an earlier claim was left behind", async () => {
	await insertFeedback("Stuck", ", datetime('now', '-11 minutes'), 1");
	const fetchStub = filed(8);
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
	expect(fetchStub).toHaveBeenCalledOnce();
});

it("doesn't file a row another run claimed a moment ago", async () => {
	await insertFeedback("Busy", ", datetime('now'), 1");
	const fetchStub = filed(9);
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
	expect(fetchStub).not.toHaveBeenCalled();
});

it("gives up on a row GitHub rejects with 422", async () => {
	await insertFeedback("Bad");
	const reject = vi.fn(async () => new Response("{}", { status: 422 }));
	vi.spyOn(console, "info").mockImplementation(() => {});
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, reject);
	await env.DB.prepare(
		"UPDATE feedback SET filing_at = datetime('now', '-1 day')",
	).run();
	const again = filed(10);
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, again);
	expect(again).not.toHaveBeenCalled();
	expect(
		await env.DB.prepare("SELECT last_status FROM feedback").first(),
	).toEqual({ last_status: 422 });
});

it("stops the run on a bad token without using up the rows' attempts", async () => {
	await insertFeedback("One");
	await insertFeedback("Two");
	const denied = vi.fn(async () => new Response("{}", { status: 401 }));
	vi.spyOn(console, "info").mockImplementation(() => {});
	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, denied);
	expect(denied).toHaveBeenCalledOnce();
	expect(
		(
			await env.DB.prepare(
				"SELECT attempts, filing_at FROM feedback ORDER BY id",
			).all()
		).results,
	).toEqual([
		{ attempts: 0, filing_at: null },
		{ attempts: 0, filing_at: null },
	]);
});

it("lets browsers send the page to /feedback as a same-origin Referer", async () => {
	const res = await exports.default.fetch(`${BASE}/transactions`);
	expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
});

it("strips legacy query strings before filing feedback", async () => {
	await env.DB.prepare(
		"INSERT INTO feedback (created_at, actor, type, feeling, message, page, device) VALUES (datetime('now', '-11 minutes'), 'person', 'Bug', 'Okay', 'Hi', ?, 'Desktop Chrome')",
	)
		.bind("/accounts?x=`@someone")
		.run();

	const fetchStub = fakeFetch(
		vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ number: 3 }), { status: 201 }),
		),
	);

	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
	const [, init] = present(fetchStub.mock.calls[0]);
	expect(JSON.parse(String(init?.body)).body).toContain("Page: ` /accounts `");
});

it("files a report whose page has a huge number of backtick runs", async () => {
	await env.DB.prepare(
		"INSERT INTO feedback (created_at, actor, type, feeling, message, page, device) VALUES (datetime('now', '-11 minutes'), 'person', 'Bug', 'Okay', 'Hi', ?, 'Desktop Chrome')",
	)
		.bind(`/accounts?x=${"`a".repeat(200_000)}`)
		.run();

	const fetchStub = vi.fn(
		async () => new Response(JSON.stringify({ number: 4 }), { status: 201 }),
	);

	await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
	expect(fetchStub).toHaveBeenCalledOnce();
});

// The stored columns after one try, per status, from 0 and from 4 tries (decision 219). These pin what the machine's
// moves say a row becomes; test/feedback-filing-machine.test.ts walks every starting state against the same machine.
describe("a GitHub answer leaves the stored columns the machine's move says", () => {
	type Columns = {
		attempts: number;
		filingAt: string | null;
		lastStatus: number | null;
		issue: number | null;
	};

	const COLUMNS =
		"SELECT attempts, filing_at AS filingAt, last_status AS lastStatus, github_issue_number AS issue FROM feedback WHERE id = ?";

	beforeEach(() => {
		vi.spyOn(console, "info").mockImplementation(() => {});
	});

	async function seedWith(attempts: number, extra = "NULL"): Promise<number> {
		const row = await env.DB.prepare(
			`INSERT INTO feedback (created_at, actor, type, feeling, message, page, device, attempts, filing_at) VALUES (datetime('now', '-11 minutes'), 'person', 'Bug', 'Okay', 'Broken', '/', 'Desktop Chrome', ?, ${extra}) RETURNING id`,
		)
			.bind(attempts)
			.first<{ id: number }>();

		return present(row).id;
	}

	async function fileOnce(id: number, fetchImpl: typeof fetch) {
		const row = await env.DB.prepare("SELECT * FROM feedback WHERE id = ?")
			.bind(id)
			.first<FiledRow>();

		await fileFeedbackIssue(env.DB, "token", present(row), fetchImpl).catch(
			() => {},
		);
	}

	async function columnsOf(id: number): Promise<Columns> {
		return present(await env.DB.prepare(COLUMNS).bind(id).first<Columns>());
	}

	const reply = (status: number, body = "{}") =>
		fakeFetch(vi.fn(async () => new Response(body, { status })));

	it.each([0, 4])(
		"a 201 with an issue number files the row and keeps its count, from %i tries",
		async (before) => {
			const id = await seedWith(before);
			await fileOnce(id, reply(201, '{"number":7}'));

			expect(await columnsOf(id)).toEqual({
				attempts: before + 1,
				filingAt: expect.any(String),
				lastStatus: 201,
				issue: 7,
			});
			// The filing write also stamps when GitHub took the report (filed_at, a CURRENT_TIMESTAMP).
			expect(
				await env.DB.prepare(
					"SELECT filed_at AS filedAt FROM feedback WHERE id = ?",
				)
					.bind(id)
					.first(),
			).toEqual({ filedAt: expect.any(String) });
		},
	);

	const refusals: [number, (before: number) => number][] = [
		[422, () => FILING_ATTEMPT_CAP],
		[401, (before) => before],
		[403, (before) => before],
		[429, (before) => before + 1],
		[500, (before) => before + 1],
		[302, (before) => before + 1],
	];

	for (const [status, attemptsAfter] of refusals) {
		it.each([0, 4])(
			`a ${status} gives the claim back and writes its status, from %i tries`,
			async (before) => {
				const id = await seedWith(before);
				await fileOnce(id, reply(status));

				expect(await columnsOf(id)).toEqual({
					attempts: attemptsAfter(before),
					filingAt: null,
					lastStatus: status,
					issue: null,
				});
			},
		);
	}

	// A 2xx answer with no issue number is a failed try: the claim is given back and its status is written.
	it.each([0, 4])(
		"a 2xx with no issue number gives the claim back, from %i tries",
		async (before) => {
			const id = await seedWith(before);
			await fileOnce(id, reply(201, "{}"));

			expect(await columnsOf(id)).toEqual({
				attempts: before + 1,
				filingAt: null,
				lastStatus: 201,
				issue: null,
			});
		},
	);

	// A 2xx whose body is JSON null has no issue number either; it throws today, after the claim is made.
	it.each([0, 4])(
		"a 2xx whose body is null gives the claim back, from %i tries",
		async (before) => {
			const id = await seedWith(before);
			await fileOnce(id, reply(201, "null"));

			expect(await columnsOf(id)).toEqual({
				attempts: before + 1,
				filingAt: null,
				lastStatus: 201,
				issue: null,
			});
		},
	);

	// A failed try that never got an answer keeps the status it had, which here is none.
	it.each([0, 4])(
		"a timeout gives the claim back and writes no status, from %i tries",
		async (before) => {
			const id = await seedWith(before);
			await fileOnce(
				id,
				fakeFetch(
					vi.fn(async () => {
						throw new Error("timed out");
					}),
				),
			);

			expect(await columnsOf(id)).toEqual({
				attempts: before + 1,
				filingAt: null,
				lastStatus: null,
				issue: null,
			});
		},
	);

	// GitHub answered 201, so the status is written even though the body cannot be read; only a fetch with no answer writes none.
	it.each([0, 4])(
		"an unreadable body gives the claim back and writes its status, from %i tries",
		async (before) => {
			const id = await seedWith(before);
			await fileOnce(id, reply(201, "not json"));

			expect(await columnsOf(id)).toEqual({
				attempts: before + 1,
				filingAt: null,
				lastStatus: 201,
				issue: null,
			});
		},
	);

	// Case 2: five tries are five tries. A fifth try whose claim ran out is given up as exhausted, and it is not picked up.
	it("a cut-off fifth try is given up as exhausted, and the retry does not pick it up", async () => {
		const id = await seedWith(
			FILING_ATTEMPT_CAP,
			"datetime('now', '-11 minutes')",
		);

		const fetchStub = reply(201, '{"number":9}');

		await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
		expect(fetchStub).not.toHaveBeenCalled();

		const stored = await columnsOf(id);
		expect(
			filingStateOf({ ...stored, githubIssueNumber: stored.issue }, Date.now()),
		).toBe("gave_up");
		expect(giveUpReason(stored.lastStatus)).toBe("exhausted");
	});

	// Case 2 at four tries: a cut-off fourth try is ready again, and its failed fifth try is the last.
	it("a cut-off fourth try is ready again, and a failed fifth try is the last", async () => {
		const id = await seedWith(
			FILING_ATTEMPT_CAP - 1,
			"datetime('now', '-11 minutes')",
		);

		const fetchStub = reply(500);

		await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
		expect(fetchStub).toHaveBeenCalledOnce();
		expect(await columnsOf(id)).toEqual({
			attempts: FILING_ATTEMPT_CAP,
			filingAt: null,
			lastStatus: 500,
			issue: null,
		});

		await retryFeedback({ DB: env.DB, FEEDBACK_GITHUB_TOKEN: "t" }, fetchStub);
		expect(fetchStub).toHaveBeenCalledOnce();
	});
});
