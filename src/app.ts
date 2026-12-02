import { lte } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { verifiedAccessIdentity } from "./access";
import { DAY_MS, DEFAULT_TIME_ZONE, todayIn } from "./dates";
import { anyQuestionAnswered, readFirstTally } from "./db/first-tally";
import { noteHouseholdMember } from "./db/reconnect";
import { cashDeleteHolds, plannedDeleteHolds } from "./db/schema";
import { canResetDemo, resetDemo } from "./demo/reset";
import { notFoundPage, serverErrorPage } from "./error-pages";
import { injectDiagnosticsScript } from "./feedback/diagnostics";
import { utcDay } from "./first-tally/night";
import { hasLegacyHeldTries, runReadyEmail } from "./first-tally/ready-email";
import { runReadyPush } from "./first-tally/ready-push";
import type { PlaidEnv } from "./plaid/client";
import { syncAllItems } from "./plaid/sync-all";
import type { EmailSent } from "./reconnect/deliver";
import { runReconnectReminders } from "./reconnect/reminders";
import { accounts } from "./routes/accounts";
import { bills } from "./routes/bills";
import { destinations } from "./routes/destinations";
import { feedback, retryFeedback } from "./routes/feedback";
import { firstPage } from "./routes/first-page";
import { health } from "./routes/health";
import { home } from "./routes/home";
import { howItWorks } from "./routes/how-it-works";
import { organize } from "./routes/organize";
import { plaid } from "./routes/plaid";
import { plans } from "./routes/plans";
import { push } from "./routes/push";
import { resort } from "./routes/resort";
import { settings } from "./routes/settings";
import { setupRoute } from "./routes/setup";
import { suggestions } from "./routes/suggestions";
import { transactions } from "./routes/transactions";
import { trends } from "./routes/trends";
import { webhooks } from "./routes/webhooks";
import { sameOrigin, security } from "./security";
import { startSorting } from "./sort-start";

export type AppEnv = Env & {
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	FEEDBACK_DIAGNOSTICS_ENABLED?: string;
	FEEDBACK_SCREENSHOT_PREVIEW_ENABLED?: string;
	APP_VERSION?: string;
	RESEND_API_KEY?: string;
	EMAIL?: {
		send(message: {
			to: string;
			from: string;
			subject: string;
			html: string;
			text: string;
		}): Promise<EmailSent>;
	};
};

export type App = { Bindings: AppEnv; Variables: { actor: string } };

export type ScheduledEnv = PlaidEnv & {
	DB: D1Database;
	DEMO?: string;
	RESEND_API_KEY?: string;
	EMAIL?: {
		send(message: {
			to: string;
			from: string;
			subject: string;
			html: string;
			text: string;
		}): Promise<EmailSent>;
	};
	JEV_API_KEY?: string;
	/** The store lookup's web search (src/ai/lookup-store.ts), used by SortWorkflow's lookup step. */
	TAVILY_API_KEY?: string;
	/** The sorting Workflow (decision 139): the 09:00 run starts the night's instance. */
	SORT: Env["SORT"];
	FEEDBACK_GITHUB_TOKEN?: string;
	FEEDBACK_DIAGNOSTICS_ENABLED?: string;
	FEEDBACK_SCREENSHOT_PREVIEW_ENABLED?: string;
};

const RECONNECT_EMAIL_CRON = "0 10 * * *";

/** Every minute, production only (cloudflare.config.ts): the ready push, then the ready email (decisions 146 and 149). */
const READY_EMAIL_CRON = "* * * * *";

/** Lets a test set the run's clock (the night's UTC day). Production passes nothing: `Date.now`. */
type RunClock = {
	now?: () => number;
};

/** The run's clock: a test's, or Date.now in production. */
const clockNow = (time?: RunClock) => (time?.now ?? Date.now)();

/**
 * One of a run's steps. A failure is logged by name and the run goes on, so one step never stops the next: the 09:00 run's
 * steps, and the 10:00 run's reconnect reminders and ready email.
 */
async function runStep(label: string, step: () => Promise<void>) {
	try {
		await step();
	} catch (error) {
		console.error(
			`${label} failed ${error instanceof Error ? error.name : "unknown"}`,
		);
	}
}

/**
 * The 09:00 run, and the demo's only one. The demo resets first; production then catches up every
 * healthy Plaid Item. The reset puts the household's time zone back to the default too, so it seeds that
 * zone's date.
 */
export async function runScheduled(
	env: ScheduledEnv,
	fetchImpl?: typeof fetch,
	time?: RunClock,
) {
	const cutoff = Date.now() - DAY_MS;

	await runStep("prune delete holds", async () => {
		const db = drizzle(env.DB);
		await db
			.delete(cashDeleteHolds)
			.where(lte(cashDeleteHolds.createdAt, cutoff))
			.run();
		await db
			.delete(plannedDeleteHolds)
			.where(lte(plannedDeleteHolds.createdMs, cutoff))
			.run();
	});

	if (canResetDemo(env)) {
		await runStep("reset demo", () =>
			resetDemo(env.DB, todayIn(DEFAULT_TIME_ZONE), {
				categoryExample: true,
				storeLookups: true,
			}),
		);
	}

	// The daily run also retries banks that need attention (decision 173).
	await runStep("sync items", async () => {
		await syncAllItems(env, fetchImpl, Date.now, false, { retryFlagged: true });
	});
	const night = utcDay(clockNow(time));
	// The night's Workflow (decision 139): it sorts everything waiting, then clears the daily run's wait mark (production),
	// then makes the night's names and new-category suggestions. It applies the merchant rules itself first, which also
	// covers a sync whose own rules step failed.
	await runStep("start sorting", async () => {
		await startSorting(env, { bySync: false, rulesApplied: false, night });
	});
	await runStep("retry feedback", () => retryFeedback(env, fetchImpl));
}

export async function handleScheduled(
	controller: ScheduledController,
	env: Env,
) {
	// The ready push goes first, each time the ready email does (decision 149): a push failure is logged and never stops the email.
	if (controller.cron === READY_EMAIL_CRON) {
		if (env.DEMO === "true") return;

		// Short-circuit settled or unstarted households in one D1 read instead of running both ready push and ready email checks every minute.
		try {
			const record = await readFirstTally(env.DB);

			if (
				!hasLegacyHeldTries(record) &&
				(anyQuestionAnswered(record) || (record?.strokes.bank ?? null) === null)
			)
				return;
		} catch {
			// Fall through so each step reports its own failure cleanly.
		}

		await runStep("ready push", () => runReadyPush(env));
		await runStep("ready email", () => runReadyEmail(env));
	} else if (controller.cron === RECONNECT_EMAIL_CRON) {
		await runStep("reconnect reminders", () => runReconnectReminders(env));
		await runStep("ready push", () => runReadyPush(env));
		await runStep("ready email", () => runReadyEmail(env));
	} else await runScheduled(env);
}

/**
 * Builds Tally's Hono app. Production calls this with no extra routes so the design system catalog stays out of the
 * production Worker bundle; demo and local dev mount `/design-system` via `extraRoutes`.
 */
export function createApp(extraRoutes?: (app: Hono<App>) => void): Hono<App> {
	const app = new Hono<App>();

	// The app's own 404 and 500 pages (spec §8.5, decision 72); Hono's plain-text ones never show.
	app.notFound(notFoundPage);

	app.onError(serverErrorPage);

	app.use("*", security);

	app.use("*", sameOrigin);

	app.use("*", async (c, next) => {
		const path = c.req.path;

		const publicPath =
			path === "/webhooks/plaid" ||
			path === "/design-system" ||
			path.startsWith("/design-system/") ||
			path.startsWith("/assets/") ||
			path.startsWith("/fonts/") ||
			path.startsWith("/vendor/") ||
			path.startsWith("/js/") ||
			path === "/favicon.svg";

		if (publicPath) return next();

		if (c.env.DEMO === "true") {
			c.set("actor", "demo");

			return next();
		}

		const identity = await verifiedAccessIdentity(c.req.raw, {
			ACCESS_TEAM_DOMAIN: c.env.ACCESS_TEAM_DOMAIN,
			ACCESS_AUD: c.env.ACCESS_AUD,
		});

		if (!identity) return c.text("Sign in through Cloudflare Access.", 403);
		c.set("actor", identity.email);

		if (c.env.DEMO !== "true" && path !== "/feedback") {
			try {
				await noteHouseholdMember(c.env.DB, identity.email, identity.issuedAt);
			} catch {
				console.error("household member bookkeeping failed");
			}
		}

		return next();
	});

	// Only inject the first-party, opt-in diagnostics collector when an operator enables it.
	// It performs no network requests and stores only a generic error name in sessionStorage.
	app.use("*", async (c, next) => {
		await next();

		if (!c.res) return;

		if (
			c.env.DEMO === "true" ||
			c.env.FEEDBACK_DIAGNOSTICS_ENABLED !== "true" ||
			!c.res.headers.get("content-type")?.includes("text/html")
		)
			return;
		const response = c.res;
		const html = await response.text();
		const headers = new Headers(response.headers);
		headers.delete("content-length");

		if (!html.includes("</body>")) {
			c.res = new Response(html, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});

			return;
		}

		c.res = new Response(injectDiagnosticsScript(html, true), {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	});

	app.route("/", health);
	app.route("/", home);
	app.route("/", setupRoute);
	app.route("/", howItWorks);
	app.route("/", plaid);
	app.route("/", organize);
	app.route("/", transactions);
	app.route("/", trends);
	app.route("/", suggestions);
	app.route("/", resort);
	app.route("/", settings);
	app.route("/", accounts);
	app.route("/", bills);
	app.route("/", plans);
	app.route("/", destinations);
	app.route("/", feedback);
	app.route("/", firstPage);
	extraRoutes?.(app);
	app.route("/", webhooks);
	app.route("/", push);

	return app;
}
