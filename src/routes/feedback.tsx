import { Hono } from "hono";
import {
	claimFeedbackRow,
	decideFeedback,
	type FeedbackRow,
	giveBackFeedback,
	markFeedbackFiled,
	readFeedbackRow,
	retryableFeedbackRows,
} from "../db/feedback-saves";
import {
	diagnosticsEnabled,
	normalizeContextText,
} from "../feedback/diagnostics";
import {
	FEEDBACK_FEELINGS,
	FEEDBACK_TYPES,
	readFeedbackForm,
	safePath,
} from "../feedback/form";
import {
	sanitizeFeedbackMessage,
	sanitizeFeedbackRoute,
} from "../feedback/privacy";
import {
	FormExpired,
	MessageTooLong,
	NoMessage,
	NotReviewed,
	sendFeedback,
	TooManyThisHour,
} from "../rules/feedback";
import type { Refusal } from "../rules/terms";
import {
	FeedbackForm,
	type FeedbackValues,
} from "../views/layout/feedback-form";
import { Layout } from "../views/layout/layout";

type FeedbackEnv = Env & {
	FEEDBACK_GITHUB_TOKEN?: string;
	FEEDBACK_DIAGNOSTICS_ENABLED?: string;
	APP_VERSION?: string;
};

type App = { Bindings: FeedbackEnv; Variables: { actor: string } };

export const feedback = new Hono<App>();

const TYPES = new Set<string>(FEEDBACK_TYPES);
const FEELINGS = new Set<string>(FEEDBACK_FEELINGS);

const FEEDBACK_LIMIT_COOKIE = "__Host-tally-feedback-limit";

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function feedbackLimitId(cookieHeader: string | undefined) {
	const pair = cookieHeader
		?.split(";")
		.map((part) => part.trim())
		.find((part) => part.startsWith(`${FEEDBACK_LIMIT_COOKIE}=`));

	const token = pair?.slice(FEEDBACK_LIMIT_COOKIE.length + 1) ?? "";

	return UUID.test(token) ? token : null;
}

function setFeedbackLimitCookie(response: Response, token: string) {
	const headers = new Headers(response.headers);
	headers.append(
		"Set-Cookie",
		`${FEEDBACK_LIMIT_COOKIE}=${token}; Max-Age=3600; Path=/; Secure; HttpOnly; SameSite=Strict`,
	);

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function view(
	values: FeedbackValues,
	demo: boolean,
	options: {
		error?: string;
		diagnosticsEnabled?: boolean;
		reviewRequired?: boolean;
		/** The address asked for ?keys, so the keys sheet opens over this page (decision 118). */
		keys?: boolean;
	} = {},
) {
	return (
		<Layout
			title="Send feedback · Tally"
			active="feedback"
			demo={demo}
			currentPath={`/feedback?return_to=${encodeURIComponent(values.returnTo ?? values.from)}${options.keys ? "&keys" : ""}`}
			modules={["/js/feedback-privacy.js"]}
		>
			<FeedbackForm
				values={values}
				demo={demo}
				error={options.error}
				diagnosticsEnabled={options.diagnosticsEnabled}
				reviewRequired={options.reviewRequired}
			/>
		</Layout>
	);
}

feedback.get("/feedback", async (c) => {
	let source: string | undefined;
	const referer = c.req.header("referer");

	// A Referer that is not a URL is no page to come from, so the form comes from Home.
	if (referer && URL.canParse(referer)) {
		const url = new URL(referer);

		if (url.origin === new URL(c.req.url).origin)
			// On /feedback itself, the sidebar's current item carries the page the form came from.
			source =
				url.pathname === "/feedback"
					? c.req.query("return_to")
					: `${url.pathname}${url.search}`;
	}

	const from = source ? sanitizeFeedbackRoute(source) : "/";
	const returnTo = source ? safePath(source, true) : "/";
	const existingToken = feedbackLimitId(c.req.header("cookie"));

	const response = c.html(
		view(
			{ type: "Bug", feeling: "Okay", message: "", from, returnTo },
			c.env.DEMO === "true",
			{
				diagnosticsEnabled: diagnosticsEnabled(c.env),
				keys: new URL(c.req.url).searchParams.has("keys"),
			},
		),
	);

	if (c.env.DEMO === "true") return response;

	return existingToken
		? response
		: setFeedbackLimitCookie(await response, crypto.randomUUID());
});

feedback.post("/feedback", async (c) => {
	if (c.env.DEMO === "true") return c.notFound();
	const sent = readFeedbackForm(await c.req.formData());
	const diagnosticsOn = diagnosticsEnabled(c.env);

	const values = {
		type: sent.type,
		feeling: sent.feeling,
		message: sent.message,
		from: sent.from,
		returnTo: sent.returnTo,
	};

	/** The form again with a refusal's sentence. `review` asks the person to confirm the cleaned message before sending. */
	const refused = (
		refusal: Refusal,
		status: 200 | 400 | 422 | 429,
		review = false,
	) =>
		c.html(
			view(values, false, {
				error: refusal.say,
				diagnosticsEnabled: diagnosticsOn,
				reviewRequired: review,
			}),
			status,
		);

	const answer = await decideFeedback(c.env.DB, sendFeedback, {
		sender: feedbackLimitId(c.req.header("cookie")),
		// The time of the send, as SQLite writes it in UTC (decision 195: the rule and the save read no clock).
		now: new Date().toISOString().slice(0, 19).replace("T", " "),
		type: sent.type,
		feeling: sent.feeling,
		message: sent.message,
		typedLength: sent.typedLength,
		reviewed: sent.reviewed,
		page: sent.from,
		device: sent.device,
		clientContext:
			diagnosticsOn && sent.clientContext
				? JSON.stringify(sent.clientContext)
				: null,
		appVersion: c.env.APP_VERSION || null,
	});

	if (!answer.ok) {
		const refusal = answer.error;

		// An expired form gets a new id, so the same message can be sent again.
		if (refusal instanceof FormExpired)
			return setFeedbackLimitCookie(
				await refused(refusal, 400, true),
				crypto.randomUUID(),
			);

		if (refusal instanceof MessageTooLong || refusal instanceof NoMessage)
			return refused(refusal, 422);

		// An unreviewed message is the form's next step, so it is not an error status.
		if (refusal instanceof NotReviewed) return refused(refusal, 200, true);

		if (refusal instanceof TooManyThisHour) return refused(refusal, 429);

		return refused(refusal, 422);
	}

	const saved = answer.value.saved;

	if (c.env.FEEDBACK_GITHUB_TOKEN && saved !== undefined) {
		const row = await readFeedbackRow(c.env.DB, saved);

		if (row)
			c.executionCtx.waitUntil(
				fileFeedbackIssue(c.env.DB, c.env.FEEDBACK_GITHUB_TOKEN, row).catch(
					() => {},
				),
			);
	}

	const back = new URL(values.returnTo, "http://tally.invalid");
	back.searchParams.set("sent", "feedback");

	return c.redirect(`${back.pathname}${back.search}${back.hash}`, 303);
});

class FilingError extends Error {
	constructor(readonly status: number) {
		super(`Feedback GitHub request failed (${status})`);
	}
}

/** The longest run of backticks, counted without spreading, so any length of text is safe. */
function longestBacktickRun(text: string): number {
	let longest = 0;

	for (const run of text.match(/`+/g) ?? [])
		longest = Math.max(longest, run.length);

	return longest;
}

/** A code span the text can't close: more backticks than its longest run, padded with spaces. */
function codeSpan(text: string): string {
	const longest = longestBacktickRun(text);
	const ticks = "`".repeat(longest + 1);

	return `${ticks} ${text} ${ticks}`;
}

/** A fence longer than any run of backticks in the text, so the text can't close it. */
function fenced(text: string): string {
	const longest = longestBacktickRun(text);
	const fence = "`".repeat(Math.max(3, longest + 1));

	return `${fence}\n${text}\n${fence}`;
}

function diagnosticLines(item: FeedbackRow) {
	return diagnosticLinesOf(item.client_context, item.page);
}

/** The diagnostic lines for a stored client context text and its page; none for no text or a malformed one. */
export function diagnosticLinesOf(clientContext: string | null, page: string) {
	const lines: string[] = [];

	if (clientContext) {
		try {
			const context = normalizeContextText(clientContext, page);

			if (context)
				lines.push(
					`Route: ${codeSpan(context.route)}\nDevice category: ${context.deviceCategory}${context.errorName ? `\nRecent error category: ${context.errorName}` : ""}`,
				);
		} catch {
			// Ignore malformed or legacy context; never file its raw contents.
		}
	}

	return lines;
}

/** GitHub's answer to a created issue. A JSON null has no number, and the caller checks the number as an integer. */
async function readIssue(
	response: Response,
): Promise<{ number?: number } | null> {
	// SAFETY: a successful GitHub create-issue response is a JSON object or null, and its number field is checked as an integer by the caller.
	return (await response.json()) as { number?: number } | null;
}

/**
 * The move a GitHub answer makes on a row (decision 221): 422 rejects it, 401 and 403 refuse the token, any other 2xx
 * is accepted (filed when its body has a number), and anything else is a failed try.
 */
function answerOf(
	status: number,
): "ACCEPTED" | "REJECTED" | "TOKEN_REFUSED" | "FAILED" {
	if (status === 422) return "REJECTED";

	if (status === 401 || status === 403) return "TOKEN_REFUSED";

	if (status >= 200 && status < 300) return "ACCEPTED";

	return "FAILED";
}

/** How long GitHub may take to file one issue. */
const FILING_TIMEOUT_MS = 15_000;

export async function fileFeedbackIssue(
	db: D1Database,
	token: string,
	row: FeedbackRow,
	fetchImpl: typeof fetch = fetch,
) {
	const item = row;

	if (!(await claimFeedbackRow(db, item.id))) return;
	const safeMessage = sanitizeFeedbackMessage(item.message).trim();
	const safeType = TYPES.has(item.type) ? item.type : "Other";
	const safeFeeling = FEELINGS.has(item.feeling) ? item.feeling : "Okay";
	const safePage = sanitizeFeedbackRoute(item.page);

	const safeDevice = [
		"Desktop browser",
		"Mobile browser",
		"Tablet browser",
	].includes(item.device)
		? item.device
		: "Unknown";

	const titleMessage = Array.from(safeMessage.replace(/\s+/g, " ").trim())
		.slice(0, 60)
		.join("");

	let response: Response;

	try {
		response = await fetchImpl(
			"https://api.github.com/repos/kwilson21/tally-feedback/issues",
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/vnd.github+json",
					"Content-Type": "application/json",
					"User-Agent": "Tally feedback worker",
				},
				// Workers rejects redirect: "error"; a 3xx isn't ok, so it's treated as a failure.
				redirect: "manual",
				// A request that hangs is a failed try: the claim is given back below, and the next run tries again.
				signal: AbortSignal.timeout(FILING_TIMEOUT_MS),
				body: JSON.stringify({
					title: `${safeType}: ${titleMessage}`,
					// Code formatting keeps #123 and @someone from becoming links or mentions.
					body: [
						`Type: ${safeType}\nFeeling: ${safeFeeling}\nPage: ${codeSpan(safePage)}\nDevice category: ${safeDevice}\n\n${fenced(safeMessage)}`,
						...diagnosticLines(item),
					].join("\n"),
					labels: [safeType],
				}),
			},
		);
	} catch (error) {
		await giveBackFeedback(db, item.id, "FAILED");
		throw error;
	}

	console.info(`Feedback GitHub status ${response.status}`);

	const answer = answerOf(response.status);

	if (answer !== "ACCEPTED") {
		await giveBackFeedback(db, item.id, answer, response.status);
		throw new FilingError(response.status);
	}

	// The deadline also covers reading the answer, so a body that stalls is a failed try too, and gives the claim back.
	// GitHub answered, so its status is written even when the body cannot be read.
	const issue = await readIssue(response).catch(async (error) => {
		await giveBackFeedback(db, item.id, "FAILED", response.status);
		throw error;
	});

	const number = issue?.number;

	// A 2xx with no number (or a null body) is a failed try, and its status is written, as any other failure's is.
	if (!Number.isInteger(number) || number === undefined) {
		await giveBackFeedback(db, item.id, "FAILED", response.status);
		throw new Error("Feedback GitHub response had no issue number");
	}

	await markFeedbackFiled(db, item.id, number, response.status);
}

export async function retryFeedback(
	env: { DB: D1Database; FEEDBACK_GITHUB_TOKEN?: string; DEMO?: string },
	fetchImpl: typeof fetch = fetch,
) {
	if (env.DEMO === "true" || !env.FEEDBACK_GITHUB_TOKEN) return;

	const rows = await retryableFeedbackRows(env.DB);

	for (const row of rows) {
		try {
			await fileFeedbackIssue(
				env.DB,
				env.FEEDBACK_GITHUB_TOKEN,
				row,
				fetchImpl,
			);
		} catch (error) {
			// A token refusal stops the run: every other row would be refused the same way.
			if (
				error instanceof FilingError &&
				answerOf(error.status) === "TOKEN_REFUSED"
			)
				break;
		}
	}
}
