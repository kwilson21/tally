// What the database said when it stopped a statement, as a named kind with its parts. D1 passes SQLite's message on as
// text ("D1_ERROR: <message>: SQLITE_..."), and this is the one place that reads that text: the code that reacts to a
// refusal asks which kind it is. test/database-refusal.test.ts reads each kind off the real database, so a message SQLite
// or a migration rewords fails there.

import { TaggedError } from "../result";

/** A trigger stopped the write with its own words: `RAISE(ABORT, '...')` in a migration. */
export class TriggerRaised extends TaggedError("TriggerRaised") {
	readonly words: string;

	constructor({ words }: { readonly words: string }) {
		super(words);
		this.words = words;
	}
}

/** A write tried to leave empty a column that must hold a value. The guards of a save use this on purpose (decision 190). */
export class NotNullFailed extends TaggedError("NotNullFailed") {
	readonly table: string;
	readonly column: string;

	constructor({
		table,
		column,
	}: {
		readonly table: string;
		readonly column: string;
	}) {
		super(`${table}.${column}`);
		this.table = table;
		this.column = column;
	}
}

/** The table isn't there: a database that has not been migrated yet. */
export class TableMissing extends TaggedError("TableMissing") {
	readonly table: string;

	constructor({ table }: { readonly table: string }) {
		super(table);
		this.table = table;
	}
}

export type DatabaseRefusal = TriggerRaised | NotNullFailed | TableMissing;

const NOT_NULL = /NOT NULL constraint failed: (\w+)\.(\w+)/;
const NO_TABLE = /no such table: (\w+)/i;

const RAISED =
	/^D1_ERROR: (.+): SQLITE_CONSTRAINT \(extended: SQLITE_CONSTRAINT_TRIGGER\)$/;

/** The kind of refusal an error from the database is (walking error.cause for wrapped drivers like Drizzle), or null. */
export function databaseRefusal(error: Error): DatabaseRefusal | null {
	let current: unknown = error;

	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		const notNull = NOT_NULL.exec(current.message);

		if (notNull?.[1] && notNull[2])
			return new NotNullFailed({ table: notNull[1], column: notNull[2] });

		const noTable = NO_TABLE.exec(current.message);

		if (noTable?.[1]) return new TableMissing({ table: noTable[1] });

		const raised = RAISED.exec(current.message);

		if (raised?.[1]) return new TriggerRaised({ words: raised[1] });

		current = current.cause;
	}

	return null;
}

/** Whether a refusal is a trigger's (TriggerRaised). */
export const isTriggerRaised = (
	refusal: DatabaseRefusal | null,
): refusal is TriggerRaised => refusal instanceof TriggerRaised;

/** Whether a refusal is an empty value in a column that must hold one (NotNullFailed). */
export const isNotNullFailed = (
	refusal: DatabaseRefusal | null,
): refusal is NotNullFailed => refusal instanceof NotNullFailed;

/** Whether a refusal is a table that isn't there (TableMissing). */
export const isTableMissing = (
	refusal: DatabaseRefusal | null,
): refusal is TableMissing => refusal instanceof TableMissing;

/**
 * Whether an error is the database refusing to leave this one column empty. A save's guard leaves a column empty on
 * purpose when what its rule read has changed (decision 190), so this is how a save tells its guard from any other failure.
 */
export const leftEmpty =
	(table: string, column: string) =>
	(error: Error): boolean => {
		const refusal = databaseRefusal(error);

		return (
			isNotNullFailed(refusal) &&
			refusal.table === table &&
			refusal.column === column
		);
	};
