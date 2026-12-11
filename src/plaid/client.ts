import { z } from "zod";
import type { Json } from "../json";
import { err, ok, type Result, TaggedError } from "../result";

export type PlaidEnv = {
	PLAID_CLIENT_ID?: string;
	PLAID_SECRET?: string;
	PLAID_ENV?: string;
	PLAID_WEBHOOK_URL?: string;
	TOKEN_ENCRYPTION_KEY?: string;
};

type PlaidErrorBody = {
	error_type?: unknown;
	error_code?: unknown;
	request_id?: unknown;
};

/** A JSON value, as a Plaid request body carries it. */
type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [field: string]: JsonValue | undefined };

function isText(value: unknown): value is string {
	return typeof value === "string";
}

export class PlaidError extends Error {
	readonly error_type?: string;
	readonly error_code?: string;
	readonly request_id?: string;

	constructor(body: PlaidErrorBody = {}) {
		super("Plaid request failed");
		this.name = "PlaidError";
		this.error_type = isText(body.error_type) ? body.error_type : undefined;
		this.error_code = isText(body.error_code) ? body.error_code : undefined;
		this.request_id = isText(body.request_id) ? body.request_id : undefined;
	}
}

// The client (decision 210, step 1). A call fails in one of three named ways, and a good answer is read
// through its schema (decision 206), so a caller never holds a field Plaid did not send.

/** Plaid could not be reached: the request failed, or took longer than the timeout. */
export class PlaidUnreachable extends TaggedError("PlaidUnreachable") {}

/** Plaid answered with something that is not JSON, or not the answer this call reads. */
export class PlaidUnreadable extends TaggedError("PlaidUnreadable") {}

/** Plaid refused. It carries Plaid's own three fields and nothing else of the answer, so no token is copied. */
export class PlaidRefusal extends TaggedError("PlaidRefusal") {
	readonly error_type: string | undefined;
	readonly error_code: string | undefined;
	readonly request_id: string | undefined;

	constructor(fields: {
		error_type: string | undefined;
		error_code: string | undefined;
		request_id: string | undefined;
	}) {
		super();
		this.error_type = fields.error_type;
		this.error_code = fields.error_code;
		this.request_id = fields.request_id;
	}
}

export type PlaidFailure = PlaidUnreachable | PlaidUnreadable | PlaidRefusal;

/** How long one call may take, the request and the reading of its answer together, in milliseconds. */
export const TIMEOUT_MS = 30_000;
export const TIMEOUT = TIMEOUT_MS;

type PlaidBody = { [field: string]: JsonValue | undefined };

/** What Plaid sent back: whether it accepted the request, and the text of its answer. */
type Sent = { ok: boolean; text: string };

// A refusal's three fields, each read on its own, so one that is missing or not text leaves the other two.
const ErrorType = z.object({ error_type: z.string() });
const ErrorCode = z.object({ error_code: z.string() });
const RequestId = z.object({ request_id: z.string() });

function readField<S extends z.ZodType>(
	schema: S,
	body: unknown,
): z.infer<S> | undefined {
	const parsed = schema.safeParse(body);

	return parsed.success ? parsed.data : undefined;
}

/** What Plaid said when it refused; nothing else of the answer is kept. */
const refusalOf = (body: unknown) =>
	new PlaidRefusal({
		error_type: readField(ErrorType, body)?.error_type,
		error_code: readField(ErrorCode, body)?.error_code,
		request_id: readField(RequestId, body)?.request_id,
	});

/**
 * Asks Plaid one thing and reads the answer through `answer`. The timeout aborts the request and the reading of its
 * answer through one `AbortController` signal.
 */
export async function askPlaid<S extends z.ZodType>(
	env: PlaidEnv,
	path: string,
	body: PlaidBody,
	answer: S,
	fetchImpl: typeof fetch = fetch,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Result<z.infer<S>, PlaidFailure>> {
	const baseUrl =
		env.PLAID_ENV === "production"
			? "https://production.plaid.com"
			: "https://sandbox.plaid.com";

	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();

	if (options.signal) {
		if (options.signal.aborted) controller.abort();
		else
			options.signal.addEventListener("abort", onExternalAbort, { once: true });
	}

	const timer = setTimeout(
		() => controller.abort(),
		options.timeoutMs ?? TIMEOUT_MS,
	);

	let sent: Sent;

	try {
		// The request and the reading of its answer share one signal, so a timeout stops the download too.
		const send = async (): Promise<Sent> => {
			const response = await fetchImpl(`${baseUrl}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					...body,
					client_id: env.PLAID_CLIENT_ID,
					secret: env.PLAID_SECRET,
				}),
				signal: controller.signal,
			});

			return { ok: response.ok, text: await response.text() };
		};

		const aborted = new Promise<never>((_resolve, reject) => {
			if (controller.signal.aborted) {
				reject(new PlaidUnreachable());

				return;
			}

			controller.signal.addEventListener(
				"abort",
				() => reject(new PlaidUnreachable()),
				{ once: true },
			);
		});

		sent = await Promise.race([send(), aborted]);
	} catch {
		return err(new PlaidUnreachable());
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onExternalAbort);
	}

	let json: unknown;

	try {
		json = JSON.parse(sent.text);
	} catch {
		return err(new PlaidUnreadable());
	}

	if (!sent.ok) return err(refusalOf(json));
	const decoded = answer.safeParse(json);

	return decoded.success ? ok(decoded.data) : err(new PlaidUnreadable());
}

/** A failure as the error the older callers catch: Plaid's three fields for a refusal, and none otherwise. */
const thrown = (failure: PlaidFailure) =>
	new PlaidError(failure instanceof PlaidRefusal ? failure : {});

/**
 * Runs a call and throws `PlaidError` when it fails, as the client always did.
 */
export async function orThrow<A>(
	asked: Promise<Result<A, PlaidFailure>>,
): Promise<A> {
	const result = await asked;

	if (result.ok) return result.value;

	throw thrown(result.error);
}

/** One call whose answer is not read here: the caller checks it. */
export async function plaidPost(
	env: PlaidEnv,
	path: string,
	body: PlaidBody,
	fetchImpl: typeof fetch = fetch,
): Promise<Json> {
	const parsed = await orThrow(
		askPlaid(env, path, body, z.unknown(), fetchImpl),
	);

	// SAFETY: parsed is the answer askPlaid read with JSON.parse, so it is a JSON value; no caller reads it as more until it has checked it.
	return parsed as Json;
}

export type LinkTokenRequest = {
	user: { client_user_id: string };
	client_name: string;
	/** New-item Link uses products; update mode identifies the existing item instead. */
	products?: ["transactions"];
	access_token?: string;
	country_codes: ["US"];
	language: "en";
	webhook?: string;
};

export const createLinkToken = (
	env: PlaidEnv,
	body: LinkTokenRequest,
	fetchImpl?: typeof fetch,
) =>
	askPlaid(
		env,
		"/link/token/create",
		body,
		z.object({ link_token: z.string() }),
		fetchImpl,
	);

export const exchangePublicToken = (
	env: PlaidEnv,
	publicToken: string,
	fetchImpl?: typeof fetch,
) =>
	askPlaid(
		env,
		"/item/public_token/exchange",
		{ public_token: publicToken },
		z.object({ access_token: z.string(), item_id: z.string() }),
		fetchImpl,
	);

/** An item as Plaid describes it. Its `error` is null while the login works, and Plaid's own object while it does not. */
const Item = z.object({
	item: z.object({
		institution_id: z.string().nullable().optional(),
		error: z.unknown().optional(),
	}),
});

export const getItem = (
	env: PlaidEnv,
	accessToken: string,
	fetchImpl?: typeof fetch,
) => askPlaid(env, "/item/get", { access_token: accessToken }, Item, fetchImpl);

export const removeItem = (
	env: PlaidEnv,
	accessToken: string,
	fetchImpl?: typeof fetch,
) =>
	askPlaid(
		env,
		"/item/remove",
		{ access_token: accessToken },
		z.object({ request_id: z.string().optional() }),
		fetchImpl,
	);

const Institution = z.object({
	institution: z.object({ name: z.string().optional() }).optional(),
});

/** The institution's name, or undefined when Plaid gives none. */
export const getInstitutionName = async (
	env: PlaidEnv,
	institutionId: string,
	fetchImpl?: typeof fetch,
): Promise<Result<string | undefined, PlaidFailure>> => {
	const result = await askPlaid(
		env,
		"/institutions/get_by_id",
		{ institution_id: institutionId, country_codes: ["US"] },
		Institution,
		fetchImpl,
	);

	return result.ok ? ok(result.value.institution?.name) : result;
};
