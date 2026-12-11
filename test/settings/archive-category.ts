// Archives or restores a category the way the settings screen does: through its rule and its save (the live path),
// with the household's date passed in. Tests use these instead of writing the category's rows by hand.
import {
	archiveCategoryStatements,
	decideCategory,
	restoreCategoryStatements,
} from "../../src/db/category-saves";
import type { Result } from "../../src/result";
import { archiveCategory, restoreCategory } from "../../src/rules/categories";
import type { Decided } from "../../src/rules/terms";

/**
 * True when the rule decided on a change and its save landed. A refusal the old helper answered with false (a full list,
 * a category that is not there) is false here too; anything else still fails the test.
 */
const landed = async <W>(
	outcome: Promise<
		Result<{ decided: Decided<W, { _tag: string }> }, { _tag: string }>
	>,
) => {
	const result = await outcome;
	if (!result.ok) {
		if (
			result.error._tag === "ListFull" ||
			result.error._tag === "CategoryChanged"
		) {
			return false;
		}
		throw result.error;
	}
	return result.value.decided.kind === "write";
};

/** Archives the category from `on`, opening its archive period. False when it was already archived. */
export const archiveOn = (db: D1Database, id: number, on: string) =>
	landed(
		decideCategory(
			db,
			archiveCategory,
			{ id, today: on },
			archiveCategoryStatements,
		),
	);

/**
 * Restores the category to the end of the active list from `on`, closing its archive period. False when the list is
 * full or the category was already active.
 */
export const restoreOn = (db: D1Database, id: number, on: string) =>
	landed(
		decideCategory(
			db,
			restoreCategory,
			{ id, today: on },
			restoreCategoryStatements,
		),
	);
