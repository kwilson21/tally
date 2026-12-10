// Named terms and the one form every rule is written in (decision 206). A condition's English text is its name,
// and rules share the same term (decision 198's one vocabulary). A rule states each of its parts once, as a list, and
// `rule` builds its `decide` from them, so the rule sheet and the code cannot disagree.

/** A named condition: its English text is its name. */
export type Term<G> = {
	readonly text: string;
	readonly holds: (given: G) => boolean;
};

export const term = <G>(
	text: string,
	holds: (given: G) => boolean,
): Term<G> => ({ text, holds });

/** What a refusal carries: its name (`_tag`) and the sentence a person reads. */
export type Refusal = { readonly _tag: string; readonly say: string };

/** A refusal: unless the term holds, the rule fails with what `refuse` makes. */
export type Unless<G, E extends Refusal> = {
	readonly unless: Term<G>;
	readonly refuse: () => E;
};

export const unless = <G, E extends Refusal>(
	condition: Term<G>,
	refuse: () => E,
): Unless<G, E> => ({ unless: condition, refuse });

export type CheckResult<E> = { ok: true } | { ok: false; refusal: E };

/** Checks the refusals in order, and fails with the first whose term does not hold. */
export const check = <G, R extends readonly Unless<G, Refusal>[]>(
	given: G,
	refusals: R,
): CheckResult<ReturnType<R[number]["refuse"]>> => {
	const refused = refusals.find((r) => !r.unless.holds(given));

	// SAFETY: `refuse` of an entry of R makes one of the refusals R's entries make, which is the type named above.
	return refused
		? {
				ok: false,
				refusal: refused.refuse() as ReturnType<R[number]["refuse"]>,
			}
		: { ok: true };
};

/**
 * Every refusal of a rule whose term does not hold, in the rule's order. For a form that shows all of its errors at
 * once; `decide` still fails with the first.
 */
export const everyRefusal = <
	Request,
	Facts,
	G,
	R extends readonly Unless<G, Refusal>[],
>(
	of: { given: (request: Request, facts: Facts) => G; refusals: R },
	request: Request,
	facts: Facts,
): ReturnType<R[number]["refuse"]>[] => {
	const given = of.given(request, facts);

	return of.refusals
		.filter((r) => !r.unless.holds(given))
		.map(
			(r) =>
				// SAFETY: `refuse` of an entry of R makes one of the refusals R's entries make, which is the type named above.
				r.refuse() as ReturnType<R[number]["refuse"]>,
		);
};

/** A rule's answer as a plain value: what to save, nothing to do, or the refusal. */
export type Decided<W, E> =
	| { kind: "write"; save: W }
	| { kind: "nothingToDo" }
	| { kind: "refuse"; refusal: E };

/**
 * Defines a rule from its parts. `given` works out, once, the values the checks use from the request and the stored
 * facts. `nothingToDoIf` is checked first, so a second press is never refused by its own effect (decision 194); a rule
 * that always has something to do leaves it out. The refusals are then checked in order, and the first whose term does
 * not hold is what `decide` fails with. Otherwise `writes` says what to save, and `writesText` says it in words.
 * `decide` answers synchronously with a `Decided` union.
 */
export const rule = <
	Request,
	Facts,
	G,
	const R extends readonly Unless<G, Refusal>[],
	W,
>(parts: {
	name: string;
	given: (request: Request, facts: Facts) => G;
	nothingToDoIf?: Term<G>;
	refusals: R;
	writes: (given: G) => W;
	writesText: string;
}) => ({
	...parts,
	decide: (
		request: Request,
		facts: Facts,
	): Decided<W, ReturnType<R[number]["refuse"]>> => {
		const given = parts.given(request, facts);

		if (parts.nothingToDoIf?.holds(given)) return { kind: "nothingToDo" };

		const checked = check(given, parts.refusals);

		return checked.ok
			? // `writes` runs only once every check has passed: it may rely on what the refusals ruled out.
				{ kind: "write", save: parts.writes(given) }
			: { kind: "refuse", refusal: checked.refusal };
	},
});

/** Identity helper retained for callers reading `Decided` directly. */
export const decided = <W, E extends Refusal>(
	answer: Decided<W, E>,
): Decided<W, E> => answer;
