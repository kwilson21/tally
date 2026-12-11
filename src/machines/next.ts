/** The row's own context for guards and context updates: plain values, one per key. */
export type MachineContext = {
	readonly [key: string]: string | number | boolean | null;
};

export type TransitionResult<TContext extends MachineContext = MachineContext> =
	{
		target: string;
		context?:
			| Partial<TContext>
			| TContext
			| ((args: { context: TContext }) => Partial<TContext> | TContext);
		description?: string;
	};

export type TransitionDef<TContext extends MachineContext = MachineContext> =
	| TransitionResult<TContext>
	| ((args: { context: TContext }) => TransitionResult<TContext> | undefined);

export type StateDef<TContext extends MachineContext = MachineContext> = {
	type?: "final";
	description?: string;
	on?: Record<string, TransitionDef<TContext>>;
};

export type MachineConfig<
	TContext extends MachineContext = MachineContext,
	TStates extends Record<string, StateDef<TContext>> = Record<
		string,
		StateDef<TContext>
	>,
> = {
	id: string;
	initial: keyof TStates & string;
	context?: TContext;
	states: TStates;
};

export type StateMachine<
	TContext extends MachineContext = MachineContext,
	TStates extends Record<string, StateDef<TContext>> = Record<
		string,
		StateDef<TContext>
	>,
> = MachineConfig<TContext, TStates> & {
	config: MachineConfig<TContext, TStates>;
};

type AnyStateDef = {
	type?: string;
	description?: string;
	on?: Record<string, unknown>;
};

export type AnyStateMachine = {
	id: string;
	initial: string;
	context?: MachineContext;
	states: Record<string, AnyStateDef>;
	config: {
		id: string;
		initial: string;
		context?: MachineContext;
		states: Record<string, AnyStateDef>;
	};
};

export function defineMachine<
	TStates extends Record<string, StateDef<NoInfer<TContext>>>,
	TContext extends MachineContext = MachineContext,
>(def: {
	id: string;
	initial: keyof TStates & string;
	context?: TContext;
	states: TStates;
}): StateMachine<TContext, TStates> {
	return { ...def, config: def };
}

/** Evaluates one event from `state` (returning `{ value, context }`, or `null` when final, unhandled, or refused by a guard). */
export function transition<TContext extends MachineContext>(
	machine: {
		id: string;
		context?: TContext;
		states: Record<string, StateDef<TContext>>;
	},
	state: string,
	event: string,
	context?: TContext,
): { value: string; context: TContext } | null {
	if (!Object.hasOwn(machine.states, state)) {
		throw new Error(`Unknown state "${state}" for machine "${machine.id}"`);
	}

	const stateDef = machine.states[state];
	if (
		!stateDef ||
		stateDef.type === "final" ||
		!stateDef.on ||
		!Object.hasOwn(stateDef.on, event)
	) {
		return null;
	}

	const raw = stateDef.on[event];
	if (!raw) return null;

	const ctx = (context ?? machine.context ?? {}) as TContext;
	const resolved = typeof raw === "function" ? raw({ context: ctx }) : raw;
	if (!resolved) return null;

	const update =
		typeof resolved.context === "function"
			? resolved.context({ context: ctx })
			: resolved.context;

	return {
		value: resolved.target,
		context: update ? { ...ctx, ...update } : ctx,
	};
}

/** The state the machine moves to on this event, or `null` when it may not. Throws on an unknown state. */
export function next<TContext extends MachineContext>(
	machine: {
		id: string;
		context?: TContext;
		states: Record<string, StateDef<TContext>>;
	},
	state: string,
	event: string,
	context?: TContext,
): string | null {
	return transition(machine, state, event, context)?.value ?? null;
}
