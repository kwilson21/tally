// Renames and moves a category through the save the settings screen runs (the live path), with the household's list read
// just before, as the screen does. Tests use these instead of writing the rows by hand.
import {
	decideCategory,
	moveCategoryStatements,
	renameCategoryStatements,
	saveNamedCategory,
} from "../../src/db/category-saves";
import type { Result } from "../../src/result";
import { type CategoryFacts, moveCategory } from "../../src/rules/categories";
import { nameKey } from "../../src/settings/category-form";

/**
 * Renames the category to `name`, through the guard and the unique name check every rename's save runs. No rule is asked:
 * the rename rule refuses an archived category, and the tests that use this rename one on purpose, as another screen did.
 * False when the name is taken or the list changed and could not be read again.
 */
const landed = async (
	outcome: Promise<Result<{ decided: { kind: string } }, { _tag: string }>>,
) => {
	const result = await outcome;
	if (!result.ok) {
		if (
			result.error._tag === "ListFull" ||
			result.error._tag === "CategoryChanged" ||
			result.error._tag === "NameTaken"
		) {
			return false;
		}
		throw result.error;
	}
	return result.value.decided.kind === "write";
};

export const renameOn = (db: D1Database, id: number, name: string) =>
	landed(
		decideCategory(
			db,
			{
				decide: (request: { id: number; name: string }, facts: CategoryFacts) =>
					({
						kind: "write",
						save: {
							id: request.id,
							name: request.name,
							nameKey: nameKey(request.name),
							expectedVersion: facts.version,
						},
					}) as const,
			},
			{ id, name },
			renameCategoryStatements,
			saveNamedCategory,
		),
	);

/**
 * Moves an active category one place up or down, through the move rule and its save. False when it is already at that
 * end, is not in the active list, or the list changed under the read.
 */
export const moveOn = (db: D1Database, id: number, direction: "up" | "down") =>
	landed(
		decideCategory(db, moveCategory, { id, direction }, moveCategoryStatements),
	);
