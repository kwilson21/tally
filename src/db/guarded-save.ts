// The read, decide and save loop every converted area shares (decisions 190 and 206). The rule decides in TypeScript;
// the save's guard raises an error when what the rule read has changed since, and this asks again on fresh facts.
import { err, ok, type Result, TaggedError } from "../result";
import type { Decided } from "../rules/terms";
import { isUniqueViolation } from "./errors";

/** The save found the facts changed since the rule read them. Never shown to a person: the rule is asked again. */
export class ChangedSinceRead extends TaggedError("ChangedSinceRead") {}

/**
 * Reads the facts, asks the rule and saves what it decides. When the save's guard raises (another writer changed the
 * facts between the read and the save), it reads and decides again, three times in all, so two taps at once both
 * count; it then gives up with the `gaveUp` error. Answers with the facts it decided on, what the rule decided (nothing,
 * when what was asked is already true), and what the save answered, which is there only when something was saved.
 */
export async function decideAndSave<F, W, E, S>(steps: {
	facts: () => Promise<F>;
	decide: (facts: F) => Decided<W, E> | Promise<Decided<W, E>>;
	save: (write: W) => Promise<Result<S, ChangedSinceRead>>;
	gaveUp: string;
}): Promise<
	Result<{ facts: F; decided: Decided<W, E>; saved: S | undefined }, E>
>;
export async function decideAndSave<F, W, E, S, E2>(steps: {
	facts: () => Promise<F>;
	decide: (facts: F) => Decided<W, E> | Promise<Decided<W, E>>;
	save: (write: W) => Promise<Result<S, ChangedSinceRead | E2>>;
	gaveUp: string;
}): Promise<
	Result<
		{ facts: F; decided: Decided<W, E>; saved: S | undefined },
		E | Exclude<E2, ChangedSinceRead>
	>
>;
export async function decideAndSave<F, W, E, S, E2 = never>(steps: {
	facts: () => Promise<F>;
	decide: (facts: F) => Decided<W, E> | Promise<Decided<W, E>>;
	save: (write: W) => Promise<Result<S, ChangedSinceRead | E2>>;
	gaveUp: string;
}): Promise<
	Result<{ facts: F; decided: Decided<W, E>; saved: S | undefined }, E | E2>
> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const facts = await steps.facts();
		const decided = await steps.decide(facts);

		if (decided.kind === "refuse") return err(decided.refusal);

		if (decided.kind === "nothingToDo")
			return ok({ facts, decided, saved: undefined });

		const saved = await steps.save(decided.save);

		if (saved.ok) return ok({ facts, decided, saved: saved.value });

		if (!(saved.error instanceof ChangedSinceRead)) return err(saved.error);
	}

	throw new Error(steps.gaveUp);
}

/**
 * Runs a save and says what its failure was: the guard's own error (`isGuard`) becomes ChangedSinceRead, a name the
 * unique indexes refuse becomes the refusal `whenNameTaken` makes (for a save that stores a name), and anything else is
 * rethrown, so the request fails as it would have.
 */
export async function guardedSave<A, E = never>(
	run: () => Promise<A>,
	isGuard: (error: Error) => boolean,
	whenNameTaken?: () => E,
): Promise<Result<A, ChangedSinceRead | E>> {
	try {
		return ok(await run());
	} catch (cause) {
		if (cause instanceof Error && isGuard(cause))
			return err(new ChangedSinceRead());

		if (whenNameTaken && isUniqueViolation(cause)) return err(whenNameTaken());

		throw cause;
	}
}
