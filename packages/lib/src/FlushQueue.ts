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
  /** A list or tree binding: see listWaits() */
  _ofRows?: boolean;
}

type SignalRef = Signal.State<unknown> | Signal.Computed<unknown>;

interface ModelLine {
  bindings: FlushableBinding[];
  /** True when new bindings were pushed since the last descending `_order` sort. */
  dirty: boolean;
}

const place = (binding: FlushableBinding): number => binding._order ?? 0;

/**
 * Logs what a binding threw. A thrown value need not have a string form (an object without
 * prototype), and an error out of the logging would end the round for all other bindings.
 */
function logError(message: string, e: unknown): void {
  try {
    Log.error(
      message,
      (e instanceof Error ? e : String(e)) as Error,
      "ui5.model.signal.FlushQueue",
    );
  } catch {
    Log.error(message, "(what was thrown has no string form)", "ui5.model.signal.FlushQueue");
  }
}

/**
 * Coordinates microtask-batched and synchronous (`syncUpdates` / `listWaits`) binding flushes.
 *
 * Uses queueMicrotask (not setTimeout) deliberately: microtasks run before the browser paints,
 * so the first rendered frame always shows correct data.
 */
class FlushCoordinator {
  private pending = new Map<FlushableBinding, SignalRef>();
  private flushScheduled = false;
  /** Active batch being delivered so cancelFlush() also reaches bindings mid-flush. */
  private running: Map<FlushableBinding, SignalRef> | undefined;
  /** Per-model queues of bindings waiting in the active batch (next binding at the end). */
  private lines = new Map<unknown, ModelLine>();
  /** Model delivery stack: the model whose turn it is sits at the end. */
  private turns: unknown[] = [];
  /** Chain length that led to each binding in the active batch. */
  private chains = new Map<FlushableBinding, number>();
  /** Chain length of the binding currently being delivered. */
  private chain = 0;
  private stopped = false;
  /** Nesting depth of re-entrant flushNow(model) calls. */
  private nested = 0;
  /** Models that had a list or tree binding queued since they last asked via listWaits(). */
  private waitingRows = new Set<unknown>();
  private order = 0;

  nextOrder(): number {
    return ++this.order;
  }

  listWaits(model: unknown): boolean {
    return this.waitingRows.delete(model);
  }

  scheduleFlush(binding: FlushableBinding, signal: SignalRef): void {
    if (binding._ofRows) this.waitingRows.add(binding.getModel?.());
    this.pending.set(binding, signal);
    this.ensureMicrotask();
  }

  private ensureMicrotask(): void {
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      queueMicrotask(() => {
        this.flushScheduled = false;
        this.flush();
      });
    }
  }

  /**
   * Moves queued bindings into the active batch. Each model's line is lazily sorted descending
   * by `_order` on demand instead of splicing on every mid-flush enqueue.
   */
  private absorb(batch: Map<FlushableBinding, SignalRef>, onlyModel?: unknown): void {
    // Handlers that answer every update with a write never come to an end. JSONModel
    // overflows the stack there, after a thousand or so; a loop would freeze the page
    // without a word. The length of the chain tells them from handlers that write a lot.
    if (this.chain >= 10_000) {
      if (!this.stopped) {
        this.stopped = true;
        Log.error(
          "SignalModel: change handlers keep answering each other, their updates are dropped",
          undefined,
          "ui5.model.signal.FlushQueue",
        );
      }
      for (const b of this.pending.keys()) b.watcher?.watch();
      this.pending.clear();
      return;
    }

    const written = new Set<unknown>();
    for (const [b, s] of this.pending) {
      const model = b.getModel?.();
      if (onlyModel !== undefined && model !== onlyModel) continue;
      this.pending.delete(b);
      written.add(model);
      if (!batch.has(b)) {
        this.chains.set(b, this.chain + 1);
        let line = this.lines.get(model);
        if (!line) {
          line = { bindings: [], dirty: false };
          this.lines.set(model, line);
        }
        line.bindings.push(b);
        if (line.bindings.length > 1) line.dirty = true;
      }
      batch.set(b, s);
    }

    if (written.size > 0 && onlyModel === undefined) {
      // The model written first is told first (pushed to the end of `turns` in reverse)
      this.turns = this.turns.filter((model) => !written.has(model));
      const first = this.turns.length;
      for (const model of written) this.turns.splice(first, 0, model);
    }
  }

  private popLine(line: ModelLine): FlushableBinding | undefined {
    if (line.dirty) {
      // oxlint-disable-next-line unicorn/no-array-sort -- in place on purpose
      line.bindings.sort((a, b) => place(b) - place(a));
      line.dirty = false;
    }
    return line.bindings.pop();
  }

  private next(only?: unknown): FlushableBinding | undefined {
    if (only !== undefined) {
      const line = this.lines.get(only);
      return line ? this.popLine(line) : undefined;
    }
    while (this.turns.length > 0) {
      const model = this.turns[this.turns.length - 1];
      const line = this.lines.get(model);
      const binding = line ? this.popLine(line) : undefined;
      if (binding) return binding;
      this.lines.delete(model);
      this.turns.pop();
    }
    return undefined;
  }

  private flush(onlyModel?: unknown): void {
    this.running = new Map();
    try {
      this.deliver(this.running, onlyModel);
    } finally {
      this.running = undefined;
      this.lines.clear();
      if (onlyModel === undefined) {
        this.waitingRows.clear();
      } else {
        this.waitingRows.delete(onlyModel);
      }
      this.turns = [];
      this.chains.clear();
      this.chain = 0;
      this.stopped = false;
      // If a handler queued updates for another model while flushing onlyModel, ensure the
      // microtask will still deliver them.
      if (this.pending.size > 0) this.ensureMicrotask();
    }
  }

  private deliver(batch: Map<FlushableBinding, SignalRef>, model?: unknown): void {
    // Of the handler that made the write, when this runs inside one
    const outer = this.chain;
    try {
      this.tell(batch, model);
    } finally {
      this.chain = outer;
    }
  }

  private tell(batch: Map<FlushableBinding, SignalRef>, model?: unknown): void {
    for (;;) {
      // Also what the update before has queued: in this flush, not in the next
      if (this.pending.size > 0) this.absorb(batch, model);
      const b = this.next(model);
      if (!b) return;
      // A binding destroyed or re-subscribed by an earlier update has been removed from the
      // batch by cancelFlush(): its queued signal is no longer the one it shows.
      const s = batch.get(b);
      if (!s) continue;
      // Delivered from here on: cancelFlush() no longer finds it queued
      batch.delete(b);
      this.chain = this.chains.get(b) ?? 0;
      this.chains.delete(b);
      let value: unknown;
      let readFailed = false;
      try {
        value = s.get();
      } catch (e) {
        readFailed = true;
        logError("SignalModel: signal read failed during flush", e);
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
        logError("SignalModel: checkUpdate failed for binding", e);
      }
    }
  }

  flushNow(model?: unknown): void {
    if (!this.running) {
      if (this.pending.size > 0) this.flush(model);
      return;
    }
    // Every handler that writes adds a level, and the stack holds only so many: beyond this
    // depth a write returns, and its updates follow when the handlers above it return
    if (!model || this.nested >= 500) return;
    this.nested++;
    try {
      this.deliver(this.running, model);
    } finally {
      this.nested--;
    }
  }

  isFlushing(): boolean {
    return this.running !== undefined && this.chain < 9000;
  }

  isQueued(binding: FlushableBinding): boolean {
    return this.pending.has(binding) || !!this.running?.has(binding);
  }

  cancelFlush(binding: FlushableBinding): boolean {
    let queued = this.pending.delete(binding);
    if (this.running?.delete(binding)) queued = true;
    // The watcher of a computed notifies once per watch(): without the delivery that would
    // have armed it again, it would stay silent for good
    if (queued) binding.watcher?.watch();
    return queued;
  }
}

const coordinator = new FlushCoordinator();

/**
 * Whether a write of the model has queued a list or tree binding. The model then tells
 * that write before it returns, as JSONModel tells every write.
 */
export function listWaits(model: unknown): boolean {
  return coordinator.listWaits(model);
}

/**
 * Delivers what was queued for one binding outside a flush (before it is suspended or
 * written): the error of a change handler is logged, as in a flush.
 */
export function deliverOne(update: () => void): void {
  try {
    update();
  } catch (e) {
    logError("SignalModel: checkUpdate failed for binding", e);
  }
}

/**
 * Enqueue a binding for batched update in the next microtask.
 *
 * @param binding - The binding to schedule for update.
 * @param signal - The signal that triggered the change.
 * @since 0.1.0
 */
export function scheduleFlush(binding: FlushableBinding, signal: SignalRef): void {
  coordinator.scheduleFlush(binding, signal);
}

/**
 * The place of a binding among all bindings, taken when it gets its first change handler:
 * the order in which JSONModel checks them.
 */
export function nextOrder(): number {
  return coordinator.nextOrder();
}

/**
 * Delivers queued updates immediately. When `model` is provided, only that model's bindings
 * are flushed (leaving other models' queued updates untouched for their own flush/microtask).
 */
export function flushNow(model?: unknown): void {
  coordinator.flushNow(model);
}

/**
 * Whether bindings are being told right now, so that the write of a control reaches those
 * that are told after it.
 */
export function isFlushing(): boolean {
  return coordinator.isFlushing();
}

/** Whether an update is queued for the binding. */
export function isQueued(binding: FlushableBinding): boolean {
  return coordinator.isQueued(binding);
}

/**
 * Remove a binding from the pending flush queue.
 *
 * @param binding - The binding to dequeue.
 * @returns Whether an update was queued for it.
 * @since 0.1.0
 */
export function cancelFlush(binding: FlushableBinding): boolean {
  return coordinator.cancelFlush(binding);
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
