import deepEqual from "sap/base/util/deepEqual";
import deepExtend from "sap/base/util/deepExtend";
import type SignalRegistry from "./SignalRegistry";
import type SignalListBinding from "./SignalListBinding";
import { hasNamedKeys, isPlainObject, lengthPath } from "./pathUtils";

/** Thrown by a merge for data that refuses a write (frozen, for example): it then rebuilds the data. */
export class NotWritable extends Error {}

/** A TypeError from a write to the data is that write refused; any other error stays what it is. */
const refused = (error: unknown): unknown =>
  error instanceof TypeError ? new NotWritable() : error;

/** Per-merge coordination context passed into dropUndefined() and mergeInPlace(). */
export interface MergeContext {
  registry: SignalRegistry;
  listBindings: Set<SignalListBinding>;
  readPath: (path: string) => unknown;
  invalidateParentSignals: (path: string, above?: boolean) => void;
  /** Lazily built map of list bindings not yet notified of a changed row in this merge. */
  mergeLists?: Map<string, SignalListBinding[]>;
}

/** Group subscribed list bindings by the path prefix above their rows (`_below`). */
export function listsByPath(
  listBindings: Set<SignalListBinding>,
): Map<string, SignalListBinding[]> {
  const lists = new Map<string, SignalListBinding[]>();
  for (const binding of listBindings) {
    const below = binding._below;
    // Not subscribed: above nothing
    if (!below) continue;
    const same = lists.get(below);
    if (same) same.push(binding);
    else lists.set(below, [binding]);
  }
  return lists;
}

/**
 * JSONModel's merge rebuilds the data and leaves out every key that holds undefined, and
 * with them the trailing undefined entries of an array (other undefined entries become
 * holes). Does the same in place at `path` and below.
 *
 * @returns Whether anything was dropped.
 */
export function dropUndefined(root: object, path: string, ctx: MergeContext): boolean {
  const keys: string[] = [];
  let noticed = false;
  let lists: Map<string, SignalListBinding[]> | undefined;
  const changed = (node: object, shorter: boolean): void => {
    noticed = true;
    if (ctx.registry.size === 0) return;
    const below = path === "/" ? "" : path;
    const at = keys.length > 0 ? `${below}/${keys.join("/")}` : path;
    // A list above has a changed row. A list on a shorter array itself as well: it must
    // not take that array for its own. Other keys of an array are nothing a list compares.
    // Not _onRowChange(): the rows have changed already, a copy would be of the new ones.
    // The root is no row of any list.
    if (shorter || (!Array.isArray(node) && at !== "/")) {
      // By path, not every list of the model for each node
      lists ??= listsByPath(ctx.listBindings);
      const full = shorter ? `${at}/` : at;
      for (let slash = 0; slash !== -1; slash = full.indexOf("/", slash + 1)) {
        for (const binding of lists.get(full.substring(0, slash + 1)) ?? []) {
          binding._rowChanged = true;
        }
      }
    }
    ctx.registry.set(at, node);
    if (Array.isArray(node)) ctx.registry.set(lengthPath(at), node.length);
    ctx.invalidateParentSignals(at);
  };
  const visit = (child: unknown, key: string): void => {
    if (typeof child !== "object" || child === null) return;
    keys.push(key);
    walk(child);
    keys.pop();
  };
  // Each object once: data may refer to itself
  const seen = new WeakSet<object>();
  const walk = (node: object): void => {
    const list = Array.isArray(node);
    if ((!list && !isPlainObject(node)) || seen.has(node)) return;
    seen.add(node);
    // JSONModel's rebuild leaves nothing frozen behind. Thrown like the write that such
    // an object refuses: the merge then rebuilds the data. Not for mergeProperty, which
    // rebuilds only if its own write fails.
    if (path === "/" && !Object.isExtensible(node)) throw new NotWritable();
    const entries = node as Record<string, unknown>;
    let dropped = false;
    let used = 0;
    // for...in, as JSONModel's merge: it skips the holes of an array and sees its other keys
    for (const key in entries) {
      if (entries[key] === undefined || key === "__proto__") {
        try {
          delete entries[key];
        } catch (error) {
          throw refused(error);
        }
        dropped = true;
      } else {
        // Only an array index counts for the length, not a key like "1.5"
        const index = Number(key);
        if (list && index >= used && String(index >>> 0) === key) used = index + 1;
        visit(entries[key], key);
      }
    }
    const shorter = list && used < node.length;
    if (shorter) {
      try {
        node.length = used;
      } catch (error) {
        throw refused(error);
      }
    }
    if (dropped || shorter) changed(node, shorter);
  };
  walk(root);
  return noticed;
}

/**
 * In-place merge + signal notification in a single pass.
 *
 * Walks the payload, compares against existing data, overwrites in-place,
 * and fires signals for changed paths, instead of a deep clone of all data.
 *
 * Incoming object/array values are cloned via deepExtend to prevent
 * the caller from holding references into the model's internal data.
 *
 * @returns `true` if any property within this subtree changed.
 */
export function mergeInPlace(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  basePath: string,
  ctx: MergeContext,
): boolean {
  let changed = false;
  const hasSignals = ctx.registry.size > 0;

  // for...in, as JSONModel's merge: inherited keys of the payload are merged too
  for (const key in source) {
    // Like JSONModel's merge
    if (key === "__proto__") {
      continue;
    }
    const childPath = basePath ? `${basePath}/${key}` : `/${key}`;
    // Own properties only: an inherited one ("constructor") is not merged into
    const oldValue = Object.hasOwn(target, key) ? target[key] : undefined;
    let newValue = source[key];
    // Like JSONModel's deepExtend: an undefined value in the payload changes nothing.
    // Nor does the object that is there already; data that refers to itself ends here.
    if (newValue === undefined || (newValue === oldValue && typeof newValue === "object")) {
      continue;
    }
    // An array of plain values is not changed in place: a control holds the array it
    // wrote (the selected keys of a sap.m.MultiComboBox) and takes it for its old value
    let replaced = false;
    if (
      Array.isArray(oldValue) &&
      Array.isArray(newValue) &&
      // shortcut: the copy below walks the length, which for an array with one entry
      // far out is most of it holes; such an array is merged in place by its keys
      oldValue.length <= 1_000_000 &&
      newValue.length <= 1_000_000 &&
      !oldValue.some((item) => item !== null && typeof item === "object") &&
      // An array that holds more than its elements is merged in place, key by key
      !hasNamedKeys(oldValue) &&
      !hasNamedKeys(newValue)
    ) {
      const merged: unknown[] = oldValue.slice();
      newValue.forEach((item, index) => {
        if (item !== undefined) merged[index] = item;
      });
      if (
        merged.length === oldValue.length &&
        merged.every((item, index) => Object.is(item, oldValue[index]))
      ) {
        continue;
      }
      newValue = merged;
      replaced = true;
    }

    if (
      !replaced &&
      ((Array.isArray(oldValue) && Array.isArray(newValue)) ||
        (isPlainObject(oldValue) && isPlainObject(newValue)))
    ) {
      // Same container type (both arrays or both plain objects): recurse in-place.
      // Arrays are merged by index, matching deepExtend behavior.
      if (
        mergeInPlace(
          oldValue as Record<string, unknown>,
          newValue as Record<string, unknown>,
          childPath,
          ctx,
        )
      ) {
        changed = true;
      }
    } else if (!Object.is(oldValue, newValue)) {
      // Clone incoming arrays and plain objects to prevent external mutation, with the
      // function JSONModel's merge uses: class instances inside stay the same instances.
      let stored = newValue;
      if (Array.isArray(newValue)) {
        stored = deepExtend([], newValue);
      } else if (isPlainObject(newValue)) {
        stored = deepExtend({}, newValue);
      }
      // Equal non-merged objects (e.g. two Dates with the same time or two equal class
      // instances) are no change for bindings or JSONModel, but JSONModel's merge still
      // stores the new instance so a later write below it does not mutate a list's old row.
      if (
        typeof oldValue === "object" &&
        oldValue !== null &&
        typeof newValue === "object" &&
        newValue !== null &&
        deepEqual(oldValue, newValue)
      ) {
        try {
          target[key] = stored;
        } catch (error) {
          throw refused(error);
        }
        continue;
      }
      changed = true;
      // A list binding compares values: another instance with the same content is no change
      let rowChanged: boolean | undefined;
      const lists = (ctx.mergeLists ??= listsByPath(ctx.listBindings));
      // The paths above the value, not every list of the model: a table with a Select in
      // each row has thousands
      for (let at = 0; at !== -1 && lists.size > 0; at = childPath.indexOf("/", at + 1)) {
        const below = childPath.substring(0, at + 1);
        const bindings = lists.get(below);
        if (bindings && (rowChanged ??= !deepEqual(oldValue, newValue))) {
          for (const binding of bindings) binding._onRowChange();
          // Once per merge is enough
          lists.delete(below);
        }
      }
      try {
        target[key] = stored;
      } catch (error) {
        throw refused(error);
      }
      if (hasSignals) {
        ctx.registry.set(childPath, target[key]);
        ctx.registry.invalidateChildren(childPath, ctx.readPath);
        // A merged length decides which elements exist
        if (key === "length" && Array.isArray(target)) {
          ctx.registry.invalidateChildren(basePath || "/", ctx.readPath);
        }
      }
    }
  }
  if (changed && hasSignals) {
    // Update the base path signal (the object reference hasn't changed, but contents have).
    // Parent invalidation above the merge root is handled once by the top-level caller.
    const effectivePath = basePath || "/";
    ctx.registry.set(effectivePath, target);
    if (Array.isArray(target)) {
      ctx.registry.set(lengthPath(effectivePath), target.length);
    }
  }
  return changed;
}
