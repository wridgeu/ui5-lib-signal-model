import Log from "sap/base/Log";
import { Signal } from "signal-polyfill";

/**
 * Interface for bindings that participate in microtask-batched flush.
 */
export interface FlushableBinding {
  watcher: Signal.subtle.Watcher | null;
  checkUpdate(forceUpdate?: boolean): void;
  _checkUpdateFromSignal?(value: unknown): void;
}

/**
 * Shared microtask batching queue for all signal-based bindings.
 *
 * Collects pending binding updates and processes them in a single microtask
 * instead of scheduling one microtask per signal change. Multiple signal
 * notifications within the same synchronous block are collapsed into a
 * single checkUpdate per binding.
 *
 * Uses queueMicrotask (not setTimeout) deliberately: microtasks run before
 * the browser paints, so the first rendered frame always shows correct data.
 * JSONModel's bAsyncUpdate uses setTimeout, which can flash one stale frame
 * before the checkUpdate pass runs. See "Microtask vs Macrotask
 * Scheduling" in docs/architecture.md for the full rationale.
 */
let pendingUpdates = new Map<FlushableBinding, Signal.State<unknown> | Signal.Computed<unknown>>();
let flushScheduled = false;
/**
 * The batches being processed, so that cancelFlush() also reaches bindings queued in them.
 * More than one when a handler writes to a model that delivers inside its writes.
 */
const flushing: (typeof pendingUpdates)[] = [];

/**
 * Enqueue a binding for batched update in the next microtask.
 *
 * @param binding - The binding to schedule for update.
 * @param signal - The signal that triggered the change.
 * @since 0.1.0
 */
export function scheduleFlush(
  binding: FlushableBinding,
  signal: Signal.State<unknown> | Signal.Computed<unknown>,
): void {
  pendingUpdates.set(binding, signal);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      flush();
    });
  }
}

function flush(): void {
  // Swap the map so new notifications during checkUpdate() are
  // queued for the next flush cycle, not processed in this one.
  const batch = pendingUpdates;
  pendingUpdates = new Map();
  flushing.push(batch);
  try {
    deliver(batch);
  } finally {
    flushing.pop();
  }
}

function deliver(batch: typeof pendingUpdates): void {
  // A binding destroyed or re-subscribed by an earlier update of this batch has been
  // removed from it by cancelFlush(): its queued signal is no longer the one it shows.
  for (const [b, s] of batch) {
    // Delivered from here on: cancelFlush() no longer finds it queued
    batch.delete(b);
    let value: unknown;
    let readFailed = false;
    try {
      value = s.get();
    } catch (e) {
      readFailed = true;
      Log.error(
        "SignalModel: signal read failed during flush",
        e as Error,
        "ui5.model.signal.FlushQueue",
      );
    }
    // Always re-arm watcher before checkUpdate (and even if s.get() threw)
    // so the binding can recover on subsequent dependency changes.
    b.watcher?.watch();
    if (readFailed) continue;
    try {
      if (b._checkUpdateFromSignal) {
        b._checkUpdateFromSignal(value);
      } else {
        b.checkUpdate();
      }
    } catch (e) {
      Log.error(
        "SignalModel: checkUpdate failed for binding",
        e as Error,
        "ui5.model.signal.FlushQueue",
      );
    }
  }
}

/**
 * Delivers the queued updates now, those of all models. Used before all bindings of a model
 * check themselves (refresh), so that no update is delivered after that check. Does nothing
 * while a flush is running.
 *
 * @param inside - For a model that delivers inside its writes: also while a flush is
 *   running, as the write of a change handler is delivered in JSONModel.
 */
export function flushNow(inside = false): void {
  if (flushing.length > 0) {
    // shortcut: a chain of handler writes deeper than this is left to the microtask, as
    // the stack would not hold much more. Raise it if a real chain is deeper.
    if (!inside || flushing.length >= 100) return;
    // What still waits in the flushes that are running: JSONModel's write checks all
    for (const batch of flushing) deliver(batch);
  }
  if (pendingUpdates.size > 0) flush();
}

/** Whether an update is queued for the binding. */
export function isQueued(binding: FlushableBinding): boolean {
  return pendingUpdates.has(binding) || flushing.some((batch) => batch.has(binding));
}

/**
 * Remove a binding from the pending flush queue.
 *
 * @param binding - The binding to dequeue.
 * @returns Whether an update was queued for it.
 * @since 0.1.0
 */
export function cancelFlush(binding: FlushableBinding): boolean {
  let queued = pendingUpdates.delete(binding);
  for (const batch of flushing) queued = batch.delete(binding) || queued;
  // The watcher of a computed notifies once per watch(): without the delivery that would
  // have armed it again, it would stay silent for good
  if (queued) binding.watcher?.watch();
  return queued;
}

/**
 * Unwatch all sources on a watcher and return null for assignment.
 * Shared across all binding classes to avoid duplicating the teardown sequence.
 *
 * @param watcher - The watcher to tear down, or null.
 * @returns null for direct assignment to the watcher field.
 * @since 0.1.0
 */
export function teardownWatcher(watcher: Signal.subtle.Watcher | null): null {
  if (watcher) {
    const sources = Signal.subtle.introspectSources(watcher);
    if (sources.length) {
      watcher.unwatch(...sources);
    }
  }
  return null;
}
