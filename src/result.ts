export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export function TaggedError<const Tag extends string>(tag: Tag) {
	return class extends Error {
		readonly _tag: Tag = tag;

		constructor(message?: string) {
			super(message ?? tag);
			this.name = tag;
		}
	};
}
