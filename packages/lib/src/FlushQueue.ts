import Log from "sap/base/Log";
import { Signal } from "signal-polyfill";

/**
 * Interface for bindings that participate in microtask-batched flush.
 */
export interface FlushableBinding {
  watcher: Signal.subtle.Watcher | null;
  checkUpdate(forceUpdate?: boolean): void;
  getModel?(): unknown;
  /** See nextOrder() */
  _order?: number;
  _checkUpdateFromSignal?(value: unknown): void;
  /** Of a property binding of a row (relative, with a context, on the signal of its path): that path */
  _itemPath?(): string | undefined;
  /** Of a list or tree binding of a model that collects its writes: the path of its rows with a slash. See tellItems() */
  _itemsFirst?(): string | undefined;
  /**
   * A list binding: the write to a row is told to it before the row, as in JSONModel. Not
   * a tree binding: a sap.m.Tree keeps a deselected node in its selection if it is told
   * first (the test of ListSelectionParity with collapseAll()).
   */
  _beforeItsRow?: boolean;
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
 * The batch being delivered, so that cancelFlush() also reaches the bindings in it. Its
 * bindings wait in a line per model, the next one last; a binding removed from the batch
 * stays in its line and is skipped. The model whose turn it is comes last.
 */
let running: typeof pendingUpdates | undefined;
const lines = new Map<unknown, FlushableBinding[]>();
let turns: unknown[] = [];
/**
 * For each binding of the running batch, how long the chain of updates is that led to it:
 * one more than that of the binding whose update queued it.
 */
const chains = new Map<FlushableBinding, number>();
/** The chain of the binding that is being told */
let chain = 0;
let stopped = false;
/** How deep flushNow() is nested in deliveries of its own */
let nested = 0;
/**
 * The bindings of rows that a write to their own path has queued, with the value written,
 * and those that a write above them has queued: see tellItems().
 */
/** By model: the bindings of rows with what was written to their own path, and when */
const items = new Map<
  unknown,
  Map<FlushableBinding, { value: unknown; write: number; path: string }>
>();
/** The write of its model that queued a list or tree binding last */
const lists = new Map<FlushableBinding, number>();
const fromAbove = new Set<FlushableBinding>();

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
  own?: { value: unknown },
): void {
  const model = binding.getModel?.();
  const write = (model as { _writes?: number } | undefined)?._writes ?? 0;
  if (binding._itemsFirst) {
    if (binding._beforeItsRow) lists.set(binding, write);
  } else if (!own) {
    fromAbove.add(binding);
  } else if (!fromAbove.has(binding)) {
    const path = binding._itemPath?.();
    if (path) {
      let mine = items.get(model);
      if (!mine) items.set(model, (mine = new Map()));
      const item = mine.get(binding);
      // The first write decides whether the list has to wait, the last one is the value
      if (item) item.value = own.value;
      else mine.set(binding, { value: own.value, write, path });
    }
  }
  pendingUpdates.set(binding, signal);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      flush();
    });
  }
}

let order = 0;

/**
 * The place of a binding among all bindings, taken when it gets its first change handler:
 * the order in which JSONModel checks them.
 */
export function nextOrder(): number {
  return ++order;
}

const place = (binding: FlushableBinding): number => binding._order ?? 0;

/**
 * Takes what is queued into the running batch, as JSONModel would have told it: the
 * bindings of a model in the order in which they got their first change handler, and a
 * model that a change handler writes to before the rest of the others. Controls rely on
 * it: a sap.m.MultiComboBox that hears of its items before its selected keys, or before
 * the keys a handler has just set, writes the old keys back.
 */
function absorb(batch: typeof pendingUpdates): void {
  const fresh = new Set<FlushableBinding[]>();
  const written = new Set<unknown>();
  // Handlers that answer every update with a write never come to an end. JSONModel
  // overflows the stack there, after a thousand or so; a loop would freeze the page
  // without a word. The length of the chain tells them from handlers that write a lot.
  if (chain >= 10_000) {
    if (!stopped) {
      stopped = true;
      Log.error(
        "SignalModel: change handlers keep answering each other, their updates are dropped",
        undefined,
        "ui5.model.signal.FlushQueue",
      );
    }
    for (const b of pendingUpdates.keys()) b.watcher?.watch();
    pendingUpdates.clear();
    return;
  }
  for (const [b, s] of pendingUpdates) {
    const model = b.getModel?.();
    written.add(model);
    if (!batch.has(b)) {
      chains.set(b, chain + 1);
      let line = lines.get(model);
      if (!line) {
        lines.set(model, (line = []));
        fresh.add(line);
      }
      if (fresh.has(line)) {
        line.push(b);
      } else {
        let low = 0;
        let high = line.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (place(line[middle]) > place(b)) low = middle + 1;
          else high = middle;
        }
        line.splice(low, 0, b);
      }
    }
    batch.set(b, s);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- in place on purpose
  for (const line of fresh) line.sort((a, b) => place(b) - place(a));
  // The model written first is told first
  turns = turns.filter((model) => !written.has(model));
  const first = turns.length;
  for (const model of written) turns.splice(first, 0, model);
  pendingUpdates.clear();
}

/**
 * The next binding of the model whose turn it is.
 *
 * @param only - Inside a write: the model written to, as JSONModel's write checks the
 *   bindings of its own model and leaves those of the others to the round that runs
 */
function next(only?: unknown): FlushableBinding | undefined {
  if (only) return lines.get(only)?.pop();
  while (turns.length > 0) {
    const model = turns[turns.length - 1];
    const binding = lines.get(model)?.pop();
    if (binding) return binding;
    lines.delete(model);
    turns.pop();
  }
  return undefined;
}

/**
 * JSONModel tells every write at once, so the item of a list has heard of a write to its
 * row when a later write makes the list move it to another row. Here the list would be
 * told first, of all writes together, and the item would never hear of its old row: a
 * sap.m.List would keep that row in its selection. So before a list or tree binding is
 * told, the bindings of rows are told what was written to their own path: the value of
 * that write, with the context they still have. A binding that a write from above has
 * queued first, like one that replaced the rows, is on a path that is no longer its row,
 * and waits for the list.
 *
 * Only the rows of this list, and only writes from before the last one that changed the
 * list (`before`): a write to a row is told to the list first, as JSONModel does, and so
 * is a field outside of the list, like the selected key of a sap.m.Select after its items.
 */
function tellItems(
  batch: typeof pendingUpdates,
  model: unknown,
  below: string,
  before: number,
): void {
  const mine = items.get(model);
  if (!mine) return;
  for (const [b, item] of mine) {
    if (item.write >= before || !batch.has(b) || !item.path.startsWith(below)) continue;
    mine.delete(b);
    if (fromAbove.has(b)) {
      // Also queued from above since: it stays queued for that
      try {
        b._checkUpdateFromSignal?.(item.value);
      } catch (e) {
        Log.error(
          "SignalModel: checkUpdate failed for binding",
          e as Error,
          "ui5.model.signal.FlushQueue",
        );
      }
    } else {
      tellOne(batch, b);
    }
  }
}

/**
 * Tells the bindings of rows now what was written to them, while a flush is running: for
 * a list binding that fires its event at once, inside a change handler.
 */
export function tellItemsNow(list: FlushableBinding): void {
  const below = list._itemsFirst?.();
  if (!running || !below) return;
  if (pendingUpdates.size > 0) absorb(running);
  // Of the handler that called filter()
  const outer = chain;
  try {
    tellItems(running, list.getModel?.(), below, Infinity);
  } finally {
    chain = outer;
  }
}

/** A binding that is told, or no longer queued */
function forget(binding: FlushableBinding): void {
  for (const mine of items.values()) mine.delete(binding);
  lists.delete(binding);
  fromAbove.delete(binding);
}

function flush(): void {
  running = new Map();
  try {
    deliver(running);
  } finally {
    running = undefined;
    items.clear();
    lists.clear();
    fromAbove.clear();
    lines.clear();
    turns = [];
    chains.clear();
    chain = 0;
    stopped = false;
  }
}

function deliver(batch: typeof pendingUpdates, model?: unknown): void {
  // Of the handler that made the write, when this runs inside one
  const outer = chain;
  try {
    tell(batch, model);
  } finally {
    chain = outer;
  }
}

function tell(batch: typeof pendingUpdates, model?: unknown): void {
  for (;;) {
    // Also what the update before has queued: in this flush, not in the next
    if (pendingUpdates.size > 0) absorb(batch);
    const b = next(model);
    if (!b) return;
    if (items.size > 0 && batch.has(b)) {
      const below = b._itemsFirst?.();
      if (below) tellItems(batch, b.getModel?.(), below, lists.get(b) ?? Infinity);
    }
    tellOne(batch, b);
  }
}

function tellOne(batch: typeof pendingUpdates, b: FlushableBinding): void {
  // A binding destroyed or re-subscribed by an earlier update has been removed from the
  // batch by cancelFlush(): its queued signal is no longer the one it shows.
  const s = batch.get(b);
  if (!s) return;
  // Delivered from here on: cancelFlush() no longer finds it queued
  batch.delete(b);
  forget(b);
  chain = chains.get(b) ?? 0;
  chains.delete(b);
  let value: unknown;
  try {
    value = s.get();
  } catch (e) {
    Log.error(
      "SignalModel: signal read failed during flush",
      e as Error,
      "ui5.model.signal.FlushQueue",
    );
    // The watcher is armed again also then, so that the binding can recover
    b.watcher?.watch();
    return;
  }
  // Before checkUpdate(): a change handler may write what the watcher watches
  b.watcher?.watch();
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

/**
 * Delivers the queued updates now. Used before all bindings of a model
 * check themselves (refresh), so that no update is delivered after that check. Does nothing
 * while a flush is running.
 *
 * @param model - A model that delivers inside its writes: also while a flush is running,
 *   as the write of a change handler is delivered in JSONModel, to its own bindings.
 */
export function flushNow(model?: unknown): void {
  if (!running) {
    if (pendingUpdates.size > 0) flush();
    return;
  }
  // Every handler that writes adds a level, and the stack holds only so many: beyond this
  // depth a write returns, and its updates follow when the handlers above it return
  if (!model || nested >= 500) return;
  nested++;
  try {
    deliver(running, model);
  } finally {
    nested--;
  }
}

/**
 * Whether bindings are being told right now, so that the write of a control reaches those
 * that are told after it. Not at the end of a chain that is about to be stopped: there
 * each goes to its timer, as in JSONModel, which gets through a chain of any length that way.
 */
export function isFlushing(): boolean {
  return running !== undefined && chain < 9000;
}

/** Whether an update is queued for the binding. */
export function isQueued(binding: FlushableBinding): boolean {
  return pendingUpdates.has(binding) || !!running?.has(binding);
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
  if (running?.delete(binding)) queued = true;
  forget(binding);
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
