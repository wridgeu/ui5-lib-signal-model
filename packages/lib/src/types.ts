/**
 * Extracts property names of a type, excluding Function and symbol properties.
 * Aligns with UI5 TypedJSONModel conventions.
 */
type PropertiesOf<T> = {
  // oxlint-disable-next-line typescript/no-unsafe-function-type
  [Key in keyof T]: T[Key] extends Function ? never : T[Key] extends symbol ? never : Key;
}[keyof T];

/**
 * All valid absolute binding paths for a data type T.
 * Paths start with "/" and use "/" as separator: "/customer/name".
 *
 * Follows the same conventions as UI5's TypedJSONModel AbsoluteBindingPath.
 *
 * @example
 * type Person = { name: string; orders: Array<{ id: number }> };
 * type Paths = ModelPath<Person>;
 * // "/name" | "/orders" | "/orders/${number}" | "/orders/${number}/id"
 */
export type ModelPath<T, Depth extends unknown[] = []> = Depth["length"] extends 10
  ? never
  : T extends Array<unknown>
    ? `/${number}` | `/${number}${ModelPath<T[number], [...Depth, unknown]>}`
    : T extends object
      ? {
          [Key in string & PropertiesOf<T>]: T[Key] extends Array<unknown>
            ? | `/${Key}`
              | `/${Key}/${number}`
              | `/${Key}/${number}${ModelPath<T[Key][number], [...Depth, unknown]>}`
            : `/${Key}` | `/${Key}${ModelPath<T[Key], [...Depth, unknown]>}`;
        }[string & PropertiesOf<T>]
      : never;

/**
 * Resolves the value type at an absolute path P within type T.
 *
 * @example
 * type Person = { name: string; age: number };
 * type Name = PathValue<Person, "/name">; // string
 */
// `unknown` for a model without a data type: every path is possible there
export type PathValue<T, P extends string> = unknown extends T[keyof T] ? unknown : ValueAt<T, P>;

type ValueAt<T, P extends string> = P extends `/${number}`
  ? NonNullable<T> extends Array<infer U>
    ? U
    : never
  : P extends `/${number}/${infer Rest}`
    ? NonNullable<T> extends Array<infer U>
      ? ValueAt<U, `/${Rest}`>
      : never
    : P extends `/${infer Key}/${number}/${infer Rest}`
      ? Key extends keyof T
        ? NonNullable<T[Key]> extends Array<infer U>
          ? ValueAt<U, `/${Rest}`>
          : never
        : never
      : P extends `/${infer Key}/${number}`
        ? Key extends keyof T
          ? NonNullable<T[Key]> extends Array<infer U>
            ? U
            : never
          : never
        : P extends `/${infer Key}/${infer Rest}`
          ? Key extends keyof T
            ? ValueAt<NonNullable<T[Key]>, `/${Rest}`>
            : never
          : P extends `/${infer Key}`
            ? Key extends keyof T
              ? T[Key]
              : never
            : never;

/**
 * Options for the SignalModel constructor.
 *
 * Default configuration matches JSONModel behavior (drop-in parity).
 * `autoCreatePaths` and `strictLeafCheck` go beyond JSONModel, `observe` is its `bObserve`,
 * and `syncUpdates` restores its timing.
 */
export interface SignalModelOptions {
  /**
   * Auto-create intermediate objects for deeply nested setProperty paths.
   * When false (default): missing parent path → returns false (JSONModel behavior).
   * When true: missing parent path → creates intermediate objects automatically.
   */
  autoCreatePaths?: boolean;
  /**
   * Reject setProperty writes to leaf properties that don't exist on the parent object.
   * When false (default): new properties are created on existing parents (JSONModel behavior).
   * When true: writing to a nonexistent leaf returns false.
   */
  strictLeafCheck?: boolean;
  /**
   * Observe the data, like JSONModel's `bObserve` constructor argument: an assignment to a
   * property of the data object (`model.getData().name = "x"`) updates the bindings.
   * The data's properties are replaced by getters and setters, and every such assignment
   * checks all bindings, so writes get slower.
   */
  observe?: boolean;
  /**
   * Update the bindings inside every write, as JSONModel does, instead of once in a
   * microtask for all writes until then. For code that reads or sets a control right after
   * a write of the model. Several writes in a row are then no longer collected: each one
   * updates the bindings it reaches.
   */
  syncUpdates?: boolean;
}
