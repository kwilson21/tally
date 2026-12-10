// The edge (decision 206): where a form field, a part of the address or stored text becomes a typed value, with Zod.
// Plain code reads through readAtEdge; rules inside the app take the typed value and never parse again.
import { z } from "zod";

/** A decode that reads `text` into a value with `read`, or refuses with the sentence `read` gives. */
export const readText = <T>(
	read: (text: string) => { value: T } | { say: string },
): z.ZodType<T> =>
	z.string().transform((text, ctx) => {
		const answer = read(text);

		if ("value" in answer) return answer.value;

		ctx.addIssue({ code: "custom", message: answer.say });

		return z.NEVER;
	});

/**
 * Reads a form field or a part of the address at the edge, from plain code: the typed value, or the sentence that says
 * why not. An edge whose words a person reads gives its own sentence (readText); any other failure's sentence is
 * Zod's, and is for a log only. A field or part that is not there is `undefined`, which no schema here reads.
 */
export function readAtEdge<S extends z.ZodType>(
	schema: S,
	input: string | undefined,
): { ok: true; value: z.infer<S> } | { ok: false; say: string } {
	if (input === undefined) return { ok: false, say: "Expected string" };

	const read = schema.safeParse(input);

	return read.success
		? { ok: true, value: read.data }
		: { ok: false, say: read.error.issues[0]?.message ?? "Invalid input" };
}
