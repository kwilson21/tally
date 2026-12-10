import { describe, expect, it } from "vitest";
import { recordSorting } from "../ai/record-sorting";
import baseline from "../fixtures/webhook-edge-baseline.json";
import { answerOf } from "./webhook-edge-answers";
import { cases } from "./webhook-edge-corpus";

// Every case in webhook-edge-corpus.ts, run through the real verifier or the real route. fixtures/webhook-edge-baseline.json
// holds each answer, recorded on the code before the token's parts, Plaid's key answer and the webhook's body moved to
// Effect Schema (#1149). A conversion must not move any answer: the same word from the verifier, the same status from the
// route, the same change to the bank's row, and the same calls to Plaid.

recordSorting({ sort: true });

const recorded: Record<string, string> = baseline;

// Intentional security hardening after the #1149 baseline: Plaid 400 client refusals classify as "invalid" (401)
// rather than "unavailable" (503), and webhook bodies over 64 KB are rejected with 413 before fetching keys.
const HARDENED_ANSWERS = new Map<string, string>([
	["key | status 400 with a Plaid refusal", "invalid | key fetches 1"],
	[
		"body | item_id 2MB",
		'413 | {"status":"ok","attention_login":0,"attention_held":0,"gone":0} | ',
	],
	[
		"body | an extra 2MB text",
		'413 | {"status":"ok","attention_login":0,"attention_held":0,"gone":0} | ',
	],
]);

describe("the Plaid webhook's outside reads answer as they did before (#1149)", () => {
	it("gives every corpus case the answer recorded for it", async () => {
		const list = cases();
		const labels = list.map((item) => item.label);

		expect(new Set(labels).size).toBe(labels.length);
		expect(Object.keys(recorded).sort()).toEqual([...labels].sort());

		const problems: string[] = [];

		for (const item of list) {
			const got = await answerOf(item);
			const expected = HARDENED_ANSWERS.get(item.label) ?? recorded[item.label];

			if (got !== expected)
				problems.push(`${item.label}\n  want ${expected}\n  got  ${got}`);
		}

		expect(problems).toEqual([]);
	}, 600_000);
});
