// The store's line, as the second ask reads it (spec §7, "The second ask"; decision 225): whether the line still stands for a
// bank text, whether the household has an answer of its own for it, and the read made just before each call.

import { loadLearnedLineSnapshot, loadLearnedLines } from "../db/learned-lines";
import {
	claimLineForAsk,
	householdAnsweredSql,
	type LineGuard,
	lineGuard,
	siblingNamesCoveredSql,
} from "../db/lookup-saves";

export { lineStandsSql } from "../db/line-stands";
export {
	claimLineForAsk,
	householdAnsweredSql,
	type LineGuard,
	lineGuard,
	siblingNamesCoveredSql,
};

/** The cleaned bank texts the household has a learned line or a Change rule for (decisions 156 to 163): point 6's TypeScript half. */
export async function learnedTexts(db: D1Database): Promise<string[]> {
	return (await loadLearnedLines(db)).map((line) => line.cleanedText);
}

/** Bound transient guard evidence below D1's bound-value limit; never truncate safety evidence. */
export async function learnedTextSnapshot(
	db: D1Database,
): Promise<{ texts: string[]; source: string | null }> {
	const snapshot = await loadLearnedLineSnapshot(db);

	return {
		texts: snapshot.lines.map((line) => line.cleanedText),
		source: snapshot.source,
	};
}
