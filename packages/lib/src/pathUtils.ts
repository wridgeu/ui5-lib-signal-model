import ui5IsPlainObject from "sap/base/util/isPlainObject";
import type Context from "sap/ui/model/Context";

/** A `{}`-style object: what a merge descends into (not Date, class instances, arrays). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  // The usual case first. UI5's check, which JSONModel uses, decides the rest: an object
  // of another window is plain, one with a Symbol.toStringTag is not.
  return (proto === Object.prototype || proto === null) && !(Symbol.toStringTag in value)
    ? true
    : ui5IsPlainObject(value);
}

/** Number of segments in an absolute path: "/" is 0, "/a" is 1, "/a/b" is 2. */
export function depthOf(path: string): number {
  if (path === "/") return 0;
  let depth = 1;
  for (let idx = path.indexOf("/", 1); idx !== -1; idx = path.indexOf("/", idx + 1)) depth++;
  return depth;
}

/** Whether an array holds more than its elements, like a `total` set on it. */
export function hasNamedKeys(array: unknown[]): boolean {
  for (const key in array) {
    // An array index, as the language defines it: "-1", "1.5" and "4294967295" are names
    if (String(Number(key) >>> 0) !== key || key === "4294967295") return true;
  }
  return false;
}

/** Path of an array's `length`, for the array at `arrayPath`. */
export function lengthPath(arrayPath: string): string {
  return arrayPath === "/" ? "/length" : `${arrayPath}/length`;
}

/**
 * Normalizes a resolved path whose parent part contains a doubled slash ("//") by cutting at the
 * empty segment, matching how _getObject stops at empty segments so "//name" writes at "/name".
 */
export function withoutEmptySegment(path: string): string {
  const lastSlash = path.lastIndexOf("/");
  const name = path.substring(lastSlash + 1);
  if (!name) return path;
  let parent = path.substring(0, lastSlash);
  const empty = parent.indexOf("//");
  if (empty >= 0) parent = parent.substring(0, empty);
  return `${parent.replace(/\/+$/, "")}/${name}`;
}

/**
 * Fast path for resolving a path with optional context.
 * Avoids calling ClientModel.prototype.resolve when the path is already an
 * absolute path without a trailing slash (the common case).
 */
export function resolveModelPath(
  resolver: { resolve(path: string, oContext?: Context): string | undefined },
  path: string,
  context?: Context,
): string | undefined {
  if (
    !context &&
    typeof path === "string" &&
    path.length > 0 &&
    path.charCodeAt(0) === 47 &&
    (path.length === 1 || path.charCodeAt(path.length - 1) !== 47)
  ) {
    return path;
  }
  return resolver.resolve(path, context);
}

/** Walks slash-separated segments from `start` on `node`, stopping at empty segments or falsy nodes. */
export function walkPath(node: unknown, path: string, start = 0): unknown {
  let current = node;
  let pos = start;
  while (pos < path.length) {
    const end = path.indexOf("/", pos);
    const part = end === -1 ? path.substring(pos) : path.substring(pos, end);
    if (!part) break;
    if (!current) return current;
    current = (current as Record<string, unknown>)[part];
    if (end === -1) break;
    pos = end + 1;
  }
  return current;
}

/**
 * Whether a write at `path` would land in a prototype instead of in the data: through a
 * `__proto__` segment, or through something the data only inherits, like `constructor` or
 * a method. JSONModel makes such a write. `walk`: the caller has seen a reason to look.
 */
export function leadsIntoPrototype(root: unknown, path: string, walk = false): boolean {
  // Runs on every write, and nearly every path ends here
  if (!walk && !path.includes("__proto__") && !path.includes("constructor")) return false;
  const parts = path.substring(1).split("/");
  // Wherever it is: autoCreatePaths may create the objects before it
  if (parts.includes("__proto__")) return true;
  let node: unknown = root;
  // Walked as _getObject does, so also through a truthy primitive: it has a prototype too.
  // Not the last segment: there, "constructor" becomes a property of the data.
  for (let i = 0; i < parts.length - 1 && node; i++) {
    if (!Object.hasOwn(node, parts[i]) && parts[i] in Object(node)) return true;
    node = (node as Record<string, unknown>)[parts[i]];
  }
  return false;
}
