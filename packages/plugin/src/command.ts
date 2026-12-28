/** One execution tree. Typed keys are capabilities, never looked up by display name. */
export type CommandScope = readonly (string | number | boolean | null)[];

declare const stateValue: unique symbol;
declare const decisionValue: unique symbol;

export interface StateKey<T> {
  readonly name: string;
  readonly [stateValue]: (value: T) => T;
}

export interface CommandDecision<T> {
  readonly name: string;
  readonly [decisionValue]: (value: T) => T;
}

export interface CommandState {
  list<T>(key: StateKey<T>, scope: CommandScope): readonly T[];
  latest<T>(key: StateKey<T>, scope: CommandScope): T | undefined;
}

export interface CommandDecisions {
  get<T>(key: CommandDecision<T>, scope: CommandScope): T | undefined;
}
