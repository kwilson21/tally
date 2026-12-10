import { z } from "zod";
import type { Json as JsonValue } from "../json";

// The webhook body, read at the edge (decision 206, #1149). Only the fields the webhook route uses are named. A field of the
// wrong type reads as not sent, as the route's hand checks always did, so one odd field never refuses a whole webhook.

/** A field read as its type, or as not sent when it is any other type. */
const orNotSent = <S extends z.ZodType>(schema: S) =>
	schema.optional().catch(undefined);

const WebhookBody = z.object({
	item_id: orNotSent(z.string()),
	webhook_type: orNotSent(z.string()),
	webhook_code: orNotSent(z.string()),
	error: orNotSent(z.object({ error_code: orNotSent(z.string()) })),
	/** On SYNC_UPDATES_AVAILABLE: Plaid's 90-day history is available (#581). */
	historical_update_complete: orNotSent(z.boolean()),
});

export type WebhookBody = z.infer<typeof WebhookBody>;

/** What the body's text is: not JSON, JSON that is not an object, or the object's fields as typed values. */
export type WebhookRead =
	| { kind: "not-json" }
	| { kind: "not-object" }
	| { kind: "body"; body: WebhookBody };

export function readWebhookBody(text: string): WebhookRead {
	let parsed: JsonValue;

	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "not-json" };
	}

	// An array is not a webhook, though an empty schema would read one if unchecked.
	if (Array.isArray(parsed)) return { kind: "not-object" };

	const read = WebhookBody.safeParse(parsed);

	return read.success
		? { kind: "body", body: read.data }
		: { kind: "not-object" };
}
