import { Signal } from "signal-polyfill";
import {
  scheduleDeferredFlush,
  scheduleFlush,
  type FlushableBinding,
  type SignalLike,
} from "./FlushQueue";

type ValueResolver = (path: string) => unknown;

/** A binding subscribed to a path */
export type Subscriber = FlushableBinding & {
  subscribe(): void;
  _showsAlready?(value: unknown): boolean;
  /** See SignalPropertyBinding */
  _sameAgain?: boolean;
};

/**
 * Custom equality that uses Object.is for primitives but always returns false
 * for objects/arrays. This ensures that parent signals fire when child properties
 * are mutated in place (the parent reference doesn't change but its contents did).
 */
function signalEquals(_a: unknown, _b: unknown): boolean {
  // A function can hold properties too (JSONModel writes below one)
  if ((typeof _a === "object" && _a !== null) || typeof _a === "function") return false;
  return Object.is(_a, _b);
}

const SIGNAL_OPTIONS = { equals: signalEquals };

/**
 * A state signal of the model. set() writes through the model, so that the data, the
 * bindings and the computeds stay in line; the registry itself sets it with apply().
 */
class PathState extends Signal.State<unknown> {
  constructor(
    value: unknown,
    private readonly path: string,
    private readonly writeThrough: (path: string, value: unknown) => void,
  ) {
    super(value, SIGNAL_OPTIONS);
  }

  override set(value: unknown): void {
    this.writeThrough(this.path, value);
  }

  apply(value: unknown): void {
    super.set(value);
  }
}

/**
 * Lightweight value slot for a bound path. Materializes a real TC39 `Signal.State` (`PathState`)
 * lazily only when `getSignal()` is called or a computed depends on the path, so plain UI5
 * bindings pay zero `signal-polyfill` node overhead.
 */
export class PathSlot implements SignalLike {
  value: unknown;
  signal: PathState | null = null;

  constructor(value: unknown) {
    this.value = value;
  }

  get(): unknown {
    return this.signal ? this.signal.get() : this.value;
  }
}

/** See SignalRegistry.signalReplaced() */
const REPLACED = {};

/**
 * Manages signal state and computed signals for path-based subscriptions with lazy
 * `Signal.State` materialization and an ancestor->descendants path index.
 *
 * @since 0.1.0
 */
export default class SignalRegistry {
  private readonly signals = new Map<string, PathSlot>();
  private readonly computeds = new Map<string, Signal.Computed<unknown>>();
  /** How many computeds have a path of each length */
  private readonly computedLengths = new Map<number, number>();
  /** Paths whose computed was removed: a new computed may take the place of their state signal. */
  private readonly released = new Set<string>();
  /**
   * For a path that holds or held a computed, and only once another computed depends on it
   * or on a path below it: a signal that is set when a computed is created or removed
   * there. Those computeds read it, so they run again and find the other signal.
   */
  private readonly replaced = new Map<string, Signal.State<number>>();
  /**
   * Paths of the state slots below each path, filled as slots are created. Lets a
   * write reach its child slots directly instead of scanning the whole registry.
   */
  private readonly descendants = new Map<string, string[]>();
  /**
   * State signals that stay without a binding: someone outside holds them (getSignal) or a
   * computed reads them. Any other state slot goes with its last binding.
   */
  private readonly pinned = new Map<string, number>();
  /** Paths of dropped state slots that the index still lists, until the next sweep. */
  private readonly dropped = new Set<string>();
  /**
   * Depth of the shallowest state slot ("/" is 0, "/a" is 1, "/a/b" is 2). A write at
   * this depth or above has no slot among its ancestors, so the ancestor walk is skipped.
   */
  minDepth = Infinity;
  /** Slots per depth: keeps minDepth exact when the shallowest slot goes */
  private depths: number[] = [];

  /** @param writeThrough - What `set()` on a state signal does: a write through the model. */
  constructor(private readonly writeThrough: (path: string, value: unknown) => void = () => {}) {}

  /**
   * The bindings subscribed to each path. A binding on a state slot has no watcher of its
   * own: the registry writes every state slot, so it tells the bindings itself.
   */
  readonly subscribers = new Map<string, Subscriber | Set<Subscriber>>();

  /** Single shared watcher for all bound computeds on this model (0 watchers per binding). */
  private computedWatcher: Signal.subtle.Watcher | null = null;
  private computedSubscribers = new Map<Signal.Computed<unknown>, Subscriber | Set<Subscriber>>();
  /** When true (during bAsyncUpdate writes), signal notifications schedule macrotask delivery. */
  private deferring = false;

  /** Run `fn` while routing all signal & computed notifications to the deferred macrotask queue. */
  withDeferred(fn: () => void): void {
    const prev = this.deferring;
    this.deferring = true;
    try {
      fn();
    } finally {
      this.deferring = prev;
    }
  }

  private schedule(binding: FlushableBinding, signal: SignalLike): void {
    if (this.deferring) {
      scheduleDeferredFlush(binding, signal);
    } else {
      scheduleFlush(binding, signal);
    }
  }

  watchComputed(computed: Signal.Computed<unknown>, binding: Subscriber): void {
    const current = this.computedSubscribers.get(computed);
    if (!current) {
      this.computedSubscribers.set(computed, binding);
      if (!this.computedWatcher) {
        this.computedWatcher = new Signal.subtle.Watcher(() => {
          const pending = this.computedWatcher?.getPending() ?? [];
          for (const signal of pending) {
            const subs = this.computedSubscribers.get(signal as Signal.Computed<unknown>);
            if (!subs) continue;
            if (subs instanceof Set) {
              for (const sub of subs) this.schedule(sub, signal);
            } else {
              this.schedule(subs, signal);
            }
          }
          // Re-arm immediately so subsequent writes to other computeds still notify
          this.computedWatcher?.watch();
        });
      }
      this.computedWatcher.watch(computed);
    } else if (current instanceof Set) {
      current.add(binding);
    } else if (current !== binding) {
      this.computedSubscribers.set(computed, new Set([current, binding]));
    }
  }

  unwatchComputed(computed: Signal.Computed<unknown>, binding: Subscriber): void {
    const current = this.computedSubscribers.get(computed);
    if (current === binding) {
      this.computedSubscribers.delete(computed);
      this.computedWatcher?.unwatch(computed);
    } else if (current instanceof Set) {
      current.delete(binding);
      if (current.size === 0) {
        this.computedSubscribers.delete(computed);
        this.computedWatcher?.unwatch(computed);
      }
    }
  }

  rearmComputedWatcher(): void {
    this.computedWatcher?.watch();
  }

  /** Read any pending dirty computeds so the shared watcher can notify on future writes. */
  drainPendingComputeds(): void {
    if (!this.computedWatcher) return;
    for (const pending of this.computedWatcher.getPending()) {
      try {
        pending.get();
      } catch {
        // a failing computed throws again at its next read
      }
    }
    this.computedWatcher.watch();
  }

  subscribe(path: string, binding: Subscriber): void {
    const current = this.subscribers.get(path);
    if (!current) {
      this.subscribers.set(path, binding);
    } else if (current instanceof Set) {
      current.add(binding);
    } else {
      // A set: thousands of bindings on one path leave it one by one
      this.subscribers.set(path, new Set([current, binding]));
    }
  }

  unsubscribe(path: string, binding: Subscriber): void {
    const current = this.subscribers.get(path);
    if (current === binding) {
      this.subscribers.delete(path);
    } else if (current instanceof Set) {
      current.delete(binding);
      if (current.size === 0) this.subscribers.delete(path);
    }
    if (!this.subscribers.has(path) && !this.pinned.has(path)) this.drop(path);
  }

  /** Removes the state slot of `path`. Its index entries go with a later sweep. */
  private drop(path: string): void {
    // The last binding has left a path whose computed was removed: a path like any other
    if (!this.replaced.has(path)) this.released.delete(path);
    if (!this.signals.delete(path)) return;
    let depth = path === "/" ? 0 : 1;
    for (let idx = path.indexOf("/", 1); idx !== -1; idx = path.indexOf("/", idx + 1)) depth++;
    if (--this.depths[depth] === 0 && depth === this.minDepth) {
      const next = this.depths.findIndex((count) => count > 0);
      this.minDepth = next === -1 ? Infinity : next;
    }
    if (depth > 1) this.dropped.add(path);
    if (this.dropped.size <= this.signals.size + 64) return;
    for (const [ancestor, below] of this.descendants) {
      const kept = below.filter((entry) => !this.dropped.has(entry));
      if (kept.length === 0) {
        this.descendants.delete(ancestor);
      } else if (kept.length < below.length) {
        this.descendants.set(ancestor, kept);
      }
    }
    this.dropped.clear();
  }

  /** Sets a state slot (and materialized signal, if any) and queues subscriber bindings. */
  private write(
    path: string,
    slot: PathSlot,
    value: unknown,
    notify = true,
    force = false,
    above = false,
  ): void {
    const old = slot.value;
    const changed = notify && (force || !signalEquals(old, value));
    slot.value = value;
    if (slot.signal) slot.signal.apply(value);
    if (!changed) return;
    const current = this.subscribers.get(path);
    if (!current) return;
    // The same object again: something below it was written, or it was changed and set
    // again. Not when a write above it has only brought it along, and not a Date, which
    // has nothing below it: JSONModel sees no change in those, and a change would take
    // away what a user is typing into a field on it.
    const below =
      !above &&
      old === value &&
      typeof value === "object" &&
      value !== null &&
      !(value instanceof Date);
    // Forced is the asynchronous write: not told to a binding that shows its value already
    if (current instanceof Set) {
      for (const binding of current) {
        if (below) binding._sameAgain = true;
        if (!(force && binding._showsAlready?.(value))) this.schedule(binding, slot);
      }
    } else {
      if (below) current._sameAgain = true;
      if (!(force && current._showsAlready?.(value))) this.schedule(current, slot);
    }
  }

  /**
   * Sets the state slot of `path`, if there is one, to the value the resolver returns.
   * With `force` its bindings are told also when the slot already holds that value: a
   * binding may show another one. With `above` the write was above the path, or changed
   * nothing: see write().
   */
  refresh(path: string, resolver: ValueResolver, force = false, above = false): void {
    const slot = this.signals.get(path);
    if (slot) this.write(path, slot, resolver(path), true, force, above);
  }

  /**
   * As tell(), for the list and tree bindings below `path`: their array can have got a row
   * and be the same array. A binding on a value is told when the value has changed.
   */
  tellBelow(path: string): void {
    for (const below of path === "/" ? this.signals.keys() : (this.descendants.get(path) ?? [])) {
      this.tell(below, true);
    }
  }

  /** Queues the update of the bindings on `path`, which check themselves: no new value. */
  tell(path: string, rowsOnly = false): void {
    const slot = this.signals.get(path);
    const current = this.subscribers.get(path);
    if (!slot || !current) return;
    for (const binding of current instanceof Set ? current : [current]) {
      if (!rowsOnly || binding._ofRows) scheduleFlush(binding, slot);
    }
  }

  /** Whether `path` held a computed that was removed. */
  isReleased(path: string): boolean {
    return this.released.has(path);
  }

  /** After a binding has subscribed again: `path` still counts as one that held a computed. */
  keepReleased(path: string): void {
    if (this.subscribers.has(path) && !this.computeds.has(path)) this.released.add(path);
  }

  /** Whether something is kept for a computed that `path` holds or held. */
  remembers(path: string): boolean {
    return this.released.has(path) || this.replaced.has(path);
  }

  /**
   * No computed reads `path` or a path below it any more: what was kept to tell them about
   * a computed created or removed there goes. That the path held a computed is kept as long
   * as a binding is on it, so that a computed can be created there again.
   */
  forget(path: string): void {
    if (this.computeds.has(path)) return;
    this.replaced.delete(path);
    if (!this.signals.has(path) && !this.subscribers.has(path)) this.released.delete(path);
  }

  /** Drops the state slot of `path` if nothing holds it: no pin and no binding. */
  release(path: string): void {
    if (!this.pinned.has(path) && !this.subscribers.has(path)) this.drop(path);
  }

  /** Takes one pin back: without any left, the state slot goes with its last binding. */
  unpin(path: string): void {
    const pins = (this.pinned.get(path) ?? 0) - 1;
    if (pins > 0) {
      this.pinned.set(path, pins);
      return;
    }
    this.pinned.delete(path);
    if (!this.subscribers.has(path)) this.drop(path);
  }

  /**
   * For data changed without the model: sets the state slots at `path` and below it to the
   * values the resolver returns. An object that is still the same object is no change here.
   */
  sync(path: string, resolver: ValueResolver): void {
    const syncOne = (each: string): void => {
      const slot = this.signals.get(each);
      if (!slot) return;
      const value = resolver(each);
      // Not written at all: a write of an object makes the computeds that read it run again
      if (!Object.is(slot.value, value)) this.write(each, slot, value);
    };
    if (path === "/") {
      for (const each of this.signals.keys()) syncOne(each);
      return;
    }
    syncOne(path);
    for (const below of this.descendants.get(path) ?? []) syncOne(below);
  }

  /**
   * Look up or create a lightweight `PathSlot` without allocating a TC39 `Signal.State`.
   * Used by UI5 bindings on plain data paths.
   */
  getOrCreateSlot(path: string, initialValue: unknown): PathSlot {
    let slot = this.signals.get(path);
    if (!slot) {
      slot = new PathSlot(initialValue);
      this.signals.set(path, slot);
      const indexed = this.dropped.delete(path);
      let depth = path === "/" ? 0 : 1;
      for (let idx = path.lastIndexOf("/"); idx > 0; idx = path.lastIndexOf("/", idx - 1)) {
        depth++;
        if (indexed) continue;
        const ancestor = path.substring(0, idx);
        const below = this.descendants.get(ancestor);
        if (below) {
          below.push(path);
        } else {
          this.descendants.set(ancestor, [path]);
        }
      }
      this.depths[depth] = (this.depths[depth] ?? 0) + 1;
      if (depth < this.minDepth) {
        this.minDepth = depth;
      }
    }
    return slot;
  }

  /**
   * @param path - Property path to look up or create.
   * @param initialValue - Value used when creating a new signal.
   * @param pin - Whether the signal stays when no binding is on its path.
   * @returns The existing or newly materialized TC39 `Signal.State`.
   * @since 0.1.0
   */
  getOrCreate(path: string, initialValue: unknown, pin = false): Signal.State<unknown> {
    if (pin) this.pinned.set(path, (this.pinned.get(path) ?? 0) + 1);
    const slot = this.getOrCreateSlot(path, initialValue);
    if (!slot.signal) {
      slot.signal = new PathState(slot.value, path, this.writeThrough);
    }
    return slot.signal;
  }

  /**
   * @param path - Property path to retrieve.
   * @returns The computed or state slot, or `undefined` if not registered.
   * @since 0.1.0
   */
  get(path: string): SignalLike | undefined {
    return this.computeds.get(path) ?? this.signals.get(path);
  }

  /** The paths below `path` that have or had a state slot. */
  below(path: string): readonly string[] {
    return this.descendants.get(path) ?? [];
  }

  /**
   * The computed at the first `length` characters of `path`, if there is one. No string is
   * cut for a length that no computed has, which is nearly every step of a walk upwards.
   */
  computedAt(path: string, length: number): Signal.Computed<unknown> | undefined {
    return this.computedLengths.has(length)
      ? this.computeds.get(path.substring(0, length))
      : undefined;
  }

  private countLength(path: string, by: 1 | -1): void {
    const count = (this.computedLengths.get(path.length) ?? 0) + by;
    if (count) this.computedLengths.set(path.length, count);
    else this.computedLengths.delete(path.length);
  }

  /** @returns The computed at exactly `path`, if there is one. */
  getComputed(path: string): Signal.Computed<unknown> | undefined {
    return this.computeds.get(path);
  }

  /**
   * @param path - Property path to check.
   * @returns `true` if a state slot or computed signal exists for the path.
   * @since 0.1.0
   */
  has(path: string): boolean {
    return this.signals.has(path) || this.computeds.has(path);
  }

  /**
   * @param path - Property path of the slot to update.
   * @param value - New value to set.
   * @since 0.1.0
   */
  set(path: string, value: unknown): void {
    const slot = this.signals.get(path);
    if (slot) {
      this.write(path, slot, value);
    }
  }

  /**
   * @param parentPath - Parent path whose children will be refreshed.
   * @param resolver - Callback that returns the current value for a given path.
   * @since 0.1.0
   */
  invalidateChildren(parentPath: string, resolver: ValueResolver): void {
    if (parentPath === "/") {
      this.invalidateAll(resolver);
      return;
    }
    const below = this.descendants.get(parentPath);
    if (below) {
      for (const path of below) {
        const slot = this.signals.get(path);
        if (slot) this.write(path, slot, resolver(path), true, false, true);
      }
    }
  }

  /**
   * @param resolver - Callback that returns the current value for a given path.
   * @param notify - `false` if the caller lets every binding check itself.
   * @since 0.1.0
   */
  invalidateAll(resolver: ValueResolver, notify = true): void {
    for (const [path, slot] of this.signals) {
      this.write(path, slot, resolver(path), notify, false, true);
    }
  }

  /**
   * @param path - Property path for the computed signal.
   * @param deps - Paths of the dependency signals.
   * @param fn - Derivation function called with the dependency values.
   * @param read - Optional value resolver used when reading dependencies or notifying replacements.
   * @returns The newly created computed signal.
   * @since 0.1.0
   */
  addComputed(
    path: string,
    deps: string[],
    fn: (...args: unknown[]) => unknown,
    read?: ValueResolver,
  ): Signal.Computed<unknown> {
    if (this.signals.has(path) && !this.released.has(path)) {
      throw new TypeError(
        `Cannot create computed signal at "${path}": path already holds raw data`,
      );
    }

    if (this.computeds.has(path)) {
      throw new TypeError(
        `Cannot create computed at "${path}": already exists (call removeComputed first)`,
      );
    }

    const computed = new Signal.Computed(
      () => fn(...deps.map((dep) => this.readDependency(dep, read))),
      SIGNAL_OPTIONS,
    );

    // Eagerly evaluate so the dependency graph is established immediately.
    // If it throws, nothing has changed.
    computed.get();

    // The state slot the bindings went to when the computed was removed
    this.pinned.delete(path);
    this.drop(path);
    this.computeds.set(path, computed);
    this.countLength(path, 1);
    this.released.delete(path);
    this.signalReplaced(path, read);

    return computed;
  }

  /**
   * Removes a computed signal at `path`.
   *
   * @param path - Property path of the computed signal to remove.
   * @param read - Optional value resolver used to re-seed state signals for dependent computeds.
   * @returns `true` if a computed signal existed and was removed, `false` otherwise.
   * @since 0.1.0
   */
  removeComputed(path: string, read?: ValueResolver): boolean {
    if (!this.computeds.delete(path)) {
      return false;
    }
    this.countLength(path, -1);
    this.released.add(path);
    // A computed that depends on `path` needs its state signal before it runs again
    if (this.replaced.has(path)) this.getOrCreate(path, read?.(path));
    this.signalReplaced(path, read);
    return true;
  }

  /**
   * Reads one dependency of a computed: from the closest computed at or above `dep`,
   * otherwise from `dep`'s state signal. Subscribes to the replacement marker of every
   * computed or removed-computed path on the way, so this computed runs again if one is
   * created, redefined or removed there.
   */
  private readDependency(dep: string, read: ValueResolver | undefined): unknown {
    let at = dep;
    for (;;) {
      const computed = this.computeds.get(at);
      if (computed || this.released.has(at)) {
        let marker = this.replaced.get(at);
        if (!marker) {
          marker = new Signal.State(0);
          this.replaced.set(at, marker);
        }
        marker.get();
        if (computed && at === dep) return computed.get();
        if (computed && read) return read(dep);
      }
      const idx = at.lastIndexOf("/");
      if (idx <= 0) break;
      at = at.substring(0, idx);
    }
    const slot = this.signals.get(dep);
    if (!slot) return undefined;
    if (!slot.signal) {
      slot.signal = new PathState(slot.value, dep, this.writeThrough);
    }
    return slot.signal.get();
  }

  /** Makes the computeds run again that read `path` or a path below it. */
  private signalReplaced(path: string, read: ValueResolver | undefined): void {
    const replaced = this.replaced.get(path);
    replaced?.set(replaced.get() + 1);
    // A computed may have read a state signal below the path. Set even to an equal value,
    // such a signal would not tell it: hence the object in between.
    for (const below of this.descendants.get(path) ?? []) {
      const slot = this.signals.get(below);
      if (!slot) continue;
      let value: unknown;
      try {
        value = read ? read(below) : slot.value;
      } catch {
        // below a computed that fails: nothing to hold
      }
      slot.value = value;
      if (slot.signal) {
        slot.signal.apply(REPLACED);
        slot.signal.apply(value);
      }
    }
  }

  /**
   * @param path - Property path to check.
   * @returns `true` if the path holds a computed signal.
   * @since 0.1.0
   */
  isComputed(path: string): boolean {
    return this.computeds.has(path);
  }

  /**
   * @returns `true` if any computed signals are registered.
   * @since 0.1.0
   */
  get hasComputeds(): boolean {
    return this.computeds.size > 0;
  }

  /**
   * @returns Total number of registered state slots and computed signals.
   * @since 0.1.0
   */
  get size(): number {
    return this.signals.size + this.computeds.size;
  }

  /** @since 0.1.0 */
  destroy(): void {
    if (this.computedWatcher) {
      const sources = Signal.subtle.introspectSources(this.computedWatcher);
      if (sources.length > 0) this.computedWatcher.unwatch(...sources);
      this.computedWatcher = null;
    }
    this.computedSubscribers.clear();
    this.signals.clear();
    this.descendants.clear();
    this.dropped.clear();
    this.computeds.clear();
    this.computedLengths.clear();
    this.released.clear();
    this.replaced.clear();
    this.pinned.clear();
    this.subscribers.clear();
    this.minDepth = Infinity;
    this.depths = [];
  }
}
