import type Binding from "sap/ui/model/Binding";
import type { Signal } from "signal-polyfill";
import {
  cancelFlush,
  flushNow,
  isQueued,
  nextOrder,
  scheduleFlush,
  type FlushableBinding,
} from "./FlushQueue";
import type SignalRegistry from "./SignalRegistry";
import type { Subscriber } from "./SignalRegistry";
import SignalPropertyBinding from "./SignalPropertyBinding";

export type BindingKeeper = {
  addBinding(binding: Binding): void;
  removeBinding(binding: Binding): void;
};

export type Held = FlushableBinding & {
  _held: boolean;
  _seenWrites: number;
  _seenMerges?: number;
  _missedMerge?(): void;
  _sameAgain?: boolean;
  _subscribedPath: string | null;
  subscribe(): void;
  unsubscribe(): void;
};

export interface HeldBindingHost {
  writes: number;
  merges: number;
  getSignal(path: string): Signal.State<unknown> | Signal.Computed<unknown>;
}

/**
 * Subscribe a binding when it gains its first change handler and catch it up if writes or merges
 * happened while it was detached.
 */
export function attachHeldBinding(binding: Binding, host: HeldBindingHost): void {
  // Not a context binding, which follows no path
  if (!("_held" in binding)) return;
  const held = binding as unknown as Held;
  held._held = true;
  held._order = nextOrder();
  held.subscribe();
  // Written since the binding was last held: it has not heard of that. JSONModel's
  // binding hears at the next write anywhere, this one in the next microtask.
  if (held._seenWrites !== host.writes && held._subscribedPath) {
    // A merge changes rows in place, where the comparison of a list cannot see it
    if (held._seenMerges !== host.merges) held._missedMerge?.();
    // The write may have been below an object the binding is on: it cannot tell, and
    // fires once
    held._sameAgain = true;
    scheduleFlush(held, host.getSignal(held._subscribedPath));
  }
}

/**
 * Flush any pending update into a binding losing its last change handler and unsubscribe it.
 */
export function detachHeldBinding(binding: Binding, host: HeldBindingHost): void {
  if (!("_held" in binding)) return;
  const held = binding as unknown as Held;
  // An update still queued is taken now, as JSONModel's binding has it. The handler that
  // was removed is not told. A suspended binding checks at resume().
  held._seenWrites = host.writes;
  if (cancelFlush(held)) {
    try {
      held.checkUpdate();
    } catch {
      // A computed that fails: nothing to show
    }
  } else if (cancelFlush(held, true)) {
    // An undelivered deferred (bAsyncUpdate) write was still pending when the last handler left:
    // mark as unseen so re-attaching catches up on it.
    held._seenWrites = host.writes - 1;
  }
  held._seenMerges = host.merges;
  held._held = false;
  held.unsubscribe();
}

export interface CheckUpdateHost {
  model: unknown;
  registry: SignalRegistry;
  getBindings(): FlushableBinding[];
  readPath: (path: string) => unknown;
  clearPendingAsync(): void;
  getSignal(path: string): Signal.State<unknown> | Signal.Computed<unknown>;
  superCheckUpdate(forceUpdate?: boolean, asyncMode?: boolean): number;
}

/**
 * Bring signals in line with externally mutated data, cancel redundant queued flushes, run
 * `ClientModel.prototype.checkUpdate`, and recover if a handler or computed throws partway through.
 */
export function reconcileCheckUpdate(
  forceUpdate: boolean | undefined,
  asyncMode: boolean | undefined,
  host: CheckUpdateHost,
): number {
  if (!asyncMode && host.registry.size > 0) {
    flushNow(host.model);
    // What is still queued then, in a flush that is running: for a binding on an object
    // the only sign of a write below it. Noted before the signals are brought in line,
    // which queues the bindings on computeds without any write.
    for (const binding of host.getBindings()) {
      if (binding instanceof SignalPropertyBinding && isQueued(binding)) binding._owed = true;
    }
    // Without notifying: every binding checks below. That covers the asynchronous
    // writes so far, as JSONModel's check cancels its timer.
    host.registry.invalidateAll(host.readPath, false);
    host.clearPendingAsync();
    // Every binding checks below, so what is queued for one is dropped: the update of a
    // computed, which notifies its watchers itself, and those of a flush that is running
    // when a change handler has called this
    for (const binding of host.getBindings()) {
      cancelFlush(binding);
    }
    host.registry.rearmComputedWatcher();
  }
  try {
    return host.superCheckUpdate(forceUpdate, asyncMode);
  } catch (error) {
    // A change handler or a computed threw, so the bindings after it were not checked.
    // Their signals are in line already and would not tell them: they check in the flush.
    for (const [subscribedPath, subscribed] of host.registry.subscribers) {
      const signal = host.getSignal(subscribedPath);
      for (const binding of subscribed instanceof Set ? subscribed : [subscribed]) {
        scheduleFlush(binding, signal);
      }
    }
    // A computed that is not read again never notifies its watcher again: read those now.
    host.registry.drainPendingComputeds();
    throw error;
  }
}

/** Collect all subscribed paths at or below `path`. */
export function subscribedPathsAt(registry: SignalRegistry, path: string): string[] {
  const prefix = path + "/";
  return [...registry.subscribers.keys()].filter((at) => at === path || at.startsWith(prefix));
}

/** Re-subscribe bindings at `paths` so they follow a newly created, redefined, or removed signal. */
export function resubscribeBindings(
  paths: string[],
  registry: SignalRegistry,
  getSignal: (path: string) => Signal.State<unknown> | Signal.Computed<unknown>,
): void {
  // Collected first: subscribe() changes the map
  const bindings: [string, Subscriber][] = [];
  for (const subscribedPath of new Set(paths)) {
    const subscribed = registry.subscribers.get(subscribedPath);
    if (!subscribed) continue;
    for (const binding of subscribed instanceof Set ? subscribed : [subscribed]) {
      bindings.push([subscribedPath, binding]);
    }
  }
  for (const [subscribedPath, binding] of bindings) {
    // Unsubscribing drops the last binding and would clear a removed computed's marker
    const released = registry.isReleased(subscribedPath);
    binding.subscribe();
    if (released) registry.keepReleased(subscribedPath);
    scheduleFlush(binding, getSignal(subscribedPath));
  }
}
