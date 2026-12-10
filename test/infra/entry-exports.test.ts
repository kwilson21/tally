import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as prodEntry from "../../src/entry-prod";
import * as entry from "../../src/index";

// workerd treats every named export of the Worker's entry module as an entrypoint, and refuses to
// start if one isn't a function or a handler object (a plain string broke `wrangler dev` once).

/** A function, or an object whose `fetch` is a function: the two shapes workerd accepts as an entrypoint. */
type Entrypoint =
	| ((...args: never[]) => void)
	| { fetch: (...args: never[]) => void };

function isEntrypoint(value: unknown): value is Entrypoint {
	return (
		typeof value === "function" ||
		(typeof value === "object" &&
			value !== null &&
			"fetch" in value &&
			typeof value.fetch === "function")
	);
}

describe("the Worker's entry modules", () => {
	it.each([
		["src/index.tsx", entry],
		["src/entry-prod.ts", prodEntry],
	])("%s exports only functions and handler objects", (_file, mod) => {
		for (const [name, value] of Object.entries(mod)) {
			const ok = isEntrypoint(value);

			expect(ok, `${name} must be a function or a handler`).toBe(true);
		}
	});

	it("omits /design-system from the production entrypoint", async () => {
		const res = await prodEntry.default.fetch(
			new Request("http://tally.test/design-system"),
			env,
			// SAFETY: the 404 route never uses ExecutionContext; stub satisfies Hono's fetch signature.
			{} as ExecutionContext,
		);

		expect(res.status).toBe(404);
	});
});
